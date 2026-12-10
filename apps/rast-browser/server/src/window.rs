//! One window's WebSocket (`/api/browser/ws`). RAST has checked the person's
//! sign-in, the CSRF token and the access to the app; the account is the one
//! RAST names in `X-Rast-User`, and the window's messages never choose
//! another (`PROTOCOL.md`).

use std::sync::Arc;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};

use axum::extract::ws::{Message, WebSocket};
use bytes::Bytes;
use tokio::sync::mpsc;
use tokio::task::JoinHandle;

use crate::hub::{Hub, OpenError};
use crate::live::{CmdError, Live};
use crate::protocol::{
    CLIPBOARD_CAP, Incoming, Outgoing, StartParams, UPLOAD_PIECE_MAX, UPLOAD_PIECE_TYPE,
};
use crate::video::{FRAME_QUEUE, SDP_CAP, ViewerSink};

/// Numbers the window connections of this process (the viewer's name in
/// [`crate::video::Video`]).
static NEXT_WINDOW: AtomicU64 = AtomicU64::new(1);

/// The least time between a refusal and the start that follows it.
const RETRY_GAP: std::time::Duration = std::time::Duration::from_secs(2);

/// How often a window refused for its encoder asks whether one is on.
const ENCODER_LOOK: std::time::Duration = std::time::Duration::from_secs(5);

/// Runs the connection until the window or the server ends it.
pub async fn serve(mut socket: WebSocket, hub: Arc<Hub>, user: i64) {
    let (out, mut queue) = mpsc::channel::<Outgoing>(256);
    let (frames_tx, mut frames) = mpsc::channel::<Bytes>(FRAME_QUEUE);
    let (joined_tx, mut joined) = mpsc::channel::<Result<Arc<Live>, OpenError>>(2);
    let (retry_tx, mut retry) = mpsc::channel::<StartParams>(1);
    let sink = ViewerSink {
        id: NEXT_WINDOW.fetch_add(1, Ordering::Relaxed),
        frames: frames_tx,
        queued: Arc::new(AtomicUsize::new(0)),
        notes: out.clone(),
    };
    let queued = sink.queued.clone();
    let mut conn = Conn {
        hub: hub.clone(),
        user,
        sink,
        out: out.clone(),
        joined: joined_tx,
        retry: retry_tx,
        live: None,
        forwarder: None,
        starting: false,
        params: None,
        waiting: None,
    };
    loop {
        // Text before video, so `ready` and `viewer` reach the window before
        // the frames they describe.
        tokio::select! {
            biased;
            incoming = socket.recv() => match incoming {
                Some(Ok(Message::Text(text))) => conn.on_text(text.as_str()).await,
                Some(Ok(Message::Binary(bytes))) => conn.on_binary(&bytes).await,
                Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                Some(Ok(_)) => {}
            },
            Some(message) = queue.recv() => {
                if socket.send(Message::Text(message.text().into())).await.is_err() {
                    break;
                }
            }
            Some(frame) = frames.recv() => {
                let size = frame.len();
                let sent = socket.send(Message::Binary(frame)).await;
                queued.fetch_sub(size, Ordering::SeqCst);
                if sent.is_err() {
                    break;
                }
            }
            Some(result) = joined.recv() => conn.on_joined(result).await,
            Some(params) = retry.recv() => conn.start(params).await,
        }
    }
    // A start or fit still under way answers into a closed channel, and
    // `handed` lets its session stop when idle; one answered already waits
    // in the channel and is handled the same way.
    joined.close();
    conn.leave().await;
    while let Ok(Ok(live)) = joined.try_recv() {
        hub.unwatched(&live);
    }
}

struct Conn {
    hub: Arc<Hub>,
    /// The account RAST named for this connection.
    user: i64,
    /// Where this window takes the video when it is the viewer.
    sink: ViewerSink,
    out: mpsc::Sender<Outgoing>,
    joined: mpsc::Sender<Result<Arc<Live>, OpenError>>,
    /// A start to run again once the app's grant is on.
    retry: mpsc::Sender<StartParams>,
    live: Option<Arc<Live>>,
    forwarder: Option<JoinHandle<()>>,
    starting: bool,
    /// The window's last start, for the start that follows the grant.
    params: Option<StartParams>,
    /// Waits for the grant after a start was refused for it.
    waiting: Option<JoinHandle<()>>,
}

