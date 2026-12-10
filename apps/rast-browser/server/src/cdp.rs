//! Chrome's DevTools protocol over the session's `cdp.sock`
//! (`docs/BROWSER-DESIGN.md` §18.8, §18.9).
//!
//! RAST's browser program relays Chrome's `--remote-debugging-pipe`: JSON
//! messages, each ended by a NUL byte, at most 16 MiB. One client is served
//! at a time. After connecting, the client checks with `SO_PEERCRED` that
//! the other end is the session's browser user (`peers.browserUid`).
//!
//! This module holds the command builder ([`Command`]), the framing
//! ([`Framer`]) and the client ([`Cdp`]). The package turns on no `Runtime`
//! domain and sends no script into a page, so sites see an ordinary Chrome.
//! No message is ever logged: addresses travel in them.

use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{Value, json};
use tokio::io::{AsyncRead, AsyncReadExt as _, AsyncWrite, AsyncWriteExt as _};
use tokio::sync::{mpsc, oneshot};

/// Chrome's messages and the relay's: at most this long.
pub const MESSAGE_CAP: usize = 16 * 1024 * 1024;
/// A command that gets no answer within this time fails.
const CALL_TIMEOUT: Duration = Duration::from_secs(15);

// ---------------------------------------------------------------- commands

/// One DevTools command: a method and its parameters. [`Command::encode`]
/// adds the id and, for a page's own commands, the session of the page.
#[derive(Debug, Clone, PartialEq)]
pub struct Command {
    pub method: &'static str,
    pub params: Value,
}

impl Command {
    fn new(method: &'static str, params: Value) -> Self {
        Self { method, params }
    }

    /// Chrome handles downloads its own way (`default`) and reports them
    /// (`Browser.downloadWillBegin`, `…Progress`): RAST's policy puts them
    /// in the session's `downloads/` (`DownloadDirectory`), and
    /// `DownloadRestrictions` and Safe Browsing apply, which `allow` and
    /// `allowAndName` would skip (checked on Chrome 158: a download the
    /// policy blocks ends `canceled`).
    pub fn download_behavior() -> Self {
        Self::new(
            "Browser.setDownloadBehavior",
            json!({"behavior": "default", "eventsEnabled": true}),
        )
    }

    pub fn cancel_download(guid: &str) -> Self {
        Self::new("Browser.cancelDownload", json!({"guid": guid}))
    }

    /// A page's or frame's events, for its file choosers (no script runs).
    pub fn page_enable() -> Self {
        Self::new("Page.enable", json!({}))
    }

    /// The page's file choosers come to us (`Page.fileChooserOpened`)
    /// instead of a dialog.
    pub fn intercept_choosers() -> Self {
        Self::new(
            "Page.setInterceptFileChooserDialog",
            json!({"enabled": true}),
        )
    }

    /// Frames of other sites in the page attach to us as they come
    /// (`Target.attachedToTarget`), each with choosers of its own.
    pub fn attach_frames() -> Self {
        Self::new(
            "Target.setAutoAttach",
            json!({"autoAttach": true, "waitForDebuggerOnStart": false, "flatten": true,
                "filter": [{"type": "iframe", "exclude": false}, {"exclude": true}]}),
        )
    }

    /// A chooser's `<input>`: its attributes (`accept`).
    pub fn describe_node(backend_node_id: i64) -> Self {
        Self::new(
            "DOM.describeNode",
            json!({"backendNodeId": backend_node_id}),
        )
    }

    /// The chosen files, as the browser sees their paths, into the input.
    pub fn set_input_files(paths: &[String], backend_node_id: i64) -> Self {
        Self::new(
            "DOM.setFileInputFiles",
            json!({"files": paths, "backendNodeId": backend_node_id}),
        )
    }

    /// Any command, for the tests that act as the person would.
    #[cfg(test)]
    pub fn new_for_test(method: &'static str, params: Value) -> Self {
        Self::new(method, params)
    }

