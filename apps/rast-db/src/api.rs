//! HTTP routes for RAST DB Studio: below `/api/db` as RAST's app server, for
//! administrators only (this server's databases and others they connect
//! to), or for one account at the root of its own socket (its own
//! databases, see `main`).

use std::{
    collections::BTreeMap,
    path::PathBuf,
    sync::{Arc, Mutex},
    time::{SystemTime, UNIX_EPOCH},
};

use axum::{
    body::Body,
    extract::{DefaultBodyLimit, Path, Query, Request, State},
    http::{header, HeaderMap, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{delete, get, patch, post},
    Json, Router,
};
use serde::Deserialize;
use serde_json::{json, Value};
use subtle::ConstantTimeEq as _;

use crate::{
    admin::{self, Access, UserInput},
    backup,
    engine::{
        self, AlterColumnInput, ColumnFilter, CreateForeignKeyInput, NewColumnDef, RowsQuery,
    },
    host::{HostClient, READ_CHUNK, UPLOAD_CHUNK},
    import::{self, ImportBatch, SqlImportBatch},
    meta,
    model::{
        make_id, read_store, write_store, Connection, ConnectionInput, Engine, QueryHistoryEntry,
        SharedDbGrant, StoreData, MAX_CONNECTIONS, MAX_HISTORY,
    },
    pool,
    restore::{self, Restore},
    sql,
};

/// Request bodies: an import batch of 5000 wide rows fits.
const MAX_BODY: usize = 32 * 1024 * 1024;

#[derive(Clone)]
pub struct AppState {
    pub data_dir: PathBuf,
    pub token: Arc<str>,
    pub host: HostClient,
    pub store: Arc<Mutex<StoreData>>,
}

impl AppState {
    pub fn new(data_dir: PathBuf, token: String, host: HostClient) -> Self {
        let store = read_store(&data_dir);
        backup::settle_after_restart(&data_dir);
        restore::settle_after_restart(&data_dir);
        Self {
            data_dir,
            token: token.into(),
            host,
            store: Arc::new(Mutex::new(store)),
        }
    }

    fn snapshot(&self) -> StoreData {
        self.store.lock().unwrap_or_else(|p| p.into_inner()).clone()
    }

    fn find_conn(&self, id: &str) -> Result<Connection, Response> {
        self.snapshot()
            .connections
            .into_iter()
            .find(|c| c.id == id)
            .ok_or_else(|| refuse(StatusCode::NOT_FOUND, "not_found", "Connection not found"))
    }

    pub fn mutate<T, F>(&self, f: F) -> Result<T, String>
    where
        F: FnOnce(&mut StoreData) -> Result<T, String>,
    {
        let mut guard = self.store.lock().unwrap_or_else(|p| p.into_inner());
        let out = f(&mut guard)?;
        write_store(&self.data_dir, &guard)?;
        Ok(out)
    }

    /// Remember the SSH key a connection saw first.
    pub fn learn_host_key(&self, id: &str, key: &str) {
        let _ = self.mutate(|s| {
            if let Some(conn) = s.connections.iter_mut().find(|c| c.id == id) {
                if conn.ssh.host_key.is_empty() {
                    conn.ssh.host_key = key.to_string();
                }
            }
            Ok(())
        });
    }
}

pub fn unix_now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

/// The routes, below `/api/db` for RAST's app server (administrators only),
/// or at the root for one account (RAST removes its prefix,
/// `/api/dbstudio/mine`), with its own live events at `/events`.
pub fn router(state: AppState) -> Router {
    let routes = routes();
    if state.host.account().is_some() {
        return routes
            .route("/events", get(events))
            .route("/my-postgres/status", get(my_postgres_status))
            .route("/my-postgres/start", post(my_postgres_start))
            .route("/my-postgres/stop", post(my_postgres_stop))
            .layer(DefaultBodyLimit::max(MAX_BODY))
            .with_state(state);
    }
    let admin_router = routes
        .route("/shares", get(list_shares).post(create_share))
        .route("/shares/{gid}", delete(delete_share))
        .layer(middleware::from_fn_with_state(state.clone(), admins_only));
    let shared_router = shared_routes().layer(middleware::from_fn_with_state(
        state.clone(),
        rast_authenticated,
    ));
    Router::new()
        .nest("/api/db/shared", shared_router)
        .nest("/api/db", admin_router)
        .layer(DefaultBodyLimit::max(MAX_BODY))
        .with_state(state)
}

fn shared_routes() -> Router<AppState> {
    let c = "/connections/{gid}";
    Router::new()
        .route("/version", get(get_version))
        .route("/connections", get(shared_list_connections))
        .route(&format!("{c}/databases"), get(shared_list_databases))
        .route(&format!("{c}/tables"), get(shared_list_tables))
        .route(&format!("{c}/structure"), get(shared_get_structure))
        .route(&format!("{c}/ddl"), get(shared_get_ddl))
        .route(
            &format!("{c}/rows"),
            get(shared_get_rows)
                .post(shared_insert_row)
                .patch(shared_update_row)
                .delete(shared_delete_row),
        )
        .route(
            &format!("{c}/rows/delete-batch"),
            post(shared_delete_rows_batch),
        )
        .route(&format!("{c}/query"), post(shared_run_query))
        .route(&format!("{c}/explain"), post(shared_explain))
        .route(&format!("{c}/schema-map"), get(shared_schema_map))
        .route(&format!("{c}/export"), get(shared_export_table))
}

fn routes() -> Router<AppState> {
    let c = "/connections/{id}";
    Router::new()
        .route("/version", get(get_version))
        .route("/discover", get(discover))
        .route("/autoconnect", post(autoconnect))
        .route(
            "/connections",
            get(list_connections).post(create_connection),
        )
        .route("/connections/test", post(test_draft))
        .route(c, patch(update_connection).delete(delete_connection))
        .route(&format!("{c}/test"), post(test_connection))
        .route(&format!("{c}/duplicate"), post(duplicate_connection))
        .route(
            &format!("{c}/databases"),
            get(list_databases).post(create_database),
        )
        .route(&format!("{c}/databases/{{db}}"), delete(drop_database))
        .route(
            &format!("{c}/tables"),
            get(list_tables).post(create_table).delete(drop_table),
        )
        .route(&format!("{c}/tables/truncate"), post(truncate_table))
        .route(&format!("{c}/tables/rename"), post(rename_table))
        .route(&format!("{c}/tables/duplicate"), post(duplicate_table))
        .route(&format!("{c}/structure"), get(get_structure))
        .route(&format!("{c}/ddl"), get(get_ddl))
        .route(
            &format!("{c}/columns"),
            post(add_column).patch(alter_column).delete(drop_column),
        )
        .route(
            &format!("{c}/indexes"),
            post(create_index).delete(drop_index),
        )
        .route(
            &format!("{c}/foreign-keys"),
            post(create_foreign_key).delete(drop_foreign_key),
        )
        .route(&format!("{c}/sessions"), get(list_sessions))
        .route(&format!("{c}/sessions/kill"), post(kill_session))
        .route(
            &format!("{c}/rows"),
            get(get_rows)
                .post(insert_row)
                .patch(update_row)
                .delete(delete_row),
        )
        .route(&format!("{c}/rows/delete-batch"), post(delete_rows_batch))
        .route(&format!("{c}/query"), post(run_query))
        .route(&format!("{c}/explain"), post(explain))
        .route(&format!("{c}/schema-map"), get(schema_map))
        .route(&format!("{c}/import"), post(import_rows))
        .route(&format!("{c}/import-sql"), post(import_sql))
        .route(&format!("{c}/export"), get(export_table))
        .route(
            &format!("{c}/users"),
            get(list_users)
                .post(create_user)
                .patch(update_user)
                .delete(drop_user),
        )
        .route(&format!("{c}/users/grants"), get(user_grants))
        .route(&format!("{c}/users/access"), post(set_access))
        .route(&format!("{c}/backups"), post(start_backup))
        .route("/busy", get(busy))
        .route("/restores", get(list_restores))
        .route("/restores/{rid}", delete(forget_restore))
        .route("/restores/{rid}/cancel", post(cancel_restore))
        .route("/backups", get(list_backups))
        .route("/backups/import", post(import_backup))
        .route("/backups/{bid}", delete(delete_backup))
        .route("/backups/{bid}/cancel", post(cancel_backup))
        .route("/backups/{bid}/restore", post(restore_backup))
        .route("/backups/{bid}/save", post(save_backup))
        .route("/backups/{bid}/download", get(download_backup))
        .route("/history", get(list_history).delete(clear_history))
}

/// A database, or RAST, refused what it was asked. Not 502: Cloudflare puts a
/// page of its own in the place of a 502 or 504, and with it goes the reason.
const REFUSED_THERE: StatusCode = StatusCode::FAILED_DEPENDENCY;

fn refuse(status: StatusCode, code: &str, message: impl Into<String>) -> Response {
    (
        status,
        Json(json!({ "error": { "code": code, "message": message.into() } })),
    )
        .into_response()
}

fn bad(code: &str, msg: impl Into<String>) -> Response {
    refuse(StatusCode::BAD_REQUEST, code, msg)
}

fn not_found(msg: String) -> Response {
    refuse(StatusCode::NOT_FOUND, "not_found", msg)
}

async fn admins_only(State(state): State<AppState>, request: Request, next: Next) -> Response {
    let headers = request.headers();
    let given = headers
        .get("x-rast-token")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    if state.token.is_empty() || !bool::from(given.as_bytes().ct_eq(state.token.as_bytes())) {
        return refuse(
            StatusCode::UNAUTHORIZED,
            "not_rast",
            "Only RAST may access RAST DB Studio",
        );
    }
    if admin_user(headers).is_none() {
        return refuse(
            StatusCode::FORBIDDEN,
            "admins_only",
            "RAST DB Studio is available to administrators",
        );
    }
    next.run(request).await
}

async fn rast_authenticated(
    State(state): State<AppState>,
    request: Request,
    next: Next,
) -> Response {
    let headers = request.headers();
    let given = headers
        .get("x-rast-token")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    if state.token.is_empty() || !bool::from(given.as_bytes().ct_eq(state.token.as_bytes())) {
        return refuse(
            StatusCode::UNAUTHORIZED,
            "not_rast",
            "Only RAST may access RAST DB Studio",
        );
    }
    let user = headers
        .get("x-rast-user")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .unwrap_or("");
    if user.is_empty() {
        return refuse(
            StatusCode::UNAUTHORIZED,
            "no_user",
            "Sign in to RAST to open shared databases",
        );
    }
    next.run(request).await
}

/// The administrator making the request: their RAST id and name.
fn admin_user(headers: &HeaderMap) -> Option<(i64, String)> {
    let user = headers
        .get("x-rast-user")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| serde_json::from_str::<Value>(s).ok())
        .filter(|u| u["admin"] == true)?;
    let id = user["id"].as_i64()?;
    let name = user["username"]
        .as_str()
        .or_else(|| user["name"].as_str())
        .unwrap_or("")
        .to_string();
    Some((id, name))
}