impl Conn {
    async fn say(&self, message: Outgoing) {
        let _ = self.out.send(message).await;
    }

    /// The live session when this window is its shown viewer (not paused).
    fn viewing(&self) -> Option<Arc<Live>> {
        let live = self.live.clone()?;
        live.video()
            .is_some_and(|v| v.is_active_viewer(self.sink.id))
            .then_some(live)
    }

    /// A binary message: a piece of a device upload, from the viewer only.
    async fn on_binary(&mut self, bytes: &[u8]) {
        if bytes.len() < 5 || bytes[0] != UPLOAD_PIECE_TYPE || bytes.len() - 5 > UPLOAD_PIECE_MAX {
            return;
        }
        let id = u32::from_be_bytes([bytes[1], bytes[2], bytes[3], bytes[4]]);
        if let Some(live) = self.viewing() {
            live.upload_piece(self.sink.id, id, &bytes[5..]).await;
        }
    }

    async fn on_text(&mut self, text: &str) {
        let message: Incoming = match serde_json::from_str(text) {
            Ok(message) => message,
            Err(_) => {
                self.say(Outgoing::error(
                    "bad_message",
                    "RAST Browser did not understand that message.",
                ))
                .await;
                return;
            }
        };
        match message {
            Incoming::Start(params) => self.start(params).await,
            Incoming::Fit(params) => self.fit(params).await,
            Incoming::Attach { session_id } => {
                if self.running().is_some() || self.starting {
                    return;
                }
                match self.hub.attach(self.user, &session_id) {
                    Some(live) => self.on_joined(Ok(live)).await,
                    None => {
                        self.say(Outgoing::error(
                            "no_session",
                            "That browser has ended. Start a new one.",
                        ))
                        .await;
                    }
                }
            }
            Incoming::Close => {
                self.hub.stop(self.user).await;
            }
            Incoming::Clipboard { text, paste } => {
                // From the viewer only (Video checks), never logged.
                if !text.is_empty()
                    && text.len() <= CLIPBOARD_CAP
                    && let Some(video) = self.live.as_ref().and_then(|l| l.video())
                {
                    video.clipboard(self.sink.id, &text, paste);
                }
            }
            Incoming::Ack { seq } => {
                if let Some(video) = self.live.as_ref().and_then(|l| l.video()) {
                    video.ack(self.sink.id, seq);
                }
            }
            Incoming::Keyframe => {
                if let Some(video) = self.live.as_ref().and_then(|l| l.video()) {
                    video.keyframe(self.sink.id);
                }
            }
            Incoming::Pause => {
                if let Some(video) = self.live.as_ref().and_then(|l| l.video()) {
                    video.pause(self.sink.id);
                }
            }
            Incoming::Resume => {
                if let Some(video) = self.live.as_ref().and_then(|l| l.video()) {
                    video.resume(self.sink.clone());
                }
            }
            Incoming::Input(event) => {
                if let Some(video) = self.live.as_ref().and_then(|l| l.video()) {
                    video.input(self.sink.id, &event);
                }
            }
            Incoming::Ping { t } => {
                if t.is_finite() {
                    self.say(Outgoing::Pong { t }).await;
                }
            }
            rtc @ (Incoming::RtcStart
            | Incoming::RtcAnswer { .. }
            | Incoming::RtcUse { .. }
            | Incoming::RtcStop) => {
                if let (Some(video), Some(message)) = (
                    self.live.as_ref().and_then(|l| l.video()),
                    rtc_message(&rtc),
                ) {
                    video.rtc(self.sink.id, message);
                }
            }
            Incoming::UploadDevice { id, files } => {
                if let Some(live) = self.viewing() {
                    live.upload_device(self.sink.id, id, &files).await;
                }
            }
            Incoming::UploadRast { id, paths } => {
                if let Some(live) = self.viewing() {
                    live.upload_rast(id, paths).await;
                }
            }
            Incoming::UploadCancel { id } => {
                if let Some(live) = self.viewing() {
                    live.upload_cancel(id).await;
                }
            }
            Incoming::DownloadCancel { id } => {
                if let Some(live) = &self.live {
                    live.download_cancel(&id);
                }
            }
            Incoming::Text { text } => {
                let Some(live) = self.live.clone() else {
                    return;
                };
                // Typed text counts from the viewer only, as its keys do.
                if !live.video().is_some_and(|v| v.is_viewer(self.sink.id)) {
                    return;
                }
                if let Err(error) = live.insert_text(&text).await {
                    tracing::info!(code = error.code, "typed text failed");
                    self.say(error.into_message()).await;
                }
            }
            command => {
                let Some(live) = self.running().cloned() else {
                    self.say(Outgoing::error("not_started", "Start the browser first."))
                        .await;
                    return;
                };
                let kind = command.kind();
                if let Err(error) = run(&live, command).await {
                    // The kind and the code only: never the address.
                    tracing::info!(command = kind, code = error.code, "a command failed");
                    self.say(error.into_message()).await;
                }
            }
        }
    }

