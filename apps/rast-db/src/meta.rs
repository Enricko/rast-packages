//! A database's map: its tables and views with their columns, and the
//! foreign keys between them. The SQL editor completes names from it and
//! the ER diagram draws it.

use serde::Serialize;
use sqlx::{AssertSqlSafe, Row as _};

use crate::{
    model::{Connection, Engine},
    pool::{mysql_pool, pg_pool, sqlite_pool},
};

/// Columns read at most (a database with more shows the first ones).
const MAX_COLUMNS: i64 = 20_000;

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct MapColumn {
    pub name: String,
    pub data_type: String,
    pub nullable: bool,
    pub primary_key: bool,
    /// All of it as its database writes it after the name, and PostgreSQL's
    /// and SQLite's default by itself: for the comparison (`definitions`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub definition: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_value: Option<String>,
}

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct MapTable {
    pub schema: String,
    pub name: String,
    /// `table` or `view`.
    pub kind: String,
    pub columns: Vec<MapColumn>,
    /// The statements that make it, for the comparison (`definitions`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub create: Option<String>,
}

#[derive(Debug, Serialize, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MapForeignKey {
    pub name: String,
    pub schema: String,
    pub table: String,
    pub columns: Vec<String>,
    pub ref_schema: String,
    pub ref_table: String,
    pub ref_columns: Vec<String>,
    /// `NO ACTION`, `CASCADE`, `SET NULL`, `SET DEFAULT` or `RESTRICT`.
    pub on_delete: String,
    pub on_update: String,
}

#[derive(Debug, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SchemaMap {
    pub tables: Vec<MapTable>,
    pub foreign_keys: Vec<MapForeignKey>,
    pub truncated: bool,
}

/// Rows of (schema, table, kind, column, type, nullable, primary key), in
/// order, grouped into tables.
fn group(rows: Vec<(String, String, String, String, String, bool, bool)>) -> (Vec<MapTable>, bool) {
    let truncated = rows.len() as i64 >= MAX_COLUMNS;
    let mut tables: Vec<MapTable> = Vec::new();
    for (schema, table, kind, column, data_type, nullable, primary_key) in rows {
        let same = tables
            .last()
            .is_some_and(|t| t.schema == schema && t.name == table);
        if !same {
            tables.push(MapTable {
                schema,
                name: table,
                kind,
                columns: Vec::new(),
                create: None,
            });
        }
        if let Some(last) = tables.last_mut() {
            last.columns.push(MapColumn {
                name: column,
                data_type,
                nullable,
                primary_key,
                definition: None,
                default_value: None,
            });
        }
    }
    (tables, truncated)
}

/// Rows of name, schema, table, column, ref schema, ref table, ref column,
/// on delete and on update, in key order, grouped into keys.
type KeyRow = [String; 9];

fn group_keys(rows: Vec<KeyRow>) -> Vec<MapForeignKey> {
    let mut keys: Vec<MapForeignKey> = Vec::new();
    for row in rows {
        let [name, schema, table, column, ref_schema, ref_table, ref_column, on_delete, on_update] =
            row;
        let same = keys
            .last()
            .is_some_and(|k| k.name == name && k.schema == schema && k.table == table);
        if !same {
            keys.push(MapForeignKey {
                name,
                schema,
                table,
                columns: Vec::new(),
                ref_schema,
                ref_table,
                ref_columns: Vec::new(),
                on_delete,
                on_update,
            });
        }
        if let Some(last) = keys.last_mut() {
            last.columns.push(column);
            last.ref_columns.push(ref_column);
        }
    }
    keys
}

