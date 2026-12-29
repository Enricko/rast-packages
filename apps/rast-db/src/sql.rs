//! The SQL editor's runs: a script gives one result per statement, read as
//! a stream so a large SELECT stops at the row limit instead of filling the
//! memory; EXPLAIN shows a statement's plan without running it.

use std::time::Instant;

use futures_util::{StreamExt as _, TryStreamExt as _};
use serde::Serialize;
use serde_json::Value;
use sqlx::{
    mysql::{MySqlDatabaseError, MySqlRow},
    postgres::{PgDatabaseError, PgErrorPosition, PgRow},
    sqlite::SqliteRow,
    AssertSqlSafe, Column as _, Either, Executor as _, Row as _, SqlSafeStr as _, Statement as _,
};

use crate::{
    engine::{decode_mysql_cell, decode_pg_cell, decode_sqlite_cell},
    model::{Connection, Engine},
    pool::{mysql_pool, pg_pool, sqlite_pool},
};

/// Rows kept per result; the rest is counted as "more".
pub const MAX_ROWS: usize = 1000;
/// Results kept per script (a script of 10,000 INSERTs keeps a summary).
const MAX_RESULTS: usize = 50;

#[derive(Debug, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ResultSet {
    pub columns: Vec<String>,
    pub rows: Vec<Vec<Value>>,
    /// More rows came than were kept.
    pub truncated: bool,
    /// For statements without rows (INSERT, UPDATE, CREATE …).
    pub rows_affected: Option<u64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScriptResult {
    pub results: Vec<ResultSet>,
    /// Statements that ran, including those whose results were not kept.
    pub statements: usize,
    pub elapsed_ms: u64,
}

trait Decode {
    fn cell(&self, i: usize) -> Value;
}
impl Decode for PgRow {
    fn cell(&self, i: usize) -> Value {
        decode_pg_cell(self, i)
    }
}
impl Decode for MySqlRow {
    fn cell(&self, i: usize) -> Value {
        decode_mysql_cell(self, i)
    }
}
impl Decode for SqliteRow {
    fn cell(&self, i: usize) -> Value {
        decode_sqlite_cell(self, i)
    }
}

/// What the database said about `sql`, in its own words: PostgreSQL's
/// detail and hint with it, and the place, as "Line 3, column 8" at the end.
fn said(error: &sqlx::Error, sql: &str) -> String {
    let sqlx::Error::Database(db) = error else {
        return error.to_string();
    };
    let mut text = db.message().to_string();
    if let Some(pg) = db.try_downcast_ref::<PgDatabaseError>() {
        for (label, more) in [("Detail", pg.detail()), ("Hint", pg.hint())] {
            if let Some(more) = more {
                text.push_str(&format!("\n{label}: {more}"));
            }
        }
        if let Some(PgErrorPosition::Original(at)) = pg.position() {
            let (line, column) = place(sql, at);
            text.push_str(&format!("\nLine {line}, column {column}"));
        }
    } else if let Some(my) = db.try_downcast_ref::<MySqlDatabaseError>() {
        text.push_str(&format!(" ({})", my.number()));
    }
    text
}

/// Line and column of a character of `sql`, all counted from 1.
fn place(sql: &str, at: usize) -> (usize, usize) {
    let (mut line, mut column) = (1, 1);
    for c in sql.chars().take(at.saturating_sub(1)) {
        if c == '\n' {
            line += 1;
            column = 1;
        } else {
            column += 1;
        }
    }
    (line, column)
}

