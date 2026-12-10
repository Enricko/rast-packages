//! The sessions of the app, by account: starts them through RAST, watches
//! RAST's long poll for ends, and stops them.
//!
//! The session belongs to the account the host API says opened the window
//! (`X-Rast-User`): every method takes that account from the caller's
//! connection, and a window's `attach {sessionId}` is only a hint that has
//! to match the account's own session.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, Instant};

use serde_json::Value;

use crate::cdp::Cdp;
use crate::host::{Host, HostError, SessionInfo, SessionsList, StartRequest, Stopped, WATCH_SECS};
use crate::live::Live;
use crate::protocol::{self, StartParams};
use crate::video::Video;

/// How long a session runs with no window (§18.16 #8): 30 minutes.
pub const IDLE_STOP: Duration = Duration::from_secs(30 * 60);

/// The least time between two restarts for a new size, per account.
const REFIT_GAP: Duration = Duration::from_secs(5);

/// How long the stream socket may take to answer.
const STREAM_WAIT: Duration = Duration::from_secs(5);

/// A start that failed, in words for the window.
#[derive(Debug, Clone, PartialEq)]
pub struct OpenError {
    pub code: String,
    pub message: String,
}

impl OpenError {
    fn new(code: &str, message: &str) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
        }
    }
}

pub struct Hub {
    host: Host,
    lives: Mutex<HashMap<i64, Arc<Live>>>,
    /// One start at a time per account.
    starting: Mutex<HashMap<i64, Arc<tokio::sync::Mutex<()>>>>,
    /// When each account's browser last restarted for a new size.
    refits: Mutex<HashMap<i64, Instant>>,
    idle_stop: Duration,
    me: Weak<Hub>,
    /// What RAST last said about the app's grant. A window refused for it
    /// waits on this and starts once the switch is on.
    granted: tokio::sync::watch::Sender<bool>,
    /// `RAST_APP_DATA`: the package makes `accounts/<id>/` there, and RAST
    /// keeps each account's browser profile inside it.
    data: Mutex<Option<PathBuf>>,
}

impl Hub {
    pub fn new(host: Host) -> Arc<Self> {
        Self::with_idle(host, IDLE_STOP)
    }

    pub fn with_idle(host: Host, idle_stop: Duration) -> Arc<Self> {
        Arc::new_cyclic(|me| Self {
            host,
            lives: Mutex::new(HashMap::new()),
            starting: Mutex::new(HashMap::new()),
            refits: Mutex::new(HashMap::new()),
            idle_stop,
            me: me.clone(),
            granted: tokio::sync::watch::channel(false).0,
            data: Mutex::new(None),
        })
    }

    /// Where the package keeps its data (`RAST_APP_DATA`).
    pub fn set_data(&self, data: PathBuf) {
        *self.data.lock().unwrap() = Some(data);
    }

    /// Notes what RAST said about the grant.
    pub fn note_granted(&self, granted: bool) {
        self.granted
            .send_if_modified(|was| std::mem::replace(was, granted) != granted);
    }

    /// Returns once RAST says the app may start browser sessions.
    pub async fn wait_for_grant(&self) {
        let mut granted = self.granted.subscribe();
        let _ = granted.wait_for(|g| *g).await;
    }

    pub fn host(&self) -> &Host {
        &self.host
    }

    /// The account's running session, when it has one.
    pub fn current(&self, user: i64) -> Option<Arc<Live>> {
        self.lives.lock().unwrap().get(&user).cloned()
    }

    /// The account's session when `hint` names it. A hint for any other
    /// session reads as none: sessions are the account's own.
    pub fn attach(&self, user: i64, hint: &str) -> Option<Arc<Live>> {
        self.current(user)
            .filter(|live| live.info.session_id == hint)
    }

    /// The account's session: the one that runs, or a new one for `params`.
    pub async fn open(&self, user: i64, params: &StartParams) -> Result<Arc<Live>, OpenError> {
        let turn = self.turn(user);
        let _turn = turn.lock().await;
        self.open_held(user, params).await
    }

    /// The account's turn: one start (or restart) at a time.
    fn turn(&self, user: i64) -> Arc<tokio::sync::Mutex<()>> {
        self.starting
            .lock()
            .unwrap()
            .entry(user)
            .or_default()
            .clone()
    }

