//! Users and their access: PostgreSQL roles and MySQL / MariaDB accounts.
//!
//! Access to a database is given as one of four plain levels (none, read,
//! read and write, everything), which become the engine's GRANT and REVOKE
//! statements. Names and passwords go into the SQL only as quoted
//! identifiers and escaped literals.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use sqlx::{AssertSqlSafe, Row as _};

use crate::{
    engine::decode_mysql_cell,
    model::{literal_mysql, literal_pg, quote_mysql, quote_pg, Connection, Engine},
    pool::{mysql_pool, pg_pool},
};

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DbUser {
    pub name: String,
    /// MySQL: the host the account signs in from (`%` = anywhere).
    pub host: String,
    pub can_login: bool,
    pub superuser: bool,
    pub create_db: bool,
    pub create_role: bool,
    /// PostgreSQL: the roles this one is a member of.
    pub member_of: Vec<String>,
    /// MySQL: the sign-in plugin.
    pub plugin: String,
    /// This connection signs in as this user.
    pub current: bool,
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct UserInput {
    pub name: String,
    pub host: String,
    pub password: String,
    pub can_login: Option<bool>,
    pub superuser: Option<bool>,
    pub create_db: Option<bool>,
    pub create_role: Option<bool>,
}

#[derive(Debug, Deserialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Access {
    None,
    Read,
    Write,
    All,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Grants {
    /// The engine's own words: `SHOW GRANTS`, or one line per database.
    pub lines: Vec<String>,
}

fn check_name(name: &str) -> Result<String, String> {
    let name = name.trim();
    if name.is_empty() || name.chars().count() > 63 || name.chars().any(char::is_control) {
        return Err("A user name has 1–63 characters on one line".into());
    }
    Ok(name.to_string())
}

fn check_host(host: &str) -> Result<String, String> {
    let host = host.trim();
    let host = if host.is_empty() { "%" } else { host };
    let ok = host.len() <= 255
        && host
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '%' | '_' | ':' | '-' | '/'));
    if !ok {
        return Err("The host is a name, an IP address, or % for anywhere".into());
    }
    Ok(host.to_string())
}

fn check_password(password: &str) -> Result<(), String> {
    if password.len() > 256 || password.contains('\0') {
        return Err("The password is too long".into());
    }
    Ok(())
}

/// `'user'@'host'` for MySQL statements.
fn account(name: &str, host: &str) -> String {
    format!("{}@{}", literal_mysql(name), literal_mysql(host))
}

/// A database name in a MySQL GRANT: `_` and `%` would be wildcards.
fn grant_db_mysql(database: &str) -> String {
    quote_mysql(
        &database
            .replace('\\', "\\\\")
            .replace('_', "\\_")
            .replace('%', "\\%"),
    )
}

