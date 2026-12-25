//! RAST Browser's server program. RAST starts it next to itself (App Center
//! package `web-browser`) and forwards `/api/webbrowser/*` to it after its
//! own sign-in, CSRF and access checks.
//!
//! The pages are drawn by the browser the person has RAST open in. This
//! program carries their connections ([`relay`]) under strict rules about
//! where they may go ([`rules`]), lists the server's own web ports for
//! administrators ([`ports`]), and keeps each account's few settings
//! ([`store`]).
//!
//! No address, name or title a person opens reaches a log.

mod host;
mod ports;
mod relay;
mod rules;
mod store;

use std::os::unix::fs::PermissionsExt as _;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use axum::extract::ws::WebSocketUpgrade;
use axum::extract::{Request, State};
use axum::http::StatusCode;
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Extension, Json, Router};
use serde_json::{Value, json};

use crate::host::Host;
use crate::ports::Ports;
use crate::rules::{Place, Rules};
use crate::store::{Settings, Store};

const VERSION: &str = env!("CARGO_PKG_VERSION");

/// A page's messages: at most one piece of what it sends.
const MAX_MESSAGE: usize = 256 * 1024;
/// The unit's credential RAST hands over (`LoadCredential`).
const TOKEN_CREDENTIAL: &str = "rast-app-token";

struct App {
    token: String,
    host: Host,
    rules: Arc<Rules>,
    ports: Ports,
    store: Store,
}

type Shared = Arc<App>;

/// The account RAST forwarded the request for.
#[derive(Clone, Copy)]
struct User {
    id: i64,
    admin: bool,
}

/// The app token RAST hands over: from its credential file, or the
/// environment (older RASTs). Never logged.
fn app_token(credentials: Option<&Path>, env_token: Option<String>) -> Result<String, String> {
    credentials
        .and_then(|folder| std::fs::read_to_string(folder.join(TOKEN_CREDENTIAL)).ok())
        .map(|text| text.trim().to_string())
        .filter(|text| !text.is_empty())
        .or(env_token.filter(|text| !text.is_empty()))
        .ok_or_else(|| "RAST's token is missing (RAST starts this program)".to_string())
}

fn env(name: &str) -> Result<PathBuf, String> {
    std::env::var_os(name)
        .map(PathBuf::from)
        .ok_or_else(|| format!("{name} is not set (RAST starts this program)"))
}

#[tokio::main]
async fn main() {
    if std::env::args().nth(1).as_deref() == Some("--version") {
        println!("rast-web-browser {VERSION}");
        return;
    }
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into()),
        )
        .with_ansi(false)
        .without_time()
        .init();
    if let Err(error) = run().await {
        tracing::error!("{error}");
        std::process::exit(1);
    }
}

async fn run() -> Result<(), String> {
    let socket = env("RAST_APP_SOCKET")?;
    let credentials = std::env::var_os("CREDENTIALS_DIRECTORY").map(PathBuf::from);
    let token = app_token(credentials.as_deref(), std::env::var("RAST_APP_TOKEN").ok())?;
    let host = Host::new(env("RAST_HOST_SOCKET")?, token.clone());
    // Without them RAST's own ports would be open: no start without them.
    let (own_ports, own_name) = host.rasts_own().await?;
    let store = Store::open(env("RAST_APP_DATA")?).map_err(|e| format!("the app's folder: {e}"))?;
    let app = Arc::new(App {
        token,
        host,
        rules: Arc::new(Rules::new(own_ports).without(own_name)),
        ports: Ports::default(),
        store,
    });
    let _ = std::fs::remove_file(&socket);
    let listener = tokio::net::UnixListener::bind(&socket)
        .map_err(|e| format!("{} could not be opened: {e}", socket.display()))?;
    // RAST reaches the socket through the `rast` group.
    std::fs::set_permissions(&socket, std::fs::Permissions::from_mode(0o660))
        .map_err(|e| format!("{} could not be opened to RAST: {e}", socket.display()))?;
    tracing::info!("RAST Browser {VERSION} listening");
    axum::serve(listener, router(app))
        .await
        .map_err(|e| e.to_string())
}

