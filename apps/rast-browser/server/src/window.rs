//! One window's WebSocket (`/api/browser/ws`). RAST has checked the person's
//! sign-in, the CSRF token and the access to the app; the account is the one
//! RAST names in `X-Rast-User`, and the window's messages never choose
//! another (`PROTOCOL.md`).

use std::sync::Arc;

use axum::extract::ws::{Message, WebSocket};
use tokio::sync::mpsc;
use tokio::task::JoinHandle;

use crate::hub::{Hub, OpenError};
use crate::live::{CmdError, Live};
use crate::protocol::{Incoming, Outgoing, StartParams};

/// The least time between a refusal and the start that follows it.
const RETRY_GAP: std::time::Duration = std::time::Duration::from_secs(2);

/// How often a window refused for its encoder asks whether one is on.
const ENCODER_LOOK: std::time::Duration = std::time::Duration::from_secs(5);

/// Runs the connection until the window or the server ends it.
pub async fn serve(mut socket: WebSocket, hub: Arc<Hub>, user: i64) {
    let (out, mut queue) = mpsc::channel::<Outgoing>(256);
    let (joined_tx, mut joined) = mpsc::channel::<Result<Arc<Live>, OpenError>>(2);
    let (retry_tx, mut retry) = mpsc::channel::<StartParams>(1);
    let mut conn = Conn {
        hub: hub.clone(),
        user,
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
        tokio::select! {
            incoming = socket.recv() => match incoming {
                Some(Ok(Message::Text(text))) => conn.on_text(text.as_str()).await,
                // TODO(task 17/18): binary messages (device uploads, W acks).
                Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                Some(Ok(_)) => {}
            },
            Some(message) = queue.recv() => {
                if socket.send(Message::Text(message.text().into())).await.is_err() {
                    break;
                }
            }
            Some(result) = joined.recv() => conn.on_joined(result).await,
            Some(params) = retry.recv() => conn.start(params).await,
        }
    }
    conn.leave();
}

struct Conn {
    hub: Arc<Hub>,
    /// The account RAST named for this connection.
    user: i64,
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
            Incoming::Attach { session_id } => {
                if self.live.is_some() || self.starting {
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
            Incoming::Later => {
                // TODO(task 17/18): ack, pause, resume, input, clipboard.
            }
            command => {
                let Some(live) = self.live.clone() else {
                    self.say(Outgoing::error("not_started", "Start the browser first."))
                        .await;
                    return;
                };
                if let Err(error) = run(&live, command).await {
                    self.say(error.into_message()).await;
                }
            }
        }
    }

    async fn start(&mut self, params: StartParams) {
        if self.live.is_some() || self.starting {
            return; // already on its way
        }
        self.stop_waiting();
        self.starting = true;
        self.params = Some(params.clone());
        self.say(Outgoing::Starting).await;
        let (hub, user, joined) = (self.hub.clone(), self.user, self.joined.clone());
        tokio::spawn(async move {
            let _ = joined.send(hub.open(user, &params).await).await;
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
            Ok(live) => {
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
                self.live = Some(live);
            }
        }
    }

    /// The window left.
    fn leave(&mut self) {
        self.stop_waiting();
        if let Some(forwarder) = self.forwarder.take() {
            forwarder.abort();
        }
        if let Some(live) = self.live.take() {
            self.hub.viewer_left(&live);
        }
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
        Incoming::Start(_) | Incoming::Attach { .. } | Incoming::Close | Incoming::Later => Ok(()),
    }
}