    /// The session this window follows, while it runs.
    fn running(&self) -> Option<&Arc<Live>> {
        self.live.as_ref().filter(|live| !live.ended())
    }

    async fn start(&mut self, params: StartParams) {
        if self.running().is_some() || self.starting {
            return; // already on its way
        }
        self.stop_waiting();
        self.starting = true;
        self.params = Some(params.clone());
        self.say(Outgoing::Starting).await;
        let (hub, user, joined) = (self.hub.clone(), self.user, self.joined.clone());
        tokio::spawn(async move {
            handed(&hub, &joined, hub.open(user, &params).await).await;
        });
    }

    /// "Fit to window": the account's browser again at this window's size.
    /// Nothing happens when the size is the session's already.
    async fn fit(&mut self, params: StartParams) {
        if self.starting {
            return;
        }
        let Some(live) = self.running().cloned() else {
            self.say(Outgoing::error("not_started", "Start the browser first."))
                .await;
            return;
        };
        // The window that shows the page fits it (any window when there is
        // no picture).
        if live.video().is_some_and(|v| !v.is_viewer(self.sink.id)) {
            return;
        }
        let screen = crate::protocol::screen(&params);
        if (screen.width, screen.height) == (live.info.width, live.info.height) {
            return;
        }
        self.stop_waiting();
        self.starting = true;
        self.params = Some(params.clone());
        self.say(Outgoing::Starting).await;
        let (hub, user, joined) = (self.hub.clone(), self.user, self.joined.clone());
        let id = live.info.session_id.clone();
        tokio::spawn(async move {
            handed(&hub, &joined, hub.refit(user, &id, &params).await).await;
        });
    }

    /// After a refusal for a switch that is off, starts again by itself
    /// once the switch is on. Never sooner than [`RETRY_GAP`], so a
    /// refusal that repeats cannot make the window flicker.
    fn wait_then_start(&mut self, code: &str, params: StartParams) {
        let (hub, retry) = (self.hub.clone(), self.retry.clone());
        let task = match code {
            "not_granted" => tokio::spawn(async move {
                tokio::time::sleep(RETRY_GAP).await;
                hub.wait_for_grant().await;
                let _ = retry.send(params).await;
            }),
            "encoder_not_granted" => tokio::spawn(async move {
                loop {
                    tokio::time::sleep(ENCODER_LOOK).await;
                    if hub.host().encoder_granted().await == Ok(true) {
                        break;
                    }
                }
                let _ = retry.send(params).await;
            }),
            _ => return,
        };
        self.stop_waiting();
        self.waiting = Some(task);
    }

    fn stop_waiting(&mut self) {
        if let Some(waiting) = self.waiting.take() {
            waiting.abort();
        }
    }