/// Fold a `fetch_many` stream into results: rows arrive before the summary
/// that ends their statement.
async fn collect<R, Q, S>(
    sql: &str,
    mut stream: S,
    affected: impl Fn(&Q) -> u64,
) -> Result<(Vec<ResultSet>, usize), String>
where
    R: sqlx::Row + Decode,
    S: futures_util::Stream<Item = Result<Either<Q, R>, sqlx::Error>> + Unpin,
{
    let mut results = Vec::new();
    let mut current = ResultSet::default();
    let mut had_rows = false;
    let mut statements = 0usize;
    while let Some(item) = stream.try_next().await.map_err(|e| said(&e, sql))? {
        match item {
            Either::Right(row) => {
                if !had_rows {
                    current.columns = row.columns().iter().map(|c| c.name().to_string()).collect();
                    had_rows = true;
                }
                if current.rows.len() < MAX_ROWS {
                    current
                        .rows
                        .push((0..current.columns.len()).map(|i| row.cell(i)).collect());
                } else {
                    current.truncated = true;
                }
            }
            Either::Left(done) => {
                statements += 1;
                if !had_rows {
                    current.rows_affected = Some(affected(&done));
                }
                if results.len() < MAX_RESULTS {
                    results.push(std::mem::take(&mut current));
                } else {
                    current = ResultSet::default();
                }
                had_rows = false;
            }
        }
    }
    if had_rows {
        statements += 1;
        results.push(current);
    }
    Ok((results, statements))
}

pub async fn run_script(
    conn: &Connection,
    database: &str,
    sql: &str,
) -> Result<ScriptResult, String> {
    let sql = sql.trim();
    if sql.is_empty() {
        return Err("Write a SQL statement first".into());
    }
    let started = Instant::now();
    let text = sql.to_string();
    let (mut results, statements) = match conn.engine {
        Engine::Postgres => {
            let pool = pg_pool(conn, Some(database)).await?;
            let stream = sqlx::raw_sql(AssertSqlSafe(text.clone())).fetch_many(&pool);
            let (mut results, n) =
                collect(sql, stream.boxed(), |d: &sqlx::postgres::PgQueryResult| {
                    d.rows_affected()
                })
                .await?;
            // A SELECT without rows still shows its columns.
            if n == 1 && results.len() == 1 && results[0].columns.is_empty() && returns_rows(sql) {
                if let Ok(prepared) = (&pool).prepare(AssertSqlSafe(text).into_sql_str()).await {
                    results[0].columns = prepared
                        .columns()
                        .iter()
                        .map(|c| c.name().to_string())
                        .collect();
                    results[0].rows_affected = None;
                }
            }
            (results, n)
        }
        Engine::Mysql => {
            let pool = mysql_pool(conn, Some(database)).await?;
            let stream = sqlx::raw_sql(AssertSqlSafe(text.clone())).fetch_many(&pool);
            let (mut results, n) =
                collect(sql, stream.boxed(), |d: &sqlx::mysql::MySqlQueryResult| {
                    d.rows_affected()
                })
                .await?;
            if n == 1 && results.len() == 1 && results[0].columns.is_empty() && returns_rows(sql) {
                if let Ok(prepared) = (&pool).prepare(AssertSqlSafe(text).into_sql_str()).await {
                    results[0].columns = prepared
                        .columns()
                        .iter()
                        .map(|c| c.name().to_string())
                        .collect();
                    results[0].rows_affected = None;
                }
            }
            (results, n)
        }
        Engine::Sqlite => {
            let pool = sqlite_pool(conn).await?;
            let stream = sqlx::raw_sql(AssertSqlSafe(text.clone())).fetch_many(&pool);
            let (mut results, n) = collect(
                sql,
                stream.boxed(),
                |d: &sqlx::sqlite::SqliteQueryResult| d.rows_affected(),
            )
            .await?;
            if n == 1 && results.len() == 1 && results[0].columns.is_empty() && returns_rows(sql) {
                if let Ok(prepared) = (&pool).prepare(AssertSqlSafe(text).into_sql_str()).await {
                    results[0].columns = prepared
                        .columns()
                        .iter()
                        .map(|c| c.name().to_string())
                        .collect();
                    results[0].rows_affected = None;
                }
            }
            (results, n)
        }
    };
    if results.is_empty() {
        results.push(ResultSet {
            rows_affected: Some(0),
            ..Default::default()
        });
    }
    Ok(ScriptResult {
        results,
        statements,
        elapsed_ms: started.elapsed().as_millis() as u64,
    })
}