    async fn open_held(&self, user: i64, params: &StartParams) -> Result<Arc<Live>, OpenError> {
        if let Some(live) = self.current(user) {
            return Ok(live);
        }
        let info = self.start_or_adopt(user, params).await?;
        let live = self.connect(info).await?;
        self.lives.lock().unwrap().insert(user, live.clone());
        Ok(live)
    }

    /// "Fit to window": ends session `id` (when it is still the account's)
    /// and starts the account's browser again at `params`' size. Its
    /// windows hear `ended` `resized`, and a start of theirs waits for this
    /// one and picks up the new session. Chrome brings the tabs back
    /// (`RestoreOnStartup`).
    pub async fn refit(
        &self,
        user: i64,
        id: &str,
        params: &StartParams,
    ) -> Result<Arc<Live>, OpenError> {
        let turn = self.turn(user);
        let _turn = turn.lock().await;
        if let Some(live) = self.attach(user, id) {
            let recent = self
                .refits
                .lock()
                .unwrap()
                .get(&user)
                .is_some_and(|at| at.elapsed() < REFIT_GAP);
            if recent {
                return Err(OpenError::new(
                    "resize_failed",
                    "The browser just restarted. Wait a few seconds before fitting it again.",
                ));
            }
            // Out of the table first: an end heard while the stop runs (RAST's
            // poll, the control socket closing) finds nothing to end, so the
            // windows hear `resized` and follow.
            self.remove(user, &live);
            let reason = match self.host.stop_session(id).await {
                Ok(Stopped::Already(rast_reason)) => rast_reason,
                Ok(Stopped::Ended) => "resized".to_string(),
                Err(error) if error.status == 404 => "resized".to_string(),
                Err(error) => {
                    tracing::warn!(session = %id, "stop for a new size: {}", error.code);
                    self.lives.lock().unwrap().entry(user).or_insert(live);
                    return Err(OpenError::new(
                        "resize_failed",
                        "The browser could not restart at the new size. Try again in a moment.",
                    ));
                }
            };
            self.refits.lock().unwrap().insert(user, Instant::now());
            live.finish(&reason, None);
        }
        self.open_held(user, params).await
    }

    /// RAST's session for the account: its running one (after a package
    /// restart RAST has ended them all, but a lost race can leave one), or
    /// a new one on a fresh encoder lease.
    async fn start_or_adopt(
        &self,
        user: i64,
        params: &StartParams,
    ) -> Result<SessionInfo, OpenError> {
        let list = self.host.sessions(None, 0).await.map_err(explain)?;
        self.note_granted(list.granted);
        if !list.granted {
            return Err(explain(HostError {
                status: 403,
                code: "not_granted".into(),
                message: String::new(),
                detail: Value::Null,
            }));
        }
        if let Some(own) = list.sessions.into_iter().find(|s| s.user_id == user) {
            return Ok(own);
        }
        let data = self.data.lock().unwrap().clone();
        if let Some(data) = data {
            account_folder(&data, user).map_err(|e| {
                tracing::warn!("the account's folder could not be made: {e}");
                OpenError::new(
                    "account_folder",
                    "RAST Browser could not prepare this account's folder on the server.",
                )
            })?;
        }
        let screen = protocol::screen(params);
        let lease = self
            .host
            .create_lease(user, screen.width, screen.height)
            .await
            .map_err(explain_lease)?;
        let request = StartRequest {
            kind: "browser",
            user_id: user,
            lease_id: lease.lease_id.clone(),
            width: screen.width,
            height: screen.height,
            scale: screen.scale,
            audio: params.audio,
            locale: protocol::locale(params.locale.as_deref()),
            timezone: protocol::timezone(params.timezone.as_deref()),
        };
        match self.host.start_session(&request).await {
            Ok(info) => Ok(info),
            Err(error) if error.code == "session_exists" => {
                // Another start won: use its session, free our lease.
                let _ = self.host.end_lease(&lease.lease_id).await;
                match error.detail["sessionId"].as_str() {
                    Some(id) => {
                        let info = self.host.session(id).await.map_err(explain)?;
                        if info.user_id == user {
                            Ok(info)
                        } else {
                            Err(explain(error))
                        }
                    }
                    None => Err(explain(error)),
                }
            }
            Err(error) => {
                let _ = self.host.end_lease(&lease.lease_id).await;
                Err(explain(error))
            }
        }
    }

