//! What RAST AI asks of RAST: accounts and groups, File Station, commands,
//! live events and the audit log. Beside RAST in one program (its tests),
//! it calls RAST directly ([`Host::BuiltIn`]); run as a Package Center app, it asks RAST's host API
//! over `host.sock` ([`Host::Remote`], see `crate::apphost::host_api`).

use std::{
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use axum::{
    body::Body,
    http::{header, Method, StatusCode},
};
use hyper_util::rt::TokioIo;
use serde::Deserialize;
use serde_json::{json, Value};
use sqlx::SqlitePool;
use tokio::{net::UnixStream, sync::mpsc};

use super::run::Runs;
use crate::{
    audit::AuditLog,
    auth::AuthUser,
    error::{AppError, AppResult},
    events::EventScope,
    secrets::Secrets,
    state::AppState,
    storage::ops::{EntryDto, ListingDto, SearchDto, TextPreviewDto},
    terminal::{RunOutput, TerminalError},
};

/// RAST AI's own state: its database, key and running replies, and the
/// RAST it runs in.
#[derive(Clone)]
pub struct Agent {
    pub db: SqlitePool,
    pub secrets: Arc<Secrets>,
    pub ai: Arc<Runs>,
    pub jobs: Arc<super::jobs::Jobs>,
    pub subagents: Arc<super::subagents::Subagents>,
    pub host: Host,
    /// The wait before a reply tries a step again ([`crate::run::RETRY_WAIT`];
    /// shorter in tests).
    pub retry_wait: std::time::Duration,
    data_dir: PathBuf,
}

impl Agent {
    /// RAST AI beside a RAST in the same program (its tests): its own
    /// database and replies, RAST's key and data folder, and RAST answering
    /// for accounts, files, commands, events and the audit log directly.
    pub fn built_in(state: &AppState, db: SqlitePool) -> Self {
        Self {
            db,
            secrets: state.secrets.clone(),
            ai: Runs::new(),
            jobs: super::jobs::Jobs::new(),
            subagents: super::subagents::Subagents::new(),
            data_dir: state.data_dir().to_path_buf(),
            host: Host::BuiltIn(Box::new(state.clone())),
            retry_wait: crate::run::RETRY_WAIT,
        }
    }

    /// RAST AI as its own program: its own database, key and folder.
    pub fn remote(db: SqlitePool, secrets: Arc<Secrets>, data_dir: PathBuf, host: Remote) -> Self {
        Self {
            db,
            secrets,
            ai: Runs::new(),
            jobs: super::jobs::Jobs::new(),
            subagents: super::subagents::Subagents::new(),
            data_dir,
            host: Host::Remote(Arc::new(host)),
            retry_wait: crate::run::RETRY_WAIT,
        }
    }

    /// Where RAST AI keeps its files (chat files, the browser's sockets).
    pub fn data_dir(&self) -> &Path {
        &self.data_dir
    }
}

/// An account, as RAST AI sees it.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Account {
    pub id: i64,
    pub username: String,
    pub display_name: String,
    pub role: String,
    pub active: bool,
    #[serde(default)]
    pub groups: Vec<i64>,
}

impl Account {
    pub fn is_admin(&self) -> bool {
        self.role == "admin"
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct Group {
    pub id: i64,
    pub name: String,
    /// Its shared workspace folder, like `/shared/DEVELOPER` (RAST host API
    /// 7; none: off).
    #[serde(default)]
    pub workspace: Option<String>,
}

/// A RAST app the account may open (the `open_app` tool).
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct HostApp {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub description: String,
    /// Files its window opens (`text`, `image`, `pdf` or `.ext`).
    #[serde(default)]
    pub opens: Vec<String>,
    /// Its window may answer other apps' requests (`use_app`; RAST 0.9.20).
    #[serde(default)]
    pub commands: bool,
    /// Its window: `web` (a web page) or `desktop` (RAST's own window code;
    /// host API 3), empty from an older RAST.
    #[serde(default)]
    pub window: String,
}

/// One request for the person's own window of an app ([`Host::desktop_request`]).
#[derive(Debug, Clone)]
pub struct DesktopRequest<'a> {
    pub app: &'a str,
    pub method: &'a str,
    pub params: Value,
    /// Only this page takes it (from an earlier answer).
    pub page: Option<&'a str>,
    /// Only this window of the app (from an earlier answer).
    pub window: Option<&'a str>,
    pub wait: Duration,
}

/// A session of an account for its window of an app on the server (host
/// API 3): the window's page signs in with the cookie `cookie=token`.
#[derive(Debug, Clone)]
pub struct WindowSession {
    pub cookie: String,
    pub token: String,
    pub id: String,
}

/// RAST's built-in apps, for a RAST without `/v1/users/{id}/apps`.
const BUILT_IN_APPS: [(&str, &str); 8] = [
    ("files", "File Station"),
    ("monitor", "Resource Monitor"),
    ("logs", "Activity Logs"),
    ("controlpanel", "Control Panel"),
    ("applications", "Docker"),
    ("backup", "Backup Center"),
    ("packages", "App Center"),
    ("terminal", "Terminal"),
];

/// RAST, as RAST AI reaches it.
#[derive(Clone)]
pub enum Host {
    BuiltIn(Box<AppState>),
    Remote(Arc<Remote>),
}

impl Host {
    // ------------------------------------------------------------ events

    pub fn publish_scoped(&self, kind: &str, scope: EventScope, data: Value) {
        match self {
            Host::BuiltIn(state) => {
                state.events.publish_scoped(kind, scope, data);
            }
            Host::Remote(remote) => remote.publish(kind, scope, data),
        }
    }

    pub fn publish(&self, kind: &str, data: Value) {
        self.publish_scoped(kind, EventScope::Broadcast, data);
    }

