//! Persistent connection profiles, query history, and strict identifier validation.

use std::{
    fs,
    io::Write as _,
    os::unix::fs::{DirBuilderExt as _, OpenOptionsExt as _},
    path::{Path, PathBuf},
    sync::atomic::{AtomicU64, Ordering},
};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

pub const MAX_CONNECTIONS: usize = 64;
pub const MAX_HISTORY: usize = 60;

static ID_SEQ: AtomicU64 = AtomicU64::new(1);

pub fn make_id(prefix: &str, now: i64) -> String {
    let seq = ID_SEQ.fetch_add(1, Ordering::Relaxed);
    format!("{prefix}-{now:x}-{seq}")
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Engine {
    Postgres,
    Mysql,
    Sqlite,
}

impl Engine {
    pub fn default_port(self) -> u16 {
        match self {
            Engine::Postgres => 5432,
            Engine::Mysql => 3306,
            Engine::Sqlite => 0,
        }
    }

    pub fn default_user(self) -> &'static str {
        match self {
            Engine::Postgres => "postgres",
            Engine::Mysql => "root",
            Engine::Sqlite => "",
        }
    }

    pub fn default_database(self) -> &'static str {
        match self {
            Engine::Postgres => "postgres",
            Engine::Mysql => "",
            Engine::Sqlite => "main",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Connection {
    pub id: String,
    pub name: String,
    pub engine: Engine,
    #[serde(default)]
    pub host: String,
    #[serde(default)]
    pub port: u16,
    #[serde(default)]
    pub username: String,
    #[serde(default)]
    pub password: String,
    #[serde(default)]
    pub database: String,
    /// For SQLite: filename inside `<data>/sqlite/` or absolute path.
    #[serde(default)]
    pub file_path: String,
    #[serde(default)]
    pub ssl: bool,
    #[serde(default)]
    pub created_at: i64,
}

impl Connection {
    pub fn public_view(&self) -> Value {
        json!({
            "id": self.id,
            "name": self.name,
            "engine": self.engine,
            "host": self.host,
            "port": self.port,
            "username": self.username,
            "hasPassword": !self.password.is_empty(),
            "database": self.database,
            "filePath": self.file_path,
            "ssl": self.ssl,
            "createdAt": self.created_at,
        })
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueryHistoryEntry {
    pub id: String,
    pub connection_id: String,
    pub connection_name: String,
    pub database: String,
    pub sql: String,
    pub ok: bool,
    pub elapsed_ms: u64,
    pub ran_at: i64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct StoreData {
    pub connections: Vec<Connection>,
    pub history: Vec<QueryHistoryEntry>,
}

pub fn store_path(data_dir: &Path) -> PathBuf {
    data_dir.join("db-studio.json")
}

pub fn sqlite_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("sqlite")
}

pub fn read_store(data_dir: &Path) -> StoreData {
    let path = store_path(data_dir);
    let Ok(raw) = fs::read_to_string(&path) else {
        return StoreData::default();
    };
    serde_json::from_str(&raw).unwrap_or_default()
}

pub fn write_store(data_dir: &Path, store: &StoreData) -> Result<(), String> {
    if !data_dir.exists() {
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(data_dir)
            .map_err(|e| format!("cannot create data dir: {e}"))?;
    }
    let path = store_path(data_dir);
    let tmp = path.with_extension("json.tmp");
    let body = serde_json::to_string_pretty(store).map_err(|e| e.to_string())?;
    let mut file = fs::OpenOptions::new()
        .create(true)
        .truncate(true)
        .write(true)
        .mode(0o600)
        .open(&tmp)
        .map_err(|e| format!("cannot write store: {e}"))?;
    file.write_all(body.as_bytes())
        .map_err(|e| format!("cannot write store: {e}"))?;
    file.sync_all().ok();
    fs::rename(&tmp, &path).map_err(|e| format!("cannot replace store: {e}"))
}

/// Validate a SQL identifier (database, schema, table, or column name).
/// Refuses control chars, NUL bytes, and overly long names; callers ALWAYS quote it safely.
pub fn validate_ident(name: &str, label: &str) -> Result<String, String> {
    let trimmed = name.trim();
    if trimmed.is_empty() || trimmed.len() > 128 {
        return Err(format!("{label} must be 1–128 characters"));
    }
    if trimmed.chars().any(|c| c.is_control() || c == '\0') {
        return Err(format!("{label} contains invalid control characters"));
    }
    Ok(trimmed.to_string())
}

/// Strict identifier check for creating/dropping databases.
pub fn validate_db_name(name: &str) -> Result<String, String> {
    let trimmed = name.trim();
    if trimmed.is_empty() || trimmed.len() > 63 {
        return Err("Database name must be 1–63 characters".into());
    }
    let ok = trimmed
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-');
    if !ok || !trimmed.chars().next().unwrap().is_ascii_alphabetic() && !trimmed.starts_with('_') {
        return Err("Database name must start with a letter or _ and use only letters, digits, _ or -".into());
    }
    Ok(trimmed.to_string())
}

pub fn quote_pg(ident: &str) -> String {
    format!("\"{}\"", ident.replace('"', "\"\""))
}

pub fn quote_mysql(ident: &str) -> String {
    format!("`{}`", ident.replace('`', "``"))
}

pub fn is_protected_db(engine: Engine, name: &str) -> bool {
    let low = name.to_ascii_lowercase();
    match engine {
        Engine::Postgres => matches!(low.as_str(), "postgres" | "template0" | "template1"),
        Engine::Mysql => matches!(
            low.as_str(),
            "mysql" | "information_schema" | "performance_schema" | "sys"
        ),
        Engine::Sqlite => true,
    }
}

/// Resolve a SQLite path safely (relative names live inside `<data>/sqlite/`).
pub fn resolve_sqlite_path(data_dir: &Path, raw: &str) -> Result<PathBuf, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("SQLite file name or path is required".into());
    }
    if trimmed.contains('\0') {
        return Err("Invalid SQLite file path".into());
    }
    let path = Path::new(trimmed);
    if path.is_absolute() {
        Ok(path.to_path_buf())
    } else {
        if trimmed.contains("..") || trimmed.contains('/') || trimmed.contains('\\') {
            return Err("Use either a simple file name (e.g. app.db) or an absolute path".into());
        }
        let dir = sqlite_dir(data_dir);
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(&dir)
            .map_err(|e| format!("cannot create sqlite folder: {e}"))?;
        Ok(dir.join(trimmed))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_db_names_and_quotes_safely() {
        assert!(validate_db_name("app_prod").is_ok());
        assert!(validate_db_name("web-cetaphil").is_ok());
        assert!(validate_db_name("123bad").is_err());
        assert!(validate_db_name("drop; --").is_err());
        assert_eq!(quote_pg("a\"b"), "\"a\"\"b\"");
        assert_eq!(quote_mysql("a`b"), "`a``b`");
    }

    #[test]
    fn protects_system_databases() {
        assert!(is_protected_db(Engine::Postgres, "postgres"));
        assert!(is_protected_db(Engine::Postgres, "template1"));
        assert!(!is_protected_db(Engine::Postgres, "myapp"));
        assert!(is_protected_db(Engine::Mysql, "information_schema"));
        assert!(!is_protected_db(Engine::Mysql, "web_cetaphil"));
    }
}