pub async fn schema_map(
    conn: &Connection,
    database: &str,
    schema: &str,
) -> Result<SchemaMap, String> {
    match conn.engine {
        Engine::Postgres => {
            let pool = pg_pool(conn, Some(database)).await?;
            let rows = sqlx::query(
                "SELECT n.nspname::text, c.relname::text, \
                        CASE WHEN c.relkind IN ('v', 'm') THEN 'view' ELSE 'table' END, \
                        a.attname::text, format_type(a.atttypid, a.atttypmod), NOT a.attnotnull, \
                        EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = c.oid \
                                AND i.indisprimary AND a.attnum = ANY (i.indkey)) \
                 FROM pg_class c \
                 JOIN pg_namespace n ON n.oid = c.relnamespace \
                 JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped \
                 WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f') \
                   AND n.nspname NOT IN ('pg_catalog', 'information_schema') \
                   AND n.nspname NOT LIKE 'pg\\_toast%' AND n.nspname NOT LIKE 'pg\\_temp%' \
                   AND ($1 = '' OR n.nspname = $1) \
                 ORDER BY n.nspname, c.relname, a.attnum \
                 LIMIT $2",
            )
            .bind(schema)
            .bind(MAX_COLUMNS)
            .fetch_all(&pool)
            .await
            .map_err(|e| e.to_string())?;
            let rows = rows
                .iter()
                .map(|r| {
                    (
                        r.get::<String, _>(0),
                        r.get::<String, _>(1),
                        r.get::<String, _>(2),
                        r.get::<String, _>(3),
                        r.get::<String, _>(4),
                        r.get::<bool, _>(5),
                        r.get::<bool, _>(6),
                    )
                })
                .collect();
            let (tables, truncated) = group(rows);
            let keys = sqlx::query(
                "SELECT con.conname::text, n.nspname::text, c.relname::text, a.attname::text, \
                        rn.nspname::text, rc.relname::text, ra.attname::text, \
                        CASE con.confdeltype WHEN 'c' THEN 'CASCADE' WHEN 'n' THEN 'SET NULL' \
                          WHEN 'd' THEN 'SET DEFAULT' WHEN 'r' THEN 'RESTRICT' ELSE 'NO ACTION' END, \
                        CASE con.confupdtype WHEN 'c' THEN 'CASCADE' WHEN 'n' THEN 'SET NULL' \
                          WHEN 'd' THEN 'SET DEFAULT' WHEN 'r' THEN 'RESTRICT' ELSE 'NO ACTION' END \
                 FROM pg_constraint con \
                 JOIN pg_class c ON c.oid = con.conrelid \
                 JOIN pg_namespace n ON n.oid = c.relnamespace \
                 JOIN pg_class rc ON rc.oid = con.confrelid \
                 JOIN pg_namespace rn ON rn.oid = rc.relnamespace \
                 CROSS JOIN LATERAL unnest(con.conkey, con.confkey) WITH ORDINALITY AS k(attnum, refnum, ord) \
                 JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.attnum \
                 JOIN pg_attribute ra ON ra.attrelid = con.confrelid AND ra.attnum = k.refnum \
                 WHERE con.contype = 'f' AND ($1 = '' OR n.nspname = $1) \
                 ORDER BY n.nspname, c.relname, con.conname, k.ord",
            )
            .bind(schema)
            .fetch_all(&pool)
            .await
            .map_err(|e| e.to_string())?;
            let keys = keys
                .iter()
                .map(|r| std::array::from_fn(|i| r.get::<String, _>(i)))
                .collect();
            Ok(SchemaMap {
                tables,
                foreign_keys: group_keys(keys),
                truncated,
            })
        }
        Engine::Mysql => {
            let pool = mysql_pool(conn, Some(database)).await?;
            let rows = sqlx::query(
                "SELECT CAST(c.TABLE_SCHEMA AS CHAR), CAST(c.TABLE_NAME AS CHAR), \
                        CAST(IF(t.TABLE_TYPE = 'VIEW', 'view', 'table') AS CHAR), \
                        CAST(c.COLUMN_NAME AS CHAR), CAST(c.COLUMN_TYPE AS CHAR), \
                        CAST(c.IS_NULLABLE AS CHAR), CAST(c.COLUMN_KEY AS CHAR) \
                 FROM information_schema.COLUMNS c \
                 JOIN information_schema.TABLES t \
                   ON t.TABLE_SCHEMA = c.TABLE_SCHEMA AND t.TABLE_NAME = c.TABLE_NAME \
                 WHERE c.TABLE_SCHEMA = ? \
                 ORDER BY c.TABLE_NAME, c.ORDINAL_POSITION \
                 LIMIT ?",
            )
            .bind(database)
            .bind(MAX_COLUMNS)
            .fetch_all(&pool)
            .await
            .map_err(|e| e.to_string())?;
            let rows = rows
                .iter()
                .map(|r| {
                    (
                        r.get::<String, _>(0),
                        r.get::<String, _>(1),
                        r.get::<String, _>(2),
                        r.get::<String, _>(3),
                        r.get::<String, _>(4),
                        r.get::<String, _>(5) == "YES",
                        r.get::<String, _>(6) == "PRI",
                    )
                })
                .collect();
            let (tables, truncated) = group(rows);
            let keys = sqlx::query(
                "SELECT CAST(k.CONSTRAINT_NAME AS CHAR), CAST(k.TABLE_SCHEMA AS CHAR), \
                        CAST(k.TABLE_NAME AS CHAR), CAST(k.COLUMN_NAME AS CHAR), \
                        CAST(k.REFERENCED_TABLE_SCHEMA AS CHAR), \
                        CAST(k.REFERENCED_TABLE_NAME AS CHAR), \
                        CAST(k.REFERENCED_COLUMN_NAME AS CHAR), \
                        CAST(COALESCE(r.DELETE_RULE, 'NO ACTION') AS CHAR), \
                        CAST(COALESCE(r.UPDATE_RULE, 'NO ACTION') AS CHAR) \
                 FROM information_schema.KEY_COLUMN_USAGE k \
                 LEFT JOIN information_schema.REFERENTIAL_CONSTRAINTS r \
                   ON r.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA AND r.TABLE_NAME = k.TABLE_NAME \
                  AND r.CONSTRAINT_NAME = k.CONSTRAINT_NAME \
                 WHERE k.TABLE_SCHEMA = ? AND k.REFERENCED_TABLE_NAME IS NOT NULL \
                 ORDER BY k.TABLE_NAME, k.CONSTRAINT_NAME, k.ORDINAL_POSITION",
            )
            .bind(database)
            .fetch_all(&pool)
            .await
            .map_err(|e| e.to_string())?;
            let keys = keys
                .iter()
                .map(|r| std::array::from_fn(|i| r.get::<String, _>(i)))
                .collect();
            Ok(SchemaMap {
                tables,
                foreign_keys: group_keys(keys),
                truncated,
            })
        }
        Engine::Sqlite => {
            let pool = sqlite_pool(conn).await?;
            let rows = sqlx::query(AssertSqlSafe(format!(
                "SELECT 'main', m.name, m.type, p.name, p.type, p.\"notnull\" = 0, p.pk > 0 \
                 FROM sqlite_master m JOIN pragma_table_info(m.name) p \
                 WHERE m.type IN ('table', 'view') AND m.name NOT LIKE 'sqlite\\_%' ESCAPE '\\' \
                 ORDER BY m.name, p.cid LIMIT {MAX_COLUMNS}"
            )))
            .fetch_all(&pool)
            .await
            .map_err(|e| e.to_string())?;
            let rows = rows
                .iter()
                .map(|r| {
                    (
                        r.get::<String, _>(0),
                        r.get::<String, _>(1),
                        r.get::<String, _>(2),
                        r.get::<String, _>(3),
                        r.try_get::<String, _>(4).unwrap_or_default(),
                        r.get::<bool, _>(5),
                        r.get::<bool, _>(6),
                    )
                })
                .collect();
            let (tables, truncated) = group(rows);
            let keys = sqlx::query(
                "SELECT 'fk' || f.id, 'main', m.name, f.\"from\", 'main', f.\"table\", \
                        COALESCE(f.\"to\", ''), f.on_delete, f.on_update \
                 FROM sqlite_master m JOIN pragma_foreign_key_list(m.name) f \
                 WHERE m.type = 'table' ORDER BY m.name, f.id, f.seq",
            )
            .fetch_all(&pool)
            .await
            .map_err(|e| e.to_string())?;
            let keys = keys
                .iter()
                .map(|r| std::array::from_fn(|i| r.get::<String, _>(i)))
                .collect();
            Ok(SchemaMap {
                tables,
                foreign_keys: group_keys(keys),
                truncated,
            })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn sqlite_maps_tables_columns_and_keys() {
        let dir = std::env::temp_dir().join(format!("rast-db-meta-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let mut conn = Connection::new("meta-test".into(), Engine::Sqlite, 0);
        conn.name = "t".into();
        conn.file_path = dir.join("m.db").display().to_string();
        crate::sql::run_script(
            &conn,
            "main",
            "CREATE TABLE a (id INTEGER PRIMARY KEY, name TEXT NOT NULL); \
             CREATE TABLE b (id INTEGER PRIMARY KEY, a_id INTEGER REFERENCES a(id) ON DELETE CASCADE, note TEXT); \
             CREATE VIEW v AS SELECT name FROM a;",
        )
        .await
        .unwrap();
        let map = schema_map(&conn, "main", "").await.unwrap();
        let names: Vec<_> = map
            .tables
            .iter()
            .map(|t| (t.name.as_str(), t.kind.as_str()))
            .collect();
        assert_eq!(names, vec![("a", "table"), ("b", "table"), ("v", "view")]);
        assert!(map.tables[0].columns[0].primary_key);
        assert!(!map.tables[0].columns[1].nullable);
        assert_eq!(
            map.foreign_keys,
            vec![MapForeignKey {
                name: "fk0".into(),
                schema: "main".into(),
                table: "b".into(),
                columns: vec!["a_id".into()],
                ref_schema: "main".into(),
                ref_table: "a".into(),
                ref_columns: vec!["id".into()],
                on_delete: "CASCADE".into(),
                on_update: "NO ACTION".into(),
            }]
        );
        crate::pool::forget("meta-test").await;
        let _ = std::fs::remove_dir_all(dir);
    }
}