pub async fn list_users(conn: &Connection) -> Result<Vec<DbUser>, String> {
    match conn.engine {
        Engine::Postgres => {
            let pool = pg_pool(conn, None).await?;
            let rows = sqlx::query(
                "SELECT r.rolname::text, r.rolcanlogin, r.rolsuper, r.rolcreatedb, r.rolcreaterole, \
                        ARRAY(SELECT b.rolname::text FROM pg_auth_members m \
                              JOIN pg_roles b ON b.oid = m.roleid WHERE m.member = r.oid \
                              ORDER BY 1), \
                        r.rolname = current_user \
                 FROM pg_roles r WHERE r.rolname !~ '^pg_' ORDER BY r.rolname",
            )
            .fetch_all(&pool)
            .await
            .map_err(|e| e.to_string())?;
            Ok(rows
                .iter()
                .map(|r| DbUser {
                    name: r.get(0),
                    host: String::new(),
                    can_login: r.get(1),
                    superuser: r.get(2),
                    create_db: r.get(3),
                    create_role: r.get(4),
                    member_of: r.get(5),
                    plugin: String::new(),
                    current: r.get(6),
                })
                .collect())
        }
        Engine::Mysql => {
            let pool = mysql_pool(conn, None).await?;
            let current: String = sqlx::query_scalar("SELECT CAST(CURRENT_USER() AS CHAR)")
                .fetch_one(&pool)
                .await
                .unwrap_or_default();
            let rows = match sqlx::query(
                "SELECT CAST(User AS CHAR), CAST(Host AS CHAR), CAST(plugin AS CHAR), \
                        CAST(Super_priv AS CHAR), CAST(Create_priv AS CHAR), \
                        CAST(Create_user_priv AS CHAR) \
                 FROM mysql.user ORDER BY User, Host",
            )
            .fetch_all(&pool)
            .await
            {
                Ok(rows) => rows,
                Err(e) if e.to_string().contains("denied") => {
                    return Err(format!(
                        "This connection's user may not read the server's accounts ({})",
                        current
                    ))
                }
                Err(e) => return Err(e.to_string()),
            };
            Ok(rows
                .iter()
                .map(|r| {
                    let name: String = r.get(0);
                    let host: String = r.get(1);
                    let is_current = current == format!("{name}@{host}");
                    DbUser {
                        name,
                        host,
                        can_login: true,
                        plugin: r.try_get(2).unwrap_or_default(),
                        superuser: r.try_get::<String, _>(3).unwrap_or_default() == "Y",
                        create_db: r.try_get::<String, _>(4).unwrap_or_default() == "Y",
                        create_role: r.try_get::<String, _>(5).unwrap_or_default() == "Y",
                        member_of: Vec::new(),
                        current: is_current,
                    }
                })
                .collect())
        }
        Engine::Sqlite => Err("SQLite has no users: its file's permissions decide".into()),
    }
}

fn pg_flags(input: &UserInput) -> String {
    let mut flags = Vec::new();
    let pick = |flag: Option<bool>, yes: &str, no: &str| {
        flag.map(|f| if f { yes } else { no }.to_string())
    };
    flags.extend(pick(input.can_login, "LOGIN", "NOLOGIN"));
    flags.extend(pick(input.superuser, "SUPERUSER", "NOSUPERUSER"));
    flags.extend(pick(input.create_db, "CREATEDB", "NOCREATEDB"));
    flags.extend(pick(input.create_role, "CREATEROLE", "NOCREATEROLE"));
    flags.join(" ")
}

pub async fn create_user(conn: &Connection, input: &UserInput) -> Result<(), String> {
    let name = check_name(&input.name)?;
    check_password(&input.password)?;
    match conn.engine {
        Engine::Postgres => {
            let pool = pg_pool(conn, None).await?;
            let mut input_flags = UserInput {
                can_login: Some(input.can_login.unwrap_or(true)),
                ..Default::default()
            };
            input_flags.superuser = input.superuser;
            input_flags.create_db = input.create_db;
            input_flags.create_role = input.create_role;
            let mut sql = format!("CREATE ROLE {} {}", quote_pg(&name), pg_flags(&input_flags));
            if !input.password.is_empty() {
                sql.push_str(&format!(" PASSWORD {}", literal_pg(&input.password)));
            }
            sqlx::raw_sql(AssertSqlSafe(sql))
                .execute(&pool)
                .await
                .map_err(|e| e.to_string())?;
            Ok(())
        }
        Engine::Mysql => {
            let host = check_host(&input.host)?;
            let pool = mysql_pool(conn, None).await?;
            let sql = format!(
                "CREATE USER {} IDENTIFIED BY {}",
                account(&name, &host),
                literal_mysql(&input.password)
            );
            sqlx::raw_sql(AssertSqlSafe(sql))
                .execute(&pool)
                .await
                .map_err(|e| e.to_string())?;
            if input.superuser == Some(true) {
                sqlx::raw_sql(AssertSqlSafe(format!(
                    "GRANT ALL PRIVILEGES ON *.* TO {} WITH GRANT OPTION",
                    account(&name, &host)
                )))
                .execute(&pool)
                .await
                .map_err(|e| e.to_string())?;
            } else if input.create_db == Some(true) {
                sqlx::raw_sql(AssertSqlSafe(format!(
                    "GRANT CREATE ON *.* TO {}",
                    account(&name, &host)
                )))
                .execute(&pool)
                .await
                .map_err(|e| e.to_string())?;
            }
            Ok(())
        }
        Engine::Sqlite => Err("SQLite has no users".into()),
    }
}

