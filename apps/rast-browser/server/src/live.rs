//! A running session as the package holds it: the DevTools connection, the
//! tabs, its downloads and file choosers, and the channel that tells every
//! window of the account what happens. Commands from the window become CDP
//! commands here.
//!
//! Every tab is attached as soon as Chrome reports it, with its page events
//! on (for its file choosers, no script runs) and its frames of other sites
//! attached in turn (`Target.setAutoAttach`).

use std::sync::Mutex;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use serde_json::Value;
use tokio::sync::{broadcast, mpsc, watch};
use tokio::task::JoinHandle;

use crate::address::{self, Opens};
use crate::cdp::{Cdp, CdpError, Command, Event, valid_target_id};
use crate::downloads::{self, Downloads};
use crate::host::{Host, SessionInfo};
use crate::protocol::{Browser, DeviceFile, EncoderInfo, Outgoing, TEXT_CAP};
use crate::tabs::{self, MAX_TABS, Tabs};
use crate::uploads::{self, Uploads};
use crate::video::Video;

/// How long a change of front tab waits before Chrome hears it: a burst
/// (the tabs replayed at the start) ends in one switch.
const FRONT_SETTLE: Duration = Duration::from_millis(100);

/// Chrome restores the last tabs a moment after it answers (later with a
/// large profile): the start waits until the pages stay the same this long,
/// asking every [`RESTORE_POLL`], for at most [`RESTORE_WAIT`].
#[cfg(not(test))]
const RESTORE_STILL: Duration = Duration::from_millis(300);
#[cfg(test)]
const RESTORE_STILL: Duration = Duration::from_millis(20);
const RESTORE_POLL: Duration = Duration::from_millis(100);
#[cfg(not(test))]
const RESTORE_WAIT: Duration = Duration::from_secs(3);
#[cfg(test)]
const RESTORE_WAIT: Duration = Duration::from_millis(300);

/// A command that failed, in words for the window.
#[derive(Debug, Clone, PartialEq)]
pub struct CmdError {
    pub code: &'static str,
    pub message: String,
}

impl CmdError {
    fn new(code: &'static str, message: &str) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }

    pub fn into_message(self) -> Outgoing {
        Outgoing::error(self.code, &self.message)
    }
}

impl From<CdpError> for CmdError {
    fn from(error: CdpError) -> Self {
        match error {
            CdpError::Closed => Self::new("browser_closed", "The browser has ended."),
            CdpError::TimedOut => Self::new(
                "browser_slow",
                "The browser is busy. Try again in a moment.",
            ),
            CdpError::Chrome { .. } => {
                Self::new("browser_refused", "The browser refused that request.")
            }
        }
    }
}

pub struct Live {
    pub info: SessionInfo,
    /// When the package took the session up.
    pub born: Instant,
    cdp: Cdp,
    /// The picture and input; none when the stream socket could not be
    /// reached.
    video: Option<std::sync::Arc<Video>>,
    tabs: tokio::sync::Mutex<Tabs>,
    tx: broadcast::Sender<Outgoing>,
    ended: Mutex<Option<Outgoing>>,
    /// Windows attached now (the idle timer runs while there are none).
    viewers: AtomicUsize,
    pump: Mutex<Option<JoinHandle<()>>>,
    idle: Mutex<Option<JoinHandle<()>>>,
    /// The tab Chrome should bring to the front, for [`bring_to_front`].
    front: watch::Sender<Option<String>>,
    fronter: Mutex<Option<JoinHandle<()>>>,
    downloads: std::sync::Arc<Downloads>,
    uploads: std::sync::Arc<Uploads>,
    /// One attach at a time, so a tab never gets two sessions.
    attaching: tokio::sync::Mutex<()>,
}

impl std::fmt::Debug for Live {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Live")
            .field("session", &self.info.session_id)
            .finish_non_exhaustive()
    }
}

impl Live {
    /// Takes over a connected browser: asks for its tabs and follows its
    /// events. `on_closed` runs once when the DevTools connection ends.
    pub async fn start(
        info: SessionInfo,
        cdp: Cdp,
        mut events: mpsc::Receiver<Event>,
        video: Option<std::sync::Arc<Video>>,
        host: Host,
        on_closed: impl FnOnce() + Send + 'static,
    ) -> Result<std::sync::Arc<Self>, CmdError> {
        let (tx, _) = broadcast::channel(256);
        let (front, wanted) = watch::channel(None);
        let downloads = Downloads::new(
            downloads::Place {
                host: host.clone(),
                user: info.user_id,
                folder: info.folders.downloads.clone(),
                in_browser: info.folders.downloads_in_browser.clone(),
                owner: info.peers.browser_uid,
            },
            cdp.clone(),
            tx.clone(),
        );
        let uploads = Uploads::new(
            uploads::Place {
                host,
                user: info.user_id,
                folder: info.folders.uploads.clone(),
                in_browser: info.folders.uploads_in_browser.clone(),
            },
            cdp.clone(),
            tx.clone(),
        );
        let live = std::sync::Arc::new(Self {
            info,
            born: Instant::now(),
            cdp,
            video,
            tabs: tokio::sync::Mutex::new(Tabs::default()),
            tx,
            ended: Mutex::new(None),
            viewers: AtomicUsize::new(0),
            pump: Mutex::new(None),
            idle: Mutex::new(None),
            front,
            fronter: Mutex::new(None),
            downloads,
            uploads,
            attaching: tokio::sync::Mutex::new(()),
        });
        *live.fronter.lock().unwrap() =
            Some(tokio::spawn(bring_to_front(live.cdp.clone(), wanted)));
        let follower = live.clone();
        let pump = tokio::spawn(async move {
            while let Some(event) = events.recv().await {
                follower.on_event(event).await;
            }
            on_closed();
        });
        *live.pump.lock().unwrap() = Some(pump);
        // Before the tabs are counted, so the cap never closes a restored
        // tab in place of a spare blank one.
        let (pages, closed) = live.close_spare_blanks().await;
        if let Err(error) = live.cdp.call(&Command::discover_targets(), None).await {
            live.stop_tasks();
            return Err(error.into());
        }
        let behavior = Command::download_behavior();
        if let Err(error) = live.cdp.call(&behavior, None).await {
            tracing::warn!(session = %live.info.session_id, "downloads stay in the browser: {error:?}");
        }
        tracing::info!(
            session = %live.info.session_id,
            tabs = pages - closed,
            closed,
            "took up the browser"
        );
        Ok(live)
    }

    fn stop_tasks(&self) {
        for task in [&self.pump, &self.fronter] {
            if let Some(task) = task.lock().unwrap().take() {
                task.abort();
            }
        }
    }