    pub fn publish_user(&self, kind: &str, user_id: i64, data: Value) {
        self.publish_scoped(kind, EventScope::User(user_id), data);
    }

    /// An event of one account's chat for it (and administrators); one of
    /// a group chat goes to its group's members instead (see
    /// [`crate::spaces::audience`]).
    pub fn publish_user_and_admin(&self, kind: &str, user_id: i64, data: Value) {
        if let Some(members) = crate::spaces::audience(&data) {
            self.publish_scoped(kind, EventScope::Users(members), data);
            return;
        }
        self.publish_scoped(kind, EventScope::UserAndAdmin(user_id), data);
    }

    pub async fn audit(&self, log: AuditLog) {
        match self {
            Host::BuiltIn(state) => {
                crate::audit::record_with_events(&state.db, &state.events, log).await
            }
            Host::Remote(remote) => {
                let body = json!({
                    "action": log.action,
                    "userId": log.user_id,
                    "username": log.username,
                    "objectType": log.object_type,
                    "objectId": log.object_id,
                    "objectPath": log.object_path,
                    "result": log.result,
                    "detail": log.detail,
                    "ip": log.ip,
                });
                if let Err(error) = remote.call(Method::POST, "/v1/audit", Some(&body)).await {
                    tracing::warn!(%error, "the audit entry was not recorded");
                }
            }
        }
    }

    // ---------------------------------------------------------- accounts

    pub async fn accounts(&self) -> AppResult<Vec<Account>> {
        match self {
            Host::BuiltIn(state) => {
                let rows = sqlx::query_as::<_, (i64, String, String, String, i64)>(
                    "SELECT id, username, display_name, role, active FROM users
                     ORDER BY username COLLATE NOCASE",
                )
                .fetch_all(&state.db)
                .await?;
                let members =
                    sqlx::query_as::<_, (i64, i64)>("SELECT user_id, group_id FROM group_members")
                        .fetch_all(&state.db)
                        .await?;
                Ok(rows
                    .into_iter()
                    .map(|(id, username, display_name, role, active)| Account {
                        id,
                        username,
                        display_name,
                        role,
                        active: active != 0,
                        groups: members
                            .iter()
                            .filter(|(user, _)| *user == id)
                            .map(|(_, group)| *group)
                            .collect(),
                    })
                    .collect())
            }
            Host::Remote(remote) => {
                let answer = remote.get("/v1/users").await?;
                Ok(serde_json::from_value(answer["users"].clone()).unwrap_or_default())
            }
        }
    }

    pub async fn account(&self, id: i64) -> AppResult<Option<Account>> {
        match self {
            Host::BuiltIn(_) => Ok(self.accounts().await?.into_iter().find(|a| a.id == id)),
            Host::Remote(remote) => {
                match remote
                    .call(Method::GET, &format!("/v1/users/{id}"), None)
                    .await
                {
                    Ok((StatusCode::NOT_FOUND, _)) => Ok(None),
                    Ok((status, answer)) if status.is_success() => {
                        Ok(serde_json::from_value(answer["user"].clone()).ok())
                    }
                    Ok((_, answer)) => Err(AppError::unavailable(error_text(&answer))),
                    Err(error) => Err(AppError::unavailable(error)),
                }
            }
        }
    }

    pub async fn groups(&self) -> AppResult<Vec<Group>> {
        match self {
            Host::BuiltIn(state) => {
                // RAST from before shared workspaces has no such column.
                let rows = match sqlx::query_as::<_, (i64, String, Option<String>)>(
                    "SELECT g.id, g.name, (SELECT s.name FROM shares s WHERE s.id = g.workspace_share_id)
                     FROM groups g ORDER BY g.name COLLATE NOCASE",
                )
                .fetch_all(&state.db)
                .await
                {
                    Ok(rows) => rows,
                    Err(_) => sqlx::query_as::<_, (i64, String, Option<String>)>(
                        "SELECT id, name, NULL FROM groups ORDER BY name COLLATE NOCASE",
                    )
                    .fetch_all(&state.db)
                    .await?,
                };
                Ok(rows
                    .into_iter()
                    .map(|(id, name, share)| Group {
                        id,
                        name,
                        workspace: share.map(|share| format!("/shared/{share}")),
                    })
                    .collect())
            }
            Host::Remote(remote) => {
                let answer = remote.get("/v1/groups").await?;
                Ok(serde_json::from_value(answer["groups"].clone()).unwrap_or_default())
            }
        }
    }

    /// The groups an account is in.
    pub async fn group_ids(&self, user_id: i64) -> AppResult<Vec<i64>> {
        Ok(self
            .account(user_id)
            .await?
            .map(|a| a.groups)
            .unwrap_or_default())
    }

    /// Whether the account may use another RAST app (such as `files`).
    pub async fn may_use_app(&self, user: &AuthUser, app_id: &str) -> bool {
        if user.is_admin() {
            return true;
        }
        match self {
            Host::BuiltIn(state) => crate::access::app_access(&state.db, user, app_id)
                .await
                .is_ok_and(|a| a.allowed),
            Host::Remote(remote) => remote
                .get(&format!("/v1/users/{}/apps/{app_id}", user.id))
                .await
                .is_ok_and(|a| a["allowed"] == true),
        }
    }

    /// RAST's own address on this server, when its host API serves what
    /// the apps' windows on the server need (host API 2).
    pub fn local_address(&self) -> Option<std::net::SocketAddr> {
        match self {
            Host::Remote(remote) if remote.info.host_api >= 2 => {
                remote.info.local_url.as_deref().and_then(local_address)
            }
            _ => None,
        }
    }

