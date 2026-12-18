//! Data and SQL dump import:
//! * Tabular import (CSV / JSON / NDJSON): rows arrive in batches and go in
//!   atomically per batch as multi-row INSERTs, with optional duplicate
//!   handling (`error` / `skip` / `replace`).
//! * SQL dump import: executes parsed statements either inside one atomic
//!   transaction or statement-by-statement with optional continue-on-error.

use std::time::Instant;

use serde::{Deserialize, Serialize};
use sqlx::{AssertSqlSafe, Row as _};

use crate::{
    model::{quote_mysql, quote_pg, validate_ident, Connection, Engine},
    pool::{mysql_pool, pg_pool, sqlite_pool},
};

/// Rows in one tabular import request.
pub const MAX_BATCH_ROWS: usize = 5000;
/// Statements in one SQL dump request.
pub const MAX_SQL_STATEMENTS: usize = 5000;
/// Bound values in one INSERT (PostgreSQL allows 65,535; SQLite 32,766).
const MAX_PARAMS: usize = 30_000;

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ConflictMode {
    #[default]
    Error,
    Skip,
    Replace,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportBatch {
    pub database: String,
    #[serde(default)]
    pub schema: String,
    pub table: String,
    pub columns: Vec<String>,
    /// Cells as text; null for NULL.
    pub rows: Vec<Vec<Option<String>>>,
    #[serde(default)]
    pub on_conflict: ConflictMode,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SqlImportBatch {
    #[serde(default)]
    pub database: String,
    pub statements: Vec<String>,
    #[serde(default = "default_true")]
    pub transactional: bool,
    #[serde(default)]
    pub continue_on_error: bool,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SqlImportError {
    pub index: usize,
    pub sql_preview: String,
    pub message: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SqlImportResult {
    pub executed: usize,
    pub failed: usize,
    pub rows_affected: u64,
    pub elapsed_ms: u64,
    pub rolled_back: bool,
    pub errors: Vec<SqlImportError>,
}

fn check(batch: &ImportBatch) -> Result<(), String> {
    validate_ident(&batch.table, "table")?;
    if batch.columns.is_empty() || batch.columns.len() > 1000 {
        return Err("Choose 1–1000 columns to import".into());
    }
    for column in &batch.columns {
        validate_ident(column, "column")?;
    }
    let mut seen = std::collections::HashSet::new();
    if !batch.columns.iter().all(|c| seen.insert(c)) {
        return Err("A column is chosen twice".into());
    }
    if batch.rows.len() > MAX_BATCH_ROWS {
        return Err(format!("Send at most {MAX_BATCH_ROWS} rows at a time"));
    }
    if let Some(bad) = batch
        .rows
        .iter()
        .position(|r| r.len() != batch.columns.len())
    {
        return Err(format!(
            "Row {} has {} cells; the import has {} columns",
            bad + 1,
            batch.rows[bad].len(),
            batch.columns.len()
        ));
    }
    Ok(())
}

/// Rows per INSERT for this many columns.
fn chunk_rows(columns: usize) -> usize {
    (MAX_PARAMS / columns.max(1)).clamp(1, 1000)
}

fn placeholders(rows: usize, columns: usize, numbered: bool, casts: &[String]) -> String {
    let mut out = Vec::with_capacity(rows);
    let mut n = 0;
    for _ in 0..rows {
        let cells: Vec<String> = (0..columns)
            .map(|c| {
                n += 1;
                if numbered {
                    format!("(${n}::text)::{}", casts[c])
                } else {
                    "?".to_string()
                }
            })
            .collect();
        out.push(format!("({})", cells.join(", ")));
    }
    out.join(", ")
}

/// Insert one batch; answers how many rows went in.
pub async fn import_rows(conn: &Connection, batch: &ImportBatch) -> Result<u64, String> {
    check(batch)?;
    if batch.rows.is_empty() {
        return Ok(0);
    }
    let per = chunk_rows(batch.columns.len());
    let mut inserted = 0u64;
    match conn.engine {
        Engine::Postgres => {
            let schema = if batch.schema.trim().is_empty() {
                "public"
            } else {
                batch.schema.trim()
            };
            let pool = pg_pool(conn, Some(&batch.database)).await?;
            let target = format!("{}.{}", quote_pg(schema), quote_pg(&batch.table));
            // Each value is cast from text to its column's exact type, so
            // enums, arrays, JSON and dates take their text forms.
            let types = sqlx::query(
                "SELECT a.attname::text, format_type(a.atttypid, a.atttypmod) \
                 FROM pg_attribute a WHERE a.attrelid = $1::regclass \
                 AND a.attnum > 0 AND NOT a.attisdropped",
            )
            .bind(&target)
            .fetch_all(&pool)
            .await
            .map_err(|e| e.to_string())?;
            let casts: Vec<String> = batch
                .columns
                .iter()
                .map(|c| {
                    types
                        .iter()
                        .find(|r| r.get::<String, _>(0) == *c)
                        .map(|r| r.get::<String, _>(1))
                        .ok_or_else(|| format!("{} has no column {c}", batch.table))
                })
                .collect::<Result<_, _>>()?;
            let cols = batch
                .columns
                .iter()
                .map(|c| quote_pg(c))
                .collect::<Vec<_>>()
                .join(", ");
            let conflict_suffix = match batch.on_conflict {
                ConflictMode::Error => String::new(),
                ConflictMode::Skip => " ON CONFLICT DO NOTHING".to_string(),
                ConflictMode::Replace => {
                    let pk_rows = sqlx::query(
                        "SELECT a.attname::text \
                         FROM pg_index i \
                         JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey) \
                         WHERE i.indrelid = $1::regclass AND i.indisprimary \
                         ORDER BY array_position(i.indkey, a.attnum)",
                    )
                    .bind(&target)
                    .fetch_all(&pool)
                    .await
                    .map_err(|e| e.to_string())?;
                    let pk_cols: Vec<String> =
                        pk_rows.into_iter().map(|r| r.get::<String, _>(0)).collect();
                    if pk_cols.is_empty() || !pk_cols.iter().all(|pk| batch.columns.contains(pk)) {
                        return Err(
                            "Replace on PostgreSQL requires the table's primary key columns in the import mapping."
                                .into(),
                        );
                    }
                    let conflict_cols = pk_cols
                        .iter()
                        .map(|c| quote_pg(c))
                        .collect::<Vec<_>>()
                        .join(", ");
                    let updates: Vec<String> = batch
                        .columns
                        .iter()
                        .filter(|c| !pk_cols.contains(c))
                        .map(|c| {
                            let q = quote_pg(c);
                            format!("{q} = EXCLUDED.{q}")
                        })
                        .collect();
                    if updates.is_empty() {
                        format!(" ON CONFLICT ({conflict_cols}) DO NOTHING")
                    } else {
                        format!(
                            " ON CONFLICT ({conflict_cols}) DO UPDATE SET {}",
                            updates.join(", ")
                        )
                    }
                }
            };
            let mut tx = pool.begin().await.map_err(|e| e.to_string())?;
            for (i, chunk) in batch.rows.chunks(per).enumerate() {
                let sql = format!(
                    "INSERT INTO {target} ({cols}) VALUES {}{conflict_suffix}",
                    placeholders(chunk.len(), batch.columns.len(), true, &casts)
                );
                let mut q = sqlx::query(AssertSqlSafe(sql));
                for row in chunk {
                    for cell in row {
                        q = q.bind(cell.clone());
                    }
                }
                let done = q
                    .execute(&mut *tx)
                    .await
                    .map_err(|e| at_rows(i * per, chunk.len(), &e.to_string()))?;
                inserted += done.rows_affected();
            }
            tx.commit().await.map_err(|e| e.to_string())?;
        }
        Engine::Mysql => {
            let pool = mysql_pool(conn, Some(&batch.database)).await?;
            let target = format!(
                "{}.{}",
                quote_mysql(&batch.database),
                quote_mysql(&batch.table)
            );
            let cols = batch
                .columns
                .iter()
                .map(|c| quote_mysql(c))
                .collect::<Vec<_>>()
                .join(", ");
            let verb = match batch.on_conflict {
                ConflictMode::Error => "INSERT INTO",
                ConflictMode::Skip => "INSERT IGNORE INTO",
                ConflictMode::Replace => "REPLACE INTO",
            };
            let mut tx = pool.begin().await.map_err(|e| e.to_string())?;
            for (i, chunk) in batch.rows.chunks(per).enumerate() {
                let sql = format!(
                    "{verb} {target} ({cols}) VALUES {}",
                    placeholders(chunk.len(), batch.columns.len(), false, &[])
                );
                let mut q = sqlx::query(AssertSqlSafe(sql));
                for row in chunk {
                    for cell in row {
                        q = q.bind(cell.clone());
                    }
                }
                let done = q
                    .execute(&mut *tx)
                    .await
                    .map_err(|e| at_rows(i * per, chunk.len(), &e.to_string()))?;
                inserted += done.rows_affected();
            }
            tx.commit().await.map_err(|e| e.to_string())?;
        }
        Engine::Sqlite => {
            let pool = sqlite_pool(conn).await?;
            let cols = batch
                .columns
                .iter()
                .map(|c| quote_pg(c))
                .collect::<Vec<_>>()
                .join(", ");
            let target = quote_pg(&batch.table);
            let verb = match batch.on_conflict {
                ConflictMode::Error => "INSERT INTO",
                ConflictMode::Skip => "INSERT OR IGNORE INTO",
                ConflictMode::Replace => "INSERT OR REPLACE INTO",
            };
            let mut tx = pool.begin().await.map_err(|e| e.to_string())?;
            for (i, chunk) in batch.rows.chunks(per).enumerate() {
                let sql = format!(
                    "{verb} {target} ({cols}) VALUES {}",
                    placeholders(chunk.len(), batch.columns.len(), false, &[])
                );
                let mut q = sqlx::query(AssertSqlSafe(sql));
                for row in chunk {
                    for cell in row {
                        q = q.bind(cell.clone());
                    }
                }
                let done = q
                    .execute(&mut *tx)
                    .await
                    .map_err(|e| at_rows(i * per, chunk.len(), &e.to_string()))?;
                inserted += done.rows_affected();
            }
            tx.commit().await.map_err(|e| e.to_string())?;
        }
    }
    Ok(inserted)
}

fn preview_sql(stmt: &str) -> String {
    let one_line: String = stmt.split_whitespace().collect::<Vec<_>>().join(" ");
    if one_line.chars().count() > 140 {
        format!("{}…", one_line.chars().take(140).collect::<String>())
    } else {
        one_line
    }
}

/// Run a parsed SQL dump batch either atomically in a single transaction or
/// statement-by-statement (optionally continuing past errors).
pub async fn import_sql(
    conn: &Connection,
    batch: &SqlImportBatch,
) -> Result<SqlImportResult, String> {
    if batch.statements.is_empty() {
        return Err("No SQL statements to import".into());
    }
    if batch.statements.len() > MAX_SQL_STATEMENTS {
        return Err(format!(
            "Send at most {MAX_SQL_STATEMENTS} statements per request"
        ));
    }
    let started = Instant::now();
    let mut executed = 0usize;
    let mut failed = 0usize;
    let mut rows_affected = 0u64;
    let mut errors = Vec::new();
    let mut rolled_back = false;

    macro_rules! run_on_pool {
        ($pool:expr) => {{
            if batch.transactional {
                let mut tx = $pool.begin().await.map_err(|e| e.to_string())?;
                let mut err_hit = false;
                for (index, raw) in batch.statements.iter().enumerate() {
                    let stmt = raw.trim();
                    if stmt.is_empty() {
                        continue;
                    }
                    match sqlx::raw_sql(AssertSqlSafe(stmt.to_string()))
                        .execute(&mut *tx)
                        .await
                    {
                        Ok(done) => {
                            executed += 1;
                            rows_affected += done.rows_affected();
                        }
                        Err(err) => {
                            failed += 1;
                            errors.push(SqlImportError {
                                index,
                                sql_preview: preview_sql(stmt),
                                message: err.to_string(),
                            });
                            err_hit = true;
                            break;
                        }
                    }
                }
                if err_hit {
                    let _ = tx.rollback().await;
                    rolled_back = true;
                } else {
                    tx.commit().await.map_err(|e| e.to_string())?;
                }
            } else {
                for (index, raw) in batch.statements.iter().enumerate() {
                    let stmt = raw.trim();
                    if stmt.is_empty() {
                        continue;
                    }
                    match sqlx::raw_sql(AssertSqlSafe(stmt.to_string()))
                        .execute(&$pool)
                        .await
                    {
                        Ok(done) => {
                            executed += 1;
                            rows_affected += done.rows_affected();
                        }
                        Err(err) => {
                            failed += 1;
                            errors.push(SqlImportError {
                                index,
                                sql_preview: preview_sql(stmt),
                                message: err.to_string(),
                            });
                            if !batch.continue_on_error {
                                break;
                            }
                        }
                    }
                }
            }
        }};
    }

    match conn.engine {
        Engine::Postgres => {
            let pool = pg_pool(conn, Some(&batch.database)).await?;
            run_on_pool!(pool);
        }
        Engine::Mysql => {
            let pool = mysql_pool(conn, Some(&batch.database)).await?;
            run_on_pool!(pool);
        }
        Engine::Sqlite => {
            let pool = sqlite_pool(conn).await?;
            run_on_pool!(pool);
        }
    }

    Ok(SqlImportResult {
        executed,
        failed,
        rows_affected,
        elapsed_ms: started.elapsed().as_millis() as u64,
        rolled_back,
        errors,
    })
}

fn at_rows(first: usize, count: usize, err: &str) -> String {
    format!(
        "Rows {}–{} of this batch: {err}. Nothing from this batch was imported.",
        first + 1,
        first + count
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn placeholders_number_and_cast_for_postgres() {
        let casts = vec!["integer".to_string(), "text".to_string()];
        assert_eq!(
            placeholders(2, 2, true, &casts),
            "(($1::text)::integer, ($2::text)::text), (($3::text)::integer, ($4::text)::text)"
        );
        assert_eq!(placeholders(1, 3, false, &[]), "(?, ?, ?)");
        assert_eq!(chunk_rows(1), 1000);
        assert_eq!(chunk_rows(100), 300);
    }

    #[tokio::test]
    async fn sqlite_imports_a_batch_atomically() {
        let dir = std::env::temp_dir().join(format!("rast-db-import-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let mut conn = Connection::new("import-test".into(), Engine::Sqlite, 0);
        conn.name = "t".into();
        conn.file_path = dir.join("i.db").display().to_string();
        crate::sql::run_script(
            &conn,
            "main",
            "CREATE TABLE p (id INTEGER PRIMARY KEY, name TEXT NOT NULL)",
        )
        .await
        .unwrap();
        let batch = ImportBatch {
            database: "main".into(),
            schema: String::new(),
            table: "p".into(),
            columns: vec!["id".into(), "name".into()],
            rows: (1..=2500)
                .map(|i| vec![Some(i.to_string()), Some(format!("n{i}"))])
                .collect(),
            on_conflict: ConflictMode::Error,
        };
        assert_eq!(import_rows(&conn, &batch).await.unwrap(), 2500);
        // Skip duplicates ignores conflicting PKs and inserts new ones.
        let skip_batch = ImportBatch {
            database: "main".into(),
            schema: String::new(),
            table: "p".into(),
            columns: vec!["id".into(), "name".into()],
            rows: vec![
                vec![Some("1".into()), Some("changed".into())],
                vec![Some("2501".into()), Some("new".into())],
            ],
            on_conflict: ConflictMode::Skip,
        };
        assert_eq!(import_rows(&conn, &skip_batch).await.unwrap(), 1);
        // Replace overwrites conflicting PKs.
        let replace_batch = ImportBatch {
            database: "main".into(),
            schema: String::new(),
            table: "p".into(),
            columns: vec!["id".into(), "name".into()],
            rows: vec![vec![Some("1".into()), Some("updated".into())]],
            on_conflict: ConflictMode::Replace,
        };
        assert_eq!(import_rows(&conn, &replace_batch).await.unwrap(), 1);
        let check_one = crate::sql::run_script(&conn, "main", "SELECT name FROM p WHERE id = 1")
            .await
            .unwrap();
        assert_eq!(
            check_one.results[0].rows[0][0],
            serde_json::json!("updated")
        );
        // A bad row stops its whole batch.
        let bad = ImportBatch {
            rows: vec![
                vec![Some("9001".into()), Some("ok".into())],
                vec![Some("9002".into()), None],
            ],
            ..batch
        };
        let err = import_rows(&conn, &bad).await.unwrap_err();
        assert!(err.contains("Nothing from this batch"), "{err}");
        let out = crate::sql::run_script(&conn, "main", "SELECT COUNT(*) FROM p")
            .await
            .unwrap();
        assert_eq!(out.results[0].rows[0][0], serde_json::json!(2501));
        crate::pool::forget("import-test").await;
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn sqlite_import_sql_transactional_and_continue() {
        let dir = std::env::temp_dir().join(format!("rast-db-import-sql-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let mut conn = Connection::new("import-sql-test".into(), Engine::Sqlite, 0);
        conn.name = "t".into();
        conn.file_path = dir.join("s.db").display().to_string();

        // Atomic transaction rolls back when a later statement fails.
        let atomic = import_sql(
            &conn,
            &SqlImportBatch {
                database: "main".into(),
                statements: vec![
                    "CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT NOT NULL)".into(),
                    "INSERT INTO items VALUES (1, 'a')".into(),
                    "INSERT INTO items VALUES (2, NULL)".into(),
                ],
                transactional: true,
                continue_on_error: false,
            },
        )
        .await
        .unwrap();
        assert!(atomic.rolled_back);
        assert_eq!(atomic.failed, 1);
        assert_eq!(atomic.errors.len(), 1);
        assert_eq!(atomic.errors[0].index, 2);
        // Table creation was rolled back.
        assert!(crate::sql::run_script(&conn, "main", "SELECT * FROM items")
            .await
            .is_err());

        // Non-transactional with continue_on_error runs valid statements around failures.
        let partial = import_sql(
            &conn,
            &SqlImportBatch {
                database: "main".into(),
                statements: vec![
                    "CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT NOT NULL)".into(),
                    "INSERT INTO items VALUES (1, 'a')".into(),
                    "INSERT INTO items VALUES (2, NULL)".into(),
                    "INSERT INTO items VALUES (3, 'c')".into(),
                ],
                transactional: false,
                continue_on_error: true,
            },
        )
        .await
        .unwrap();
        assert!(!partial.rolled_back);
        assert_eq!(partial.executed, 3);
        assert_eq!(partial.failed, 1);
        assert_eq!(partial.errors.len(), 1);
        let cnt = crate::sql::run_script(&conn, "main", "SELECT COUNT(*) FROM items")
            .await
            .unwrap();
        assert_eq!(cnt.results[0].rows[0][0], serde_json::json!(2));

        crate::pool::forget("import-sql-test").await;
        let _ = std::fs::remove_dir_all(dir);
    }
}
