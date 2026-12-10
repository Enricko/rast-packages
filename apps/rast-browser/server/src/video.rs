//! The session's picture and input (`PROTOCOL.md`, "Video and input" and
//! "Stream socket"): one connection to the stream program's `stream.sock`,
//! the video to the window that is the viewer, and that window's acks and
//! input back to the stream program.
//!
//! The window that started or attached last is the viewer. The others stay
//! connected for the tabs and get `viewer {active: false}`; a `resume` from
//! one of them makes it the viewer again.

use std::collections::{HashMap, HashSet};
use std::io;
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use bytes::Bytes;
use serde_json::{Value, json};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::UnixStream;
use tokio::sync::mpsc;
use tokio::task::JoinHandle;

use crate::protocol::{CLIPBOARD_CAP, Cursor, InputEvent, Outgoing};

/// The longest message either side sends, kind byte included.
pub const MESSAGE_CAP: usize = 8 * 1024 * 1024;
const KIND_JSON: u8 = 0;
const KIND_FRAME: u8 = 1;
const KIND_AUDIO: u8 = 2;
/// A video frame's header: type, flags, seq, serverMs.
pub const FRAME_HEADER: usize = 14;
/// Frames one window may have waiting before more are dropped.
pub const FRAME_QUEUE: usize = 64;
/// Bytes one window may have waiting before more frames are dropped.
pub const FRAME_BYTES: usize = 16 * 1024 * 1024;
/// Places in a window's queue kept for video: sound fills only the rest.
const VIDEO_RESERVE: usize = 16;
/// The shortest time between key frames or viewer changes a window asks for.
const ASK_GAP: Duration = Duration::from_millis(500);
/// Places in the queue to the stream program kept for control messages:
/// input past this point is dropped, `pause` and `release` still go.
const CONTROL_RESERVE: usize = 64;
/// Pointer shapes kept to give a new viewer the current one.
const CURSOR_CACHE: usize = 64;
/// Messages to the stream program waiting to be written.
const OUT_QUEUE: usize = 1024;
/// The longest SDP and ICE candidate passed either way.
pub const SDP_CAP: usize = 64 * 1024;
pub const CANDIDATE_CAP: usize = 1024;
/// ICE states the stream program reports.
const RTC_STATES: [&str; 7] = [
    "new",
    "checking",
    "connected",
    "completed",
    "failed",
    "disconnected",
    "closed",
];

/// Where one window takes the video: its frames, its notes (`viewer`,
/// `cursor`), and the bytes it still holds.
#[derive(Clone)]
pub struct ViewerSink {
    pub id: u64,
    pub frames: mpsc::Sender<Bytes>,
    /// Bytes handed to the window's socket and not written yet.
    pub queued: Arc<AtomicUsize>,
    pub notes: mpsc::Sender<Outgoing>,
}

struct Viewer {
    sink: ViewerSink,
    paused: bool,
    /// When this window last asked for a key frame.
    asked_key: Option<Instant>,
    /// An ask that came inside the gap: it goes with the next frame after.
    key_waiting: bool,
    /// Serials this window has the full shape of.
    cursors: HashSet<u64>,
}

#[derive(Default)]
struct State {
    viewer: Option<Viewer>,
    /// When a `resume` last moved the picture to another window.
    switched: Option<Instant>,
    cursors: HashMap<u64, Cursor>,
    last_cursor: Option<u64>,
}

pub struct Video {
    width: u32,
    height: u32,
    out: mpsc::Sender<Value>,
    state: Mutex<State>,
    tasks: Mutex<Vec<JoinHandle<()>>>,
}

impl std::fmt::Debug for Video {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Video")
            .field("width", &self.width)
            .field("height", &self.height)
            .finish_non_exhaustive()
    }
}

impl Drop for Video {
    fn drop(&mut self) {
        for task in self.tasks.lock().unwrap().drain(..) {
            task.abort();
        }
    }
}

/// The encoder settings for the lease's element. An element RAST would not
/// lease becomes the software one.
pub fn config(element: &str) -> Value {
    let element = match element {
        "nvh264enc" | "vah264enc" => element,
        _ => "x264enc",
    };
    let hardware = element != "x264enc";
    json!({
        "type": "config",
        "element": element,
        "fps": if hardware { 60 } else { 30 },
        "kbps": 3000,
        "maxKbps": if hardware { 16000 } else { 8000 },
    })
}