fn returns_rows(sql: &str) -> bool {
    let first = sql
        .trim_start()
        .trim_start_matches('(')
        .split_whitespace()
        .next()
        .unwrap_or("")
        .to_ascii_uppercase();
    matches!(
        first.as_str(),
        "SELECT"
            | "WITH"
            | "SHOW"
            | "EXPLAIN"
            | "DESCRIBE"
            | "DESC"
            | "PRAGMA"
            | "TABLE"
            | "VALUES"
    )
}

/// One statement's plan as text: PostgreSQL's EXPLAIN, MySQL's tree (its
/// table for MariaDB), SQLite's query plan drawn as a tree.
pub async fn explain(conn: &Connection, database: &str, sql: &str) -> Result<String, String> {
    let statement = sql.trim().trim_end_matches(';').trim();
    if statement.is_empty() {
        return Err("Put the cursor in a statement to explain".into());
    }
    if statement.contains(';') && looks_like_many(statement) {
        return Err("EXPLAIN shows one statement at a time: select just one".into());
    }
    match conn.engine {
        Engine::Postgres => {
            let pool = pg_pool(conn, Some(database)).await?;
            let rows = sqlx::raw_sql(AssertSqlSafe(format!(
                "EXPLAIN (VERBOSE, COSTS) {statement}"
            )))
            .fetch_all(&pool)
            .await
            .map_err(|e| e.to_string())?;
            Ok(rows
                .iter()
                .map(|r| r.try_get::<String, _>(0).unwrap_or_default())
                .collect::<Vec<_>>()
                .join("\n"))
        }
        Engine::Mysql => {
            let pool = mysql_pool(conn, Some(database)).await?;
            match sqlx::raw_sql(AssertSqlSafe(format!("EXPLAIN FORMAT=TREE {statement}")))
                .fetch_all(&pool)
                .await
            {
                Ok(rows) => Ok(rows
                    .iter()
                    .map(|r| match decode_mysql_cell(r, 0) {
                        Value::String(s) => s,
                        other => other.to_string(),
                    })
                    .collect::<Vec<_>>()
                    .join("\n")),
                // MariaDB and MySQL before 8.0.16: the classic table.
                Err(_) => {
                    let rows = sqlx::raw_sql(AssertSqlSafe(format!("EXPLAIN {statement}")))
                        .fetch_all(&pool)
                        .await
                        .map_err(|e| e.to_string())?;
                    Ok(table_text(&rows, decode_mysql_cell))
                }
            }
        }
        Engine::Sqlite => {
            let pool = sqlite_pool(conn).await?;
            let rows = sqlx::raw_sql(AssertSqlSafe(format!("EXPLAIN QUERY PLAN {statement}")))
                .fetch_all(&pool)
                .await
                .map_err(|e| e.to_string())?;
            let nodes: Vec<(i64, i64, String)> = rows
                .iter()
                .map(|r| {
                    (
                        r.try_get::<i64, _>(0).unwrap_or(0),
                        r.try_get::<i64, _>(1).unwrap_or(0),
                        r.try_get::<String, _>(3).unwrap_or_default(),
                    )
                })
                .collect();
            Ok(sqlite_plan_tree(&nodes))
        }
    }
}

fn looks_like_many(sql: &str) -> bool {
    // A ';' inside quotes is part of the statement.
    let mut quote: Option<char> = None;
    for c in sql.chars() {
        match (quote, c) {
            (None, '\'' | '"' | '`') => quote = Some(c),
            (Some(q), c) if c == q => quote = None,
            (None, ';') => return true,
            _ => {}
        }
    }
    false
}

fn table_text<R: sqlx::Row>(rows: &[R], cell: impl Fn(&R, usize) -> Value) -> String {
    let Some(first) = rows.first() else {
        return String::new();
    };
    let names: Vec<String> = first
        .columns()
        .iter()
        .map(|c| c.name().to_string())
        .collect();
    let mut lines = vec![names.join(" | ")];
    for row in rows {
        let cells: Vec<String> = (0..names.len())
            .map(|i| match cell(row, i) {
                Value::Null => "NULL".into(),
                Value::String(s) => s,
                other => other.to_string(),
            })
            .collect();
        lines.push(cells.join(" | "));
    }
    lines.join("\n")
}