    /// Connects to the session's DevTools socket and takes it up. A session
    /// that cannot be controlled is stopped again.
    async fn connect(&self, info: SessionInfo) -> Result<Arc<Live>, OpenError> {
        let id = info.session_id.clone();
        let user = info.user_id;
        let failed = |hub: &Hub, id: &str| {
            let host = hub.host.clone();
            let id = id.to_string();
            tokio::spawn(async move {
                let _ = host.stop_session(&id).await;
            });
            OpenError::new(
                "control_failed",
                "The browser started, but RAST Browser could not take control of it.",
            )
        };
        let (cdp, events) = match Cdp::connect(&info.sockets.cdp, info.peers.browser_uid).await {
            Ok(connected) => connected,
            Err(error) => {
                tracing::warn!(session = %id, "control socket: {}", error.kind());
                return Err(failed(self, &id));
            }
        };
        // The picture: without it the tabs still work, and the window says
        // the page cannot be shown.
        let video = match tokio::time::timeout(
            STREAM_WAIT,
            Video::connect(
                &info.sockets.stream,
                info.peers.stream_uid,
                &info.encoder.element,
                info.width,
                info.height,
            ),
        )
        .await
        {
            Ok(Ok(video)) => Some(video),
            Ok(Err(error)) => {
                tracing::warn!(session = %id, "stream socket: {}", error.kind());
                None
            }
            Err(_) => {
                tracing::warn!(session = %id, "stream socket: no answer");
                None
            }
        };
        let me = self.me.clone();
        let closed_id = id.clone();
        let live = Live::start(info, cdp, events, video, self.host.clone(), move || {
            // The browser's control connection ended.
            if let Some(hub) = me.upgrade() {
                tokio::spawn(async move {
                    hub.end(user, &closed_id, "exited", Some("disconnected"))
                        .await;
                });
            }
        })
        .await;
        live.map_err(|error| {
            tracing::warn!(session = %id, "control: {}", error.code);
            failed(self, &id)
        })
    }

    /// A window joined: the idle timer stops.
    pub fn viewer_joined(&self, live: &Live) {
        live.viewer_joined();
    }

    /// A session started for a window that left before it joined: with no
    /// window on it, it stops after [`IDLE_STOP`] as any other.
    pub fn unwatched(&self, live: &Arc<Live>) {
        if live.viewer_count() == 0 && !live.ended() {
            self.arm_idle(live);
        }
    }

    /// A window left. With none left the session stops after
    /// [`IDLE_STOP`].
    pub fn viewer_left(&self, live: &Arc<Live>) {
        if !live.viewer_left() || live.ended() {
            return;
        }
        self.arm_idle(live);
    }

    fn arm_idle(&self, live: &Arc<Live>) {
        let me = self.me.clone();
        let (user, id, wait) = (
            live.info.user_id,
            live.info.session_id.clone(),
            self.idle_stop,
        );
        live.set_idle_timer(tokio::spawn(async move {
            tokio::time::sleep(wait).await;
            if let Some(hub) = me.upgrade() {
                // A window that joined while this timer was set (between the
                // count and the arming) keeps the session.
                if hub
                    .attach(user, &id)
                    .is_some_and(|live| live.viewer_count() > 0)
                {
                    return;
                }
                hub.stop_if(user, &id, "idle").await;
            }
        }));
    }

    /// The window's Close: stops the account's browser.
    pub async fn stop(&self, user: i64) {
        if let Some(live) = self.current(user) {
            let id = live.info.session_id.clone();
            self.stop_if(user, &id, "stopped").await;
        }
    }

    async fn stop_if(&self, user: i64, id: &str, reason: &str) {
        let Some(live) = self.attach(user, id) else {
            return;
        };
        let reason = match self.host.stop_session(id).await {
            Ok(Stopped::Already(rast_reason)) => rast_reason,
            Ok(Stopped::Ended) => reason.to_string(),
            Err(error) if error.status == 404 => reason.to_string(),
            Err(error) => {
                tracing::warn!(session = %id, "stop: {}", error.code);
                reason.to_string()
            }
        };
        self.remove(user, &live);
        live.finish(&reason, None);
    }

    /// RAST or the browser ended the session: tell the windows.
    pub async fn end(&self, user: i64, id: &str, reason: &str, detail: Option<&str>) {
        let Some(live) = self.attach(user, id) else {
            return;
        };
        self.remove(user, &live);
        live.finish(reason, detail);
    }

    fn remove(&self, user: i64, live: &Arc<Live>) {
        let mut lives = self.lives.lock().unwrap();
        if lives.get(&user).is_some_and(|l| Arc::ptr_eq(l, live)) {
            lives.remove(&user);
        }
    }

