//! GitHub for each account: every RAST account connects its own GitHub
//! account, and the agent works on GitHub as them.
//!
//! - **Signing in** is GitHub's device flow: the person types a short code
//!   on github.com and the window polls until GitHub hands out a token. One
//!   GitHub OAuth App serves the server: an administrator registers it on
//!   GitHub with Device Flow on and enters its Client ID in Settings →
//!   GitHub (`github.clientId`). The device flow needs no client secret.
//! - **The token** is sealed with the app's key in `ai_github` (migration
//!   0009), with the GitHub login for the settings page and the address
//!   commits are authored with (GitHub's private noreply one).
//! - **Tools** ([`crate::tools`]): `github` reads GitHub's REST API (GET,
//!   and GraphQL queries), `github_change` changes things there (the other
//!   methods, GraphQL mutations), `github_clone` copies a repository into a
//!   folder of the account's files, `github_commit` makes one commit on a
//!   branch from files of such a folder.
//! - **Administrators' commands** (root, RAST host API 6) get `GH_TOKEN`
//!   and a git credential helper in their environment, so git and gh work
//!   as them ([`command_env`]). Accounts with a Terminal sandbox have no
//!   network there: the tools above do their GitHub work.

use std::{
    collections::{HashMap, HashSet},
    io::Read,
    sync::{LazyLock, Mutex, RwLock},
    time::{Duration, Instant},
};

use base64::Engine as _;
use serde::Serialize;
use serde_json::{json, Value};
use sqlx::{Row, SqlitePool};

use super::host::Agent;
use super::signin::http;
use crate::{
    auth::AuthUser,
    error::{AppError, AppResult},
    secrets::Secrets,
};

const SETTING_CLIENT_ID: &str = "github.clientId";
/// What a token may do: repositories (private ones too), reading the
/// organizations the person is in, and workflow files (a push that changes
/// `.github/workflows` needs it).
pub const SCOPES: &str = "repo read:org workflow";
/// GitHub's defaults when the device-code answer leaves them out.
const DEFAULT_INTERVAL_SECS: u64 = 5;
const DEFAULT_EXPIRES_SECS: u64 = 900;
/// The API version every request names.
const API_VERSION: &str = "2022-11-28";
/// Most of an API answer read, and the characters of it a tool returns.
const MAX_BODY: u64 = 8 * 1024 * 1024;
const MAX_ANSWER: usize = 30_000;
/// What `github_clone` copies at most: files, bytes in all, one file
/// (RAST's host writes files of up to 64 MiB), and the archive.
const MAX_CLONE_FILES: usize = 10_000;
const MAX_CLONE_BYTES: u64 = 1024 * 1024 * 1024;
const MAX_FILE_BYTES: u64 = 64 * 1024 * 1024;
const MAX_ARCHIVE_BYTES: u64 = 1024 * 1024 * 1024;
/// One commit: files, and one file's size (GitHub's blobs take 100 MB).
const MAX_COMMIT_FILES: usize = 1000;
const MAX_COMMIT_FILE_BYTES: usize = 50 * 1024 * 1024;

pub const NOT_CONNECTED: &str =
    "GitHub is not connected for this account: the person connects it in AI Agent Settings → GitHub";
const SIGN_IN_AGAIN: &str =
    "GitHub refused the token (it was revoked or has expired): the person connects GitHub again in AI Agent Settings → GitHub";

// ------------------------------------------------------------- addresses

/// Where GitHub is: github.com and api.github.com, or a GitHub Enterprise
/// Server named by the settings `github.webUrl` and `github.apiUrl` (like
/// https://git.example.com and https://git.example.com/api/v3; tests point
/// them at a stand-in). Read again by [`load_bases`] before each use.
static BASES: RwLock<Option<(String, String)>> = RwLock::new(None);
const SETTING_WEB_URL: &str = "github.webUrl";
const SETTING_API_URL: &str = "github.apiUrl";

/// Point the sign-in and the API at another GitHub (`None`: github.com).
fn use_bases(bases: Option<(&str, &str)>) {
    if let Ok(mut current) = BASES.write() {
        *current = bases.map(|(web, api)| {
            (
                web.trim_end_matches('/').to_string(),
                api.trim_end_matches('/').to_string(),
            )
        });
    }
}

/// Read which GitHub to use from the settings (both addresses, http(s)).
pub async fn load_bases(pool: &SqlitePool) {
    let web = crate::db::get_setting(pool, SETTING_WEB_URL).await;
    let api = crate::db::get_setting(pool, SETTING_API_URL).await;
    let address = |url: &Option<String>| {
        url.as_deref()
            .map(str::trim)
            .filter(|url| url.starts_with("https://") || url.starts_with("http://"))
            .map(str::to_string)
    };
    match (address(&web), address(&api)) {
        (Some(web), Some(api)) => use_bases(Some((&web, &api))),
        _ => use_bases(None),
    }
}

fn web() -> String {
    BASES
        .read()
        .ok()
        .and_then(|bases| bases.as_ref().map(|b| b.0.clone()))
        .unwrap_or_else(|| "https://github.com".into())
}

fn api() -> String {
    BASES
        .read()
        .ok()
        .and_then(|bases| bases.as_ref().map(|b| b.1.clone()))
        .unwrap_or_else(|| "https://api.github.com".into())
}

// ------------------------------------------------------------- settings

/// The OAuth App's Client ID, when an administrator entered one.
pub async fn client_id(pool: &SqlitePool) -> Option<String> {
    crate::db::get_setting(pool, SETTING_CLIENT_ID)
        .await
        .map(|id| id.trim().to_string())
        .filter(|id| !id.is_empty())
}

