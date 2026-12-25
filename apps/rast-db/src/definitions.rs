//! Each table and column as its database writes them in SQL, on top of the
//! map (`meta`). The comparison of two databases needs them whole: MySQL's
//! `MODIFY COLUMN` takes `NOT NULL`, the default and `AUTO_INCREMENT` away
//! when the statement leaves them out.

use std::collections::HashMap;

use sqlx::{AssertSqlSafe, Row as _};

use crate::{
    backup::pg_server_major,
    meta::{MapColumn, SchemaMap},
    model::{quote_mysql, quote_pg, Connection, Engine},
    pool::{mysql_pool, pg_pool, sqlite_pool},
};

/// What one column is, in the words of its database.
#[derive(Debug, Default, Clone, PartialEq)]
struct Column {
    definition: String,
    default_value: Option<String>,
}

/// By schema and table: the statements that make it, without its foreign
/// keys, and its columns by name.
#[derive(Debug, Default)]
struct Table {
    create: String,
    columns: HashMap<String, Column>,
}

type Tables = HashMap<(String, String), Table>;

/// Adds the definitions to every table of `map` (views have none).
pub async fn add(
    conn: &Connection,
    database: &str,
    schema: &str,
    map: &mut SchemaMap,
) -> Result<(), String> {
    let mut found = match conn.engine {
        Engine::Postgres => postgres(conn, database, schema).await?,
        Engine::Mysql => mysql(conn, database, map).await?,
        Engine::Sqlite => sqlite(conn, map).await?,
    };
    for table in &mut map.tables {
        let key = (table.schema.clone(), table.name.clone());
        let Some(mut known) = found.remove(&key) else {
            continue;
        };
        for column in &mut table.columns {
            if let Some(whole) = known.columns.remove(&column.name) {
                column.definition = Some(whole.definition);
                column.default_value = whole.default_value;
            }
        }
        table.create = Some(known.create).filter(|sql| !sql.is_empty());
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// PostgreSQL

/// One column as `pg_attribute` has it.
#[derive(Debug, Default)]
struct PgColumn {
    data_type: String,
    not_null: bool,
    /// The default, or what a generated column is computed from.
    expression: Option<String>,
    /// `a` always, `d` by default, else empty.
    identity: String,
    /// `s` stored, `v` virtual, else empty.
    generated: String,
    /// Its default counts on a sequence that belongs to it.
    serial: bool,
    collation: Option<String>,
}

impl PgColumn {
    fn whole(&self) -> Column {
        let serial = match (self.serial, self.data_type.as_str()) {
            (true, "smallint") => Some("smallserial"),
            (true, "integer") => Some("serial"),
            (true, "bigint") => Some("bigserial"),
            _ => None,
        };
        let mut sql = serial.unwrap_or(&self.data_type).to_string();
        if let Some(collation) = &self.collation {
            sql.push_str(&format!(" COLLATE {collation}"));
        }
        let expression = self.expression.as_deref().unwrap_or_default();
        let mut default_value = None;
        if !self.generated.is_empty() {
            let kept = if self.generated == "v" {
                "VIRTUAL"
            } else {
                "STORED"
            };
            sql.push_str(&format!(" GENERATED ALWAYS AS ({expression}) {kept}"));
        } else if !self.identity.is_empty() {
            let when = if self.identity == "a" {
                "ALWAYS"
            } else {
                "BY DEFAULT"
            };
            sql.push_str(&format!(" GENERATED {when} AS IDENTITY"));
        } else if serial.is_none() && !expression.is_empty() {
            sql.push_str(&format!(" DEFAULT {expression}"));
            default_value = Some(expression.to_string());
        }
        if self.not_null {
            sql.push_str(" NOT NULL");
        }
        Column {
            definition: sql,
            default_value,
        }
    }
}

async fn postgres(conn: &Connection, database: &str, schema: &str) -> Result<Tables, String> {
    let major = pg_server_major(conn, database).await?;
    let pool = pg_pool(conn, Some(database)).await?;
    // Older servers do not have these columns.
    let identity = if major >= 10 {
        "a.attidentity::text"
    } else {
        "''"
    };
    let generated = if major >= 12 {
        "a.attgenerated::text"
    } else {
        "''"
    };
    let in_parts = if major >= 10 {
        "c.relispartition"
    } else {
        "false"
    };
    let from = "FROM pg_class c \
         JOIN pg_namespace n ON n.oid = c.relnamespace \
          AND n.nspname NOT IN ('pg_catalog', 'information_schema') \
          AND n.nspname NOT LIKE 'pg\\_toast%' AND n.nspname NOT LIKE 'pg\\_temp%' \
          AND ($1 = '' OR n.nspname = $1)";
    let columns = sqlx::query(AssertSqlSafe(format!(
        "SELECT n.nspname::text, c.relname::text, c.relkind = 'p' OR {in_parts}, \
                a.attname::text, format_type(a.atttypid, a.atttypmod), a.attnotnull, \
                pg_get_expr(d.adbin, d.adrelid), {identity}, {generated}, \
                COALESCE(pg_get_expr(d.adbin, d.adrelid) LIKE 'nextval(%' \
                  AND pg_get_serial_sequence( \
                        quote_ident(n.nspname) || '.' || quote_ident(c.relname), a.attname \
                      ) IS NOT NULL, false), \
                (SELECT quote_ident(cn.nspname) || '.' || quote_ident(co.collname) \
                 FROM pg_collation co JOIN pg_namespace cn ON cn.oid = co.collnamespace \
                 JOIN pg_type t ON t.oid = a.atttypid \
                 WHERE co.oid = a.attcollation AND a.attcollation <> t.typcollation) \
         {from} \
         JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped \
         LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum \
         WHERE c.relkind IN ('r', 'p') \
         ORDER BY n.nspname, c.relname, a.attnum"
    )))
    .bind(schema)
    .fetch_all(&pool)
    .await
    .map_err(|e| e.to_string())?;
    // By themselves and with the word CONSTRAINT: PRIMARY KEY (id), CHECK (…).
    let constraints = sqlx::query(AssertSqlSafe(format!(
        "SELECT n.nspname::text, c.relname::text, con.conname::text, pg_get_constraintdef(con.oid) \
         {from} JOIN pg_constraint con ON con.conrelid = c.oid \
         WHERE c.relkind = 'r' AND con.contype IN ('p', 'u', 'c', 'x') \
         ORDER BY n.nspname, c.relname, con.contype <> 'p', con.conname"
    )))
    .bind(schema)
    .fetch_all(&pool)
    .await
    .map_err(|e| e.to_string())?;
    let indexes = sqlx::query(AssertSqlSafe(format!(
        "SELECT n.nspname::text, c.relname::text, pg_get_indexdef(i.indexrelid) \
         {from} JOIN pg_index i ON i.indrelid = c.oid \
         WHERE c.relkind = 'r' AND NOT EXISTS \
               (SELECT 1 FROM pg_constraint con \
                WHERE con.conindid = i.indexrelid AND con.contype IN ('p', 'u', 'x')) \
         ORDER BY n.nspname, c.relname, i.indexrelid"
    )))
    .bind(schema)
    .fetch_all(&pool)
    .await
    .map_err(|e| e.to_string())?;

    let mut tables = Tables::new();
    let mut bodies: Vec<((String, String), bool, Vec<String>)> = Vec::new();
    let mut place: HashMap<(String, String), usize> = HashMap::new();
    for r in &columns {
        let key = (r.get::<String, _>(0), r.get::<String, _>(1));
        let name: String = r.get(3);
        let whole = PgColumn {
            data_type: r.get(4),
            not_null: r.get(5),
            expression: r.get(6),
            identity: r.get(7),
            generated: r.get(8),
            serial: r.get(9),
            collation: r.get(10),
        }
        .whole();
        let at = *place.entry(key.clone()).or_insert_with(|| {
            bodies.push((key.clone(), r.get(2), Vec::new()));
            bodies.len() - 1
        });
        bodies[at]
            .2
            .push(format!("  {} {}", quote_pg(&name), whole.definition));
        let table = tables.entry(key).or_default();
        table.columns.insert(name, whole);
    }
    for r in &constraints {
        let key = (r.get::<String, _>(0), r.get::<String, _>(1));
        if let Some(at) = place.get(&key) {
            let (name, says): (String, String) = (r.get(2), r.get(3));
            bodies[*at]
                .2
                .push(format!("  CONSTRAINT {} {says}", quote_pg(&name)));
        }
    }
    for (key, parted, lines) in bodies {
        let name = pg_table(&key.0, &key.1);
        let table = tables.entry(key).or_default();
        table.create = if parted {
            // A line for a person: what belongs together is in its backup.
            format!(
                "-- Table {name} is split into partitions: copy it with a backup of its structure."
            )
        } else {
            format!("CREATE TABLE {name} (\n{}\n);", lines.join(",\n"))
        };
    }
    for r in &indexes {
        let key = (r.get::<String, _>(0), r.get::<String, _>(1));
        if let Some(table) = tables.get_mut(&key) {
            let says: String = r.get(2);
            table.create.push_str(&format!("\n\n{says};"));
        }
    }
    Ok(tables)
}

/// `public` goes without saying, as in the rest of the window.
fn pg_table(schema: &str, table: &str) -> String {
    if schema == "public" {
        quote_pg(table)
    } else {
        format!("{}.{}", quote_pg(schema), quote_pg(table))
    }
}

// ---------------------------------------------------------------------------
// MySQL and MariaDB

async fn mysql(conn: &Connection, database: &str, map: &SchemaMap) -> Result<Tables, String> {
    let pool = mysql_pool(conn, Some(database)).await?;
    let mut tables = Tables::new();
    for table in map.tables.iter().filter(|t| t.kind == "table") {
        let sql = format!(
            "SHOW CREATE TABLE {}.{}",
            quote_mysql(database),
            quote_mysql(&table.name)
        );
        let row = sqlx::query(AssertSqlSafe(sql))
            .fetch_one(&pool)
            .await
            .map_err(|e| e.to_string())?;
        let says: String = row.try_get(1).map_err(|e| e.to_string())?;
        tables.insert(
            (table.schema.clone(), table.name.clone()),
            mysql_table(&says),
        );
    }
    Ok(tables)
}

/// What `SHOW CREATE TABLE` says, one line per column and key: without the
/// foreign keys, which come after all tables are there, and without the
/// number its next row gets.
fn mysql_table(says: &str) -> Table {
    let mut columns = HashMap::new();
    let mut body: Vec<&str> = Vec::new();
    let mut lines = says.lines();
    let first = lines.next().unwrap_or_default();
    let mut last = String::new();
    for line in lines.by_ref() {
        if line.starts_with(')') {
            last = without_next_number(line);
            break;
        }
        let part = line.strip_suffix(',').unwrap_or(line);
        let inner = part.trim_start();
        if let Some((name, rest)) = backticked(inner) {
            let column = Column {
                definition: one_spelling(rest.trim()),
                default_value: None,
            };
            columns.insert(name, column);
        } else if let Some((_, rest)) = inner.strip_prefix("CONSTRAINT ").and_then(backticked) {
            if rest.trim_start().starts_with("FOREIGN KEY") {
                continue;
            }
        }
        body.push(part);
    }
    let after: String = lines.map(|line| format!("\n{line}")).collect();
    Table {
        create: format!("{first}\n{}\n{last}{after};", body.join(",\n")),
        columns,
    }
}

/// The name in backticks at the start of `text`, and what follows it.
fn backticked(text: &str) -> Option<(String, &str)> {
    let inner = text.strip_prefix('`')?;
    let mut name = String::new();
    let mut chars = inner.char_indices().peekable();
    while let Some((at, c)) = chars.next() {
        if c != '`' {
            name.push(c);
        } else if chars.next_if(|(_, next)| *next == '`').is_some() {
            name.push('`');
        } else {
            return Some((name, &inner[at + 1..]));
        }
    }
    None
}

/// Where `word` stands in `text` outside its quotes: a comment or a default
/// may say anything.
fn outside_quotes(text: &str, word: &str) -> Option<usize> {
    let mut quoted = false;
    text.char_indices().find_map(|(at, c)| {
        if c == '\'' {
            quoted = !quoted;
        }
        (!quoted && text[at..].starts_with(word)).then_some(at)
    })
}

/// MySQL writes `CHARACTER SET utf8mb4 COLLATE utf8mb4_bin` or the second
/// half alone for the same column, by how it was made. The collation says
/// both.
fn one_spelling(definition: &str) -> String {
    let word = " CHARACTER SET ";
    let Some(at) = outside_quotes(definition, word) else {
        return definition.to_string();
    };
    let rest = &definition[at + word.len()..];
    match rest.split_once(' ') {
        Some((_, after)) if after.starts_with("COLLATE ") => {
            format!("{} {after}", &definition[..at])
        }
        _ => definition.to_string(),
    }
}

fn without_next_number(line: &str) -> String {
    let word = " AUTO_INCREMENT=";
    let Some(at) = outside_quotes(line, word) else {
        return line.to_string();
    };
    let rest = line[at + word.len()..].trim_start_matches(|c: char| c.is_ascii_digit());
    format!("{}{rest}", &line[..at])
}

// ---------------------------------------------------------------------------
// SQLite

async fn sqlite(conn: &Connection, map: &SchemaMap) -> Result<Tables, String> {
    let pool = sqlite_pool(conn).await?;
    let statements = sqlx::query(
        "SELECT tbl_name, sql FROM sqlite_master \
         WHERE type IN ('table', 'index') AND sql IS NOT NULL \
         ORDER BY tbl_name, type <> 'table', name",
    )
    .fetch_all(&pool)
    .await
    .map_err(|e| e.to_string())?;
    let mut tables = Tables::new();
    for r in &statements {
        let table = tables
            .entry(("main".to_string(), r.get::<String, _>(0)))
            .or_default();
        if !table.create.is_empty() {
            table.create.push_str("\n\n");
        }
        let sql: String = r.get(1);
        table.create.push_str(sql.trim_end().trim_end_matches(';'));
        table.create.push(';');
    }
    let defaults = sqlx::query(
        "SELECT m.name, p.name, p.dflt_value \
         FROM sqlite_master m JOIN pragma_table_info(m.name) p \
         WHERE m.type = 'table' AND p.dflt_value IS NOT NULL",
    )
    .fetch_all(&pool)
    .await
    .map_err(|e| e.to_string())?;
    let defaults: HashMap<(String, String), String> = defaults
        .iter()
        .map(|r| ((r.get(0), r.get(1)), r.get(2)))
        .collect();
    for table in map.tables.iter().filter(|t| t.kind == "table") {
        let known = tables
            .entry((table.schema.clone(), table.name.clone()))
            .or_default();
        for column in &table.columns {
            let default_value = defaults
                .get(&(table.name.clone(), column.name.clone()))
                .cloned();
            let definition = sqlite_column(column, default_value.as_deref());
            let whole = Column {
                definition,
                default_value,
            };
            known.columns.insert(column.name.clone(), whole);
        }
    }
    Ok(tables)
}

fn sqlite_column(column: &MapColumn, default_value: Option<&str>) -> String {
    let mut words = vec![column.data_type.clone()];
    if !column.nullable {
        words.push("NOT NULL".into());
    }
    if let Some(value) = default_value {
        // In brackets any expression is right; a plain value may go without.
        let plain = value
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-' | '+' | '\'' | '"'));
        words.push(if plain {
            format!("DEFAULT {value}")
        } else {
            format!("DEFAULT ({value})")
        });
    }
    words.retain(|w| !w.is_empty());
    words.join(" ")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mysql_says_each_column_whole() {
        let says = "CREATE TABLE `orders` (\n  \
            `id` int unsigned NOT NULL AUTO_INCREMENT,\n  \
            `na``me` varchar(20) COLLATE utf8mb4_bin DEFAULT 'a, b' COMMENT 'it''s `x`, FOREIGN KEY',\n  \
            `at` datetime DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,\n  \
            PRIMARY KEY (`id`),\n  \
            UNIQUE KEY `u` (`na``me`),\n  \
            KEY `c` (`customer_id`),\n  \
            CONSTRAINT `chk` CHECK ((`id` > 0)),\n  \
            CONSTRAINT `fk` FOREIGN KEY (`customer_id`) REFERENCES `customers` (`id`) ON DELETE CASCADE\n\
            ) ENGINE=InnoDB AUTO_INCREMENT=42 DEFAULT CHARSET=utf8mb4 COMMENT='AUTO_INCREMENT=7'\n\
            /*!50100 PARTITION BY HASH (`id`)\nPARTITIONS 4 */";
        let table = mysql_table(says);
        let whole = |name: &str| table.columns[name].definition.as_str();
        assert_eq!(whole("id"), "int unsigned NOT NULL AUTO_INCREMENT");
        assert_eq!(
            whole("na`me"),
            "varchar(20) COLLATE utf8mb4_bin DEFAULT 'a, b' COMMENT 'it''s `x`, FOREIGN KEY'"
        );
        assert_eq!(
            whole("at"),
            "datetime DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP"
        );
        assert_eq!(table.columns.len(), 3);
        assert!(!table.create.contains("REFERENCES"), "{}", table.create);
        assert!(!table.create.contains("AUTO_INCREMENT=42"));
        let end = "  CONSTRAINT `chk` CHECK ((`id` > 0))\n) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 \
             COMMENT='AUTO_INCREMENT=7'\n/*!50100 PARTITION BY HASH (`id`)\nPARTITIONS 4 */;";
        assert!(table.create.ends_with(end), "{}", table.create);
    }

    #[test]
    fn mysql_columns_have_one_spelling() {
        let long = "enum('a','CHARACTER SET x COLLATE y') CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL";
        let short = "enum('a','CHARACTER SET x COLLATE y') COLLATE utf8mb4_bin NOT NULL";
        assert_eq!(one_spelling(long), short);
        assert_eq!(one_spelling(short), short);
        // Alone it says something.
        let alone = "text CHARACTER SET latin1 COMMENT 'it''s COLLATE '";
        assert_eq!(one_spelling(alone), alone);
        assert_eq!(
            one_spelling("text CHARACTER SET latin1"),
            "text CHARACTER SET latin1"
        );
    }

    #[test]
    fn postgres_columns_say_how_their_numbers_come() {
        let column = |change: fn(&mut PgColumn)| {
            let mut c = PgColumn {
                data_type: "integer".into(),
                not_null: true,
                ..PgColumn::default()
            };
            change(&mut c);
            c.whole()
        };
        let next = "nextval('orders_id_seq'::regclass)";
        let serial = column(|c| {
            c.serial = true;
            c.expression = Some("nextval('orders_id_seq'::regclass)".into());
        });
        assert_eq!(serial.definition, "serial NOT NULL");
        assert_eq!(serial.default_value, None);
        // A sequence that is not the column's own stays named.
        let shared = column(|c| c.expression = Some("nextval('orders_id_seq'::regclass)".into()));
        assert_eq!(
            shared.definition,
            format!("integer DEFAULT {next} NOT NULL")
        );
        assert_eq!(shared.default_value.as_deref(), Some(next));
        let identity = column(|c| c.identity = "d".into());
        assert_eq!(
            identity.definition,
            "integer GENERATED BY DEFAULT AS IDENTITY NOT NULL"
        );
        let computed = column(|c| {
            c.generated = "s".into();
            c.not_null = false;
            c.expression = Some("(a * 2)".into());
        });
        assert_eq!(
            computed.definition,
            "integer GENERATED ALWAYS AS ((a * 2)) STORED"
        );
        assert_eq!(computed.default_value, None);
    }

    #[tokio::test]
    async fn sqlite_gives_its_own_statements() {
        let dir = std::env::temp_dir().join(format!("rast-db-def-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let mut conn = Connection::new("definitions-test".into(), Engine::Sqlite, 0);
        conn.name = "t".into();
        conn.file_path = dir.join("m.db").display().to_string();
        let script = "CREATE TABLE a (id INTEGER PRIMARY KEY, name TEXT NOT NULL DEFAULT 'x', \
                       at TEXT DEFAULT (datetime('now'))); \
                      CREATE INDEX a_name ON a (name); CREATE VIEW v AS SELECT name FROM a;";
        crate::sql::run_script(&conn, "main", script).await.unwrap();
        let mut map = crate::meta::schema_map(&conn, "main", "").await.unwrap();
        assert!(map.tables[0].create.is_none(), "only when asked for");
        add(&conn, "main", "", &mut map).await.unwrap();
        let table = &map.tables[0];
        let create = table.create.as_deref().unwrap();
        assert!(create.starts_with("CREATE TABLE a (id INTEGER PRIMARY KEY"));
        assert!(
            create.ends_with("CREATE INDEX a_name ON a (name);"),
            "{create}"
        );
        let says: Vec<_> = table
            .columns
            .iter()
            .map(|c| c.definition.as_deref().unwrap())
            .collect();
        assert_eq!(
            says,
            [
                "INTEGER",
                "TEXT NOT NULL DEFAULT 'x'",
                "TEXT DEFAULT (datetime('now'))"
            ]
        );
        assert!(map.tables[1].create.is_none(), "a view");
        crate::pool::forget("definitions-test").await;
        let _ = std::fs::remove_dir_all(dir);
    }
}
