//! Pure-Rust SQLx database engine for PostgreSQL, MySQL/MariaDB, and SQLite.

use std::{
    collections::BTreeMap,
    path::Path,
    time::{Duration, Instant},
};

use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sqlx::{
    mysql::MySqlRow, postgres::PgRow, sqlite::SqliteRow, AssertSqlSafe, Column as _, Row as _,
    TypeInfo as _, ValueRef as _,
};
use tokio::net::TcpStream;

use crate::{
    model::{
        is_protected_db, quote_mysql, quote_pg, resolve_sqlite_path, sqlite_dir, validate_db_name,
        validate_ident, Connection, Engine,
    },
    pool::{mysql_pool, pg_pool, sqlite_pool},
};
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
    /// The SSH server's key when this sign-in learned it.
    #[serde(skip)]
    pub learned_key: Option<String>,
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

/// The server's name and version, as a test answer shows it.
pub async fn server_version(pool: &crate::pool::DbPool) -> Result<String, String> {
    use crate::pool::DbPool;
    match pool {
        DbPool::Pg(p) => {
            let ver: String = sqlx::query_scalar("SELECT version()")
                .fetch_one(p)
                .await
                .map_err(|e| e.to_string())?;
            Ok(ver.split(',').next().unwrap_or(&ver).trim().to_string())
        }
        DbPool::My(p) => {
            let ver: String = sqlx::query_scalar("SELECT CAST(VERSION() AS CHAR)")
                .fetch_one(p)
                .await
                .map_err(|e| e.to_string())?;
            Ok(if ver.contains("MariaDB") {
                format!("MariaDB {}", ver.split("-MariaDB").next().unwrap_or(&ver))
            } else {
                format!("MySQL {ver}")
            })
        }
        DbPool::Lite(p) => {
            let ver: String = sqlx::query_scalar("SELECT sqlite_version()")
                .fetch_one(p)
                .await
                .map_err(|e| e.to_string())?;
            Ok(format!("SQLite {ver}"))
        }
    }
}

/// Sign in afresh (a pool of its own, never one already open: a password
/// changed since then shows here) and ask the server for its version.
pub async fn test_connection(_data_dir: &Path, conn: &Connection) -> Result<TestResult, String> {
    let started = Instant::now();
    let (pool, tunnel, learned_key) = crate::pool::probe(conn).await?;
    let version = server_version(&pool).await;
    crate::pool::close_probe(pool).await;
    drop(tunnel);
    Ok(TestResult {
        ok: true,
        version: version?,
        elapsed_ms: started.elapsed().as_millis() as u64,
        learned_key,
    })
}

pub async fn list_databases(
    data_dir: &Path,
    conn: &Connection,
) -> Result<Vec<DatabaseInfo>, String> {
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
            sqlite_pool(conn).await?;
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
            Ok(())
        }
        Engine::Sqlite => {
            Err("SQLite uses one database per file; add a new SQLite connection instead.".into())
        }
    }
}

/// A MySQL database's character set and collation.
pub async fn mysql_charset(conn: &Connection, name: &str) -> Result<(String, String), String> {
    let pool = mysql_pool(conn, None).await?;
    let row = sqlx::query(
        "SELECT CAST(default_character_set_name AS CHAR), CAST(default_collation_name AS CHAR) \
         FROM information_schema.schemata WHERE schema_name = ?",
    )
    .bind(name)
    .fetch_optional(&pool)
    .await
    .map_err(|e| e.to_string())?
    .ok_or_else(|| format!("{name} is not there"))?;
    let read = |i: usize| row.try_get::<String, _>(i).map_err(|e| e.to_string());
    Ok((read(0)?, read(1)?))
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
            Ok(())
        }
        Engine::Mysql => {
            let pool = mysql_pool(conn, None).await?;
            let sql = format!("DROP DATABASE {}", quote_mysql(&clean));
            sqlx::query(AssertSqlSafe(sql))
                .execute(&pool)
                .await
                .map_err(|e| e.to_string())?;
            Ok(())
        }
        Engine::Sqlite => Err("Cannot drop SQLite main database".into()),
    }
}

pub async fn list_tables(
    _data_dir: &Path,
    conn: &Connection,
    database: &str,
) -> Result<Vec<TableInfo>, String> {
    match conn.engine {
        Engine::Postgres => {
            let pool = pg_pool(conn, Some(database)).await?;
            let rows = sqlx::query(
                "SELECT n.nspname AS schema_name, c.relname AS table_name, \
                 CASE c.relkind WHEN 'v' THEN 'view' WHEN 'm' THEN 'view' ELSE 'table' END AS kind, \
                 GREATEST(CASE WHEN c.reltuples > 0 THEN c.reltuples::bigint \
                               ELSE pg_stat_get_live_tuples(c.oid) END, 0) AS row_est, \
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
            let pool = sqlite_pool(conn).await?;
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
                let row_count: Option<i64> = sqlx::query_scalar(AssertSqlSafe(count_sql))
                    .fetch_one(&pool)
                    .await
                    .ok();
                out.push(TableInfo {
                    schema: "main".into(),
                    name,
                    kind,
                    row_count,
                    size_bytes: None,
                });
            }
            Ok(out)
        }
    }
}

pub async fn table_structure(
    _data_dir: &Path,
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

            Ok(TableStructure {
                schema: db,
                table,
                columns,
                indexes,
                foreign_keys,
            })
        }
        Engine::Sqlite => {
            let pool = sqlite_pool(conn).await?;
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
                    let def: String = r
                        .try_get::<Option<String>, _>("sql")
                        .ok()
                        .flatten()
                        .unwrap_or_default();
                    let unique = def.to_ascii_uppercase().contains("UNIQUE");
                    IndexInfo {
                        name,
                        unique,
                        definition: def,
                    }
                })
                .collect();

            let fk_sql = format!("PRAGMA foreign_key_list({})", quote_pg(&table));
            let fk_rows = sqlx::query(AssertSqlSafe(fk_sql))
                .fetch_all(&pool)
                .await
                .unwrap_or_default();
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

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ColumnFilter {
    pub column: String,
    pub op: String,
    #[serde(default)]
    pub value: String,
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
    pub filters: Vec<ColumnFilter>,
}

fn pg_cast_placeholder(dt: &str, idx: usize) -> String {
    if matches!(
        dt,
        "integer"
            | "bigint"
            | "smallint"
            | "boolean"
            | "numeric"
            | "real"
            | "double precision"
            | "json"
            | "jsonb"
            | "uuid"
            | "date"
            | "timestamp without time zone"
            | "timestamp with time zone"
    ) {
        format!("(${idx}::text)::{dt}")
    } else {
        format!("${idx}")
    }
}

fn is_numeric_type(dt: &str) -> bool {
    let up = dt.to_ascii_uppercase();
    up.contains("INT")
        || up.contains("REAL")
        || up.contains("NUM")
        || up.contains("DEC")
        || up.contains("FLOAT")
        || up.contains("DOUBLE")
}