/// Enter (or with "" clear) the OAuth App's Client ID.
pub async fn set_client_id(pool: &SqlitePool, id: &str) -> AppResult<()> {
    let id = id.trim();
    if !id.is_empty()
        && !(id.len() <= 100
            && id
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-')))
    {
        return Err(AppError::bad_request(
            "a GitHub Client ID is letters, digits, dots, - and _ (like Ov23liA1b2C3d4E5f6G7)",
        ));
    }
    crate::db::set_setting(pool, SETTING_CLIENT_ID, id).await
}

// ----------------------------------------------------------- connection

/// Who an account is on GitHub (the settings page shows it).
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Connection {
    pub login: String,
    pub name: String,
    pub email: String,
    pub avatar_url: String,
    pub scopes: String,
    pub connected_at: i64,
}

pub async fn connection(pool: &SqlitePool, user_id: i64) -> Option<Connection> {
    let row = sqlx::query(
        "SELECT login, name, email, avatar_url, scopes, connected_at FROM ai_github WHERE user_id = ?",
    )
    .bind(user_id)
    .fetch_optional(pool)
    .await
    .ok()??;
    Some(Connection {
        login: row.get("login"),
        name: row.get("name"),
        email: row.get("email"),
        avatar_url: row.get("avatar_url"),
        scopes: row.get("scopes"),
        connected_at: row.get("connected_at"),
    })
}

pub async fn connected(pool: &SqlitePool, user_id: i64) -> bool {
    sqlx::query("SELECT 1 FROM ai_github WHERE user_id = ?")
        .bind(user_id)
        .fetch_optional(pool)
        .await
        .ok()
        .flatten()
        .is_some()
}

/// The account's token, opened.
pub async fn token(state: &Agent, user_id: i64) -> Result<String, String> {
    let row = sqlx::query("SELECT token FROM ai_github WHERE user_id = ?")
        .bind(user_id)
        .fetch_optional(&state.db)
        .await
        .map_err(|e| e.to_string())?
        .ok_or(NOT_CONNECTED)?;
    let sealed: String = row.get("token");
    state.secrets.decrypt_string(&sealed).map_err(|_| {
        "GitHub's sign-in could not be opened: the person connects GitHub again in AI Agent Settings → GitHub".to_string()
    })
}

/// Keep an account's token (sealed) and who it is on GitHub.
pub async fn save(
    pool: &SqlitePool,
    secrets: &Secrets,
    user_id: i64,
    token: &str,
    profile: &Profile,
    now: i64,
) -> AppResult<Connection> {
    let sealed = secrets
        .encrypt_str(token)
        .map_err(|_| AppError::internal("cannot encrypt the GitHub token"))?;
    sqlx::query(
        "INSERT INTO ai_github (user_id, token, github_id, login, name, email, avatar_url, scopes, connected_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET token = excluded.token, github_id = excluded.github_id,
           login = excluded.login, name = excluded.name, email = excluded.email,
           avatar_url = excluded.avatar_url, scopes = excluded.scopes, connected_at = excluded.connected_at",
    )
    .bind(user_id)
    .bind(sealed)
    .bind(profile.id)
    .bind(&profile.login)
    .bind(&profile.name)
    .bind(&profile.email)
    .bind(&profile.avatar_url)
    .bind(&profile.scopes)
    .bind(now)
    .execute(pool)
    .await?;
    connection(pool, user_id)
        .await
        .ok_or_else(|| AppError::internal("the GitHub sign-in was not kept"))
}

/// Forget an account's GitHub sign-in: whether there was one.
pub async fn disconnect(pool: &SqlitePool, user_id: i64) -> AppResult<bool> {
    let done = sqlx::query("DELETE FROM ai_github WHERE user_id = ?")
        .bind(user_id)
        .execute(pool)
        .await?;
    Ok(done.rows_affected() > 0)
}

// ---------------------------------------------------------- device flow

/// A sign-in waiting for the person to type its code on GitHub.
struct Pending {
    user_id: i64,
    client_id: String,
    device_code: String,
    interval: Duration,
    expires: Instant,
    /// GitHub answers polls no faster than `interval`.
    next: Instant,
}

static PENDING: LazyLock<Mutex<HashMap<String, Pending>>> = LazyLock::new(Default::default);

fn pending() -> std::sync::MutexGuard<'static, HashMap<String, Pending>> {
    PENDING
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// The code to type and where.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Started {
    pub state: String,
    pub user_code: String,
    pub verification_uri: String,
    pub interval: u64,
    pub expires_in: u64,
}

/// Ask GitHub for a code the person types on github.com (blocking). An
/// account has one sign-in at a time: a new one replaces its last.
pub fn start(user_id: i64, client_id: &str) -> Result<Started, String> {
    let reply = http::post_form(
        &format!("{}/login/device/code", web()),
        "GitHub",
        &[],
        &[("client_id", client_id), ("scope", SCOPES)],
    )?;
    let text = |key: &str| {
        reply
            .value
            .get(key)
            .and_then(Value::as_str)
            .filter(|text| !text.is_empty())
            .map(str::to_string)
    };
    if let Some(error) = text("error") {
        return Err(refusal(&error, reply.said()));
    }
    if reply.status == 404 {
        return Err(refusal("unauthorized_client", ""));
    }
    if !(200..300).contains(&reply.status) {
        return Err(format!(
            "GitHub gave no sign-in code (HTTP {})",
            reply.status
        ));
    }
    let device_code = text("device_code").ok_or("GitHub sent no device code")?;
    let user_code = text("user_code").ok_or("GitHub sent no code to type")?;
    let verification_uri =
        text("verification_uri").unwrap_or_else(|| format!("{}/login/device", web()));
    let number = |key: &str, default: u64| {
        reply
            .value
            .get(key)
            .and_then(Value::as_u64)
            .filter(|n| *n > 0)
            .unwrap_or(default)
    };
    let interval = number("interval", DEFAULT_INTERVAL_SECS);
    let expires_in = number("expires_in", DEFAULT_EXPIRES_SECS);
    let state = uuid::Uuid::new_v4().simple().to_string();
    let now = Instant::now();
    let mut waiting = pending();
    waiting.retain(|_, p| p.expires > now && p.user_id != user_id);
    waiting.insert(
        state.clone(),
        Pending {
            user_id,
            client_id: client_id.to_string(),
            device_code,
            interval: Duration::from_secs(interval),
            expires: now + Duration::from_secs(expires_in),
            next: now + Duration::from_secs(interval),
        },
    );
    Ok(Started {
        state,
        user_code,
        verification_uri,
        interval,
        expires_in,
    })
}

/// GitHub's refusal of a sign-in, worded for the person.
fn refusal(error: &str, said: &str) -> String {
    match error {
        "device_flow_disabled" => "Device Flow is off for this GitHub OAuth App: an administrator ticks Enable Device Flow in the app's settings on GitHub".into(),
        "unauthorized_client" | "incorrect_client_credentials" | "Not Found" => {
            "GitHub does not know this Client ID: an administrator checks it in AI Agent Settings → GitHub".into()
        }
        "expired_token" => "The code expired before it was approved: start again".into(),
        "access_denied" => "The sign-in was cancelled on GitHub: start again".into(),
        _ if said.is_empty() || said == error => format!("GitHub refused the sign-in ({error})"),
        _ => format!("GitHub refused the sign-in: {said}"),
    }
}

/// What one poll found.
#[derive(Debug, PartialEq, Eq)]
pub enum Polled {
    /// Not approved yet.
    Waiting,
    /// Approved: the token.
    Token(String),
}

/// Ask GitHub whether the code was approved (blocking): at most once per
/// the interval GitHub asked for, sooner answers `Waiting` on its own.
pub fn poll(user_id: i64, state: &str) -> Result<Polled, String> {
    let now = Instant::now();
    let (client_id, device_code) = {
        let mut waiting = pending();
        let Some(sign_in) = waiting.get(state).filter(|p| p.user_id == user_id) else {
            return Err("This sign-in is over: start again".into());
        };
        if sign_in.expires <= now {
            waiting.remove(state);
            return Err(refusal("expired_token", ""));
        }
        if sign_in.next > now {
            return Ok(Polled::Waiting);
        }
        (sign_in.client_id.clone(), sign_in.device_code.clone())
    };
    let reply = http::post_form(
        &format!("{}/login/oauth/access_token", web()),
        "GitHub",
        &[],
        &[
            ("client_id", &client_id),
            ("device_code", &device_code),
            ("grant_type", "urn:ietf:params:oauth:grant-type:device_code"),
        ],
    )?;
    let mut waiting = pending();
    if let Some(token) = reply
        .value
        .get("access_token")
        .and_then(Value::as_str)
        .filter(|token| !token.is_empty())
    {
        waiting.remove(state);
        return Ok(Polled::Token(token.to_string()));
    }
    let error = reply
        .value
        .get("error")
        .and_then(Value::as_str)
        .unwrap_or("");
    let later = Instant::now();
    match (error, waiting.get_mut(state)) {
        ("authorization_pending", Some(sign_in)) => {
            sign_in.next = later + sign_in.interval;
            Ok(Polled::Waiting)
        }
        // RFC 8628: five seconds slower from now on.
        ("slow_down", Some(sign_in)) => {
            sign_in.interval += Duration::from_secs(5);
            sign_in.next = later + sign_in.interval;
            Ok(Polled::Waiting)
        }
        _ => {
            waiting.remove(state);
            Err(if error.is_empty() {
                format!("GitHub answered the sign-in oddly (HTTP {})", reply.status)
            } else {
                refusal(error, reply.said())
            })
        }
    }
}