    /// Learn about every tab: `Target.targetCreated`, `…InfoChanged` and
    /// `…Destroyed` events follow, the open tabs first.
    pub fn discover_targets() -> Self {
        Self::new("Target.setDiscoverTargets", json!({"discover": true}))
    }

    /// Every target now: `targetInfos`, as the events give them.
    pub fn targets() -> Self {
        Self::new("Target.getTargets", json!({}))
    }

    /// A new tab. Chrome puts it in the window's strip.
    pub fn create_tab(url: &str) -> Self {
        Self::new("Target.createTarget", json!({"url": url}))
    }

    pub fn close_tab(target_id: &str) -> Self {
        Self::new("Target.closeTarget", json!({"targetId": target_id}))
    }

    /// Bring a tab to the front.
    pub fn activate_tab(target_id: &str) -> Self {
        Self::new("Target.activateTarget", json!({"targetId": target_id}))
    }

    /// Talk to a tab: the answer's `sessionId` goes with its page commands
    /// (flat mode, over the same pipe).
    pub fn attach(target_id: &str) -> Self {
        Self::new(
            "Target.attachToTarget",
            json!({"targetId": target_id, "flatten": true}),
        )
    }

    /// A page command: needs the tab's session.
    pub fn navigate(url: &str) -> Self {
        Self::new("Page.navigate", json!({"url": url}))
    }

    pub fn reload() -> Self {
        Self::new("Page.reload", json!({}))
    }

    pub fn stop_loading() -> Self {
        Self::new("Page.stopLoading", json!({}))
    }

    pub fn history() -> Self {
        Self::new("Page.getNavigationHistory", json!({}))
    }

    pub fn go_to_history_entry(entry_id: i64) -> Self {
        Self::new("Page.navigateToHistoryEntry", json!({"entryId": entry_id}))
    }

    /// Types text into the page where its focus is (a page command).
    pub fn insert_text(text: &str) -> Self {
        Self::new("Input.insertText", json!({"text": text}))
    }

    /// The message's bytes (without the NUL that ends it on the wire).
    pub fn encode(&self, id: u64, session_id: Option<&str>) -> Vec<u8> {
        let mut message = json!({"id": id, "method": self.method, "params": self.params});
        if let Some(session) = session_id {
            message["sessionId"] = json!(session);
        }
        message.to_string().into_bytes()
    }
}

/// A target id as Chrome makes them: hex digits and dashes (32 characters
/// today). Anything else never reaches a command.
pub fn valid_target_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-')
}

// ----------------------------------------------------------------- framing

/// Splits a byte stream into NUL-terminated messages of at most `cap` bytes.
/// A message over the cap ends the stream's use ([`Framed::TooLong`]).
pub struct Framer {
    cap: usize,
    pending: Vec<u8>,
}

#[derive(Debug, PartialEq)]
pub enum Framed {
    Messages(Vec<Vec<u8>>),
    TooLong,
}

impl Framer {
    pub fn new(cap: usize) -> Self {
        Self {
            cap,
            pending: Vec::new(),
        }
    }

    pub fn push(&mut self, bytes: &[u8]) -> Framed {
        let mut out = Vec::new();
        for &byte in bytes {
            if byte == 0 {
                if !self.pending.is_empty() {
                    out.push(std::mem::take(&mut self.pending));
                }
            } else {
                if self.pending.len() >= self.cap {
                    return Framed::TooLong;
                }
                self.pending.push(byte);
            }
        }
        Framed::Messages(out)
    }
}

// ------------------------------------------------------------------ client

/// An event Chrome sent (a message without an `id`).
#[derive(Debug, Clone, PartialEq)]
pub struct Event {
    pub method: String,
    pub params: Value,
    pub session_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum CdpError {
    /// Chrome answered with an error (`code`, `message`).
    Chrome {
        code: i64,
        message: String,
    },
    /// The connection ended, or the answer took too long.
    Closed,
    TimedOut,
}

impl std::fmt::Display for CdpError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Chrome { code, message } => write!(f, "the browser answered {code}: {message}"),
            Self::Closed => f.write_str("the browser's control connection ended"),
            Self::TimedOut => f.write_str("the browser took too long to answer"),
        }
    }
}