fn build_where(
    engine: Engine,
    columns: &[ColumnInfo],
    filters: &[ColumnFilter],
    search: Option<&str>,
) -> Result<(String, Vec<String>), String> {
    let mut clauses: Vec<String> = Vec::new();
    let mut params: Vec<String> = Vec::new();

    for f in filters.iter().take(20) {
        let Some(col) = columns.iter().find(|c| c.name == f.column) else {
            return Err(format!("Unknown column \"{}\" in filter", f.column));
        };
        let op = f.op.as_str();
        match engine {
            Engine::Postgres => {
                let qcol = quote_pg(&col.name);
                match op {
                    "is_null" => clauses.push(format!("{qcol} IS NULL")),
                    "not_null" => clauses.push(format!("{qcol} IS NOT NULL")),
                    "eq" => {
                        params.push(f.value.clone());
                        let i = params.len();
                        clauses.push(format!("{qcol}::text = ${i}"));
                    }
                    "neq" => {
                        params.push(f.value.clone());
                        let i = params.len();
                        clauses.push(format!("{qcol}::text IS DISTINCT FROM ${i}"));
                    }
                    "like" => {
                        params.push(format!("%{}%", f.value));
                        let i = params.len();
                        clauses.push(format!("COALESCE({qcol}::text, '') ILIKE ${i}"));
                    }
                    "not_like" => {
                        params.push(format!("%{}%", f.value));
                        let i = params.len();
                        clauses.push(format!("COALESCE({qcol}::text, '') NOT ILIKE ${i}"));
                    }
                    "gt" | "gte" | "lt" | "lte" => {
                        let sym = match op {
                            "gt" => ">",
                            "gte" => ">=",
                            "lt" => "<",
                            _ => "<=",
                        };
                        params.push(f.value.clone());
                        let i = params.len();
                        let rhs = pg_cast_placeholder(&col.data_type, i);
                        if rhs.contains("::") {
                            clauses.push(format!("{qcol} {sym} {rhs}"));
                        } else {
                            clauses.push(format!("{qcol}::text {sym} ${i}"));
                        }
                    }
                    other => return Err(format!("Unsupported filter operator \"{other}\"")),
                }
            }
            Engine::Mysql => {
                let qcol = quote_mysql(&col.name);
                match op {
                    "is_null" => clauses.push(format!("{qcol} IS NULL")),
                    "not_null" => clauses.push(format!("{qcol} IS NOT NULL")),
                    "eq" => {
                        params.push(f.value.clone());
                        clauses.push(format!("CAST({qcol} AS CHAR) = ?"));
                    }
                    "neq" => {
                        params.push(f.value.clone());
                        clauses.push(format!("NOT (CAST({qcol} AS CHAR) <=> ?)"));
                    }
                    "like" => {
                        params.push(format!("%{}%", f.value));
                        clauses.push(format!("COALESCE(CAST({qcol} AS CHAR), '') LIKE ?"));
                    }
                    "not_like" => {
                        params.push(format!("%{}%", f.value));
                        clauses.push(format!("COALESCE(CAST({qcol} AS CHAR), '') NOT LIKE ?"));
                    }
                    "gt" | "gte" | "lt" | "lte" => {
                        let sym = match op {
                            "gt" => ">",
                            "gte" => ">=",
                            "lt" => "<",
                            _ => "<=",
                        };
                        params.push(f.value.clone());
                        clauses.push(format!("{qcol} {sym} ?"));
                    }
                    other => return Err(format!("Unsupported filter operator \"{other}\"")),
                }
            }
            Engine::Sqlite => {
                let qcol = quote_pg(&col.name);
                match op {
                    "is_null" => clauses.push(format!("{qcol} IS NULL")),
                    "not_null" => clauses.push(format!("{qcol} IS NOT NULL")),
                    "eq" => {
                        params.push(f.value.clone());
                        clauses.push(format!("CAST({qcol} AS TEXT) = ?"));
                    }
                    "neq" => {
                        params.push(f.value.clone());
                        clauses.push(format!("CAST({qcol} AS TEXT) IS NOT ?"));
                    }
                    "like" => {
                        params.push(format!("%{}%", f.value));
                        clauses.push(format!("COALESCE(CAST({qcol} AS TEXT), '') LIKE ?"));
                    }
                    "not_like" => {
                        params.push(format!("%{}%", f.value));
                        clauses.push(format!("COALESCE(CAST({qcol} AS TEXT), '') NOT LIKE ?"));
                    }
                    "gt" | "gte" | "lt" | "lte" => {
                        let sym = match op {
                            "gt" => ">",
                            "gte" => ">=",
                            "lt" => "<",
                            _ => "<=",
                        };
                        params.push(f.value.clone());
                        if is_numeric_type(&col.data_type) && f.value.trim().parse::<f64>().is_ok()
                        {
                            clauses.push(format!("CAST({qcol} AS REAL) {sym} CAST(? AS REAL)"));
                        } else {
                            clauses.push(format!("CAST({qcol} AS TEXT) {sym} ?"));
                        }
                    }
                    other => return Err(format!("Unsupported filter operator \"{other}\"")),
                }
            }
        }
    }

    if let Some(term) = search {
        if !columns.is_empty() {
            let like = format!("%{term}%");
            match engine {
                Engine::Postgres => {
                    params.push(like);
                    let i = params.len();
                    let parts = columns
                        .iter()
                        .map(|c| format!("COALESCE({}::text, '') ILIKE ${i}", quote_pg(&c.name)))
                        .collect::<Vec<_>>()
                        .join(" OR ");
                    clauses.push(format!("({parts})"));
                }
                Engine::Mysql => {
                    let parts = columns
                        .iter()
                        .map(|c| {
                            params.push(like.clone());
                            format!(
                                "COALESCE(CAST({} AS CHAR), '') LIKE ?",
                                quote_mysql(&c.name)
                            )
                        })
                        .collect::<Vec<_>>()
                        .join(" OR ");
                    clauses.push(format!("({parts})"));
                }
                Engine::Sqlite => {
                    let parts = columns
                        .iter()
                        .map(|c| {
                            params.push(like.clone());
                            format!("COALESCE(CAST({} AS TEXT), '') LIKE ?", quote_pg(&c.name))
                        })
                        .collect::<Vec<_>>()
                        .join(" OR ");
                    clauses.push(format!("({parts})"));
                }
            }
        }
    }

    if clauses.is_empty() {
        Ok((String::new(), params))
    } else {
        Ok((format!(" WHERE {}", clauses.join(" AND ")), params))
    }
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
    let (where_sql, params) = build_where(conn.engine, &structure.columns, &q.filters, search)?;

    match conn.engine {
        Engine::Postgres => {
            let pool = pg_pool(conn, Some(&q.database)).await?;
            let fq = format!(
                "{}.{}",
                quote_pg(&structure.schema),
                quote_pg(&structure.table)
            );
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

            let order_sql = order_col
                .map(|c| format!(" ORDER BY {} {dir}", quote_pg(c)))
                .unwrap_or_default();

            let count_sql = format!("SELECT COUNT(*)::bigint FROM {fq}{where_sql}");
            let mut cq = sqlx::query_scalar::<_, i64>(AssertSqlSafe(count_sql));
            for p in &params {
                cq = cq.bind(p);
            }
            let total: i64 = cq.fetch_one(&pool).await.unwrap_or(0);

            let lim_i = params.len() + 1;
            let off_i = params.len() + 2;
            let sql = format!(
                "SELECT {select_expr} FROM {fq}{where_sql}{order_sql} LIMIT ${lim_i} OFFSET ${off_i}"
            );
            let mut dq = sqlx::query(AssertSqlSafe(sql));
            for p in &params {
                dq = dq.bind(p);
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
            let fq = format!(
                "{}.{}",
                quote_mysql(&structure.schema),
                quote_mysql(&structure.table)
            );
            let select_cols = structure
                .columns
                .iter()
                .map(|c| {
                    format!(
                        "CAST({} AS CHAR) AS {}",
                        quote_mysql(&c.name),
                        quote_mysql(&c.name)
                    )
                })
                .collect::<Vec<_>>()
                .join(", ");
            let select_expr = if select_cols.is_empty() {
                "*".to_string()
            } else {
                select_cols
            };

            let order_sql = order_col
                .map(|c| format!(" ORDER BY {} {dir}", quote_mysql(c)))
                .unwrap_or_default();

            let count_sql = format!("SELECT COUNT(*) FROM {fq}{where_sql}");
            let mut cq = sqlx::query_scalar::<_, i64>(AssertSqlSafe(count_sql));
            for p in &params {
                cq = cq.bind(p);
            }
            let total: i64 = cq.fetch_one(&pool).await.unwrap_or(0);

            let sql =
                format!("SELECT {select_expr} FROM {fq}{where_sql}{order_sql} LIMIT ? OFFSET ?");
            let mut dq = sqlx::query(AssertSqlSafe(sql));
            for p in &params {
                dq = dq.bind(p);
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
            let pool = sqlite_pool(conn).await?;
            let fq = quote_pg(&structure.table);
            let select_cols = structure
                .columns
                .iter()
                .map(|c| {
                    format!(
                        "CAST({} AS TEXT) AS {}",
                        quote_pg(&c.name),
                        quote_pg(&c.name)
                    )
                })
                .collect::<Vec<_>>()
                .join(", ");
            let select_expr = if select_cols.is_empty() {
                "*".to_string()
            } else {
                select_cols
            };

            let order_sql = order_col
                .map(|c| format!(" ORDER BY {} {dir}", quote_pg(c)))
                .unwrap_or_default();

            let count_sql = format!("SELECT COUNT(*) FROM {fq}{where_sql}");
            let mut cq = sqlx::query_scalar::<_, i64>(AssertSqlSafe(count_sql));
            for p in &params {
                cq = cq.bind(p);
            }
            let total: i64 = cq.fetch_one(&pool).await.unwrap_or(0);

            let sql =
                format!("SELECT {select_expr} FROM {fq}{where_sql}{order_sql} LIMIT ? OFFSET ?");
            let mut dq = sqlx::query(AssertSqlSafe(sql));
            for p in &params {
                dq = dq.bind(p);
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
            let fq = format!(
                "{}.{}",
                quote_pg(&structure.schema),
                quote_pg(&structure.table)
            );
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
                    if matches!(
                        dt,
                        "integer"
                            | "bigint"
                            | "smallint"
                            | "boolean"
                            | "numeric"
                            | "real"
                            | "double precision"
                            | "json"
                            | "jsonb"
                            | "uuid"
                            | "date"
                            | "timestamp without time zone"
                            | "timestamp with time zone"
                    ) {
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
            Ok(())
        }
        Engine::Mysql => {
            let pool = mysql_pool(conn, Some(database)).await?;
            let fq = format!(
                "{}.{}",
                quote_mysql(&structure.schema),
                quote_mysql(&structure.table)
            );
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
            Ok(())
        }
        Engine::Sqlite => {
            let pool = sqlite_pool(conn).await?;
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
            let fq = format!(
                "{}.{}",
                quote_pg(&structure.schema),
                quote_pg(&structure.table)
            );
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
                    let expr = if matches!(
                        dt,
                        "integer"
                            | "bigint"
                            | "smallint"
                            | "boolean"
                            | "numeric"
                            | "real"
                            | "double precision"
                            | "json"
                            | "jsonb"
                            | "uuid"
                            | "date"
                            | "timestamp without time zone"
                            | "timestamp with time zone"
                    ) {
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
            Ok(res.rows_affected())
        }
        Engine::Mysql => {
            let pool = mysql_pool(conn, Some(database)).await?;
            let fq = format!(
                "{}.{}",
                quote_mysql(&structure.schema),
                quote_mysql(&structure.table)
            );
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
            Ok(res.rows_affected())
        }
        Engine::Sqlite => {
            let pool = sqlite_pool(conn).await?;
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
            let fq = format!(
                "{}.{}",
                quote_pg(&structure.schema),
                quote_pg(&structure.table)
            );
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
            Ok(res.rows_affected())
        }
        Engine::Mysql => {
            let pool = mysql_pool(conn, Some(database)).await?;
            let fq = format!(
                "{}.{}",
                quote_mysql(&structure.schema),
                quote_mysql(&structure.table)
            );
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
            Ok(res.rows_affected())
        }
        Engine::Sqlite => {
            let pool = sqlite_pool(conn).await?;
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
            Ok(res.rows_affected())
        }
    }
}

pub fn decode_pg_cell(row: &PgRow, i: usize) -> Value {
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
        "BOOL" => row
            .try_get::<bool, _>(i)
            .map(Value::Bool)
            .unwrap_or(Value::Null),
        "INT2" => row
            .try_get::<i16, _>(i)
            .map(|v| json!(v))
            .unwrap_or(Value::Null),
        "INT4" => row
            .try_get::<i32, _>(i)
            .map(|v| json!(v))
            .unwrap_or(Value::Null),
        "INT8" => row
            .try_get::<i64, _>(i)
            .map(|v| json!(v))
            .unwrap_or(Value::Null),
        "FLOAT4" => row
            .try_get::<f32, _>(i)
            .map(|v| json!(v))
            .unwrap_or(Value::Null),
        "FLOAT8" => row
            .try_get::<f64, _>(i)
            .map(|v| json!(v))
            .unwrap_or(Value::Null),
        "JSON" | "JSONB" => row.try_get::<Value, _>(i).unwrap_or(Value::Null),
        "UUID" => row
            .try_get::<uuid::Uuid, _>(i)
            .map(|u| Value::String(u.to_string()))
            .unwrap_or(Value::Null),
        "TIMESTAMPTZ" => row
            .try_get::<chrono::DateTime<chrono::Utc>, _>(i)
            .map(|t| Value::String(t.to_rfc3339()))
            .unwrap_or(Value::Null),
        "TIMESTAMP" => row
            .try_get::<chrono::NaiveDateTime, _>(i)
            .map(|t| Value::String(t.to_string()))
            .unwrap_or(Value::Null),
        "DATE" => row
            .try_get::<chrono::NaiveDate, _>(i)
            .map(|t| Value::String(t.to_string()))
            .unwrap_or(Value::Null),
        "TIME" => row
            .try_get::<chrono::NaiveTime, _>(i)
            .map(|t| Value::String(t.to_string()))
            .unwrap_or(Value::Null),
        "BYTEA" => row
            .try_get::<Vec<u8>, _>(i)
            .map(|b| Value::String(format!("\\x{}", hex_bytes(&b))))
            .unwrap_or(Value::Null),
        _ => row
            .try_get::<String, _>(i)
            .map(Value::String)
            .unwrap_or_else(|_| Value::String(format!("<{tn}>"))),
    }
}

pub fn decode_mysql_cell(row: &MySqlRow, i: usize) -> Value {
    let raw = match row.try_get_raw(i) {
        Ok(r) => r,
        Err(_) => return Value::Null,
    };
    if raw.is_null() {
        return Value::Null;
    }
    // Types that read as no Rust number or text: as MySQL writes them.
    let shown = match row.columns()[i].type_info().name() {
        "DECIMAL" => row.try_get_unchecked::<String, _>(i).ok(),
        "DATETIME" => row
            .try_get::<chrono::NaiveDateTime, _>(i)
            .ok()
            .map(|t| t.to_string()),
        "TIMESTAMP" => row
            .try_get::<chrono::NaiveDateTime, _>(i)
            .map(|t| t.to_string())
            .or_else(|_| {
                row.try_get::<chrono::DateTime<chrono::Utc>, _>(i)
                    .map(|t| t.naive_utc().to_string())
            })
            .ok(),
        "DATE" => row
            .try_get::<chrono::NaiveDate, _>(i)
            .ok()
            .map(|t| t.to_string()),
        "TIME" => row
            .try_get::<chrono::NaiveTime, _>(i)
            .ok()
            .map(|t| t.to_string()),
        "YEAR" => row
            .try_get_unchecked::<u16, _>(i)
            .ok()
            .map(|y| y.to_string()),
        _ => None,
    };
    if let Some(text) = shown {
        return Value::String(text);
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

pub fn decode_sqlite_cell(row: &SqliteRow, i: usize) -> Value {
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
        out.push('…');
    }
    out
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
            filters: Vec::new(),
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
            let cols = page
                .columns
                .iter()
                .map(|c| q(c))
                .collect::<Vec<_>>()
                .join(", ");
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
                out.push_str(&format!(
                    "INSERT INTO {table_ref} ({cols}) VALUES ({vals});\n"
                ));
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
        return Err(format!(
            "Unsupported characters in column type \"{trimmed}\""
        ));
    }
    Ok(trimmed.to_string())
}

pub async fn create_table(
    _data_dir: &Path,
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
                    parts.push(format!(
                        "DEFAULT {}",
                        safe_default_expr(Engine::Postgres, &col.default_value)
                    ));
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
                    parts.push(format!(
                        "DEFAULT {}",
                        safe_default_expr(Engine::Mysql, &col.default_value)
                    ));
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
                        parts.push(format!(
                            "DEFAULT {}",
                            safe_default_expr(Engine::Sqlite, &col.default_value)
                        ));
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
            format!(
                "CREATE TABLE {} (\n  {}\n)",
                quote_pg(&table),
                defs.join(",\n  ")
            )
        }
    };

    match conn.engine {
        Engine::Postgres => {
            let pool = pg_pool(conn, Some(database)).await?;
            sqlx::query(AssertSqlSafe(sql.clone()))
                .execute(&pool)
                .await
                .map_err(|e| e.to_string())?;
        }
        Engine::Mysql => {
            let pool = mysql_pool(conn, Some(database)).await?;
            sqlx::query(AssertSqlSafe(sql.clone()))
                .execute(&pool)
                .await
                .map_err(|e| e.to_string())?;
        }
        Engine::Sqlite => {
            let pool = sqlite_pool(conn).await?;
            sqlx::query(AssertSqlSafe(sql.clone()))
                .execute(&pool)
                .await
                .map_err(|e| e.to_string())?;
        }
    }
    Ok(sql)
}

/// A column default: a keyword, a number, a complete string literal, or
/// else text made into a literal (never SQL of its own).
fn safe_default_expr(engine: Engine, raw: &str) -> String {
    let t = raw.trim();
    let up = t.to_ascii_uppercase();
    let keyword = matches!(
        up.as_str(),
        "CURRENT_TIMESTAMP" | "NOW()" | "TRUE" | "FALSE" | "NULL"
    );
    let number = t.parse::<f64>().is_ok()
        && t.chars()
            .all(|c| c.is_ascii_digit() || matches!(c, '+' | '-' | '.' | 'e' | 'E'));
    // 'text' with only doubled quotes inside, and no backslash (MySQL reads
    // those as escapes).
    let literal = t.len() >= 2
        && t.starts_with('\'')
        && t.ends_with('\'')
        && !t[1..t.len() - 1].replace("''", "").contains('\'')
        && !t.contains('\\');
    if keyword || number || literal {
        t.to_string()
    } else if engine == Engine::Mysql {
        crate::model::literal_mysql(t)
    } else {
        format!("'{}'", t.replace('\'', "''"))
    }
}

pub async fn drop_table(
    _data_dir: &Path,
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
        }
        Engine::Mysql => {
            let db = validate_ident(database, "database")?;
            let pool = mysql_pool(conn, Some(&db)).await?;
            let sql = format!("DROP TABLE {}.{}", quote_mysql(&db), quote_mysql(&table));
            sqlx::query(AssertSqlSafe(sql))
                .execute(&pool)
                .await
                .map_err(|e| e.to_string())?;
        }
        Engine::Sqlite => {
            let pool = sqlite_pool(conn).await?;
            let sql = format!("DROP TABLE {}", quote_pg(&table));
            sqlx::query(AssertSqlSafe(sql))
                .execute(&pool)
                .await
                .map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

pub async fn truncate_table(
    _data_dir: &Path,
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
        }
        Engine::Mysql => {
            let db = validate_ident(database, "database")?;
            let pool = mysql_pool(conn, Some(&db)).await?;
            let sql = format!(
                "TRUNCATE TABLE {}.{}",
                quote_mysql(&db),
                quote_mysql(&table)
            );
            sqlx::query(AssertSqlSafe(sql))
                .execute(&pool)
                .await
                .map_err(|e| e.to_string())?;
        }
        Engine::Sqlite => {
            let pool = sqlite_pool(conn).await?;
            let sql = format!("DELETE FROM {}", quote_pg(&table));
            sqlx::query(AssertSqlSafe(sql))
                .execute(&pool)
                .await
                .map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

pub async fn delete_rows_batch(
    data_dir: &Path,
    conn: &Connection,
    database: &str,
    schema: &str,
    table: &str,
    pks: &[BTreeMap<String, Value>],
) -> Result<u64, String> {
    if pks.is_empty() {
        return Err("Choose at least one row to delete".into());
    }
    if pks.len() > 500 {
        return Err("At most 500 rows can be deleted in one batch".into());
    }
    let mut total = 0u64;
    for pk in pks {
        total += delete_row(data_dir, conn, database, schema, table, pk).await?;
    }
    Ok(total)
}

pub async fn table_ddl(
    data_dir: &Path,
    conn: &Connection,
    database: &str,
    schema: &str,
    table: &str,
) -> Result<String, String> {
    let table_name = validate_ident(table, "table")?;
    match conn.engine {
        Engine::Mysql => {
            let db = validate_ident(database, "database")?;
            let pool = mysql_pool(conn, Some(&db)).await?;
            let sql = format!(
                "SHOW CREATE TABLE {}.{}",
                quote_mysql(&db),
                quote_mysql(&table_name)
            );
            let row = sqlx::query(AssertSqlSafe(sql))
                .fetch_one(&pool)
                .await
                .map_err(|e| e.to_string())?;
            let ddl: String = row.try_get(1).map_err(|e| e.to_string())?;
            Ok(format!("{ddl};"))
        }
        Engine::Sqlite => {
            let pool = sqlite_pool(conn).await?;
            let rows = sqlx::query(
                "SELECT sql FROM sqlite_master WHERE tbl_name = ? AND sql IS NOT NULL ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'view' THEN 0 ELSE 1 END, name",
            )
            .bind(&table_name)
            .fetch_all(&pool)
            .await
            .map_err(|e| e.to_string())?;
            let parts: Vec<String> = rows
                .into_iter()
                .filter_map(|r| r.try_get::<Option<String>, _>("sql").ok().flatten())
                .map(|s| {
                    let t = s.trim_end().trim_end_matches(';');
                    format!("{t};")
                })
                .collect();
            if parts.is_empty() {
                return Err(format!("Table \"{table_name}\" not found"));
            }
            Ok(parts.join("\n\n"))
        }
        Engine::Postgres => {
            let st = table_structure(data_dir, conn, database, schema, &table_name).await?;
            let fq = format!("{}.{}", quote_pg(&st.schema), quote_pg(&st.table));
            let mut lines: Vec<String> = Vec::new();
            let mut pks: Vec<String> = Vec::new();
            for col in &st.columns {
                let mut parts = vec![quote_pg(&col.name), col.data_type.clone()];
                if !col.nullable {
                    parts.push("NOT NULL".into());
                }
                if let Some(ref def) = col.default_value {
                    if !def.is_empty() {
                        parts.push(format!("DEFAULT {def}"));
                    }
                }
                if col.primary_key {
                    pks.push(quote_pg(&col.name));
                }
                lines.push(format!("  {}", parts.join(" ")));
            }
            if !pks.is_empty() {
                lines.push(format!("  PRIMARY KEY ({})", pks.join(", ")));
            }
            for fk in &st.foreign_keys {
                lines.push(format!(
                    "  CONSTRAINT {} FOREIGN KEY ({}) REFERENCES {} ({})",
                    quote_pg(&fk.name),
                    quote_pg(&fk.column),
                    quote_pg(&fk.ref_table),
                    quote_pg(&fk.ref_column)
                ));
            }
            let mut out = format!("CREATE TABLE {fq} (\n{}\n);", lines.join(",\n"));
            for idx in &st.indexes {
                let def = idx.definition.trim();
                if !def.is_empty() && !def.to_ascii_uppercase().contains("_PKEY") {
                    out.push_str("\n\n");
                    out.push_str(def.trim_end_matches(';'));
                    out.push(';');
                }
            }
            Ok(out)
        }
    }
}

pub async fn rename_table(
    _data_dir: &Path,
    conn: &Connection,
    database: &str,
    schema: &str,
    table: &str,
    new_name: &str,
) -> Result<(), String> {
    let table = validate_ident(table, "table")?;
    let new_name = validate_ident(new_name, "new table name")?;
    if table == new_name {
        return Ok(());
    }
    match conn.engine {
        Engine::Postgres => {
            let sch = if schema.trim().is_empty() {
                "public".to_string()
            } else {
                validate_ident(schema, "schema")?
            };
            let pool = pg_pool(conn, Some(database)).await?;
            let sql = format!(
                "ALTER TABLE {}.{} RENAME TO {}",
                quote_pg(&sch),
                quote_pg(&table),
                quote_pg(&new_name)
            );
            sqlx::query(AssertSqlSafe(sql))
                .execute(&pool)
                .await
                .map_err(|e| e.to_string())?;
        }
        Engine::Mysql => {
            let db = validate_ident(database, "database")?;
            let pool = mysql_pool(conn, Some(&db)).await?;
            let sql = format!(
                "RENAME TABLE {}.{} TO {}.{}",
                quote_mysql(&db),
                quote_mysql(&table),
                quote_mysql(&db),
                quote_mysql(&new_name)
            );
            sqlx::query(AssertSqlSafe(sql))
                .execute(&pool)
                .await
                .map_err(|e| e.to_string())?;
        }
        Engine::Sqlite => {
            let pool = sqlite_pool(conn).await?;
            let sql = format!(
                "ALTER TABLE {} RENAME TO {}",
                quote_pg(&table),
                quote_pg(&new_name)
            );
            sqlx::query(AssertSqlSafe(sql))
                .execute(&pool)
                .await
                .map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

pub async fn duplicate_table(
    data_dir: &Path,
    conn: &Connection,
    database: &str,
    schema: &str,
    table: &str,
    new_name: &str,
    copy_data: bool,
) -> Result<(), String> {
    let table = validate_ident(table, "table")?;
    let new_name = validate_ident(new_name, "new table name")?;
    if table == new_name {
        return Err("Choose a different name for the copy".into());
    }
    match conn.engine {
        Engine::Postgres => {
            let sch = if schema.trim().is_empty() {
                "public".to_string()
            } else {
                validate_ident(schema, "schema")?
            };
            let pool = pg_pool(conn, Some(database)).await?;
            let src = format!("{}.{}", quote_pg(&sch), quote_pg(&table));
            let dst = format!("{}.{}", quote_pg(&sch), quote_pg(&new_name));
            let create_sql = format!("CREATE TABLE {dst} (LIKE {src} INCLUDING ALL)");
            sqlx::query(AssertSqlSafe(create_sql))
                .execute(&pool)
                .await
                .map_err(|e| e.to_string())?;
            if copy_data {
                let copy_sql = format!("INSERT INTO {dst} SELECT * FROM {src}");
                sqlx::query(AssertSqlSafe(copy_sql))
                    .execute(&pool)
                    .await
                    .map_err(|e| e.to_string())?;
            }
        }
        Engine::Mysql => {
            let db = validate_ident(database, "database")?;
            let pool = mysql_pool(conn, Some(&db)).await?;
            let src = format!("{}.{}", quote_mysql(&db), quote_mysql(&table));
            let dst = format!("{}.{}", quote_mysql(&db), quote_mysql(&new_name));
            let create_sql = format!("CREATE TABLE {dst} LIKE {src}");
            sqlx::query(AssertSqlSafe(create_sql))
                .execute(&pool)
                .await
                .map_err(|e| e.to_string())?;
            if copy_data {
                let copy_sql = format!("INSERT INTO {dst} SELECT * FROM {src}");
                sqlx::query(AssertSqlSafe(copy_sql))
                    .execute(&pool)
                    .await
                    .map_err(|e| e.to_string())?;
            }
        }
        Engine::Sqlite => {
            let st = table_structure(data_dir, conn, database, schema, &table).await?;
            if st.columns.is_empty() {
                return Err(format!("Table \"{table}\" has no columns"));
            }
            let defs: Vec<NewColumnDef> = st
                .columns
                .iter()
                .map(|c| NewColumnDef {
                    name: c.name.clone(),
                    data_type: if c.data_type.trim().is_empty() {
                        "TEXT".into()
                    } else {
                        c.data_type.clone()
                    },
                    primary_key: c.primary_key,
                    nullable: c.nullable,
                    auto_increment: false,
                    default_value: c.default_value.clone().unwrap_or_default(),
                })
                .collect();
            create_table(data_dir, conn, database, schema, &new_name, &defs).await?;
            if copy_data {
                let pool = sqlite_pool(conn).await?;
                let copy_sql = format!(
                    "INSERT INTO {} SELECT * FROM {}",
                    quote_pg(&new_name),
                    quote_pg(&table)
                );
                sqlx::query(AssertSqlSafe(copy_sql))
                    .execute(&pool)
                    .await
                    .map_err(|e| e.to_string())?;
            }
        }
    }
    Ok(())
}

pub async fn add_column(
    _data_dir: &Path,
    conn: &Connection,
    database: &str,
    schema: &str,
    table: &str,
    col: &NewColumnDef,
) -> Result<(), String> {
    let table = validate_ident(table, "table")?;
    let name = validate_ident(&col.name, "column")?;
    let raw_type = validate_col_type(&col.data_type)?;
    let qcol = match conn.engine {
        Engine::Mysql => quote_mysql(&name),
        _ => quote_pg(&name),
    };
    let mut parts = vec![qcol, raw_type];
    if !col.nullable {
        parts.push("NOT NULL".into());
    }
    if !col.default_value.trim().is_empty() {
        parts.push(format!(
            "DEFAULT {}",
            safe_default_expr(conn.engine, &col.default_value)
        ));
    }
    let def = parts.join(" ");
    match conn.engine {
        Engine::Postgres => {
            let sch = if schema.trim().is_empty() {
                "public".to_string()
            } else {
                validate_ident(schema, "schema")?
            };
            let pool = pg_pool(conn, Some(database)).await?;
            let sql = format!(
                "ALTER TABLE {}.{} ADD COLUMN {def}",
                quote_pg(&sch),
                quote_pg(&table)
            );
            sqlx::query(AssertSqlSafe(sql))
                .execute(&pool)
                .await
                .map_err(|e| e.to_string())?;
        }
        Engine::Mysql => {
            let db = validate_ident(database, "database")?;
            let pool = mysql_pool(conn, Some(&db)).await?;
            let sql = format!(
                "ALTER TABLE {}.{} ADD COLUMN {def}",
                quote_mysql(&db),
                quote_mysql(&table)
            );
            sqlx::query(AssertSqlSafe(sql))
                .execute(&pool)
                .await
                .map_err(|e| e.to_string())?;
        }
        Engine::Sqlite => {
            let pool = sqlite_pool(conn).await?;
            let sql = format!("ALTER TABLE {} ADD COLUMN {def}", quote_pg(&table));
            sqlx::query(AssertSqlSafe(sql))
                .execute(&pool)
                .await
                .map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AlterColumnInput {
    pub old_name: String,
    pub name: String,
    pub data_type: String,
    #[serde(default = "default_true_bool")]
    pub nullable: bool,
    #[serde(default)]
    pub default_value: String,
}

pub async fn alter_column(
    data_dir: &Path,
    conn: &Connection,
    database: &str,
    schema: &str,
    table: &str,
    input: &AlterColumnInput,
) -> Result<(), String> {
    let table = validate_ident(table, "table")?;
    let old_name = validate_ident(&input.old_name, "column")?;
    let new_name = validate_ident(&input.name, "column")?;
    let raw_type = validate_col_type(&input.data_type)?;
    let st = table_structure(data_dir, conn, database, schema, &table).await?;
    let existing = st
        .columns
        .iter()
        .find(|c| c.name == old_name)
        .ok_or_else(|| format!("Column \"{old_name}\" not found"))?;
    let old_def = existing.default_value.as_deref().unwrap_or("").trim();
    let new_def = input.default_value.trim();

    match conn.engine {
        Engine::Postgres => {
            let sch = if schema.trim().is_empty() {
                "public".to_string()
            } else {
                validate_ident(schema, "schema")?
            };
            let pool = pg_pool(conn, Some(database)).await?;
            let fq = format!("{}.{}", quote_pg(&sch), quote_pg(&table));
            let mut tx = pool.begin().await.map_err(|e| e.to_string())?;
            if new_name != old_name {
                let sql = format!(
                    "ALTER TABLE {fq} RENAME COLUMN {} TO {}",
                    quote_pg(&old_name),
                    quote_pg(&new_name)
                );
                sqlx::query(AssertSqlSafe(sql))
                    .execute(&mut *tx)
                    .await
                    .map_err(|e| e.to_string())?;
            }
            let qcol = quote_pg(&new_name);
            if !existing.data_type.eq_ignore_ascii_case(&raw_type) {
                let sql = format!(
                    "ALTER TABLE {fq} ALTER COLUMN {qcol} TYPE {raw_type} USING {qcol}::{raw_type}"
                );
                sqlx::query(AssertSqlSafe(sql))
                    .execute(&mut *tx)
                    .await
                    .map_err(|e| e.to_string())?;
            }
            if existing.nullable != input.nullable {
                let op = if input.nullable {
                    "DROP NOT NULL"
                } else {
                    "SET NOT NULL"
                };
                let sql = format!("ALTER TABLE {fq} ALTER COLUMN {qcol} {op}");
                sqlx::query(AssertSqlSafe(sql))
                    .execute(&mut *tx)
                    .await
                    .map_err(|e| e.to_string())?;
            }
            if old_def != new_def {
                let sql = if new_def.is_empty() {
                    format!("ALTER TABLE {fq} ALTER COLUMN {qcol} DROP DEFAULT")
                } else {
                    format!(
                        "ALTER TABLE {fq} ALTER COLUMN {qcol} SET DEFAULT {}",
                        safe_default_expr(Engine::Postgres, new_def)
                    )
                };
                sqlx::query(AssertSqlSafe(sql))
                    .execute(&mut *tx)
                    .await
                    .map_err(|e| e.to_string())?;
            }
            tx.commit().await.map_err(|e| e.to_string())?;
        }
        Engine::Mysql => {
            let db = validate_ident(database, "database")?;
            let pool = mysql_pool(conn, Some(&db)).await?;
            let fq = format!("{}.{}", quote_mysql(&db), quote_mysql(&table));
            let mut parts = vec![
                raw_type,
                if input.nullable {
                    "NULL".into()
                } else {
                    "NOT NULL".into()
                },
            ];
            if existing
                .extra
                .to_ascii_lowercase()
                .contains("auto_increment")
            {
                parts.push("AUTO_INCREMENT".into());
            } else if !new_def.is_empty() {
                parts.push(format!(
                    "DEFAULT {}",
                    safe_default_expr(Engine::Mysql, new_def)
                ));
            }
            let sql = format!(
                "ALTER TABLE {fq} CHANGE COLUMN {} {} {}",
                quote_mysql(&old_name),
                quote_mysql(&new_name),
                parts.join(" ")
            );
            sqlx::query(AssertSqlSafe(sql))
                .execute(&pool)
                .await
                .map_err(|e| e.to_string())?;
        }
        Engine::Sqlite => {
            let type_changed = !existing.data_type.eq_ignore_ascii_case(&raw_type);
            let null_changed = existing.nullable != input.nullable;
            let def_changed = old_def != new_def;
            if type_changed || null_changed || def_changed {
                return Err(
                    "SQLite supports renaming columns in place; type, nullability or default changes need a SQL script".into(),
                );
            }
            if new_name != old_name {
                let pool = sqlite_pool(conn).await?;
                let sql = format!(
                    "ALTER TABLE {} RENAME COLUMN {} TO {}",
                    quote_pg(&table),
                    quote_pg(&old_name),
                    quote_pg(&new_name)
                );
                sqlx::query(AssertSqlSafe(sql))
                    .execute(&pool)
                    .await
                    .map_err(|e| e.to_string())?;
            }
        }
    }
    Ok(())
}

pub async fn drop_column(
    _data_dir: &Path,
    conn: &Connection,
    database: &str,
    schema: &str,
    table: &str,
    column: &str,
) -> Result<(), String> {
    let table = validate_ident(table, "table")?;
    let column = validate_ident(column, "column")?;
    match conn.engine {
        Engine::Postgres => {
            let sch = if schema.trim().is_empty() {
                "public".to_string()
            } else {
                validate_ident(schema, "schema")?
            };
            let pool = pg_pool(conn, Some(database)).await?;
            let sql = format!(
                "ALTER TABLE {}.{} DROP COLUMN {}",
                quote_pg(&sch),
                quote_pg(&table),
                quote_pg(&column)
            );
            sqlx::query(AssertSqlSafe(sql))
                .execute(&pool)
                .await
                .map_err(|e| e.to_string())?;
        }
        Engine::Mysql => {
            let db = validate_ident(database, "database")?;
            let pool = mysql_pool(conn, Some(&db)).await?;
            let sql = format!(
                "ALTER TABLE {}.{} DROP COLUMN {}",
                quote_mysql(&db),
                quote_mysql(&table),
                quote_mysql(&column)
            );
            sqlx::query(AssertSqlSafe(sql))
                .execute(&pool)
                .await
                .map_err(|e| e.to_string())?;
        }
        Engine::Sqlite => {
            let pool = sqlite_pool(conn).await?;
            let sql = format!(
                "ALTER TABLE {} DROP COLUMN {}",
                quote_pg(&table),
                quote_pg(&column)
            );
            sqlx::query(AssertSqlSafe(sql))
                .execute(&pool)
                .await
                .map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

pub async fn create_index(
    conn: &Connection,
    database: &str,
    schema: &str,
    table: &str,
    name: &str,
    columns: &[String],
    unique: bool,
) -> Result<(), String> {
    let table = validate_ident(table, "table")?;
    let name = validate_ident(name, "index")?;
    if columns.is_empty() {
        return Err("Choose at least one column for the index".into());
    }
    let mut valid_cols = Vec::with_capacity(columns.len());
    for c in columns {
        valid_cols.push(validate_ident(c, "column")?);
    }
    let uniq = if unique { "UNIQUE " } else { "" };
    match conn.engine {
        Engine::Postgres => {
            let sch = if schema.trim().is_empty() {
                "public".to_string()
            } else {
                validate_ident(schema, "schema")?
            };
            let pool = pg_pool(conn, Some(database)).await?;
            let cols = valid_cols
                .iter()
                .map(|c| quote_pg(c))
                .collect::<Vec<_>>()
                .join(", ");
            let sql = format!(
                "CREATE {uniq}INDEX {} ON {}.{} ({cols})",
                quote_pg(&name),
                quote_pg(&sch),
                quote_pg(&table)
            );
            sqlx::query(AssertSqlSafe(sql))
                .execute(&pool)
                .await
                .map_err(|e| e.to_string())?;
        }
        Engine::Mysql => {
            let db = validate_ident(database, "database")?;
            let pool = mysql_pool(conn, Some(&db)).await?;
            let cols = valid_cols
                .iter()
                .map(|c| quote_mysql(c))
                .collect::<Vec<_>>()
                .join(", ");
            let sql = format!(
                "CREATE {uniq}INDEX {} ON {}.{} ({cols})",
                quote_mysql(&name),
                quote_mysql(&db),
                quote_mysql(&table)
            );
            sqlx::query(AssertSqlSafe(sql))
                .execute(&pool)
                .await
                .map_err(|e| e.to_string())?;
        }
        Engine::Sqlite => {
            let pool = sqlite_pool(conn).await?;
            let cols = valid_cols
                .iter()
                .map(|c| quote_pg(c))
                .collect::<Vec<_>>()
                .join(", ");
            let sql = format!(
                "CREATE {uniq}INDEX {} ON {} ({cols})",
                quote_pg(&name),
                quote_pg(&table)
            );
            sqlx::query(AssertSqlSafe(sql))
                .execute(&pool)
                .await
                .map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

pub async fn drop_index(
    _data_dir: &Path,
    conn: &Connection,
    database: &str,
    schema: &str,
    table: &str,
    name: &str,
) -> Result<(), String> {
    let name = validate_ident(name, "index")?;
    match conn.engine {
        Engine::Postgres => {
            let sch = if schema.trim().is_empty() {
                "public".to_string()
            } else {
                validate_ident(schema, "schema")?
            };
            let pool = pg_pool(conn, Some(database)).await?;
            let sql = format!("DROP INDEX {}.{}", quote_pg(&sch), quote_pg(&name));
            sqlx::query(AssertSqlSafe(sql))
                .execute(&pool)
                .await
                .map_err(|e| e.to_string())?;
        }
        Engine::Mysql => {
            let db = validate_ident(database, "database")?;
            let table = validate_ident(table, "table")?;
            let pool = mysql_pool(conn, Some(&db)).await?;
            let sql = format!(
                "DROP INDEX {} ON {}.{}",
                quote_mysql(&name),
                quote_mysql(&db),
                quote_mysql(&table)
            );
            sqlx::query(AssertSqlSafe(sql))
                .execute(&pool)
                .await
                .map_err(|e| e.to_string())?;
        }
        Engine::Sqlite => {
            let pool = sqlite_pool(conn).await?;
            let sql = format!("DROP INDEX {}", quote_pg(&name));
            sqlx::query(AssertSqlSafe(sql))
                .execute(&pool)
                .await
                .map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

pub async fn drop_foreign_key(
    _data_dir: &Path,
    conn: &Connection,
    database: &str,
    schema: &str,
    table: &str,
    name: &str,
) -> Result<(), String> {
    let table = validate_ident(table, "table")?;
    let name = validate_ident(name, "foreign key")?;
    match conn.engine {
        Engine::Postgres => {
            let sch = if schema.trim().is_empty() {
                "public".to_string()
            } else {
                validate_ident(schema, "schema")?
            };
            let pool = pg_pool(conn, Some(database)).await?;
            let sql = format!(
                "ALTER TABLE {}.{} DROP CONSTRAINT {}",
                quote_pg(&sch),
                quote_pg(&table),
                quote_pg(&name)
            );
            sqlx::query(AssertSqlSafe(sql))
                .execute(&pool)
                .await
                .map_err(|e| e.to_string())?;
        }
        Engine::Mysql => {
            let db = validate_ident(database, "database")?;
            let pool = mysql_pool(conn, Some(&db)).await?;
            let sql = format!(
                "ALTER TABLE {}.{} DROP FOREIGN KEY {}",
                quote_mysql(&db),
                quote_mysql(&table),
                quote_mysql(&name)
            );
            sqlx::query(AssertSqlSafe(sql))
                .execute(&pool)
                .await
                .map_err(|e| e.to_string())?;
        }
        Engine::Sqlite => {
            return Err("SQLite foreign keys are part of the table definition; use a SQL script to change them".into());
        }
    }
    Ok(())
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateForeignKeyInput {
    pub name: String,
    pub column: String,
    #[serde(default)]
    pub ref_schema: String,
    pub ref_table: String,
    pub ref_column: String,
    #[serde(default)]
    pub on_delete: String,
    #[serde(default)]
    pub on_update: String,
}

fn fk_action(raw: &str) -> Result<&'static str, String> {
    match raw.trim().to_ascii_uppercase().as_str() {
        "" | "NO ACTION" => Ok("NO ACTION"),
        "RESTRICT" => Ok("RESTRICT"),
        "CASCADE" => Ok("CASCADE"),
        "SET NULL" => Ok("SET NULL"),
        "SET DEFAULT" => Ok("SET DEFAULT"),
        other => Err(format!("Unsupported foreign key rule: {other}")),
    }
}

pub async fn create_foreign_key(
    conn: &Connection,
    database: &str,
    schema: &str,
    table: &str,
    input: &CreateForeignKeyInput,
) -> Result<(), String> {
    let table = validate_ident(table, "table")?;
    let name = validate_ident(&input.name, "foreign key")?;
    let col = validate_ident(&input.column, "column")?;
    let ref_table = validate_ident(&input.ref_table, "referenced table")?;
    let ref_col = validate_ident(&input.ref_column, "referenced column")?;
    let on_delete = fk_action(&input.on_delete)?;
    let on_update = fk_action(&input.on_update)?;

    match conn.engine {
        Engine::Postgres => {
            let sch = if schema.trim().is_empty() {
                "public".to_string()
            } else {
                validate_ident(schema, "schema")?
            };
            let ref_sch = if input.ref_schema.trim().is_empty() {
                sch.clone()
            } else {
                validate_ident(&input.ref_schema, "referenced schema")?
            };
            let pool = pg_pool(conn, Some(database)).await?;
            let sql = format!(
                "ALTER TABLE {}.{} ADD CONSTRAINT {} FOREIGN KEY ({}) REFERENCES {}.{} ({}) ON DELETE {on_delete} ON UPDATE {on_update}",
                quote_pg(&sch),
                quote_pg(&table),
                quote_pg(&name),
                quote_pg(&col),
                quote_pg(&ref_sch),
                quote_pg(&ref_table),
                quote_pg(&ref_col),
            );
            sqlx::query(AssertSqlSafe(sql))
                .execute(&pool)
                .await
                .map_err(|e| e.to_string())?;
        }
        Engine::Mysql => {
            let db = validate_ident(database, "database")?;
            let pool = mysql_pool(conn, Some(&db)).await?;
            let sql = format!(
                "ALTER TABLE {}.{} ADD CONSTRAINT {} FOREIGN KEY ({}) REFERENCES {}.{} ({}) ON DELETE {on_delete} ON UPDATE {on_update}",
                quote_mysql(&db),
                quote_mysql(&table),
                quote_mysql(&name),
                quote_mysql(&col),
                quote_mysql(&db),
                quote_mysql(&ref_table),
                quote_mysql(&ref_col),
            );
            sqlx::query(AssertSqlSafe(sql))
                .execute(&pool)
                .await
                .map_err(|e| e.to_string())?;
        }
        Engine::Sqlite => {
            return Err("SQLite does not support ALTER TABLE ADD CONSTRAINT FOREIGN KEY; recreate the table in SQL.".into());
        }
    }
    Ok(())
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DbSession {
    pub pid: i64,
    pub user: String,
    pub database: String,
    pub client: String,
    pub state: String,
    pub wait_event: String,
    pub duration_secs: i64,
    pub query: String,
    pub is_self: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionsResponse {
    pub supported: bool,
    pub note: String,
    pub items: Vec<DbSession>,
}

pub async fn list_sessions(conn: &Connection) -> Result<SessionsResponse, String> {
    match conn.engine {
        Engine::Postgres => {
            let pool = pg_pool(conn, None).await?;
            let rows = sqlx::query(
                "SELECT pid::bigint, \
                        COALESCE(usename::text, ''), \
                        COALESCE(datname::text, ''), \
                        COALESCE(host(client_addr), 'local'), \
                        COALESCE(state::text, ''), \
                        COALESCE(wait_event::text, ''), \
                        COALESCE(EXTRACT(EPOCH FROM (now() - COALESCE(query_start, xact_start, backend_start)))::bigint, 0), \
                        COALESCE(query::text, ''), \
                        (pid = pg_backend_pid()) \
                 FROM pg_stat_activity \
                 WHERE backend_type = 'client backend' \
                 ORDER BY (state = 'active') DESC, query_start ASC NULLS LAST \
                 LIMIT 200",
            )
            .fetch_all(&pool)
            .await
            .map_err(|e| e.to_string())?;
            let items = rows
                .into_iter()
                .map(|r| DbSession {
                    pid: r.get(0),
                    user: r.get(1),
                    database: r.get(2),
                    client: r.get(3),
                    state: r.get(4),
                    wait_event: r.get(5),
                    duration_secs: r.get::<i64, _>(6).max(0),
                    query: r.get(7),
                    is_self: r.get(8),
                })
                .collect();
            Ok(SessionsResponse {
                supported: true,
                note: String::new(),
                items,
            })
        }
        Engine::Mysql => {
            let pool = mysql_pool(conn, None).await?;
            let rows = sqlx::query(
                "SELECT CAST(ID AS SIGNED), \
                        COALESCE(USER, ''), \
                        COALESCE(DB, ''), \
                        COALESCE(HOST, ''), \
                        COALESCE(COMMAND, ''), \
                        COALESCE(STATE, ''), \
                        CAST(COALESCE(TIME, 0) AS SIGNED), \
                        COALESCE(INFO, ''), \
                        (ID = CONNECTION_ID()) \
                 FROM information_schema.PROCESSLIST \
                 ORDER BY (COMMAND <> 'Sleep') DESC, TIME DESC \
                 LIMIT 200",
            )
            .fetch_all(&pool)
            .await
            .map_err(|e| e.to_string())?;
            let items = rows
                .into_iter()
                .map(|r| {
                    let cmd: String = r.get(4);
                    let st: String = r.get(5);
                    let state = if cmd.eq_ignore_ascii_case("Sleep") {
                        "idle".to_string()
                    } else if !st.is_empty() {
                        st
                    } else {
                        cmd.to_lowercase()
                    };
                    DbSession {
                        pid: r.get(0),
                        user: r.get(1),
                        database: r.get(2),
                        client: r.get(3),
                        state,
                        wait_event: String::new(),
                        duration_secs: r.get::<i64, _>(6).max(0),
                        query: r.get(7),
                        is_self: r.get::<i64, _>(8) != 0,
                    }
                })
                .collect();
            Ok(SessionsResponse {
                supported: true,
                note: String::new(),
                items,
            })
        }
        Engine::Sqlite => Ok(SessionsResponse {
            supported: false,
            note: "SQLite is an embedded file database without server sessions.".into(),
            items: Vec::new(),
        }),
    }
}

pub async fn kill_session(conn: &Connection, pid: i64, terminate: bool) -> Result<bool, String> {
    if pid <= 0 {
        return Err("Invalid session PID".into());
    }
    match conn.engine {
        Engine::Postgres => {
            let pool = pg_pool(conn, None).await?;
            let pid32 = i32::try_from(pid).map_err(|_| "PID out of range".to_string())?;
            let sql = if terminate {
                "SELECT pg_terminate_backend($1)"
            } else {
                "SELECT pg_cancel_backend($1)"
            };
            let ok: Option<bool> = sqlx::query_scalar(sql)
                .bind(pid32)
                .fetch_one(&pool)
                .await
                .map_err(|e| e.to_string())?;
            Ok(ok.unwrap_or(false))
        }
        Engine::Mysql => {
            let pool = mysql_pool(conn, None).await?;
            let sql = if terminate {
                format!("KILL {pid}")
            } else {
                format!("KILL QUERY {pid}")
            };
            sqlx::query(AssertSqlSafe(sql))
                .execute(&pool)
                .await
                .map_err(|e| e.to_string())?;
            Ok(true)
        }
        Engine::Sqlite => Err("SQLite does not support server session termination.".into()),
    }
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

    #[test]
    fn column_defaults_never_carry_sql_of_their_own() {
        assert_eq!(safe_default_expr(Engine::Postgres, "42"), "42");
        assert_eq!(safe_default_expr(Engine::Postgres, "now()"), "now()");
        assert_eq!(safe_default_expr(Engine::Postgres, "'it''s'"), "'it''s'");
        assert_eq!(
            safe_default_expr(Engine::Postgres, "'a'); DROP TABLE x; --'"),
            "'''a''); DROP TABLE x; --'''"
        );
        assert_eq!(
            safe_default_expr(Engine::Mysql, "'a\\'); DROP TABLE x; --'"),
            "'\\'a\\\\\\'); DROP TABLE x; --\\''"
        );
        assert_eq!(safe_default_expr(Engine::Sqlite, "inf"), "'inf'");
    }

    #[tokio::test]
    async fn sqlite_end_to_end_crud_query_and_export() {
        let dir = std::env::temp_dir().join(format!("rast-db-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let mut conn = Connection::new("c1".into(), Engine::Sqlite, 0);
        conn.name = "Test SQLite".into();
        conn.file_path = dir.join("demo.db").display().to_string();

        let test_res = test_connection(&dir, &conn).await.unwrap();
        assert!(test_res.ok && test_res.version.starts_with("SQLite"));

        let created = crate::sql::run_script(
            &conn,
            "main",
            "CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, role TEXT)",
        )
        .await
        .unwrap();
        assert_eq!(created.results[0].rows_affected, Some(0));

        let mut row = BTreeMap::new();
        row.insert("name".into(), Value::String("Enricko".into()));
        row.insert("role".into(), Value::String("admin".into()));
        insert_row(&dir, &conn, "main", "main", "users", &row)
            .await
            .unwrap();

        let tables = list_tables(&dir, &conn, "main").await.unwrap();
        assert_eq!(tables.len(), 1);
        assert_eq!(tables[0].name, "users");
        assert_eq!(tables[0].row_count, Some(1));

        let st = table_structure(&dir, &conn, "main", "main", "users")
            .await
            .unwrap();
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
                filters: Vec::new(),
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
        assert_eq!(
            update_row(&dir, &conn, "main", "main", "users", &pk, &upd)
                .await
                .unwrap(),
            1
        );

        let q = crate::sql::run_script(&conn, "main", "SELECT name, role FROM users")
            .await
            .unwrap();
        assert_eq!(q.results[0].columns, vec!["name", "role"]);
        assert_eq!(q.results[0].rows[0][1], Value::String("owner".into()));

        let (csv, _) = export_table(&dir, &conn, "main", "main", "users", "csv")
            .await
            .unwrap();
        assert!(csv.contains("id,name,role") && csv.contains("Enricko,owner"));

        assert_eq!(
            delete_row(&dir, &conn, "main", "main", "users", &pk)
                .await
                .unwrap(),
            1
        );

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
        insert_row(&dir, &conn, "main", "main", "notes", &note)
            .await
            .unwrap();
        truncate_table(&dir, &conn, "main", "main", "notes")
            .await
            .unwrap();
        let after_trunc = list_tables(&dir, &conn, "main").await.unwrap();
        let notes_tbl = after_trunc.iter().find(|t| t.name == "notes").unwrap();
        assert_eq!(notes_tbl.row_count, Some(0));
        drop_table(&dir, &conn, "main", "main", "notes")
            .await
            .unwrap();
        let after_drop = list_tables(&dir, &conn, "main").await.unwrap();
        assert!(!after_drop.iter().any(|t| t.name == "notes"));

        crate::pool::forget("c1").await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn sqlite_filters_ddl_schema_edits_and_batch_delete() {
        let dir = std::env::temp_dir().join(format!("rast-db-ddl-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let mut conn = Connection::new("c2".into(), Engine::Sqlite, 0);
        conn.name = "DDL SQLite".into();
        conn.file_path = dir.join("ddl.db").display().to_string();

        create_table(
            &dir,
            &conn,
            "main",
            "main",
            "products",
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
                    name: "name".into(),
                    data_type: "TEXT".into(),
                    nullable: false,
                    primary_key: false,
                    auto_increment: false,
                    default_value: String::new(),
                },
                NewColumnDef {
                    name: "price".into(),
                    data_type: "REAL".into(),
                    nullable: true,
                    primary_key: false,
                    auto_increment: false,
                    default_value: String::new(),
                },
            ],
        )
        .await
        .unwrap();

        // Add column, rename column, create index, inspect DDL.
        add_column(
            &dir,
            &conn,
            "main",
            "main",
            "products",
            &NewColumnDef {
                name: "sku".into(),
                data_type: "TEXT".into(),
                nullable: true,
                primary_key: false,
                auto_increment: false,
                default_value: String::new(),
            },
        )
        .await
        .unwrap();
        alter_column(
            &dir,
            &conn,
            "main",
            "main",
            "products",
            &AlterColumnInput {
                old_name: "sku".into(),
                name: "code".into(),
                data_type: "TEXT".into(),
                nullable: true,
                default_value: String::new(),
            },
        )
        .await
        .unwrap();
        create_index(
            &conn,
            "main",
            "main",
            "products",
            "idx_products_code",
            &["code".into()],
            true,
        )
        .await
        .unwrap();

        let ddl = table_ddl(&dir, &conn, "main", "main", "products")
            .await
            .unwrap();
        assert!(ddl.contains("CREATE TABLE") && ddl.contains("idx_products_code"));

        // Insert rows and test structured filters.
        for (name, price, code) in [
            ("Apple", Some("1.5"), Some("A1")),
            ("Banana", Some("12.0"), None),
            ("Cherry", None, Some("C3")),
        ] {
            let mut row = BTreeMap::new();
            row.insert("name".into(), Value::String(name.into()));
            row.insert(
                "price".into(),
                price
                    .map(|s| Value::String(s.into()))
                    .unwrap_or(Value::Null),
            );
            row.insert(
                "code".into(),
                code.map(|s| Value::String(s.into())).unwrap_or(Value::Null),
            );
            insert_row(&dir, &conn, "main", "main", "products", &row)
                .await
                .unwrap();
        }

        let gt = table_rows(
            &dir,
            &conn,
            RowsQuery {
                database: "main".into(),
                schema: "main".into(),
                table: "products".into(),
                limit: 50,
                offset: 0,
                order_by: Some("id".into()),
                order_dir: "asc".into(),
                search: None,
                filters: vec![ColumnFilter {
                    column: "price".into(),
                    op: "gt".into(),
                    value: "5".into(),
                }],
            },
        )
        .await
        .unwrap();
        assert_eq!(gt.total, 1);
        assert_eq!(gt.rows[0]["name"], Value::String("Banana".into()));

        let nulls = table_rows(
            &dir,
            &conn,
            RowsQuery {
                database: "main".into(),
                schema: "main".into(),
                table: "products".into(),
                limit: 50,
                offset: 0,
                order_by: None,
                order_dir: "asc".into(),
                search: None,
                filters: vec![ColumnFilter {
                    column: "code".into(),
                    op: "is_null".into(),
                    value: String::new(),
                }],
            },
        )
        .await
        .unwrap();
        assert_eq!(nulls.total, 1);

        // Duplicate table with data and rename it.
        duplicate_table(
            &dir,
            &conn,
            "main",
            "main",
            "products",
            "products_copy",
            true,
        )
        .await
        .unwrap();
        rename_table(&dir, &conn, "main", "main", "products_copy", "items")
            .await
            .unwrap();
        let items = table_rows(
            &dir,
            &conn,
            RowsQuery {
                database: "main".into(),
                schema: "main".into(),
                table: "items".into(),
                limit: 50,
                offset: 0,
                order_by: None,
                order_dir: "asc".into(),
                search: None,
                filters: Vec::new(),
            },
        )
        .await
        .unwrap();
        assert_eq!(items.total, 3);

        // Batch delete two rows.
        let mut pk1 = BTreeMap::new();
        pk1.insert("id".into(), Value::String("1".into()));
        let mut pk2 = BTreeMap::new();
        pk2.insert("id".into(), Value::String("2".into()));
        let deleted = delete_rows_batch(&dir, &conn, "main", "main", "items", &[pk1, pk2])
            .await
            .unwrap();
        assert_eq!(deleted, 2);

        // Drop index and column.
        drop_index(&dir, &conn, "main", "main", "products", "idx_products_code")
            .await
            .unwrap();
        drop_column(&dir, &conn, "main", "main", "products", "code")
            .await
            .unwrap();
        let st = table_structure(&dir, &conn, "main", "main", "products")
            .await
            .unwrap();
        assert!(!st.columns.iter().any(|c| c.name == "code"));
        assert!(st.indexes.is_empty());

        crate::pool::forget("c2").await;
        let _ = std::fs::remove_dir_all(&dir);
    }
}