    /// Whether RAST opens sessions for the apps' windows on the server
    /// (host API 3): windows of RAST's own window code there.
    pub fn window_sessions(&self) -> bool {
        matches!(self, Host::Remote(remote) if remote.info.host_api >= 3)
            && self.local_address().is_some()
    }

    /// A session of `user` for its window of an app on the server.
    /// A RAST with host API 8 binds the session to `app_id`'s window and
    /// opens it only when the account allowed RAST AI to (Control Panel →
    /// Profile → Apps that open windows as you); its answer says so.
    pub async fn open_window_session(
        &self,
        user: &AuthUser,
        app_id: &str,
    ) -> Result<WindowSession, String> {
        let Host::Remote(remote) = self else {
            return Err("this RAST opens no sessions for apps' windows".into());
        };
        let (status, answer) = remote
            .call(
                Method::POST,
                &format!("/v1/users/{}/window-sessions", user.id),
                Some(&serde_json::json!({ "app": app_id })),
            )
            .await?;
        if !status.is_success() {
            return Err(error_text(&answer));
        }
        let text = |key: &str| answer[key].as_str().unwrap_or("").to_string();
        let session = WindowSession {
            cookie: text("cookie"),
            token: text("token"),
            id: text("sessionId"),
        };
        if session.cookie.is_empty() || session.token.is_empty() || session.id.is_empty() {
            return Err("RAST answered oddly about the window's session".into());
        }
        Ok(session)
    }

    /// End a session [`Self::open_window_session`] opened.
    pub async fn close_window_session(&self, user_id: i64, session_id: &str) {
        if let Host::Remote(remote) = self {
            let _ = remote
                .call(
                    Method::DELETE,
                    &format!("/v1/users/{user_id}/window-sessions/{session_id}"),
                    None,
                )
                .await;
        }
    }

    /// Whether RAST hands requests to the account's own app windows on its
    /// open desktop pages (host API 10): RAST AI works in the person's
    /// WordCraft as they see it ([`crate::desk`]).
    pub fn person_windows(&self) -> bool {
        matches!(self, Host::Remote(remote) if remote.info.host_api >= 10)
    }

    /// Whether a call of a `rast.batch` in the person's window may wait on
    /// an earlier call's answer (`when`, host API 11).
    pub fn batch_conditions(&self) -> bool {
        matches!(self, Host::Remote(remote) if remote.info.host_api >= 11)
    }

    /// How many desktop pages of the account are open now (host API 10;
    /// none before it, or when RAST does not answer).
    pub async fn desktop_pages(&self, user_id: i64) -> usize {
        let Host::Remote(remote) = self else {
            return 0;
        };
        if remote.info.host_api < 10 {
            return 0;
        }
        match remote
            .call(
                Method::GET,
                &format!("/v1/users/{user_id}/desktop/pages"),
                None,
            )
            .await
        {
            Ok((status, answer)) if status.is_success() => {
                answer["open"].as_u64().unwrap_or(0) as usize
            }
            _ => 0,
        }
    }

    /// One request to the account's own window of `app` on one of its open
    /// desktop pages (host API 10): RAST's answer, `{ok, result | error,
    /// code?, page?, window?}` (`code` `no_page`, `page_gone`,
    /// `window_closed`, `timeout`, `busy`).
    pub async fn desktop_request(
        &self,
        user_id: i64,
        request: &DesktopRequest<'_>,
    ) -> Result<Value, String> {
        let Host::Remote(remote) = self else {
            return Err("this RAST hands no requests to the person's windows".into());
        };
        let mut body = json!({
            "app": request.app,
            "method": request.method,
            "params": request.params,
            "waitMs": request.wait.as_millis() as u64,
        });
        if let Some(page) = request.page {
            body["page"] = json!(page);
        }
        if let Some(window) = request.window {
            body["window"] = json!(window);
        }
        let (status, answer) = remote
            .call(
                Method::POST,
                &format!("/v1/users/{user_id}/desktop/requests"),
                Some(&body),
            )
            .await?;
        if !status.is_success() {
            return Err(error_text(&answer));
        }
        Ok(answer)
    }

    /// Put a live window of `app` on the account's desktop (RAST host API 9):
    /// it shows the stream at `source` (see [`crate::live`]). A RAST before
    /// host API 9 shows none.
    pub async fn add_live_window(&self, user_id: i64, key: &str, app: &str, source: &str) {
        if let Host::Remote(remote) = self {
            if remote.info.host_api >= 9 {
                let body = json!({"key": key, "app": app, "source": source});
                if let Err(error) = remote
                    .call(
                        Method::POST,
                        &format!("/v1/users/{user_id}/desktop/windows"),
                        Some(&body),
                    )
                    .await
                {
                    tracing::warn!(%error, "RAST did not put the live window on the desktop");
                }
            }
        }
    }

    /// A web page app's page on [`Self::local_address`], for an account that
    /// may open it (`/api/appweb/{key}/{page}`).
    pub async fn app_page(&self, user: &AuthUser, app_id: &str) -> Option<String> {
        match self {
            Host::Remote(remote) => remote
                .get(&format!("/v1/users/{}/apps/{app_id}", user.id))
                .await
                .ok()
                .filter(|answer| answer["allowed"] == true)
                .and_then(|answer| answer["web"].as_str().map(str::to_string))
                .filter(|page| page.starts_with("/api/appweb/")),
            Host::BuiltIn(_) => None,
        }
    }