/// SQLite gives (id, parent, detail) rows; draw them indented.
fn sqlite_plan_tree(nodes: &[(i64, i64, String)]) -> String {
    fn walk(nodes: &[(i64, i64, String)], parent: i64, depth: usize, out: &mut Vec<String>) {
        for (id, p, detail) in nodes {
            if *p == parent {
                out.push(format!(
                    "{}{}{detail}",
                    "   ".repeat(depth),
                    if depth == 0 { "" } else { "└─ " }
                ));
                walk(nodes, *id, depth + 1, out);
            }
        }
    }
    let mut out = vec!["QUERY PLAN".to_string()];
    walk(nodes, 0, 0, &mut out);
    out.join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sqlite_plans_draw_as_trees_and_semicolons_in_quotes_are_one_statement() {
        let plan = sqlite_plan_tree(&[
            (2, 0, "SCAN a".into()),
            (5, 0, "SEARCH b USING INDEX i (x=?)".into()),
            (9, 5, "USE TEMP B-TREE".into()),
        ]);
        assert_eq!(
            plan,
            "QUERY PLAN\nSCAN a\nSEARCH b USING INDEX i (x=?)\n   └─ USE TEMP B-TREE"
        );
        assert!(!looks_like_many("SELECT ';' FROM t"));
        assert!(looks_like_many("SELECT 1; SELECT 2"));
    }

    #[test]
    fn a_character_of_a_script_has_a_line_and_a_column() {
        let sql = "select é,\n  statu\nfrom t";
        assert_eq!(place(sql, 1), (1, 1));
        assert_eq!(place(sql, 8), (1, 8));
        assert_eq!(place(sql, 13), (2, 3), "characters, not bytes");
        assert_eq!(place(sql, 999), (3, 7), "past the end");
    }

    #[tokio::test]
    async fn a_mistake_is_told_in_the_databases_words() {
        let dir = std::env::temp_dir().join(format!("rast-db-said-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let mut conn = Connection::new("said-test".into(), Engine::Sqlite, 0);
        conn.file_path = dir.join("s.db").display().to_string();
        let error = run_script(&conn, "main", "select nope").await.unwrap_err();
        assert_eq!(error, "no such column: nope");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn scripts_give_one_result_per_statement_and_stop_at_the_row_limit() {
        let dir = std::env::temp_dir().join(format!("rast-db-sql-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let mut conn = Connection::new("sql-test".into(), Engine::Sqlite, 0);
        conn.name = "t".into();
        conn.file_path = dir.join("s.db").display().to_string();
        let out = run_script(
            &conn,
            "main",
            "CREATE TABLE n (x INTEGER); \
             WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 1500) \
             INSERT INTO n SELECT x FROM c; \
             SELECT x FROM n ORDER BY x; SELECT x FROM n WHERE x < 0;",
        )
        .await
        .unwrap();
        assert_eq!(out.statements, 4);
        assert_eq!(out.results.len(), 4);
        assert_eq!(out.results[1].rows_affected, Some(1500));
        assert_eq!(out.results[2].rows.len(), MAX_ROWS);
        assert!(out.results[2].truncated);
        assert_eq!(out.results[2].columns, vec!["x"]);
        let plan = explain(&conn, "main", "SELECT * FROM n WHERE x = 3")
            .await
            .unwrap();
        assert!(plan.starts_with("QUERY PLAN\nSCAN n"), "{plan}");
        let empty = run_script(&conn, "main", "SELECT x FROM n WHERE x < 0")
            .await
            .unwrap();
        assert_eq!(empty.results[0].columns, vec!["x"]);
        crate::pool::forget("sql-test").await;
        let _ = std::fs::remove_dir_all(dir);
    }
}