impl Video {
    /// Connects to the stream program and checks with `SO_PEERCRED` that
    /// the socket is the session's stream user's.
    pub async fn connect(
        path: &Path,
        stream_uid: u32,
        element: &str,
        width: u32,
        height: u32,
    ) -> io::Result<Arc<Self>> {
        let stream = UnixStream::connect(path).await?;
        let peer = stream.peer_cred()?;
        if peer.uid() != stream_uid {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "the stream socket belongs to another user",
            ));
        }
        Ok(Self::over(stream, element, width, height))
    }

    /// Runs the link over a connected stream: `config` first, then frames
    /// and notes in, acks, input and control out.
    pub fn over<S>(stream: S, element: &str, width: u32, height: u32) -> Arc<Self>
    where
        S: AsyncRead + AsyncWrite + Send + 'static,
    {
        let (mut reader, mut writer) = tokio::io::split(stream);
        let (out, mut outbox) = mpsc::channel::<Value>(OUT_QUEUE);
        let video = Arc::new(Self {
            width,
            height,
            out,
            state: Mutex::new(State::default()),
            tasks: Mutex::new(Vec::new()),
        });
        video.send(config(element));
        let write = tokio::spawn(async move {
            while let Some(message) = outbox.recv().await {
                let bytes = message.to_string();
                if write_message(&mut writer, KIND_JSON, bytes.as_bytes())
                    .await
                    .is_err()
                {
                    return;
                }
            }
        });
        let weak = Arc::downgrade(&video);
        let read = tokio::spawn(async move {
            loop {
                match read_message(&mut reader).await {
                    Ok((kind, payload)) => {
                        let Some(video) = weak.upgrade() else {
                            return;
                        };
                        video.on_message(kind, payload);
                    }
                    Err(error) => {
                        tracing::info!("stream socket ended: {}", error.kind());
                        return;
                    }
                }
            }
        });
        video.tasks.lock().unwrap().extend([write, read]);
        video
    }

    fn send(&self, message: Value) {
        let _ = self.out.try_send(message);
    }

    /// Window `id` is the viewer and shows the page (not paused).
    pub fn is_active_viewer(&self, id: u64) -> bool {
        self.state
            .lock()
            .unwrap()
            .viewer
            .as_ref()
            .is_some_and(|v| v.sink.id == id && !v.paused)
    }

    pub fn is_viewer(&self, id: u64) -> bool {
        self.state
            .lock()
            .unwrap()
            .viewer
            .as_ref()
            .is_some_and(|v| v.sink.id == id)
    }

    // ------------------------------------------------------------ viewers

    /// The window becomes the viewer; the one before hears that it is not,
    /// and what it held down is let go.
    pub fn set_viewer(&self, sink: ViewerSink) {
        let mut state = self.state.lock().unwrap();
        let replaced = match state.viewer.take() {
            Some(old) if old.sink.id != sink.id => {
                let _ = old.sink.notes.try_send(Outgoing::Viewer { active: false });
                true
            }
            _ => false,
        };
        let _ = sink.notes.try_send(Outgoing::Viewer { active: true });
        state.viewer = Some(Viewer {
            sink,
            paused: false,
            asked_key: None,
            key_waiting: false,
            cursors: HashSet::new(),
        });
        if let Some(serial) = state.last_cursor {
            send_cursor(&mut state, serial);
        }
        // Under the lock, so the old viewer's last input goes before it.
        // A WebRTC connection belongs to one window: the new viewer makes
        // its own. (A viewer that left paused the program, which ends it.)
        if replaced {
            self.send(release());
            self.send(json!({"type": "rtc.stop"}));
        }
        self.send(json!({"type": "resume"}));
        self.send(json!({"type": "keyframe"}));
        drop(state);
    }

    /// The window left: when it was the viewer, what it held down is let
    /// go and the picture pauses.
    pub fn leave(&self, id: u64) {
        let mut state = self.state.lock().unwrap();
        if state.viewer.as_ref().is_some_and(|v| v.sink.id == id) {
            state.viewer = None;
            self.send(release());
            self.send(json!({"type": "pause"}));
        }
    }

    /// The viewer's window is hidden (once: a paused viewer's `pause`
    /// changes nothing).
    pub fn pause(&self, id: u64) {
        let mut state = self.state.lock().unwrap();
        if let Some(viewer) = state
            .viewer
            .as_mut()
            .filter(|v| v.sink.id == id && !v.paused)
        {
            viewer.paused = true;
            self.send(json!({"type": "pause"}));
        }
        drop(state);
    }

    /// A window is shown: the paused viewer goes on, another window
    /// becomes it (at most one change per [`ASK_GAP`]). A viewer that is
    /// not paused changes nothing.
    pub fn resume(&self, sink: ViewerSink) {
        let mut state = self.state.lock().unwrap();
        if let Some(viewer) = state.viewer.as_mut().filter(|v| v.sink.id == sink.id) {
            if !viewer.paused {
                return;
            }
            viewer.paused = false;
            drop(state);
            self.send(json!({"type": "resume"}));
            self.send(json!({"type": "keyframe"}));
        } else {
            let now = Instant::now();
            if state.switched.is_some_and(|at| now - at < ASK_GAP) {
                return;
            }
            state.switched = Some(now);
            drop(state);
            self.set_viewer(sink);
        }
    }

    /// The viewer's ack, with the bytes its socket still holds. Like
    /// input, it leaves room for `pause` and `release`.
    pub fn ack(&self, id: u64, seq: u32) {
        let state = self.state.lock().unwrap();
        let Some(viewer) = state.viewer.as_ref().filter(|v| v.sink.id == id) else {
            return;
        };
        if self.out.capacity() < CONTROL_RESERVE {
            return;
        }
        let queued = viewer.sink.queued.load(Ordering::SeqCst);
        self.send(json!({"type": "ack", "seq": seq, "queued": queued}));
    }

    /// The viewer asks for a key frame (after a decoding error): at most
    /// one per [`ASK_GAP`]; an ask inside the gap goes with the first frame
    /// after it.
    pub fn keyframe(&self, id: u64) {
        let mut state = self.state.lock().unwrap();
        let Some(viewer) = state.viewer.as_mut().filter(|v| v.sink.id == id) else {
            return;
        };
        let now = Instant::now();
        if viewer.asked_key.is_some_and(|at| now - at < ASK_GAP) {
            viewer.key_waiting = true;
            return;
        }
        viewer.asked_key = Some(now);
        viewer.key_waiting = false;
        drop(state);
        self.send(json!({"type": "keyframe"}));
    }

    /// The viewer's input, held to the screen. The check and the send
    /// happen under the lock, so no key from an old viewer follows the
    /// `release` a new one brings. When the queue to the stream program is
    /// nearly full, input waits out rather than control.
    pub fn input(&self, id: u64, event: &InputEvent) {
        let state = self.state.lock().unwrap();
        if !state.viewer.as_ref().is_some_and(|v| v.sink.id == id)
            || self.out.capacity() < CONTROL_RESERVE
        {
            return;
        }
        if let Some(message) = event.clamped(self.width, self.height) {
            self.send(message);
        }
        drop(state);
    }

    /// The viewer's clipboard text for the page (`paste`: then Ctrl+V).
    /// Dropped from other windows and while paused.
    pub fn clipboard(&self, id: u64, text: &str, paste: bool) {
        let state = self.state.lock().unwrap();
        if text.is_empty()
            || text.len() > CLIPBOARD_CAP
            || !state
                .viewer
                .as_ref()
                .is_some_and(|v| v.sink.id == id && !v.paused)
            || self.out.capacity() < CONTROL_RESERVE
        {
            return;
        }
        self.send(json!({"type": "clipboard", "text": text, "paste": paste}));
        drop(state);
    }

    /// A WebRTC message of the viewer, built by the caller with only its
    /// known fields. Dropped from other windows and while paused.
    pub fn rtc(&self, id: u64, message: Value) {
        let state = self.state.lock().unwrap();
        if !state
            .viewer
            .as_ref()
            .is_some_and(|v| v.sink.id == id && !v.paused)
            || self.out.capacity() < CONTROL_RESERVE
        {
            return;
        }
        self.send(message);
        drop(state);
    }

    // ------------------------------------------------- from the program

    fn on_message(&self, kind: u8, payload: Vec<u8>) {
        match kind {
            KIND_FRAME => self.on_frame(Bytes::from(payload)),
            KIND_AUDIO => self.on_audio(Bytes::from(payload)),
            KIND_JSON => {
                if let Ok(value) = serde_json::from_slice::<Value>(&payload) {
                    self.on_note(value);
                }
            }
            _ => {}
        }
    }

    fn on_frame(&self, frame: Bytes) {
        if frame.len() <= FRAME_HEADER || frame[0] != 1 {
            return;
        }
        let mut state = self.state.lock().unwrap();
        let Some(viewer) = state.viewer.as_mut().filter(|v| !v.paused) else {
            return;
        };
        // A key frame asked for inside the gap goes now that it is over.
        let now = Instant::now();
        if viewer.key_waiting && viewer.asked_key.is_none_or(|at| now - at >= ASK_GAP) {
            viewer.key_waiting = false;
            viewer.asked_key = Some(now);
            self.send(json!({"type": "keyframe"}));
        }
        let size = frame.len();
        let before = viewer.sink.queued.fetch_add(size, Ordering::SeqCst);
        if before + size > FRAME_BYTES || viewer.sink.frames.try_send(frame).is_err() {
            // The window is far behind: what follows needs a key frame.
            viewer.sink.queued.fetch_sub(size, Ordering::SeqCst);
            drop(state);
            self.send(json!({"type": "keyframe"}));
        }
    }

    /// One Opus packet (binary type 3) for the viewer. When the window is
    /// behind it is dropped: sound skips, and no key frame is needed. The
    /// last [`VIDEO_RESERVE`] places in the queue stay for video.
    fn on_audio(&self, frame: Bytes) {
        if frame.len() <= FRAME_HEADER || frame[0] != 3 {
            return;
        }
        let state = self.state.lock().unwrap();
        let Some(viewer) = state.viewer.as_ref().filter(|v| !v.paused) else {
            return;
        };
        if viewer.sink.frames.capacity() <= VIDEO_RESERVE {
            return;
        }
        let size = frame.len();
        let before = viewer.sink.queued.fetch_add(size, Ordering::SeqCst);
        if before + size > FRAME_BYTES || viewer.sink.frames.try_send(frame).is_err() {
            viewer.sink.queued.fetch_sub(size, Ordering::SeqCst);
        }
    }

    fn on_note(&self, value: Value) {
        match value["type"].as_str() {
            Some("cursor") => {
                if let Ok(cursor) = serde_json::from_value::<Cursor>(value) {
                    self.on_cursor(cursor);
                }
            }
            Some("hello") => {
                tracing::info!(
                    width = value["width"].as_u64().unwrap_or(0),
                    height = value["height"].as_u64().unwrap_or(0),
                    "the stream program is ready"
                );
            }
            Some("clipboard") => {
                // What the page copied: to the shown viewer only.
                if let Some(text) = value["text"]
                    .as_str()
                    .filter(|t| !t.is_empty() && t.len() <= CLIPBOARD_CAP)
                {
                    let state = self.state.lock().unwrap();
                    if let Some(viewer) = state.viewer.as_ref().filter(|v| !v.paused) {
                        let _ = viewer.sink.notes.try_send(Outgoing::Clipboard {
                            text: text.to_string(),
                        });
                    }
                }
            }
            Some("rtc.offer" | "rtc.candidate" | "rtc.state" | "rtc.channel") => {
                if let Some(note) = rtc_note(&value) {
                    let state = self.state.lock().unwrap();
                    if let Some(viewer) = state.viewer.as_ref().filter(|v| !v.paused) {
                        let _ = viewer.sink.notes.try_send(note);
                    }
                }
            }
            Some("error") => {
                let code = value["code"].as_str().unwrap_or("unknown");
                let code: String = code
                    .chars()
                    .filter(|c| c.is_ascii_alphanumeric() || *c == '_')
                    .take(32)
                    .collect();
                tracing::warn!(code = %code, "the stream program reported an error");
            }
            _ => {}
        }
    }

    fn on_cursor(&self, cursor: Cursor) {
        let mut state = self.state.lock().unwrap();
        if cursor.is_full() {
            if state.cursors.len() >= CURSOR_CACHE && !state.cursors.contains_key(&cursor.serial) {
                state.cursors.clear();
                if let Some(viewer) = state.viewer.as_mut() {
                    viewer.cursors.clear();
                }
            }
            state.cursors.insert(cursor.serial, cursor.clone());
        } else if cursor != Cursor::named(cursor.serial)
            || !state.cursors.contains_key(&cursor.serial)
        {
            // A full shape with odd fields, or a serial whose shape never
            // came in full.
            return;
        }
        state.last_cursor = Some(cursor.serial);
        send_cursor(&mut state, cursor.serial);
    }
}