    /// A file of the account, as it is (at most 64 MiB).
    pub async fn file_bytes(&self, user: &AuthUser, path: &str) -> Result<Vec<u8>, String> {
        let remote = match self {
            Host::Remote(remote) => remote,
            Host::BuiltIn(state) => {
                use crate::storage::{ops, safe_path::Access};
                let resolved =
                    ops::require_file(&state.db, &state.storage, user, path, Access::Read)
                        .await
                        .map_err(|e| e.public_message())?;
                return tokio::fs::read(&resolved.physical)
                    .await
                    .map_err(|e| format!("cannot read the file: {e}"));
            }
        };
        let body = json!({"userId": user.id, "path": path}).to_string();
        let (status, _, bytes) = remote
            .call_raw(
                Method::POST,
                "/v1/files/bytes",
                body.into_bytes(),
                "application/json",
            )
            .await?;
        if status.is_success() {
            Ok(bytes)
        } else {
            Err(error_text(
                &serde_json::from_slice(&bytes).unwrap_or(Value::Null),
            ))
        }
    }

    /// Write a file of the account (replacing one there): its entry and
    /// whether a file was there before.
    pub async fn put_file_bytes(
        &self,
        user: &AuthUser,
        path: &str,
        bytes: Vec<u8>,
    ) -> Result<(EntryDto, bool), String> {
        let remote = match self {
            Host::Remote(remote) => remote,
            Host::BuiltIn(state) => return built_in_write(state, user, path, &bytes).await,
        };
        let path = percent_encoding::utf8_percent_encode(path, percent_encoding::NON_ALPHANUMERIC);
        let query = format!("userId={}&path={path}", user.id);
        let (status, _, answer) = remote
            .call_raw(
                Method::PUT,
                &format!("/v1/files/bytes?{query}"),
                bytes,
                "application/octet-stream",
            )
            .await?;
        let answer: Value = serde_json::from_slice(&answer).unwrap_or(Value::Null);
        if !status.is_success() {
            return Err(error_text(&answer));
        }
        let entry = serde_json::from_value(answer["entry"].clone())
            .map_err(|e| format!("RAST answered oddly: {e}"))?;
        Ok((entry, answer["existed"] == true))
    }

    /// One request to the account's storage of a web page app (`rest`:
    /// after `/api/webstorage/{app}`, with its query): RAST's answer as it
    /// is (status, media type, body).
    pub async fn web_storage(
        &self,
        user: &AuthUser,
        app_id: &str,
        method: Method,
        rest: &str,
        body: Vec<u8>,
        content_type: &str,
    ) -> Result<(StatusCode, String, Vec<u8>), String> {
        let Host::Remote(remote) = self else {
            return Err("this RAST keeps no storage for apps".into());
        };
        remote
            .call_raw(
                method,
                &format!("/v1/users/{}/webstorage/{app_id}{rest}", user.id),
                body,
                content_type,
            )
            .await
    }

    /// The apps the account may open now, RAST AI itself left out.
    pub async fn apps(&self, user: &AuthUser) -> Vec<HostApp> {
        let listed = match self {
            Host::Remote(remote) => remote
                .get(&format!("/v1/users/{}/apps", user.id))
                .await
                .ok()
                .and_then(|answer| {
                    serde_json::from_value::<Vec<HostApp>>(answer["apps"].clone()).ok()
                }),
            Host::BuiltIn(_) => None,
        };
        let mut apps = match listed {
            Some(apps) => apps,
            // An older RAST: its built-in apps, one by one.
            None => {
                let mut apps = Vec::new();
                for (id, name) in BUILT_IN_APPS {
                    if self.may_use_app(user, id).await {
                        apps.push(HostApp {
                            id: id.into(),
                            name: name.into(),
                            description: String::new(),
                            opens: Vec::new(),
                            commands: false,
                            window: String::new(),
                        });
                    }
                }
                apps
            }
        };
        apps.retain(|app| app.id != "agent");
        apps
    }

    // ------------------------------------------------------------ server

    /// RAST's own places on the server (data, storage, settings).
    pub fn private_paths(&self) -> Vec<PathBuf> {
        match self {
            Host::BuiltIn(state) => crate::apphost::host_api::private_paths(&state.config),
            Host::Remote(remote) => remote.info.private_paths.clone(),
        }
    }

    pub fn docker_enabled(&self) -> bool {
        match self {
            Host::BuiltIn(state) => state.config.docker_enabled,
            Host::Remote(remote) => remote.info.docker_enabled,
        }
    }

    /// An account's home folder on the server's disk.
    pub fn home_dir(&self, username: &str) -> PathBuf {
        let name = username.to_ascii_lowercase();
        match self {
            Host::BuiltIn(state) => state.storage.home_dir(&name),
            Host::Remote(remote) => remote.info.homes_root.join(name),
        }
    }

    /// Whether the terminal helper answers.
    pub async fn terminal_ready(&self) -> bool {
        match self {
            Host::BuiltIn(_) => crate::terminal::TerminalClient::default()
                .status()
                .await
                .is_ok(),
            Host::Remote(remote) => remote
                .call(Method::GET, "/v1/terminal/status", None)
                .await
                .is_ok_and(|(status, _)| status.is_success()),
        }
    }

    /// One command as root, through the terminal helper.
    pub async fn terminal_run(
        &self,
        user: &AuthUser,
        command: &str,
        secs: u32,
    ) -> Result<RunOutput, TerminalError> {
        self.terminal_run_kept(user, command, secs, None).await
    }

    /// [`Self::terminal_run`], its answer kept under `run_id` for
    /// [`Self::run_result`] (RAST with host API 4): the command runs to its
    /// end when RAST restarts meanwhile.
    pub async fn terminal_run_kept(
        &self,
        user: &AuthUser,
        command: &str,
        secs: u32,
        run_id: Option<&str>,
    ) -> Result<RunOutput, TerminalError> {
        self.terminal_run_with(user, command, secs, run_id, &[])
            .await
    }