    /// Checks RAST's list against the sessions held. `polled` is when the
    /// request went out: sessions taken up after that are not judged by it.
    pub async fn reconcile(&self, list: &SessionsList, polled: Instant) {
        let held: Vec<Arc<Live>> = self.lives.lock().unwrap().values().cloned().collect();
        for live in held {
            if live.born > polled {
                continue;
            }
            let id = live.info.session_id.as_str();
            let user = live.info.user_id;
            if let Some(ended) = list.ended.iter().find(|e| e.session_id == id) {
                self.end(user, id, &ended.reason, ended.detail.as_deref())
                    .await;
            } else if !list.granted {
                self.end(user, id, "revoked", None).await;
            } else if !list.sessions.iter().any(|s| s.session_id == id) {
                self.end(user, id, "exited", Some("missing")).await;
            }
        }
    }

    /// The long poll: one request is open while RAST has nothing new.
    pub async fn watch(self: Arc<Self>) {
        let mut since: Option<u64> = None;
        let mut failures = 0u32;
        loop {
            let polled = Instant::now();
            match self.host.sessions(since, WATCH_SECS).await {
                Ok(list) => {
                    failures = 0;
                    self.note_granted(list.granted);
                    self.reconcile(&list, polled).await;
                    let quick = polled.elapsed() < Duration::from_millis(500);
                    let same = since == Some(list.revision);
                    since = list.granted.then_some(list.revision);
                    if quick && (same || !list.granted) {
                        // An answer that did not wait: do not spin.
                        tokio::time::sleep(Duration::from_secs(2)).await;
                    }
                }
                Err(error) => {
                    if failures == 0 {
                        tracing::warn!("RAST's session list: {}", error.code);
                    }
                    failures = failures.saturating_add(1);
                    since = None;
                    tokio::time::sleep(Duration::from_secs((1u64 << failures.min(5)).min(30)))
                        .await;
                }
            }
        }
    }
}

/// Makes `<data>/accounts/<user>/` (0700, the package's): RAST makes the
/// account's browser profile inside it (`docs/BROWSER-DESIGN.md` §18.5).
pub fn account_folder(data: &Path, user: i64) -> std::io::Result<PathBuf> {
    use std::os::unix::fs::DirBuilderExt as _;
    let mut builder = std::fs::DirBuilder::new();
    builder.mode(0o700);
    let accounts = data.join("accounts");
    let own = accounts.join(user.to_string());
    for dir in [&accounts, &own] {
        match builder.create(dir) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(e) => return Err(e),
        }
    }
    Ok(own)
}

/// A refusal of the encoder lease. Its `not_granted` is about the app's
/// encoder switches, which differ from the Browser sessions switch.
pub fn explain_lease(error: HostError) -> OpenError {
    if error.code == "not_granted" {
        return OpenError::new(
            "encoder_not_granted",
            "RAST Browser starts once an administrator turns on an encoder for it (the processor or a graphics card) in Control Panel → Hardware → Apps.",
        );
    }
    explain(error)
}

/// A refusal from RAST in words for the window (the wording follows
/// `docs/BROWSER-DESIGN.md` §18.3).
pub fn explain(error: HostError) -> OpenError {
    let (code, message): (&str, String) = match error.code.as_str() {
        "not_granted" => (
            "not_granted",
            "The browser starts by itself once an administrator allows browser sessions in Control Panel → Hardware.".into(),
        ),
        "no_access" => (
            "no_access",
            "RAST Browser is open to the accounts an administrator allows.".into(),
        ),
        "not_ready" => ("not_ready", not_ready_message(&error.detail)),
        "too_many_sessions" => (
            "too_many_sessions",
            "The server runs as many browsers as it allows. Try again when another one closes.".into(),
        ),
        "low_memory" => (
            "low_memory",
            "The server is short on memory. Try again in a moment.".into(),
        ),
        "busy" => (
            "busy",
            "The server is starting other browsers. Try again in a moment.".into(),
        ),
        "no_encoder" | "full" | "too_many_leases" | "hardware_pending" | "lease_in_use" => (
            "encoder_busy",
            "A video encoder is busy. Try again in a moment.".into(),
        ),
        "helper_off" | "helper_old" => (
            "helper",
            "RAST's root helper needs a restart before browsers can start (an administrator runs: sudo systemctl restart rast-terminal.service).".into(),
        ),
        "start_failed" => (
            "start_failed",
            match error.detail["detail"].as_str() {
                Some(why) => format!("The browser failed to start ({why})."),
                None => "The browser failed to start.".into(),
            },
        ),
        "unreachable" | "bad_answer" => (
            "rast_unreachable",
            "RAST gave an unexpected answer. Try again in a moment.".into(),
        ),
        _ => (
            "start_failed",
            "The browser failed to start. Try again in a moment.".into(),
        ),
    };
    OpenError {
        code: code.into(),
        message,
    }
}

