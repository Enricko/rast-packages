//! RAST Browser's server program. RAST starts it next to itself (App Center
//! package `rast-browser`) and forwards `/api/browser/*` to it after its own
//! sign-in, CSRF and access checks.
//!
//! It starts a browser session for the account that opened the window
//! (RAST's host API 13: `POST /v1/sessions`), watches RAST's long poll for
//! its end, controls the browser's tabs over the DevTools socket RAST
//! relays, and serves the window's WebSocket (`PROTOCOL.md`).
//!
//! Hard rules (`docs/BROWSER-DESIGN.md` §18.14): no address, title or search
//! reaches a log; no token is passed in an argument; a session is only ever
//! started for the account RAST names in `X-Rast-User`.
//!
//! TODO(task 17/18): the video relay from the stream program (W frames in;
//! input, clipboard, pause and resume out) and the input routing.

mod address;
mod cdp;
mod downloads;
mod files;
mod host;
mod hub;
mod live;
mod protocol;
mod tabs;
mod uploads;
mod video;
mod window;

use std::os::unix::fs::PermissionsExt as _;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use axum::Extension;
use axum::Json;
use axum::Router;
use axum::extract::ws::WebSocketUpgrade;
use axum::extract::{Request, State};
use axum::http::StatusCode;
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use serde_json::{Value, json};

use crate::host::{Host, SESSIONS_API};
use crate::hub::Hub;

const VERSION: &str = env!("CARGO_PKG_VERSION");

/// The WebSocket's path, as the manifest's `webSockets` lists it.
pub const SOCKET_PATH: &str = "/api/browser/ws";
/// The window's messages are small; RAST allows up to 1 MiB from a page.
const MAX_MESSAGE: usize = 1024 * 1024;

/// The unit's credential RAST hands over (`LoadCredential`).
const TOKEN_CREDENTIAL: &str = "rast-app-token";

struct App {
    token: String,
    hub: Arc<Hub>,
}

type Shared = Arc<App>;

/// The account RAST forwarded the request for.
#[derive(Clone, Copy)]
struct User(i64);

/// The app token: the credential file first, then `RAST_APP_TOKEN` (older
/// RASTs). The token is never logged.
fn app_token() -> Result<String, String> {
    let folder = std::env::var_os("CREDENTIALS_DIRECTORY").map(PathBuf::from);
    token_from(folder.as_deref(), std::env::var("RAST_APP_TOKEN").ok())
}

fn token_from(credentials: Option<&Path>, env_token: Option<String>) -> Result<String, String> {
    let from_file = credentials
        .and_then(|folder| std::fs::read_to_string(folder.join(TOKEN_CREDENTIAL)).ok())
        .map(|text| text.trim().to_string())
        .filter(|text| !text.is_empty());
    if let Some(token) = from_file {
        return Ok(token);
    }
    env_token
        .filter(|v| !v.is_empty())
        .ok_or_else(|| "RAST_APP_TOKEN is not set (RAST starts this program)".to_string())
}

fn env(name: &str) -> Result<String, String> {
    std::env::var(name).map_err(|_| format!("{name} is not set (RAST starts this program)"))
}

#[tokio::main]
async fn main() {
    if std::env::args().nth(1).as_deref() == Some("--version") {
        println!("rast-browser {VERSION} (host API {SESSIONS_API})");
        return;
    }
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_env("RAST_BROWSER_LOG")
                .unwrap_or_else(|_| "info".into()),
        )
        .init();
    if let Err(error) = run().await {
        tracing::error!("{error}");
        std::process::exit(1);
    }
}