    /// Chrome restores the last tabs and opens `about:blank` on top at each
    /// start (§18.8, `RestoreOnStartup`): the spare blank ones close, so
    /// blank tabs do not pile up from one session to the next.
    /// Returns the pages found and how many of them closed.
    async fn close_spare_blanks(&self) -> (usize, usize) {
        let pages = self.restored_pages().await;
        let spare = tabs::spare_blanks(&pages);
        self.tabs.lock().await.skip(&spare);
        let mut closed = 0;
        for id in spare {
            if self.cdp.call(&Command::close_tab(&id), None).await.is_ok() {
                closed += 1;
            } else {
                // Still open: the strip shows it.
                self.tabs.lock().await.unskip(&id);
            }
        }
        (pages.len(), closed)
    }

    /// The pages once Chrome has restored the last tabs: some page is open
    /// and none came, went or changed address for [`RESTORE_STILL`].
    async fn restored_pages(&self) -> Vec<tabs::Tab> {
        let deadline = Instant::now() + RESTORE_WAIT;
        let mut last: Option<Vec<tabs::Tab>> = None;
        let mut since = Instant::now();
        loop {
            let Ok(reply) = self.cdp.call(&Command::targets(), None).await else {
                return Vec::new();
            };
            let pages: Vec<tabs::Tab> = reply["targetInfos"]
                .as_array()
                .map(|list| list.iter().filter_map(tabs::page_info).collect())
                .unwrap_or_default();
            let now = Instant::now();
            let same = last.as_ref().is_some_and(|l| same_pages(l, &pages));
            if !same {
                since = now;
            } else if !pages.is_empty() && now.duration_since(since) >= RESTORE_STILL {
                return pages;
            }
            if now >= deadline {
                return pages;
            }
            last = Some(pages);
            tokio::time::sleep(RESTORE_POLL.min(RESTORE_STILL)).await;
        }
    }

    async fn on_event(self: &std::sync::Arc<Self>, event: Event) {
        match (event.method.as_str(), event.session_id.as_deref()) {
            ("Browser.downloadWillBegin", None) => return self.downloads.will_begin(&event.params),
            ("Browser.downloadProgress", None) => return self.downloads.progress(&event.params),
            ("Page.fileChooserOpened", Some(session)) => {
                return self.uploads.opened(session, &event.params);
            }
            ("Target.attachedToTarget", Some(_)) => {
                // A frame of another site, attached by `attach_frames`.
                if event.params["targetInfo"]["type"].as_str() == Some("iframe")
                    && let Some(session) = event.params["sessionId"].as_str()
                {
                    let live = self.clone();
                    let session = session.to_string();
                    tokio::spawn(async move { live.prepare(&session).await });
                }
                return;
            }
            (_, Some(_)) => return, // a page's own events
            _ => {}
        }
        let mut tabs = self.tabs.lock().await;
        let was_active = tabs.active().map(str::to_string);
        let change = tabs.apply(&event);
        let page_changed = was_active.as_deref() != tabs.active()
            || (event.method == "Target.targetInfoChanged"
                && event.params["targetInfo"]["targetId"].as_str() == tabs.active());
        if change.changed {
            let _ = self.tx.send(tabs_message(&tabs));
        }
        let refresh = if change.changed && page_changed {
            tabs.active().map(str::to_string)
        } else {
            None
        };
        // Every tab attached at once, for its file choosers.
        let unattached: Vec<String> = if change.changed {
            tabs.list()
                .iter()
                .filter(|t| tabs.session_for(&t.id).is_none())
                .map(|t| t.id.clone())
                .collect()
        } else {
            Vec::new()
        };
        drop(tabs);
        for id in unattached {
            let live = self.clone();
            tokio::spawn(async move {
                let _ = live.attach(&id).await;
            });
        }
        for extra in change.close {
            let cdp = self.cdp.clone();
            tokio::spawn(async move {
                let _ = cdp.call(&Command::close_tab(&extra), None).await;
            });
        }
        // Chrome shows the tab the window's strip marks as in front.
        if let Some(front) = change.front {
            self.front.send_replace(Some(front));
        }
        if let Some(tab) = refresh {
            let live = self.clone();
            tokio::spawn(async move {
                if let Ok(nav) = live.nav_state(&tab).await {
                    let _ = live.tx.send(nav);
                }
            });
        }
    }

    pub fn video(&self) -> Option<&std::sync::Arc<Video>> {
        self.video.as_ref()
    }

    pub fn subscribe(&self) -> broadcast::Receiver<Outgoing> {
        self.tx.subscribe()
    }

    /// The messages a window needs when it joins: `ready`, the tabs, and
    /// `ended` when the session is over.
    pub async fn welcome(&self) -> Vec<Outgoing> {
        let info = &self.info;
        let mut messages = vec![Outgoing::Ready {
            session_id: info.session_id.clone(),
            browser: Browser {
                name: info.browser.name.clone(),
                version: info.browser.version.clone(),
            },
            encoder: EncoderInfo {
                api: info.encoder.api.clone(),
                element: info.encoder.element.clone(),
            },
            width: info.width,
            height: info.height,
            scale: info.scale,
            audio: info.audio,
        }];
        messages.push(tabs_message(&*self.tabs.lock().await));
        messages.extend(self.downloads.notes());
        messages.extend(self.uploads.welcome().await);
        if let Some(ended) = self.ended.lock().unwrap().clone() {
            messages.push(ended);
        }
        messages
    }

    pub fn ended(&self) -> bool {
        self.ended.lock().unwrap().is_some()
    }

    /// Ends the live session once: every window hears `ended`.
    pub fn finish(&self, reason: &str, detail: Option<&str>) {
        let mut ended = self.ended.lock().unwrap();
        if ended.is_some() {
            return;
        }
        let message = Outgoing::Ended {
            reason: reason.to_string(),
            detail: detail.map(str::to_string),
        };
        *ended = Some(message.clone());
        drop(ended);
        let _ = self.tx.send(message);
        self.stop_tasks();
        if let Some(idle) = self.idle.lock().unwrap().take() {
            idle.abort();
        }
    }

    // -------------------------------------------------------------- viewers

    pub fn viewer_joined(&self) {
        self.viewers.fetch_add(1, Ordering::SeqCst);
        if let Some(idle) = self.idle.lock().unwrap().take() {
            idle.abort();
        }
    }

    /// Windows on this session now.
    pub fn viewer_count(&self) -> usize {
        self.viewers.load(Ordering::SeqCst)
    }

    /// Returns true when no window is left.
    pub fn viewer_left(&self) -> bool {
        self.viewers
            .try_update(Ordering::SeqCst, Ordering::SeqCst, |n| {
                Some(n.saturating_sub(1))
            })
            .is_ok_and(|before| before <= 1)
    }

    pub fn set_idle_timer(&self, timer: JoinHandle<()>) {
        if let Some(old) = self.idle.lock().unwrap().replace(timer) {
            old.abort();
        }
    }

    // ------------------------------------------------------- files