/// What the missing requirements say, from `error.requirements`.
fn not_ready_message(detail: &Value) -> String {
    let mut lines = Vec::new();
    if let Some(map) = detail["requirements"].as_object() {
        for value in map.values() {
            if value["state"].as_str() == Some("missing")
                && let Some(text) = value["message"].as_str()
                && !lines.contains(&text)
            {
                lines.push(text);
            }
        }
    }
    if lines.is_empty() {
        "The server needs more installed before browsers start. An administrator sees what in Control Panel → Hardware.".into()
    } else {
        lines.join(" ")
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::host::mock::{Mock, session_json};
    use crate::live::tests::fake_browser;

    const ID: &str = "s3f9a0c41d2b7e655";

    fn params() -> StartParams {
        StartParams {
            width: 1281,
            height: 721,
            scale: 1.0,
            audio: true,
            locale: Some("en-US".into()),
            timezone: Some("../x".into()),
        }
    }

    fn own_uid() -> u32 {
        std::os::unix::fs::MetadataExt::uid(&std::fs::metadata("/proc/self").unwrap())
    }

    /// A session answer whose control socket is a fake browser's.
    struct Fixture {
        mock: Mock,
        _dir: tempfile::TempDir,
    }

    async fn fixture(user: i64) -> Fixture {
        let mock = Mock::start().await;
        let dir = tempfile::tempdir().unwrap();
        let socket = dir.path().join("cdp.sock");
        let listener = tokio::net::UnixListener::bind(&socket).unwrap();
        tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                let _ = fake_browser(stream);
            }
        });
        let mut session = session_json(ID, user);
        session["sockets"]["cdp"] = json!(socket);
        session["peers"]["browserUid"] = json!(own_uid());
        mock.answer(
            "GET /v1/sessions",
            200,
            json!({"granted": true, "revision": 1, "sessions": [], "ended": []}),
        );
        mock.answer(
            "POST /v1/hardware/leases",
            200,
            json!({"leaseId": "hl_lease", "api": "software"}),
        );
        mock.answer("POST /v1/sessions", 200, session);
        mock.answer(
            &format!("DELETE /v1/sessions/{ID}"),
            200,
            json!({"ended": true}),
        );
        Fixture { mock, _dir: dir }
    }

    #[tokio::test]
    async fn a_start_leases_an_encoder_and_starts_for_the_account() {
        let f = fixture(7).await;
        let hub = Hub::new(f.mock.host.clone());
        let live = hub.open(7, &params()).await.unwrap();
        assert_eq!(live.info.session_id, ID);
        let seen = f.mock.seen();
        let post = seen
            .iter()
            .find(|s| s.path == "/v1/sessions" && s.method == "POST")
            .unwrap();
        assert_eq!(post.body["userId"], 7);
        assert_eq!(post.body["leaseId"], "hl_lease");
        assert_eq!(
            (post.body["width"].clone(), post.body["height"].clone()),
            (json!(1280), json!(720))
        );
        assert!(
            post.body.get("timezone").is_none(),
            "an odd time zone is left out"
        );
        assert_eq!(post.body["locale"], "en-US");
        // The account has its session; another account has none.
        assert!(hub.current(7).is_some());
        assert!(hub.current(8).is_none());
        assert!(hub.attach(7, ID).is_some());
        assert!(
            hub.attach(8, ID).is_none(),
            "another account never attaches"
        );
        assert!(hub.attach(7, "s0000000000000000").is_none());
    }

    #[tokio::test]
    async fn a_refit_that_cannot_stop_the_browser_keeps_it() {
        let f = fixture(7).await;
        f.mock
            .state
            .lock()
            .unwrap()
            .answers
            .remove(&format!("DELETE /v1/sessions/{ID}"));
        f.mock.answer(
            &format!("DELETE /v1/sessions/{ID}"),
            503,
            json!({"error": {"code": "busy", "message": "m"}}),
        );
        let hub = Hub::new(f.mock.host.clone());
        let live = hub.open(7, &params()).await.unwrap();
        let mut wider = params();
        wider.width = 1600;
        let error = hub.refit(7, ID, &wider).await.unwrap_err();
        assert_eq!(error.code, "resize_failed");
        assert!(!live.ended());
        assert!(Arc::ptr_eq(&hub.current(7).unwrap(), &live));
    }

    #[tokio::test]
    async fn a_second_window_gets_the_same_session() {
        let f = fixture(7).await;
        let hub = Hub::new(f.mock.host.clone());
        let first = hub.open(7, &params()).await.unwrap();
        let second = hub.open(7, &params()).await.unwrap();
        assert!(Arc::ptr_eq(&first, &second));
        let posts = f
            .mock
            .seen()
            .iter()
            .filter(|s| s.method == "POST" && s.path == "/v1/sessions")
            .count();
        assert_eq!(posts, 1);
    }

    #[tokio::test]
    async fn a_session_rast_already_runs_for_the_account_is_taken_up() {
        let f = fixture(7).await;
        let existing = f.mock.state.lock().unwrap().answers["POST /v1/sessions"][0]
            .1
            .clone();
        f.mock.answer(
            "GET /v1/sessions",
            200,
            json!({"granted": true, "revision": 2, "sessions": [existing, ], "ended": []}),
        );
        // The queue answers the first call with the empty list; drop it.
        f.mock
            .state
            .lock()
            .unwrap()
            .answers
            .get_mut("GET /v1/sessions")
            .unwrap()
            .pop_front();
        let hub = Hub::new(f.mock.host.clone());
        hub.open(7, &params()).await.unwrap();
        assert!(
            !f.mock.seen().iter().any(|s| s.method == "POST"),
            "no lease and no new session"
        );
    }

    #[test]
    fn the_account_folder_is_made_once_and_kept_private() {
        use std::os::unix::fs::PermissionsExt as _;
        let dir = tempfile::tempdir().unwrap();
        let own = account_folder(dir.path(), 7).unwrap();
        assert_eq!(own, dir.path().join("accounts/7"));
        for path in [dir.path().join("accounts"), own.clone()] {
            let mode = std::fs::metadata(&path).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o700, "{}", path.display());
        }
        // Again: it is there already.
        std::fs::write(own.join("kept"), b"x").unwrap();
        assert_eq!(account_folder(dir.path(), 7).unwrap(), own);
        assert!(own.join("kept").exists());
        assert!(account_folder(dir.path(), 8).unwrap().is_dir());
    }

    #[tokio::test]
    async fn another_accounts_session_is_never_adopted() {
        let f = fixture(7).await;
        let theirs = session_json("s1111111111111111", 9);
        f.mock
            .state
            .lock()
            .unwrap()
            .answers
            .get_mut("GET /v1/sessions")
            .unwrap()
            .clear();
        f.mock.answer(
            "GET /v1/sessions",
            200,
            json!({"granted": true, "revision": 2, "sessions": [theirs], "ended": []}),
        );
        let hub = Hub::new(f.mock.host.clone());
        let live = hub.open(7, &params()).await.unwrap();
        assert_eq!(live.info.user_id, 7);
        assert!(
            f.mock
                .seen()
                .iter()
                .any(|s| s.method == "POST" && s.path == "/v1/sessions")
        );
    }

    #[tokio::test]
    async fn without_the_grant_the_start_says_where_to_switch_it_on() {
        let mock = Mock::start().await;
        mock.answer("GET /v1/sessions", 200, json!({"granted": false}));
        let hub = Hub::new(mock.host.clone());
        let error = hub.open(7, &params()).await.unwrap_err();
        assert_eq!(error.code, "not_granted");
        assert!(error.message.contains("Control Panel → Hardware"));
        assert!(!mock.seen().iter().any(|s| s.method == "POST"));
    }

    #[tokio::test]
    async fn a_refused_start_gives_the_lease_back() {
        let f = fixture(7).await;
        f.mock
            .state
            .lock()
            .unwrap()
            .answers
            .remove("POST /v1/sessions");
        f.mock.answer(
            "POST /v1/sessions",
            503,
            json!({"error": {"code": "low_memory", "message": "m"}}),
        );
        f.mock.answer(
            "DELETE /v1/hardware/leases/hl_lease",
            200,
            json!({"ended": true}),
        );
        let hub = Hub::new(f.mock.host.clone());
        let error = hub.open(7, &params()).await.unwrap_err();
        assert_eq!(error.code, "low_memory");
        assert!(
            f.mock
                .seen()
                .iter()
                .any(|s| s.method == "DELETE" && s.path == "/v1/hardware/leases/hl_lease")
        );
        assert!(hub.current(7).is_none());
    }

    #[tokio::test]
    async fn a_session_whose_control_socket_is_another_users_is_stopped() {
        let f = fixture(7).await;
        let mut session = f.mock.state.lock().unwrap().answers["POST /v1/sessions"][0]
            .1
            .clone();
        session["peers"]["browserUid"] = json!(own_uid() + 1);
        f.mock
            .state
            .lock()
            .unwrap()
            .answers
            .remove("POST /v1/sessions");
        f.mock.answer("POST /v1/sessions", 200, session);
        let hub = Hub::new(f.mock.host.clone());
        let error = hub.open(7, &params()).await.unwrap_err();
        assert_eq!(error.code, "control_failed");
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert!(
            f.mock
                .seen()
                .iter()
                .any(|s| s.method == "DELETE" && s.path == format!("/v1/sessions/{ID}"))
        );
    }

    #[tokio::test]
    async fn close_stops_the_session_and_tells_the_windows() {
        let f = fixture(7).await;
        let hub = Hub::new(f.mock.host.clone());
        let live = hub.open(7, &params()).await.unwrap();
        let mut heard = live.subscribe();
        hub.stop(7).await;
        assert!(
            f.mock
                .seen()
                .iter()
                .any(|s| s.method == "DELETE" && s.path == format!("/v1/sessions/{ID}"))
        );
        assert!(hub.current(7).is_none());
        loop {
            if let crate::protocol::Outgoing::Ended { reason, .. } = heard.recv().await.unwrap() {
                assert_eq!(reason, "stopped");
                break;
            }
        }
    }

    #[tokio::test]
    async fn rasts_list_ends_sessions_with_its_reasons() {
        let f = fixture(7).await;
        let hub = Hub::new(f.mock.host.clone());
        let live = hub.open(7, &params()).await.unwrap();
        let later = Instant::now() + Duration::from_secs(1);
        let list = |value| serde_json::from_value::<SessionsList>(value).unwrap();
        // Listed as running: kept.
        hub.reconcile(
            &list(json!({"granted": true, "revision": 3, "sessions": [session_json(ID, 7)]})),
            later,
        )
        .await;
        assert!(!live.ended());
        // A session taken up after the request went out is not judged by it.
        hub.reconcile(
            &list(json!({"granted": true, "revision": 3, "sessions": []})),
            Instant::now() - Duration::from_secs(5),
        )
        .await;
        assert!(!live.ended());
        // RAST names a reason.
        hub.reconcile(
            &list(json!({"granted": true, "revision": 4, "sessions": [],
            "ended": [{"sessionId": ID, "userId": 7, "reason": "exited", "detail": "sandbox"}]})),
            later,
        )
        .await;
        assert!(live.ended());
        assert!(hub.current(7).is_none());
        assert!(
            matches!(live.welcome().await.last(), Some(crate::protocol::Outgoing::Ended { reason, detail: Some(d) }) if reason == "exited" && d == "sandbox")
        );
    }

    #[tokio::test]
    async fn a_taken_back_grant_reads_as_revoked() {
        let f = fixture(7).await;
        let hub = Hub::new(f.mock.host.clone());
        let live = hub.open(7, &params()).await.unwrap();
        let list: SessionsList = serde_json::from_value(json!({"granted": false})).unwrap();
        hub.reconcile(&list, Instant::now() + Duration::from_secs(1))
            .await;
        assert!(
            matches!(live.welcome().await.last(), Some(crate::protocol::Outgoing::Ended { reason, .. }) if reason == "revoked")
        );
    }

    #[tokio::test(start_paused = true)]
    async fn a_session_whose_window_left_before_it_started_stops_when_idle() {
        let f = fixture(7).await;
        let hub = Hub::with_idle(f.mock.host.clone(), Duration::from_secs(60));
        let live = hub.open(7, &params()).await.unwrap();
        // The window that asked is gone: nobody joins.
        hub.unwatched(&live);
        tokio::time::sleep(Duration::from_secs(61)).await;
        for _ in 0..20 {
            tokio::task::yield_now().await;
        }
        assert!(live.ended());
    }

    #[tokio::test(start_paused = true)]
    async fn an_unwatched_session_that_a_window_joined_keeps_running() {
        let f = fixture(7).await;
        let hub = Hub::with_idle(f.mock.host.clone(), Duration::from_secs(60));
        let live = hub.open(7, &params()).await.unwrap();
        hub.viewer_joined(&live);
        hub.unwatched(&live);
        tokio::time::sleep(Duration::from_secs(120)).await;
        assert!(!live.ended());
    }

    #[tokio::test]
    async fn refits_wait_a_few_seconds_between_them() {
        let f = fixture(7).await;
        let hub = Hub::new(f.mock.host.clone());
        hub.open(7, &params()).await.unwrap();
        let mut wider = params();
        wider.width = 1600;
        hub.refit(7, ID, &wider).await.unwrap();
        let again = hub.refit(7, ID, &params()).await.unwrap_err();
        assert_eq!(again.code, "resize_failed");
        assert!(again.message.contains("few seconds"), "{}", again.message);
    }

    #[tokio::test]
    async fn a_refit_hides_the_old_session_before_it_stops_it() {
        // Its end, heard from RAST's poll or its control socket while the
        // stop runs, must not end it as anything but `resized`.
        let f = fixture(7).await;
        let hub = Hub::new(f.mock.host.clone());
        let live = hub.open(7, &params()).await.unwrap();
        let mut heard = live.subscribe();
        let mut wider = params();
        wider.width = 1600;
        let refit = hub.refit(7, ID, &wider);
        let racer = async {
            // The stop is under way: the control socket closes.
            tokio::task::yield_now().await;
            hub.end(7, ID, "exited", Some("disconnected")).await;
        };
        let (result, ()) = tokio::join!(refit, racer);
        result.unwrap();
        loop {
            if let crate::protocol::Outgoing::Ended { reason, .. } = heard.recv().await.unwrap() {
                assert_eq!(reason, "resized");
                break;
            }
        }
    }

    #[tokio::test(start_paused = true)]
    async fn the_session_stops_after_the_idle_time_with_no_window() {
        let f = fixture(7).await;
        let hub = Hub::with_idle(f.mock.host.clone(), Duration::from_secs(60));
        let live = hub.open(7, &params()).await.unwrap();
        hub.viewer_joined(&live);
        hub.viewer_left(&live);
        tokio::time::sleep(Duration::from_secs(30)).await;
        // A window returns in time: the timer stops.
        hub.viewer_joined(&live);
        tokio::time::sleep(Duration::from_secs(120)).await;
        assert!(!live.ended());
        hub.viewer_left(&live);
        tokio::time::sleep(Duration::from_secs(61)).await;
        tokio::task::yield_now().await;
        for _ in 0..20 {
            tokio::task::yield_now().await;
        }
        assert!(live.ended());
        assert!(
            matches!(live.welcome().await.last(), Some(crate::protocol::Outgoing::Ended { reason, .. }) if reason == "idle")
        );
    }

    #[test]
    fn rasts_refusals_come_out_as_plain_sentences() {
        let error = |code: &str, detail: Value| HostError {
            status: 503,
            code: code.into(),
            message: "m".into(),
            detail,
        };
        assert_eq!(explain(error("busy", Value::Null)).code, "busy");
        assert_eq!(
            explain(error("no_encoder", Value::Null)).code,
            "encoder_busy"
        );
        assert!(
            explain(error("start_failed", json!({"detail": "disk"})))
                .message
                .contains("(disk)")
        );
        let missing = json!({"requirements": {"network": {"state": "missing", "message": "An administrator installs pasta in Control Panel → Hardware."}, "display": {"state": "ok"}}});
        assert_eq!(
            explain(error("not_ready", missing)).message,
            "An administrator installs pasta in Control Panel → Hardware."
        );
        // No sentence of ours uses the words the wording rule leaves out.
        for code in [
            "not_granted",
            "no_access",
            "not_ready",
            "too_many_sessions",
            "low_memory",
            "busy",
            "no_encoder",
            "helper_old",
            "start_failed",
            "unreachable",
            "other",
        ] {
            let text = explain(error(code, Value::Null)).message.to_lowercase();
            for word in [" no ", "don't", "won't", "can't", "couldn't", "cannot"] {
                assert!(!format!(" {text} ").contains(word), "{code}: {text}");
            }
        }
    }
}