async fn run() -> Result<(), String> {
    let socket = PathBuf::from(env("RAST_APP_SOCKET")?);
    let token = app_token()?;
    let host = Host::new(PathBuf::from(env("RAST_HOST_SOCKET")?), token.clone());
    let hub = Hub::new(host);
    hub.set_data(PathBuf::from(env("RAST_APP_DATA")?));
    let app = Arc::new(App {
        token,
        hub: hub.clone(),
    });
    let _ = std::fs::remove_file(&socket);
    let listener = tokio::net::UnixListener::bind(&socket)
        .map_err(|e| format!("{} could not be opened: {e}", socket.display()))?;
    // RAST reaches the socket through the `rast` group.
    std::fs::set_permissions(&socket, std::fs::Permissions::from_mode(0o660))
        .map_err(|e| format!("{} could not be opened to RAST: {e}", socket.display()))?;
    tokio::spawn(hub.watch());
    tracing::info!("RAST Browser {VERSION} listening");
    axum::serve(listener, router(app))
        .await
        .map_err(|e| e.to_string())
}

fn router(app: Shared) -> Router {
    Router::new()
        .route("/api/browser/status", get(status))
        .route(SOCKET_PATH, get(socket_upgrade))
        .layer(middleware::from_fn_with_state(app.clone(), from_rast))
        .with_state(app)
}

/// Only RAST reaches the program (its token), and every request names an
/// account (`X-Rast-User`).
async fn from_rast(State(app): State<Shared>, mut request: Request, next: Next) -> Response {
    let given = request
        .headers()
        .get("x-rast-token")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    if !same(given.as_bytes(), app.token.as_bytes()) {
        return refuse(
            StatusCode::UNAUTHORIZED,
            "unauthorized",
            "Only RAST may ask RAST Browser.",
        );
    }
    let user = request
        .headers()
        .get("x-rast-user")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| serde_json::from_str::<Value>(v).ok())
        .and_then(|v| v["id"].as_i64());
    let Some(id) = user else {
        return refuse(
            StatusCode::UNAUTHORIZED,
            "unauthorized",
            "The request must name an account.",
        );
    };
    request.extensions_mut().insert(User(id));
    next.run(request).await
}

