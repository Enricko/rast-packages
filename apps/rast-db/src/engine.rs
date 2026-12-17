//! Pure-Rust SQLx database engine for PostgreSQL, MySQL/MariaDB, and SQLite.

use std::{
    collections::BTreeMap,
    path::Path,
    time::{Duration, Instant},
};

use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sqlx::{
    mysql::{MySqlConnectOptions, MySqlPoolOptions, MySqlRow, MySqlSslMode},
    postgres::{PgConnectOptions, PgPoolOptions, PgRow, PgSslMode},
    sqlite::{SqliteConnectOptions, SqlitePoolOptions, SqliteRow},
    AssertSqlSafe, Column as _, MySqlPool, PgPool, Row as _, SqlitePool, TypeInfo as _, ValueRef as _,
};
use tokio::net::TcpStream;

use crate::model::{
    is_protected_db, quote_mysql, quote_pg, resolve_sqlite_path, sqlite_dir, validate_db_name,
    validate_ident, Connection, Engine,
};

const CONNECT_TIMEOUT: Duration = Duration::from_secs(8);
const MAX_QUERY_ROWS: usize = 1000;
const MAX_EXPORT_ROWS: usize = 10_000;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Discovery {
    pub postgres_listening: bool,
    pub mysql_listening: bool,
    pub sqlite_files: Vec<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TestResult {
    pub ok: bool,
    pub version: String,
    pub elapsed_ms: u64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DatabaseInfo {
    pub name: String,
    pub size_bytes: Option<i64>,
    pub protected: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TableInfo {
    pub schema: String,
    pub name: String,
    pub kind: String,
    pub row_count: Option<i64>,
    pub size_bytes: Option<i64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ColumnInfo {
    pub name: String,
    pub data_type: String,
    pub nullable: bool,
    pub default_value: Option<String>,
    pub primary_key: bool,
    pub extra: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexInfo {
    pub name: String,
    pub unique: bool,
    pub definition: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ForeignKeyInfo {
    pub name: String,
    pub column: String,
    pub ref_table: String,
    pub ref_column: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TableStructure {
    pub schema: String,
    pub table: String,
    pub columns: Vec<ColumnInfo>,
    pub indexes: Vec<IndexInfo>,
    pub foreign_keys: Vec<ForeignKeyInfo>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RowsPage {
    pub columns: Vec<String>,
    pub primary_keys: Vec<String>,
    pub rows: Vec<Map<String, Value>>,
    pub total: i64,
    pub limit: i64,
    pub offset: i64,
    pub elapsed_ms: u64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QueryResult {
    pub columns: Vec<String>,
    pub rows: Vec<Vec<Value>>,
    pub row_count: usize,
    pub truncated: bool,
    pub rows_affected: Option<u64>,
    pub elapsed_ms: u64,
}

pub async fn discover_local(data_dir: &Path) -> Discovery {
    let pg = tokio::time::timeout(
        Duration::from_millis(250),
        TcpStream::connect(("127.0.0.1", 5432)),
    )
    .await
    .is_ok_and(|r| r.is_ok());

    let my = tokio::time::timeout(
        Duration::from_millis(250),
        TcpStream::connect(("127.0.0.1", 3306)),
    )
    .await
    .is_ok_and(|r| r.is_ok());

    let mut sqlite_files = Vec::new();
    let sdir = sqlite_dir(data_dir);
    if let Ok(entries) = std::fs::read_dir(&sdir) {
        for entry in entries.flatten() {
            if let Some(name) = entry.file_name().to_str() {
                if name.ends_with(".db") || name.ends_with(".sqlite") || name.ends_with(".sqlite3")
                {
                    sqlite_files.push(name.to_string());
                }
            }
        }
    }
    sqlite_files.sort();

    Discovery {
        postgres_listening: pg,
        mysql_listening: my,
        sqlite_files,
    }
}

async fn pg_pool(conn: &Connection, database: Option<&str>) -> Result<PgPool, String> {
    let db = database
        .filter(|s| !s.trim().is_empty())
        .or_else(|| (!conn.database.trim().is_empty()).then_some(conn.database.as_str()))
        .unwrap_or("postgres");
    let host = if conn.host.trim().is_empty() {
        "127.0.0.1"
    } else {
        conn.host.trim()
    };
    let port = if conn.port == 0 { 5432 } else { conn.port };
    let user = if conn.username.trim().is_empty() {
        "postgres"
    } else {
        conn.username.trim()
    };
    let mut opts = PgConnectOptions::new()
        .host(host)
        .port(port)
        .username(user)
        .database(db)
        .ssl_mode(if conn.ssl {
            PgSslMode::Require
        } else {
            PgSslMode::Prefer
        });
    if !conn.password.is_empty() {
        opts = opts.password(&conn.password);
    }
    PgPoolOptions::new()
        .max_connections(2)
        .acquire_timeout(CONNECT_TIMEOUT)
        .connect_with(opts)
        .await
        .map_err(|e| format!("PostgreSQL connection failed: {e}"))
}

async fn mysql_pool(conn: &Connection, database: Option<&str>) -> Result<MySqlPool, String> {
    let host = if conn.host.trim().is_empty() {
        "127.0.0.1"
    } else {
        conn.host.trim()
    };
    let port = if conn.port == 0 { 3306 } else { conn.port };
    let user = if conn.username.trim().is_empty() {
        "root"
    } else {
        conn.username.trim()
    };
    let mut opts = MySqlConnectOptions::new()
        .host(host)
        .port(port)
        .username(user)
        .ssl_mode(if conn.ssl {
            MySqlSslMode::Required
        } else {
            MySqlSslMode::Preferred
        });
    if !conn.password.is_empty() {
        opts = opts.password(&conn.password);
    }
    let db = database
        .filter(|s| !s.trim().is_empty())
        .or_else(|| (!conn.database.trim().is_empty()).then_some(conn.database.as_str()));
    if let Some(db) = db {
        opts = opts.database(db);
    }
    MySqlPoolOptions::new()
        .max_connections(2)
        .acquire_timeout(CONNECT_TIMEOUT)
        .connect_with(opts)
        .await
        .map_err(|e| format!("MySQL connection failed: {e}"))
}

async fn sqlite_pool(data_dir: &Path, conn: &Connection) -> Result<SqlitePool, String> {
    let path = resolve_sqlite_path(data_dir, &conn.file_path)?;
    let opts = SqliteConnectOptions::new()
        .filename(&path)
        .create_if_missing(true);
    SqlitePoolOptions::new()
        .max_connections(2)
        .acquire_timeout(CONNECT_TIMEOUT)
        .connect_with(opts)
        .await
        .map_err(|e| format!("SQLite open failed: {e}"))
}

pub async fn test_connection(data_dir: &Path, conn: &Connection) -> Result<TestResult, String> {
    let started = Instant::now();
    let version = match conn.engine {
        Engine::Postgres => {
            let pool = pg_pool(conn, None).await?;
            let ver: String = sqlx::query_scalar("SELECT version()")
                .fetch_one(&pool)
                .await
                .map_err(|e| e.to_string())?;
            pool.close().await;
            ver.split(',').next().unwrap_or(&ver).trim().to_string()
        }
        Engine::Mysql => {
            let pool = mysql_pool(conn, None).await?;
            let ver: String = sqlx::query_scalar("SELECT VERSION()")
                .fetch_one(&pool)
                .await
                .map_err(|e| e.to_string())?;
            pool.close().await;
            format!("MySQL / MariaDB {ver}")
        }
        Engine::Sqlite => {
            let pool = sqlite_pool(data_dir, conn).await?;
            let ver: String = sqlx::query_scalar("SELECT sqlite_version()")
                .fetch_one(&pool)
                .await
                .map_err(|e| e.to_string())?;
            pool.close().await;
            format!("SQLite {ver}")
        }
    };
    Ok(TestResult {
        ok: true,
        version,
        elapsed_ms: started.elapsed().as_millis() as u64,
    })
}

pub async fn list_databases(data_dir: &Path, conn: &Connection) -> Result<Vec<DatabaseInfo>, String> {
    match conn.engine {
        Engine::Postgres => {
            let pool = pg_pool(conn, None).await?;
            let rows = sqlx::query(
                "SELECT datname, pg_database_size(datname)::bigint AS sz \
                 FROM pg_database WHERE datistemplate = false ORDER BY datname",
            )
            .fetch_all(&pool)
            .await
            .map_err(|e| e.to_string())?;
            pool.close().await;
            Ok(rows
                .into_iter()
                .map(|r| {
                    let name: String = r.try_get("datname").unwrap_or_default();
                    let size: Option<i64> = r.try_get("sz").ok();
                    let protected = is_protected_db(Engine::Postgres, &name);
                    DatabaseInfo {
                        name,
                        size_bytes: size,
                        protected,
                    }
                })
                .collect())
        }
        Engine::Mysql => {
            let pool = mysql_pool(conn, None).await?;
            let rows = sqlx::query(
                "SELECT s.SCHEMA_NAME AS db_name, \
                 CAST(COALESCE(SUM(t.DATA_LENGTH + t.INDEX_LENGTH), 0) AS SIGNED) AS sz \
                 FROM information_schema.SCHEMATA s \
                 LEFT JOIN information_schema.TABLES t ON t.TABLE_SCHEMA = s.SCHEMA_NAME \
                 GROUP BY s.SCHEMA_NAME ORDER BY s.SCHEMA_NAME",
            )
            .fetch_all(&pool)
            .await
            .map_err(|e| e.to_string())?;
            pool.close().await;
            Ok(rows
                .into_iter()
                .map(|r| {
                    let name: String = r.try_get("db_name").unwrap_or_default();
                    let size: Option<i64> = r.try_get("sz").ok();
                    let protected = is_protected_db(Engine::Mysql, &name);
                    DatabaseInfo {
                        name,
                        size_bytes: size,
                        protected,
                    }
                })
                .collect())
        }
        Engine::Sqlite => {
            let path = resolve_sqlite_path(data_dir, &conn.file_path)?;
            let pool = sqlite_pool(data_dir, conn).await?;
            pool.close().await;
            let size = std::fs::metadata(&path).ok().map(|m| m.len() as i64);
            Ok(vec![DatabaseInfo {
                name: "main".into(),
                size_bytes: size,
                protected: true,
            }])
        }
    }
}

pub async fn create_database(conn: &Connection, name: &str) -> Result<(), String> {
    let clean = validate_db_name(name)?;
    match conn.engine {
        Engine::Postgres => {
            let pool = pg_pool(conn, None).await?;
            let sql = format!("CREATE DATABASE {}", quote_pg(&clean));
            sqlx::query(AssertSqlSafe(sql))
                .execute(&pool)
                .await
                .map_err(|e| e.to_string())?;
            pool.close().await;
            Ok(())
        }
        Engine::Mysql => {
            let pool = mysql_pool(conn, None).await?;
            let sql = format!(
                "CREATE DATABASE {} CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci",
                quote_mysql(&clean)
            );
            sqlx::query(AssertSqlSafe(sql))
                .execute(&pool)
                .await
                .map_err(|e| e.to_string())?;
            pool.close().await;
            Ok(())
        }
        Engine::Sqlite => Err("SQLite uses one database per file; add a new SQLite connection instead.".into()),
    }
}

pub async fn drop_database(conn: &Connection, name: &str) -> Result<(), String> {
    let clean = validate_db_name(name)?;
    if is_protected_db(conn.engine, &clean) {
        return Err(format!("Cannot drop protected system database \"{clean}\""));
    }
    match conn.engine {
        Engine::Postgres => {
            let pool = pg_pool(conn, Some("postgres")).await?;
            let sql = format!("DROP DATABASE {}", quote_pg(&clean));
            sqlx::query(AssertSqlSafe(sql))
                .execute(&pool)
                .await
                .map_err(|e| e.to_string())?;
            pool.close().await;
            Ok(())
        }
        Engine::Mysql => {
            let pool = mysql_pool(conn, None).await?;
            let sql = format!("DROP DATABASE {}", quote_mysql(&clean));
            sqlx::query(AssertSqlSafe(sql))
                .execute(&pool)
                .await
                .map_err(|e| e.to_string())?;
            pool.close().await;
            Ok(())
        }
        Engine::Sqlite => Err("Cannot drop SQLite main database".into()),
    }
}

pub async fn list_tables(
    data_dir: &Path,
    conn: &Connection,
    database: &str,
) -> Result<Vec<TableInfo>, String> {
    match conn.engine {
        Engine::Postgres => {
            let pool = pg_pool(conn, Some(database)).await?;
            let rows = sqlx::query(
                "SELECT n.nspname AS schema_name, c.relname AS table_name, \
                 CASE c.relkind WHEN 'v' THEN 'view' WHEN 'm' THEN 'view' ELSE 'table' END AS kind, \
                 GREATEST(c.reltuples::bigint, 0) AS row_est, \
                 pg_total_relation_size(c.oid)::bigint AS sz \
                 FROM pg_class c \
                 JOIN pg_namespace n ON n.oid = c.relnamespace \
                 WHERE c.relkind IN ('r', 'p', 'v', 'm') \
                   AND n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast') \
                 ORDER BY CASE WHEN n.nspname = 'public' THEN 0 ELSE 1 END, n.nspname, c.relname",
            )
            .fetch_all(&pool)
            .await
            .map_err(|e| e.to_string())?;
            pool.close().await;
            Ok(rows
                .into_iter()
                .map(|r| TableInfo {
                    schema: r.try_get("schema_name").unwrap_or_else(|_| "public".into()),
                    name: r.try_get("table_name").unwrap_or_default(),
                    kind: r.try_get("kind").unwrap_or_else(|_| "table".into()),
                    row_count: r.try_get("row_est").ok(),
                    size_bytes: r.try_get("sz").ok(),
                })
                .collect())
        }
        Engine::Mysql => {
            let db = validate_ident(database, "database")?;
            let pool = mysql_pool(conn, Some(&db)).await?;
            let rows = sqlx::query(
                "SELECT TABLE_NAME AS table_name, \
                 CASE TABLE_TYPE WHEN 'VIEW' THEN 'view' ELSE 'table' END AS kind, \
                 CAST(COALESCE(TABLE_ROWS, 0) AS SIGNED) AS row_est, \
                 CAST(COALESCE(DATA_LENGTH + INDEX_LENGTH, 0) AS SIGNED) AS sz \
                 FROM information_schema.TABLES \
                 WHERE TABLE_SCHEMA = ? \
                 ORDER BY TABLE_NAME",
            )
            .bind(&db)
            .fetch_all(&pool)
            .await
            .map_err(|e| e.to_string())?;
            pool.close().await;
            Ok(rows
                .into_iter()
                .map(|r| TableInfo {
                    schema: db.clone(),
                    name: r.try_get("table_name").unwrap_or_default(),
                    kind: r.try_get("kind").unwrap_or_else(|_| "table".into()),
                    row_count: r.try_get("row_est").ok(),
                    size_bytes: r.try_get("sz").ok(),
                })
                .collect())
        }
        Engine::Sqlite => {
            let pool = sqlite_pool(data_dir, conn).await?;
            let rows = sqlx::query(
                "SELECT name, type FROM sqlite_master \
                 WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' \
                 ORDER BY name",
            )
            .fetch_all(&pool)
            .await
            .map_err(|e| e.to_string())?;
            let mut out = Vec::new();
            for r in rows {
                let name: String = r.try_get("name").unwrap_or_default();
                let kind: String = r.try_get("type").unwrap_or_else(|_| "table".into());
                let count_sql = format!("SELECT COUNT(*) FROM {}", quote_pg(&name));
                let row_count: Option<i64> = sqlx::query_scalar(AssertSqlSafe(count_sql)).fetch_one(&pool).await.ok();
                out.push(TableInfo {
                    schema: "main".into(),
                    name,
                    kind,
                    row_count,
                    size_bytes: None,
                });
            }
            pool.close().await;
            Ok(out)
        }
    }
}

pub async fn table_structure(
    data_dir: &Path,
    conn: &Connection,
    database: &str,
    schema: &str,
    table: &str,
) -> Result<TableStructure, String> {
    let table = validate_ident(table, "table")?;
    match conn.engine {
        Engine::Postgres => {
            let schema = if schema.trim().is_empty() {
                "public".to_string()
            } else {
                validate_ident(schema, "schema")?
            };
            let pool = pg_pool(conn, Some(database)).await?;
            let pks: Vec<String> = sqlx::query_scalar(
                "SELECT kcu.column_name \
                 FROM information_schema.table_constraints tc \
                 JOIN information_schema.key_column_usage kcu \
                   ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema \
                 WHERE tc.constraint_type = 'PRIMARY KEY' AND tc.table_schema = $1 AND tc.table_name = $2",
            )
            .bind(&schema)
            .bind(&table)
            .fetch_all(&pool)
            .await
            .unwrap_or_default();

            let col_rows = sqlx::query(
                "SELECT column_name, udt_name, data_type, is_nullable, column_default \
                 FROM information_schema.columns \
                 WHERE table_schema = $1 AND table_name = $2 \
                 ORDER BY ordinal_position",
            )
            .bind(&schema)
            .bind(&table)
            .fetch_all(&pool)
            .await
            .map_err(|e| e.to_string())?;

            let columns: Vec<ColumnInfo> = col_rows
                .into_iter()
                .map(|r| {
                    let name: String = r.try_get("column_name").unwrap_or_default();
                    let udt: String = r.try_get("udt_name").unwrap_or_default();
                    let dt: String = r.try_get("data_type").unwrap_or_default();
                    let nullable: String = r.try_get("is_nullable").unwrap_or_default();
                    let default_value: Option<String> = r.try_get("column_default").ok();
                    let primary_key = pks.contains(&name);
                    ColumnInfo {
                        name,
                        data_type: if dt == "USER-DEFINED" { udt } else { dt },
                        nullable: nullable == "YES",
                        default_value,
                        primary_key,
                        extra: String::new(),
                    }
                })
                .collect();

            let idx_rows = sqlx::query(
                "SELECT indexname, indexdef FROM pg_indexes \
                 WHERE schemaname = $1 AND tablename = $2 ORDER BY indexname",
            )
            .bind(&schema)
            .bind(&table)
            .fetch_all(&pool)
            .await
            .unwrap_or_default();

            let indexes = idx_rows
                .into_iter()
                .map(|r| {
                    let name: String = r.try_get("indexname").unwrap_or_default();
                    let definition: String = r.try_get("indexdef").unwrap_or_default();
                    let unique = definition.to_ascii_uppercase().contains("UNIQUE INDEX");
                    IndexInfo {
                        name,
                        unique,
                        definition,
                    }
                })
                .collect();

            let fk_rows = sqlx::query(
                "SELECT tc.constraint_name, kcu.column_name, ccu.table_name AS ref_table, ccu.column_name AS ref_col \
                 FROM information_schema.table_constraints tc \
                 JOIN information_schema.key_column_usage kcu \
                   ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema \
                 JOIN information_schema.constraint_column_usage ccu \
                   ON ccu.constraint_name = tc.constraint_name AND ccu.table_schema = tc.table_schema \
                 WHERE tc.constraint_type = 'FOREIGN KEY' AND tc.table_schema = $1 AND tc.table_name = $2",
            )
            .bind(&schema)
            .bind(&table)
            .fetch_all(&pool)
            .await
            .unwrap_or_default();

            let foreign_keys = fk_rows
                .into_iter()
                .map(|r| ForeignKeyInfo {
                    name: r.try_get("constraint_name").unwrap_or_default(),
                    column: r.try_get("column_name").unwrap_or_default(),
                    ref_table: r.try_get("ref_table").unwrap_or_default(),
                    ref_column: r.try_get("ref_col").unwrap_or_default(),
                })
                .collect();

            pool.close().await;
            Ok(TableStructure {
                schema,
                table,
                columns,
                indexes,
                foreign_keys,
            })
        }
        Engine::Mysql => {
            let db = validate_ident(database, "database")?;
            let pool = mysql_pool(conn, Some(&db)).await?;
            let col_rows = sqlx::query(
                "SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT, COLUMN_KEY, EXTRA \
                 FROM information_schema.COLUMNS \
                 WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? \
                 ORDER BY ORDINAL_POSITION",
            )
            .bind(&db)
            .bind(&table)
            .fetch_all(&pool)
            .await
            .map_err(|e| e.to_string())?;

            let columns = col_rows
                .into_iter()
                .map(|r| {
                    let key: String = r.try_get("COLUMN_KEY").unwrap_or_default();
                    let nullable: String = r.try_get("IS_NULLABLE").unwrap_or_default();
                    ColumnInfo {
                        name: r.try_get("COLUMN_NAME").unwrap_or_default(),
                        data_type: r.try_get("COLUMN_TYPE").unwrap_or_default(),
                        nullable: nullable == "YES",
                        default_value: r.try_get("COLUMN_DEFAULT").ok(),
                        primary_key: key == "PRI",
                        extra: r.try_get("EXTRA").unwrap_or_default(),
                    }
                })
                .collect();

            let idx_rows = sqlx::query(
                "SELECT INDEX_NAME, NON_UNIQUE, GROUP_CONCAT(COLUMN_NAME ORDER BY SEQ_IN_INDEX SEPARATOR ', ') AS cols \
                 FROM information_schema.STATISTICS \
                 WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? \
                 GROUP BY INDEX_NAME, NON_UNIQUE ORDER BY INDEX_NAME",
            )
            .bind(&db)
            .bind(&table)
            .fetch_all(&pool)
            .await
            .unwrap_or_default();

            let indexes = idx_rows
                .into_iter()
                .map(|r| {
                    let name: String = r.try_get("INDEX_NAME").unwrap_or_default();
                    let non_unique: i64 = r.try_get("NON_UNIQUE").unwrap_or(1);
                    let cols: String = r.try_get("cols").unwrap_or_default();
                    IndexInfo {
                        name,
                        unique: non_unique == 0,
                        definition: format!("({cols})"),
                    }
                })
                .collect();

            let fk_rows = sqlx::query(
                "SELECT CONSTRAINT_NAME, COLUMN_NAME, REFERENCED_TABLE_NAME, REFERENCED_COLUMN_NAME \
                 FROM information_schema.KEY_COLUMN_USAGE \
                 WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND REFERENCED_TABLE_NAME IS NOT NULL",
            )
            .bind(&db)
            .bind(&table)
            .fetch_all(&pool)
            .await
            .unwrap_or_default();

            let foreign_keys = fk_rows
                .into_iter()
                .map(|r| ForeignKeyInfo {
                    name: r.try_get("CONSTRAINT_NAME").unwrap_or_default(),
                    column: r.try_get("COLUMN_NAME").unwrap_or_default(),
                    ref_table: r.try_get("REFERENCED_TABLE_NAME").unwrap_or_default(),
                    ref_column: r.try_get("REFERENCED_COLUMN_NAME").unwrap_or_default(),
                })
                .collect();

            pool.close().await;
            Ok(TableStructure {
                schema: db,
                table,
                columns,
                indexes,
                foreign_keys,
            })
        }
        Engine::Sqlite => {
            let pool = sqlite_pool(data_dir, conn).await?;
            let pragma_cols = format!("PRAGMA table_info({})", quote_pg(&table));
            let col_rows = sqlx::query(AssertSqlSafe(pragma_cols))
                .fetch_all(&pool)
                .await
                .map_err(|e| e.to_string())?;
            let columns = col_rows
                .into_iter()
                .map(|r| {
                    let notnull: i64 = r.try_get("notnull").unwrap_or(0);
                    let pk: i64 = r.try_get("pk").unwrap_or(0);
                    ColumnInfo {
                        name: r.try_get("name").unwrap_or_default(),
                        data_type: r.try_get("type").unwrap_or_default(),
                        nullable: notnull == 0,
                        default_value: r.try_get("dflt_value").ok(),
                        primary_key: pk > 0,
                        extra: String::new(),
                    }
                })
                .collect();

            let idx_rows = sqlx::query(
                "SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ?",
            )
            .bind(&table)
            .fetch_all(&pool)
            .await
            .unwrap_or_default();
            let indexes = idx_rows
                .into_iter()
                .map(|r| {
                    let name: String = r.try_get("name").unwrap_or_default();
                    let def: String = r.try_get::<Option<String>, _>("sql").ok().flatten().unwrap_or_default();
                    let unique = def.to_ascii_uppercase().contains("UNIQUE");
                    IndexInfo {
                        name,
                        unique,
                        definition: def,
                    }
                })
                .collect();

            let fk_sql = format!("PRAGMA foreign_key_list({})", quote_pg(&table));
            let fk_rows = sqlx::query(AssertSqlSafe(fk_sql)).fetch_all(&pool).await.unwrap_or_default();
            let foreign_keys = fk_rows
                .into_iter()
                .enumerate()
                .map(|(i, r)| ForeignKeyInfo {
                    name: format!("fk_{i}"),
                    column: r.try_get("from").unwrap_or_default(),
                    ref_table: r.try_get("table").unwrap_or_default(),
                    ref_column: r.try_get("to").unwrap_or_default(),
                })
                .collect();

            pool.close().await;
            Ok(TableStructure {
                schema: "main".into(),
                table,
                columns,
                indexes,
                foreign_keys,
            })
        }
    }
}

pub struct RowsQuery {
    pub database: String,
    pub schema: String,
    pub table: String,
    pub limit: i64,
    pub offset: i64,
    pub order_by: Option<String>,
    pub order_dir: String,
    pub search: Option<String>,
}

pub async fn table_rows(
    data_dir: &Path,
    conn: &Connection,
    q: RowsQuery,
) -> Result<RowsPage, String> {
    let started = Instant::now();
    let structure = table_structure(data_dir, conn, &q.database, &q.schema, &q.table).await?;
    let col_names: Vec<String> = structure.columns.iter().map(|c| c.name.clone()).collect();
    let pks: Vec<String> = structure
        .columns
        .iter()
        .filter(|c| c.primary_key)
        .map(|c| c.name.clone())
        .collect();
    let limit = q.limit.clamp(1, 500);
    let offset = q.offset.max(0);
    let dir = if q.order_dir.eq_ignore_ascii_case("desc") {
        "DESC"
    } else {
        "ASC"
    };
    let order_col = q
        .order_by
        .as_deref()
        .filter(|c| col_names.iter().any(|known| known == c));
    let search = q.search.as_deref().map(str::trim).filter(|s| !s.is_empty());

    match conn.engine {
        Engine::Postgres => {
            let pool = pg_pool(conn, Some(&q.database)).await?;
            let fq = format!("{}.{}", quote_pg(&structure.schema), quote_pg(&structure.table));
            // Cast every non-primitive column cleanly to text so NUMERIC/ENUM/ARRAY/INET never fail binary decode.
            let select_cols = structure
                .columns
                .iter()
                .map(|c| format!("{}::text AS {}", quote_pg(&c.name), quote_pg(&c.name)))
                .collect::<Vec<_>>()
                .join(", ");
            let select_expr = if select_cols.is_empty() {
                "*".to_string()
            } else {
                select_cols
            };

            let (where_sql, like_param) = if let Some(term) = search {
                if col_names.is_empty() {
                    (String::new(), None)
                } else {
                    let clauses = col_names
                        .iter()
                        .map(|c| format!("COALESCE({}::text, '') ILIKE $1", quote_pg(c)))
                        .collect::<Vec<_>>()
                        .join(" OR ");
                    (format!(" WHERE ({clauses})"), Some(format!("%{term}%")))
                }
            } else {
                (String::new(), None)
            };

            let order_sql = order_col
                .map(|c| format!(" ORDER BY {} {dir}", quote_pg(c)))
                .unwrap_or_default();

            let total: i64 = if let Some(ref like) = like_param {
                let count_sql = format!("SELECT COUNT(*)::bigint FROM {fq}{where_sql}");
                sqlx::query_scalar(AssertSqlSafe(count_sql))
                    .bind(like)
                    .fetch_one(&pool)
                    .await
                    .unwrap_or(0)
            } else {
                let count_sql = format!("SELECT COUNT(*)::bigint FROM {fq}");
                sqlx::query_scalar(AssertSqlSafe(count_sql))
                    .fetch_one(&pool)
                    .await
                    .unwrap_or(0)
            };

            let data_rows = if let Some(ref like) = like_param {
                let sql = format!("SELECT {select_expr} FROM {fq}{where_sql}{order_sql} LIMIT $2 OFFSET $3");
                sqlx::query(AssertSqlSafe(sql))
                    .bind(like)
                    .bind(limit)
                    .bind(offset)
                    .fetch_all(&pool)
                    .await
                    .map_err(|e| e.to_string())?
            } else {
                let sql = format!("SELECT {select_expr} FROM {fq}{order_sql} LIMIT $1 OFFSET $2");
                sqlx::query(AssertSqlSafe(sql))
                    .bind(limit)
                    .bind(offset)
                    .fetch_all(&pool)
                    .await
                    .map_err(|e| e.to_string())?
            };

            let rows = data_rows
                .iter()
                .map(|r| {
                    let mut map = Map::new();
                    for col in &col_names {
                        let v: Option<String> = r.try_get(col.as_str()).ok().flatten();
                        map.insert(col.clone(), v.map(Value::String).unwrap_or(Value::Null));
                    }
                    map
                })
                .collect();
            pool.close().await;
            Ok(RowsPage {
                columns: col_names,
                primary_keys: pks,
                rows,
                total,
                limit,
                offset,
                elapsed_ms: started.elapsed().as_millis() as u64,
            })
        }
        Engine::Mysql => {
            let pool = mysql_pool(conn, Some(&q.database)).await?;
            let fq = format!("{}.{}", quote_mysql(&structure.schema), quote_mysql(&structure.table));
            let select_cols = structure
                .columns
                .iter()
                .map(|c| format!("CAST({} AS CHAR) AS {}", quote_mysql(&c.name), quote_mysql(&c.name)))
                .collect::<Vec<_>>()
                .join(", ");
            let select_expr = if select_cols.is_empty() {
                "*".to_string()
            } else {
                select_cols
            };

            let (where_sql, like_param) = if let Some(term) = search {
                if col_names.is_empty() {
                    (String::new(), None)
                } else {
                    let clauses = col_names
                        .iter()
                        .map(|c| format!("COALESCE(CAST({} AS CHAR), '') LIKE ?", quote_mysql(c)))
                        .collect::<Vec<_>>()
                        .join(" OR ");
                    (format!(" WHERE ({clauses})"), Some(format!("%{term}%")))
                }
            } else {
                (String::new(), None)
            };

            let order_sql = order_col
                .map(|c| format!(" ORDER BY {} {dir}", quote_mysql(c)))
                .unwrap_or_default();

            let total: i64 = if let Some(ref like) = like_param {
                let count_sql = format!("SELECT COUNT(*) FROM {fq}{where_sql}");
                let mut cq = sqlx::query_scalar::<_, i64>(AssertSqlSafe(count_sql));
                for _ in &col_names {
                    cq = cq.bind(like);
                }
                cq.fetch_one(&pool).await.unwrap_or(0)
            } else {
                let count_sql = format!("SELECT COUNT(*) FROM {fq}");
                sqlx::query_scalar(AssertSqlSafe(count_sql))
                    .fetch_one(&pool)
                    .await
                    .unwrap_or(0)
            };

            let sql = format!("SELECT {select_expr} FROM {fq}{where_sql}{order_sql} LIMIT ? OFFSET ?");
            let mut dq = sqlx::query(AssertSqlSafe(sql));
            if let Some(ref like) = like_param {
                for _ in &col_names {
                    dq = dq.bind(like);
                }
            }
            let data_rows = dq
                .bind(limit)
                .bind(offset)
                .fetch_all(&pool)
                .await
                .map_err(|e| e.to_string())?;

            let rows = data_rows
                .iter()
                .map(|r| {
                    let mut map = Map::new();
                    for col in &col_names {
                        let v: Option<String> = r.try_get(col.as_str()).ok().flatten();
                        map.insert(col.clone(), v.map(Value::String).unwrap_or(Value::Null));
                    }
                    map
                })
                .collect();
            pool.close().await;
            Ok(RowsPage {
                columns: col_names,
                primary_keys: pks,
                rows,
                total,
                limit,
                offset,
                elapsed_ms: started.elapsed().as_millis() as u64,
            })
        }
        Engine::Sqlite => {
            let pool = sqlite_pool(data_dir, conn).await?;
            let fq = quote_pg(&structure.table);
            let select_cols = structure
                .columns
                .iter()
                .map(|c| format!("CAST({} AS TEXT) AS {}", quote_pg(&c.name), quote_pg(&c.name)))
                .collect::<Vec<_>>()
                .join(", ");
            let select_expr = if select_cols.is_empty() {
                "*".to_string()
            } else {
                select_cols
            };

            let (where_sql, like_param) = if let Some(term) = search {
                if col_names.is_empty() {
                    (String::new(), None)
                } else {
                    let clauses = col_names
                        .iter()
                        .map(|c| format!("COALESCE(CAST({} AS TEXT), '') LIKE ?", quote_pg(c)))
                        .collect::<Vec<_>>()
                        .join(" OR ");
                    (format!(" WHERE ({clauses})"), Some(format!("%{term}%")))
                }
            } else {
                (String::new(), None)
            };

            let order_sql = order_col
                .map(|c| format!(" ORDER BY {} {dir}", quote_pg(c)))
                .unwrap_or_default();

            let total: i64 = if let Some(ref like) = like_param {
                let count_sql = format!("SELECT COUNT(*) FROM {fq}{where_sql}");
                let mut cq = sqlx::query_scalar::<_, i64>(AssertSqlSafe(count_sql));
                for _ in &col_names {
                    cq = cq.bind(like);
                }
                cq.fetch_one(&pool).await.unwrap_or(0)
            } else {
                let count_sql = format!("SELECT COUNT(*) FROM {fq}");
                sqlx::query_scalar(AssertSqlSafe(count_sql))
                    .fetch_one(&pool)
                    .await
                    .unwrap_or(0)
            };

            let sql = format!("SELECT {select_expr} FROM {fq}{where_sql}{order_sql} LIMIT ? OFFSET ?");
            let mut dq = sqlx::query(AssertSqlSafe(sql));
            if let Some(ref like) = like_param {
                for _ in &col_names {
                    dq = dq.bind(like);
                }
            }
            let data_rows = dq
                .bind(limit)
                .bind(offset)
                .fetch_all(&pool)
                .await
                .map_err(|e| e.to_string())?;

            let rows = data_rows
                .iter()
                .map(|r| {
                    let mut map = Map::new();
                    for col in &col_names {
                        let v: Option<String> = r.try_get(col.as_str()).ok().flatten();
                        map.insert(col.clone(), v.map(Value::String).unwrap_or(Value::Null));
                    }
                    map
                })
                .collect();
            pool.close().await;
            Ok(RowsPage {
                columns: col_names,
                primary_keys: pks,
                rows,
                total,
                limit,
                offset,
                elapsed_ms: started.elapsed().as_millis() as u64,
            })
        }
    }
}

fn value_to_opt_string(v: &Value) -> Option<String> {
    match v {
        Value::Null => None,
        Value::String(s) => Some(s.clone()),
        Value::Bool(b) => Some(b.to_string()),
        Value::Number(n) => Some(n.to_string()),
        other => Some(other.to_string()),
    }
}

pub async fn insert_row(
    data_dir: &Path,
    conn: &Connection,
    database: &str,
    schema: &str,
    table: &str,
    values: &BTreeMap<String, Value>,
) -> Result<(), String> {
    let structure = table_structure(data_dir, conn, database, schema, table).await?;
    let valid_cols: Vec<(&String, &Value)> = values
        .iter()
        .filter(|(k, _)| structure.columns.iter().any(|c| &c.name == *k))
        .collect();
    if valid_cols.is_empty() {
        return Err("Provide at least one valid column value to insert".into());
    }
    match conn.engine {
        Engine::Postgres => {
            let pool = pg_pool(conn, Some(database)).await?;
            let fq = format!("{}.{}", quote_pg(&structure.schema), quote_pg(&structure.table));
            let cols = valid_cols
                .iter()
                .map(|(k, _)| quote_pg(k))
                .collect::<Vec<_>>()
                .join(", ");
            let placeholders = valid_cols
                .iter()
                .enumerate()
                .map(|(i, (k, _))| {
                    let dt = structure
                        .columns
                        .iter()
                        .find(|c| &c.name == *k)
                        .map(|c| c.data_type.as_str())
                        .unwrap_or("text");
                    // Cast from text into column's target type when PG needs explicit typing.
                    if matches!(dt, "integer" | "bigint" | "smallint" | "boolean" | "numeric" | "real" | "double precision" | "json" | "jsonb" | "uuid" | "date" | "timestamp without time zone" | "timestamp with time zone") {
                        format!("(${}::text)::{}", i + 1, dt)
                    } else {
                        format!("${}", i + 1)
                    }
                })
                .collect::<Vec<_>>()
                .join(", ");
            let sql = format!("INSERT INTO {fq} ({cols}) VALUES ({placeholders})");
            let mut q = sqlx::query(AssertSqlSafe(sql));
            for (_, v) in &valid_cols {
                q = q.bind(value_to_opt_string(v));
            }
            q.execute(&pool).await.map_err(|e| e.to_string())?;
            pool.close().await;
            Ok(())
        }
        Engine::Mysql => {
            let pool = mysql_pool(conn, Some(database)).await?;
            let fq = format!("{}.{}", quote_mysql(&structure.schema), quote_mysql(&structure.table));
            let cols = valid_cols
                .iter()
                .map(|(k, _)| quote_mysql(k))
                .collect::<Vec<_>>()
                .join(", ");
            let placeholders = vec!["?"; valid_cols.len()].join(", ");
            let sql = format!("INSERT INTO {fq} ({cols}) VALUES ({placeholders})");
            let mut q = sqlx::query(AssertSqlSafe(sql));
            for (_, v) in &valid_cols {
                q = q.bind(value_to_opt_string(v));
            }
            q.execute(&pool).await.map_err(|e| e.to_string())?;
            pool.close().await;
            Ok(())
        }
        Engine::Sqlite => {
            let pool = sqlite_pool(data_dir, conn).await?;
            let fq = quote_pg(&structure.table);
            let cols = valid_cols
                .iter()
                .map(|(k, _)| quote_pg(k))
                .collect::<Vec<_>>()
                .join(", ");
            let placeholders = vec!["?"; valid_cols.len()].join(", ");
            let sql = format!("INSERT INTO {fq} ({cols}) VALUES ({placeholders})");
            let mut q = sqlx::query(AssertSqlSafe(sql));
            for (_, v) in &valid_cols {
                q = q.bind(value_to_opt_string(v));
            }
            q.execute(&pool).await.map_err(|e| e.to_string())?;
            pool.close().await;
            Ok(())
        }
    }
}

pub async fn update_row(
    data_dir: &Path,
    conn: &Connection,
    database: &str,
    schema: &str,
    table: &str,
    pk: &BTreeMap<String, Value>,
    values: &BTreeMap<String, Value>,
) -> Result<u64, String> {
    let structure = table_structure(data_dir, conn, database, schema, table).await?;
    let valid_pk: Vec<(&String, &Value)> = pk
        .iter()
        .filter(|(k, _)| structure.columns.iter().any(|c| &c.name == *k))
        .collect();
    if valid_pk.is_empty() {
        return Err("Primary key values are required to update a row".into());
    }
    let valid_vals: Vec<(&String, &Value)> = values
        .iter()
        .filter(|(k, _)| structure.columns.iter().any(|c| &c.name == *k))
        .collect();
    if valid_vals.is_empty() {
        return Err("Provide at least one column to update".into());
    }
    match conn.engine {
        Engine::Postgres => {
            let pool = pg_pool(conn, Some(database)).await?;
            let fq = format!("{}.{}", quote_pg(&structure.schema), quote_pg(&structure.table));
            let mut idx = 1usize;
            let sets = valid_vals
                .iter()
                .map(|(k, _)| {
                    let dt = structure
                        .columns
                        .iter()
                        .find(|c| &c.name == *k)
                        .map(|c| c.data_type.as_str())
                        .unwrap_or("text");
                    let expr = if matches!(dt, "integer" | "bigint" | "smallint" | "boolean" | "numeric" | "real" | "double precision" | "json" | "jsonb" | "uuid" | "date" | "timestamp without time zone" | "timestamp with time zone") {
                        format!("{} = (${idx}::text)::{dt}", quote_pg(k))
                    } else {
                        format!("{} = ${idx}", quote_pg(k))
                    };
                    idx += 1;
                    expr
                })
                .collect::<Vec<_>>()
                .join(", ");
            let wheres = valid_pk
                .iter()
                .map(|(k, _)| {
                    let expr = format!("{}::text = ${idx}", quote_pg(k));
                    idx += 1;
                    expr
                })
                .collect::<Vec<_>>()
                .join(" AND ");
            let sql = format!("UPDATE {fq} SET {sets} WHERE {wheres}");
            let mut q = sqlx::query(AssertSqlSafe(sql));
            for (_, v) in &valid_vals {
                q = q.bind(value_to_opt_string(v));
            }
            for (_, v) in &valid_pk {
                q = q.bind(value_to_opt_string(v));
            }
            let res = q.execute(&pool).await.map_err(|e| e.to_string())?;
            pool.close().await;
            Ok(res.rows_affected())
        }
        Engine::Mysql => {
            let pool = mysql_pool(conn, Some(database)).await?;
            let fq = format!("{}.{}", quote_mysql(&structure.schema), quote_mysql(&structure.table));
            let sets = valid_vals
                .iter()
                .map(|(k, _)| format!("{} = ?", quote_mysql(k)))
                .collect::<Vec<_>>()
                .join(", ");
            let wheres = valid_pk
                .iter()
                .map(|(k, _)| format!("CAST({} AS CHAR) = ?", quote_mysql(k)))
                .collect::<Vec<_>>()
                .join(" AND ");
            let sql = format!("UPDATE {fq} SET {sets} WHERE {wheres} LIMIT 1");
            let mut q = sqlx::query(AssertSqlSafe(sql));
            for (_, v) in &valid_vals {
                q = q.bind(value_to_opt_string(v));
            }
            for (_, v) in &valid_pk {
                q = q.bind(value_to_opt_string(v));
            }
            let res = q.execute(&pool).await.map_err(|e| e.to_string())?;
            pool.close().await;
            Ok(res.rows_affected())
        }
        Engine::Sqlite => {
            let pool = sqlite_pool(data_dir, conn).await?;
            let fq = quote_pg(&structure.table);
            let sets = valid_vals
                .iter()
                .map(|(k, _)| format!("{} = ?", quote_pg(k)))
                .collect::<Vec<_>>()
                .join(", ");
            let wheres = valid_pk
                .iter()
                .map(|(k, _)| format!("CAST({} AS TEXT) = ?", quote_pg(k)))
                .collect::<Vec<_>>()
                .join(" AND ");
            let sql = format!("UPDATE {fq} SET {sets} WHERE {wheres}");
            let mut q = sqlx::query(AssertSqlSafe(sql));
            for (_, v) in &valid_vals {
                q = q.bind(value_to_opt_string(v));
            }
            for (_, v) in &valid_pk {
                q = q.bind(value_to_opt_string(v));
            }
            let res = q.execute(&pool).await.map_err(|e| e.to_string())?;
            pool.close().await;
            Ok(res.rows_affected())
        }
    }
}

pub async fn delete_row(
    data_dir: &Path,
    conn: &Connection,
    database: &str,
    schema: &str,
    table: &str,
    pk: &BTreeMap<String, Value>,
) -> Result<u64, String> {
    let structure = table_structure(data_dir, conn, database, schema, table).await?;
    let valid_pk: Vec<(&String, &Value)> = pk
        .iter()
        .filter(|(k, _)| structure.columns.iter().any(|c| &c.name == *k))
        .collect();
    if valid_pk.is_empty() {
        return Err("Primary key values are required to delete a row".into());
    }
    match conn.engine {
        Engine::Postgres => {
            let pool = pg_pool(conn, Some(database)).await?;
            let fq = format!("{}.{}", quote_pg(&structure.schema), quote_pg(&structure.table));
            let wheres = valid_pk
                .iter()
                .enumerate()
                .map(|(i, (k, _))| format!("{}::text = ${}", quote_pg(k), i + 1))
                .collect::<Vec<_>>()
                .join(" AND ");
            let sql = format!("DELETE FROM {fq} WHERE {wheres}");
            let mut q = sqlx::query(AssertSqlSafe(sql));
            for (_, v) in &valid_pk {
                q = q.bind(value_to_opt_string(v));
            }
            let res = q.execute(&pool).await.map_err(|e| e.to_string())?;
            pool.close().await;
            Ok(res.rows_affected())
        }
        Engine::Mysql => {
            let pool = mysql_pool(conn, Some(database)).await?;
            let fq = format!("{}.{}", quote_mysql(&structure.schema), quote_mysql(&structure.table));
            let wheres = valid_pk
                .iter()
                .map(|(k, _)| format!("CAST({} AS CHAR) = ?", quote_mysql(k)))
                .collect::<Vec<_>>()
                .join(" AND ");
            let sql = format!("DELETE FROM {fq} WHERE {wheres} LIMIT 1");
            let mut q = sqlx::query(AssertSqlSafe(sql));
            for (_, v) in &valid_pk {
                q = q.bind(value_to_opt_string(v));
            }
            let res = q.execute(&pool).await.map_err(|e| e.to_string())?;
            pool.close().await;
            Ok(res.rows_affected())
        }
        Engine::Sqlite => {
            let pool = sqlite_pool(data_dir, conn).await?;
            let fq = quote_pg(&structure.table);
            let wheres = valid_pk
                .iter()
                .map(|(k, _)| format!("CAST({} AS TEXT) = ?", quote_pg(k)))
                .collect::<Vec<_>>()
                .join(" AND ");
            let sql = format!("DELETE FROM {fq} WHERE {wheres}");
            let mut q = sqlx::query(AssertSqlSafe(sql));
            for (_, v) in &valid_pk {
                q = q.bind(value_to_opt_string(v));
            }
            let res = q.execute(&pool).await.map_err(|e| e.to_string())?;
            pool.close().await;
            Ok(res.rows_affected())
        }
    }
}

fn decode_pg_cell(row: &PgRow, i: usize) -> Value {
    let raw = match row.try_get_raw(i) {
        Ok(r) => r,
        Err(_) => return Value::Null,
    };
    if raw.is_null() {
        return Value::Null;
    }
    // Simple query protocol (raw_sql) returns UTF-8 text for every PG type!
    if let Ok(text) = raw.as_str() {
        return Value::String(text.to_string());
    }
    let tn = row.columns()[i].type_info().name();
    match tn {
        "BOOL" => row.try_get::<bool, _>(i).map(Value::Bool).unwrap_or(Value::Null),
        "INT2" => row.try_get::<i16, _>(i).map(|v| json!(v)).unwrap_or(Value::Null),
        "INT4" => row.try_get::<i32, _>(i).map(|v| json!(v)).unwrap_or(Value::Null),
        "INT8" => row.try_get::<i64, _>(i).map(|v| json!(v)).unwrap_or(Value::Null),
        "FLOAT4" => row.try_get::<f32, _>(i).map(|v| json!(v)).unwrap_or(Value::Null),
        "FLOAT8" => row.try_get::<f64, _>(i).map(|v| json!(v)).unwrap_or(Value::Null),
        "JSON" | "JSONB" => row.try_get::<Value, _>(i).unwrap_or(Value::Null),
        "UUID" => row.try_get::<uuid::Uuid, _>(i).map(|u| Value::String(u.to_string())).unwrap_or(Value::Null),
        "TIMESTAMPTZ" => row.try_get::<chrono::DateTime<chrono::Utc>, _>(i).map(|t| Value::String(t.to_rfc3339())).unwrap_or(Value::Null),
        "TIMESTAMP" => row.try_get::<chrono::NaiveDateTime, _>(i).map(|t| Value::String(t.to_string())).unwrap_or(Value::Null),
        "DATE" => row.try_get::<chrono::NaiveDate, _>(i).map(|t| Value::String(t.to_string())).unwrap_or(Value::Null),
        "TIME" => row.try_get::<chrono::NaiveTime, _>(i).map(|t| Value::String(t.to_string())).unwrap_or(Value::Null),
        "BYTEA" => row.try_get::<Vec<u8>, _>(i).map(|b| Value::String(format!("\\x{}", hex_bytes(&b)))).unwrap_or(Value::Null),
        _ => row
            .try_get::<String, _>(i)
            .map(Value::String)
            .unwrap_or_else(|_| Value::String(format!("<{tn}>"))),
    }
}

fn decode_mysql_cell(row: &MySqlRow, i: usize) -> Value {
    let raw = match row.try_get_raw(i) {
        Ok(r) => r,
        Err(_) => return Value::Null,
    };
    if raw.is_null() {
        return Value::Null;
    }
    if let Ok(v) = row.try_get::<String, _>(i) {
        return Value::String(v);
    }
    if let Ok(v) = row.try_get::<i64, _>(i) {
        return json!(v);
    }
    if let Ok(v) = row.try_get::<u64, _>(i) {
        return json!(v);
    }
    if let Ok(v) = row.try_get::<f64, _>(i) {
        return json!(v);
    }
    if let Ok(v) = row.try_get::<bool, _>(i) {
        return Value::Bool(v);
    }
    if let Ok(b) = row.try_get::<Vec<u8>, _>(i) {
        return match String::from_utf8(b.clone()) {
            Ok(s) => Value::String(s),
            Err(_) => Value::String(format!("0x{}", hex_bytes(&b))),
        };
    }
    Value::String(format!("<{}>", row.columns()[i].type_info().name()))
}

fn decode_sqlite_cell(row: &SqliteRow, i: usize) -> Value {
    let raw = match row.try_get_raw(i) {
        Ok(r) => r,
        Err(_) => return Value::Null,
    };
    if raw.is_null() {
        return Value::Null;
    }
    if let Ok(v) = row.try_get::<i64, _>(i) {
        return json!(v);
    }
    if let Ok(v) = row.try_get::<f64, _>(i) {
        return json!(v);
    }
    if let Ok(v) = row.try_get::<String, _>(i) {
        return Value::String(v);
    }
    if let Ok(b) = row.try_get::<Vec<u8>, _>(i) {
        return Value::String(format!("0x{}", hex_bytes(&b)));
    }
    Value::Null
}

fn hex_bytes(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len().min(64) * 2);
    for b in bytes.iter().take(64) {
        out.push_str(&format!("{b:02x}"));
    }
    if bytes.len() > 64 {
        out.push_str("…");
    }
    out
}

fn looks_like_select(sql: &str) -> bool {
    let first = sql
        .trim_start()
        .trim_start_matches('(')
        .split_whitespace()
        .next()
        .unwrap_or("")
        .to_ascii_uppercase();
    matches!(
        first.as_str(),
        "SELECT" | "WITH" | "SHOW" | "EXPLAIN" | "DESCRIBE" | "DESC" | "PRAGMA" | "TABLE" | "VALUES"
    ) || sql.to_ascii_uppercase().contains(" RETURNING ")
}

pub async fn run_query(
    data_dir: &Path,
    conn: &Connection,
    database: &str,
    sql: &str,
) -> Result<QueryResult, String> {
    let trimmed = sql.trim();
    if trimmed.is_empty() {
        return Err("Write a SQL query first".into());
    }
    let started = Instant::now();
    let returns_rows = looks_like_select(trimmed);

    match conn.engine {
        Engine::Postgres => {
            let pool = pg_pool(conn, Some(database)).await?;
            if returns_rows {
                let raw_rows = sqlx::raw_sql(AssertSqlSafe(trimmed.to_string()))
                    .fetch_all(&pool)
                    .await
                    .map_err(|e| e.to_string())?;
                pool.close().await;
                let columns: Vec<String> = raw_rows
                    .first()
                    .map(|r| r.columns().iter().map(|c| c.name().to_string()).collect())
                    .unwrap_or_default();
                let truncated = raw_rows.len() > MAX_QUERY_ROWS;
                let rows: Vec<Vec<Value>> = raw_rows
                    .iter()
                    .take(MAX_QUERY_ROWS)
                    .map(|r| (0..columns.len()).map(|i| decode_pg_cell(r, i)).collect())
                    .collect();
                let row_count = rows.len();
                Ok(QueryResult {
                    columns,
                    rows,
                    row_count,
                    truncated,
                    rows_affected: None,
                    elapsed_ms: started.elapsed().as_millis() as u64,
                })
            } else {
                let res = sqlx::raw_sql(AssertSqlSafe(trimmed.to_string()))
                    .execute(&pool)
                    .await
                    .map_err(|e| e.to_string())?;
                pool.close().await;
                Ok(QueryResult {
                    columns: Vec::new(),
                    rows: Vec::new(),
                    row_count: 0,
                    truncated: false,
                    rows_affected: Some(res.rows_affected()),
                    elapsed_ms: started.elapsed().as_millis() as u64,
                })
            }
        }
        Engine::Mysql => {
            let pool = mysql_pool(conn, Some(database)).await?;
            if returns_rows {
                let raw_rows = sqlx::raw_sql(AssertSqlSafe(trimmed.to_string()))
                    .fetch_all(&pool)
                    .await
                    .map_err(|e| e.to_string())?;
                pool.close().await;
                let columns: Vec<String> = raw_rows
                    .first()
                    .map(|r| r.columns().iter().map(|c| c.name().to_string()).collect())
                    .unwrap_or_default();
                let truncated = raw_rows.len() > MAX_QUERY_ROWS;
                let rows: Vec<Vec<Value>> = raw_rows
                    .iter()
                    .take(MAX_QUERY_ROWS)
                    .map(|r| (0..columns.len()).map(|i| decode_mysql_cell(r, i)).collect())
                    .collect();
                let row_count = rows.len();
                Ok(QueryResult {
                    columns,
                    rows,
                    row_count,
                    truncated,
                    rows_affected: None,
                    elapsed_ms: started.elapsed().as_millis() as u64,
                })
            } else {
                let res = sqlx::raw_sql(AssertSqlSafe(trimmed.to_string()))
                    .execute(&pool)
                    .await
                    .map_err(|e| e.to_string())?;
                pool.close().await;
                Ok(QueryResult {
                    columns: Vec::new(),
                    rows: Vec::new(),
                    row_count: 0,
                    truncated: false,
                    rows_affected: Some(res.rows_affected()),
                    elapsed_ms: started.elapsed().as_millis() as u64,
                })
            }
        }
        Engine::Sqlite => {
            let pool = sqlite_pool(data_dir, conn).await?;
            if returns_rows {
                let raw_rows = sqlx::raw_sql(AssertSqlSafe(trimmed.to_string()))
                    .fetch_all(&pool)
                    .await
                    .map_err(|e| e.to_string())?;
                pool.close().await;
                let columns: Vec<String> = raw_rows
                    .first()
                    .map(|r| r.columns().iter().map(|c| c.name().to_string()).collect())
                    .unwrap_or_default();
                let truncated = raw_rows.len() > MAX_QUERY_ROWS;
                let rows: Vec<Vec<Value>> = raw_rows
                    .iter()
                    .take(MAX_QUERY_ROWS)
                    .map(|r| (0..columns.len()).map(|i| decode_sqlite_cell(r, i)).collect())
                    .collect();
                let row_count = rows.len();
                Ok(QueryResult {
                    columns,
                    rows,
                    row_count,
                    truncated,
                    rows_affected: None,
                    elapsed_ms: started.elapsed().as_millis() as u64,
                })
            } else {
                let res = sqlx::raw_sql(AssertSqlSafe(trimmed.to_string()))
                    .execute(&pool)
                    .await
                    .map_err(|e| e.to_string())?;
                pool.close().await;
                Ok(QueryResult {
                    columns: Vec::new(),
                    rows: Vec::new(),
                    row_count: 0,
                    truncated: false,
                    rows_affected: Some(res.rows_affected()),
                    elapsed_ms: started.elapsed().as_millis() as u64,
                })
            }
        }
    }
}

pub async fn export_table(
    data_dir: &Path,
    conn: &Connection,
    database: &str,
    schema: &str,
    table: &str,
    format: &str,
) -> Result<(String, &'static str), String> {
    let page = table_rows(
        data_dir,
        conn,
        RowsQuery {
            database: database.to_string(),
            schema: schema.to_string(),
            table: table.to_string(),
            limit: MAX_EXPORT_ROWS as i64,
            offset: 0,
            order_by: None,
            order_dir: "asc".into(),
            search: None,
        },
    )
    .await?;

    match format {
        "json" => {
            let body = serde_json::to_string_pretty(&page.rows).map_err(|e| e.to_string())?;
            Ok((body, "application/json; charset=utf-8"))
        }
        "sql" => {
            let mut out = String::new();
            let q = match conn.engine {
                Engine::Mysql => quote_mysql,
                _ => quote_pg,
            };
            let table_ref = if conn.engine == Engine::Postgres && !schema.is_empty() {
                format!("{}.{}", q(schema), q(table))
            } else {
                q(table)
            };
            let cols = page.columns.iter().map(|c| q(c)).collect::<Vec<_>>().join(", ");
            for row in &page.rows {
                let vals = page
                    .columns
                    .iter()
                    .map(|c| match row.get(c) {
                        None | Some(Value::Null) => "NULL".to_string(),
                        Some(Value::String(s)) => format!("'{}'", s.replace('\'', "''")),
                        Some(Value::Bool(b)) => b.to_string(),
                        Some(Value::Number(n)) => n.to_string(),
                        Some(other) => format!("'{}'", other.to_string().replace('\'', "''")),
                    })
                    .collect::<Vec<_>>()
                    .join(", ");
                out.push_str(&format!("INSERT INTO {table_ref} ({cols}) VALUES ({vals});\n"));
            }
            Ok((out, "text/sql; charset=utf-8"))
        }
        _ => {
            let mut out = String::new();
            out.push_str(
                &page
                    .columns
                    .iter()
                    .map(|c| csv_escape(c))
                    .collect::<Vec<_>>()
                    .join(","),
            );
            out.push('\n');
            for row in &page.rows {
                let line = page
                    .columns
                    .iter()
                    .map(|c| match row.get(c) {
                        None | Some(Value::Null) => String::new(),
                        Some(Value::String(s)) => csv_escape(s),
                        Some(other) => csv_escape(&other.to_string()),
                    })
                    .collect::<Vec<_>>()
                    .join(",");
                out.push_str(&line);
                out.push('\n');
            }
            Ok((out, "text/csv; charset=utf-8"))
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NewColumnDef {
    pub name: String,
    pub data_type: String,
    #[serde(default)]
    pub primary_key: bool,
    #[serde(default = "default_true_bool")]
    pub nullable: bool,
    #[serde(default)]
    pub auto_increment: bool,
    #[serde(default)]
    pub default_value: String,
}

fn default_true_bool() -> bool {
    true
}

fn validate_col_type(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 64 {
        return Err("Column type must be 1–64 characters".into());
    }
    let ok = trimmed
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, ' ' | '(' | ')' | ',' | '_' | '[' | ']'));
    if !ok {
        return Err(format!("Unsupported characters in column type \"{trimmed}\""));
    }
    Ok(trimmed.to_string())
}

pub async fn create_table(
    data_dir: &Path,
    conn: &Connection,
    database: &str,
    schema: &str,
    table: &str,
    columns: &[NewColumnDef],
) -> Result<String, String> {
    let table = validate_ident(table, "table")?;
    if columns.is_empty() {
        return Err("Add at least one column to create a table".into());
    }
    let mut defs: Vec<String> = Vec::new();
    let mut pk_cols: Vec<String> = Vec::new();
    for col in columns {
        let name = validate_ident(&col.name, "column")?;
        let raw_type = validate_col_type(&col.data_type)?;
        let qcol = match conn.engine {
            Engine::Mysql => quote_mysql(&name),
            _ => quote_pg(&name),
        };
        let mut parts = vec![qcol.clone()];
        match conn.engine {
            Engine::Postgres => {
                if col.auto_increment {
                    parts.push(if raw_type.to_ascii_lowercase().contains("big") {
                        "BIGSERIAL".into()
                    } else {
                        "SERIAL".into()
                    });
                } else {
                    parts.push(raw_type);
                }
                if !col.nullable || col.primary_key {
                    parts.push("NOT NULL".into());
                }
                if !col.default_value.trim().is_empty() && !col.auto_increment {
                    parts.push(format!("DEFAULT {}", safe_default_expr(&col.default_value)));
                }
            }
            Engine::Mysql => {
                parts.push(raw_type);
                if !col.nullable || col.primary_key {
                    parts.push("NOT NULL".into());
                }
                if col.auto_increment {
                    parts.push("AUTO_INCREMENT".into());
                } else if !col.default_value.trim().is_empty() {
                    parts.push(format!("DEFAULT {}", safe_default_expr(&col.default_value)));
                }
            }
            Engine::Sqlite => {
                if col.primary_key && col.auto_increment {
                    parts.push("INTEGER PRIMARY KEY AUTOINCREMENT".into());
                } else {
                    parts.push(raw_type);
                    if !col.nullable || col.primary_key {
                        parts.push("NOT NULL".into());
                    }
                    if !col.default_value.trim().is_empty() {
                        parts.push(format!("DEFAULT {}", safe_default_expr(&col.default_value)));
                    }
                }
            }
        }
        if col.primary_key && !(conn.engine == Engine::Sqlite && col.auto_increment) {
            pk_cols.push(qcol);
        }
        defs.push(parts.join(" "));
    }
    if !pk_cols.is_empty() {
        defs.push(format!("PRIMARY KEY ({})", pk_cols.join(", ")));
    }

    let sql = match conn.engine {
        Engine::Postgres => {
            let sch = if schema.trim().is_empty() {
                "public".to_string()
            } else {
                validate_ident(schema, "schema")?
            };
            format!(
                "CREATE TABLE {}.{} (\n  {}\n)",
                quote_pg(&sch),
                quote_pg(&table),
                defs.join(",\n  ")
            )
        }
        Engine::Mysql => {
            let db = validate_ident(database, "database")?;
            format!(
                "CREATE TABLE {}.{} (\n  {}\n) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4",
                quote_mysql(&db),
                quote_mysql(&table),
                defs.join(",\n  ")
            )
        }
        Engine::Sqlite => {
            format!("CREATE TABLE {} (\n  {}\n)", quote_pg(&table), defs.join(",\n  "))
        }
    };

    match conn.engine {
        Engine::Postgres => {
            let pool = pg_pool(conn, Some(database)).await?;
            sqlx::query(AssertSqlSafe(sql.clone()))
                .execute(&pool)
                .await
                .map_err(|e| e.to_string())?;
            pool.close().await;
        }
        Engine::Mysql => {
            let pool = mysql_pool(conn, Some(database)).await?;
            sqlx::query(AssertSqlSafe(sql.clone()))
                .execute(&pool)
                .await
                .map_err(|e| e.to_string())?;
            pool.close().await;
        }
        Engine::Sqlite => {
            let pool = sqlite_pool(data_dir, conn).await?;
            sqlx::query(AssertSqlSafe(sql.clone()))
                .execute(&pool)
                .await
                .map_err(|e| e.to_string())?;
            pool.close().await;
        }
    }
    Ok(sql)
}

fn safe_default_expr(raw: &str) -> String {
    let t = raw.trim();
    let up = t.to_ascii_uppercase();
    if matches!(
        up.as_str(),
        "CURRENT_TIMESTAMP" | "NOW()" | "TRUE" | "FALSE" | "NULL"
    ) || t.parse::<f64>().is_ok()
    {
        t.to_string()
    } else if t.starts_with('\'') && t.ends_with('\'') && t.len() >= 2 {
        t.to_string()
    } else {
        format!("'{}'", t.replace('\'', "''"))
    }
}

pub async fn drop_table(
    data_dir: &Path,
    conn: &Connection,
    database: &str,
    schema: &str,
    table: &str,
) -> Result<(), String> {
    let table = validate_ident(table, "table")?;
    match conn.engine {
        Engine::Postgres => {
            let sch = if schema.trim().is_empty() {
                "public".to_string()
            } else {
                validate_ident(schema, "schema")?
            };
            let pool = pg_pool(conn, Some(database)).await?;
            let sql = format!("DROP TABLE {}.{}", quote_pg(&sch), quote_pg(&table));
            sqlx::query(AssertSqlSafe(sql))
                .execute(&pool)
                .await
                .map_err(|e| e.to_string())?;
            pool.close().await;
        }
        Engine::Mysql => {
            let db = validate_ident(database, "database")?;
            let pool = mysql_pool(conn, Some(&db)).await?;
            let sql = format!("DROP TABLE {}.{}", quote_mysql(&db), quote_mysql(&table));
            sqlx::query(AssertSqlSafe(sql))
                .execute(&pool)
                .await
                .map_err(|e| e.to_string())?;
            pool.close().await;
        }
        Engine::Sqlite => {
            let pool = sqlite_pool(data_dir, conn).await?;
            let sql = format!("DROP TABLE {}", quote_pg(&table));
            sqlx::query(AssertSqlSafe(sql))
                .execute(&pool)
                .await
                .map_err(|e| e.to_string())?;
            pool.close().await;
        }
    }
    Ok(())
}

pub async fn truncate_table(
    data_dir: &Path,
    conn: &Connection,
    database: &str,
    schema: &str,
    table: &str,
) -> Result<(), String> {
    let table = validate_ident(table, "table")?;
    match conn.engine {
        Engine::Postgres => {
            let sch = if schema.trim().is_empty() {
                "public".to_string()
            } else {
                validate_ident(schema, "schema")?
            };
            let pool = pg_pool(conn, Some(database)).await?;
            let sql = format!("TRUNCATE TABLE {}.{}", quote_pg(&sch), quote_pg(&table));
            sqlx::query(AssertSqlSafe(sql))
                .execute(&pool)
                .await
                .map_err(|e| e.to_string())?;
            pool.close().await;
        }
        Engine::Mysql => {
            let db = validate_ident(database, "database")?;
            let pool = mysql_pool(conn, Some(&db)).await?;
            let sql = format!("TRUNCATE TABLE {}.{}", quote_mysql(&db), quote_mysql(&table));
            sqlx::query(AssertSqlSafe(sql))
                .execute(&pool)
                .await
                .map_err(|e| e.to_string())?;
            pool.close().await;
        }
        Engine::Sqlite => {
            let pool = sqlite_pool(data_dir, conn).await?;
            let sql = format!("DELETE FROM {}", quote_pg(&table));
            sqlx::query(AssertSqlSafe(sql))
                .execute(&pool)
                .await
                .map_err(|e| e.to_string())?;
            pool.close().await;
        }
    }
    Ok(())
}

fn csv_escape(s: &str) -> String {
    if s.contains([',', '"', '\n', '\r']) {
        format!("\"{}\"", s.replace('"', "\"\""))
    } else {
        s.to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::Engine;

    #[tokio::test]
    async fn sqlite_end_to_end_crud_query_and_export() {
        let dir = std::env::temp_dir().join(format!("rast-db-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let conn = Connection {
            id: "c1".into(),
            name: "Test SQLite".into(),
            engine: Engine::Sqlite,
            host: String::new(),
            port: 0,
            username: String::new(),
            password: String::new(),
            database: "main".into(),
            file_path: "demo.db".into(),
            ssl: false,
            created_at: 0,
        };

        let test_res = test_connection(&dir, &conn).await.unwrap();
        assert!(test_res.ok && test_res.version.starts_with("SQLite"));

        let created = run_query(
            &dir,
            &conn,
            "main",
            "CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, role TEXT)",
        )
        .await
        .unwrap();
        assert_eq!(created.rows_affected, Some(0));

        let mut row = BTreeMap::new();
        row.insert("name".into(), Value::String("Enricko".into()));
        row.insert("role".into(), Value::String("admin".into()));
        insert_row(&dir, &conn, "main", "main", "users", &row).await.unwrap();

        let tables = list_tables(&dir, &conn, "main").await.unwrap();
        assert_eq!(tables.len(), 1);
        assert_eq!(tables[0].name, "users");
        assert_eq!(tables[0].row_count, Some(1));

        let st = table_structure(&dir, &conn, "main", "main", "users").await.unwrap();
        assert_eq!(st.columns.len(), 3);
        assert!(st.columns[0].primary_key);

        let page = table_rows(
            &dir,
            &conn,
            RowsQuery {
                database: "main".into(),
                schema: "main".into(),
                table: "users".into(),
                limit: 50,
                offset: 0,
                order_by: Some("id".into()),
                order_dir: "asc".into(),
                search: Some("Enri".into()),
            },
        )
        .await
        .unwrap();
        assert_eq!(page.total, 1);
        assert_eq!(page.rows[0]["name"], Value::String("Enricko".into()));

        let mut pk = BTreeMap::new();
        pk.insert("id".into(), Value::String("1".into()));
        let mut upd = BTreeMap::new();
        upd.insert("role".into(), Value::String("owner".into()));
        assert_eq!(update_row(&dir, &conn, "main", "main", "users", &pk, &upd).await.unwrap(), 1);

        let q = run_query(&dir, &conn, "main", "SELECT name, role FROM users").await.unwrap();
        assert_eq!(q.columns, vec!["name", "role"]);
        assert_eq!(q.rows[0][1], Value::String("owner".into()));

        let (csv, _) = export_table(&dir, &conn, "main", "main", "users", "csv").await.unwrap();
        assert!(csv.contains("id,name,role") && csv.contains("Enricko,owner"));

        assert_eq!(delete_row(&dir, &conn, "main", "main", "users", &pk).await.unwrap(), 1);

        // Visual table builder: create, insert, truncate, drop.
        create_table(
            &dir,
            &conn,
            "main",
            "main",
            "notes",
            &[
                NewColumnDef {
                    name: "id".into(),
                    data_type: "INTEGER".into(),
                    nullable: false,
                    primary_key: true,
                    auto_increment: true,
                    default_value: String::new(),
                },
                NewColumnDef {
                    name: "title".into(),
                    data_type: "TEXT".into(),
                    nullable: false,
                    primary_key: false,
                    auto_increment: false,
                    default_value: "Untitled".into(),
                },
            ],
        )
        .await
        .unwrap();
        let mut note = BTreeMap::new();
        note.insert("title".into(), Value::String("Hello".into()));
        insert_row(&dir, &conn, "main", "main", "notes", &note).await.unwrap();
        truncate_table(&dir, &conn, "main", "main", "notes").await.unwrap();
        let after_trunc = list_tables(&dir, &conn, "main").await.unwrap();
        let notes_tbl = after_trunc.iter().find(|t| t.name == "notes").unwrap();
        assert_eq!(notes_tbl.row_count, Some(0));
        drop_table(&dir, &conn, "main", "main", "notes").await.unwrap();
        let after_drop = list_tables(&dir, &conn, "main").await.unwrap();
        assert!(!after_drop.iter().any(|t| t.name == "notes"));

        let _ = std::fs::remove_dir_all(&dir);
    }
}