    async fn on_joined(&mut self, result: Result<Arc<Live>, OpenError>) {
        self.starting = false;
        match result {
            Err(error) => {
                if let Some(params) = self.params.clone() {
                    self.wait_then_start(&error.code, params);
                }
                self.say(Outgoing::error(&error.code, &error.message)).await;
            }
            Ok(live) if self.live.as_ref().is_some_and(|l| Arc::ptr_eq(l, &live)) => {}
            Ok(live) => {
                // A window that followed an ended session lets it go first.
                self.drop_live().await;
                self.hub.viewer_joined(&live);
                let mut heard = live.subscribe();
                let out = self.out.clone();
                // What happens from now on reaches the window; the welcome
                // follows the subscription, so nothing falls between.
                self.forwarder = Some(tokio::spawn(async move {
                    loop {
                        match heard.recv().await {
                            Ok(message) => {
                                if out.send(message).await.is_err() {
                                    return;
                                }
                            }
                            Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {}
                            Err(_) => return,
                        }
                    }
                }));
                for message in live.welcome().await {
                    self.say(message).await;
                }
                match live.video() {
                    Some(video) => video.set_viewer(self.sink.clone()),
                    None => {
                        self.say(Outgoing::error(
                            "no_picture",
                            "The page cannot be shown. Close the browser and start it again.",
                        ))
                        .await;
                    }
                }
                self.live = Some(live);
            }
        }
    }

    /// The window left.
    async fn leave(&mut self) {
        self.stop_waiting();
        self.drop_live().await;
    }

    /// This window no longer follows its session.
    async fn drop_live(&mut self) {
        if let Some(forwarder) = self.forwarder.take() {
            forwarder.abort();
        }
        if let Some(live) = self.live.take() {
            live.window_left(self.sink.id).await;
            if let Some(video) = live.video() {
                video.leave(self.sink.id);
            }
            self.hub.viewer_left(&live);
        }
    }
}

/// Hands a start's result to its window. A window that left meanwhile
/// leaves a session no window joined: it stops when idle, as any other.
async fn handed(
    hub: &Hub,
    joined: &mpsc::Sender<Result<Arc<Live>, OpenError>>,
    result: Result<Arc<Live>, OpenError>,
) {
    if let Err(mpsc::error::SendError(Ok(live))) = joined.send(result).await {
        hub.unwatched(&live);
    }
}

/// A window's WebRTC message for the stream program, with only its known
/// fields; `None` when a field is too long.
fn rtc_message(message: &Incoming) -> Option<serde_json::Value> {
    use serde_json::json;
    match message {
        Incoming::RtcStart => Some(json!({"type": "rtc.start"})),
        Incoming::RtcAnswer { sdp } => {
            (sdp.len() <= SDP_CAP).then(|| json!({"type": "rtc.answer", "sdp": sdp}))
        }
        Incoming::RtcUse { on } => Some(json!({"type": "rtc.use", "on": on})),
        Incoming::RtcStop => Some(json!({"type": "rtc.stop"})),
        _ => None,
    }
}

/// One control command of the window.
async fn run(live: &Live, command: Incoming) -> Result<(), CmdError> {
    match command {
        Incoming::TabNew { url } => live.new_tab(url.as_deref()).await,
        Incoming::TabClose { tab_id } => live.close_tab(&tab_id).await,
        Incoming::TabActivate { tab_id } => live.activate(&tab_id).await,
        Incoming::Navigate { url, tab_id } => live.navigate(tab_id.as_deref(), &url).await,
        Incoming::Back { tab_id } => live.back(tab_id.as_deref()).await,
        Incoming::Forward { tab_id } => live.forward(tab_id.as_deref()).await,
        Incoming::Reload { tab_id } => live.reload(tab_id.as_deref()).await,
        Incoming::Stop { tab_id } => live.stop_loading(tab_id.as_deref()).await,
        // Handled before this call.
        Incoming::Start(_)
        | Incoming::Fit(_)
        | Incoming::Attach { .. }
        | Incoming::Close
        | Incoming::Clipboard { .. }
        | Incoming::Ack { .. }
        | Incoming::Keyframe
        | Incoming::Pause
        | Incoming::Resume
        | Incoming::Input(_)
        | Incoming::Ping { .. }
        | Incoming::RtcStart
        | Incoming::RtcAnswer { .. }
        | Incoming::RtcUse { .. }
        | Incoming::RtcStop
        | Incoming::Text { .. }
        | Incoming::UploadDevice { .. }
        | Incoming::UploadRast { .. }
        | Incoming::UploadCancel { .. }
        | Incoming::DownloadCancel { .. } => Ok(()),
    }
}