    /// [`Self::terminal_run_kept`] with environment variables besides the
    /// shell's own (RAST with host API 6, see [`Self::passes_env`]; others
    /// run it without them).
    pub async fn terminal_run_with(
        &self,
        user: &AuthUser,
        command: &str,
        secs: u32,
        run_id: Option<&str>,
        env: &[(String, String)],
    ) -> Result<RunOutput, TerminalError> {
        match self {
            Host::BuiltIn(_) => {
                let name = user.username.to_ascii_lowercase();
                crate::terminal::TerminalClient::default()
                    .run(user.id, &name, command, secs)
                    .await
            }
            Host::Remote(remote) => {
                remote
                    .run("/v1/terminal/run", user, command, secs, run_id, env)
                    .await
            }
        }
    }

    /// RAST keeps commands' answers by run id (host API 4).
    pub fn keeps_runs(&self) -> bool {
        matches!(self, Host::Remote(remote) if remote.info.host_api >= 4)
    }

    /// Commands take environment variables (host API 6): administrators'
    /// commands get their GitHub sign-in that way.
    pub fn passes_env(&self) -> bool {
        matches!(self, Host::Remote(remote) if remote.info.host_api >= 6)
    }

    /// The answer of the command started with `run_id` (in the account's
    /// sandbox when `sandbox`), waiting up to `wait_secs`: `None` while it
    /// still runs.
    pub async fn run_result(
        &self,
        sandbox: bool,
        user_id: i64,
        run_id: &str,
        wait_secs: u32,
    ) -> Result<Option<RunOutput>, TerminalError> {
        let Host::Remote(remote) = self else {
            return Err(TerminalError::Refused {
                code: "unknown_run".into(),
                message: "commands are not kept here".into(),
            });
        };
        let path = if sandbox {
            "/v1/sandbox/run-result"
        } else {
            "/v1/terminal/run-result"
        };
        let body = json!({"userId": user_id, "runId": run_id, "waitSecs": wait_secs});
        let (status, answer) = remote
            .call(Method::POST, path, Some(&body))
            .await
            .map_err(TerminalError::Io)?;
        if status.is_success() {
            if answer["state"] == "running" {
                return Ok(None);
            }
            return serde_json::from_value(answer)
                .map(Some)
                .map_err(|e| TerminalError::Io(format!("RAST answered oddly: {e}")));
        }
        Err(run_error(status, &answer))
    }

    pub async fn sandbox_allowed(&self, user_id: i64) -> bool {
        match self {
            Host::BuiltIn(state) => {
                state.config.docker_enabled && crate::sandbox::allowed(&state.db, user_id).await
            }
            Host::Remote(remote) => remote
                .get(&format!("/v1/sandbox/{user_id}"))
                .await
                .is_ok_and(|a| a["allowed"] == true),
        }
    }

    /// One command in the account's Terminal sandbox.
    pub async fn sandbox_run(
        &self,
        user: &AuthUser,
        command: &str,
        secs: u32,
    ) -> Result<RunOutput, TerminalError> {
        self.sandbox_run_kept(user, command, secs, None).await
    }

    /// [`Self::sandbox_run`], kept under `run_id` (see
    /// [`Self::terminal_run_kept`]).
    pub async fn sandbox_run_kept(
        &self,
        user: &AuthUser,
        command: &str,
        secs: u32,
        run_id: Option<&str>,
    ) -> Result<RunOutput, TerminalError> {
        match self {
            Host::BuiltIn(state) => {
                crate::sandbox::ready_home(&state.db, &state.storage, user)
                    .await
                    .map_err(|e| TerminalError::Refused {
                        code: "home".into(),
                        message: e.public_message(),
                    })?;
                let name = user.username.to_ascii_lowercase();
                crate::sandbox::client(&state.config)
                    .run(user.id, &name, command, secs)
                    .await
            }
            Host::Remote(remote) => {
                remote
                    .run("/v1/sandbox/run", user, command, secs, run_id, &[])
                    .await
            }
        }
    }

    // ------------------------------------------------------------- files

    pub async fn files_list(&self, user: &AuthUser, path: &str) -> Result<ListingDto, String> {
        use crate::storage::ops;
        match self {
            Host::BuiltIn(state) => ops::list(
                &state.db,
                &state.storage,
                user,
                path,
                None,
                "name",
                "asc",
                1,
                500,
            )
            .await
            .map_err(|e| e.public_message()),
            Host::Remote(remote) => {
                remote
                    .files("list", json!({"userId": user.id, "path": path}))
                    .await
            }
        }
    }

    pub async fn files_read(
        &self,
        user: &AuthUser,
        path: &str,
        max_bytes: u64,
    ) -> Result<TextPreviewDto, String> {
        use crate::storage::ops;
        match self {
            Host::BuiltIn(state) => {
                ops::text_preview(&state.db, &state.storage, user, path, Some(max_bytes))
                    .await
                    .map_err(|e| e.public_message())
            }
            Host::Remote(remote) => {
                remote
                    .files(
                        "read",
                        json!({"userId": user.id, "path": path, "maxBytes": max_bytes}),
                    )
                    .await
            }
        }
    }

    pub async fn files_search(
        &self,
        user: &AuthUser,
        path: &str,
        query: &str,
    ) -> Result<SearchDto, String> {
        use crate::storage::ops;
        match self {
            Host::BuiltIn(state) => {
                ops::search(&state.db, &state.storage, user, path, query, None, 1, 100)
                    .await
                    .map_err(|e| e.public_message())
            }
            Host::Remote(remote) => {
                remote
                    .files(
                        "search",
                        json!({"userId": user.id, "path": path, "query": query}),
                    )
                    .await
            }
        }
    }

