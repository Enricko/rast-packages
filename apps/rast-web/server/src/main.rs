//! RAST Web's server program. RAST starts it next to itself (App Center
//! package `rast-web`) and forwards `/api/rastweb/*` to it after its own
//! sign-in, CSRF and access checks. It fetches the pages and files the
//! window's engine draws: public addresses only, with each account's own
//! cookies (kept in the app's folder), and saves downloads into the
//! account's Home → Downloads.

mod host;
mod net;
mod sites;

use std::collections::HashMap;
use std::os::unix::fs::PermissionsExt as _;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use axum::body::Body;
use axum::extract::{Request, State};
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use reqwest_cookie_store::CookieStoreMutex;
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::sync::Mutex;
use url::Url;

use crate::host::Host;
use crate::net::Refused;

const VERSION: &str = env!("CARGO_PKG_VERSION");
/// The engine the window runs (engine/Cargo.toml).
const ENGINE: &str = "blitz 0.3.0-beta.6";

/// Downloads go through RAST's file API, which takes at most this much.
const MAX_DOWNLOAD: usize = 64 * 1024 * 1024;
const DOWNLOADS: &str = "/Downloads";

struct Account {
    client: reqwest::Client,
    cookies: Arc<CookieStoreMutex>,
    /// The sites it opens, for the start page.
    sites: std::sync::Mutex<sites::Sites>,
    /// Saves of this account's files take turns (they share temporary files).
    saving: std::sync::Mutex<()>,
}

struct App {
    token: String,
    host: Host,
    data: PathBuf,
    accounts: Mutex<HashMap<i64, Arc<Account>>>,
}

type Shared = Arc<App>;

/// The account RAST forwarded the request for.
#[derive(Clone, Copy)]
struct User(i64);

fn env(name: &str) -> Result<String, String> {
    std::env::var(name).map_err(|_| format!("{name} is not set (RAST starts this program)"))
}

#[tokio::main]
async fn main() {
    if std::env::args().nth(1).as_deref() == Some("--version") {
        println!("rast-web {VERSION} ({ENGINE})");
        return;
    }
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_env("RAST_WEB_LOG")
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
    let host = Host::new(
        PathBuf::from(env("RAST_HOST_SOCKET")?),
        env("RAST_APP_TOKEN")?,
    );
    let data = PathBuf::from(env("RAST_APP_DATA")?);
    std::fs::create_dir_all(data.join("accounts"))
        .and_then(|_| std::fs::set_permissions(&data, std::fs::Permissions::from_mode(0o700)))
        .map_err(|e| format!("the data folder {} is not usable: {e}", data.display()))?;
    let app = Arc::new(App {
        token: env("RAST_APP_TOKEN")?,
        host,
        data,
        accounts: Mutex::new(HashMap::new()),
    });
    let _ = std::fs::remove_file(&socket);
    let listener = tokio::net::UnixListener::bind(&socket)
        .map_err(|e| format!("{} could not be opened: {e}", socket.display()))?;
    tracing::info!("RAST Web {VERSION} listening");
    axum::serve(listener, router(app))
        .await
        .map_err(|e| e.to_string())
}