fn user_id(headers: &HeaderMap) -> i64 {
    admin_user(headers).map(|(id, _)| id).unwrap_or(0)
}

fn user_name(headers: &HeaderMap) -> String {
    admin_user(headers).map(|(_, n)| n).unwrap_or_default()
}

impl AppState {
    /// Who asks: the administrator RAST names, or the account this program
    /// runs for.
    fn who(&self, headers: &HeaderMap) -> String {
        match self.host.account() {
            Some(account) => account.name.clone(),
            None => user_name(headers),
        }
    }
}

/// The account's live events: one `data:` line per change (`{"what"}`, the
/// same as `db.changed` from RAST), for its windows to reload what they show.
async fn events(State(state): State<AppState>) -> Response {
    use futures_util::StreamExt as _;
    use tokio::sync::broadcast::error::RecvError;
    let Some(changes) = state.host.events() else {
        return not_found("Events come from RAST".into());
    };
    let open =
        futures_util::stream::once(async { Ok::<_, std::io::Error>(": open\n\n".to_string()) });
    let changes = futures_util::stream::unfold(changes, |mut changes| async move {
        let line =
            match tokio::time::timeout(std::time::Duration::from_secs(25), changes.recv()).await {
                Ok(Ok(what)) => format!("data: {}\n\n", json!({ "what": what })),
                // Missed some: everything is new.
                Ok(Err(RecvError::Lagged(_))) => format!("data: {}\n\n", json!({ "what": "*" })),
                Ok(Err(RecvError::Closed)) => return None,
                Err(_) => ": still here\n\n".to_string(),
            };
        Some((Ok::<_, std::io::Error>(line), changes))
    });
    (
        [
            (header::CONTENT_TYPE, "text/event-stream"),
            (header::CACHE_CONTROL, "no-store"),
        ],
        Body::from_stream(open.chain(changes)),
    )
        .into_response()
}

/// The account's own MySQL server (RAST's MySQL app), from its client file:
/// its socket, user and password.
fn my_mysql(home: &std::path::Path) -> Option<(String, String, String)> {
    let text = std::fs::read_to_string(home.join(".local/share/rast-mysql/client.cnf")).ok()?;
    let mut section = "";
    let (mut socket, mut user, mut password) = (None, None, String::new());
    for line in text.lines().map(str::trim) {
        if line.starts_with('[') && line.ends_with(']') {
            section = line;
        } else if section == "[client]" {
            if let Some((name, value)) = line.split_once('=') {
                let value = value.trim().to_string();
                match name.trim() {
                    "socket" => socket = Some(value),
                    "user" => user = Some(value),
                    "password" => password = value,
                    _ => {}
                }
            }
        }
    }
    Some((socket?, user.unwrap_or_else(|| "root".into()), password))
}

/// The connection RAST DB Studio keeps for the account's own MySQL server.
pub const MY_MYSQL: &str = "my-mysql";
/// The connection RAST DB Studio keeps for the account's own PostgreSQL server.
pub const MY_POSTGRES: &str = "my-postgres";

/// The account's own PostgreSQL server, from `~/.local/share/rast-postgres/client.conf`.
fn my_postgres(home: &std::path::Path) -> Option<(String, u16, String, String, String)> {
    let text = std::fs::read_to_string(home.join(".local/share/rast-postgres/client.conf")).ok()?;
    let (mut socket, mut port, mut user, mut database, mut password) = (
        None,
        5432u16,
        "postgres".to_string(),
        "postgres".to_string(),
        String::new(),
    );
    for line in text.lines().map(str::trim) {
        if line.is_empty() || line.starts_with('#') || line.starts_with('[') {
            continue;
        }
        if let Some((name, value)) = line.split_once('=') {
            let value = value.trim().to_string();
            match name.trim() {
                "socket" => socket = Some(value),
                "port" => {
                    if let Ok(p) = value.parse::<u16>() {
                        if p > 0 {
                            port = p;
                        }
                    }
                }
                "user" => user = value,
                "database" => database = value,
                "password" => password = value,
                _ => {}
            }
        }
    }
    Some((socket?, port, user, database, password))
}

fn pg_bin_dir() -> Option<PathBuf> {
    if let Ok(path_var) = std::env::var("PATH") {
        for dir in std::env::split_paths(&path_var) {
            if dir.join("pg_ctl").is_file() && dir.join("initdb").is_file() {
                return Some(dir);
            }
        }
    }
    let fallback = PathBuf::from("/var/lib/rast/packages/runtimes/postgresql/current/bin");
    if fallback.join("pg_ctl").is_file() && fallback.join("initdb").is_file() {
        return Some(fallback);
    }
    None
}

async fn my_postgres_status(State(state): State<AppState>) -> Answer {
    let Some(account) = state.host.account() else {
        return Err(not_found("Account mode only".into()));
    };
    let base = account.home.join(".local/share/rast-postgres");
    let data_dir = base.join("data");
    let run_dir = base.join("run");
    let bin = pg_bin_dir();
    let installed = bin.is_some();
    let running = if let Some(ref b) = bin {
        if data_dir.join("PG_VERSION").is_file() {
            tokio::process::Command::new(b.join("pg_ctl"))
                .arg("-D")
                .arg(&data_dir)
                .arg("status")
                .output()
                .await
                .map(|o| o.status.success())
                .unwrap_or(false)
        } else {
            false
        }
    } else {
        false
    };
    Ok(Json(json!({
        "installed": installed,
        "running": running,
        "socket": run_dir.display().to_string(),
        "dataDir": data_dir.display().to_string(),
    }))
    .into_response())
}

async fn my_postgres_start(State(state): State<AppState>) -> Answer {
    let Some(account) = state.host.account() else {
        return Err(not_found("Account mode only".into()));
    };
    let Some(bin) = pg_bin_dir() else {
        return Err(bad(
            "postgres_not_installed",
            "Install PostgreSQL from App Center → Developer tools first.",
        ));
    };
    let base = account.home.join(".local/share/rast-postgres");
    let data_dir = base.join("data");
    let run_dir = base.join("run");
    let log_file = base.join("server.log");
    let conf_file = base.join("client.conf");
    for d in [&base, &run_dir] {
        crate::model::ensure_private_dir(d).map_err(|e| bad("pg_dir_failed", e))?;
    }
    if !data_dir.join("PG_VERSION").is_file() {
        crate::model::ensure_private_dir(&data_dir).map_err(|e| bad("pg_dir_failed", e))?;
        let out = tokio::process::Command::new(bin.join("initdb"))
            .args([
                "-D",
                &data_dir.display().to_string(),
                "-U",
                "postgres",
                "--auth=trust",
                "--encoding=UTF8",
                "--no-locale",
            ])
            .output()
            .await
            .map_err(|e| bad("pg_init_failed", format!("initdb failed: {e}")))?;
        if !out.status.success() {
            return Err(bad(
                "pg_init_failed",
                String::from_utf8_lossy(&out.stderr).trim().to_string(),
            ));
        }
    }
    let already_running = tokio::process::Command::new(bin.join("pg_ctl"))
        .arg("-D")
        .arg(&data_dir)
        .arg("status")
        .output()
        .await
        .map(|o| o.status.success())
        .unwrap_or(false);
    if !already_running {
        let opts = format!("-k {} -h '' -p 5432", run_dir.display());
        let out = tokio::process::Command::new(bin.join("pg_ctl"))
            .args([
                "-D",
                &data_dir.display().to_string(),
                "-l",
                &log_file.display().to_string(),
                "-o",
                &opts,
                "-w",
                "start",
            ])
            .output()
            .await
            .map_err(|e| bad("pg_start_failed", format!("pg_ctl start failed: {e}")))?;
        if !out.status.success() {
            let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
            return Err(bad("pg_start_failed", err));
        }
    }
    let conf = format!(
        "socket={}\nport=5432\nuser=postgres\ndatabase=postgres\npassword=\n",
        run_dir.display()
    );
    {
        use std::io::Write as _;
        use std::os::unix::fs::OpenOptionsExt as _;
        let mut f = std::fs::OpenOptions::new()
            .create(true)
            .truncate(true)
            .write(true)
            .mode(0o600)
            .open(&conf_file)
            .map_err(|e| bad("pg_conf_failed", e.to_string()))?;
        f.write_all(conf.as_bytes())
            .map_err(|e| bad("pg_conf_failed", e.to_string()))?;
    }
    let home = account.home.clone();
    autoconnect_account(&state, &home).await
}

async fn my_postgres_stop(State(state): State<AppState>) -> Answer {
    let Some(account) = state.host.account() else {
        return Err(not_found("Account mode only".into()));
    };
    let Some(bin) = pg_bin_dir() else {
        return Ok(Json(json!({ "ok": true })).into_response());
    };
    let data_dir = account.home.join(".local/share/rast-postgres/data");
    if data_dir.join("PG_VERSION").is_file() {
        let _ = tokio::process::Command::new(bin.join("pg_ctl"))
            .args(["-D", &data_dir.display().to_string(), "-m", "fast", "stop"])
            .output()
            .await;
    }
    pool::forget(MY_POSTGRES).await;
    Ok(Json(json!({ "ok": true })).into_response())
}