/// Compares secrets in the same time whatever they hold.
fn same(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

fn refuse(status: StatusCode, code: &str, message: &str) -> Response {
    (status, Json(json!({"error": code, "message": message}))).into_response()
}

/// The window's first look: does this RAST start sessions, and may the app?
async fn status(State(app): State<Shared>, Extension(User(user)): Extension<User>) -> Response {
    let host = app.hub.host();
    let info = match host.info().await {
        Ok(info) => info,
        Err(_) => {
            return refuse(
                StatusCode::BAD_GATEWAY,
                "rast_unreachable",
                "RAST gave an unexpected answer. Try again in a moment.",
            );
        }
    };
    let mut answer = json!({
        "version": VERSION,
        "hostApi": info.host_api,
        "supported": info.host_api >= SESSIONS_API,
        "running": app.hub.current(user).is_some(),
    });
    if info.host_api >= SESSIONS_API
        && let Ok(list) = host.sessions(None, 0).await
    {
        answer["granted"] = json!(list.granted);
        answer["ready"] = list.requirements["ready"].clone();
    }
    Json(answer).into_response()
}

async fn socket_upgrade(
    State(app): State<Shared>,
    Extension(User(user)): Extension<User>,
    upgrade: WebSocketUpgrade,
) -> Response {
    let hub = app.hub.clone();
    upgrade
        .max_message_size(MAX_MESSAGE)
        .on_upgrade(move |socket| window::serve(socket, hub, user))
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use futures_util::{SinkExt as _, StreamExt as _};
    use serde_json::json;
    use tokio_tungstenite::tungstenite::{Message, client::IntoClientRequest as _};

    use super::*;
    use crate::host::mock::{Mock, session_json};
    use crate::live::tests::fake_browser;

    const ID: &str = "s3f9a0c41d2b7e655";

    #[test]
    fn the_token_comes_from_the_credential_first() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join(TOKEN_CREDENTIAL), "from-file\n").unwrap();
        assert_eq!(
            token_from(Some(dir.path()), Some("env".into())).unwrap(),
            "from-file"
        );
        assert_eq!(token_from(None, Some("env".into())).unwrap(), "env");
        assert!(token_from(None, Some(String::new())).is_err());
        assert!(token_from(Some(dir.path()), None).is_ok());
    }

    #[test]
    fn secrets_compare_whole() {
        assert!(same(b"abc", b"abc"));
        assert!(!same(b"abc", b"abd"));
        assert!(!same(b"abc", b"abcd"));
    }

    fn own_uid() -> u32 {
        std::os::unix::fs::MetadataExt::uid(&std::fs::metadata("/proc/self").unwrap())
    }

    /// The program on a TCP port (the socket does not matter to the routes),
    /// with a mock RAST and a fake browser behind it.
    async fn serve_app(user_for_session: i64) -> (std::net::SocketAddr, Mock, tempfile::TempDir) {
        let (addr, mock, dir, _hub) = serve_app_hub(user_for_session).await;
        (addr, mock, dir)
    }

    /// [`serve_app`], with the program's hub.
    async fn serve_app_hub(
        user_for_session: i64,
    ) -> (std::net::SocketAddr, Mock, tempfile::TempDir, Arc<Hub>) {
        let mock = Mock::start().await;
        let dir = tempfile::tempdir().unwrap();
        let cdp = dir.path().join("cdp.sock");
        let listener = tokio::net::UnixListener::bind(&cdp).unwrap();
        tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                let _ = fake_browser(stream);
            }
        });
        let mut session = session_json(ID, user_for_session);
        session["sockets"]["cdp"] = json!(cdp);
        session["peers"]["browserUid"] = json!(own_uid());
        mock.answer("GET /v1/info", 200, json!({"hostApi": 13}));
        mock.answer("GET /v1/sessions", 200, json!({"granted": true, "revision": 1, "requirements": {"ready": true}, "sessions": [], "ended": []}));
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
        let hub = Hub::new(mock.host.clone());
        let app = Arc::new(App {
            token: "t0ken".into(),
            hub: hub.clone(),
        });
        let tcp = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = tcp.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(tcp, router(app)).await;
        });
        (addr, mock, dir, hub)
    }

    /// The answer RAST's session list gives from now on.
    fn sessions_answer(mock: &Mock, body: Value) {
        let mut state = mock.state.lock().unwrap();
        state.answers.remove("GET /v1/sessions");
        state
            .answers
            .entry("GET /v1/sessions".to_string())
            .or_default()
            .push_back((200, body));
    }

    #[tokio::test]
    async fn a_window_refused_for_its_encoder_says_so_and_starts_once_one_is_on() {
        let (addr, mock, _dir, _hub) = serve_app_hub(7).await;
        {
            let mut state = mock.state.lock().unwrap();
            state.answers.remove("POST /v1/hardware/leases");
        }
        mock.answer(
            "POST /v1/hardware/leases",
            403,
            json!({"error": {"code": "not_granted", "message": "no encoder"}}),
        );
        mock.answer(
            "POST /v1/hardware/leases",
            200,
            json!({"leaseId": "hl_lease", "api": "software"}),
        );
        mock.answer("GET /v1/hardware", 200, json!({"granted": true}));
        let mut window = connect(addr, "t0ken", r#"{"id":7}"#).await.unwrap();
        say(
            &mut window,
            json!({"type": "start", "width": 1280, "height": 720, "scale": 1, "audio": false}),
        )
        .await;
        assert_eq!(next(&mut window).await["type"], "starting");
        let refused = next(&mut window).await;
        assert_eq!(refused["code"], "encoder_not_granted");
        // One start per refusal, then a quiet wait: no flicker.
        let started = std::time::Instant::now();
        assert_eq!(next(&mut window).await["type"], "starting");
        assert!(started.elapsed() >= ENCODER_LOOK_IN_TESTS);
        assert_eq!(next_of(&mut window, "ready").await["sessionId"], ID);
        let leases = mock
            .seen()
            .iter()
            .filter(|s| s.method == "POST" && s.path == "/v1/hardware/leases")
            .count();
        assert_eq!(leases, 2, "one refused lease, one granted");
    }

    /// The encoder look waits at least this long (5 s, less a margin).
    const ENCODER_LOOK_IN_TESTS: Duration = Duration::from_secs(4);

    #[tokio::test]
    async fn a_window_refused_for_the_grant_starts_once_the_switch_is_on() {
        let (addr, mock, _dir, hub) = serve_app_hub(7).await;
        sessions_answer(&mock, json!({"granted": false}));
        let mut window = connect(addr, "t0ken", r#"{"id":7}"#).await.unwrap();
        say(
            &mut window,
            json!({"type": "start", "width": 1280, "height": 720, "scale": 1, "audio": false}),
        )
        .await;
        assert_eq!(next_of(&mut window, "error").await["code"], "not_granted");
        // The administrator turns the switch on, and the watch hears it.
        sessions_answer(
            &mock,
            json!({"granted": true, "revision": 1, "requirements": {"ready": true}, "sessions": [], "ended": []}),
        );
        tokio::spawn(hub.clone().watch());
        next_of(&mut window, "starting").await;
        assert_eq!(next_of(&mut window, "ready").await["sessionId"], ID);
    }

    type Socket = tokio_tungstenite::WebSocketStream<
        tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
    >;

    async fn connect(
        addr: std::net::SocketAddr,
        token: &str,
        user: &str,
    ) -> Result<Socket, tokio_tungstenite::tungstenite::Error> {
        let mut request = format!("ws://{addr}{SOCKET_PATH}")
            .into_client_request()
            .unwrap();
        request
            .headers_mut()
            .insert("x-rast-token", token.parse().unwrap());
        request
            .headers_mut()
            .insert("x-rast-user", user.parse().unwrap());
        tokio_tungstenite::connect_async(request)
            .await
            .map(|(socket, _)| socket)
    }

    async fn next(socket: &mut Socket) -> Value {
        loop {
            let message = tokio::time::timeout(Duration::from_secs(10), socket.next())
                .await
                .expect("the server answers")
                .unwrap()
                .unwrap();
            if let Message::Text(text) = message {
                return serde_json::from_str(text.as_str()).unwrap();
            }
        }
    }

    async fn next_of(socket: &mut Socket, kind: &str) -> Value {
        loop {
            let message = next(socket).await;
            if message["type"] == kind {
                return message;
            }
        }
    }

    async fn say(socket: &mut Socket, message: Value) {
        socket
            .send(Message::Text(message.to_string().into()))
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn only_rast_with_an_account_gets_in() {
        let (addr, _mock, _dir) = serve_app(7).await;
        assert!(connect(addr, "wrong", r#"{"id":7}"#).await.is_err());
        assert!(connect(addr, "t0ken", "not json").await.is_err());
        assert!(connect(addr, "t0ken", r#"{"name":"x"}"#).await.is_err());
        assert!(connect(addr, "t0ken", r#"{"id":7}"#).await.is_ok());
    }

    #[tokio::test]
    async fn a_window_starts_the_browser_and_drives_its_tabs() {
        let (addr, mock, _dir) = serve_app(7).await;
        let mut window = connect(addr, "t0ken", r#"{"id":7,"username":"x","admin":false}"#)
            .await
            .unwrap();
        say(
            &mut window,
            json!({"type": "start", "width": 1280, "height": 720, "scale": 1, "audio": false}),
        )
        .await;
        assert_eq!(next(&mut window).await["type"], "starting");
        let ready = next_of(&mut window, "ready").await;
        assert_eq!(ready["sessionId"], ID);
        assert_eq!(ready["browser"]["name"], "Google Chrome");
        let tabs = next_of(&mut window, "tabs").await;
        assert_eq!(tabs["tabs"][0]["id"], "A1");
        // A new tab and a navigation.
        say(
            &mut window,
            json!({"type": "tab.new", "url": "example.org"}),
        )
        .await;
        let tabs = loop {
            let tabs = next_of(&mut window, "tabs").await;
            if tabs["tabs"].as_array().unwrap().len() == 2 {
                break tabs;
            }
        };
        assert_eq!(tabs["active"], "A2");
        say(&mut window, json!({"type": "navigate", "url": "rust lang"})).await;
        say(
            &mut window,
            json!({"type": "navigate", "url": "javascript:alert(1)"}),
        )
        .await;
        assert_eq!(next_of(&mut window, "error").await["code"], "bad_address");
        say(&mut window, json!({"type": "tab.close", "tabId": "nope"})).await;
        assert_eq!(next_of(&mut window, "error").await["code"], "unknown_tab");
        say(&mut window, json!({"type": "tab.close", "tabId": "A2"})).await;
        let tabs = loop {
            let tabs = next_of(&mut window, "tabs").await;
            if tabs["tabs"].as_array().unwrap().len() == 1 {
                break tabs;
            }
        };
        assert_eq!(tabs["active"], "A1");
        // Close ends the session through RAST.
        say(&mut window, json!({"type": "close"})).await;
        let ended = next_of(&mut window, "ended").await;
        assert_eq!(ended["reason"], "stopped");
        assert!(
            mock.seen()
                .iter()
                .any(|s| s.method == "DELETE" && s.path == format!("/v1/sessions/{ID}"))
        );
    }

    #[tokio::test]
    async fn after_an_end_the_same_window_starts_a_new_browser() {
        let (addr, mock, _dir) = serve_app(7).await;
        let mut window = connect(addr, "t0ken", r#"{"id":7}"#).await.unwrap();
        let start = json!({"type": "start", "width": 800, "height": 600});
        say(&mut window, start.clone()).await;
        next_of(&mut window, "ready").await;
        say(&mut window, json!({"type": "close"})).await;
        assert_eq!(next_of(&mut window, "ended").await["reason"], "stopped");
        // "Start again" on the same socket.
        say(&mut window, start).await;
        assert_eq!(next_of(&mut window, "ready").await["sessionId"], ID);
        let posts = mock
            .seen()
            .iter()
            .filter(|s| s.method == "POST" && s.path == "/v1/sessions")
            .count();
        assert_eq!(posts, 2);
    }

    const ID2: &str = "s0b1c2d3e4f5a6978";

    /// RAST's next start answers with a second session.
    fn second_session(mock: &Mock) {
        let mut session = mock.state.lock().unwrap().answers["POST /v1/sessions"][0]
            .1
            .clone();
        session["sessionId"] = json!(ID2);
        session["width"] = json!(1000);
        session["height"] = json!(700);
        mock.answer("POST /v1/sessions", 200, session);
        mock.answer(
            &format!("DELETE /v1/sessions/{ID2}"),
            200,
            json!({"ended": true}),
        );
    }

    #[tokio::test]
    async fn fit_restarts_the_browser_at_the_windows_size_and_other_windows_follow() {
        let (addr, mock, _dir) = serve_app(7).await;
        second_session(&mock);
        let mut first = connect(addr, "t0ken", r#"{"id":7}"#).await.unwrap();
        say(
            &mut first,
            json!({"type": "start", "width": 800, "height": 600}),
        )
        .await;
        next_of(&mut first, "ready").await;
        let mut second = connect(addr, "t0ken", r#"{"id":7}"#).await.unwrap();
        say(&mut second, json!({"type": "attach", "sessionId": ID})).await;
        next_of(&mut second, "ready").await;
        say(
            &mut second,
            json!({"type": "fit", "width": 1001, "height": 700, "scale": 1, "audio": false}),
        )
        .await;
        assert_eq!(next_of(&mut second, "starting").await["type"], "starting");
        let ready = next_of(&mut second, "ready").await;
        assert_eq!(ready["sessionId"], ID2);
        assert!(
            mock.seen()
                .iter()
                .any(|s| s.method == "DELETE" && s.path == format!("/v1/sessions/{ID}"))
        );
        let post = mock
            .seen()
            .into_iter()
            .filter(|s| s.method == "POST" && s.path == "/v1/sessions")
            .nth(1)
            .expect("a second start");
        assert_eq!(
            (post.body["width"].clone(), post.body["height"].clone()),
            (json!(1000), json!(700))
        );
        // The other window hears why, and its start picks up the new one.
        assert_eq!(next_of(&mut first, "ended").await["reason"], "resized");
        say(
            &mut first,
            json!({"type": "start", "width": 800, "height": 600}),
        )
        .await;
        assert_eq!(next_of(&mut first, "ready").await["sessionId"], ID2);
        let posts = mock
            .seen()
            .iter()
            .filter(|s| s.method == "POST" && s.path == "/v1/sessions")
            .count();
        assert_eq!(posts, 2, "the other window starts nothing new");
    }

    #[tokio::test]
    async fn fit_at_the_same_size_changes_nothing() {
        let (addr, mock, _dir) = serve_app(7).await;
        let mut window = connect(addr, "t0ken", r#"{"id":7}"#).await.unwrap();
        say(
            &mut window,
            json!({"type": "start", "width": 1280, "height": 720}),
        )
        .await;
        next_of(&mut window, "ready").await;
        say(
            &mut window,
            json!({"type": "fit", "width": 1281, "height": 721}),
        )
        .await;
        say(&mut window, json!({"type": "ping", "t": 1.0})).await;
        loop {
            let answer = next(&mut window).await;
            if answer["type"] == "pong" {
                break;
            }
            // (The test's browser has no picture: `no_picture` is expected.)
            assert!(
                !["starting", "ended"].contains(&answer["type"].as_str().unwrap())
                    && (answer["type"] != "error" || answer["code"] == "no_picture"),
                "no restart: {answer}"
            );
        }
        assert!(!mock.seen().iter().any(|s| s.method == "DELETE"));
    }

    #[tokio::test]
    async fn a_second_window_of_the_account_attaches_and_other_accounts_cannot() {
        let (addr, _mock, _dir) = serve_app(7).await;
        let mut first = connect(addr, "t0ken", r#"{"id":7}"#).await.unwrap();
        say(
            &mut first,
            json!({"type": "start", "width": 800, "height": 600}),
        )
        .await;
        next_of(&mut first, "ready").await;
        let mut second = connect(addr, "t0ken", r#"{"id":7}"#).await.unwrap();
        say(&mut second, json!({"type": "attach", "sessionId": ID})).await;
        assert_eq!(next_of(&mut second, "ready").await["sessionId"], ID);
        // Another account sends the same hint: no session.
        let mut other = connect(addr, "t0ken", r#"{"id":8,"admin":true}"#)
            .await
            .unwrap();
        say(&mut other, json!({"type": "attach", "sessionId": ID})).await;
        assert_eq!(next_of(&mut other, "error").await["code"], "no_session");
        // Commands before a start are refused kindly.
        say(&mut other, json!({"type": "reload"})).await;
        assert_eq!(next_of(&mut other, "error").await["code"], "not_started");
        say(&mut other, json!({"type": "unknown thing"})).await;
        assert_eq!(next_of(&mut other, "error").await["code"], "bad_message");
    }

    #[tokio::test]
    async fn the_account_comes_from_the_header_never_from_a_message() {
        let (addr, mock, _dir) = serve_app(8).await;
        let mut window = connect(addr, "t0ken", r#"{"id":8}"#).await.unwrap();
        // A message that names another account changes nothing.
        say(
            &mut window,
            json!({"type": "start", "width": 800, "height": 600, "userId": 1, "user": {"id": 1}}),
        )
        .await;
        next_of(&mut window, "ready").await;
        let post = mock
            .seen()
            .into_iter()
            .find(|s| s.method == "POST" && s.path == "/v1/sessions")
            .unwrap();
        assert_eq!(post.body["userId"], 8);
    }

    #[tokio::test]
    async fn status_tells_whether_this_rast_starts_sessions() {
        let (addr, _mock, _dir) = serve_app(7).await;
        use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
        let mut client = tokio::net::TcpStream::connect(addr).await.unwrap();
        client
            .write_all(b"GET /api/browser/status HTTP/1.1\r\nhost: x\r\nx-rast-token: t0ken\r\nx-rast-user: {\"id\":7}\r\nconnection: close\r\n\r\n")
            .await
            .unwrap();
        let mut text = String::new();
        client.read_to_string(&mut text).await.unwrap();
        let body: Value =
            serde_json::from_str(text.split("\r\n\r\n").nth(1).unwrap().trim()).unwrap();
        assert_eq!(body["supported"], true);
        assert_eq!(body["granted"], true);
        assert_eq!(body["running"], false);
    }
}