fn router(app: Shared) -> Router {
    Router::new()
        .route("/api/webbrowser/settings", get(settings).put(keep_settings))
        .route("/api/webbrowser/ports", get(list_ports))
        .route("/api/webbrowser/web", get(web))
        .route("/api/webbrowser/local", get(local))
        .layer(middleware::from_fn_with_state(app.clone(), from_rast))
        .with_state(app)
}

/// Only RAST reaches the program (its token), and every request names an
/// account (`X-Rast-User`).
async fn from_rast(State(app): State<Shared>, mut request: Request, next: Next) -> Response {
    let headers = request.headers();
    let known = headers
        .get("x-rast-token")
        .is_some_and(|given| same(given.as_bytes(), app.token.as_bytes()));
    if !known {
        return StatusCode::FORBIDDEN.into_response();
    }
    let user = headers
        .get("x-rast-user")
        .and_then(|user| user_of(user.as_bytes()));
    let Some(user) = user else {
        return StatusCode::UNAUTHORIZED.into_response();
    };
    request.extensions_mut().insert(user);
    next.run(request).await
}

fn user_of(header: &[u8]) -> Option<User> {
    let user: Value = serde_json::from_slice(header).ok()?;
    Some(User {
        id: user["id"].as_i64()?,
        admin: user["admin"].as_bool()?,
    })
}

/// Compare a secret in the same time wherever it differs.
fn same(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0, |all, (x, y)| all | (x ^ y)) == 0
}

fn refuse(status: StatusCode, code: &str, message: &str) -> Response {
    (
        status,
        Json(json!({"error": {"code": code, "message": message}})),
    )
        .into_response()
}

fn administrators_only() -> Response {
    refuse(
        StatusCode::FORBIDDEN,
        "forbidden",
        "localhost opens for administrators",
    )
}

fn broken(error: &std::io::Error) -> Response {
    tracing::error!("the app's folder: {error}");
    refuse(
        StatusCode::INTERNAL_SERVER_ERROR,
        "internal",
        "the settings could not be read or kept",
    )
}

async fn settings(State(app): State<Shared>, Extension(user): Extension<User>) -> Response {
    match app.store.settings(user.id).await {
        Ok(settings) => Json(settings).into_response(),
        Err(error) => broken(&error),
    }
}

async fn keep_settings(
    State(app): State<Shared>,
    Extension(user): Extension<User>,
    Json(settings): Json<Settings>,
) -> Response {
    if let Some(problem) = settings.problem() {
        return refuse(StatusCode::BAD_REQUEST, "bad_request", problem);
    }
    if let Err(error) = app.store.keep(user.id, &settings).await {
        return broken(&error);
    }
    app.host.settings_changed(user.id).await;
    Json(settings).into_response()
}

async fn list_ports(State(app): State<Shared>, Extension(user): Extension<User>) -> Response {
    if !user.admin {
        return administrators_only();
    }
    Json(json!({"ports": app.ports.pages(&app.rules).await})).into_response()
}

async fn web(State(app): State<Shared>, upgrade: WebSocketUpgrade) -> Response {
    carry(upgrade, Place::Web, &app)
}

async fn local(
    State(app): State<Shared>,
    Extension(user): Extension<User>,
    upgrade: WebSocketUpgrade,
) -> Response {
    if !user.admin {
        return administrators_only();
    }
    carry(upgrade, Place::Local, &app)
}

fn carry(upgrade: WebSocketUpgrade, place: Place, app: &App) -> Response {
    let rules = app.rules.clone();
    upgrade
        .max_message_size(MAX_MESSAGE)
        .on_upgrade(move |socket| relay::serve(socket, place, rules))
}

#[cfg(test)]
mod tests {
    use http_body_util::{BodyExt as _, Empty, Full};
    use hyper_util::rt::TokioIo;
    use tokio_tungstenite::tungstenite::client::IntoClientRequest as _;

    use super::*;