    /// The device's files for chooser `id`, from the viewer `window`.
    pub async fn upload_device(&self, window: u64, id: u32, files: &[DeviceFile]) {
        self.uploads.device(window, id, files).await;
    }

    /// One piece of a device upload from the viewer `window`.
    pub async fn upload_piece(&self, window: u64, id: u32, bytes: &[u8]) {
        self.uploads.piece(window, id, bytes).await;
    }

    /// Files of the account's RAST files for chooser `id`.
    pub async fn upload_rast(&self, id: u32, paths: Vec<String>) {
        self.uploads.rast(id, paths).await;
    }

    pub async fn upload_cancel(&self, id: u32) {
        self.uploads.cancel(id).await;
    }

    pub fn download_cancel(&self, id: &str) {
        self.downloads.cancel(id);
    }

    /// Window `window` left: what it was sending stops.
    pub async fn window_left(&self, window: u64) {
        self.uploads.viewer_left(window).await;
    }

    // ------------------------------------------------------------- commands

    /// Opens a tab (a page's address, or a blank one).
    pub async fn new_tab(&self, text: Option<&str>) -> Result<(), CmdError> {
        let url = match text.map(address::open) {
            None | Some(Opens::Empty) => "about:blank".to_string(),
            Some(Opens::Page(url)) => url,
            Some(Opens::Refused) => return Err(refused_address()),
        };
        if self.tabs.lock().await.len() >= MAX_TABS {
            return Err(CmdError::new(
                "too_many_tabs",
                "Up to 10 tabs stay open at once. Close one to open another.",
            ));
        }
        self.cdp.call(&Command::create_tab(&url), None).await?;
        Ok(())
    }

    pub async fn close_tab(&self, id: &str) -> Result<(), CmdError> {
        self.known(id).await?;
        // The window keeps one tab: closing the last opens a blank one.
        if self.tabs.lock().await.len() == 1 {
            self.cdp
                .call(&Command::create_tab("about:blank"), None)
                .await?;
        }
        self.cdp.call(&Command::close_tab(id), None).await?;
        Ok(())
    }

    pub async fn activate(&self, id: &str) -> Result<(), CmdError> {
        self.known(id).await?;
        // The person's choice is also the newest wish for the front task, so
        // a switch it was about to send cannot win.
        self.front.send_replace(Some(id.to_string()));
        self.cdp.call(&Command::activate_tab(id), None).await?;
        let mut tabs = self.tabs.lock().await;
        if tabs.set_active(id) {
            let _ = self.tx.send(tabs_message(&tabs));
        }
        drop(tabs);
        if let Ok(nav) = self.nav_state(id).await {
            let _ = self.tx.send(nav);
        }
        Ok(())
    }

    /// An address or a search, in `tab` or the front tab.
    pub async fn navigate(&self, tab: Option<&str>, text: &str) -> Result<(), CmdError> {
        let url = match address::open(text) {
            Opens::Page(url) => url,
            Opens::Empty => {
                return Err(CmdError::new(
                    "empty_address",
                    "Type an address or words to search for.",
                ));
            }
            Opens::Refused => return Err(refused_address()),
        };
        let Some(id) = self.resolve(tab).await? else {
            // No tab is open: the address opens one.
            self.cdp.call(&Command::create_tab(&url), None).await?;
            return Ok(());
        };
        let session = self.attach(&id).await?;
        self.cdp
            .call(&Command::navigate(&url), Some(&session))
            .await?;
        Ok(())
    }

    pub async fn back(&self, tab: Option<&str>) -> Result<(), CmdError> {
        self.step(tab, -1).await
    }

    pub async fn forward(&self, tab: Option<&str>) -> Result<(), CmdError> {
        self.step(tab, 1).await
    }

    pub async fn reload(&self, tab: Option<&str>) -> Result<(), CmdError> {
        self.page_command(tab, Command::reload()).await
    }

    pub async fn stop_loading(&self, tab: Option<&str>) -> Result<(), CmdError> {
        self.page_command(tab, Command::stop_loading()).await
    }

    /// Types text the key table lacks into the front tab.
    pub async fn insert_text(&self, text: &str) -> Result<(), CmdError> {
        let length = text.chars().count();
        if length == 0 || length > TEXT_CAP || text.chars().any(|c| c.is_control()) {
            return Err(CmdError::new("bad_message", "That text cannot be typed."));
        }
        self.page_command(None, Command::insert_text(text)).await
    }

    // -------------------------------------------------------------- helpers

    async fn page_command(&self, tab: Option<&str>, command: Command) -> Result<(), CmdError> {
        let Some(id) = self.resolve(tab).await? else {
            return Err(no_tab());
        };
        let session = self.attach(&id).await?;
        self.cdp.call(&command, Some(&session)).await?;
        Ok(())
    }

    /// One step through the tab's history.
    async fn step(&self, tab: Option<&str>, direction: i64) -> Result<(), CmdError> {
        let Some(id) = self.resolve(tab).await? else {
            return Err(no_tab());
        };
        let session = self.attach(&id).await?;
        let history = self.cdp.call(&Command::history(), Some(&session)).await?;
        let Some(entry) = history_target(&history, direction) else {
            return Ok(()); // the end of the history: nothing to do
        };
        self.cdp
            .call(&Command::go_to_history_entry(entry), Some(&session))
            .await?;
        Ok(())
    }

    /// What Back and Forward offer for `tab`.
    async fn nav_state(&self, tab: &str) -> Result<Outgoing, CmdError> {
        let session = self.attach(tab).await?;
        let history = self.cdp.call(&Command::history(), Some(&session)).await?;
        Ok(Outgoing::Nav {
            tab_id: tab.to_string(),
            can_go_back: history_target(&history, -1).is_some(),
            can_go_forward: history_target(&history, 1).is_some(),
        })
    }

    /// The tab named, or the front one; the name must be a tab we know.
    async fn resolve(&self, tab: Option<&str>) -> Result<Option<String>, CmdError> {
        match tab {
            Some(id) => {
                self.known(id).await?;
                Ok(Some(id.to_string()))
            }
            None => Ok(self.tabs.lock().await.active().map(str::to_string)),
        }
    }

    /// Only ids of tabs Chrome reported reach a command.
    async fn known(&self, id: &str) -> Result<(), CmdError> {
        if valid_target_id(id) && self.tabs.lock().await.contains(id) {
            Ok(())
        } else {
            Err(CmdError::new("unknown_tab", "That tab is closed."))
        }
    }

    /// The CDP session for a tab, attaching (and preparing) once.
    async fn attach(&self, id: &str) -> Result<String, CmdError> {
        let _one = self.attaching.lock().await;
        if let Some(session) = self.tabs.lock().await.session_for(id) {
            return Ok(session.to_string());
        }
        let answer = self.cdp.call(&Command::attach(id), None).await?;
        let session = answer["sessionId"]
            .as_str()
            .ok_or_else(|| CmdError::new("browser_refused", "The browser refused that request."))?
            .to_string();
        self.prepare(&session).await;
        self.tabs.lock().await.remember_session(id, &session);
        Ok(session)
    }