/// Stop waiting for a sign-in.
pub fn cancel(user_id: i64, state: &str) {
    let mut waiting = pending();
    if waiting.get(state).is_some_and(|p| p.user_id == user_id) {
        waiting.remove(state);
    }
}

/// Who a token is on GitHub.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Profile {
    pub id: i64,
    pub login: String,
    pub name: String,
    pub email: String,
    pub avatar_url: String,
    pub scopes: String,
}

/// Read who a token is (blocking).
pub fn profile(token: &str) -> Result<Profile, String> {
    let answer = call(token, "GET", "/user", None, None)?;
    if answer.status == 401 {
        return Err(SIGN_IN_AGAIN.into());
    }
    if !(200..300).contains(&answer.status) {
        return Err(format!(
            "GitHub did not say who signed in (HTTP {})",
            answer.status
        ));
    }
    let user: Value =
        serde_json::from_slice(&answer.body).map_err(|_| "GitHub answered oddly".to_string())?;
    let id = user["id"].as_i64().ok_or("GitHub sent no account id")?;
    let login = user["login"]
        .as_str()
        .filter(|login| !login.is_empty())
        .ok_or("GitHub sent no login")?
        .to_string();
    Ok(Profile {
        email: format!("{id}+{login}@users.noreply.github.com"),
        id,
        name: user["name"].as_str().unwrap_or("").to_string(),
        avatar_url: user["avatar_url"].as_str().unwrap_or("").to_string(),
        scopes: answer.scopes,
        login,
    })
}

// ------------------------------------------------------------------ API

/// One API answer.
#[derive(Debug, Default)]
pub struct Answer {
    pub status: u16,
    pub body: Vec<u8>,
    /// The next page (`Link: <…>; rel="next"`).
    pub next: Option<String>,
    pub location: Option<String>,
    /// The token's scopes (`X-OAuth-Scopes`).
    pub scopes: String,
}

impl Answer {
    fn ok(&self) -> bool {
        (200..300).contains(&self.status)
    }

    fn json(&self) -> Value {
        serde_json::from_slice(&self.body).unwrap_or(Value::Null)
    }

    /// GitHub's own explanation (`message`), or the status.
    fn said(&self) -> String {
        match self.json()["message"].as_str() {
            Some(message) if !message.is_empty() => format!("{message} (HTTP {})", self.status),
            _ => format!("HTTP {}", self.status),
        }
    }
}

fn with_headers<B>(
    request: ureq::RequestBuilder<B>,
    token: &str,
    accept: &str,
) -> ureq::RequestBuilder<B> {
    request
        .header("Authorization", format!("Bearer {token}"))
        .header("Accept", accept)
        .header("X-GitHub-Api-Version", API_VERSION)
}

/// One request to GitHub's API (blocking). `path` is the API path
/// ("/repos/o/r"); the token only goes to the API's own address.
pub fn call(
    token: &str,
    method: &str,
    path: &str,
    body: Option<&Value>,
    accept: Option<&str>,
) -> Result<Answer, String> {
    let url = format!("{}{path}", api());
    let agent = http::agent();
    let accept = accept.unwrap_or("application/vnd.github+json");
    let body = body
        .map(serde_json::to_vec)
        .transpose()
        .map_err(|_| "cannot build the request".to_string())?;
    let sent = match method {
        "GET" => with_headers(agent.get(&url), token, accept).call(),
        "HEAD" => with_headers(agent.head(&url), token, accept).call(),
        "DELETE" => {
            let request = with_headers(agent.delete(&url), token, accept);
            match &body {
                Some(body) => request
                    .force_send_body()
                    .header("Content-Type", "application/json")
                    .send(body.as_slice()),
                None => request.call(),
            }
        }
        "POST" | "PATCH" | "PUT" => {
            let request = match method {
                "POST" => agent.post(&url),
                "PATCH" => agent.patch(&url),
                _ => agent.put(&url),
            };
            with_headers(request, token, accept)
                .header("Content-Type", "application/json")
                .send(body.as_deref().unwrap_or(b"{}"))
        }
        _ => return Err(format!("{method} is not a method GitHub's API takes")),
    };
    let response = sent.map_err(|e| format!("cannot reach GitHub: {e}"))?;
    let header = |name: &str| {
        response
            .headers()
            .get(name)
            .and_then(|value| value.to_str().ok())
            .map(str::to_string)
    };
    let next = header("link").and_then(|link| next_link(&link));
    let location = header("location");
    let scopes = header("x-oauth-scopes").unwrap_or_default();
    let status = response.status().as_u16();
    let mut body = Vec::new();
    response
        .into_body()
        .into_reader()
        .take(MAX_BODY)
        .read_to_end(&mut body)
        .map_err(|e| format!("GitHub's answer broke off: {e}"))?;
    Ok(Answer {
        status,
        body,
        next,
        location,
        scopes,
    })
}

/// [`call`] off the async threads.
async fn call_async(
    token: &str,
    method: &'static str,
    path: String,
    body: Option<Value>,
    accept: Option<&'static str>,
) -> Result<Answer, String> {
    let token = token.to_string();
    tokio::task::spawn_blocking(move || call(&token, method, &path, body.as_ref(), accept))
        .await
        .map_err(|e| e.to_string())?
}

/// The next page of a `Link` header.
fn next_link(link: &str) -> Option<String> {
    link.split(',').find_map(|part| {
        let (url, rest) = part.trim().split_once(';')?;
        rest.contains("rel=\"next\"").then(|| {
            url.trim()
                .trim_start_matches('<')
                .trim_end_matches('>')
                .to_string()
        })
    })
}

/// An API path from what the model gave: "/repos/o/r/issues", or a whole
/// API address (a next-page link). Anything else is refused, so the token
/// never goes elsewhere.
fn api_path(raw: &str) -> Result<String, String> {
    let raw = raw.trim();
    let base = api();
    let path = raw.strip_prefix(base.as_str()).unwrap_or(raw);
    let fine = path.starts_with('/')
        && !path.starts_with("//")
        && !path.split(['/', '?']).any(|part| part == "..")
        && !path
            .chars()
            .any(|c| c.is_control() || c.is_whitespace() || c == '#' || c == '\\');
    if fine {
        Ok(path.to_string())
    } else {
        Err("give an API path of GitHub's REST API, like /repos/OWNER/REPO/issues".into())
    }
}