    /// Write a text file (replacing one there); the entry and whether a
    /// file was there before.
    pub async fn files_write(
        &self,
        user: &AuthUser,
        path: &str,
        content: &str,
    ) -> Result<(EntryDto, bool), String> {
        match self {
            Host::BuiltIn(state) => built_in_write(state, user, path, content.as_bytes()).await,
            Host::Remote(remote) => {
                let answer: Value = remote
                    .files(
                        "write",
                        json!({"userId": user.id, "path": path, "content": content}),
                    )
                    .await?;
                let entry = serde_json::from_value(answer["entry"].clone())
                    .map_err(|e| format!("RAST answered oddly: {e}"))?;
                Ok((entry, answer["existed"] == true))
            }
        }
    }

    pub async fn files_mkdir(&self, user: &AuthUser, path: &str) -> Result<EntryDto, String> {
        use crate::storage::ops;
        match self {
            Host::BuiltIn(state) => {
                let entry = ops::mkdir(&state.db, &state.storage, user, path)
                    .await
                    .map_err(|e| e.public_message())?;
                crate::realtime::publish_commit(
                    &state.events,
                    &state.db,
                    user,
                    "mkdir",
                    std::slice::from_ref(&entry.path),
                    Some(&entry),
                    false,
                )
                .await;
                Ok(entry)
            }
            Host::Remote(remote) => {
                let answer: Value = remote
                    .files("mkdir", json!({"userId": user.id, "path": path}))
                    .await?;
                serde_json::from_value(answer["entry"].clone())
                    .map_err(|e| format!("RAST answered oddly: {e}"))
            }
        }
    }
}

/// What RAST said when the app started (`GET /v1/info`).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostInfo {
    #[serde(default)]
    pub rast_version: String,
    #[serde(default)]
    pub private_paths: Vec<PathBuf>,
    #[serde(default)]
    pub homes_root: PathBuf,
    #[serde(default)]
    pub docker_enabled: bool,
    #[serde(default)]
    pub public_url: Option<String>,
    /// The host API's version (2: app pages, file bytes, web storage).
    #[serde(default)]
    pub host_api: u32,
    /// RAST's own address on this server (host API 2).
    #[serde(default)]
    pub local_url: Option<String>,
}

/// `http://host:port` as an address (RAST's own, from `/v1/info`).
pub fn local_address(url: &str) -> Option<std::net::SocketAddr> {
    url.strip_prefix("http://")?
        .trim_end_matches('/')
        .parse()
        .ok()
}

/// RAST's host API, over `host.sock`.
pub struct Remote {
    socket: PathBuf,
    token: String,
    pub info: HostInfo,
    events: mpsc::UnboundedSender<Value>,
}

/// The most RAST's answers may hold.
const ANSWER_LIMIT: usize = 64 * 1024 * 1024;