fn router(app: Shared) -> Router {
    Router::new()
        .route("/api/rastweb/status", get(status))
        .route("/api/rastweb/start", get(start))
        .route("/api/rastweb/fetch", post(fetch))
        .route("/api/rastweb/download", post(download))
        .route("/api/rastweb/clear", post(clear))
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
            "Only RAST may ask RAST Web.",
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

async fn status() -> Json<Value> {
    Json(json!({"version": VERSION, "engine": ENGINE}))
}

impl App {
    fn account_file(&self, user: i64, name: &str) -> PathBuf {
        self.data.join("accounts").join(user.to_string()).join(name)
    }

    async fn account(&self, user: i64) -> Arc<Account> {
        let mut accounts = self.accounts.lock().await;
        if let Some(account) = accounts.get(&user) {
            return account.clone();
        }
        let store = std::fs::File::open(self.account_file(user, "cookies.json"))
            .ok()
            .and_then(|f| cookie_store::serde::json::load_all(std::io::BufReader::new(f)).ok())
            .unwrap_or_default();
        let cookies = Arc::new(CookieStoreMutex::new(store));
        let sites = std::fs::read(self.account_file(user, "sites.json"))
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default();
        let account = Arc::new(Account {
            client: net::client(cookies.clone()),
            cookies,
            sites: std::sync::Mutex::new(sites),
            saving: std::sync::Mutex::new(()),
        });
        accounts.insert(user, account.clone());
        account
    }

    /// Keeps the account's cookies (sign-ins) across restarts.
    fn save_cookies(&self, user: i64, account: &Account) {
        self.save(user, account, "cookies.json", |out| {
            let store = account.cookies.lock().unwrap_or_else(|e| e.into_inner());
            cookie_store::serde::json::save_incl_expired_and_nonpersistent(&store, out)
                .map_err(std::io::Error::other)
        });
    }

    /// Keeps the sites the account opens (the start page's shortcuts).
    fn save_sites(&self, user: i64, account: &Account) {
        self.save(user, account, "sites.json", |out| {
            let sites = account.sites.lock().unwrap_or_else(|e| e.into_inner());
            serde_json::to_writer(out, &*sites).map_err(std::io::Error::other)
        });
    }

    /// Writes one of the account's files whole (a temporary file, then a
    /// rename) in its own folder (mode 0700).
    fn save(
        &self,
        user: i64,
        account: &Account,
        name: &str,
        write: impl FnOnce(&mut std::fs::File) -> std::io::Result<()>,
    ) {
        let file = self.account_file(user, name);
        let Some(folder) = file.parent() else { return };
        let _turn = account.saving.lock().unwrap_or_else(|e| e.into_inner());
        let saved = std::fs::create_dir_all(folder).and_then(|_| {
            std::fs::set_permissions(folder, std::fs::Permissions::from_mode(0o700))?;
            let temporary = folder.join(format!("{name}.tmp"));
            let mut out = std::fs::File::create(&temporary)?;
            write(&mut out)?;
            out.sync_all()?;
            std::fs::rename(&temporary, &file)
        });
        if let Err(error) = saved {
            tracing::warn!(user, "{name} was not saved: {error}");
        }
    }
}

/// GET /api/rastweb/start — the start page's shortcuts: the sites the
/// account opens most.
async fn start(
    State(app): State<Shared>,
    axum::Extension(User(user)): axum::Extension<User>,
) -> Json<Value> {
    let account = app.account(user).await;
    let top = account
        .sites
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .top();
    Json(json!({ "sites": top }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct FetchRequest {
    url: String,
    #[serde(default)]
    method: Option<String>,
    #[serde(default)]
    form: Vec<(String, String)>,
    /// A page the person opens (not one of its files): its cookies are kept.
    #[serde(default)]
    main: bool,
    #[serde(default)]
    referer: Option<String>,
    #[serde(default)]
    language: Option<String>,
}

/// POST /api/rastweb/fetch — one page or file. The answer's body is its
/// bytes; `X-Web-Url` (where it ended up), `X-Web-Status`, `X-Web-Type` and
/// `X-Web-Disposition` describe it. 422 with a message when it could not be
/// had.
async fn fetch(
    State(app): State<Shared>,
    axum::Extension(User(user)): axum::Extension<User>,
    Json(asked): Json<FetchRequest>,
) -> Response {
    let account = app.account(user).await;
    match fetch_one(&account, &asked, net::MAX_BYTES).await {
        Ok(fetched) => {
            if asked.main {
                app.save_cookies(user, &account);
                let page = (200..300).contains(&fetched.status)
                    && asked
                        .method
                        .as_deref()
                        .is_none_or(|m| m.eq_ignore_ascii_case("GET"))
                    && fetched
                        .content_type
                        .to_ascii_lowercase()
                        .starts_with("text/html");
                if page && let Ok(url) = Url::parse(&fetched.url) {
                    let title = sites::title_of(&fetched.bytes);
                    let now = std::time::SystemTime::now()
                        .duration_since(std::time::UNIX_EPOCH)
                        .map_or(0, |d| d.as_millis() as i64);
                    account
                        .sites
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .visit(&url, title, now);
                    app.save_sites(user, &account);
                }
            }
            let mut headers = HeaderMap::new();
            let mut put = |name: &'static str, value: &str| {
                if let Ok(value) = HeaderValue::from_str(value) {
                    headers.insert(name, value);
                }
            };
            put("x-web-url", &fetched.url);
            put("x-web-status", &fetched.status.to_string());
            put("x-web-type", &fetched.content_type);
            put("x-web-disposition", &fetched.disposition);
            put("content-type", "application/octet-stream");
            put("cache-control", "no-store");
            (StatusCode::OK, headers, Body::from(fetched.bytes)).into_response()
        }
        Err(Refused(message)) => refuse(StatusCode::UNPROCESSABLE_ENTITY, "unavailable", &message),
    }
}

async fn fetch_one(
    account: &Account,
    asked: &FetchRequest,
    max: usize,
) -> Result<net::Fetched, Refused> {
    let url = Url::parse(asked.url.trim())
        .map_err(|_| Refused("Type a web address, such as example.com.".into()))?;
    net::check_url(&url)?;
    let post = asked
        .method
        .as_deref()
        .is_some_and(|m| m.eq_ignore_ascii_case("POST"));
    let request = if post {
        account
            .client
            .post(url)
            .header("content-type", "application/x-www-form-urlencoded")
            .body(net::form_body(&asked.form))
    } else if asked.form.is_empty() {
        account.client.get(url)
    } else {
        account.client.get(net::with_query(url, &asked.form))
    };
    let accept = if asked.main {
        "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8"
    } else {
        "*/*"
    };
    let mut request = request.header("accept", accept).header(
        "accept-language",
        asked
            .language
            .as_deref()
            .filter(|l| l.len() < 100)
            .unwrap_or("en-US,en;q=0.9"),
    );
    if let Some(referer) = asked.referer.as_deref().and_then(|r| Url::parse(r).ok()) {
        // Only the site's own address, as browsers send by default.
        request = request.header("referer", referer.origin().ascii_serialization() + "/");
    }
    let response = request
        .send()
        .await
        .map_err(|e| Refused(net::describe(&e)))?;
    net::read(response, max).await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DownloadRequest {
    url: String,
    #[serde(default)]
    method: Option<String>,
    #[serde(default)]
    form: Vec<(String, String)>,
}

/// POST /api/rastweb/download — saves a file into Home → Downloads (a free
/// name, the account's quota) → `{path, name, size}`.
async fn download(
    State(app): State<Shared>,
    axum::Extension(User(user)): axum::Extension<User>,
    Json(asked): Json<DownloadRequest>,
) -> Response {
    let account = app.account(user).await;
    let request = FetchRequest {
        url: asked.url,
        method: asked.method,
        form: asked.form,
        main: true,
        referer: None,
        language: None,
    };
    let fetched = match fetch_one(&account, &request, MAX_DOWNLOAD).await {
        Ok(fetched) => fetched,
        Err(Refused(message)) => {
            return refuse(StatusCode::UNPROCESSABLE_ENTITY, "unavailable", &message);
        }
    };
    app.save_cookies(user, &account);
    let name = net::file_name(&fetched.disposition, &fetched.url);
    match save_download(&app, user, &name, fetched.bytes).await {
        Ok(saved) => Json(saved).into_response(),
        Err(message) => refuse(StatusCode::BAD_GATEWAY, "not_saved", &message),
    }
}

async fn save_download(app: &App, user: i64, name: &str, bytes: Vec<u8>) -> Result<Value, String> {
    // The folder may be there already; listing it tells.
    let _ = app
        .host
        .json(
            Method::POST,
            "/v1/files/mkdir",
            &json!({"userId": user, "path": DOWNLOADS}),
        )
        .await?;
    let (status, listing) = app
        .host
        .json(
            Method::POST,
            "/v1/files/list",
            &json!({"userId": user, "path": DOWNLOADS}),
        )
        .await?;
    if status != 200 {
        return Err(message_of(&listing, "Home → Downloads failed to open."));
    }
    let taken: Vec<String> = listing["items"]
        .as_array()
        .or_else(|| listing["entries"].as_array())
        .map(|items| {
            items
                .iter()
                .filter_map(|i| i["name"].as_str().map(str::to_lowercase))
                .collect()
        })
        .unwrap_or_default();
    let name = free_name(name, |candidate| taken.contains(&candidate.to_lowercase()));
    let path = format!("{DOWNLOADS}/{name}");
    let size = bytes.len();
    let (status, answer) = app
        .host
        .call(
            Method::PUT,
            &format!("/v1/files/bytes?userId={user}&path={}", host::query(&path)),
            bytes.into(),
            false,
        )
        .await?;
    if status != 200 {
        return Err(message_of(&answer, "Saving the file failed."));
    }
    let _ = app
        .host
        .json(
            Method::POST,
            "/v1/audit",
            &json!({"action": "rastweb.download", "userId": user, "objectType": "file", "objectPath": path, "result": "success"}),
        )
        .await;
    Ok(json!({"path": path, "name": name, "size": size}))
}

fn message_of(answer: &Value, fallback: &str) -> String {
    answer["message"].as_str().unwrap_or(fallback).to_string()
}

/// `name`, else `name (2).ext`, `name (3).ext`, … the first one free.
fn free_name(name: &str, taken: impl Fn(&str) -> bool) -> String {
    if !taken(name) {
        return name.to_string();
    }
    let (stem, ext) = match name.rfind('.') {
        Some(dot) if dot > 0 => (&name[..dot], &name[dot..]),
        _ => (name, ""),
    };
    (2..10_000)
        .map(|n| format!("{stem} ({n}){ext}"))
        .find(|candidate| !taken(candidate))
        .unwrap_or_else(|| format!("{stem} ({}){ext}", std::process::id()))
}

/// POST /api/rastweb/clear — forgets the account's cookies (sign-ins).
async fn clear(
    State(app): State<Shared>,
    axum::Extension(User(user)): axum::Extension<User>,
) -> Json<Value> {
    app.accounts.lock().await.remove(&user);
    let folder = app.data.join("accounts").join(user.to_string());
    let removed = remove_folder(&folder).await;
    let _ = app
        .host
        .json(
            Method::POST,
            "/v1/audit",
            &json!({"action": "rastweb.clear", "userId": user, "result": "success"}),
        )
        .await;
    Json(json!({"cleared": removed}))
}

async fn remove_folder(folder: &Path) -> bool {
    tokio::fs::remove_dir_all(folder).await.is_ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn downloads_get_a_free_name() {
        let taken = ["report.pdf", "report (2).pdf", "notes"];
        let is_taken = |n: &str| taken.contains(&n);
        assert_eq!(free_name("new.txt", is_taken), "new.txt");
        assert_eq!(free_name("report.pdf", is_taken), "report (3).pdf");
        assert_eq!(free_name("notes", is_taken), "notes (2)");
    }

    #[test]
    fn secrets_compare_whole() {
        assert!(same(b"abc", b"abc"));
        assert!(!same(b"abc", b"abd"));
        assert!(!same(b"abc", b"ab"));
    }
}