/// For one account: its own MySQL & PostgreSQL servers, once present.
async fn autoconnect_account(state: &AppState, home: &std::path::Path) -> Answer {
    let mut added = 0usize;
    let mut changed_mysql = false;
    let mut changed_pg = false;
    let now = unix_now();
    if let Some((socket, user, password)) = my_mysql(home) {
        state
            .mutate(|store| {
                if let Some(existing) = store.connections.iter_mut().find(|c| c.id == MY_MYSQL) {
                    changed_mysql = existing.password != password
                        || existing.host != socket
                        || existing.username != user;
                    existing.password = password;
                    existing.host = socket;
                    existing.username = user;
                    existing.local = true;
                } else {
                    let mut conn = Connection::new(MY_MYSQL.to_string(), Engine::Mysql, now);
                    conn.name = "My MySQL".into();
                    conn.host = socket;
                    conn.port = Engine::Mysql.default_port();
                    conn.username = user;
                    conn.password = password;
                    conn.local = true;
                    conn.kind = "development".into();
                    store.connections.insert(0, conn);
                    added += 1;
                }
                Ok(())
            })
            .map_err(|e| bad("save_failed", e))?;
    }
    if let Some((socket, port, user, database, password)) = my_postgres(home) {
        state
            .mutate(|store| {
                if let Some(existing) = store.connections.iter_mut().find(|c| c.id == MY_POSTGRES) {
                    changed_pg = existing.password != password
                        || existing.host != socket
                        || existing.port != port
                        || existing.username != user
                        || existing.database != database;
                    existing.password = password;
                    existing.host = socket;
                    existing.port = port;
                    existing.username = user;
                    existing.database = database;
                    existing.local = true;
                } else {
                    let mut conn = Connection::new(MY_POSTGRES.to_string(), Engine::Postgres, now);
                    conn.name = "My PostgreSQL".into();
                    conn.host = socket;
                    conn.port = port;
                    conn.username = user;
                    conn.database = database;
                    conn.password = password;
                    conn.local = true;
                    conn.kind = "development".into();
                    store.connections.insert(0, conn);
                    added += 1;
                }
                Ok(())
            })
            .map_err(|e| bad("save_failed", e))?;
    }
    if changed_mysql {
        pool::forget(MY_MYSQL).await;
    }
    if changed_pg {
        pool::forget(MY_POSTGRES).await;
    }
    if added > 0 || changed_mysql || changed_pg {
        state.host.changed("connections").await;
    }
    let items: Vec<Value> = state
        .snapshot()
        .connections
        .iter()
        .map(Connection::public_view)
        .collect();
    Ok(Json(json!({ "items": items, "added": added, "errors": {} })).into_response())
}

type Answer = Result<Response, Response>;

fn db_or_default(conn: &Connection, database: String) -> String {
    if database.trim().is_empty() {
        conn.database.clone()
    } else {
        database
    }
}

/// Changes are refused through a read-only connection.
fn writable(conn: &Connection) -> Result<(), Response> {
    if conn.read_only {
        return Err(refuse(
            StatusCode::FORBIDDEN,
            "read_only",
            format!(
                "{} is read-only: change that in its settings first",
                conn.name
            ),
        ));
    }
    Ok(())
}

fn upstream(e: String) -> Response {
    refuse(REFUSED_THERE, "db_error", e)
}

// --- Connections ------------------------------------------------------------

async fn get_version() -> Answer {
    Ok(Json(json!({ "version": env!("CARGO_PKG_VERSION") })).into_response())
}

async fn discover(State(state): State<AppState>) -> Answer {
    let found = engine::discover_local(&state.data_dir).await;
    Ok(Json(found).into_response())
}

async fn autoconnect(State(state): State<AppState>, headers: HeaderMap) -> Answer {
    if let Some(account) = state.host.account() {
        let home = account.home.clone();
        return autoconnect_account(&state, &home).await;
    }
    let ans = state
        .host
        .post_json("/v1/db/local", &json!({ "userId": user_id(&headers) }))
        .await
        .map_err(|e| refuse(REFUSED_THERE, "autoconnect_failed", e))?;

    let servers = ans["servers"].as_array().cloned().unwrap_or_default();
    let errors = ans["errors"].clone();
    let now = unix_now();
    let mut added = 0usize;
    let mut changed = Vec::new();

    state
        .mutate(|store| {
            for srv in servers {
                let Some(id) = srv["id"].as_str() else {
                    continue;
                };
                let engine = match srv["engine"].as_str() {
                    Some("postgres") => Engine::Postgres,
                    Some("mysql") => Engine::Mysql,
                    _ => continue,
                };
                let mut conn = Connection::new(id.to_string(), engine, now);
                conn.name = srv["name"].as_str().unwrap_or("This server").to_string();
                conn.host = srv["host"].as_str().unwrap_or("127.0.0.1").to_string();
                conn.port = srv["port"].as_u64().unwrap_or(engine.default_port() as u64) as u16;
                conn.username = srv["username"]
                    .as_str()
                    .unwrap_or("rast_db_studio")
                    .to_string();
                conn.password = srv["password"].as_str().unwrap_or("").to_string();
                conn.database = srv["database"].as_str().unwrap_or("").to_string();
                conn.local = true;
                if let Some(existing) = store.connections.iter_mut().find(|c| c.id == id) {
                    existing.password = conn.password;
                    existing.host = conn.host;
                    existing.port = conn.port;
                    existing.username = conn.username;
                    existing.local = true;
                    changed.push(existing.id.clone());
                } else {
                    store.connections.insert(0, conn);
                    added += 1;
                }
            }
            Ok(())
        })
        .map_err(|e| bad("save_failed", e))?;
    for id in changed {
        pool::forget(&id).await;
    }
    state.host.changed("connections").await;
    let items: Vec<Value> = state
        .snapshot()
        .connections
        .iter()
        .map(Connection::public_view)
        .collect();
    Ok(Json(json!({ "items": items, "added": added, "errors": errors })).into_response())
}

async fn list_connections(State(state): State<AppState>) -> Answer {
    let items: Vec<Value> = state
        .snapshot()
        .connections
        .iter()
        .map(Connection::public_view)
        .collect();
    Ok(Json(json!({ "items": items })).into_response())
}

async fn create_connection(
    State(state): State<AppState>,
    Json(input): Json<ConnectionInput>,
) -> Answer {
    let engine = input
        .engine
        .ok_or_else(|| bad("bad_engine", "Choose PostgreSQL, MySQL or SQLite"))?;
    let now = unix_now();
    let mut conn = Connection::new(make_id("conn", now), engine, now);
    input
        .apply(&mut conn)
        .map_err(|e| bad("bad_connection", e))?;
    let added = state
        .mutate(|s| {
            if s.connections.len() >= MAX_CONNECTIONS {
                return Err(format!("At most {MAX_CONNECTIONS} connections are kept"));
            }
            s.connections.push(conn.clone());
            Ok(conn)
        })
        .map_err(|e| bad("save_failed", e))?;
    state.host.changed("connections").await;
    Ok(Json(json!({ "connection": added.public_view() })).into_response())
}

async fn update_connection(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(input): Json<ConnectionInput>,
) -> Answer {
    let updated = state
        .mutate(|s| {
            let conn = s
                .connections
                .iter_mut()
                .find(|c| c.id == id)
                .ok_or_else(|| "Connection not found".to_string())?;
            let mut next = conn.clone();
            input.apply(&mut next)?;
            *conn = next.clone();
            Ok(next)
        })
        .map_err(|e| bad("update_failed", e))?;
    pool::forget(&id).await;
    state.host.changed("connections").await;
    Ok(Json(json!({ "connection": updated.public_view() })).into_response())
}

async fn duplicate_connection(State(state): State<AppState>, Path(id): Path<String>) -> Answer {
    let source = state.find_conn(&id)?;
    let now = unix_now();
    let copy = state
        .mutate(|s| {
            if s.connections.len() >= MAX_CONNECTIONS {
                return Err(format!("At most {MAX_CONNECTIONS} connections are kept"));
            }
            let mut copy = source.clone();
            copy.id = make_id("conn", now);
            copy.name = format!("{} (copy)", source.name).chars().take(80).collect();
            copy.local = false;
            copy.created_at = now;
            s.connections.push(copy.clone());
            Ok(copy)
        })
        .map_err(|e| bad("save_failed", e))?;
    state.host.changed("connections").await;
    Ok(Json(json!({ "connection": copy.public_view() })).into_response())
}

async fn delete_connection(State(state): State<AppState>, Path(id): Path<String>) -> Answer {
    state
        .mutate(|s| {
            let before = s.connections.len();
            s.connections.retain(|c| c.id != id);
            if s.connections.len() == before {
                return Err("Connection not found".into());
            }
            Ok(())
        })
        .map_err(not_found)?;
    pool::forget(&id).await;
    state.host.changed("connections").await;
    Ok(Json(json!({ "ok": true })).into_response())
}