/// Whether a GraphQL document only reads (a query, not a mutation).
fn graphql_reads(document: &str) -> bool {
    let first = document
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty() && !line.starts_with('#'))
        .unwrap_or("");
    !first.starts_with("mutation") && !first.starts_with("subscription")
}

/// The fields of GitHub's answers that only point at other API addresses
/// (most of an answer's size); `html_url` and the clone/download ones stay.
fn trimmed(value: Value) -> Value {
    match value {
        Value::Object(map) => Value::Object(
            map.into_iter()
                .filter(|(key, _)| {
                    key == "html_url"
                        || key == "clone_url"
                        || key == "download_url"
                        || key == "avatar_url"
                        || !(key.ends_with("_url") || key == "url" || key == "node_id")
                })
                .map(|(key, value)| (key, trimmed(value)))
                .collect(),
        ),
        Value::Array(items) => Value::Array(items.into_iter().map(trimmed).collect()),
        other => other,
    }
}

/// An answer as the model reads it.
fn answer_text(answer: &Answer, login: &str) -> String {
    let mut head = format!("HTTP {}", answer.status);
    if let Some(next) = &answer.next {
        head.push_str(&format!(" · next page: {next}"));
    }
    if (300..400).contains(&answer.status) {
        if let Some(location) = &answer.location {
            head.push_str(&format!(" · moved to {location}"));
        }
    }
    match answer.status {
        401 => head.push_str(&format!("\n{SIGN_IN_AGAIN}")),
        404 => head.push_str(&format!(
            "\nGitHub also answers 404 for private things @{login} cannot see"
        )),
        _ => {}
    }
    let text = String::from_utf8_lossy(&answer.body);
    let body = match serde_json::from_str::<Value>(&text) {
        Ok(value) => serde_json::to_string(&trimmed(value)).unwrap_or_default(),
        Err(_) => text.into_owned(),
    };
    let mut out = format!("{head}\n{body}");
    if out.chars().count() > MAX_ANSWER {
        let total = out.chars().count();
        out = out.chars().take(MAX_ANSWER).collect();
        out.push_str(&format!(
            "\n… cut: {} more characters (ask for fewer: per_page, a narrower path, or GraphQL with only the fields you need)",
            total - MAX_ANSWER
        ));
    }
    out
}

pub const READ_DESCRIPTION: &str = "Read GitHub as the person (their connected GitHub account): GitHub's REST API with GET (https://docs.github.com/rest), or a GraphQL query. Examples: /user/repos?sort=updated&per_page=20, /repos/OWNER/REPO, /repos/OWNER/REPO/contents/PATH (with accept application/vnd.github.raw+json: the file as it is), /repos/OWNER/REPO/pulls?state=open, /repos/OWNER/REPO/actions/runs?per_page=5, /search/issues?q=is:open+author:@me. Answers are compact JSON (address fields other than html_url left out), with the next page's address when there is one.";

pub fn read_parameters() -> Value {
    json!({
        "type": "object",
        "properties": {
            "path": {"type": "string", "description": "The API path with its query, like /repos/OWNER/REPO/issues?state=open (or a next-page address)"},
            "accept": {"type": "string", "description": "Accept header, e.g. application/vnd.github.raw+json for a file's content or application/vnd.github.diff for a pull request's diff (default: application/vnd.github+json)"},
            "graphql": {"type": "string", "description": "A GraphQL query (instead of path): sent to POST /graphql"},
            "variables": {"type": "object", "description": "The GraphQL query's variables"},
        },
        "additionalProperties": false,
    })
}

pub const CHANGE_DESCRIPTION: &str = "Change something on GitHub as the person: GitHub's REST API with POST, PATCH, PUT or DELETE (https://docs.github.com/rest), or a GraphQL mutation. For example open an issue (POST /repos/OWNER/REPO/issues {title, body}), comment, open a pull request (POST /repos/OWNER/REPO/pulls {title, head, base, body}), merge one, create a repository (POST /user/repos {name, private}), start a workflow, make a release. Changes there are seen by others and last: make them when the person asked for them. To commit files, use github_commit.";

pub fn change_parameters() -> Value {
    json!({
        "type": "object",
        "properties": {
            "method": {"type": "string", "enum": ["POST", "PATCH", "PUT", "DELETE"]},
            "path": {"type": "string", "description": "The API path, like /repos/OWNER/REPO/issues"},
            "body": {"type": "object", "description": "The JSON body"},
            "graphql": {"type": "string", "description": "A GraphQL mutation (instead of method and path)"},
            "variables": {"type": "object", "description": "The mutation's variables"},
        },
        "additionalProperties": false,
    })
}

/// Whether a `github_change`-style call only reads (GET, or a GraphQL
/// query): the `github` tool takes only those.
fn call_of(input: &Value, reading: bool) -> Result<(&'static str, String, Option<Value>), String> {
    if let Some(document) = input.get("graphql").and_then(Value::as_str) {
        if graphql_reads(document) != reading {
            return Err(if reading {
                "a mutation changes GitHub: use github_change for it".into()
            } else {
                "a GraphQL query only reads: use github for it".into()
            });
        }
        let body = json!({
            "query": document,
            "variables": input.get("variables").cloned().unwrap_or_else(|| json!({})),
        });
        return Ok(("POST", "/graphql".into(), Some(body)));
    }
    let path = api_path(input.get("path").and_then(Value::as_str).unwrap_or(""))?;
    if reading {
        return Ok(("GET", path, None));
    }
    let method = match input.get("method").and_then(Value::as_str).unwrap_or("") {
        "POST" => "POST",
        "PATCH" => "PATCH",
        "PUT" => "PUT",
        "DELETE" => "DELETE",
        "GET" => return Err("GET only reads: use github for it".into()),
        _ => return Err("give the method: POST, PATCH, PUT or DELETE".into()),
    };
    Ok((method, path, input.get("body").cloned()))
}

/// The `github` and `github_change` tools.
pub async fn api_tool(
    state: &Agent,
    user: &AuthUser,
    input: &Value,
    reading: bool,
) -> Result<String, String> {
    load_bases(&state.db).await;
    let (method, path, body) = call_of(input, reading)?;
    let accept = input
        .get("accept")
        .and_then(Value::as_str)
        .filter(|accept| reading && accept.starts_with("application/"))
        .map(|accept| {
            accept
                .chars()
                .filter(|c| !c.is_control())
                .collect::<String>()
        });
    let token = token(state, user.id).await?;
    let login = connection(&state.db, user.id)
        .await
        .map(|c| c.login)
        .unwrap_or_default();
    let answer = tokio::task::spawn_blocking(move || {
        call(&token, method, &path, body.as_ref(), accept.as_deref())
    })
    .await
    .map_err(|e| e.to_string())??;
    Ok(answer_text(&answer, &login))
}

// -------------------------------------------------------------- clone

