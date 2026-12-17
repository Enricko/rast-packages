//! HTTP routes for RAST DB Studio below `/api/db`.

use std::{
    collections::BTreeMap,
    path::PathBuf,
    sync::{Arc, Mutex},
    time::{SystemTime, UNIX_EPOCH},
};

use axum::{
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
    engine::{self, NewColumnDef, RowsQuery},
    host::HostClient,
    model::{
        make_id, read_store, write_store, Connection, Engine, QueryHistoryEntry, StoreData,
        MAX_CONNECTIONS, MAX_HISTORY,
    },
};

const MAX_BODY: usize = 4 * 1024 * 1024;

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
        Self {
            data_dir,
            token: token.into(),
            host,
            store: Arc::new(Mutex::new(store)),
        }
    }

    fn snapshot(&self) -> StoreData {
        self.store
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone()
    }

    fn find_conn(&self, id: &str) -> Result<Connection, Response> {
        self.snapshot()
            .connections
            .into_iter()
            .find(|c| c.id == id)
            .ok_or_else(|| refuse(StatusCode::NOT_FOUND, "not_found", "Connection not found"))
    }

    fn mutate<T, F>(&self, f: F) -> Result<T, String>
    where
        F: FnOnce(&mut StoreData) -> Result<T, String>,
    {
        let mut guard = self.store.lock().unwrap_or_else(|p| p.into_inner());
        let out = f(&mut guard)?;
        write_store(&self.data_dir, &guard)?;
        Ok(out)
    }
}

pub fn unix_now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

pub fn router(state: AppState) -> Router {
    Router::new()
        .route("/api/db/discover", get(discover))
        .route("/api/db/autoconnect", post(autoconnect))
        .route("/api/db/connections", get(list_connections).post(create_connection))
        .route(
            "/api/db/connections/{id}",
            patch(update_connection).delete(delete_connection),
        )
        .route("/api/db/connections/{id}/test", post(test_connection))
        .route(
            "/api/db/connections/{id}/databases",
            get(list_databases).post(create_database),
        )
        .route(
            "/api/db/connections/{id}/databases/{db}",
            delete(drop_database),
        )
        .route(
            "/api/db/connections/{id}/tables",
            get(list_tables).post(create_table).delete(drop_table),
        )
        .route(
            "/api/db/connections/{id}/tables/truncate",
            post(truncate_table),
        )
        .route("/api/db/connections/{id}/structure", get(get_structure))
        .route(
            "/api/db/connections/{id}/rows",
            get(get_rows)
                .post(insert_row)
                .patch(update_row)
                .delete(delete_row),
        )
        .route("/api/db/connections/{id}/query", post(run_query))
        .route("/api/db/connections/{id}/export", get(export_table))
        .route("/api/db/history", get(list_history).delete(clear_history))
        .layer(DefaultBodyLimit::max(MAX_BODY))
        .layer(middleware::from_fn_with_state(state.clone(), admins_only))
        .with_state(state)
}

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

async fn admins_only(State(state): State<AppState>, request: Request, next: Next) -> Response {
    let headers = request.headers();
    let given = headers
        .get("x-rast-token")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    if state.token.is_empty() || !bool::from(given.as_bytes().ct_eq(state.token.as_bytes())) {
        return refuse(StatusCode::UNAUTHORIZED, "not_rast", "Only RAST may access RAST DB Studio");
    }
    if !is_admin(headers) {
        return refuse(
            StatusCode::FORBIDDEN,
            "admins_only",
            "RAST DB Studio is available to administrators",
        );
    }
    next.run(request).await
}

fn admin_user_id(headers: &HeaderMap) -> Option<i64> {
    headers
        .get("x-rast-user")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| serde_json::from_str::<Value>(s).ok())
        .filter(|u| u["admin"] == true)
        .and_then(|u| u["id"].as_i64())
}