type Pending = Arc<Mutex<HashMap<u64, oneshot::Sender<Result<Value, CdpError>>>>>;

/// A connection to a session's browser.
#[derive(Clone)]
pub struct Cdp {
    out: mpsc::Sender<Vec<u8>>,
    pending: Pending,
    next: Arc<AtomicU64>,
    /// Set once the connection's reading side ended.
    closed: Arc<AtomicBool>,
}

impl Cdp {
    /// Connects to `cdp.sock` and checks that the browser user is at the
    /// other end.
    pub async fn connect(
        path: &Path,
        browser_uid: u32,
    ) -> std::io::Result<(Self, mpsc::Receiver<Event>)> {
        let stream = tokio::net::UnixStream::connect(path).await?;
        let peer = stream.peer_cred()?;
        if peer.uid() != browser_uid {
            return Err(std::io::Error::new(
                std::io::ErrorKind::PermissionDenied,
                "the control socket is not the session's browser user's",
            ));
        }
        Ok(Self::over(stream))
    }

    /// The client over any byte stream (tests use an in-memory pipe).
    pub fn over<S>(stream: S) -> (Self, mpsc::Receiver<Event>)
    where
        S: AsyncRead + AsyncWrite + Send + 'static,
    {
        let (mut read, mut write) = tokio::io::split(stream);
        let (out, mut queue) = mpsc::channel::<Vec<u8>>(256);
        let (events_tx, events) = mpsc::channel::<Event>(1024);
        let pending: Pending = Arc::default();
        let closed = Arc::new(AtomicBool::new(false));

        tokio::spawn(async move {
            while let Some(mut message) = queue.recv().await {
                message.push(0);
                if write.write_all(&message).await.is_err() {
                    break;
                }
            }
        });

        let waiting = pending.clone();
        let reader_closed = closed.clone();
        tokio::spawn(async move {
            let mut framer = Framer::new(MESSAGE_CAP);
            let mut buf = vec![0u8; 64 * 1024];
            'read: loop {
                let n = match read.read(&mut buf).await {
                    Ok(0) | Err(_) => break,
                    Ok(n) => n,
                };
                let Framed::Messages(messages) = framer.push(&buf[..n]) else {
                    break;
                };
                for message in messages {
                    let Ok(value) = serde_json::from_slice::<Value>(&message) else {
                        continue;
                    };
                    if let Some(id) = value.get("id").and_then(Value::as_u64) {
                        let answer = match value.get("error") {
                            Some(error) => Err(CdpError::Chrome {
                                code: error.get("code").and_then(Value::as_i64).unwrap_or(0),
                                message: error
                                    .get("message")
                                    .and_then(Value::as_str)
                                    .unwrap_or("")
                                    .to_string(),
                            }),
                            None => Ok(value.get("result").cloned().unwrap_or(Value::Null)),
                        };
                        if let Some(sender) = waiting.lock().unwrap().remove(&id) {
                            let _ = sender.send(answer);
                        }
                    } else if let Some(method) = value.get("method").and_then(Value::as_str) {
                        let event = Event {
                            method: method.to_string(),
                            params: value.get("params").cloned().unwrap_or(Value::Null),
                            session_id: value
                                .get("sessionId")
                                .and_then(Value::as_str)
                                .map(str::to_string),
                        };
                        if events_tx.send(event).await.is_err() {
                            break 'read;
                        }
                    }
                }
            }
            // The connection ended: every caller still waiting hears it,
            // and a caller that comes after sees the flag.
            reader_closed.store(true, Ordering::SeqCst);
            let drained: Vec<_> = waiting.lock().unwrap().drain().collect();
            for (_, sender) in drained {
                let _ = sender.send(Err(CdpError::Closed));
            }
        });