    /// A page's or frame's session: page events on, file choosers to us,
    /// its frames of other sites attached in turn.
    async fn prepare(&self, session: &str) {
        for command in [
            Command::page_enable(),
            Command::intercept_choosers(),
            Command::attach_frames(),
        ] {
            if self.cdp.call(&command, Some(session)).await.is_err() {
                return; // the page went away
            }
        }
    }
}

/// The history entry `direction` steps from the current one.
fn history_target(history: &Value, direction: i64) -> Option<i64> {
    let current = history["currentIndex"].as_i64()?;
    let entries = history["entries"].as_array()?;
    let at = usize::try_from(current + direction).ok()?;
    entries.get(at)?["id"].as_i64()
}

fn tabs_message(tabs: &Tabs) -> Outgoing {
    Outgoing::Tabs {
        tabs: tabs.list().to_vec(),
        active: tabs.active().map(str::to_string),
    }
}

fn refused_address() -> CmdError {
    CmdError::new(
        "bad_address",
        "RAST Browser opens web addresses that start with http or https, or searches for words.",
    )
}

/// The same pages at the same addresses, in any order.
fn same_pages(a: &[tabs::Tab], b: &[tabs::Tab]) -> bool {
    a.len() == b.len()
        && a.iter()
            .all(|t| b.iter().any(|u| u.id == t.id && u.url == t.url))
}

/// Tells Chrome which tab to show, in order and only the newest wish: one
/// task for the session, fed by [`Live::on_event`].
async fn bring_to_front(cdp: Cdp, mut wanted: watch::Receiver<Option<String>>) {
    while wanted.changed().await.is_ok() {
        tokio::time::sleep(FRONT_SETTLE).await;
        let Some(id) = wanted.borrow_and_update().clone() else {
            continue;
        };
        let _ = cdp.call(&Command::activate_tab(&id), None).await;
    }
}

fn no_tab() -> CmdError {
    CmdError::new("unknown_tab", "Open a tab first.")
}

#[cfg(test)]
pub mod tests {
    use std::sync::Arc;
    use std::time::Duration;