async fn test_connection(State(state): State<AppState>, Path(id): Path<String>) -> Answer {
    let conn = state.find_conn(&id)?;
    let res = engine::test_connection(&state.data_dir, &conn)
        .await
        .map_err(|e| refuse(REFUSED_THERE, "connect_failed", e))?;
    if let Some(key) = res.learned_key.as_deref() {
        state.learn_host_key(&id, key);
        state.host.changed("connections").await;
    }
    Ok(Json(res).into_response())
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DraftInput {
    /// Settings of a saved connection being edited: its secrets fill in
    /// what the form left empty.
    #[serde(default)]
    id: Option<String>,
    #[serde(flatten)]
    input: ConnectionInput,
}

/// Try settings before saving them, on a pool used once.
async fn test_draft(State(state): State<AppState>, Json(draft): Json<DraftInput>) -> Answer {
    let now = unix_now();
    let mut conn = match draft.id.as_deref().filter(|id| !id.is_empty()) {
        Some(id) => state.find_conn(id)?,
        None => {
            let engine = draft
                .input
                .engine
                .ok_or_else(|| bad("bad_engine", "Choose PostgreSQL, MySQL or SQLite"))?;
            let mut conn = Connection::new(format!("draft-{now}"), engine, now);
            conn.name = "Test".into();
            conn
        }
    };
    draft
        .input
        .apply(&mut conn)
        .map_err(|e| bad("bad_connection", e))?;
    conn.id = format!("draft-{now}-{}", conn.id);
    let started = std::time::Instant::now();
    let (pool, tunnel, host_key) = pool::probe(&conn)
        .await
        .map_err(|e| refuse(REFUSED_THERE, "connect_failed", e))?;
    let version = engine::server_version(&pool).await;
    pool::close_probe(pool).await;
    drop(tunnel);
    let version = version.map_err(|e| refuse(REFUSED_THERE, "connect_failed", e))?;
    Ok(Json(json!({
        "ok": true,
        "version": version,
        "elapsedMs": started.elapsed().as_millis() as u64,
        "sshHostKey": host_key,
    }))
    .into_response())
}

// --- Databases and tables ---------------------------------------------------

async fn list_databases(State(state): State<AppState>, Path(id): Path<String>) -> Answer {
    let conn = state.find_conn(&id)?;
    let items = engine::list_databases(&state.data_dir, &conn)
        .await
        .map_err(upstream)?;
    Ok(Json(json!({ "items": items })).into_response())
}

#[derive(Debug, Deserialize)]
struct CreateDbInput {
    name: String,
}

async fn create_database(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(input): Json<CreateDbInput>,
) -> Answer {
    let conn = state.find_conn(&id)?;
    writable(&conn)?;
    engine::create_database(&conn, &input.name)
        .await
        .map_err(|e| bad("create_db_failed", e))?;
    state
        .host
        .audit(
            "db.database.create",
            user_id(&headers),
            &input.name,
            "ok",
            &conn.name,
        )
        .await;
    let items = engine::list_databases(&state.data_dir, &conn)
        .await
        .map_err(upstream)?;
    state.host.changed(&format!("databases:{id}")).await;
    Ok(Json(json!({ "items": items })).into_response())
}

async fn drop_database(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((id, db)): Path<(String, String)>,
) -> Answer {
    let conn = state.find_conn(&id)?;
    writable(&conn)?;
    pool::forget(&id).await;
    engine::drop_database(&conn, &db)
        .await
        .map_err(|e| bad("drop_db_failed", e))?;
    state
        .host
        .audit("db.database.drop", user_id(&headers), &db, "ok", &conn.name)
        .await;
    let items = engine::list_databases(&state.data_dir, &conn)
        .await
        .map_err(upstream)?;
    state.host.changed(&format!("databases:{id}")).await;
    Ok(Json(json!({ "items": items })).into_response())
}

#[derive(Debug, Deserialize)]
struct DbQuery {
    #[serde(default)]
    database: String,
    #[serde(default)]
    schema: String,
}

async fn list_tables(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Query(q): Query<DbQuery>,
) -> Answer {
    let conn = state.find_conn(&id)?;
    let db = db_or_default(&conn, q.database);
    let items = engine::list_tables(&state.data_dir, &conn, &db)
        .await
        .map_err(upstream)?;
    Ok(Json(json!({ "items": items })).into_response())
}

async fn schema_map(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Query(q): Query<DbQuery>,
) -> Answer {
    let conn = state.find_conn(&id)?;
    let db = db_or_default(&conn, q.database);
    let map = meta::schema_map(&conn, &db, &q.schema)
        .await
        .map_err(upstream)?;
    Ok(Json(map).into_response())
}

#[derive(Debug, Deserialize)]
struct TableQuery {
    #[serde(default)]
    database: String,
    #[serde(default)]
    schema: String,
    table: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateTableInput {
    #[serde(default)]
    database: String,
    #[serde(default)]
    schema: String,
    table: String,
    columns: Vec<NewColumnDef>,
}

async fn create_table(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(input): Json<CreateTableInput>,
) -> Answer {
    let conn = state.find_conn(&id)?;
    writable(&conn)?;
    let db = db_or_default(&conn, input.database);
    let sql = engine::create_table(
        &state.data_dir,
        &conn,
        &db,
        &input.schema,
        &input.table,
        &input.columns,
    )
    .await
    .map_err(|e| bad("create_table_failed", e))?;
    state.host.changed(&format!("tables:{id}:{db}")).await;
    Ok(Json(json!({ "ok": true, "sql": sql })).into_response())
}

async fn drop_table(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Query(q): Query<TableQuery>,
) -> Answer {
    let conn = state.find_conn(&id)?;
    writable(&conn)?;
    let db = db_or_default(&conn, q.database);
    engine::drop_table(&state.data_dir, &conn, &db, &q.schema, &q.table)
        .await
        .map_err(|e| bad("drop_table_failed", e))?;
    state.host.changed(&format!("tables:{id}:{db}")).await;
    Ok(Json(json!({ "ok": true })).into_response())
}

#[derive(Debug, Deserialize)]
struct TableActionInput {
    #[serde(default)]
    database: String,
    #[serde(default)]
    schema: String,
    table: String,
}

async fn truncate_table(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(input): Json<TableActionInput>,
) -> Answer {
    let conn = state.find_conn(&id)?;
    writable(&conn)?;
    let db = db_or_default(&conn, input.database);
    engine::truncate_table(&state.data_dir, &conn, &db, &input.schema, &input.table)
        .await
        .map_err(|e| bad("truncate_table_failed", e))?;
    state.host.changed(&format!("tables:{id}:{db}")).await;
    Ok(Json(json!({ "ok": true })).into_response())
}

async fn get_structure(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Query(q): Query<TableQuery>,
) -> Answer {
    let conn = state.find_conn(&id)?;
    let db = db_or_default(&conn, q.database);
    let st = engine::table_structure(&state.data_dir, &conn, &db, &q.schema, &q.table)
        .await
        .map_err(|e| bad("structure_failed", e))?;
    Ok(Json(st).into_response())
}

async fn get_ddl(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Query(q): Query<TableQuery>,
) -> Answer {
    let conn = state.find_conn(&id)?;
    let db = db_or_default(&conn, q.database);
    let ddl = engine::table_ddl(&state.data_dir, &conn, &db, &q.schema, &q.table)
        .await
        .map_err(|e| bad("ddl_failed", e))?;
    Ok(Json(json!({ "ddl": ddl })).into_response())
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RenameTableInput {
    #[serde(default)]
    database: String,
    #[serde(default)]
    schema: String,
    table: String,
    new_name: String,
}

async fn rename_table(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(input): Json<RenameTableInput>,
) -> Answer {
    let conn = state.find_conn(&id)?;
    writable(&conn)?;
    let db = db_or_default(&conn, input.database);
    engine::rename_table(
        &state.data_dir,
        &conn,
        &db,
        &input.schema,
        &input.table,
        &input.new_name,
    )
    .await
    .map_err(|e| bad("rename_table_failed", e))?;
    state.host.changed(&format!("tables:{id}:{db}")).await;
    Ok(Json(json!({ "ok": true, "table": input.new_name })).into_response())
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DuplicateTableInput {
    #[serde(default)]
    database: String,
    #[serde(default)]
    schema: String,
    table: String,
    new_name: String,
    #[serde(default)]
    copy_data: bool,
}

async fn duplicate_table(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(input): Json<DuplicateTableInput>,
) -> Answer {
    let conn = state.find_conn(&id)?;
    writable(&conn)?;
    let db = db_or_default(&conn, input.database);
    engine::duplicate_table(
        &state.data_dir,
        &conn,
        &db,
        &input.schema,
        &input.table,
        &input.new_name,
        input.copy_data,
    )
    .await
    .map_err(|e| bad("duplicate_table_failed", e))?;
    state.host.changed(&format!("tables:{id}:{db}")).await;
    Ok(Json(json!({ "ok": true, "table": input.new_name })).into_response())
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AddColumnInput {
    #[serde(default)]
    database: String,
    #[serde(default)]
    schema: String,
    table: String,
    column: NewColumnDef,
}

async fn add_column(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(input): Json<AddColumnInput>,
) -> Answer {
    let conn = state.find_conn(&id)?;
    writable(&conn)?;
    let db = db_or_default(&conn, input.database);
    engine::add_column(
        &state.data_dir,
        &conn,
        &db,
        &input.schema,
        &input.table,
        &input.column,
    )
    .await
    .map_err(|e| bad("add_column_failed", e))?;
    state.host.changed(&format!("tables:{id}:{db}")).await;
    Ok(Json(json!({ "ok": true })).into_response())
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AlterColumnRequest {
    #[serde(default)]
    database: String,
    #[serde(default)]
    schema: String,
    table: String,
    #[serde(flatten)]
    change: AlterColumnInput,
}

async fn alter_column(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(input): Json<AlterColumnRequest>,
) -> Answer {
    let conn = state.find_conn(&id)?;
    writable(&conn)?;
    let db = db_or_default(&conn, input.database);
    engine::alter_column(
        &state.data_dir,
        &conn,
        &db,
        &input.schema,
        &input.table,
        &input.change,
    )
    .await
    .map_err(|e| bad("alter_column_failed", e))?;
    state.host.changed(&format!("tables:{id}:{db}")).await;
    Ok(Json(json!({ "ok": true })).into_response())
}

#[derive(Debug, Deserialize)]
struct DropColumnQuery {
    #[serde(default)]
    database: String,
    #[serde(default)]
    schema: String,
    table: String,
    column: String,
}

async fn drop_column(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Query(q): Query<DropColumnQuery>,
) -> Answer {
    let conn = state.find_conn(&id)?;
    writable(&conn)?;
    let db = db_or_default(&conn, q.database);
    engine::drop_column(&state.data_dir, &conn, &db, &q.schema, &q.table, &q.column)
        .await
        .map_err(|e| bad("drop_column_failed", e))?;
    state.host.changed(&format!("tables:{id}:{db}")).await;
    Ok(Json(json!({ "ok": true })).into_response())
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateIndexInput {
    #[serde(default)]
    database: String,
    #[serde(default)]
    schema: String,
    table: String,
    name: String,
    columns: Vec<String>,
    #[serde(default)]
    unique: bool,
}

async fn create_index(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(input): Json<CreateIndexInput>,
) -> Answer {
    let conn = state.find_conn(&id)?;
    writable(&conn)?;
    let db = db_or_default(&conn, input.database);
    engine::create_index(
        &conn,
        &db,
        &input.schema,
        &input.table,
        &input.name,
        &input.columns,
        input.unique,
    )
    .await
    .map_err(|e| bad("create_index_failed", e))?;
    state.host.changed(&format!("tables:{id}:{db}")).await;
    Ok(Json(json!({ "ok": true })).into_response())
}

#[derive(Debug, Deserialize)]
struct NamedConstraintQuery {
    #[serde(default)]
    database: String,
    #[serde(default)]
    schema: String,
    table: String,
    name: String,
}

async fn drop_index(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Query(q): Query<NamedConstraintQuery>,
) -> Answer {
    let conn = state.find_conn(&id)?;
    writable(&conn)?;
    let db = db_or_default(&conn, q.database);
    engine::drop_index(&state.data_dir, &conn, &db, &q.schema, &q.table, &q.name)
        .await
        .map_err(|e| bad("drop_index_failed", e))?;
    state.host.changed(&format!("tables:{id}:{db}")).await;
    Ok(Json(json!({ "ok": true })).into_response())
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateFkRequest {
    #[serde(default)]
    database: String,
    #[serde(default)]
    schema: String,
    table: String,
    #[serde(flatten)]
    fk: CreateForeignKeyInput,
}

async fn create_foreign_key(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(input): Json<CreateFkRequest>,
) -> Answer {
    let conn = state.find_conn(&id)?;
    writable(&conn)?;
    let db = db_or_default(&conn, input.database);
    engine::create_foreign_key(&conn, &db, &input.schema, &input.table, &input.fk)
        .await
        .map_err(|e| bad("create_fk_failed", e))?;
    state.host.changed(&format!("tables:{id}:{db}")).await;
    Ok(Json(json!({ "ok": true })).into_response())
}

async fn drop_foreign_key(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Query(q): Query<NamedConstraintQuery>,
) -> Answer {
    let conn = state.find_conn(&id)?;
    writable(&conn)?;
    let db = db_or_default(&conn, q.database);
    engine::drop_foreign_key(&state.data_dir, &conn, &db, &q.schema, &q.table, &q.name)
        .await
        .map_err(|e| bad("drop_fk_failed", e))?;
    state.host.changed(&format!("tables:{id}:{db}")).await;
    Ok(Json(json!({ "ok": true })).into_response())
}

async fn list_sessions(State(state): State<AppState>, Path(id): Path<String>) -> Answer {
    let conn = state.find_conn(&id)?;
    let res = engine::list_sessions(&conn)
        .await
        .map_err(|e| bad("sessions_failed", e))?;
    Ok(Json(res).into_response())
}

#[derive(Debug, Deserialize)]
struct KillSessionInput {
    pid: i64,
    #[serde(default)]
    terminate: bool,
}

async fn kill_session(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(input): Json<KillSessionInput>,
) -> Answer {
    let conn = state.find_conn(&id)?;
    writable(&conn)?;
    let ok = engine::kill_session(&conn, input.pid, input.terminate)
        .await
        .map_err(|e| bad("kill_session_failed", e))?;
    Ok(Json(json!({ "ok": ok })).into_response())
}

// --- Rows -------------------------------------------------------------------

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RowsParams {
    #[serde(default)]
    database: String,
    #[serde(default)]
    schema: String,
    table: String,
    #[serde(default = "default_limit")]
    limit: i64,
    #[serde(default)]
    offset: i64,
    order_by: Option<String>,
    #[serde(default)]
    order_dir: String,
    search: Option<String>,
    filters: Option<String>,
}

fn default_limit() -> i64 {
    50
}

async fn get_rows(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Query(p): Query<RowsParams>,
) -> Answer {
    let conn = state.find_conn(&id)?;
    let db = db_or_default(&conn, p.database);
    let filters: Vec<ColumnFilter> = match p.filters.as_deref().filter(|s| !s.trim().is_empty()) {
        Some(raw) => serde_json::from_str(raw)
            .map_err(|e| bad("bad_filters", format!("Invalid filters: {e}")))?,
        None => Vec::new(),
    };
    let page = engine::table_rows(
        &state.data_dir,
        &conn,
        RowsQuery {
            database: db,
            schema: p.schema,
            table: p.table,
            limit: p.limit,
            offset: p.offset,
            order_by: p.order_by,
            order_dir: p.order_dir,
            search: p.search,
            filters,
        },
    )
    .await
    .map_err(|e| bad("rows_failed", e))?;
    Ok(Json(page).into_response())
}

#[derive(Debug, Deserialize)]
struct InsertRowInput {
    #[serde(default)]
    database: String,
    #[serde(default)]
    schema: String,
    table: String,
    values: BTreeMap<String, Value>,
}

async fn insert_row(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(input): Json<InsertRowInput>,
) -> Answer {
    let conn = state.find_conn(&id)?;
    writable(&conn)?;
    let db = db_or_default(&conn, input.database);
    engine::insert_row(
        &state.data_dir,
        &conn,
        &db,
        &input.schema,
        &input.table,
        &input.values,
    )
    .await
    .map_err(|e| bad("insert_failed", e))?;
    state
        .host
        .changed(&format!("rows:{id}:{db}:{}", input.table))
        .await;
    Ok(Json(json!({ "ok": true })).into_response())
}

#[derive(Debug, Deserialize)]
struct UpdateRowInput {
    #[serde(default)]
    database: String,
    #[serde(default)]
    schema: String,
    table: String,
    pk: BTreeMap<String, Value>,
    values: BTreeMap<String, Value>,
}

async fn update_row(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(input): Json<UpdateRowInput>,
) -> Answer {
    let conn = state.find_conn(&id)?;
    writable(&conn)?;
    let db = db_or_default(&conn, input.database);
    let affected = engine::update_row(
        &state.data_dir,
        &conn,
        &db,
        &input.schema,
        &input.table,
        &input.pk,
        &input.values,
    )
    .await
    .map_err(|e| bad("update_failed", e))?;
    state
        .host
        .changed(&format!("rows:{id}:{db}:{}", input.table))
        .await;
    Ok(Json(json!({ "ok": true, "rowsAffected": affected })).into_response())
}

#[derive(Debug, Deserialize)]
struct DeleteRowInput {
    #[serde(default)]
    database: String,
    #[serde(default)]
    schema: String,
    table: String,
    pk: BTreeMap<String, Value>,
}

async fn delete_row(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(input): Json<DeleteRowInput>,
) -> Answer {
    let conn = state.find_conn(&id)?;
    writable(&conn)?;
    let db = db_or_default(&conn, input.database);
    let affected = engine::delete_row(
        &state.data_dir,
        &conn,
        &db,
        &input.schema,
        &input.table,
        &input.pk,
    )
    .await
    .map_err(|e| bad("delete_failed", e))?;
    state
        .host
        .changed(&format!("rows:{id}:{db}:{}", input.table))
        .await;
    Ok(Json(json!({ "ok": true, "rowsAffected": affected })).into_response())
}

#[derive(Debug, Deserialize)]
struct DeleteRowsBatchInput {
    #[serde(default)]
    database: String,
    #[serde(default)]
    schema: String,
    table: String,
    pks: Vec<BTreeMap<String, Value>>,
}

async fn delete_rows_batch(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(input): Json<DeleteRowsBatchInput>,
) -> Answer {
    let conn = state.find_conn(&id)?;
    writable(&conn)?;
    let db = db_or_default(&conn, input.database);
    let affected = engine::delete_rows_batch(
        &state.data_dir,
        &conn,
        &db,
        &input.schema,
        &input.table,
        &input.pks,
    )
    .await
    .map_err(|e| bad("delete_failed", e))?;
    state
        .host
        .changed(&format!("rows:{id}:{db}:{}", input.table))
        .await;
    Ok(Json(json!({ "ok": true, "rowsAffected": affected })).into_response())
}

async fn import_rows(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(mut batch): Json<ImportBatch>,
) -> Answer {
    let conn = state.find_conn(&id)?;
    writable(&conn)?;
    batch.database = db_or_default(&conn, batch.database);
    let inserted = import::import_rows(&conn, &batch)
        .await
        .map_err(|e| bad("import_failed", e))?;
    state
        .host
        .changed(&format!("rows:{id}:{}:{}", batch.database, batch.table))
        .await;
    Ok(Json(json!({ "inserted": inserted })).into_response())
}

async fn import_sql(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(mut batch): Json<SqlImportBatch>,
) -> Answer {
    let conn = state.find_conn(&id)?;
    writable(&conn)?;
    batch.database = db_or_default(&conn, batch.database);
    let count = batch.statements.len();
    let res = import::import_sql(&conn, &batch)
        .await
        .map_err(|e| bad("import_sql_failed", e))?;
    let now = unix_now();
    let _ = state.mutate(|s| {
        s.history.insert(
            0,
            QueryHistoryEntry {
                id: make_id("q", now),
                connection_id: conn.id.clone(),
                connection_name: conn.name.clone(),
                database: batch.database.clone(),
                sql: format!(
                    "-- SQL import ({count} statements; {} ok, {} failed)",
                    res.executed, res.failed
                ),
                ok: res.failed == 0,
                elapsed_ms: res.elapsed_ms,
                ran_at: now,
                user: state.who(&headers),
            },
        );
        if s.history.len() > MAX_HISTORY {
            s.history.truncate(MAX_HISTORY);
        }
        Ok(())
    });
    state.host.changed("history").await;
    if res.executed > 0 && !res.rolled_back {
        state
            .host
            .changed(&format!("tables:{id}:{}", batch.database))
            .await;
    }
    Ok(Json(res).into_response())
}

// --- SQL --------------------------------------------------------------------

#[derive(Debug, Deserialize)]
struct QueryInput {
    #[serde(default)]
    database: String,
    sql: String,
}

async fn run_query(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(input): Json<QueryInput>,
) -> Answer {
    let conn = state.find_conn(&id)?;
    let db = db_or_default(&conn, input.database);
    let res = sql::run_script(&conn, &db, &input.sql).await;
    let now = unix_now();
    let elapsed = res.as_ref().map(|r| r.elapsed_ms).unwrap_or(0);
    let _ = state.mutate(|s| {
        s.history.insert(
            0,
            QueryHistoryEntry {
                id: make_id("q", now),
                connection_id: conn.id.clone(),
                connection_name: conn.name.clone(),
                database: db.clone(),
                sql: input.sql.trim().chars().take(4000).collect(),
                ok: res.is_ok(),
                elapsed_ms: elapsed,
                ran_at: now,
                user: state.who(&headers),
            },
        );
        if s.history.len() > MAX_HISTORY {
            s.history.truncate(MAX_HISTORY);
        }
        Ok(())
    });
    state.host.changed("history").await;
    if res.is_ok() && may_write(&input.sql) {
        // Its tables or rows may differ now: open windows read them again.
        state.host.changed(&format!("tables:{id}:{db}")).await;
    }
    let out = res.map_err(|e| bad("query_failed", e))?;
    Ok(Json(out).into_response())
}

/// Whether a script may have changed a database: a word that writes, in
/// any case. A column named like one only costs a window a second read.
fn may_write(sql: &str) -> bool {
    const WORDS: [&str; 19] = [
        "insert", "update", "delete", "replace", "merge", "create", "alter", "drop", "truncate",
        "rename", "grant", "revoke", "copy", "load", "call", "do", "import", "vacuum", "comment",
    ];
    sql.split(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
        .any(|word| WORDS.iter().any(|w| word.eq_ignore_ascii_case(w)))
}

async fn explain(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(input): Json<QueryInput>,
) -> Answer {
    let conn = state.find_conn(&id)?;
    let db = db_or_default(&conn, input.database);
    let plan = sql::explain(&conn, &db, &input.sql)
        .await
        .map_err(|e| bad("explain_failed", e))?;
    Ok(Json(json!({ "plan": plan })).into_response())
}

#[derive(Debug, Deserialize)]
struct ExportParams {
    #[serde(default)]
    database: String,
    #[serde(default)]
    schema: String,
    table: String,
    #[serde(default = "default_csv")]
    format: String,
}

fn default_csv() -> String {
    "csv".into()
}

async fn export_table(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Query(p): Query<ExportParams>,
) -> Answer {
    let conn = state.find_conn(&id)?;
    let db = db_or_default(&conn, p.database);
    let (body, content_type) =
        engine::export_table(&state.data_dir, &conn, &db, &p.schema, &p.table, &p.format)
            .await
            .map_err(|e| bad("export_failed", e))?;
    let ext = match p.format.as_str() {
        "json" => "json",
        "sql" => "sql",
        _ => "csv",
    };
    let safe_name: String = p
        .table
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
        .collect();
    let filename = format!(
        "{}.{ext}",
        if safe_name.is_empty() {
            "export"
        } else {
            &safe_name
        }
    );
    Ok((
        [
            (header::CONTENT_TYPE, content_type.to_string()),
            (
                header::CONTENT_DISPOSITION,
                format!("attachment; filename=\"{filename}\""),
            ),
        ],
        body,
    )
        .into_response())
}

async fn list_history(State(state): State<AppState>) -> Answer {
    Ok(Json(json!({ "items": state.snapshot().history })).into_response())
}

async fn clear_history(State(state): State<AppState>) -> Answer {
    let _ = state.mutate(|s| {
        s.history.clear();
        Ok(())
    });
    state.host.changed("history").await;
    Ok(Json(json!({ "items": [] })).into_response())
}

// --- Users ------------------------------------------------------------------

async fn list_users(State(state): State<AppState>, Path(id): Path<String>) -> Answer {
    let conn = state.find_conn(&id)?;
    let users = admin::list_users(&conn).await.map_err(upstream)?;
    Ok(Json(json!({ "items": users })).into_response())
}

async fn create_user(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(input): Json<UserInput>,
) -> Answer {
    let conn = state.find_conn(&id)?;
    writable(&conn)?;
    admin::create_user(&conn, &input)
        .await
        .map_err(|e| bad("user_failed", e))?;
    state
        .host
        .audit(
            "db.user.create",
            user_id(&headers),
            &input.name,
            "ok",
            &conn.name,
        )
        .await;
    state.host.changed(&format!("users:{id}")).await;
    Ok(Json(json!({ "ok": true })).into_response())
}

async fn update_user(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(input): Json<UserInput>,
) -> Answer {
    let conn = state.find_conn(&id)?;
    writable(&conn)?;
    admin::update_user(&conn, &input)
        .await
        .map_err(|e| bad("user_failed", e))?;
    state
        .host
        .audit(
            "db.user.update",
            user_id(&headers),
            &input.name,
            "ok",
            &conn.name,
        )
        .await;
    state.host.changed(&format!("users:{id}")).await;
    Ok(Json(json!({ "ok": true })).into_response())
}

#[derive(Debug, Deserialize)]
struct UserKey {
    name: String,
    #[serde(default)]
    host: String,
}

async fn drop_user(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Query(key): Query<UserKey>,
) -> Answer {
    let conn = state.find_conn(&id)?;
    writable(&conn)?;
    admin::drop_user(&conn, &key.name, &key.host)
        .await
        .map_err(|e| bad("user_failed", e))?;
    state
        .host
        .audit(
            "db.user.drop",
            user_id(&headers),
            &key.name,
            "ok",
            &conn.name,
        )
        .await;
    state.host.changed(&format!("users:{id}")).await;
    Ok(Json(json!({ "ok": true })).into_response())
}

async fn user_grants(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Query(key): Query<UserKey>,
) -> Answer {
    let conn = state.find_conn(&id)?;
    let grants = admin::grants(&conn, &key.name, &key.host)
        .await
        .map_err(|e| bad("grants_failed", e))?;
    Ok(Json(grants).into_response())
}

#[derive(Debug, Deserialize)]
struct AccessInput {
    name: String,
    #[serde(default)]
    host: String,
    database: String,
    access: Access,
}

async fn set_access(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(input): Json<AccessInput>,
) -> Answer {
    let conn = state.find_conn(&id)?;
    writable(&conn)?;
    admin::set_access(
        &conn,
        &input.name,
        &input.host,
        &input.database,
        input.access,
    )
    .await
    .map_err(|e| bad("access_failed", e))?;
    state
        .host
        .audit(
            "db.user.access",
            user_id(&headers),
            &input.name,
            "ok",
            &format!("{}: {:?} on {}", conn.name, input.access, input.database),
        )
        .await;
    state.host.changed(&format!("users:{id}")).await;
    Ok(Json(json!({ "ok": true })).into_response())
}

// --- Backups ----------------------------------------------------------------

/// Whether a backup, a restore or an import is under way: RAST lets an
/// account's program finish it after its window was closed.
async fn busy() -> Json<Value> {
    Json(json!({ "busy": backup::busy() }))
}

async fn list_backups(State(state): State<AppState>) -> Answer {
    Ok(Json(json!({ "items": backup::list(&state.data_dir) })).into_response())
}

#[derive(Debug, Deserialize)]
struct BackupInput {
    #[serde(default)]
    database: String,
    #[serde(default)]
    what: String,
}

async fn start_backup(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(input): Json<BackupInput>,
) -> Answer {
    let conn = state.find_conn(&id)?;
    let db = db_or_default(&conn, input.database);
    if conn.engine != Engine::Sqlite && db.trim().is_empty() {
        return Err(bad("bad_database", "Choose a database to back up"));
    }
    let made = backup::new_backup(&conn, &db, &input.what, &state.who(&headers), unix_now());
    backup::save_meta(&state.data_dir, &made).map_err(|e| bad("backup_failed", e))?;
    let job = made.clone();
    let task_state = state.clone();
    let uid = user_id(&headers);
    tokio::spawn(async move {
        let done = backup::run_backup(task_state.data_dir.clone(), conn, job).await;
        task_state
            .host
            .audit("db.backup", uid, &done.database, &done.status, &done.error)
            .await;
        task_state.host.changed("backups").await;
    });
    state.host.changed("backups").await;
    Ok(Json(json!({ "backup": made })).into_response())
}

async fn cancel_backup(State(state): State<AppState>, Path(bid): Path<String>) -> Answer {
    let mut found = backup::find(&state.data_dir, &bid).map_err(not_found)?;
    if found.status == "running" {
        found.status = "cancelled".into();
        let _ = backup::save_meta(&state.data_dir, &found);
        backup::cancel(&bid);
    }
    state.host.changed("backups").await;
    Ok(Json(json!({ "ok": true })).into_response())
}

async fn delete_backup(State(state): State<AppState>, Path(bid): Path<String>) -> Answer {
    if restore::reads(&bid) {
        return Err(bad(
            "in_use",
            "A restore is using this backup: stop it first",
        ));
    }
    backup::delete(&state.data_dir, &bid).map_err(|e| bad("delete_failed", e))?;
    state.host.changed("backups").await;
    Ok(Json(json!({ "ok": true })).into_response())
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RestoreInput {
    connection_id: String,
    /// Made when it is not there yet.
    #[serde(default)]
    database: String,
    /// Remove everything in the database first.
    #[serde(default)]
    replace: bool,
    /// Back up what is in the database before it changes.
    #[serde(default)]
    save_first: bool,
}

/// A restore's news: its windows' live events, and RAST's audit log.
#[derive(Clone)]
struct RestoreNews {
    host: HostClient,
    uid: i64,
}

impl restore::Tell for RestoreNews {
    async fn changed(&self, what: &str) {
        self.host.changed(what).await;
    }

    async fn finished(&self, restore: &Restore) {
        let (result, detail) = match restore.status.as_str() {
            "done" => (
                "ok",
                format!(
                    "{} into {} / {}",
                    restore.backup_id, restore.connection_name, restore.database
                ),
            ),
            other => (other, restore.error.clone()),
        };
        self.host
            .audit("db.restore", self.uid, &restore.database, result, &detail)
            .await;
    }
}

/// Start a restore. It goes on by itself ([`restore`]); `GET /restores` and
/// the live event `restores` say how far it is.
async fn restore_backup(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(bid): Path<String>,
    Json(input): Json<RestoreInput>,
) -> Answer {
    let found = backup::find(&state.data_dir, &bid).map_err(not_found)?;
    if found.status != "done" {
        return Err(bad("not_ready", "This backup did not finish"));
    }
    let conn = state.find_conn(&input.connection_id)?;
    writable(&conn)?;
    let database = db_or_default(&conn, input.database);
    if conn.engine != Engine::Sqlite && database.trim().is_empty() {
        return Err(bad("bad_database", "Choose the database to restore into"));
    }
    let now = unix_now();
    let order = restore::Order {
        backup: found,
        conn,
        database,
        replace: input.replace,
        save_first: input.save_first,
        id: make_id("r", now),
        user: state.who(&headers),
        now,
    };
    let news = RestoreNews {
        host: state.host.clone(),
        uid: user_id(&headers),
    };
    let started =
        restore::start(&state.data_dir, order, news).map_err(|e| bad("restore_failed", e))?;
    state.host.changed("restores").await;
    Ok(Json(json!({ "restore": started })).into_response())
}

async fn list_restores(State(state): State<AppState>) -> Answer {
    Ok(Json(json!({ "items": restore::list(&state.data_dir) })).into_response())
}

async fn cancel_restore(State(state): State<AppState>, Path(rid): Path<String>) -> Answer {
    if !restore::cancel(&rid) {
        return Err(not_found("This restore is over".into()));
    }
    state.host.changed("restores").await;
    Ok(Json(json!({ "ok": true })).into_response())
}

async fn forget_restore(State(state): State<AppState>, Path(rid): Path<String>) -> Answer {
    restore::forget(&state.data_dir, &rid).map_err(|e| bad("delete_failed", e))?;
    state.host.changed("restores").await;
    Ok(Json(json!({ "ok": true })).into_response())
}

#[derive(Debug, Deserialize)]
struct SaveInput {
    /// A folder in the person's files.
    dir: String,
}

/// Copy a backup into the person's files.
async fn save_backup(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(bid): Path<String>,
    Json(input): Json<SaveInput>,
) -> Answer {
    let found = backup::find(&state.data_dir, &bid).map_err(not_found)?;
    if found.status != "done" {
        return Err(bad("not_ready", "This backup did not finish"));
    }
    let path = backup::file_path(&state.data_dir, &found);
    if let Some(account) = state.host.account() {
        let saved =
            crate::host::save_home(&account.home, &input.dir, &found.download_name(), &path)
                .await
                .map_err(|e| bad("save_failed", e))?;
        return Ok(Json(json!({ "path": saved })).into_response());
    }
    let size = tokio::fs::metadata(&path)
        .await
        .map_err(|e| bad("save_failed", e.to_string()))?
        .len();
    let uid = user_id(&headers);
    let (upload, name) = state
        .host
        .upload_init(uid, &input.dir, &found.download_name(), size)
        .await
        .map_err(|e| bad("save_failed", e))?;
    let copied = async {
        use tokio::io::AsyncReadExt as _;
        let mut file = tokio::fs::File::open(&path)
            .await
            .map_err(|e| e.to_string())?;
        let mut offset = 0u64;
        let mut buf = vec![0u8; UPLOAD_CHUNK];
        loop {
            let mut filled = 0;
            while filled < buf.len() {
                let n = file
                    .read(&mut buf[filled..])
                    .await
                    .map_err(|e| e.to_string())?;
                if n == 0 {
                    break;
                }
                filled += n;
            }
            if filled == 0 {
                break;
            }
            state
                .host
                .upload_chunk(&upload, offset, &buf[..filled])
                .await?;
            offset += filled as u64;
        }
        state.host.upload_complete(&upload).await
    }
    .await;
    match copied {
        Ok(entry) => {
            let dir = input.dir.trim_end_matches('/');
            Ok(
                Json(json!({ "path": format!("{dir}/{name}"), "entry": entry["entry"] }))
                    .into_response(),
            )
        }
        Err(e) => {
            state.host.upload_cancel(&upload).await;
            Err(bad("save_failed", e))
        }
    }
}

/// Stream a backup to the browser.
async fn download_backup(State(state): State<AppState>, Path(bid): Path<String>) -> Answer {
    let found = backup::find(&state.data_dir, &bid).map_err(not_found)?;
    let file = tokio::fs::File::open(backup::file_path(&state.data_dir, &found))
        .await
        .map_err(|_| not_found("This backup's file is gone".into()))?;
    Ok((
        [
            (header::CONTENT_TYPE, "application/gzip".to_string()),
            (
                header::CONTENT_DISPOSITION,
                format!("attachment; filename=\"{}\"", found.download_name()),
            ),
        ],
        Body::from_stream(file_stream(file)),
    )
        .into_response())
}

fn file_stream(
    file: tokio::fs::File,
) -> impl futures_util::Stream<Item = Result<Vec<u8>, std::io::Error>> {
    futures_util::stream::unfold(Some(file), |file| async move {
        use tokio::io::AsyncReadExt as _;
        let mut file = file?;
        let mut buf = vec![0u8; 256 * 1024];
        match file.read(&mut buf).await {
            Ok(0) => None,
            Ok(n) => {
                buf.truncate(n);
                Some((Ok(buf), Some(file)))
            }
            Err(e) => Some((Err(e), None)),
        }
    })
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ImportBackupInput {
    /// A file in the person's files: .sql, .sql.gz, or for SQLite a
    /// database file (gzipped or not).
    path: String,
    connection_id: String,
    #[serde(default)]
    database: String,
}

/// Bring a dump from the person's files in as a backup, ready to restore.
async fn import_backup(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(input): Json<ImportBackupInput>,
) -> Answer {
    let conn = state.find_conn(&input.connection_id)?;
    let uid = user_id(&headers);
    let db = db_or_default(&conn, input.database);
    let mut made = backup::new_backup(&conn, &db, "all", &state.who(&headers), unix_now());
    made.imported = true;
    made.tool = input.path.rsplit('/').next().unwrap_or("").to_string();
    crate::model::ensure_private_dir(&backup::dir(&state.data_dir))
        .map_err(|e| bad("import_failed", e))?;
    let (first, size) = state
        .host
        .read_range(uid, &input.path, 0, READ_CHUNK)
        .await
        .map_err(|e| bad("import_failed", e))?;
    if let Some(engine) = backup::dump_engine(&first).filter(|found| *found != conn.engine) {
        return Err(bad(
            "other_engine",
            format!(
                "This is a {} dump; {} is {}. Choose a {} connection for it",
                engine.label(),
                conn.name,
                conn.engine.label(),
                engine.label()
            ),
        ));
    }
    if conn.engine == Engine::Sqlite
        && !backup::is_gzip(&first)
        && !first.starts_with(b"SQLite format 3\0")
    {
        return Err(bad("import_failed", "This file is not a SQLite database"));
    }
    backup::save_meta(&state.data_dir, &made).map_err(|e| bad("import_failed", e))?;
    // A big file takes longer than a request may.
    let working = backup::Working::start();
    let (task_state, mut done) = (state.clone(), made.clone());
    tokio::spawn(async move {
        let out = backup::file_path(&task_state.data_dir, &done);
        match copy_dump(&task_state, uid, &input.path, first, size, &out, &done.id).await {
            Ok(()) => {
                done.status = "done".into();
                done.size = std::fs::metadata(&out).map(|m| m.len()).unwrap_or(0);
            }
            Err(e) => {
                let stopped = was_cancelled(&task_state, &done.id);
                done.status = if stopped { "cancelled" } else { "failed" }.into();
                done.error = if stopped { String::new() } else { e };
                let _ = std::fs::remove_file(&out);
            }
        }
        done.finished_at = unix_now();
        let _ = backup::save_meta(&task_state.data_dir, &done);
        task_state.host.changed("backups").await;
        drop(working);
    });
    state.host.changed("backups").await;
    Ok(Json(json!({ "backup": made })).into_response())
}

fn was_cancelled(state: &AppState, id: &str) -> bool {
    backup::find(&state.data_dir, id).is_ok_and(|b| b.status == "cancelled")
}

/// Copy a dump from the person's files, gzipped on the way unless it is.
async fn copy_dump(
    state: &AppState,
    uid: i64,
    path: &str,
    first: Vec<u8>,
    size: u64,
    out: &std::path::Path,
    id: &str,
) -> Result<(), String> {
    let gz = backup::is_gzip(&first);
    let target = out.to_path_buf();
    let (tx, mut rx) = tokio::sync::mpsc::channel::<Vec<u8>>(2);
    let writer = tokio::task::spawn_blocking(move || -> std::io::Result<()> {
        use std::io::Write as _;
        let file = std::fs::File::create(&target)?;
        let mut file = std::io::BufWriter::new(file);
        if gz {
            while let Some(chunk) = rx.blocking_recv() {
                file.write_all(&chunk)?;
            }
            return file.flush();
        }
        let mut w = flate2::write::GzEncoder::new(file, flate2::Compression::new(6));
        while let Some(chunk) = rx.blocking_recv() {
            w.write_all(&chunk)?;
        }
        w.finish()?.flush()
    });
    let mut offset = first.len() as u64;
    let mut sent = tx.send(first).await.is_ok();
    while sent && offset < size {
        if was_cancelled(state, id) {
            return Err("Stopped".into());
        }
        let (chunk, _) = state.host.read_range(uid, path, offset, READ_CHUNK).await?;
        if chunk.is_empty() {
            break;
        }
        offset += chunk.len() as u64;
        // The writer stopped (a full disk): its own error says why.
        sent = tx.send(chunk).await.is_ok();
    }
    drop(tx);
    writer
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| format!("cannot write the backup: {e}"))
}

// --- Admin-shared server databases ------------------------------------------

async fn list_shares(State(state): State<AppState>) -> Answer {
    let items = state.snapshot().shared_grants;
    Ok(Json(json!({ "items": items })).into_response())
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateShareInput {
    connection_id: String,
    database: String,
    username: String,
    #[serde(default)]
    access: String,
}

async fn create_share(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(input): Json<CreateShareInput>,
) -> Answer {
    let _ = state.find_conn(&input.connection_id)?;
    let db = input.database.trim().to_string();
    let user = input.username.trim().to_string();
    if db.is_empty() || user.is_empty() {
        return Err(bad("bad_share", "Choose a database and RAST username"));
    }
    let access = match input.access.trim().to_ascii_lowercase().as_str() {
        "write" => "write".to_string(),
        _ => "read".to_string(),
    };
    let now = unix_now();
    let by = state.who(&headers);
    let grant = state
        .mutate(|store| {
            store.shared_grants.retain(|g| {
                !(g.connection_id == input.connection_id
                    && g.database == db
                    && g.username.eq_ignore_ascii_case(&user))
            });
            let g = SharedDbGrant {
                id: make_id("sh", now),
                connection_id: input.connection_id.clone(),
                database: db.clone(),
                username: user.clone(),
                access: access.clone(),
                granted_by: by.clone(),
                created_at: now,
            };
            store.shared_grants.push(g.clone());
            Ok(g)
        })
        .map_err(|e| bad("save_failed", e))?;
    state
        .host
        .audit(
            "db.share.create",
            user_id(&headers),
            &format!("{}:{db}", input.connection_id),
            "ok",
            &format!("shared {db} with {user} ({access})"),
        )
        .await;
    state.host.changed("shares").await;
    Ok(Json(json!({ "grant": grant })).into_response())
}

async fn delete_share(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(gid): Path<String>,
) -> Answer {
    let removed = state
        .mutate(|store| {
            let before = store.shared_grants.len();
            store.shared_grants.retain(|g| g.id != gid);
            Ok(store.shared_grants.len() < before)
        })
        .map_err(|e| bad("save_failed", e))?;
    if !removed {
        return Err(not_found("Share grant not found".into()));
    }
    state
        .host
        .audit("db.share.delete", user_id(&headers), &gid, "ok", "revoked")
        .await;
    state.host.changed("shares").await;
    Ok(Json(json!({ "ok": true })).into_response())
}

fn header_username(headers: &HeaderMap) -> String {
    headers
        .get("x-rast-user")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .unwrap_or("")
        .to_string()
}

fn resolve_shared(
    state: &AppState,
    headers: &HeaderMap,
    gid: &str,
) -> Result<(SharedDbGrant, Connection), Response> {
    let user = header_username(headers);
    let snap = state.snapshot();
    let grant = snap
        .shared_grants
        .into_iter()
        .find(|g| g.id == gid && g.username.eq_ignore_ascii_case(&user))
        .ok_or_else(|| {
            refuse(
                StatusCode::FORBIDDEN,
                "not_shared",
                "Database is not shared with this account",
            )
        })?;
    let mut conn = snap
        .connections
        .into_iter()
        .find(|c| c.id == grant.connection_id)
        .ok_or_else(|| not_found("Shared connection no longer exists".into()))?;
    if grant.access != "write" {
        conn.read_only = true;
    }
    Ok((grant, conn))
}

async fn shared_list_connections(State(state): State<AppState>, headers: HeaderMap) -> Answer {
    let user = header_username(&headers);
    let snap = state.snapshot();
    let items: Vec<Value> = snap
        .shared_grants
        .iter()
        .filter(|g| g.username.eq_ignore_ascii_case(&user))
        .filter_map(|g| {
            let c = snap.connections.iter().find(|c| c.id == g.connection_id)?;
            Some(json!({
                "id": g.id,
                "name": format!("{} · {}", g.database, c.name),
                "engine": c.engine,
                "host": "shared",
                "port": c.port,
                "username": g.access,
                "hasPassword": false,
                "database": g.database,
                "filePath": "",
                "sslMode": "prefer",
                "sslCa": "",
                "hasSslCert": false,
                "hasSslKey": false,
                "ssh": { "enabled": false, "host": "", "port": 22, "username": "", "auth": "password", "hasPassword": false, "hasPrivateKey": false, "hasPassphrase": false, "hostKey": "" },
                "kind": c.kind,
                "readOnly": c.read_only || g.access != "write",
                "folder": "Shared with me",
                "local": false,
                "createdAt": g.created_at,
            }))
        })
        .collect();
    Ok(Json(json!({ "items": items })).into_response())
}

async fn shared_list_databases(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(gid): Path<String>,
) -> Answer {
    let (grant, _) = resolve_shared(&state, &headers, &gid)?;
    Ok(Json(json!({
        "items": [{ "name": grant.database, "sizeBytes": null, "protected": false }]
    }))
    .into_response())
}

async fn shared_list_tables(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(gid): Path<String>,
) -> Answer {
    let (grant, conn) = resolve_shared(&state, &headers, &gid)?;
    let items = engine::list_tables(&state.data_dir, &conn, &grant.database)
        .await
        .map_err(|e| bad("tables_failed", e))?;
    Ok(Json(json!({ "items": items })).into_response())
}

async fn shared_get_structure(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(gid): Path<String>,
    Query(q): Query<TableQuery>,
) -> Answer {
    let (grant, conn) = resolve_shared(&state, &headers, &gid)?;
    let st = engine::table_structure(&state.data_dir, &conn, &grant.database, &q.schema, &q.table)
        .await
        .map_err(|e| bad("structure_failed", e))?;
    Ok(Json(st).into_response())
}

async fn shared_get_ddl(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(gid): Path<String>,
    Query(q): Query<TableQuery>,
) -> Answer {
    let (grant, conn) = resolve_shared(&state, &headers, &gid)?;
    let ddl = engine::table_ddl(&state.data_dir, &conn, &grant.database, &q.schema, &q.table)
        .await
        .map_err(|e| bad("ddl_failed", e))?;
    Ok(Json(json!({ "ddl": ddl })).into_response())
}

async fn shared_get_rows(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(gid): Path<String>,
    Query(p): Query<RowsParams>,
) -> Answer {
    let (grant, conn) = resolve_shared(&state, &headers, &gid)?;
    let filters: Vec<ColumnFilter> = match p.filters.as_deref().filter(|s| !s.trim().is_empty()) {
        Some(raw) => serde_json::from_str(raw)
            .map_err(|e| bad("bad_filters", format!("Invalid filters: {e}")))?,
        None => Vec::new(),
    };
    let page = engine::table_rows(
        &state.data_dir,
        &conn,
        RowsQuery {
            database: grant.database,
            schema: p.schema,
            table: p.table,
            limit: p.limit,
            offset: p.offset,
            order_by: p.order_by,
            order_dir: p.order_dir,
            search: p.search,
            filters,
        },
    )
    .await
    .map_err(|e| bad("rows_failed", e))?;
    Ok(Json(page).into_response())
}

async fn shared_insert_row(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(gid): Path<String>,
    Json(input): Json<InsertRowInput>,
) -> Answer {
    let (grant, conn) = resolve_shared(&state, &headers, &gid)?;
    writable(&conn)?;
    engine::insert_row(
        &state.data_dir,
        &conn,
        &grant.database,
        &input.schema,
        &input.table,
        &input.values,
    )
    .await
    .map_err(|e| bad("insert_failed", e))?;
    Ok(Json(json!({ "ok": true })).into_response())
}

async fn shared_update_row(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(gid): Path<String>,
    Json(input): Json<UpdateRowInput>,
) -> Answer {
    let (grant, conn) = resolve_shared(&state, &headers, &gid)?;
    writable(&conn)?;
    let affected = engine::update_row(
        &state.data_dir,
        &conn,
        &grant.database,
        &input.schema,
        &input.table,
        &input.pk,
        &input.values,
    )
    .await
    .map_err(|e| bad("update_failed", e))?;
    Ok(Json(json!({ "ok": true, "rowsAffected": affected })).into_response())
}

async fn shared_delete_row(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(gid): Path<String>,
    Json(input): Json<DeleteRowInput>,
) -> Answer {
    let (grant, conn) = resolve_shared(&state, &headers, &gid)?;
    writable(&conn)?;
    let affected = engine::delete_row(
        &state.data_dir,
        &conn,
        &grant.database,
        &input.schema,
        &input.table,
        &input.pk,
    )
    .await
    .map_err(|e| bad("delete_failed", e))?;
    Ok(Json(json!({ "ok": true, "rowsAffected": affected })).into_response())
}

async fn shared_delete_rows_batch(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(gid): Path<String>,
    Json(input): Json<DeleteRowsBatchInput>,
) -> Answer {
    let (grant, conn) = resolve_shared(&state, &headers, &gid)?;
    writable(&conn)?;
    let affected = engine::delete_rows_batch(
        &state.data_dir,
        &conn,
        &grant.database,
        &input.schema,
        &input.table,
        &input.pks,
    )
    .await
    .map_err(|e| bad("delete_failed", e))?;
    Ok(Json(json!({ "ok": true, "rowsAffected": affected })).into_response())
}

async fn shared_run_query(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(gid): Path<String>,
    Json(input): Json<QueryInput>,
) -> Answer {
    let (grant, conn) = resolve_shared(&state, &headers, &gid)?;
    if conn.read_only && may_write(&input.sql) {
        return Err(refuse(
            StatusCode::FORBIDDEN,
            "read_only",
            "This shared database is read-only",
        ));
    }
    let out = sql::run_script(&conn, &grant.database, &input.sql)
        .await
        .map_err(|e| bad("query_failed", e))?;
    Ok(Json(out).into_response())
}

async fn shared_explain(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(gid): Path<String>,
    Json(input): Json<QueryInput>,
) -> Answer {
    let (grant, conn) = resolve_shared(&state, &headers, &gid)?;
    let plan = sql::explain(&conn, &grant.database, &input.sql)
        .await
        .map_err(|e| bad("explain_failed", e))?;
    Ok(Json(json!({ "plan": plan })).into_response())
}

async fn shared_schema_map(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(gid): Path<String>,
    Query(q): Query<DbQuery>,
) -> Answer {
    let (grant, conn) = resolve_shared(&state, &headers, &gid)?;
    let map = meta::schema_map(&conn, &grant.database, &q.schema)
        .await
        .map_err(|e| bad("schema_map_failed", e))?;
    Ok(Json(map).into_response())
}

async fn shared_export_table(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(gid): Path<String>,
    Query(q): Query<ExportParams>,
) -> Answer {
    let (grant, conn) = resolve_shared(&state, &headers, &gid)?;
    let (body, content_type) = engine::export_table(
        &state.data_dir,
        &conn,
        &grant.database,
        &q.schema,
        &q.table,
        &q.format,
    )
    .await
    .map_err(|e| bad("export_failed", e))?;
    let ext = match q.format.as_str() {
        "json" => "json",
        "sql" => "sql",
        _ => "csv",
    };
    let file_name = format!(
        "{}.{ext}",
        q.table
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
            .collect::<String>()
    );
    Ok((
        [
            (header::CONTENT_TYPE, content_type.to_string()),
            (
                header::CONTENT_DISPOSITION,
                format!("attachment; filename=\"{file_name}\""),
            ),
        ],
        body,
    )
        .into_response())
}

#[cfg(test)]
mod tests {
    #[test]
    fn a_databases_own_words_reach_the_window() {
        let answer = super::upstream("You have an error in your SQL syntax".into());
        assert!(answer.status().is_client_error(), "{}", answer.status());
    }

    #[test]
    fn a_script_that_writes_is_told_apart() {
        assert!(super::may_write("insert into t values (1)"));
        assert!(super::may_write("SELECT 1; DROP TABLE t"));
        assert!(super::may_write("create table x(a int)"));
        assert!(!super::may_write(
            "select * from customers where city = 'x'"
        ));
        assert!(!super::may_write("SHOW TABLES"));
        assert!(!super::may_write("select updated_at from t"));
    }
}