/// A new password, and for PostgreSQL new abilities.
pub async fn update_user(conn: &Connection, input: &UserInput) -> Result<(), String> {
    let name = check_name(&input.name)?;
    check_password(&input.password)?;
    match conn.engine {
        Engine::Postgres => {
            let pool = pg_pool(conn, None).await?;
            let flags = pg_flags(input);
            let mut sql = format!("ALTER ROLE {} {flags}", quote_pg(&name));
            if !input.password.is_empty() {
                sql.push_str(&format!(" PASSWORD {}", literal_pg(&input.password)));
            }
            if flags.is_empty() && input.password.is_empty() {
                return Ok(());
            }
            sqlx::raw_sql(AssertSqlSafe(sql))
                .execute(&pool)
                .await
                .map_err(|e| e.to_string())?;
            Ok(())
        }
        Engine::Mysql => {
            let host = check_host(&input.host)?;
            if input.password.is_empty() {
                return Ok(());
            }
            let pool = mysql_pool(conn, None).await?;
            sqlx::raw_sql(AssertSqlSafe(format!(
                "ALTER USER {} IDENTIFIED BY {}",
                account(&name, &host),
                literal_mysql(&input.password)
            )))
            .execute(&pool)
            .await
            .map_err(|e| e.to_string())?;
            Ok(())
        }
        Engine::Sqlite => Err("SQLite has no users".into()),
    }
}

pub async fn drop_user(conn: &Connection, name: &str, host: &str) -> Result<(), String> {
    let name = check_name(name)?;
    if name == conn.username.trim() {
        return Err(format!(
            "This connection signs in as {name}: remove it from another connection"
        ));
    }
    match conn.engine {
        Engine::Postgres => {
            let pool = pg_pool(conn, None).await?;
            sqlx::raw_sql(AssertSqlSafe(format!("DROP ROLE {}", quote_pg(&name))))
                .execute(&pool)
                .await
                .map_err(|e| {
                    let msg = e.to_string();
                    if msg.contains("depend") {
                        format!(
                            "{name} still owns objects or has access somewhere: give it no \
                             access to each database first ({msg})"
                        )
                    } else {
                        msg
                    }
                })?;
            Ok(())
        }
        Engine::Mysql => {
            let host = check_host(host)?;
            let pool = mysql_pool(conn, None).await?;
            sqlx::raw_sql(AssertSqlSafe(format!(
                "DROP USER {}",
                account(&name, &host)
            )))
            .execute(&pool)
            .await
            .map_err(|e| e.to_string())?;
            Ok(())
        }
        Engine::Sqlite => Err("SQLite has no users".into()),
    }
}