    use serde_json::json;
    use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};

    use super::*;
    use crate::host::mock::session_json;

    /// A scripted browser: answers the commands the package sends and
    /// records them.
    pub struct FakeBrowser {
        pub log: Arc<Mutex<Vec<Value>>>,
        /// Events the test sends as Chrome would.
        pub events: tokio::sync::mpsc::UnboundedSender<Value>,
    }

    pub fn fake_browser<S>(mut peer: S) -> FakeBrowser
    where
        S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send + 'static,
    {
        let log = Arc::new(Mutex::new(Vec::new()));
        let seen = log.clone();
        let (events, mut injected) = tokio::sync::mpsc::unbounded_channel::<Value>();
        tokio::spawn(async move {
            let mut next_tab = 2;
            let mut bytes = Vec::new();
            loop {
                let b = tokio::select! {
                    b = peer.read_u8() => match b {
                        Ok(b) => b,
                        Err(_) => return,
                    },
                    Some(event) = injected.recv() => {
                        let mut raw = event.to_string().into_bytes();
                        raw.push(0);
                        if peer.write_all(&raw).await.is_err() {
                            return;
                        }
                        continue;
                    }
                };
                if b != 0 {
                    bytes.push(b);
                    continue;
                }
                let message: Value = serde_json::from_slice(&bytes).unwrap();
                bytes.clear();
                seen.lock().unwrap().push(message.clone());
                let id = message["id"].clone();
                let params = &message["params"];
                let mut out = Vec::new();
                match message["method"].as_str().unwrap() {
                    "Target.getTargets" => {
                        out.push(json!({"id": id, "result": {"targetInfos": [
                            {"targetId": "A1", "type": "page", "title": "", "url": "https://start.example/"}
                        ]}}));
                    }
                    "Target.setDiscoverTargets" => {
                        out.push(json!({"id": id, "result": {}}));
                        out.push(created("A1", "https://start.example/"));
                    }
                    "Target.createTarget" => {
                        let tab = format!("A{next_tab}");
                        next_tab += 1;
                        out.push(json!({"id": id, "result": {"targetId": tab}}));
                        out.push(created(&tab, params["url"].as_str().unwrap()));
                    }
                    "Target.closeTarget" => {
                        out.push(json!({"id": id, "result": {"success": true}}));
                        out.push(json!({"method": "Target.targetDestroyed", "params": {"targetId": params["targetId"]}}));
                    }
                    "Target.attachToTarget" => {
                        let session = format!("S-{}", params["targetId"].as_str().unwrap());
                        out.push(json!({"id": id, "result": {"sessionId": session}}));
                    }
                    "Page.getNavigationHistory" => {
                        out.push(json!({"id": id, "result": {"currentIndex": 1,
                            "entries": [{"id": 10}, {"id": 11}, {"id": 12}]}}));
                    }
                    _ => out.push(json!({"id": id, "result": {}})),
                }
                for m in out {
                    let mut raw = m.to_string().into_bytes();
                    raw.push(0);
                    if peer.write_all(&raw).await.is_err() {
                        return;
                    }
                }
            }
        });
        FakeBrowser { log, events }
    }

    fn created(tab: &str, url: &str) -> Value {
        json!({"method": "Target.targetCreated", "params": {"targetInfo":
            {"targetId": tab, "type": "page", "title": "", "url": url}}})
    }

    /// A host that is never reached (the tests that need one use the mock).
    pub fn no_host() -> crate::host::Host {
        crate::host::Host::new("/nonexistent/host.sock".into(), "t".into())
    }

    pub fn info() -> SessionInfo {
        serde_json::from_value(session_json("s3f9a0c41d2b7e655", 7)).unwrap()
    }

    impl FakeBrowser {
        pub fn methods(&self) -> Vec<String> {
            self.log
                .lock()
                .unwrap()
                .iter()
                .map(|m| m["method"].as_str().unwrap().to_string())
                .collect()
        }

        pub fn last(&self, method: &str) -> Value {
            self.log
                .lock()
                .unwrap()
                .iter()
                .rev()
                .find(|m| m["method"] == method)
                .cloned()
                .unwrap()
        }
    }

    pub async fn started() -> (Arc<Live>, FakeBrowser) {
        let (ours, theirs) = tokio::io::duplex(1 << 16);
        let browser = fake_browser(theirs);
        let (cdp, events) = Cdp::over(ours);
        let live = Live::start(info(), cdp, events, None, no_host(), || {})
            .await
            .unwrap();
        // The first tab's event follows the answer.
        settle(&live).await;
        (live, browser)
    }

    /// Waits until the pump has applied the events sent so far.
    pub async fn settle(live: &Live) {
        for _ in 0..50 {
            tokio::time::sleep(Duration::from_millis(10)).await;
            if !live.tabs.lock().await.list().is_empty() {
                break;
            }
        }
        tokio::time::sleep(Duration::from_millis(30)).await;
    }

    async fn tab_ids(live: &Live) -> Vec<String> {
        live.tabs
            .lock()
            .await
            .list()
            .iter()
            .map(|t| t.id.clone())
            .collect()
    }

    #[tokio::test]
    async fn every_tab_and_frame_is_prepared_for_file_choosers_and_downloads_are_followed() {
        let (live, browser) = started().await;
        tokio::time::sleep(Duration::from_millis(50)).await;
        let calls: Vec<String> = browser
            .log
            .lock()
            .unwrap()
            .iter()
            .map(|m| {
                format!(
                    "{} {}",
                    m["method"].as_str().unwrap(),
                    m["sessionId"].as_str().unwrap_or("-")
                )
            })
            .collect();
        let behavior = calls
            .iter()
            .position(|c| c == "Browser.setDownloadBehavior -")
            .unwrap();
        let discover = calls
            .iter()
            .position(|c| c == "Target.setDiscoverTargets -")
            .unwrap();
        assert!(behavior > discover, "{calls:?}");
        assert_eq!(
            browser.last("Browser.setDownloadBehavior")["params"],
            json!({"behavior": "default", "eventsEnabled": true})
        );
        // The tab: attached once, then page events, choosers, frames.
        let attach = calls
            .iter()
            .position(|c| c == "Target.attachToTarget -")
            .unwrap();
        assert_eq!(
            calls[attach + 1..attach + 4],
            [
                "Page.enable S-A1",
                "Page.setInterceptFileChooserDialog S-A1",
                "Target.setAutoAttach S-A1"
            ]
        );
        assert_eq!(
            calls
                .iter()
                .filter(|c| c.starts_with("Target.attachToTarget"))
                .count(),
            1
        );
        assert_eq!(
            browser.last("Target.setAutoAttach")["params"]["filter"],
            json!([{"type": "iframe", "exclude": false}, {"exclude": true}])
        );
        // A frame of another site is prepared on its own session.
        browser
            .events
            .send(json!({"method": "Target.attachedToTarget", "sessionId": "S-A1",
                "params": {"sessionId": "F-1", "targetInfo": {"targetId": "F1", "type": "iframe"}}}))
            .unwrap();
        // A worker is not.
        browser
            .events
            .send(json!({"method": "Target.attachedToTarget", "sessionId": "S-A1",
                "params": {"sessionId": "W-1", "targetInfo": {"targetId": "W1", "type": "worker"}}}))
            .unwrap();
        tokio::time::sleep(Duration::from_millis(100)).await;
        let frame: Vec<String> = browser
            .log
            .lock()
            .unwrap()
            .iter()
            .filter(|m| m["sessionId"] == "F-1" || m["sessionId"] == "W-1")
            .map(|m| {
                format!(
                    "{} {}",
                    m["method"].as_str().unwrap(),
                    m["sessionId"].as_str().unwrap()
                )
            })
            .collect();
        assert_eq!(
            frame,
            [
                "Page.enable F-1",
                "Page.setInterceptFileChooserDialog F-1",
                "Target.setAutoAttach F-1"
            ]
        );
        // A download's start reaches the windows, with a safe name.
        let mut heard = live.subscribe();
        browser
            .events
            .send(json!({"method": "Browser.downloadWillBegin", "params": {"guid": "3144409a-d083-467a-85a8-b38b88a43f3a",
                "suggestedFilename": "../../evil\u{1b}.pdf", "url": "https://x.example/a.pdf", "frameId": "F"}}))
            .unwrap();
        let note = tokio::time::timeout(Duration::from_secs(2), heard.recv())
            .await
            .unwrap()
            .unwrap();
        let Outgoing::Download(note) = note else {
            panic!("{note:?}")
        };
        assert_eq!(
            (note.name.as_str(), note.state),
            ("evil .pdf", "downloading")
        );
        // And a window that joins hears it too.
        assert!(
            live.welcome()
                .await
                .iter()
                .any(|m| matches!(m, Outgoing::Download(_)))
        );
        // Too large: the browser is told to stop it.
        browser
            .events
            .send(json!({"method": "Browser.downloadProgress", "params": {"guid": "3144409a-d083-467a-85a8-b38b88a43f3a",
                "totalBytes": 5_000_000_000u64, "receivedBytes": 10, "state": "inProgress"}}))
            .unwrap();
        let note = tokio::time::timeout(Duration::from_secs(2), heard.recv())
            .await
            .unwrap()
            .unwrap();
        assert!(
            matches!(note, Outgoing::Download(ref n) if n.state == "failed" && n.code == Some("too_large")),
            "{note:?}"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert_eq!(
            browser.last("Browser.cancelDownload")["params"]["guid"],
            "3144409a-d083-467a-85a8-b38b88a43f3a"
        );
        // Finished, but not right in the session's folder: refused, and
        // nothing is opened or moved.
        const OTHER: &str = "5f0c1d2e-3a4b-4c5d-8e6f-7a8b9c0d1e2f";
        browser
            .events
            .send(json!({"method": "Browser.downloadWillBegin", "params": {"guid": OTHER, "suggestedFilename": "a.pdf"}}))
            .unwrap();
        browser
            .events
            .send(json!({"method": "Browser.downloadProgress", "params": {"guid": OTHER, "totalBytes": 5,
                "receivedBytes": 5, "state": "completed", "filePath": "/run/session/downloads/../profile/a.pdf"}}))
            .unwrap();
        let mut states = Vec::new();
        while states.len() < 2 {
            let note = tokio::time::timeout(Duration::from_secs(2), heard.recv())
                .await
                .unwrap()
                .unwrap();
            if let Outgoing::Download(n) = note
                && n.id == OTHER
            {
                states.push((n.state, n.code));
            }
        }
        assert_eq!(
            states,
            [("downloading", None), ("failed", Some("unsafe_file"))]
        );
    }

    #[tokio::test]
    async fn the_first_tabs_arrive_and_a_window_is_welcomed_with_them() {
        let (live, browser) = started().await;
        // The targets first (until they stay the same), then discovery.
        let methods = browser.methods();
        let discover = methods
            .iter()
            .position(|m| m == "Target.setDiscoverTargets")
            .unwrap();
        assert!(discover >= 2, "{methods:?}");
        assert!(methods[..discover].iter().all(|m| m == "Target.getTargets"));
        let welcome = live.welcome().await;
        assert!(
            matches!(&welcome[0], Outgoing::Ready { session_id, width: 1280, .. } if session_id == "s3f9a0c41d2b7e655")
        );
        let Outgoing::Tabs { tabs, active } = &welcome[1] else {
            panic!()
        };
        assert_eq!(tabs.len(), 1);
        assert_eq!(active.as_deref(), Some("A1"));
    }

    #[tokio::test]
    async fn a_new_tab_opens_and_the_window_hears_of_it() {
        let (live, browser) = started().await;
        let mut heard = live.subscribe();
        live.new_tab(Some("example.org")).await.unwrap();
        assert_eq!(
            browser.last("Target.createTarget")["params"],
            json!({"url": "https://example.org/"})
        );
        let Outgoing::Tabs { tabs, active } = heard.recv().await.unwrap() else {
            panic!()
        };
        assert_eq!(tabs.len(), 2);
        assert_eq!(active.as_deref(), Some("A2"));
        live.new_tab(None).await.unwrap();
        assert_eq!(
            browser.last("Target.createTarget")["params"],
            json!({"url": "about:blank"})
        );
    }

    #[tokio::test]
    async fn navigate_attaches_once_and_sends_the_page_command_to_that_session() {
        let (live, browser) = started().await;
        live.navigate(None, "rust lang").await.unwrap();
        let navigate = browser.last("Page.navigate");
        assert_eq!(navigate["sessionId"], "S-A1");
        assert_eq!(
            navigate["params"]["url"],
            "https://www.google.com/search?q=rust+lang"
        );
        live.navigate(Some("A1"), "example.org").await.unwrap();
        let attaches = browser
            .methods()
            .iter()
            .filter(|m| *m == "Target.attachToTarget")
            .count();
        assert_eq!(attaches, 1, "one attach for a tab");
        assert_eq!(
            browser.last("Page.navigate")["params"]["url"],
            "https://example.org/"
        );
    }

    #[tokio::test]
    async fn only_http_addresses_and_searches_reach_the_browser() {
        let (live, browser) = started().await;
        for text in [
            "javascript:alert(1)",
            "file:///etc/passwd",
            "chrome://settings",
        ] {
            let error = live.navigate(None, text).await.unwrap_err();
            assert_eq!(error.code, "bad_address", "{text}");
        }
        assert_eq!(
            live.navigate(None, "  ").await.unwrap_err().code,
            "empty_address"
        );
        assert!(!browser.methods().contains(&"Page.navigate".to_string()));
    }

    #[tokio::test]
    async fn tab_ids_from_the_window_must_be_tabs_chrome_reported() {
        let (live, browser) = started().await;
        for id in ["A9", "../x", ""] {
            assert_eq!(
                live.close_tab(id).await.unwrap_err().code,
                "unknown_tab",
                "{id}"
            );
            assert_eq!(
                live.navigate(Some(id), "example.org")
                    .await
                    .unwrap_err()
                    .code,
                "unknown_tab"
            );
            assert_eq!(live.activate(id).await.unwrap_err().code, "unknown_tab");
        }
        // Nothing of those reached the browser as a command on a tab.
        let methods = browser.methods();
        for sent in ["Page.navigate", "Target.createTarget"] {
            assert!(!methods.iter().any(|m| m == sent), "{sent}");
        }
        let log = browser.log.lock().unwrap();
        for m in log.iter() {
            let target = m["params"]["targetId"].as_str().unwrap_or("A1");
            assert_eq!(target, "A1", "{m}");
        }
    }

    #[tokio::test]
    async fn spare_blank_tabs_close_at_the_start() {
        let (ours, mut theirs) = tokio::io::duplex(1 << 16);
        let (cdp, events) = Cdp::over(ours);
        let log = Arc::new(Mutex::new(Vec::<Value>::new()));
        let seen = log.clone();
        // A browser that restored a tab and opened two blank ones.
        tokio::spawn(async move {
            let infos = json!([
                {"targetId": "R", "type": "page", "title": "", "url": "https://mail.example/"},
                {"targetId": "B1", "type": "page", "title": "", "url": "about:blank"},
                {"targetId": "UI", "type": "page", "title": "", "url": "chrome://omnibox-popup.top-chrome/"},
                {"targetId": "B2", "type": "page", "title": "", "url": "about:blank"},
            ]);
            let mut bytes = Vec::new();
            let mut asked = 0;
            loop {
                let Ok(b) = theirs.read_u8().await else {
                    return;
                };
                if b != 0 {
                    bytes.push(b);
                    continue;
                }
                let message: Value = serde_json::from_slice(&bytes).unwrap();
                bytes.clear();
                seen.lock().unwrap().push(message.clone());
                let method = message["method"].as_str().unwrap();
                let result = match method {
                    // Chrome restores the tabs a moment after it answers:
                    // no page, then only one, then all of them.
                    "Target.getTargets" => {
                        asked += 1;
                        match asked {
                            1 => json!({"targetInfos": []}),
                            2 => json!({"targetInfos": [infos[1].clone()]}),
                            _ => json!({"targetInfos": infos}),
                        }
                    }
                    _ => json!({}),
                };
                let mut out = vec![json!({"id": message["id"], "result": result})];
                // The replay still holds the blank tabs: they close slowly.
                if method == "Target.setDiscoverTargets" {
                    for info in infos.as_array().unwrap() {
                        out.push(json!({"method": "Target.targetCreated",
                            "params": {"targetInfo": info}}));
                    }
                }
                for m in out {
                    let mut raw = m.to_string().into_bytes();
                    raw.push(0);
                    if theirs.write_all(&raw).await.is_err() {
                        return;
                    }
                }
            }
        });
        let live = Live::start(info(), cdp, events, None, no_host(), || {})
            .await
            .unwrap();
        settle(&live).await;
        let methods: Vec<String> = log
            .lock()
            .unwrap()
            .iter()
            .map(|m| {
                let target = m["params"]["targetId"].as_str().unwrap_or("");
                format!("{} {target}", m["method"].as_str().unwrap())
            })
            .collect();
        // The start waits for the restored tabs; the blank ones close before
        // the tabs are counted.
        let asked = methods
            .iter()
            .filter(|m| *m == "Target.getTargets ")
            .count();
        assert!(asked >= 4, "{methods:?}");
        let rest: Vec<&str> = methods
            .iter()
            .map(String::as_str)
            .filter(|m| *m != "Target.getTargets ")
            .collect();
        assert_eq!(
            rest[..3],
            [
                "Target.closeTarget B1",
                "Target.closeTarget B2",
                "Target.setDiscoverTargets ",
            ]
        );
        assert_eq!(tab_ids(&live).await, ["R"]);
    }

    #[tokio::test]
    async fn a_burst_of_new_front_tabs_ends_in_one_switch() {
        let (live, browser) = started().await;
        tokio::time::sleep(FRONT_SETTLE * 3).await;
        let before = browser.log.lock().unwrap().len();
        live.new_tab(None).await.unwrap();
        live.new_tab(None).await.unwrap();
        tokio::time::sleep(FRONT_SETTLE * 4).await;
        let log = browser.log.lock().unwrap();
        let switches: Vec<&str> = log[before..]
            .iter()
            .filter(|m| m["method"] == "Target.activateTarget")
            .map(|m| m["params"]["targetId"].as_str().unwrap())
            .collect();
        assert_eq!(switches, ["A3"]);
    }

    #[tokio::test]
    async fn the_persons_choice_is_the_last_switch() {
        let (live, browser) = started().await;
        tokio::time::sleep(FRONT_SETTLE * 3).await;
        live.new_tab(None).await.unwrap();
        settle_tabs(&live, 2).await;
        live.activate("A1").await.unwrap();
        tokio::time::sleep(FRONT_SETTLE * 3).await;
        let last = browser.last("Target.activateTarget");
        assert_eq!(last["params"]["targetId"], "A1");
    }

    #[tokio::test]
    async fn closing_a_tab_and_keeping_one_open() {
        let (live, browser) = started().await;
        live.new_tab(None).await.unwrap();
        settle_tabs(&live, 2).await;
        live.close_tab("A2").await.unwrap();
        assert_eq!(
            browser.last("Target.closeTarget")["params"]["targetId"],
            "A2"
        );
        settle_tabs(&live, 1).await;
        assert_eq!(tab_ids(&live).await, ["A1"]);
        // The last tab: a blank one opens first.
        live.close_tab("A1").await.unwrap();
        let methods = browser.methods();
        let create = methods
            .iter()
            .rposition(|m| m == "Target.createTarget")
            .unwrap();
        let close = methods
            .iter()
            .rposition(|m| m == "Target.closeTarget")
            .unwrap();
        assert!(create < close);
        settle_tabs(&live, 1).await;
        assert_eq!(tab_ids(&live).await, ["A3"]);
    }

    async fn settle_tabs(live: &Live, count: usize) {
        for _ in 0..100 {
            if live.tabs.lock().await.len() == count {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("the tabs did not settle at {count}");
    }

    #[tokio::test]
    async fn the_eleventh_tab_is_refused() {
        let (live, _browser) = started().await;
        for n in 2..=MAX_TABS {
            live.new_tab(None).await.unwrap();
            settle_tabs(&live, n).await;
        }
        assert_eq!(live.new_tab(None).await.unwrap_err().code, "too_many_tabs");
    }

    #[tokio::test]
    async fn back_forward_and_reload_use_the_tabs_history() {
        let (live, browser) = started().await;
        live.back(None).await.unwrap();
        let go = browser.last("Page.navigateToHistoryEntry");
        assert_eq!(
            (go["params"]["entryId"].clone(), go["sessionId"].clone()),
            (json!(10), json!("S-A1"))
        );
        live.forward(None).await.unwrap();
        assert_eq!(
            browser.last("Page.navigateToHistoryEntry")["params"]["entryId"],
            12
        );
        live.reload(None).await.unwrap();
        assert_eq!(browser.last("Page.reload")["sessionId"], "S-A1");
        live.stop_loading(None).await.unwrap();
        assert_eq!(browser.last("Page.stopLoading")["sessionId"], "S-A1");
    }

    #[test]
    fn history_steps_stop_at_the_ends() {
        let history = json!({"currentIndex": 0, "entries": [{"id": 1}, {"id": 2}]});
        assert_eq!(history_target(&history, -1), None);
        assert_eq!(history_target(&history, 1), Some(2));
        assert_eq!(history_target(&json!({}), 1), None);
    }

    #[tokio::test]
    async fn finishing_tells_every_window_once() {
        let (live, _browser) = started().await;
        let mut heard = live.subscribe();
        live.finish("revoked", None);
        live.finish("stopped", None);
        assert_eq!(
            heard.recv().await.unwrap(),
            Outgoing::Ended {
                reason: "revoked".into(),
                detail: None
            }
        );
        assert!(heard.try_recv().is_err());
        assert!(live.ended());
        let welcome = live.welcome().await;
        assert!(
            matches!(welcome.last(), Some(Outgoing::Ended { reason, .. }) if reason == "revoked")
        );
    }

    #[tokio::test]
    async fn viewers_are_counted() {
        let (live, _browser) = started().await;
        live.viewer_joined();
        live.viewer_joined();
        assert!(!live.viewer_left());
        assert!(live.viewer_left());
        assert!(live.viewer_left(), "never below zero");
    }

    #[tokio::test]
    async fn the_connection_ending_is_reported() {
        let (ours, mut theirs) = tokio::io::duplex(1 << 16);
        let (cdp, events) = Cdp::over(ours);
        let (tx, mut rx) = tokio::sync::mpsc::channel(2);
        let start = tokio::spawn(Live::start(
            info(),
            cdp,
            events,
            None,
            no_host(),
            move || {
                let _ = tx.try_send(());
            },
        ));
        // The browser answers until the downloads' behaviour (the targets
        // come first, as often as the start asks, then discovery), then
        // goes away.
        loop {
            let mut bytes = Vec::new();
            loop {
                match theirs.read_u8().await.unwrap() {
                    0 => break,
                    b => bytes.push(b),
                }
            }
            let message: Value = serde_json::from_slice(&bytes).unwrap();
            let answer = json!({"id": message["id"], "result": {}});
            theirs
                .write_all(format!("{answer}\0").as_bytes())
                .await
                .unwrap();
            if message["method"] == "Browser.setDownloadBehavior" {
                break;
            }
        }
        let live = start.await.unwrap().unwrap();
        assert!(!live.ended());
        drop(theirs);
        assert!(rx.recv().await.is_some(), "the callback runs");
    }

    #[tokio::test]
    async fn a_start_on_a_dead_connection_fails() {
        let (ours, theirs) = tokio::io::duplex(1 << 16);
        let (cdp, events) = Cdp::over(ours);
        drop(theirs);
        let error = Live::start(info(), cdp, events, None, no_host(), || {})
            .await
            .unwrap_err();
        assert_eq!(error.code, "browser_closed");
    }

    /// Downloads and file choosers against a real Chrome (run by hand):
    /// `FILES_E2E_CHROME=/opt/google/chrome/chrome cargo test -p rast-browser-server files_with_chrome -- --ignored --nocapture`
    /// Chrome runs headless with its DevTools pipe; RAST is the mock host.
    #[tokio::test(flavor = "multi_thread")]
    #[ignore]
    async fn files_with_chrome() {
        use std::os::fd::{FromRawFd as _, OwnedFd};
        use std::os::unix::process::CommandExt as _;
        let Some(chrome) = std::env::var_os("FILES_E2E_CHROME") else {
            return;
        };
        let work = tempfile::tempdir().unwrap();
        let (downloads, uploads) = (work.path().join("downloads"), work.path().join("uploads"));
        std::fs::create_dir(&downloads).unwrap();
        std::fs::create_dir(&uploads).unwrap();
        // RAST's policy names the download folder in a session; here the
        // profile's preferences do.
        std::fs::create_dir_all(work.path().join("profile/Default")).unwrap();
        std::fs::write(
            work.path().join("profile/Default/Preferences"),
            json!({"download": {"default_directory": downloads, "prompt_for_download": false}})
                .to_string(),
        )
        .unwrap();
        let pipe = || {
            let mut fds = [0; 2];
            assert_eq!(unsafe { libc::pipe2(fds.as_mut_ptr(), libc::O_CLOEXEC) }, 0);
            unsafe { (OwnedFd::from_raw_fd(fds[0]), OwnedFd::from_raw_fd(fds[1])) }
        };
        let (to_chrome_r, to_chrome_w) = pipe();
        let (from_chrome_r, from_chrome_w) = pipe();
        let (in_fd, out_fd) = (
            std::os::fd::AsRawFd::as_raw_fd(&to_chrome_r),
            std::os::fd::AsRawFd::as_raw_fd(&from_chrome_w),
        );
        let mut child = unsafe {
            std::process::Command::new(chrome)
                .args([
                    "--headless=new",
                    "--remote-debugging-pipe",
                    "--no-first-run",
                    "--no-default-browser-check",
                    "--password-store=basic",
                ])
                .arg(format!(
                    "--user-data-dir={}",
                    work.path().join("profile").display()
                ))
                .arg("about:blank")
                .env("HOME", work.path())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .pre_exec(move || {
                    if libc::dup2(in_fd, 3) < 0 || libc::dup2(out_fd, 4) < 0 {
                        return Err(std::io::Error::last_os_error());
                    }
                    Ok(())
                })
                .spawn()
                .unwrap()
        };
        drop(to_chrome_r);
        drop(from_chrome_w);
        let reader = tokio::net::unix::pipe::Receiver::from_owned_fd(from_chrome_r).unwrap();
        let writer = tokio::net::unix::pipe::Sender::from_owned_fd(to_chrome_w).unwrap();
        let (cdp, events) = Cdp::over(tokio::io::join(reader, writer));

        let mock = crate::host::mock::Mock::start().await;
        mock.answer("POST /v1/files/mkdir", 200, json!({}));
        mock.answer(
            "POST /v1/files/upload/init",
            200,
            json!({"uploadId": "up_e2e", "name": "made.pdf"}),
        );
        mock.answer(
            "POST /v1/files/upload/complete",
            200,
            json!({"entry": {"path": "/Downloads/made.pdf"}}),
        );
        mock.answer("POST /v1/audit", 200, json!({}));
        let mut session = info();
        session.peers.browser_uid = unsafe { libc::geteuid() };
        session.folders.downloads = downloads.clone();
        session.folders.downloads_in_browser = downloads.display().to_string();
        session.folders.uploads = uploads.clone();
        session.folders.uploads_in_browser = uploads.display().to_string();
        let live = Live::start(session, cdp.clone(), events, None, mock.host.clone(), || {})
            .await
            .unwrap();
        let mut heard = live.subscribe();
        let page = "<input type=file id=f multiple accept='.pdf'>\
            <a id=d download='made.pdf' href='data:application/pdf;base64,JVBERi0xLjQgaGVsbG8='>d</a>\
            <script>document.getElementById('f').onchange = e => document.title = [...e.target.files].map(f => f.name + ':' + f.size).join(',')</script>";
        let url = format!(
            "data:text/html,{}",
            url::form_urlencoded::byte_serialize(page.as_bytes())
                .collect::<String>()
                .replace('+', "%20")
        );
        // Straight to the test page (the window's own addresses are http(s)).
        tokio::time::sleep(Duration::from_millis(500)).await;
        let tab = live.tabs.lock().await.active().unwrap().to_string();
        let session_id = live.attach(&tab).await.unwrap();
        cdp.call(
            &Command::new_for_test("Page.navigate", json!({"url": url})),
            Some(&session_id),
        )
        .await
        .unwrap();
        tokio::time::sleep(Duration::from_millis(1000)).await;
        // The test clicks as the person would (the package itself never
        // runs script in a page).
        let click = |id: &str| {
            Command::new_for_test(
                "Runtime.evaluate",
                json!({"expression": format!("document.getElementById('{id}').click()"), "userGesture": true}),
            )
        };
        cdp.call(&click("f"), Some(&session_id)).await.unwrap();
        let chooser = loop {
            match tokio::time::timeout(Duration::from_secs(5), heard.recv())
                .await
                .unwrap()
                .unwrap()
            {
                Outgoing::Chooser {
                    id,
                    multiple,
                    accept,
                } => break (id, multiple, accept),
                _ => continue,
            }
        };
        println!("chooser: {chooser:?}");
        assert_eq!((chooser.1, chooser.2.as_str()), (true, ".pdf"));
        live.upload_device(
            1,
            chooser.0,
            &[crate::protocol::DeviceFile {
                name: "a.pdf".into(),
                size: 5,
            }],
        )
        .await;
        live.upload_piece(1, chooser.0, b"hello").await;
        loop {
            match tokio::time::timeout(Duration::from_secs(5), heard.recv())
                .await
                .unwrap()
                .unwrap()
            {
                Outgoing::ChooserClosed { done, code, .. } => {
                    assert!(done, "{code:?}");
                    break;
                }
                _ => continue,
            }
        }
        tokio::time::sleep(Duration::from_millis(300)).await;
        let title = cdp
            .call(
                &Command::new_for_test(
                    "Runtime.evaluate",
                    json!({"expression": "document.title", "returnByValue": true}),
                ),
                Some(&session_id),
            )
            .await
            .unwrap();
        println!("page saw: {}", title["result"]["value"]);
        assert_eq!(title["result"]["value"], "a.pdf:5");

        cdp.call(&click("d"), Some(&session_id)).await.unwrap();
        let done = loop {
            match tokio::time::timeout(Duration::from_secs(10), heard.recv())
                .await
                .unwrap()
                .unwrap()
            {
                Outgoing::Download(note) if note.state == "done" || note.state == "failed" => {
                    break note;
                }
                Outgoing::Download(note) => println!("download: {} {}", note.state, note.received),
                _ => continue,
            }
        };
        println!("download: {done:?}");
        assert_eq!(done.state, "done");
        assert_eq!(done.path.as_deref(), Some("/Downloads/made.pdf"));
        assert_eq!(mock.uploaded(), b"%PDF-1.4 hello");
        assert_eq!(
            std::fs::read_dir(&downloads).unwrap().count(),
            0,
            "moved out"
        );
        let _ = child.kill();
        let _ = child.wait();
    }
}