/// A WebRTC note of the stream program as the window gets it; `None` when
/// a field is missing, too long or unknown.
fn rtc_note(value: &Value) -> Option<Outgoing> {
    match value["type"].as_str()? {
        "rtc.offer" => {
            let sdp = value["sdp"].as_str().filter(|s| s.len() <= SDP_CAP)?;
            Some(Outgoing::RtcOffer {
                sdp: sdp.to_string(),
            })
        }
        "rtc.candidate" => {
            let candidate = value["candidate"]
                .as_str()
                .filter(|c| c.len() <= CANDIDATE_CAP)?;
            let mline = u32::try_from(value["sdpMLineIndex"].as_u64()?).ok()?;
            Some(Outgoing::RtcCandidate {
                candidate: candidate.to_string(),
                sdp_m_line_index: mline,
            })
        }
        "rtc.state" => {
            let state = value["state"].as_str()?;
            RTC_STATES.contains(&state).then(|| Outgoing::RtcState {
                state: state.to_string(),
            })
        }
        "rtc.channel" => Some(Outgoing::RtcChannel {
            open: value["open"].as_bool()?,
        }),
        _ => None,
    }
}

/// Lets go of every key and button the viewer held.
fn release() -> Value {
    json!({"type": "input", "kind": "release"})
}