/// "owner/name" from what the model gave (also a github.com address).
fn repo_arg(input: &Value) -> Result<String, String> {
    let raw = input
        .get("repo")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let raw = raw
        .trim_start_matches("https://")
        .trim_start_matches("http://")
        .trim_start_matches("github.com/")
        .trim_end_matches('/')
        .trim_end_matches(".git");
    let fine = |part: &str| {
        !part.is_empty()
            && part.len() <= 100
            && part != "."
            && part != ".."
            && part
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
    };
    match raw.split_once('/') {
        Some((owner, name)) if fine(owner) && fine(name) => Ok(format!("{owner}/{name}")),
        _ => Err("give the repository as OWNER/NAME".into()),
    }
}

/// A branch or tag name git takes (and that is safe in an API path).
fn ref_name(raw: &str) -> Result<String, String> {
    let name = raw.trim().trim_start_matches("refs/heads/");
    let fine = !name.is_empty()
        && name.len() <= 200
        && !name.starts_with(['-', '/', '.'])
        && !name.ends_with(['/', '.'])
        && !name.ends_with(".lock")
        && !name.contains("..")
        && !name.contains("//")
        && !name.contains("@{")
        && name.chars().all(|c| {
            c.is_ascii_graphic() && !matches!(c, '~' | '^' | ':' | '?' | '*' | '[' | '\\')
        });
    if fine {
        Ok(name.to_string())
    } else {
        Err(format!("\"{}\" is not a branch name git takes", raw.trim()))
    }
}

/// What reading an archive met.
#[derive(Debug, PartialEq, Eq)]
enum Item {
    Dir(String),
    File(String, Vec<u8>),
    Skipped(String, &'static str),
}

/// Read a repository archive (`owner-name-sha/` at its top) and hand on its
/// folders and files, relative to that top folder; `on` answers false to
/// stop. Links, and files over [`MAX_FILE_BYTES`], are skipped.
fn walk_archive<R: Read>(
    reader: R,
    mut on: impl FnMut(Item) -> bool,
) -> Result<(usize, u64), String> {
    let mut archive = tar::Archive::new(flate2::read::GzDecoder::new(reader));
    let entries = archive
        .entries()
        .map_err(|e| format!("the archive could not be read: {e}"))?;
    let (mut files, mut bytes) = (0usize, 0u64);
    for entry in entries {
        let mut entry = entry.map_err(|e| format!("the archive broke off: {e}"))?;
        let kind = entry.header().entry_type();
        let path = entry
            .path()
            .map_err(|e| format!("a name in the archive could not be read: {e}"))?
            .into_owned();
        let mut parts = Vec::new();
        let mut usable = true;
        for part in path.components().skip(1) {
            match part {
                std::path::Component::Normal(name) => match name.to_str() {
                    Some(name) => parts.push(name.to_string()),
                    None => usable = false,
                },
                _ => usable = false,
            }
        }
        if parts.is_empty() {
            continue;
        }
        let rel = parts.join("/");
        if !usable {
            if !on(Item::Skipped(rel, "a name RAST cannot keep")) {
                break;
            }
            continue;
        }
        let keep_going = match kind {
            tar::EntryType::Directory => on(Item::Dir(rel)),
            tar::EntryType::Regular | tar::EntryType::Continuous => {
                let size = entry.header().size().unwrap_or(0);
                if size > MAX_FILE_BYTES {
                    on(Item::Skipped(rel, "larger than 64 MiB"))
                } else {
                    files += 1;
                    bytes += size;
                    if files > MAX_CLONE_FILES || bytes > MAX_CLONE_BYTES {
                        return Err(format!(
                            "the repository has more than {MAX_CLONE_FILES} files or 1 GiB: clone part of it (a smaller repository, or read files with github)"
                        ));
                    }
                    let mut content = Vec::with_capacity(size as usize);
                    entry
                        .read_to_end(&mut content)
                        .map_err(|e| format!("the archive broke off: {e}"))?;
                    on(Item::File(rel, content))
                }
            }
            tar::EntryType::Symlink | tar::EntryType::Link => on(Item::Skipped(rel, "a link")),
            _ => true,
        };
        if !keep_going {
            break;
        }
    }
    Ok((files, bytes))
}

pub const CLONE_DESCRIPTION: &str = "Copy a GitHub repository (as the person: private ones too) into a new folder of their RAST files, to read and change it with the file tools. The copy has the files of one branch, tag or commit, without git history. Then github_commit makes changed files one commit on a branch. Up to 10,000 files and 1 GiB.";

pub fn clone_parameters() -> Value {
    json!({
        "type": "object",
        "properties": {
            "repo": {"type": "string", "description": "OWNER/NAME"},
            "ref": {"type": "string", "description": "A branch, tag or commit (default: the repository's default branch)"},
            "path": {"type": "string", "description": "The new folder in the person's files, like /GitHub/NAME (default: /GitHub/NAME); it must be new or empty"},
        },
        "required": ["repo"],
        "additionalProperties": false,
    })
}

/// The commit a reference names, and the reference as the copy names it.
async fn commit_of(
    token: &str,
    repo: &str,
    reference: Option<String>,
) -> Result<(String, String), String> {
    let reference = match reference {
        Some(reference) => reference,
        None => {
            let answer = call_async(token, "GET", format!("/repos/{repo}"), None, None).await?;
            if !answer.ok() {
                return Err(missing(repo, None, &answer));
            }
            answer.json()["default_branch"]
                .as_str()
                .unwrap_or("main")
                .to_string()
        }
    };
    let answer = call_async(
        token,
        "GET",
        format!("/repos/{repo}/commits/{reference}"),
        None,
        Some("application/vnd.github.sha"),
    )
    .await?;
    let sha = String::from_utf8_lossy(&answer.body).trim().to_string();
    if !answer.ok() || sha.len() < 40 || !sha.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err(missing(repo, Some(&reference), &answer));
    }
    Ok((sha, reference))
}

fn missing(repo: &str, reference: Option<&str>, answer: &Answer) -> String {
    match (answer.status, reference) {
        (401, _) => SIGN_IN_AGAIN.into(),
        (404 | 422, Some(reference)) => format!("{repo} has no branch, tag or commit \"{reference}\" (or the person's GitHub account cannot see {repo})"),
        (404, None) => format!("GitHub has no repository {repo} the person's account can see"),
        _ => format!("GitHub answered {} for {repo}", answer.said()),
    }
}

/// Make a folder and the folders above it (those there already are fine).
async fn make_folders(state: &Agent, user: &AuthUser, path: &str, made: &mut HashSet<String>) {
    let mut at = String::new();
    for part in path.trim_matches('/').split('/').filter(|p| !p.is_empty()) {
        at.push('/');
        at.push_str(part);
        if made.insert(at.clone()) {
            let _ = state.host.files_mkdir(user, &at).await;
        }
    }
}

