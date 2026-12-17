//! CSV import: the window reads the file and sends its rows in batches;
//! each batch goes into the table in one transaction, as multi-row INSERTs.

use serde::Deserialize;
use sqlx::{AssertSqlSafe, Row as _};

use crate::{
    model::{quote_mysql, quote_pg, validate_ident, Connection, Engine},
    pool::{mysql_pool, pg_pool, sqlite_pool},
};

/// Rows in one request.
pub const MAX_BATCH_ROWS: usize = 5000;
/// Bound values in one INSERT (PostgreSQL allows 65,535; SQLite 32,766).
const MAX_PARAMS: usize = 30_000;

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
            let mut tx = pool.begin().await.map_err(|e| e.to_string())?;
            for (i, chunk) in batch.rows.chunks(per).enumerate() {
                let sql = format!(
                    "INSERT INTO {target} ({cols}) VALUES {}",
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
            let mut tx = pool.begin().await.map_err(|e| e.to_string())?;
            for (i, chunk) in batch.rows.chunks(per).enumerate() {
                let sql = format!(
                    "INSERT INTO {target} ({cols}) VALUES {}",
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
            let mut tx = pool.begin().await.map_err(|e| e.to_string())?;
            for (i, chunk) in batch.rows.chunks(per).enumerate() {
                let sql = format!(
                    "INSERT INTO {target} ({cols}) VALUES {}",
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
        };
        assert_eq!(import_rows(&conn, &batch).await.unwrap(), 2500);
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
        assert_eq!(out.results[0].rows[0][0], serde_json::json!(2500));
        crate::pool::forget("import-test").await;
        let _ = std::fs::remove_dir_all(dir);
    }
}