pub async fn grants(conn: &Connection, name: &str, host: &str) -> Result<Grants, String> {
    let name = check_name(name)?;
    match conn.engine {
        Engine::Postgres => {
            let pool = pg_pool(conn, None).await?;
            let rows = sqlx::query(
                "SELECT d.datname::text, pg_get_userbyid(d.datdba)::text = $1, \
                        has_database_privilege($1, d.datname, 'CONNECT'), \
                        has_database_privilege($1, d.datname, 'CREATE'), \
                        has_database_privilege($1, d.datname, 'TEMPORARY') \
                 FROM pg_database d WHERE NOT d.datistemplate ORDER BY d.datname",
            )
            .bind(&name)
            .fetch_all(&pool)
            .await
            .map_err(|e| e.to_string())?;
            let lines = rows
                .iter()
                .map(|r| {
                    let db: String = r.get(0);
                    let mut what = Vec::new();
                    if r.get::<bool, _>(1) {
                        what.push("owner");
                    }
                    if r.get::<bool, _>(2) {
                        what.push("connect");
                    }
                    if r.get::<bool, _>(3) {
                        what.push("create schemas");
                    }
                    if r.get::<bool, _>(4) {
                        what.push("temporary tables");
                    }
                    if what.is_empty() {
                        format!("{db}: no access")
                    } else {
                        format!("{db}: {}", what.join(", "))
                    }
                })
                .collect();
            Ok(Grants { lines })
        }
        Engine::Mysql => {
            let host = check_host(host)?;
            let pool = mysql_pool(conn, None).await?;
            let rows = sqlx::raw_sql(AssertSqlSafe(format!(
                "SHOW GRANTS FOR {}",
                account(&name, &host)
            )))
            .fetch_all(&pool)
            .await
            .map_err(|e| e.to_string())?;
            Ok(Grants {
                lines: rows
                    .iter()
                    .map(|r| match decode_mysql_cell(r, 0) {
                        Value::String(s) => s,
                        other => other.to_string(),
                    })
                    .collect(),
            })
        }
        Engine::Sqlite => Err("SQLite has no users".into()),
    }
}

/// The statements that give `role` an access level to one PostgreSQL
/// database, run while connected to that database.
fn pg_access_sql(role: &str, database: &str, schemas: &[String], access: Access) -> Vec<String> {
    let r = quote_pg(role);
    let db = quote_pg(database);
    let mut sql = Vec::new();
    // Start from nothing, so a lower level takes away what a higher gave.
    sql.push(format!("REVOKE ALL ON DATABASE {db} FROM {r}"));
    for s in schemas {
        let s = quote_pg(s);
        sql.push(format!("REVOKE ALL ON ALL TABLES IN SCHEMA {s} FROM {r}"));
        sql.push(format!(
            "REVOKE ALL ON ALL SEQUENCES IN SCHEMA {s} FROM {r}"
        ));
        sql.push(format!(
            "REVOKE ALL ON ALL FUNCTIONS IN SCHEMA {s} FROM {r}"
        ));
        sql.push(format!("REVOKE ALL ON SCHEMA {s} FROM {r}"));
        sql.push(format!(
            "ALTER DEFAULT PRIVILEGES IN SCHEMA {s} REVOKE ALL ON TABLES FROM {r}"
        ));
        sql.push(format!(
            "ALTER DEFAULT PRIVILEGES IN SCHEMA {s} REVOKE ALL ON SEQUENCES FROM {r}"
        ));
    }
    let (tables, sequences, schema_rights, db_rights) = match access {
        Access::None => return sql,
        Access::Read => ("SELECT", "SELECT", "USAGE", "CONNECT"),
        Access::Write => (
            "SELECT, INSERT, UPDATE, DELETE",
            "USAGE, SELECT, UPDATE",
            "USAGE",
            "CONNECT, TEMPORARY",
        ),
        Access::All => ("ALL", "ALL", "ALL", "ALL"),
    };
    sql.push(format!("GRANT {db_rights} ON DATABASE {db} TO {r}"));
    for s in schemas {
        let s = quote_pg(s);
        sql.push(format!("GRANT {schema_rights} ON SCHEMA {s} TO {r}"));
        sql.push(format!("GRANT {tables} ON ALL TABLES IN SCHEMA {s} TO {r}"));
        sql.push(format!(
            "GRANT {sequences} ON ALL SEQUENCES IN SCHEMA {s} TO {r}"
        ));
        if access != Access::Read {
            sql.push(format!(
                "GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA {s} TO {r}"
            ));
        }
        // Tables made later by this connection's user follow too.
        sql.push(format!(
            "ALTER DEFAULT PRIVILEGES IN SCHEMA {s} GRANT {tables} ON TABLES TO {r}"
        ));
        sql.push(format!(
            "ALTER DEFAULT PRIVILEGES IN SCHEMA {s} GRANT {sequences} ON SEQUENCES TO {r}"
        ));
    }
    sql
}