/// The `github_clone` tool: `dest` is the folder (already inside the
/// chat's workspace).
pub async fn clone_tool(
    state: &Agent,
    user: &AuthUser,
    dest: Option<String>,
    input: &Value,
) -> Result<String, String> {
    load_bases(&state.db).await;
    let repo = repo_arg(input)?;
    let reference = input
        .get("ref")
        .and_then(Value::as_str)
        .filter(|r| !r.trim().is_empty())
        .map(ref_name)
        .transpose()?;
    let name = repo.rsplit('/').next().unwrap_or("repository").to_string();
    let dest = dest
        .unwrap_or_else(|| format!("/GitHub/{name}"))
        .trim_end_matches('/')
        .to_string();
    if dest.is_empty() {
        return Err(
            "clone into a folder of the person's files, not their home folder itself".into(),
        );
    }
    let token = token(state, user.id).await?;
    let (sha, reference) = commit_of(&token, &repo, reference).await?;
    match state.host.files_list(user, &dest).await {
        Ok(listing) if !listing.items.is_empty() => {
            return Err(format!(
                "{dest} already has files: clone into a new folder (or an empty one)"
            ))
        }
        _ => {}
    }
    let mut made = HashSet::new();
    make_folders(state, user, &dest, &mut made).await;

    // The archive: GitHub's API answers with where to fetch it.
    let answer = call_async(
        &token,
        "GET",
        format!("/repos/{repo}/tarball/{sha}"),
        None,
        None,
    )
    .await?;
    let location = match (answer.status, answer.location.clone()) {
        (300..=399, Some(location)) => location,
        _ => {
            return Err(format!(
                "GitHub gave no archive of {repo}: {}",
                answer.json()["message"].as_str().unwrap_or("no address")
            ))
        }
    };
    let (sender, mut receiver) = tokio::sync::mpsc::channel::<Item>(8);
    let reading = tokio::task::spawn_blocking(move || -> Result<(usize, u64), String> {
        // The archive's address carries its own access: no token goes there.
        let response = http::agent()
            .get(&location)
            .call()
            .map_err(|e| format!("cannot fetch the archive: {e}"))?;
        if !(200..300).contains(&response.status().as_u16()) {
            return Err(format!(
                "the archive could not be fetched (HTTP {})",
                response.status().as_u16()
            ));
        }
        let reader = response.into_body().into_reader().take(MAX_ARCHIVE_BYTES);
        walk_archive(reader, |item| sender.blocking_send(item).is_ok())
    });

    let (mut written, mut size, mut failed_in_a_row) = (0usize, 0u64, 0usize);
    let mut skipped: Vec<String> = Vec::new();
    let mut stopped: Option<String> = None;
    while let Some(item) = receiver.recv().await {
        match item {
            Item::Dir(rel) => make_folders(state, user, &format!("{dest}/{rel}"), &mut made).await,
            Item::File(rel, bytes) => {
                let path = format!("{dest}/{rel}");
                if let Some((parent, _)) = path.rsplit_once('/') {
                    make_folders(state, user, parent, &mut made).await;
                }
                let length = bytes.len() as u64;
                match state.host.put_file_bytes(user, &path, bytes).await {
                    Ok(_) => {
                        written += 1;
                        size += length;
                        failed_in_a_row = 0;
                    }
                    Err(error) => {
                        skipped.push(format!("{rel} ({error})"));
                        failed_in_a_row += 1;
                        if failed_in_a_row >= 20 {
                            stopped = Some(format!(
                                "stopped after 20 files in a row could not be written: {error}"
                            ));
                            break;
                        }
                    }
                }
            }
            Item::Skipped(rel, why) => skipped.push(format!("{rel} ({why})")),
        }
    }
    drop(receiver);
    let read = reading.await.map_err(|e| e.to_string())?;
    if let (Err(error), None) = (&read, &stopped) {
        stopped = Some(error.clone());
    }
    let mut out = format!(
        "Copied {repo} at {reference} ({}) into {dest}: {written} files, {}.",
        &sha[..7],
        human_bytes(size)
    );
    if let Some(why) = stopped {
        out.push_str(&format!("\nThe copy is not whole: {why}"));
    }
    if !skipped.is_empty() {
        out.push_str(&format!(
            "\nLeft out ({}): {}",
            skipped.len(),
            skipped
                .iter()
                .take(15)
                .cloned()
                .collect::<Vec<_>>()
                .join(", ")
        ));
        if skipped.len() > 15 {
            out.push_str(", …");
        }
    }
    out.push_str(&format!(
        "\nIt has no git history: change files with the file tools, then github_commit (repo {repo}, folder {dest}) makes them one commit on a branch."
    ));
    Ok(out)
}

fn human_bytes(bytes: u64) -> String {
    match bytes {
        b if b >= 1024 * 1024 => format!("{:.1} MiB", b as f64 / (1024.0 * 1024.0)),
        b if b >= 1024 => format!("{:.1} KiB", b as f64 / 1024.0),
        b => format!("{b} bytes"),
    }
}

// ------------------------------------------------------------- commit

pub const COMMIT_DESCRIPTION: &str = "Make files of a folder in the person's RAST files (a copy from github_clone, or any project) one commit on a branch of a GitHub repository, as the person. Name the files added or changed (paths inside the folder), and those to remove. A branch that does not exist yet starts from `from` (default: the repository's default branch): use a new branch for a pull request, then open it with github_change (POST /repos/OWNER/REPO/pulls). The commit is public to whoever sees the repository: make it when the person asked for it.";

pub fn commit_parameters() -> Value {
    json!({
        "type": "object",
        "properties": {
            "repo": {"type": "string", "description": "OWNER/NAME"},
            "branch": {"type": "string", "description": "The branch the commit goes on (made when new)"},
            "folder": {"type": "string", "description": "The folder in the person's files that holds the repository's files, like /GitHub/NAME"},
            "files": {"type": "array", "items": {"type": "string"}, "description": "Files added or changed, as paths inside the folder (like src/main.rs)"},
            "remove": {"type": "array", "items": {"type": "string"}, "description": "Files to remove from the branch, as paths in the repository"},
            "message": {"type": "string", "description": "The commit message"},
            "from": {"type": "string", "description": "For a new branch: the branch it starts from (default: the default branch)"},
        },
        "required": ["repo", "branch", "folder", "message"],
        "additionalProperties": false,
    })
}

/// A path inside the repository, from the model's list.
fn repo_path(raw: &str) -> Result<String, String> {
    let path = raw.trim().trim_start_matches("./").trim_start_matches('/');
    let fine = !path.is_empty()
        && path.len() <= 1000
        && path
            .split('/')
            .all(|part| !part.is_empty() && part != "." && part != ".." && part != ".git")
        && !path.chars().any(|c| c.is_control() || c == '\\');
    if fine {
        Ok(path.to_string())
    } else {
        Err(format!(
            "\"{}\" is not a path inside the repository",
            raw.trim()
        ))
    }
}

fn paths_arg(input: &Value, key: &str) -> Result<Vec<String>, String> {
    let mut out: Vec<String> = Vec::new();
    for raw in input
        .get(key)
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        let path = repo_path(raw.as_str().unwrap_or(""))?;
        if !out.contains(&path) {
            out.push(path);
        }
    }
    Ok(out)
}