impl Remote {
    /// Connect to RAST: read its info, and start sending events in order.
    pub async fn connect(socket: PathBuf, token: String) -> Result<Self, String> {
        let (events, queue) = mpsc::unbounded_channel();
        let mut remote = Self {
            socket,
            token,
            info: HostInfo::default(),
            events,
        };
        let mut last = String::new();
        for _ in 0..50 {
            match remote.call(Method::GET, "/v1/info", None).await {
                Ok((status, answer)) if status.is_success() => {
                    remote.info = serde_json::from_value(answer)
                        .map_err(|e| format!("RAST's info could not be read: {e}"))?;
                    let sender = Sender {
                        socket: remote.socket.clone(),
                        token: remote.token.clone(),
                    };
                    tokio::spawn(sender.run(queue));
                    return Ok(remote);
                }
                Ok((_, answer)) => last = error_text(&answer),
                Err(error) => last = error,
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        Err(format!("RAST's host API did not answer: {last}"))
    }

    fn publish(&self, kind: &str, scope: EventScope, data: Value) {
        let scope = match scope {
            EventScope::Broadcast => json!({"to": "all"}),
            EventScope::Admin => json!({"to": "admins"}),
            EventScope::User(id) => json!({"to": "user", "userId": id}),
            EventScope::UserAndAdmin(id) => json!({"to": "userAndAdmins", "userId": id}),
            EventScope::Users(ids) => json!({"to": "users", "userIds": ids}),
            // Shares are File Station's.
            _ => return,
        };
        let _ = self
            .events
            .send(json!({"kind": kind, "scope": scope, "data": data}));
    }

    async fn call(
        &self,
        method: Method,
        path: &str,
        body: Option<&Value>,
    ) -> Result<(StatusCode, Value), String> {
        call(&self.socket, &self.token, method, path, body).await
    }

    async fn call_raw(
        &self,
        method: Method,
        path: &str,
        body: Vec<u8>,
        content_type: &str,
    ) -> Result<(StatusCode, String, Vec<u8>), String> {
        call_raw(&self.socket, &self.token, method, path, body, content_type).await
    }

    /// the RAST AI data RAST kept (`GET /v1/migrate/ai`).
    pub async fn dump(&self) -> Result<Value, String> {
        match self.call(Method::GET, "/v1/migrate/ai", None).await? {
            (status, answer) if status.is_success() => Ok(answer),
            (_, answer) => Err(error_text(&answer)),
        }
    }

    /// Values sealed with RAST's key, opened (null where RAST cannot).
    pub async fn open_sealed(&self, values: &[String]) -> Result<Vec<Value>, String> {
        if values.is_empty() {
            return Ok(Vec::new());
        }
        let body = json!({ "values": values });
        match self
            .call(Method::POST, "/v1/migrate/ai/decrypt", Some(&body))
            .await?
        {
            (status, answer) if status.is_success() => {
                let opened = answer["values"].as_array().cloned().unwrap_or_default();
                if opened.len() == values.len() {
                    Ok(opened)
                } else {
                    Err("RAST opened a different number of values".into())
                }
            }
            (_, answer) => Err(error_text(&answer)),
        }
    }

    /// Tell RAST the data was taken.
    pub async fn handed_over(&self) -> Result<(), String> {
        match self.call(Method::POST, "/v1/migrate/ai/done", None).await? {
            (status, _) if status.is_success() => Ok(()),
            (_, answer) => Err(error_text(&answer)),
        }
    }

    async fn get(&self, path: &str) -> AppResult<Value> {
        match self.call(Method::GET, path, None).await {
            Ok((status, answer)) if status.is_success() => Ok(answer),
            Ok((status, answer)) if status == StatusCode::NOT_FOUND => {
                Err(AppError::NotFound("not found on RAST")).inspect_err(
                    |_| tracing::debug!(path, answer = %error_text(&answer), "host API: not found"),
                )
            }
            Ok((_, answer)) => Err(AppError::unavailable(error_text(&answer))),
            Err(error) => Err(AppError::unavailable(error)),
        }
    }

    async fn files<T: serde::de::DeserializeOwned>(
        &self,
        op: &str,
        body: Value,
    ) -> Result<T, String> {
        let (status, answer) = self
            .call(Method::POST, &format!("/v1/files/{op}"), Some(&body))
            .await?;
        if !status.is_success() {
            return Err(error_text(&answer));
        }
        serde_json::from_value(answer).map_err(|e| format!("RAST answered oddly: {e}"))
    }

    async fn run(
        &self,
        path: &str,
        user: &AuthUser,
        command: &str,
        secs: u32,
        run_id: Option<&str>,
        env: &[(String, String)],
    ) -> Result<RunOutput, TerminalError> {
        let mut body = json!({"userId": user.id, "command": command, "timeoutSecs": secs});
        if let Some(id) = run_id.filter(|_| self.info.host_api >= 4) {
            body["runId"] = json!(id);
        }
        let env: serde_json::Map<String, Value> = env
            .iter()
            .filter(|_| self.info.host_api >= 6)
            .map(|(name, value)| (name.clone(), json!(value)))
            .collect();
        if !env.is_empty() {
            body["env"] = Value::Object(env);
        }
        let (status, answer) = self
            .call(Method::POST, path, Some(&body))
            .await
            .map_err(TerminalError::Io)?;
        if status.is_success() {
            let dropped = answer["envDropped"] == true;
            let mut output: RunOutput = serde_json::from_value(answer)
                .map_err(|e| TerminalError::Io(format!("RAST answered oddly: {e}")))?;
            if dropped {
                if !output.stderr.is_empty() && !output.stderr.ends_with('\n') {
                    output.stderr.push('\n');
                }
                output.stderr.push_str(ENV_DROPPED);
            }
            return Ok(output);
        }
        Err(run_error(status, &answer))
    }
}

/// Said after a command that ran without its environment variables.
const ENV_DROPPED: &str = "[RAST AI: this ran without the person's GitHub sign-in (GH_TOKEN, git credentials): RAST's terminal helper is older than RAST. An administrator restarts it with: sudo systemctl restart rast-terminal (open Terminal shells end then). Until then, use the github tools for GitHub.]";

/// RAST's refusal of a command (`/v1/terminal/…`, `/v1/sandbox/…`).
fn run_error(status: StatusCode, answer: &Value) -> TerminalError {
    match answer["error"]["code"].as_str().unwrap_or("") {
        "terminal_off" => TerminalError::Off,
        "refused" => TerminalError::Refused {
            code: answer["error"]["detail"].as_str().unwrap_or("").to_string(),
            message: error_text(answer),
        },
        _ if status == StatusCode::FORBIDDEN => TerminalError::Refused {
            code: "forbidden".into(),
            message: error_text(answer),
        },
        _ => TerminalError::Io(error_text(answer)),
    }
}

/// Sends events to RAST in the order they were published, several at once
/// when they queue up (a streaming reply's pieces).
struct Sender {
    socket: PathBuf,
    token: String,
}

impl Sender {
    async fn run(self, mut queue: mpsc::UnboundedReceiver<Value>) {
        while let Some(first) = queue.recv().await {
            let mut batch = vec![first];
            while batch.len() < 200 {
                match queue.try_recv() {
                    Ok(next) => batch.push(next),
                    Err(_) => break,
                }
            }
            let body = json!({ "events": batch });
            for attempt in 0..3 {
                match call(
                    &self.socket,
                    &self.token,
                    Method::POST,
                    "/v1/events",
                    Some(&body),
                )
                .await
                {
                    Ok((status, _)) if status.is_success() => break,
                    Ok((_, answer)) => {
                        tracing::warn!(error = %error_text(&answer), "RAST refused events");
                        break;
                    }
                    Err(error) if attempt == 2 => {
                        tracing::warn!(%error, "events could not reach RAST")
                    }
                    Err(_) => tokio::time::sleep(Duration::from_millis(200)).await,
                }
            }
        }
    }
}

/// The message in a RAST error answer.
fn error_text(answer: &Value) -> String {
    answer["error"]["message"]
        .as_str()
        .or_else(|| answer["message"].as_str())
        .unwrap_or("RAST did not say why")
        .to_string()
}

async fn call(
    socket: &Path,
    token: &str,
    method: Method,
    path: &str,
    body: Option<&Value>,
) -> Result<(StatusCode, Value), String> {
    let payload = body.map(|b| b.to_string()).unwrap_or_default();
    let (status, _, bytes) = call_raw(
        socket,
        token,
        method,
        path,
        payload.into_bytes(),
        "application/json",
    )
    .await?;
    let answer = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    Ok((status, answer))
}

/// One request with a body as it is: the status, media type and body of
/// RAST's answer.
async fn call_raw(
    socket: &Path,
    token: &str,
    method: Method,
    path: &str,
    body: Vec<u8>,
    content_type: &str,
) -> Result<(StatusCode, String, Vec<u8>), String> {
    let stream = UnixStream::connect(socket)
        .await
        .map_err(|e| format!("cannot reach RAST: {e}"))?;
    let (mut sender, connection) = hyper::client::conn::http1::handshake(TokioIo::new(stream))
        .await
        .map_err(|e| format!("cannot reach RAST: {e}"))?;
    tokio::spawn(async move {
        let _ = connection.await;
    });
    let request = hyper::Request::builder()
        .method(method)
        .uri(path)
        .header(header::HOST, "rast")
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .header(header::CONTENT_TYPE, content_type)
        .body(Body::from(body))
        .map_err(|e| e.to_string())?;
    let response = sender
        .send_request(request)
        .await
        .map_err(|e| format!("RAST did not answer: {e}"))?;
    let status = response.status();
    let media = response
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    let bytes = axum::body::to_bytes(Body::new(response.into_body()), ANSWER_LIMIT + 1024 * 1024)
        .await
        .map_err(|e| format!("RAST's answer could not be read: {e}"))?;
    Ok((status, media, bytes.to_vec()))
}

/// Write a file of the account in RAST's own storage (RAST and RAST AI in
/// one program: tests), as RAST's host API does.
async fn built_in_write(
    state: &AppState,
    user: &AuthUser,
    path: &str,
    content: &[u8],
) -> Result<(EntryDto, bool), String> {
    use crate::storage::ops;
    let public = |e: AppError| e.public_message();
    let (dir, name) = match path.trim_end_matches('/').rsplit_once('/') {
        Some((dir, name)) if !name.is_empty() => (if dir.is_empty() { "/" } else { dir }, name),
        _ => return Err("give the file's full path, like /notes/todo.txt".into()),
    };
    let existed = ops::stat(&state.db, &state.storage, user, path)
        .await
        .is_ok();
    let size = content.len() as u64;
    let mut plan = ops::plan_upload(&state.db, &state.storage, user, dir, name, true, size)
        .await
        .map_err(public)?;
    use tokio::io::AsyncWriteExt;
    if let Err(error) = plan.file.write_all(content).await {
        ops::abort_upload(&state.db, user, plan).await;
        return Err(format!("cannot write the file: {error}"));
    }
    let entry = ops::commit_upload(&state.db, &state.storage, user, plan, size)
        .await
        .map_err(public)?;
    crate::realtime::publish_commit(
        &state.events,
        &state.db,
        user,
        "upload",
        std::slice::from_ref(&entry.path),
        Some(&entry),
        true,
    )
    .await;
    Ok((entry, existed))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};

    /// A stand-in RAST host API at `host_api` that records what
    /// `/v1/terminal/run` is asked and answers as a helper from before
    /// environments when `dropped`.
    async fn stand_in(
        host_api: u32,
        dropped: bool,
    ) -> (tempfile::TempDir, Remote, Arc<Mutex<Vec<Value>>>) {
        use axum::{
            routing::{get, post},
            Json, Router,
        };
        let dir = tempfile::tempdir().unwrap();
        let socket = dir.path().join("host.sock");
        let asked: Arc<Mutex<Vec<Value>>> = Arc::default();
        let seen = asked.clone();
        let app = Router::new()
            .route("/v1/info", get(move || async move { Json(json!({"hostApi": host_api})) }))
            .route(
                "/v1/terminal/run",
                post(move |Json(body): Json<Value>| async move {
                    seen.lock().unwrap().push(body);
                    let mut answer = json!({"exitCode": 0, "stdout": "ok\n", "stderr": "warn", "truncated": false, "timedOut": false});
                    if dropped {
                        answer["envDropped"] = json!(true);
                    }
                    Json(answer)
                }),
            );
        let listener = tokio::net::UnixListener::bind(&socket).unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await });
        let remote = Remote::connect(socket, "t".into()).await.unwrap();
        (dir, remote, asked)
    }

    fn admin() -> AuthUser {
        AuthUser {
            id: 1,
            username: "admin".into(),
            display_name: "Admin".into(),
            role: crate::auth::Role::Admin,
            session_id: String::new(),
            quota_bytes: 0,
            must_change_password: false,
        }
    }

    #[tokio::test]
    async fn commands_carry_environment_variables_from_host_api_6() {
        let env = vec![("GH_TOKEN".to_string(), "gho_x".to_string())];
        let (_dir, remote, asked) = stand_in(6, false).await;
        let out = remote
            .run(
                "/v1/terminal/run",
                &admin(),
                "git push",
                30,
                Some("r1"),
                &env,
            )
            .await
            .unwrap();
        assert_eq!((out.stdout.as_str(), out.stderr.as_str()), ("ok\n", "warn"));
        let body = asked.lock().unwrap()[0].clone();
        assert_eq!(body["env"], json!({"GH_TOKEN": "gho_x"}));
        assert_eq!(body["runId"], "r1");

        // An older terminal helper ran it without them: the agent is told.
        let (_dir, remote, _) = stand_in(6, true).await;
        let out = remote
            .run("/v1/terminal/run", &admin(), "git push", 30, None, &env)
            .await
            .unwrap();
        assert_eq!(out.stderr, format!("warn\n{ENV_DROPPED}"));

        // RAST before host API 6 takes none: they are left out.
        let (_dir, remote, asked) = stand_in(5, false).await;
        remote
            .run("/v1/terminal/run", &admin(), "ls", 30, None, &env)
            .await
            .unwrap();
        assert_eq!(asked.lock().unwrap()[0].get("env"), None);
        assert!(!Host::Remote(std::sync::Arc::new(remote)).passes_env());
    }
}