        (
            Self {
                out,
                pending,
                next: Arc::new(AtomicU64::new(1)),
                closed,
            },
            events,
        )
    }

    /// Sends a command (to a tab's session when `session_id` is given) and
    /// waits for its answer's `result`.
    pub async fn call(
        &self,
        command: &Command,
        session_id: Option<&str>,
    ) -> Result<Value, CdpError> {
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        self.pending.lock().unwrap().insert(id, tx);
        if self.closed.load(Ordering::SeqCst) {
            self.pending.lock().unwrap().remove(&id);
            return Err(CdpError::Closed);
        }
        if self.out.send(command.encode(id, session_id)).await.is_err() {
            self.pending.lock().unwrap().remove(&id);
            return Err(CdpError::Closed);
        }
        match tokio::time::timeout(CALL_TIMEOUT, rx).await {
            Ok(Ok(answer)) => answer,
            Ok(Err(_)) => Err(CdpError::Closed),
            Err(_) => {
                self.pending.lock().unwrap().remove(&id);
                Err(CdpError::TimedOut)
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::DuplexStream;

    #[test]
    fn commands_encode_with_an_id_and_the_tabs_session() {
        let bytes = Command::navigate("https://example.org/").encode(7, Some("S1"));
        let value: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(
            value,
            json!({"id": 7, "method": "Page.navigate",
                   "params": {"url": "https://example.org/"}, "sessionId": "S1"})
        );
        let value: Value =
            serde_json::from_slice(&Command::create_tab("about:blank").encode(1, None)).unwrap();
        assert_eq!(
            value,
            json!({"id": 1, "method": "Target.createTarget", "params": {"url": "about:blank"}})
        );
    }

    #[test]
    fn each_command_names_its_method_and_parameters() {
        let cases = [
            (
                Command::discover_targets(),
                "Target.setDiscoverTargets",
                json!({"discover": true}),
            ),
            (
                Command::close_tab("AB-1"),
                "Target.closeTarget",
                json!({"targetId": "AB-1"}),
            ),
            (
                Command::activate_tab("AB-1"),
                "Target.activateTarget",
                json!({"targetId": "AB-1"}),
            ),
            (
                Command::attach("AB-1"),
                "Target.attachToTarget",
                json!({"targetId": "AB-1", "flatten": true}),
            ),
            (Command::reload(), "Page.reload", json!({})),
            (Command::stop_loading(), "Page.stopLoading", json!({})),
            (Command::history(), "Page.getNavigationHistory", json!({})),
            (
                Command::go_to_history_entry(5),
                "Page.navigateToHistoryEntry",
                json!({"entryId": 5}),
            ),
        ];
        for (command, method, params) in cases {
            assert_eq!((command.method, command.params), (method, params));
        }
    }

    #[test]
    fn the_package_never_builds_a_runtime_command() {
        // The builder offers no Runtime, Debugger, Emulation or Fetch
        // command: sites see an ordinary Chrome (§18.15).
        let source = include_str!("cdp.rs");
        let builder = source
            .split("// ----------------------------------------------------------------- framing")
            .next()
            .unwrap();
        for domain in [
            "\"Runtime.",
            "\"Debugger.",
            "\"Emulation.",
            "\"Fetch.",
            "\"Network.",
        ] {
            assert!(!builder.contains(&format!("new({domain}")), "{domain}");
        }
    }

    #[test]
    fn target_ids_are_hex_and_dashes() {
        assert!(valid_target_id("4F2A9C0E7B1D3A5C8E6F0A2B4C6D8E0F"));
        for bad in ["", "x", "AB/CD", "AB CD", &"A".repeat(65)] {
            assert!(!valid_target_id(bad), "{bad}");
        }
    }

    #[test]
    fn framing_splits_at_nul_across_reads() {
        let mut f = Framer::new(16);
        assert_eq!(
            f.push(b"{\"a\":1}\0{\"b"),
            Framed::Messages(vec![b"{\"a\":1}".to_vec()])
        );
        assert_eq!(
            f.push(b"\":2}\0\0"),
            Framed::Messages(vec![b"{\"b\":2}".to_vec()])
        );
        // A message over the cap is refused.
        assert_eq!(f.push(&[b'x'; 17]), Framed::TooLong);
        assert_eq!(MESSAGE_CAP, 16 * 1024 * 1024);
    }

    /// Reads one NUL-terminated message the client sent.
    async fn read_message(peer: &mut DuplexStream) -> Value {
        let mut bytes = Vec::new();
        loop {
            let b = peer.read_u8().await.unwrap();
            if b == 0 {
                return serde_json::from_slice(&bytes).unwrap();
            }
            bytes.push(b);
        }
    }

    async fn send(peer: &mut DuplexStream, value: Value) {
        let mut bytes = value.to_string().into_bytes();
        bytes.push(0);
        peer.write_all(&bytes).await.unwrap();
    }

    #[tokio::test]
    async fn a_fake_browser_answers_calls_and_sends_events() {
        let (ours, mut chrome) = tokio::io::duplex(1 << 16);
        let (cdp, mut events) = Cdp::over(ours);
        let call = {
            let cdp = cdp.clone();
            tokio::spawn(async move { cdp.call(&Command::create_tab("about:blank"), None).await })
        };
        let sent = read_message(&mut chrome).await;
        assert_eq!(sent["method"], "Target.createTarget");
        send(
            &mut chrome,
            json!({"method": "Target.targetCreated", "params": {"targetInfo": {"targetId": "AA"}}}),
        )
        .await;
        send(
            &mut chrome,
            json!({"id": sent["id"], "result": {"targetId": "AA"}}),
        )
        .await;
        assert_eq!(call.await.unwrap().unwrap(), json!({"targetId": "AA"}));
        let event = events.recv().await.unwrap();
        assert_eq!(event.method, "Target.targetCreated");
        assert_eq!(event.session_id, None);
    }

    #[tokio::test]
    async fn chromes_errors_and_a_closed_pipe_reach_the_caller() {
        let (ours, mut chrome) = tokio::io::duplex(1 << 16);
        let (cdp, _events) = Cdp::over(ours);
        let failing = {
            let cdp = cdp.clone();
            tokio::spawn(async move { cdp.call(&Command::close_tab("AA"), None).await })
        };
        let sent = read_message(&mut chrome).await;
        send(
            &mut chrome,
            json!({"id": sent["id"], "error": {"code": -32602, "message": "No target"}}),
        )
        .await;
        assert_eq!(
            failing.await.unwrap().unwrap_err(),
            CdpError::Chrome {
                code: -32602,
                message: "No target".into()
            }
        );
        let waiting = {
            let cdp = cdp.clone();
            tokio::spawn(async move { cdp.call(&Command::reload(), Some("S")).await })
        };
        let _ = read_message(&mut chrome).await;
        drop(chrome);
        assert_eq!(waiting.await.unwrap().unwrap_err(), CdpError::Closed);
        assert_eq!(
            cdp.call(&Command::reload(), None).await.unwrap_err(),
            CdpError::Closed
        );
    }

    #[tokio::test(start_paused = true)]
    async fn an_unanswered_command_times_out() {
        let (ours, _chrome) = tokio::io::duplex(1 << 16);
        let (cdp, _events) = Cdp::over(ours);
        assert_eq!(
            cdp.call(&Command::reload(), None).await.unwrap_err(),
            CdpError::TimedOut
        );
    }

    #[tokio::test]
    async fn a_socket_of_another_user_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("cdp.sock");
        let _listener = tokio::net::UnixListener::bind(&path).unwrap();
        let me = std::fs::metadata(dir.path()).unwrap();
        let uid = std::os::unix::fs::MetadataExt::uid(&me);
        assert!(Cdp::connect(&path, uid).await.is_ok());
        let error = Cdp::connect(&path, uid + 1).await.err().unwrap();
        assert_eq!(error.kind(), std::io::ErrorKind::PermissionDenied);
    }
}