/// The `github_commit` tool: `folder` is the folder (already inside the
/// chat's workspace).
pub async fn commit_tool(
    state: &Agent,
    user: &AuthUser,
    folder: String,
    input: &Value,
) -> Result<String, String> {
    load_bases(&state.db).await;
    let repo = repo_arg(input)?;
    let branch = ref_name(input.get("branch").and_then(Value::as_str).unwrap_or(""))?;
    let message = input
        .get("message")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|m| !m.is_empty())
        .ok_or("give the commit message")?
        .to_string();
    let files = paths_arg(input, "files")?;
    let remove = paths_arg(input, "remove")?;
    if files.is_empty() && remove.is_empty() {
        return Err("name the files to add or change (files) or to remove (remove)".into());
    }
    if files.len() + remove.len() > MAX_COMMIT_FILES {
        return Err(format!("one commit takes up to {MAX_COMMIT_FILES} files"));
    }
    let folder = folder.trim_end_matches('/').to_string();
    let token = token(state, user.id).await?;

    // Where the branch is, or where a new one starts.
    let head = call_async(
        &token,
        "GET",
        format!("/repos/{repo}/git/ref/heads/{branch}"),
        None,
        None,
    )
    .await?;
    let (parent, new_from) = if head.ok() {
        let sha = head.json()["object"]["sha"]
            .as_str()
            .unwrap_or("")
            .to_string();
        (sha, None)
    } else if head.status == 404 {
        let from = input
            .get("from")
            .and_then(Value::as_str)
            .filter(|f| !f.trim().is_empty())
            .map(ref_name)
            .transpose()?;
        let (sha, from) = commit_of(&token, &repo, from).await?;
        (sha, Some(from))
    } else {
        return Err(missing(&repo, None, &head));
    };
    if parent.is_empty() {
        return Err(format!("GitHub said nothing of where {branch} is"));
    }
    let commit = call_async(
        &token,
        "GET",
        format!("/repos/{repo}/git/commits/{parent}"),
        None,
        None,
    )
    .await?;
    let base_tree = commit.json()["tree"]["sha"]
        .as_str()
        .unwrap_or("")
        .to_string();
    if !commit.ok() || base_tree.is_empty() {
        return Err(format!(
            "the commit {branch} is at could not be read: {}",
            commit.said()
        ));
    }
    // Files keep their mode (an executable stays one).
    let modes: HashMap<String, String> = {
        let tree = call_async(
            &token,
            "GET",
            format!("/repos/{repo}/git/trees/{base_tree}?recursive=1"),
            None,
            None,
        )
        .await?;
        tree.json()["tree"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|e| {
                Some((
                    e["path"].as_str()?.to_string(),
                    e["mode"].as_str()?.to_string(),
                ))
            })
            .collect()
    };

    let mut entries = Vec::new();
    for path in &files {
        let bytes = state
            .host
            .file_bytes(user, &format!("{folder}/{path}"))
            .await
            .map_err(|e| format!("{folder}/{path}: {e}"))?;
        if bytes.len() > MAX_COMMIT_FILE_BYTES {
            return Err(format!(
                "{path} is larger than 50 MiB: GitHub takes it only with Git LFS"
            ));
        }
        let blob = call_async(
            &token,
            "POST",
            format!("/repos/{repo}/git/blobs"),
            Some(json!({"content": base64::engine::general_purpose::STANDARD.encode(&bytes), "encoding": "base64"})),
            None,
        )
        .await?;
        let sha = blob.json()["sha"].as_str().unwrap_or("").to_string();
        if !blob.ok() || sha.is_empty() {
            return Err(format!("GitHub did not take {path}: {}", blob.said()));
        }
        let mode = modes
            .get(path)
            .filter(|m| *m == "100755")
            .cloned()
            .unwrap_or_else(|| "100644".into());
        entries.push(json!({"path": path, "mode": mode, "type": "blob", "sha": sha}));
    }
    for path in &remove {
        if modes.contains_key(path) {
            entries
                .push(json!({"path": path, "mode": "100644", "type": "blob", "sha": Value::Null}));
        }
    }
    let tree = call_async(
        &token,
        "POST",
        format!("/repos/{repo}/git/trees"),
        Some(json!({"base_tree": base_tree, "tree": entries})),
        None,
    )
    .await?;
    let tree_sha = tree.json()["sha"].as_str().unwrap_or("").to_string();
    if !tree.ok() || tree_sha.is_empty() {
        return Err(format!("GitHub did not take the files: {}", tree.said()));
    }
    if tree_sha == base_tree {
        return Ok(format!(
            "Nothing to commit: the files are the same as on {branch} of {repo}."
        ));
    }
    let made = call_async(
        &token,
        "POST",
        format!("/repos/{repo}/git/commits"),
        Some(json!({"message": message, "tree": tree_sha, "parents": [parent]})),
        None,
    )
    .await?;
    let made_json = made.json();
    let sha = made_json["sha"].as_str().unwrap_or("").to_string();
    if !made.ok() || sha.is_empty() {
        return Err(format!("GitHub did not make the commit: {}", made.said()));
    }
    let moved = match &new_from {
        None => {
            call_async(
                &token,
                "PATCH",
                format!("/repos/{repo}/git/refs/heads/{branch}"),
                Some(json!({"sha": sha, "force": false})),
                None,
            )
            .await?
        }
        Some(_) => {
            call_async(
                &token,
                "POST",
                format!("/repos/{repo}/git/refs"),
                Some(json!({"ref": format!("refs/heads/{branch}"), "sha": sha})),
                None,
            )
            .await?
        }
    };
    if !moved.ok() {
        return Err(match moved.status {
            422 => format!("{branch} moved on while the commit was made (someone pushed): read the new files, then commit again"),
            403 | 404 => format!("the person's GitHub account may not push to {repo} ({}): fork it (POST /repos/{repo}/forks) and commit there", moved.said()),
            _ => format!("the branch could not be moved to the commit: {}", moved.said()),
        });
    }
    let html = made_json["html_url"]
        .as_str()
        .map(str::to_string)
        .unwrap_or_else(|| format!("{}/{repo}/commit/{sha}", web()));
    let mut out = format!(
        "Committed {} changed and {} removed files to {branch} of {repo}: {} {html}",
        files.len(),
        entries.len() - files.len(),
        &sha[..7.min(sha.len())]
    );
    if let Some(from) = new_from {
        out.push_str(&format!(
            "\n{branch} is a new branch from {from}: open a pull request with github_change (POST /repos/{repo}/pulls {{\"title\": …, \"head\": \"{branch}\", \"base\": \"{from}\"}}) when the person wants one."
        ));
    }
    Ok(out)
}

// ------------------------------------------------------ commands, prompt

/// What administrators' commands get while their GitHub is connected: gh
/// reads `GH_TOKEN`, git's credential helper for github.com answers with it
/// (replacing other helpers there), git never prompts, and commits are
/// authored as the person.
pub async fn command_env(state: &Agent, user_id: i64) -> Option<Vec<(String, String)>> {
    load_bases(&state.db).await;
    let credential = format!("credential.{}.helper", web());
    let connection = connection(&state.db, user_id).await?;
    let token = token(state, user_id).await.ok()?;
    let name = if connection.name.is_empty() {
        connection.login.clone()
    } else {
        connection.name.clone()
    };
    let helper = "!f() { test \"$1\" = get && echo username=x-access-token && echo \"password=$GH_TOKEN\"; }; f";
    Some(
        [
            ("GH_TOKEN", token.as_str()),
            ("GIT_TERMINAL_PROMPT", "0"),
            ("GIT_CONFIG_COUNT", "2"),
            ("GIT_CONFIG_KEY_0", credential.as_str()),
            ("GIT_CONFIG_VALUE_0", ""),
            ("GIT_CONFIG_KEY_1", credential.as_str()),
            ("GIT_CONFIG_VALUE_1", helper),
            ("GIT_AUTHOR_NAME", name.as_str()),
            ("GIT_AUTHOR_EMAIL", connection.email.as_str()),
            ("GIT_COMMITTER_NAME", name.as_str()),
            ("GIT_COMMITTER_EMAIL", connection.email.as_str()),
        ]
        .into_iter()
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect(),
    )
}