/// The shape `serial` to the viewer: in full the first time, by serial
/// after. A serial whose shape was never seen in full is not sent.
fn send_cursor(state: &mut State, serial: u64) {
    let full = state.cursors.get(&serial).cloned();
    let Some(viewer) = state.viewer.as_mut() else {
        return;
    };
    let message = if viewer.cursors.contains(&serial) {
        Cursor::named(serial)
    } else if let Some(full) = full {
        viewer.cursors.insert(serial);
        full
    } else {
        return;
    };
    let _ = viewer.sink.notes.try_send(Outgoing::Cursor(message));
}

// ------------------------------------------------------------- framing

/// One message: `u32` big-endian length of the kind byte and the payload,
/// the kind, the payload. Longer than [`MESSAGE_CAP`] or empty: an error.
pub async fn read_message<R: AsyncRead + Unpin>(reader: &mut R) -> io::Result<(u8, Vec<u8>)> {
    let size = reader.read_u32().await? as usize;
    if size == 0 || size > MESSAGE_CAP {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "a message of an odd size",
        ));
    }
    let kind = reader.read_u8().await?;
    let mut payload = vec![0; size - 1];
    reader.read_exact(&mut payload).await?;
    Ok((kind, payload))
}

pub async fn write_message<W: AsyncWrite + Unpin>(
    writer: &mut W,
    kind: u8,
    payload: &[u8],
) -> io::Result<()> {
    let size = payload.len() + 1;
    if size > MESSAGE_CAP {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "a message too long",
        ));
    }
    let mut bytes = Vec::with_capacity(size + 4);
    bytes.extend_from_slice(&(size as u32).to_be_bytes());
    bytes.push(kind);
    bytes.extend_from_slice(payload);
    writer.write_all(&bytes).await?;
    writer.flush().await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;
    use tokio::io::DuplexStream;

    /// The stream program's end of the socket.
    struct Program {
        peer: DuplexStream,
    }

    impl Program {
        async fn next(&mut self) -> Value {
            let (kind, payload) =
                tokio::time::timeout(Duration::from_secs(2), read_message(&mut self.peer))
                    .await
                    .expect("a message in time")
                    .unwrap();
            assert_eq!(kind, KIND_JSON);
            serde_json::from_slice(&payload).unwrap()
        }

        async fn frame(&mut self, seq: u32, key: bool, data: &[u8]) {
            let mut bytes = vec![1, u8::from(key)];
            bytes.extend_from_slice(&seq.to_be_bytes());
            bytes.extend_from_slice(&1234.5f64.to_be_bytes());
            bytes.extend_from_slice(data);
            write_message(&mut self.peer, KIND_FRAME, &bytes)
                .await
                .unwrap();
        }

        async fn note(&mut self, value: Value) {
            write_message(&mut self.peer, KIND_JSON, value.to_string().as_bytes())
                .await
                .unwrap();
        }
    }

    struct Window {
        sink: ViewerSink,
        frames: mpsc::Receiver<Bytes>,
        notes: mpsc::Receiver<Outgoing>,
    }

    fn window(id: u64) -> Window {
        let (frames_tx, frames) = mpsc::channel(FRAME_QUEUE);
        let (notes_tx, notes) = mpsc::channel(64);
        Window {
            sink: ViewerSink {
                id,
                frames: frames_tx,
                queued: Arc::new(AtomicUsize::new(0)),
                notes: notes_tx,
            },
            frames,
            notes,
        }
    }

    fn link(element: &str) -> (Arc<Video>, Program) {
        let (ours, theirs) = tokio::io::duplex(1 << 20);
        (
            Video::over(ours, element, 1280, 720),
            Program { peer: theirs },
        )
    }

    async fn note_in(window: &mut Window) -> Option<Outgoing> {
        tokio::time::timeout(Duration::from_secs(2), window.notes.recv())
            .await
            .expect("a note in time")
    }

    async fn frame_in(window: &mut Window) -> Bytes {
        tokio::time::timeout(Duration::from_secs(2), window.frames.recv())
            .await
            .expect("a frame in time")
            .unwrap()
    }

    #[test]
    fn the_config_follows_the_lease() {
        assert_eq!(config("nvh264enc")["element"], "nvh264enc");
        assert_eq!(config("nvh264enc")["fps"], 60);
        assert_eq!(config("vah264enc")["element"], "vah264enc");
        assert_eq!(config("x264enc")["fps"], 30);
        assert_eq!(config("x264enc")["maxKbps"], 8000);
        // Nothing else reaches the program's pipeline.
        assert_eq!(config("filesrc location=/etc/shadow")["element"], "x264enc");
    }

    #[tokio::test]
    async fn config_comes_first_and_a_viewer_gets_frames_with_resume_and_a_key_frame() {
        let (video, mut program) = link("nvh264enc");
        assert_eq!(program.next().await["type"], "config");
        let mut w = window(1);
        video.set_viewer(w.sink.clone());
        assert_eq!(program.next().await, json!({"type": "resume"}));
        assert_eq!(program.next().await, json!({"type": "keyframe"}));
        assert!(matches!(
            note_in(&mut w).await,
            Some(Outgoing::Viewer { active: true })
        ));
        program.frame(0, true, b"\0\0\0\x01\x67").await;
        let frame = frame_in(&mut w).await;
        assert_eq!(&frame[..2], &[1, 1]);
        assert_eq!(frame.len(), FRAME_HEADER + 5);
        assert_eq!(w.sink.queued.load(Ordering::SeqCst), frame.len());
        // The window wrote it; its ack carries what it still holds.
        w.sink.queued.fetch_sub(frame.len(), Ordering::SeqCst);
        video.ack(1, 0);
        assert_eq!(
            program.next().await,
            json!({"type": "ack", "seq": 0, "queued": 0})
        );
    }

    #[tokio::test]
    async fn without_a_viewer_or_while_paused_no_frame_goes_out() {
        let (video, mut program) = link("x264enc");
        program.next().await; // config
        program.frame(0, true, b"data").await;
        // Read and dropped before there is a viewer.
        tokio::time::sleep(Duration::from_millis(50)).await;
        let mut w = window(1);
        video.set_viewer(w.sink.clone());
        program.next().await;
        program.next().await;
        video.pause(1);
        video.pause(1);
        assert_eq!(program.next().await, json!({"type": "pause"}));
        program.frame(1, false, b"data").await;
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(w.frames.try_recv().is_err());
        video.resume(w.sink.clone());
        assert_eq!(program.next().await, json!({"type": "resume"}));
        assert_eq!(program.next().await, json!({"type": "keyframe"}));
        program.frame(2, true, b"data").await;
        assert_eq!(frame_in(&mut w).await[5], 2);
        // A frame too short for its header is dropped.
        write_message(&mut program.peer, KIND_FRAME, &[1, 0, 0])
            .await
            .unwrap();
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(w.frames.try_recv().is_err());
    }

    #[tokio::test]
    async fn a_new_window_takes_the_video_and_only_the_viewer_acks_and_types() {
        let (video, mut program) = link("x264enc");
        program.next().await;
        let mut first = window(1);
        let mut second = window(2);
        video.set_viewer(first.sink.clone());
        program.next().await;
        program.next().await;
        video.set_viewer(second.sink.clone());
        // What the first window held down is let go, and its WebRTC ends.
        assert_eq!(
            program.next().await,
            json!({"type": "input", "kind": "release"})
        );
        assert_eq!(program.next().await, json!({"type": "rtc.stop"}));
        program.next().await;
        program.next().await;
        assert!(matches!(
            note_in(&mut first).await,
            Some(Outgoing::Viewer { active: true })
        ));
        assert!(matches!(
            note_in(&mut first).await,
            Some(Outgoing::Viewer { active: false })
        ));
        // The old window's ack, key frame request and input are dropped.
        video.ack(1, 9);
        video.keyframe(1);
        video.input(1, &InputEvent::Release);
        video.input(2, &InputEvent::Move { x: 5000.0, y: 10.0 });
        assert_eq!(
            program.next().await,
            json!({"type": "input", "kind": "move", "x": 1279, "y": 10})
        );
        // Leaving releases and pauses only when the viewer leaves.
        video.leave(1);
        video.leave(2);
        assert_eq!(
            program.next().await,
            json!({"type": "input", "kind": "release"})
        );
        assert_eq!(program.next().await, json!({"type": "pause"}));
        program.frame(0, true, b"x").await;
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(second.frames.try_recv().is_err());
        assert!(first.frames.try_recv().is_err());
    }

    #[tokio::test]
    async fn asks_for_key_frames_and_viewer_changes_are_spaced_out() {
        let (video, mut program) = link("x264enc");
        program.next().await;
        let mut first = window(1);
        let second = window(2);
        video.set_viewer(first.sink.clone());
        program.next().await;
        program.next().await;
        // A viewer that is not paused: `resume` changes nothing.
        video.resume(first.sink.clone());
        // Two key frame asks in a row: one goes.
        video.keyframe(1);
        video.keyframe(1);
        // Another window takes over once; a second change right after waits.
        video.resume(second.sink.clone());
        video.resume(first.sink.clone());
        video.input(1, &InputEvent::Move { x: 1.0, y: 1.0 });
        video.input(2, &InputEvent::Move { x: 2.0, y: 2.0 });
        assert_eq!(program.next().await, json!({"type": "keyframe"}));
        assert_eq!(program.next().await["kind"], "release");
        assert_eq!(program.next().await, json!({"type": "rtc.stop"}));
        assert_eq!(program.next().await, json!({"type": "resume"}));
        assert_eq!(program.next().await, json!({"type": "keyframe"}));
        assert_eq!(program.next().await["x"], 2);
        let _ = note_in(&mut first).await; // active
        assert!(matches!(
            note_in(&mut first).await,
            Some(Outgoing::Viewer { active: false })
        ));
    }

    #[tokio::test]
    async fn a_key_frame_ask_inside_the_gap_goes_with_the_first_frame_after_it() {
        let (video, mut program) = link("x264enc");
        program.next().await;
        let mut w = window(1);
        video.set_viewer(w.sink.clone());
        program.next().await;
        program.next().await;
        video.keyframe(1);
        assert_eq!(program.next().await, json!({"type": "keyframe"}));
        video.keyframe(1);
        // A frame inside the gap: the ask still waits.
        program.frame(0, false, b"x").await;
        frame_in(&mut w).await;
        tokio::time::sleep(ASK_GAP).await;
        program.frame(1, false, b"x").await;
        frame_in(&mut w).await;
        assert_eq!(program.next().await, json!({"type": "keyframe"}));
    }

    #[tokio::test]
    async fn a_window_holding_too_many_bytes_drops_the_frame() {
        let (video, mut program) = link("x264enc");
        program.next().await;
        let mut w = window(1);
        video.set_viewer(w.sink.clone());
        program.next().await;
        program.next().await;
        w.sink.queued.store(FRAME_BYTES - 10, Ordering::SeqCst);
        program.frame(0, true, &[0; 64]).await;
        assert_eq!(program.next().await, json!({"type": "keyframe"}));
        assert!(w.frames.try_recv().is_err());
        assert_eq!(w.sink.queued.load(Ordering::SeqCst), FRAME_BYTES - 10);
    }

    #[tokio::test]
    async fn a_full_window_drops_the_frame_and_asks_for_a_key_frame() {
        let (video, mut program) = link("x264enc");
        program.next().await;
        let (frames_tx, _frames) = mpsc::channel(1);
        let (notes_tx, _notes) = mpsc::channel(8);
        let sink = ViewerSink {
            id: 1,
            frames: frames_tx,
            queued: Arc::new(AtomicUsize::new(0)),
            notes: notes_tx,
        };
        video.set_viewer(sink.clone());
        program.next().await;
        program.next().await;
        program.frame(0, true, b"one").await;
        program.frame(1, false, b"two").await;
        assert_eq!(program.next().await, json!({"type": "keyframe"}));
        assert_eq!(sink.queued.load(Ordering::SeqCst), FRAME_HEADER + 3);
    }

    #[tokio::test]
    async fn audio_reaches_the_viewer_and_a_full_window_drops_it_quietly() {
        let (video, mut program) = link("x264enc");
        program.next().await;
        let audio = |seq: u8, data: &[u8]| {
            let mut bytes = vec![3, 0, 0, 0, 0, seq];
            bytes.extend_from_slice(&5.0f64.to_be_bytes());
            bytes.extend_from_slice(data);
            bytes
        };
        // Before there is a viewer: dropped.
        write_message(&mut program.peer, KIND_AUDIO, &audio(0, b"op"))
            .await
            .unwrap();
        tokio::time::sleep(Duration::from_millis(50)).await;
        // One place above video's reserve.
        let (frames_tx, mut frames) = mpsc::channel(VIDEO_RESERVE + 1);
        let (notes_tx, _notes) = mpsc::channel(8);
        let sink = ViewerSink {
            id: 1,
            frames: frames_tx,
            queued: Arc::new(AtomicUsize::new(0)),
            notes: notes_tx,
        };
        video.set_viewer(sink.clone());
        assert_eq!(program.next().await, json!({"type": "resume"}));
        assert_eq!(program.next().await, json!({"type": "keyframe"}));
        write_message(&mut program.peer, KIND_AUDIO, &audio(1, b"op"))
            .await
            .unwrap();
        // Only video's reserve is left: the second packet is dropped, no key
        // frame asked.
        write_message(&mut program.peer, KIND_AUDIO, &audio(2, b"us"))
            .await
            .unwrap();
        // A video frame type under the audio kind is refused.
        write_message(
            &mut program.peer,
            KIND_AUDIO,
            &[1, 0, 0, 0, 0, 9, 0, 0, 0, 0, 0, 0, 0, 0, 1],
        )
        .await
        .unwrap();
        tokio::time::sleep(Duration::from_millis(50)).await;
        let got = frames.try_recv().unwrap();
        assert_eq!((got[0], got[5], &got[FRAME_HEADER..]), (3, 1, &b"op"[..]));
        assert!(frames.try_recv().is_err());
        assert_eq!(sink.queued.load(Ordering::SeqCst), got.len());
        video.ack(1, 0);
        assert_eq!(program.next().await["type"], "ack");
    }

    #[tokio::test]
    async fn webrtc_goes_between_the_viewer_and_the_program_only() {
        let (video, mut program) = link("nvh264enc");
        program.next().await; // config
        let mut a = window(1);
        let mut b = window(2);
        video.set_viewer(a.sink.clone());
        program.next().await; // resume
        program.next().await; // keyframe
        let _ = note_in(&mut a).await; // viewer
        // Only the viewer's messages pass.
        video.rtc(2, json!({"type": "rtc.start"}));
        video.rtc(1, json!({"type": "rtc.start"}));
        assert_eq!(program.next().await, json!({"type": "rtc.start"}));
        // The program's offer and candidates reach the viewer as notes.
        program
            .note(json!({"type": "rtc.offer", "sdp": "v=0\r\n"}))
            .await;
        program
            .note(json!({"type": "rtc.candidate", "candidate": "candidate:1 1 udp 1 100.64.0.1 5000 typ host", "sdpMLineIndex": 0}))
            .await;
        program
            .note(json!({"type": "rtc.state", "state": "connected"}))
            .await;
        program
            .note(json!({"type": "rtc.state", "state": "odd"}))
            .await;
        program
            .note(json!({"type": "rtc.offer", "sdp": "x".repeat(SDP_CAP + 1)}))
            .await;
        program
            .note(json!({"type": "rtc.channel", "open": true}))
            .await;
        assert!(
            matches!(note_in(&mut a).await, Some(Outgoing::RtcOffer { sdp }) if sdp == "v=0\r\n")
        );
        assert!(matches!(
            note_in(&mut a).await,
            Some(Outgoing::RtcCandidate {
                sdp_m_line_index: 0,
                ..
            })
        ));
        assert!(
            matches!(note_in(&mut a).await, Some(Outgoing::RtcState { state }) if state == "connected")
        );
        assert!(matches!(
            note_in(&mut a).await,
            Some(Outgoing::RtcChannel { open: true })
        ));
        assert!(b.notes.try_recv().is_err());
        // Another window takes the picture: the program ends R first.
        video.set_viewer(b.sink.clone());
        assert_eq!(program.next().await["kind"], "release");
        assert_eq!(program.next().await, json!({"type": "rtc.stop"}));
        assert_eq!(program.next().await, json!({"type": "resume"}));
        // A paused viewer's WebRTC messages are dropped.
        program.next().await; // keyframe
        video.pause(2);
        assert_eq!(program.next().await, json!({"type": "pause"}));
        video.rtc(2, json!({"type": "rtc.start"}));
        video.resume(b.sink.clone());
        assert_eq!(program.next().await, json!({"type": "resume"}));
    }

    #[tokio::test]
    async fn the_clipboard_goes_between_the_viewer_and_the_program_only() {
        let (video, mut program) = link("nvh264enc");
        program.next().await; // config
        let mut a = window(1);
        let mut b = window(2);
        video.set_viewer(a.sink.clone());
        program.next().await; // resume
        program.next().await; // keyframe
        let _ = note_in(&mut a).await; // viewer
        video.clipboard(2, "not the viewer", true);
        video.clipboard(1, "", true);
        video.clipboard(1, &"x".repeat(CLIPBOARD_CAP + 1), false);
        video.clipboard(1, "from the device", true);
        assert_eq!(
            program.next().await,
            json!({"type": "clipboard", "text": "from the device", "paste": true})
        );
        program
            .note(json!({"type": "clipboard", "text": "x".repeat(CLIPBOARD_CAP + 1)}))
            .await;
        program.note(json!({"type": "clipboard", "text": 5})).await;
        program
            .note(json!({"type": "clipboard", "text": "from the page"}))
            .await;
        assert!(
            matches!(note_in(&mut a).await, Some(Outgoing::Clipboard { text }) if text == "from the page")
        );
        assert!(b.notes.try_recv().is_err());
        // A paused viewer gets nothing and sends nothing.
        video.pause(1);
        assert_eq!(program.next().await, json!({"type": "pause"}));
        video.clipboard(1, "hidden", false);
        program
            .note(json!({"type": "clipboard", "text": "copied"}))
            .await;
        // The note is read while the viewer is still paused.
        tokio::time::sleep(Duration::from_millis(100)).await;
        video.resume(a.sink.clone());
        assert_eq!(program.next().await, json!({"type": "resume"}));
        while let Ok(note) = a.notes.try_recv() {
            assert!(!matches!(note, Outgoing::Clipboard { .. }), "{note:?}");
        }
    }

    #[tokio::test]
    async fn cursors_go_in_full_once_per_window_and_by_serial_after() {
        let (video, mut program) = link("x264enc");
        program.next().await;
        let mut w = window(1);
        video.set_viewer(w.sink.clone());
        let _ = note_in(&mut w).await; // viewer
        let shape = json!({"type": "cursor", "serial": 4, "width": 2, "height": 2,
            "xhot": 0, "yhot": 1, "rgba": "A".repeat(24)});
        program.note(shape.clone()).await;
        let Some(Outgoing::Cursor(first)) = note_in(&mut w).await else {
            panic!()
        };
        assert!(first.is_full());
        program.note(json!({"type": "cursor", "serial": 4})).await;
        let Some(Outgoing::Cursor(again)) = note_in(&mut w).await else {
            panic!()
        };
        assert_eq!(again, Cursor::named(4));
        // A serial never seen in full is not sent; an odd shape is dropped.
        program.note(json!({"type": "cursor", "serial": 5})).await;
        program
            .note(
                json!({"type": "cursor", "serial": 6, "width": 500, "height": 2,
            "xhot": 0, "yhot": 0, "rgba": "AAAA"}),
            )
            .await;
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(w.notes.try_recv().is_err());
        // A new viewer gets the current shape in full at once.
        let mut other = window(2);
        video.set_viewer(other.sink.clone());
        let _ = note_in(&mut other).await; // viewer
        let Some(Outgoing::Cursor(current)) = note_in(&mut other).await else {
            panic!()
        };
        assert!(current.is_full() && current.serial == 4);
    }

    #[tokio::test]
    async fn framing_refuses_empty_and_oversized_messages() {
        let (mut a, mut b) = tokio::io::duplex(64);
        tokio::spawn(async move {
            a.write_all(&0u32.to_be_bytes()).await.unwrap();
        });
        assert!(read_message(&mut b).await.is_err());
        let (mut a, mut b) = tokio::io::duplex(64);
        tokio::spawn(async move {
            a.write_all(&((MESSAGE_CAP + 1) as u32).to_be_bytes())
                .await
                .unwrap();
        });
        assert!(read_message(&mut b).await.is_err());
        let mut sink = Vec::new();
        assert!(
            write_message(&mut sink, 0, &vec![0; MESSAGE_CAP])
                .await
                .is_err()
        );
        write_message(&mut sink, 1, b"ab").await.unwrap();
        assert_eq!(sink, [0, 0, 0, 3, 1, b'a', b'b']);
    }

    #[tokio::test]
    async fn the_peer_must_be_the_stream_user() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("stream.sock");
        let listener = tokio::net::UnixListener::bind(&path).unwrap();
        tokio::spawn(async move {
            let _keep = listener.accept().await;
            tokio::time::sleep(Duration::from_secs(5)).await;
        });
        // SAFETY: geteuid has no preconditions.
        let me = unsafe { libc_geteuid() };
        let error = Video::connect(&path, me.wrapping_add(1), "x264enc", 1280, 720)
            .await
            .unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::PermissionDenied);
        assert!(
            Video::connect(&path, me, "x264enc", 1280, 720)
                .await
                .is_ok()
        );
    }

    unsafe extern "C" {
        #[link_name = "geteuid"]
        fn libc_geteuid() -> u32;
    }
}