    #[test]
    fn the_token_comes_from_the_credential_first() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join(TOKEN_CREDENTIAL), "from-file\n").unwrap();
        assert_eq!(
            app_token(Some(dir.path()), Some("env".into())).unwrap(),
            "from-file"
        );
        assert_eq!(app_token(None, Some("env".into())).unwrap(), "env");
        assert!(app_token(None, Some(String::new())).is_err());
        assert!(app_token(None, None).is_err());
    }

    const ADMIN: &str = r#"{"id":1,"username":"a","displayName":"A","role":"admin","admin":true}"#;
    const PERSON: &str = r#"{"id":2,"username":"b","displayName":"B","role":"user","admin":false}"#;

    async fn serve() -> (std::net::SocketAddr, tempfile::TempDir) {
        let dir = tempfile::tempdir().unwrap();
        let app = Arc::new(App {
            token: "t0ken".into(),
            host: Host::new(dir.path().join("host.sock"), "t0ken".into()),
            rules: Arc::new(Rules::new([])),
            ports: Ports::default(),
            store: Store::open(dir.path().into()).unwrap(),
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, router(app)).await });
        (addr, dir)
    }

    /// One request; its status and JSON.
    async fn call(
        addr: std::net::SocketAddr,
        method: &str,
        path: &str,
        headers: &[(&str, &str)],
        body: Option<Value>,
    ) -> (u16, Value) {
        let stream = tokio::net::TcpStream::connect(addr).await.unwrap();
        let (mut sender, connection) = hyper::client::conn::http1::handshake(TokioIo::new(stream))
            .await
            .unwrap();
        tokio::spawn(connection);
        let mut request = hyper::Request::builder()
            .method(method)
            .uri(path)
            .header("host", "rast");
        for (name, value) in headers {
            request = request.header(*name, *value);
        }
        let answer = match body {
            Some(body) => {
                let request = request
                    .header("content-type", "application/json")
                    .body(Full::new(bytes::Bytes::from(body.to_string())).boxed())
                    .unwrap();
                sender.send_request(request).await.unwrap()
            }
            None => {
                let request = request.body(Empty::new().boxed()).unwrap();
                sender.send_request(request).await.unwrap()
            }
        };
        let status = answer.status().as_u16();
        let bytes = answer.into_body().collect().await.unwrap().to_bytes();
        (
            status,
            serde_json::from_slice(&bytes).unwrap_or(Value::Null),
        )
    }

    #[tokio::test]
    async fn only_rast_is_answered_and_it_names_the_account() {
        let (addr, _dir) = serve().await;
        let path = "/api/webbrowser/settings";
        assert_eq!(call(addr, "GET", path, &[], None).await.0, 403);
        let wrong = [("x-rast-token", "t0keN"), ("x-rast-user", ADMIN)];
        assert_eq!(call(addr, "GET", path, &wrong, None).await.0, 403);
        let nobody = [("x-rast-token", "t0ken")];
        assert_eq!(call(addr, "GET", path, &nobody, None).await.0, 401);
        let person = [("x-rast-token", "t0ken"), ("x-rast-user", PERSON)];
        let (status, body) = call(addr, "GET", path, &person, None).await;
        assert_eq!((status, &body["search"]), (200, &json!("bing")));
        let kept = json!({"search": "google", "favorites": [{"title": "A", "url": "https://example.com/"}]});
        assert_eq!(
            call(addr, "PUT", path, &person, Some(kept.clone())).await,
            (200, kept.clone())
        );
        assert_eq!(call(addr, "GET", path, &person, None).await, (200, kept));
        let bad = json!({"search": "bing", "favorites": [{"title": "A", "url": "javascript:1"}]});
        assert_eq!(call(addr, "PUT", path, &person, Some(bad)).await.0, 400);
    }

    #[tokio::test]
    async fn localhost_is_for_administrators() {
        let (addr, _dir) = serve().await;
        let as_user = |user: &'static str| [("x-rast-token", "t0ken"), ("x-rast-user", user)];
        let ports = "/api/webbrowser/ports";
        assert_eq!(
            call(addr, "GET", ports, &as_user(PERSON), None).await.0,
            403
        );
        assert_eq!(call(addr, "GET", ports, &as_user(ADMIN), None).await.0, 200);
        let socket = async |path: &str, user: &'static str| {
            let mut request = format!("ws://{addr}/api/webbrowser/{path}")
                .into_client_request()
                .unwrap();
            for (name, value) in as_user(user) {
                request.headers_mut().insert(name, value.parse().unwrap());
            }
            tokio_tungstenite::connect_async(request).await.is_ok()
        };
        assert!(socket("web", PERSON).await);
        assert!(!socket("local", PERSON).await);
        assert!(socket("web", ADMIN).await);
        assert!(socket("local", ADMIN).await);
    }
}