fn mysql_access_sql(user: &str, host: &str, database: &str, access: Access) -> Vec<String> {
    let who = account(user, host);
    let on = format!("{}.*", grant_db_mysql(database));
    // `ALL PRIVILEGES, GRANT OPTION` together is only the global form (no
    // ON): on one database they are two statements.
    let mut sql = vec![
        format!("REVOKE ALL PRIVILEGES ON {on} FROM {who}"),
        format!("REVOKE GRANT OPTION ON {on} FROM {who}"),
    ];
    let rights = match access {
        Access::None => return sql,
        Access::Read => "SELECT, SHOW VIEW",
        Access::Write => {
            "SELECT, INSERT, UPDATE, DELETE, SHOW VIEW, EXECUTE, CREATE TEMPORARY TABLES, LOCK TABLES"
        }
        Access::All => "ALL PRIVILEGES",
    };
    sql.push(format!("GRANT {rights} ON {on} TO {who}"));
    sql
}

pub async fn set_access(
    conn: &Connection,
    name: &str,
    host: &str,
    database: &str,
    access: Access,
) -> Result<(), String> {
    let name = check_name(name)?;
    let database = database.trim();
    if database.is_empty() {
        return Err("Choose a database".into());
    }
    match conn.engine {
        Engine::Postgres => {
            let pool = pg_pool(conn, Some(database)).await?;
            let schemas: Vec<String> = sqlx::query_scalar(
                "SELECT nspname::text FROM pg_namespace \
                 WHERE nspname NOT IN ('pg_catalog', 'information_schema') \
                   AND nspname NOT LIKE 'pg\\_%' ORDER BY 1",
            )
            .fetch_all(&pool)
            .await
            .map_err(|e| e.to_string())?;
            let mut tx = pool.begin().await.map_err(|e| e.to_string())?;
            for statement in pg_access_sql(&name, database, &schemas, access) {
                sqlx::raw_sql(AssertSqlSafe(statement))
                    .execute(&mut *tx)
                    .await
                    .map_err(|e| e.to_string())?;
            }
            tx.commit().await.map_err(|e| e.to_string())
        }
        Engine::Mysql => {
            let host = check_host(host)?;
            let pool = mysql_pool(conn, None).await?;
            for statement in mysql_access_sql(&name, &host, database, access) {
                let revoke = statement.starts_with("REVOKE");
                let result = sqlx::raw_sql(AssertSqlSafe(statement)).execute(&pool).await;
                // A REVOKE finds nothing to take on an account without rights there.
                if let Err(e) = result {
                    let msg = e.to_string();
                    if !(revoke && (msg.contains("1141") || msg.contains("no such grant"))) {
                        return Err(msg);
                    }
                }
            }
            Ok(())
        }
        Engine::Sqlite => Err("SQLite has no users".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn grants_quote_names_and_escape_mysql_wildcards() {
        let sql = mysql_access_sql("o'brien", "%", "web_app", Access::Read);
        assert_eq!(
            sql,
            vec![
                "REVOKE ALL PRIVILEGES ON `web\\_app`.* FROM 'o\\'brien'@'%'",
                "REVOKE GRANT OPTION ON `web\\_app`.* FROM 'o\\'brien'@'%'",
                "GRANT SELECT, SHOW VIEW ON `web\\_app`.* TO 'o\\'brien'@'%'",
            ]
        );
        let sql = pg_access_sql("a\"b", "shop", &["public".into()], Access::Write);
        assert!(sql
            .contains(&"GRANT CONNECT, TEMPORARY ON DATABASE \"shop\" TO \"a\"\"b\"".to_string()));
        assert!(sql.contains(
            &"GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA \"public\" TO \"a\"\"b\"".to_string()
        ));
        let none = pg_access_sql("r", "shop", &["public".into()], Access::None);
        assert!(none
            .iter()
            .all(|s| s.starts_with("REVOKE") || s.contains(" REVOKE ")));
        assert!(check_host("10.0.0.%").is_ok());
        assert!(check_host("a' OR 1").is_err());
        assert!(check_name("").is_err());
    }
}
