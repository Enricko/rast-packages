//! RAST Web's server program. RAST starts it next to itself (App Center
//! package `rast-web`) and forwards `/api/rastweb/*` to it after its own
//! sign-in, CSRF and access checks. It fetches the pages and files the
//! window's engine draws and its pages' scripts ask for: public addresses
//! only, with each account's own cookies (kept in the app's folder) or none,
//! as the window's worker says. It keeps the sites' storage
//! (`localStorage`) per account and saves downloads into the account's
//! Home → Downloads.

mod host;
mod net;
mod sites;
mod storage;

use std::collections::HashMap;
use std::os::unix::fs::PermissionsExt as _;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use axum::body::Body;
use axum::extract::{Query, Request, State};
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

/// A page's request body: at most this much.
const MAX_SENT: usize = 16 * 1024 * 1024;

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
    /// For requests that carry no cookies (a page's requests to other sites).
    anonymous: reqwest::Client,
}

type Shared = Arc<App>;

/// The account RAST forwarded the request for.
#[derive(Clone, Copy)]
struct User(i64);

/// The unit's credential RAST hands over (`LoadCredential`).
const TOKEN_CREDENTIAL: &str = "rast-app-token";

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
    let token = app_token()?;
    let host = Host::new(PathBuf::from(env("RAST_HOST_SOCKET")?), token.clone());
    let data = PathBuf::from(env("RAST_APP_DATA")?);
    std::fs::create_dir_all(data.join("accounts"))
        .and_then(|_| std::fs::set_permissions(&data, std::fs::Permissions::from_mode(0o700)))
        .map_err(|e| format!("the data folder {} is not usable: {e}", data.display()))?;
    let app = Arc::new(App {
        token,
        host,
        data,
        accounts: Mutex::new(HashMap::new()),
        anonymous: net::client(None),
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
        .route(
            "/api/rastweb/fetch",
            post(fetch).layer(axum::extract::DefaultBodyLimit::max(
                MAX_SENT * 4 / 3 + 64 * 1024,
            )),
        )
        .route(
            "/api/rastweb/report",
            post(report).layer(axum::extract::DefaultBodyLimit::max(16 * 1024)),
        )
        .route("/api/rastweb/cookie", post(cookie))
        .route("/api/rastweb/storage", get(storage_get).put(storage_put))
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

/// What a window saw while a page opened (previews only, to find why a page
/// stays empty on one computer): logged without addresses.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PageReport {
    #[serde(default)]
    window: String,
    #[serde(default)]
    browser: String,
    #[serde(default)]
    frames: u64,
    #[serde(default)]
    height: f64,
    #[serde(default)]
    scripted: bool,
    #[serde(default)]
    failed_requests: u64,
    #[serde(default)]
    problems: Vec<String>,
}

/// POST /api/rastweb/report — see [`PageReport`].
async fn report(Json(seen): Json<PageReport>) -> StatusCode {
    let problems = seen
        .problems
        .iter()
        .take(8)
        .map(|p| without_addresses(p))
        .collect::<Vec<_>>()
        .join(" | ");
    tracing::info!(
        window = %plain(&seen.window, 40),
        browser = %plain(&seen.browser, 60),
        frames = seen.frames,
        height = seen.height as i64,
        scripted = seen.scripted,
        failed_requests = seen.failed_requests,
        "RAST Web page report: {}",
        if problems.is_empty() { "no script errors" } else { problems.as_str() }
    );
    StatusCode::NO_CONTENT
}

/// `text` as printable ASCII, at most `max` characters.
fn plain(text: &str, max: usize) -> String {
    text.chars()
        .map(|c| if (' '..='~').contains(&c) { c } else { '?' })
        .take(max)
        .collect()
}

/// A problem's text with every address (`https://…`, `blob:…`, `data:…`)
/// replaced, at most 400 characters.
fn without_addresses(text: &str) -> String {
    const SCHEMES: [&str; 6] = ["http://", "https://", "blob:", "data:", "file:", "about:"];
    let lower = text.to_ascii_lowercase();
    let mut out = String::new();
    let mut at = 0;
    while at < text.len() {
        let Some(start) = SCHEMES
            .iter()
            .filter_map(|s| lower[at..].find(s))
            .min()
            .map(|p| at + p)
        else {
            out.push_str(&text[at..]);
            break;
        };
        out.push_str(&text[at..start]);
        let end = text[start..]
            .char_indices()
            .find(|(_, c)| c.is_whitespace() || "\"'<>".contains(*c))
            .map_or(text.len(), |(i, _)| start + i);
        out.push_str("<address>");
        // A stack line's address ends inside its brackets.
        if text[start..end].ends_with(')') {
            out.push(')');
        }
        at = end;
    }
    plain(&out, 400)
}

#[derive(Deserialize)]
struct StatusQuery {
    window: Option<String>,
}

/// GET /api/rastweb/status (`?window=<version>` from a window) — the program's version, the package version
/// installed (RAST names it; a window loaded before an update compares it
/// with its own), the engine and the user agent pages see.
async fn status(Query(query): Query<StatusQuery>) -> Json<Value> {
    // A window says which version it runs (only the version is logged).
    if let Some(window) = query.window.filter(|v| {
        v.len() <= 40
            && v.chars()
                .all(|c| c.is_ascii_alphanumeric() || ".-+".contains(c))
    }) {
        tracing::info!(window = %window, "RAST Web window opened");
    }
    let installed = std::env::var("RAST_APP_VERSION").unwrap_or_else(|_| VERSION.to_string());
    Json(
        json!({"version": VERSION, "installed": installed, "engine": ENGINE, "userAgent": net::USER_AGENT}),
    )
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
            client: net::client(Some(cookies.clone())),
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
    /// Whether the account's cookies go with it (a page's request to another
    /// site goes without). Defaults to yes.
    #[serde(default)]
    credentials: Option<bool>,
    /// Headers a page's script set (those browsers keep for themselves are
    /// dropped).
    #[serde(default)]
    headers: Vec<(String, String)>,
    /// A page's request body, base64 (in place of `form`).
    #[serde(default)]
    body: Option<String>,
    /// The page's origin, for requests a page's script makes.
    #[serde(default)]
    origin: Option<String>,
    /// A page whose `document.cookie` to send back (`X-Web-Cookie`); a page
    /// the person opens (`main`) always gets its own.
    #[serde(default)]
    cookie_for: Option<String>,
    /// A CORS preflight (`OPTIONS`) for this method and these headers.
    #[serde(default)]
    preflight: Option<Preflight>,
    /// The answer's description goes in its body (see [`framed`]), not in
    /// headers: proxies in front of RAST (nginx's 4 KiB header buffer)
    /// refuse a site's long header lists.
    #[serde(default)]
    framed: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Preflight {
    method: String,
    #[serde(default)]
    headers: String,
}

impl FetchRequest {
    fn page(url: String, method: Option<String>, form: Vec<(String, String)>) -> Self {
        FetchRequest {
            url,
            method,
            form,
            main: true,
            referer: None,
            language: None,
            credentials: None,
            headers: Vec::new(),
            body: None,
            origin: None,
            cookie_for: None,
            preflight: None,
            framed: false,
        }
    }

    fn credentials(&self) -> bool {
        self.credentials.unwrap_or(true)
    }
}

/// POST /api/rastweb/fetch — one page or file. With `framed` (what the
/// window sends), the answer's body is [`framed`]: its description
/// `{url, status, type, disposition, headers, cookie?}` then its bytes.
/// Without it (a window loaded before 0.1.0-preview.5), the body is its
/// bytes and `X-Web-Url` (where it ended up), `X-Web-Status`, `X-Web-Type`,
/// `X-Web-Disposition`, `X-Web-Headers` (JSON `[[name, value], …]`, no
/// `Set-Cookie`) and `X-Web-Cookie` (the asked page's `document.cookie`,
/// JSON string) describe it. 422 with a message when it could not be had.
async fn fetch(
    State(app): State<Shared>,
    axum::Extension(User(user)): axum::Extension<User>,
    Json(asked): Json<FetchRequest>,
) -> Response {
    let account = app.account(user).await;
    match fetch_one(&app, &account, &asked, net::MAX_BYTES).await {
        Ok(fetched) => {
            if asked.credentials() && (asked.main || fetched.set_cookie) {
                app.save_cookies(user, &account);
            }
            if asked.main {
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
            let cookie_page = if asked.main {
                Some(fetched.url.as_str())
            } else {
                asked.cookie_for.as_deref()
            };
            let cookie = cookie_page
                .and_then(|u| Url::parse(u).ok())
                .map(|page| document_cookie(&account, &page));
            let mut headers = HeaderMap::new();
            let mut put = |name: &'static str, value: &str| {
                if let Ok(value) = HeaderValue::from_str(value) {
                    headers.insert(name, value);
                }
            };
            put("content-type", "application/octet-stream");
            put("cache-control", "no-store");
            if asked.framed {
                let mut about = json!({
                    "url": fetched.url,
                    "status": fetched.status,
                    "type": fetched.content_type,
                    "disposition": fetched.disposition,
                    "headers": fetched.headers.iter().map(|(n, v)| [n.as_str(), v.as_str()]).collect::<Vec<_>>(),
                });
                if let Some(cookie) = cookie {
                    about["cookie"] = json!(cookie);
                }
                return (
                    StatusCode::OK,
                    headers,
                    Body::from(framed(&about, fetched.bytes)),
                )
                    .into_response();
            }
            put("x-web-url", &fetched.url);
            put("x-web-status", &fetched.status.to_string());
            put("x-web-type", &fetched.content_type);
            put("x-web-disposition", &fetched.disposition);
            put(
                "x-web-headers",
                &net::header_json(&json!(
                    fetched
                        .headers
                        .iter()
                        .map(|(n, v)| [n.as_str(), v.as_str()])
                        .collect::<Vec<_>>()
                )),
            );
            if let Some(cookie) = cookie {
                put("x-web-cookie", &net::header_json(&json!(cookie)));
            }
            (StatusCode::OK, headers, Body::from(fetched.bytes)).into_response()
        }
        Err(Refused(message)) => refuse(StatusCode::UNPROCESSABLE_ENTITY, "unavailable", &message),
    }
}

/// A framed answer: the description's length (4 bytes, big-endian), the
/// description (JSON, UTF-8), then the bytes.
fn framed(about: &Value, bytes: impl AsRef<[u8]>) -> Vec<u8> {
    let about = about.to_string().into_bytes();
    let bytes = bytes.as_ref();
    let mut out = Vec::with_capacity(4 + about.len() + bytes.len());
    out.extend_from_slice(&(about.len() as u32).to_be_bytes());
    out.extend_from_slice(&about);
    out.extend_from_slice(bytes);
    out
}

async fn fetch_one(
    app: &App,
    account: &Account,
    asked: &FetchRequest,
    max: usize,
) -> Result<net::Fetched, Refused> {
    let url = Url::parse(asked.url.trim())
        .map_err(|_| Refused("Type a web address, such as example.com.".into()))?;
    net::check_url(&url)?;
    let client = if asked.credentials() {
        &account.client
    } else {
        &app.anonymous
    };
    let method = match asked
        .method
        .as_deref()
        .filter(|_| asked.preflight.is_none())
    {
        Some(name) => net::method(name)
            .ok_or_else(|| Refused(format!("RAST Web sends no {name} requests.")))?,
        None if asked.preflight.is_some() => reqwest::Method::OPTIONS,
        None => reqwest::Method::GET,
    };
    let mut request = if let Some(body) = &asked.body {
        let bytes = net::base64_decode(body)
            .filter(|b| b.len() <= MAX_SENT)
            .ok_or_else(|| Refused("That request's body is unreadable or too large.".into()))?;
        client.request(method, url).body(bytes)
    } else if method == reqwest::Method::POST {
        client
            .post(url)
            .header("content-type", "application/x-www-form-urlencoded")
            .body(net::form_body(&asked.form))
    } else if asked.form.is_empty() {
        client.request(method, url)
    } else {
        client.request(method, net::with_query(url, &asked.form))
    };
    let accept = if asked.main {
        "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8"
    } else {
        "*/*"
    };
    let set_by_page = |name: &str| {
        asked
            .headers
            .iter()
            .any(|(n, _)| n.eq_ignore_ascii_case(name))
    };
    if !set_by_page("accept") {
        request = request.header("accept", accept);
    }
    if !set_by_page("accept-language") {
        request = request.header(
            "accept-language",
            asked
                .language
                .as_deref()
                .filter(|l| l.len() < 100)
                .unwrap_or("en-US,en;q=0.9"),
        );
    }
    for (name, value) in asked.headers.iter().take(64) {
        if net::header_allowed(name) && value.len() <= 8192 {
            request = request.header(name.as_str(), value.as_str());
        }
    }
    if let Some(preflight) = &asked.preflight {
        let wanted = net::method(&preflight.method)
            .ok_or_else(|| Refused(format!("RAST Web sends no {} requests.", preflight.method)))?;
        request = request.header("access-control-request-method", wanted.as_str());
        let names: Vec<String> = preflight
            .headers
            .split(',')
            .map(|h| h.trim().to_ascii_lowercase())
            .filter(|h| net::header_allowed(h))
            .take(64)
            .collect();
        if !names.is_empty() {
            request = request.header("access-control-request-headers", names.join(","));
        }
    }
    if let Some(origin) = asked.origin.as_deref().and_then(|o| Url::parse(o).ok())
        && matches!(origin.scheme(), "http" | "https")
    {
        request = request.header("origin", origin.origin().ascii_serialization());
    }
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

/// The page's `document.cookie`: the account's cookies for it, without the
/// ones its scripts may not read (`HttpOnly`).
fn document_cookie(account: &Account, page: &Url) -> String {
    let store = account.cookies.lock().unwrap_or_else(|e| e.into_inner());
    store
        .matches(page)
        .into_iter()
        .filter(|c| c.http_only() != Some(true))
        .map(|c| format!("{}={}", c.name(), c.value()))
        .collect::<Vec<_>>()
        .join("; ")
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CookieRequest {
    url: String,
    /// `document.cookie = …`
    #[serde(default)]
    set: Option<String>,
}

/// POST /api/rastweb/cookie — a page's `document.cookie`, after setting one
/// when `set` is given (cookies marked `HttpOnly` are ignored there, as
/// browsers do) → `{cookie}`.
async fn cookie(
    State(app): State<Shared>,
    axum::Extension(User(user)): axum::Extension<User>,
    Json(asked): Json<CookieRequest>,
) -> Response {
    let Ok(page) = Url::parse(&asked.url) else {
        return refuse(
            StatusCode::BAD_REQUEST,
            "bad_url",
            "That is not a web address.",
        );
    };
    if !matches!(page.scheme(), "http" | "https") {
        return refuse(
            StatusCode::BAD_REQUEST,
            "bad_url",
            "That is not a web address.",
        );
    }
    let account = app.account(user).await;
    if let Some(set) = asked.set.as_deref().filter(|s| s.len() <= 4096) {
        let stored = match cookie_store::RawCookie::parse(set) {
            Ok(raw) if raw.http_only() != Some(true) => {
                let mut store = account.cookies.lock().unwrap_or_else(|e| e.into_inner());
                store.insert_raw(&raw, &page).is_ok()
            }
            _ => false,
        };
        if stored {
            app.save_cookies(user, &account);
        }
    }
    Json(json!({ "cookie": document_cookie(&account, &page) })).into_response()
}

#[derive(Deserialize)]
struct StorageQuery {
    origin: String,
}

/// GET /api/rastweb/storage?origin=… — a site's `localStorage` → `{items}`.
async fn storage_get(
    State(app): State<Shared>,
    axum::Extension(User(user)): axum::Extension<User>,
    axum::extract::Query(asked): axum::extract::Query<StorageQuery>,
) -> Response {
    match storage::origin(&asked.origin) {
        Some(origin) => {
            let folder = app.account_file(user, "storage");
            Json(json!({ "items": storage::load(&folder, &origin) })).into_response()
        }
        None => refuse(StatusCode::BAD_REQUEST, "bad_origin", "That is not a site."),
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct StorageWrite {
    origin: String,
    items: HashMap<String, String>,
}

/// PUT /api/rastweb/storage — keeps a site's `localStorage` (whole).
async fn storage_put(
    State(app): State<Shared>,
    axum::Extension(User(user)): axum::Extension<User>,
    Json(asked): Json<StorageWrite>,
) -> Response {
    let Some(origin) = storage::origin(&asked.origin) else {
        return refuse(StatusCode::BAD_REQUEST, "bad_origin", "That is not a site.");
    };
    if storage::size(&asked.items) > storage::MAX_BYTES {
        return refuse(
            StatusCode::PAYLOAD_TOO_LARGE,
            "too_large",
            "A site keeps at most 5 MiB.",
        );
    }
    let account = app.account(user).await;
    let folder = app.account_file(user, "storage");
    let _turn = account.saving.lock().unwrap_or_else(|e| e.into_inner());
    match storage::save(&folder, &origin, &asked.items) {
        Ok(()) => Json(json!({ "saved": true })).into_response(),
        Err(error) => {
            tracing::warn!(user, "storage was not saved: {error}");
            refuse(
                StatusCode::INTERNAL_SERVER_ERROR,
                "not_saved",
                "The site's storage was not kept.",
            )
        }
    }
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
    let request = FetchRequest::page(asked.url, asked.method, asked.form);
    let fetched = match fetch_one(&app, &account, &request, MAX_DOWNLOAD).await {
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

/// POST /api/rastweb/clear — forgets the account's cookies (sign-ins), the
/// sites' storage and the start page's sites.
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
    fn token_from_the_credential_first() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join(TOKEN_CREDENTIAL), "from-file\n").unwrap();
        let env = Some("from-env".to_string());
        assert_eq!(
            token_from(Some(dir.path()), env.clone()).unwrap(),
            "from-file"
        );
        let empty = tempfile::tempdir().unwrap();
        assert_eq!(
            token_from(Some(empty.path()), env.clone()).unwrap(),
            "from-env"
        );
        assert_eq!(token_from(None, env).unwrap(), "from-env");
        assert!(
            token_from(None, None)
                .unwrap_err()
                .contains("RAST_APP_TOKEN")
        );
    }

    #[test]
    fn framed_answers_hold_their_description_then_bytes() {
        let about = json!({"url": "https://example.com/", "status": 200, "headers": [["x-long", "a".repeat(9000)]]});
        let out = framed(&about, b"<html>");
        let n = u32::from_be_bytes(out[..4].try_into().unwrap()) as usize;
        let back: Value = serde_json::from_slice(&out[4..4 + n]).unwrap();
        assert_eq!(back, about);
        assert_eq!(&out[4 + n..], b"<html>");
    }

    #[test]
    fn page_reports_lose_their_addresses() {
        assert_eq!(
            without_addresses(
                "TypeError: Failed to fetch dynamically imported module: blob:null/4f2c-11 (https://lufria.tech/assets/index.js:3:10)"
            ),
            "TypeError: Failed to fetch dynamically imported module: <address> (<address>)"
        );
        assert_eq!(
            without_addresses("at f (data:text/javascript,abc)\nnext"),
            "at f (<address>)\nnext".replace('\n', "?")
        );
        assert_eq!(plain("caf\u{e9}\u{1b}[0m", 40), "caf??[0m");
        assert_eq!(without_addresses(&"x".repeat(900)).len(), 400);
    }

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