/// The system prompt's GitHub section: who the person is there and how to
/// work on it, or where they connect it.
pub async fn context(pool: &SqlitePool, user_id: i64, has_tools: bool, shell_git: bool) -> String {
    let Some(connection) = connection(pool, user_id).await else {
        return if client_id(pool).await.is_some() {
            "\n\n# GitHub\nThe person has not connected GitHub. For work on GitHub, tell them to connect it in AI Agent Settings → GitHub (they type a short code on github.com).".into()
        } else {
            String::new()
        };
    };
    if !has_tools && !shell_git {
        return String::new();
    }
    let who = if connection.name.is_empty() {
        format!("@{}", connection.login)
    } else {
        format!("@{} ({})", connection.login, connection.name)
    };
    let mut out = format!(
        "\n\n# GitHub\nThe person's GitHub account is connected: {who}. Work on GitHub as them:"
    );
    if has_tools {
        out.push_str("\n- github reads GitHub's API (repositories, files, issues, pull requests, Actions runs); github_change changes things there.\n- github_clone copies a repository into a folder of their files; github_commit makes changed files of it one commit on a branch.");
    }
    if shell_git {
        out.push_str(&format!(
            "\n- In run_command, git and gh are signed in as @{} over HTTPS (git clone https://github.com/OWNER/REPO.git, git push, gh pr create); commits are authored as {} <{}>.",
            connection.login,
            if connection.name.is_empty() { &connection.login } else { &connection.name },
            connection.email
        ));
    }
    out.push_str("\nIssues, comments, pushes and merges are seen by others and last: make them when the person asked for them, on the repository they meant.");
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn api_paths_stay_on_the_api() {
        assert_eq!(
            api_path("/repos/o/r/issues?state=open").unwrap(),
            "/repos/o/r/issues?state=open"
        );
        assert_eq!(
            api_path("https://api.github.com/user/repos?page=2").unwrap(),
            "/user/repos?page=2"
        );
        for bad in [
            "repos/o/r",
            "//evil.com/x",
            "https://evil.com/x",
            "https://api.github.com.evil.com/x",
            "/repos/../x",
            "/a b",
            "",
        ] {
            assert!(api_path(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn next_pages_come_from_link_headers() {
        let link = r#"<https://api.github.com/user/repos?page=2>; rel="next", <https://api.github.com/user/repos?page=5>; rel="last""#;
        assert_eq!(
            next_link(link).as_deref(),
            Some("https://api.github.com/user/repos?page=2")
        );
        assert_eq!(next_link(r#"<https://x>; rel="prev""#), None);
    }

    #[test]
    fn reading_and_changing_calls_are_told_apart() {
        let read = call_of(&json!({"path": "/user"}), true).unwrap();
        assert_eq!((read.0, read.1.as_str()), ("GET", "/user"));
        let query = call_of(&json!({"graphql": "query { viewer { login } }"}), true).unwrap();
        assert_eq!((query.0, query.1.as_str()), ("POST", "/graphql"));
        assert!(call_of(&json!({"graphql": "\n# x\nmutation { a }"}), true).is_err());
        assert!(call_of(&json!({"graphql": "{ viewer { login } }"}), false).is_err());
        let change = call_of(
            &json!({"method": "POST", "path": "/repos/o/r/issues", "body": {"title": "x"}}),
            false,
        )
        .unwrap();
        assert_eq!((change.0, change.1.as_str()), ("POST", "/repos/o/r/issues"));
        assert!(call_of(&json!({"method": "GET", "path": "/user"}), false).is_err());
        assert!(call_of(&json!({"path": "/user"}), false).is_err());
    }

    #[test]
    fn answers_leave_out_address_fields() {
        let value = json!({"id": 1, "url": "u", "html_url": "h", "issues_url": "i", "node_id": "n", "owner": {"login": "a", "repos_url": "r"}});
        assert_eq!(
            trimmed(value),
            json!({"id": 1, "html_url": "h", "owner": {"login": "a"}})
        );
    }

    #[test]
    fn repositories_and_branches_are_checked() {
        assert_eq!(
            repo_arg(&json!({"repo": "Enricko/rast"})).unwrap(),
            "Enricko/rast"
        );
        assert_eq!(
            repo_arg(&json!({"repo": "https://github.com/a/b.git"})).unwrap(),
            "a/b"
        );
        for bad in ["a", "a/b/c", "../b", "a/..", "a b/c", ""] {
            assert!(repo_arg(&json!({"repo": bad})).is_err(), "{bad}");
        }
        assert_eq!(
            ref_name("feature/github-login").unwrap(),
            "feature/github-login"
        );
        for bad in ["-x", "a..b", "a b", "x.lock", "a:b", "/x", "x/"] {
            assert!(ref_name(bad).is_err(), "{bad}");
        }
        assert_eq!(repo_path("./src/main.rs").unwrap(), "src/main.rs");
        for bad in ["../x", "a/../b", ".git/config", "", "a//b"] {
            assert!(repo_path(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn archives_are_read_without_their_top_folder() {
        let mut builder = tar::Builder::new(flate2::write::GzEncoder::new(
            Vec::new(),
            flate2::Compression::fast(),
        ));
        let mut add = |path: &str, kind: tar::EntryType, data: &[u8]| {
            let mut header = tar::Header::new_gnu();
            header.set_entry_type(kind);
            header.set_size(data.len() as u64);
            header.set_mode(0o644);
            if kind == tar::EntryType::Symlink {
                header.set_link_name("README.md").unwrap();
            }
            builder.append_data(&mut header, path, data).unwrap();
        };
        add("o-r-abc/", tar::EntryType::Directory, b"");
        add("o-r-abc/README.md", tar::EntryType::Regular, b"hi");
        add("o-r-abc/src/", tar::EntryType::Directory, b"");
        add(
            "o-r-abc/src/main.rs",
            tar::EntryType::Regular,
            b"fn main() {}",
        );
        add("o-r-abc/link", tar::EntryType::Symlink, b"");
        let bytes = builder.into_inner().unwrap().finish().unwrap();
        let mut items = Vec::new();
        let (files, size) = walk_archive(bytes.as_slice(), |item| {
            items.push(item);
            true
        })
        .unwrap();
        assert_eq!((files, size), (2, 14));
        assert_eq!(
            items,
            vec![
                Item::File("README.md".into(), b"hi".to_vec()),
                Item::Dir("src".into()),
                Item::File("src/main.rs".into(), b"fn main() {}".to_vec()),
                Item::Skipped("link".into(), "a link"),
            ]
        );
    }
}