fn is_admin(headers: &HeaderMap) -> bool {
    admin_user_id(headers).is_some()
}

type Answer = Result<Response, Response>;

async fn discover(State(state): State<AppState>) -> Answer {
    let found = engine::discover_local(&state.data_dir).await;
    Ok(Json(found).into_response())
}

async fn autoconnect(State(state): State<AppState>, headers: HeaderMap) -> Answer {
    let Some(user_id) = admin_user_id(&headers) else {
        return Err(refuse(StatusCode::FORBIDDEN, "admins_only", "Administrator required"));
    };
    let ans = state
        .host
        .post_json("/v1/db/local", &json!({ "userId": user_id }))
        .await
        .map_err(|e| refuse(StatusCode::BAD_GATEWAY, "autoconnect_failed", e))?;

    let servers = ans["servers"].as_array().cloned().unwrap_or_default();
    let errors = ans["errors"].clone();
    let now = unix_now();
    let mut added = 0usize;

    state
        .mutate(|store| {
            for srv in servers {
                let Some(id) = srv["id"].as_str() else { continue };
                let engine = match srv["engine"].as_str() {
                    Some("postgres") => Engine::Postgres,
                    Some("mysql") => Engine::Mysql,
                    _ => continue,
                };
                let conn = Connection {
                    id: id.to_string(),
                    name: srv["name"].as_str().unwrap_or("Local Server").to_string(),
                    engine,
                    host: srv["host"].as_str().unwrap_or("127.0.0.1").to_string(),
                    port: srv["port"].as_u64().unwrap_or(engine.default_port() as u64) as u16,
                    username: srv["username"].as_str().unwrap_or("rast_db_studio").to_string(),
                    password: srv["password"].as_str().unwrap_or("").to_string(),
                    database: srv["database"].as_str().unwrap_or("").to_string(),
                    file_path: String::new(),
                    ssl: false,
                    created_at: now,
                };
                if let Some(existing) = store.connections.iter_mut().find(|c| c.id == id) {
                    existing.password = conn.password;
                    existing.host = conn.host;
                    existing.port = conn.port;
                    existing.username = conn.username;
                } else {
                    store.connections.insert(0, conn);
                    added += 1;
                }
            }
            Ok(())
        })
        .map_err(|e| bad("save_failed", e))?;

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

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConnectionInput {
    name: String,
    engine: Engine,
    #[serde(default)]
    host: String,
    #[serde(default)]
    port: u16,
    #[serde(default)]
    username: String,
    #[serde(default)]
    password: String,
    #[serde(default)]
    database: String,
    #[serde(default)]
    file_path: String,
    #[serde(default)]
    ssl: bool,
}

async fn create_connection(
    State(state): State<AppState>,
    Json(input): Json<ConnectionInput>,
) -> Answer {
    let name = input.name.trim().to_string();
    if name.is_empty() || name.len() > 80 {
        return Err(bad("bad_name", "Connection name must be 1–80 characters"));
    }
    let now = unix_now();
    let conn = Connection {
        id: make_id("conn", now),
        name,
        engine: input.engine,
        host: if input.engine == Engine::Sqlite {
            String::new()
        } else if input.host.trim().is_empty() {
            "127.0.0.1".into()
        } else {
            input.host.trim().to_string()
        },
        port: if input.port == 0 {
            input.engine.default_port()
        } else {
            input.port
        },
        username: if input.username.trim().is_empty() {
            input.engine.default_user().into()
        } else {
            input.username.trim().to_string()
        },
        password: input.password,
        database: if input.database.trim().is_empty() {
            input.engine.default_database().into()
        } else {
            input.database.trim().to_string()
        },
        file_path: input.file_path.trim().to_string(),
        ssl: input.ssl,
        created_at: now,
    };
    if conn.engine == Engine::Sqlite && conn.file_path.is_empty() {
        return Err(bad("bad_file", "SQLite requires a file name or path (e.g. app.db)"));
    }
    let added = state
        .mutate(|s| {
            if s.connections.len() >= MAX_CONNECTIONS {
                return Err(format!("At most {MAX_CONNECTIONS} connections are supported"));
            }
            s.connections.push(conn.clone());
            Ok(conn)
        })
        .map_err(|e| bad("save_failed", e))?;
    Ok(Json(json!({ "connection": added.public_view() })).into_response())
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConnectionPatch {
    name: Option<String>,
    host: Option<String>,
    port: Option<u16>,
    username: Option<String>,
    password: Option<String>,
    database: Option<String>,
    file_path: Option<String>,
    ssl: Option<bool>,
}

async fn update_connection(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(patch): Json<ConnectionPatch>,
) -> Answer {
    let updated = state
        .mutate(|s| {
            let conn = s
                .connections
                .iter_mut()
                .find(|c| c.id == id)
                .ok_or_else(|| "Connection not found".to_string())?;
            if let Some(name) = patch.name {
                let t = name.trim();
                if t.is_empty() || t.len() > 80 {
                    return Err("Connection name must be 1–80 characters".into());
                }
                conn.name = t.to_string();
            }
            if let Some(host) = patch.host {
                conn.host = host.trim().to_string();
            }
            if let Some(port) = patch.port {
                conn.port = port;
            }
            if let Some(user) = patch.username {
                conn.username = user.trim().to_string();
            }
            if let Some(pw) = patch.password {
                if !pw.is_empty() {
                    conn.password = pw;
                }
            }
            if let Some(db) = patch.database {
                conn.database = db.trim().to_string();
            }
            if let Some(fp) = patch.file_path {
                conn.file_path = fp.trim().to_string();
            }
            if let Some(ssl) = patch.ssl {
                conn.ssl = ssl;
            }
            Ok(conn.clone())
        })
        .map_err(|e| bad("update_failed", e))?;
    Ok(Json(json!({ "connection": updated.public_view() })).into_response())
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
        .map_err(|e| refuse(StatusCode::NOT_FOUND, "not_found", e))?;
    Ok(Json(json!({ "ok": true })).into_response())
}

async fn test_connection(State(state): State<AppState>, Path(id): Path<String>) -> Answer {
    let conn = state.find_conn(&id)?;
    let res = engine::test_connection(&state.data_dir, &conn)
        .await
        .map_err(|e| refuse(StatusCode::BAD_GATEWAY, "connect_failed", e))?;
    Ok(Json(res).into_response())
}

async fn list_databases(State(state): State<AppState>, Path(id): Path<String>) -> Answer {
    let conn = state.find_conn(&id)?;
    let items = engine::list_databases(&state.data_dir, &conn)
        .await
        .map_err(|e| refuse(StatusCode::BAD_GATEWAY, "db_error", e))?;
    Ok(Json(json!({ "items": items })).into_response())
}

#[derive(Debug, Deserialize)]
struct CreateDbInput {
    name: String,
}

async fn create_database(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(input): Json<CreateDbInput>,
) -> Answer {
    let conn = state.find_conn(&id)?;
    engine::create_database(&conn, &input.name)
        .await
        .map_err(|e| bad("create_db_failed", e))?;
    let items = engine::list_databases(&state.data_dir, &conn)
        .await
        .map_err(|e| refuse(StatusCode::BAD_GATEWAY, "db_error", e))?;
    Ok(Json(json!({ "items": items })).into_response())
}

async fn drop_database(
    State(state): State<AppState>,
    Path((id, db)): Path<(String, String)>,
) -> Answer {
    let conn = state.find_conn(&id)?;
    engine::drop_database(&conn, &db)
        .await
        .map_err(|e| bad("drop_db_failed", e))?;
    let items = engine::list_databases(&state.data_dir, &conn)
        .await
        .map_err(|e| refuse(StatusCode::BAD_GATEWAY, "db_error", e))?;
    Ok(Json(json!({ "items": items })).into_response())
}

#[derive(Debug, Deserialize)]
struct DbQuery {
    #[serde(default)]
    database: String,
}

async fn list_tables(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Query(q): Query<DbQuery>,
) -> Answer {
    let conn = state.find_conn(&id)?;
    let db = if q.database.is_empty() {
        conn.database.clone()
    } else {
        q.database
    };
    let items = engine::list_tables(&state.data_dir, &conn, &db)
        .await
        .map_err(|e| refuse(StatusCode::BAD_GATEWAY, "db_error", e))?;
    Ok(Json(json!({ "items": items })).into_response())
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
    let db = if input.database.is_empty() {
        conn.database.clone()
    } else {
        input.database
    };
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
    Ok(Json(json!({ "ok": true, "sql": sql })).into_response())
}

async fn drop_table(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Query(q): Query<TableQuery>,
) -> Answer {
    let conn = state.find_conn(&id)?;
    let db = if q.database.is_empty() {
        conn.database.clone()
    } else {
        q.database
    };
    engine::drop_table(&state.data_dir, &conn, &db, &q.schema, &q.table)
        .await
        .map_err(|e| bad("drop_table_failed", e))?;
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
    let db = if input.database.is_empty() {
        conn.database.clone()
    } else {
        input.database
    };
    engine::truncate_table(&state.data_dir, &conn, &db, &input.schema, &input.table)
        .await
        .map_err(|e| bad("truncate_table_failed", e))?;
    Ok(Json(json!({ "ok": true })).into_response())
}

async fn get_structure(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Query(q): Query<TableQuery>,
) -> Answer {
    let conn = state.find_conn(&id)?;
    let db = if q.database.is_empty() {
        conn.database.clone()
    } else {
        q.database
    };
    let st = engine::table_structure(&state.data_dir, &conn, &db, &q.schema, &q.table)
        .await
        .map_err(|e| bad("structure_failed", e))?;
    Ok(Json(st).into_response())
}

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
    let db = if p.database.is_empty() {
        conn.database.clone()
    } else {
        p.database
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
    let db = if input.database.is_empty() {
        conn.database.clone()
    } else {
        input.database
    };
    engine::insert_row(&state.data_dir, &conn, &db, &input.schema, &input.table, &input.values)
        .await
        .map_err(|e| bad("insert_failed", e))?;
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
    let db = if input.database.is_empty() {
        conn.database.clone()
    } else {
        input.database
    };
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
    let db = if input.database.is_empty() {
        conn.database.clone()
    } else {
        input.database
    };
    let affected =
        engine::delete_row(&state.data_dir, &conn, &db, &input.schema, &input.table, &input.pk)
            .await
            .map_err(|e| bad("delete_failed", e))?;
    Ok(Json(json!({ "ok": true, "rowsAffected": affected })).into_response())
}

#[derive(Debug, Deserialize)]
struct QueryInput {
    #[serde(default)]
    database: String,
    sql: String,
}

async fn run_query(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(input): Json<QueryInput>,
) -> Answer {
    let conn = state.find_conn(&id)?;
    let db = if input.database.is_empty() {
        conn.database.clone()
    } else {
        input.database
    };
    let res = engine::run_query(&state.data_dir, &conn, &db, &input.sql).await;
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
            },
        );
        if s.history.len() > MAX_HISTORY {
            s.history.truncate(MAX_HISTORY);
        }
        Ok(())
    });
    let out = res.map_err(|e| bad("query_failed", e))?;
    Ok(Json(out).into_response())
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
    let db = if p.database.is_empty() {
        conn.database.clone()
    } else {
        p.database
    };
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
    let filename = format!("{}.{ext}", if safe_name.is_empty() { "export" } else { &safe_name });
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
    Ok(Json(json!({ "items": [] })).into_response())
}
