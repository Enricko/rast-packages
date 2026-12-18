//! Saved connections, query history and strict identifier validation.
//!
//! The store is one JSON file (`db-studio.json`, mode 0600) in the app's own
//! data folder, which only RAST DB Studio's account can read. Secrets
//! (database and SSH passwords, private keys, client keys) stay in it and
//! never leave the server: [`Connection::public_view`] says only whether
//! each one is set.

use std::{
    fs,
    hash::{Hash as _, Hasher as _},
    io::Write as _,
    os::unix::fs::{DirBuilderExt as _, OpenOptionsExt as _},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU64, Ordering},
        OnceLock,
    },
};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

pub const MAX_CONNECTIONS: usize = 128;
pub const MAX_HISTORY: usize = 200;
/// The longest PEM text (CA, client certificate or key, SSH key) accepted.
pub const MAX_PEM: usize = 64 * 1024;

static ID_SEQ: AtomicU64 = AtomicU64::new(1);

/// The account's home folder, when this program runs for one account
/// (`rast-db serve`): paths of RAST's files (`/Projects/app.db`) are below it.
static HOME: OnceLock<PathBuf> = OnceLock::new();

/// Run for one account, whose home folder is `home`.
pub fn set_home(home: PathBuf) {
    let _ = HOME.set(home);
}

/// The account's home folder, when this program runs for one account.
pub fn home() -> Option<&'static Path> {
    HOME.get().map(PathBuf::as_path)
}

/// A host that is a Unix socket: for one account only (the server for
/// administrators keeps to host names), and only in its home folder, where
/// its MySQL keeps one.
fn socket_in<'a>(home: Option<&Path>, engine: Engine, host: &'a str) -> Option<&'a str> {
    let home = home?;
    (engine != Engine::Sqlite
        && host.starts_with('/')
        && !host.split('/').any(|p| p == "..")
        && Path::new(host).starts_with(home))
    .then_some(host)
}

/// A new SQLite file in the account's home folder gets its folder made, as
/// File Station would.
pub fn ready_home_folder(path: &Path) -> Result<(), String> {
    let (Some(home), Some(parent)) = (home(), path.parent()) else {
        return Ok(());
    };
    if parent.starts_with(home) && !parent.exists() {
        fs::create_dir_all(parent).map_err(|e| format!("Cannot make {}: {e}", parent.display()))?;
    }
    Ok(())
}

/// One of the account's files: `raw` is a path as RAST's File Station shows
/// it (`/Projects/app.db`), or a full path in the home folder as Terminal
/// and VS Code show it (`/home/alice/Projects/app.db`).
pub fn home_path(home: &Path, raw: &str) -> Result<PathBuf, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.contains('\0') {
        return Err("Choose a file in your home folder".into());
    }
    let path = Path::new(trimmed);
    if path
        .components()
        .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return Err("Use a path without ..".into());
    }
    if path.starts_with(home) {
        return Ok(path.to_path_buf());
    }
    if trimmed == "/shared" || trimmed.starts_with("/shared/") {
        return Err(
            "Shared folders open in File Station; copy the file to your home folder".into(),
        );
    }
    Ok(home.join(trimmed.trim_start_matches('/')))
}

pub fn make_id(prefix: &str, now: i64) -> String {
    let seq = ID_SEQ.fetch_add(1, Ordering::Relaxed);
    format!("{prefix}-{now:x}-{seq}")
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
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

    pub fn label(self) -> &'static str {
        match self {
            Engine::Postgres => "PostgreSQL",
            Engine::Mysql => "MySQL",
            Engine::Sqlite => "SQLite",
        }
    }
}

/// How the connection to the database server uses TLS, as PostgreSQL's
/// `sslmode` names it (MySQL's names map onto the same five).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "kebab-case")]
pub enum SslMode {
    Disable,
    #[default]
    Prefer,
    Require,
    VerifyCa,
    VerifyFull,
}

/// How a connection reaches the database: through an SSH server, as DBeaver
/// does for databases that listen only on their own machine.
#[derive(Debug, Clone, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SshTunnel {
    pub enabled: bool,
    pub host: String,
    pub port: u16,
    pub username: String,
    /// `password` or `key`.
    pub auth: String,
    pub password: String,
    /// An OpenSSH or PEM private key.
    pub private_key: String,
    pub passphrase: String,
    /// The SSH server's key (`SHA256:…`), remembered at the first connection
    /// and required to match from then on.
    pub host_key: String,
}

impl SshTunnel {
    pub fn port_or_default(&self) -> u16 {
        if self.port == 0 {
            22
        } else {
            self.port
        }
    }

    fn public_view(&self) -> Value {
        json!({
            "enabled": self.enabled,
            "host": self.host,
            "port": self.port_or_default(),
            "username": self.username,
            "auth": if self.auth == "key" { "key" } else { "password" },
            "hasPassword": !self.password.is_empty(),
            "hasPrivateKey": !self.private_key.is_empty(),
            "hasPassphrase": !self.passphrase.is_empty(),
            "hostKey": self.host_key,
        })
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
    /// For SQLite: a file name inside `<data>/sqlite/` or an absolute path.
    #[serde(default)]
    pub file_path: String,
    /// Older stores (0.1, 0.2): "SSL required".
    #[serde(default)]
    pub ssl: bool,
    #[serde(default)]
    pub ssl_mode: Option<SslMode>,
    /// The CA certificate(s) the server's certificate must chain to (PEM).
    #[serde(default)]
    pub ssl_ca: String,
    #[serde(default)]
    pub ssl_cert: String,
    #[serde(default)]
    pub ssl_key: String,
    #[serde(default)]
    pub ssh: SshTunnel,
    /// Development, test or production: a colour in the navigator, and a
    /// question before changes on production.
    #[serde(default)]
    pub kind: String,
    /// The database refuses every change made through this connection.
    #[serde(default)]
    pub read_only: bool,
    /// A folder in the navigator.
    #[serde(default)]
    pub folder: String,
    /// Made by RAST for this server's own MySQL or PostgreSQL.
    #[serde(default)]
    pub local: bool,
    #[serde(default)]
    pub created_at: i64,
}

impl Connection {
    pub fn effective_ssl_mode(&self) -> SslMode {
        match (self.ssl_mode, self.ssl) {
            (Some(mode), _) => mode,
            (None, true) => SslMode::Require,
            (None, false) => SslMode::Prefer,
        }
    }

    /// A server reached through a Unix socket: the host is the socket's path
    /// (MySQL) or its folder (PostgreSQL), as their own programs take it.
    pub fn socket(&self) -> Option<&str> {
        socket_in(home(), self.engine, self.host.trim())
    }

    pub fn host_or_default(&self) -> &str {
        let host = self.host.trim();
        if host.is_empty() {
            "127.0.0.1"
        } else {
            host
        }
    }

    pub fn port_or_default(&self) -> u16 {
        if self.port == 0 {
            self.engine.default_port()
        } else {
            self.port
        }
    }

    /// What a pool for this connection depends on: everything but its name,
    /// folder and colour. A change gives new pools and a new tunnel.
    pub fn fingerprint(&self) -> u64 {
        let mut hasher = std::collections::hash_map::DefaultHasher::new();
        (
            &self.id,
            self.engine,
            &self.host,
            self.port,
            &self.username,
            &self.password,
            &self.database,
            &self.file_path,
            self.effective_ssl_mode(),
            &self.ssl_ca,
            &self.ssl_cert,
        )
            .hash(&mut hasher);
        (&self.ssl_key, self.read_only).hash(&mut hasher);
        let ssh = SshTunnel {
            // A key learned on the first connection is no new setting.
            host_key: String::new(),
            ..self.ssh.clone()
        };
        ssh.hash(&mut hasher);
        hasher.finish()
    }

    pub fn public_view(&self) -> Value {
        json!({
            "id": self.id,
            "name": self.name,
            "engine": self.engine,
            "host": self.host,
            "port": self.port_or_default(),
            "username": self.username,
            "hasPassword": !self.password.is_empty(),
            "database": self.database,
            "filePath": self.file_path,
            "sslMode": self.effective_ssl_mode(),
            "sslCa": self.ssl_ca,
            "hasSslCert": !self.ssl_cert.is_empty(),
            "hasSslKey": !self.ssl_key.is_empty(),
            "ssh": self.ssh.public_view(),
            "kind": self.kind,
            "readOnly": self.read_only,
            "folder": self.folder,
            "local": self.local,
            "createdAt": self.created_at,
        })
    }
}

/// A connection as the window sends it (new, or changes to one). Secrets
/// left empty keep the saved ones; `clear` names those to forget.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ConnectionInput {
    pub name: Option<String>,
    pub engine: Option<Engine>,
    pub host: Option<String>,
    pub port: Option<u16>,
    pub username: Option<String>,
    pub password: Option<String>,
    pub database: Option<String>,
    pub file_path: Option<String>,
    pub ssl_mode: Option<SslMode>,
    pub ssl_ca: Option<String>,
    pub ssl_cert: Option<String>,
    pub ssl_key: Option<String>,
    pub ssh: Option<SshInput>,
    pub kind: Option<String>,
    pub read_only: Option<bool>,
    pub folder: Option<String>,
    /// `password`, `sslCert`, `sslKey`, `sshPassword`, `sshPrivateKey`,
    /// `sshPassphrase`, `sshHostKey`.
    pub clear: Vec<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SshInput {
    pub enabled: Option<bool>,
    pub host: Option<String>,
    pub port: Option<u16>,
    pub username: Option<String>,
    pub auth: Option<String>,
    pub password: Option<String>,
    pub private_key: Option<String>,
    pub passphrase: Option<String>,
}

fn clean_text(value: &str, label: &str, max: usize) -> Result<String, String> {
    let value = value.trim();
    if value.chars().count() > max || value.chars().any(|c| c.is_control()) {
        return Err(format!(
            "{label} must be at most {max} characters, on one line"
        ));
    }
    Ok(value.to_string())
}

fn clean_pem(value: &str, label: &str) -> Result<String, String> {
    let value = value.trim();
    if value.len() > MAX_PEM {
        return Err(format!("{label} is longer than 64 KiB"));
    }
    if !value.is_empty() && !value.contains("-----BEGIN ") {
        return Err(format!("{label} must be PEM text (-----BEGIN …)"));
    }
    Ok(if value.is_empty() {
        String::new()
    } else {
        format!("{value}\n")
    })
}

fn clean_secret(value: &str, label: &str) -> Result<String, String> {
    if value.len() > 1024 || value.contains('\0') {
        return Err(format!("{label} is too long"));
    }
    Ok(value.to_string())
}

impl ConnectionInput {
    /// Apply these settings to `conn` (a new one starts from defaults).
    pub fn apply(&self, conn: &mut Connection) -> Result<(), String> {
        if let Some(name) = &self.name {
            let name = clean_text(name, "The name", 80)?;
            if name.is_empty() {
                return Err("Give the connection a name".into());
            }
            conn.name = name;
        }
        if let Some(host) = &self.host {
            conn.host = clean_text(host, "The host", 255)?;
        }
        if let Some(port) = self.port {
            conn.port = port;
        }
        if let Some(user) = &self.username {
            conn.username = clean_text(user, "The user name", 128)?;
        }
        if let Some(password) = self.password.as_deref().filter(|p| !p.is_empty()) {
            conn.password = clean_secret(password, "The password")?;
        }
        if let Some(database) = &self.database {
            conn.database = clean_text(database, "The database", 128)?;
        }
        if let Some(file) = &self.file_path {
            conn.file_path = clean_text(file, "The SQLite file", 1024)?;
        }
        if let Some(mode) = self.ssl_mode {
            conn.ssl_mode = Some(mode);
            conn.ssl = false;
        }
        if let Some(ca) = &self.ssl_ca {
            conn.ssl_ca = clean_pem(ca, "The CA certificate")?;
        }
        if let Some(cert) = self.ssl_cert.as_deref().filter(|c| !c.trim().is_empty()) {
            conn.ssl_cert = clean_pem(cert, "The client certificate")?;
        }
        if let Some(key) = self.ssl_key.as_deref().filter(|k| !k.trim().is_empty()) {
            conn.ssl_key = clean_pem(key, "The client key")?;
        }
        if let Some(ssh) = &self.ssh {
            let before = (conn.ssh.host.clone(), conn.ssh.port_or_default());
            if let Some(enabled) = ssh.enabled {
                conn.ssh.enabled = enabled;
            }
            if let Some(host) = &ssh.host {
                conn.ssh.host = clean_text(host, "The SSH host", 255)?;
            }
            if let Some(port) = ssh.port {
                conn.ssh.port = port;
            }
            if let Some(user) = &ssh.username {
                conn.ssh.username = clean_text(user, "The SSH user", 128)?;
            }
            if let Some(auth) = &ssh.auth {
                conn.ssh.auth = if auth == "key" { "key" } else { "password" }.into();
            }
            if let Some(password) = ssh.password.as_deref().filter(|p| !p.is_empty()) {
                conn.ssh.password = clean_secret(password, "The SSH password")?;
            }
            if let Some(key) = ssh.private_key.as_deref().filter(|k| !k.trim().is_empty()) {
                conn.ssh.private_key = clean_pem(key, "The SSH private key")?;
            }
            if let Some(passphrase) = ssh.passphrase.as_deref().filter(|p| !p.is_empty()) {
                conn.ssh.passphrase = clean_secret(passphrase, "The key's passphrase")?;
            }
            // Another SSH server has another key.
            if before != (conn.ssh.host.clone(), conn.ssh.port_or_default()) {
                conn.ssh.host_key.clear();
            }
        }
        if let Some(kind) = &self.kind {
            conn.kind = match kind.as_str() {
                "development" | "test" | "production" => kind.clone(),
                _ => String::new(),
            };
        }
        if let Some(read_only) = self.read_only {
            conn.read_only = read_only;
        }
        if let Some(folder) = &self.folder {
            conn.folder = clean_text(folder, "The folder", 60)?;
        }
        for field in &self.clear {
            match field.as_str() {
                "password" => conn.password.clear(),
                "sslCert" => conn.ssl_cert.clear(),
                "sslKey" => conn.ssl_key.clear(),
                "sshPassword" => conn.ssh.password.clear(),
                "sshPrivateKey" => conn.ssh.private_key.clear(),
                "sshPassphrase" => conn.ssh.passphrase.clear(),
                "sshHostKey" => conn.ssh.host_key.clear(),
                _ => {}
            }
        }
        conn.check()
    }
}

impl Connection {
    /// A new connection with the engine's defaults.
    pub fn new(id: String, engine: Engine, now: i64) -> Self {
        Connection {
            id,
            name: String::new(),
            engine,
            host: String::new(),
            port: 0,
            username: engine.default_user().into(),
            password: String::new(),
            database: engine.default_database().into(),
            file_path: String::new(),
            ssl: false,
            ssl_mode: None,
            ssl_ca: String::new(),
            ssl_cert: String::new(),
            ssl_key: String::new(),
            ssh: SshTunnel::default(),
            kind: String::new(),
            read_only: false,
            folder: String::new(),
            local: false,
            created_at: now,
        }
    }

    /// Settings that cannot work together.
    pub fn check(&self) -> Result<(), String> {
        if self.name.trim().is_empty() {
            return Err("Give the connection a name".into());
        }
        if self.engine == Engine::Sqlite {
            if self.file_path.trim().is_empty() {
                return Err("SQLite needs a file name (app.db) or a full path".into());
            }
            return Ok(());
        }
        if self.ssh.enabled {
            if self.ssh.host.trim().is_empty() || self.ssh.username.trim().is_empty() {
                return Err("The SSH tunnel needs its server and user name".into());
            }
            if self.ssh.auth == "key" && self.ssh.private_key.is_empty() {
                return Err("The SSH tunnel signs in with a key: paste the private key".into());
            }
        }
        if !self.ssl_cert.is_empty() && self.ssl_key.is_empty() {
            return Err("A client certificate needs its key".into());
        }
        Ok(())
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
    /// Who ran it (RAST user name).
    #[serde(default)]
    pub user: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SharedDbGrant {
    pub id: String,
    pub connection_id: String,
    pub database: String,
    /// RAST account username granted access.
    pub username: String,
    /// `"read"` or `"write"`.
    pub access: String,
    #[serde(default)]
    pub granted_by: String,
    #[serde(default)]
    pub created_at: i64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct StoreData {
    pub connections: Vec<Connection>,
    pub history: Vec<QueryHistoryEntry>,
    pub shared_grants: Vec<SharedDbGrant>,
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
    ensure_private_dir(data_dir)?;
    let path = store_path(data_dir);
    let tmp = path.with_extension("json.tmp");
    let body = serde_json::to_string_pretty(store).map_err(|e| e.to_string())?;
    let mut file = fs::OpenOptions::new()
        .create(true)
        .truncate(true)
        .write(true)
        .mode(0o600)
        .open(&tmp)
        .map_err(|e| format!("cannot write the settings: {e}"))?;
    file.write_all(body.as_bytes())
        .map_err(|e| format!("cannot write the settings: {e}"))?;
    file.sync_all().ok();
    fs::rename(&tmp, &path).map_err(|e| format!("cannot replace the settings: {e}"))
}

pub fn ensure_private_dir(dir: &Path) -> Result<(), String> {
    if dir.is_dir() {
        return Ok(());
    }
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(dir)
        .map_err(|e| format!("cannot create {}: {e}", dir.display()))
}

/// A SQL identifier (database, schema, table or column name): always quoted
/// by the callers, so only control characters and length are refused.
pub fn validate_ident(name: &str, label: &str) -> Result<String, String> {
    let trimmed = name.trim();
    if trimmed.is_empty() || trimmed.len() > 128 {
        return Err(format!("The {label} name must be 1–128 characters"));
    }
    if trimmed.chars().any(|c| c.is_control()) {
        return Err(format!("The {label} name has control characters"));
    }
    Ok(trimmed.to_string())
}

/// A name for a new database or account: letters, digits, `_` and `-`.
pub fn validate_db_name(name: &str) -> Result<String, String> {
    let trimmed = name.trim();
    if trimmed.is_empty() || trimmed.len() > 63 {
        return Err("A database name has 1–63 characters".into());
    }
    let ok = trimmed
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-' || c == '$');
    let first = trimmed.chars().next().unwrap_or('0');
    if !ok || !(first.is_ascii_alphabetic() || first == '_') {
        return Err(
            "A database name starts with a letter or _ and has only letters, digits, _, - and $"
                .into(),
        );
    }
    Ok(trimmed.to_string())
}

pub fn quote_pg(ident: &str) -> String {
    format!("\"{}\"", ident.replace('"', "\"\""))
}

pub fn quote_mysql(ident: &str) -> String {
    format!("`{}`", ident.replace('`', "``"))
}

/// A string literal for PostgreSQL (standard_conforming_strings, on by
/// default since 9.1): `'` doubled; `E''` when it holds a backslash.
pub fn literal_pg(value: &str) -> String {
    if value.contains('\\') {
        format!("E'{}'", value.replace('\\', "\\\\").replace('\'', "''"))
    } else {
        format!("'{}'", value.replace('\'', "''"))
    }
}

/// A string literal for MySQL in its default SQL mode (backslash escapes).
pub fn literal_mysql(value: &str) -> String {
    let mut out = String::with_capacity(value.len() + 2);
    out.push('\'');
    for c in value.chars() {
        match c {
            '\\' => out.push_str("\\\\"),
            '\'' => out.push_str("\\'"),
            '\0' => out.push_str("\\0"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\x1a' => out.push_str("\\Z"),
            c => out.push(c),
        }
    }
    out.push('\'');
    out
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

/// A SQLite path: a plain name lives in `<data>/sqlite/`; an absolute path
/// is used as it is (the app's sandbox decides what it may open), or for one
/// account is a path in its home folder ([`home_path`]).
pub fn resolve_sqlite_path(data_dir: &Path, raw: &str) -> Result<PathBuf, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Give the SQLite file's name or full path".into());
    }
    if trimmed.contains('\0') {
        return Err("That is not a file path".into());
    }
    let path = Path::new(trimmed);
    if path.is_absolute() {
        match home() {
            Some(home) => home_path(home, trimmed),
            None => Ok(path.to_path_buf()),
        }
    } else {
        if trimmed.contains("..") || trimmed.contains('/') || trimmed.contains('\\') {
            return Err("Use a plain file name (app.db) or a full path".into());
        }
        let dir = sqlite_dir(data_dir);
        ensure_private_dir(&dir)?;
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
        assert_eq!(literal_pg("it's"), "'it''s'");
        assert_eq!(literal_pg("a\\b'"), "E'a\\\\b'''");
        assert_eq!(literal_mysql("a'b\\c\n"), "'a\\'b\\\\c\\n'");
    }

    #[test]
    fn a_socket_is_an_account_s_own() {
        let home = Path::new("/home/ana");
        let sock = "/home/ana/.local/share/rast-mysql/mysqld.sock";
        assert_eq!(socket_in(Some(home), Engine::Mysql, sock), Some(sock));
        assert_eq!(socket_in(None, Engine::Mysql, sock), None);
        assert_eq!(
            socket_in(Some(home), Engine::Mysql, "/run/mysqld/mysqld.sock"),
            None
        );
        assert_eq!(
            socket_in(Some(home), Engine::Mysql, "/home/ana/../bo/m.sock"),
            None
        );
        assert_eq!(
            socket_in(Some(home), Engine::Postgres, "db.example.com"),
            None
        );
    }

    #[test]
    fn an_account_s_files_are_in_its_home_folder() {
        let home = Path::new("/home/alice");
        let at = |raw: &str| home_path(home, raw);
        assert_eq!(
            at("/Projects/app.db").unwrap(),
            home.join("Projects/app.db")
        );
        assert_eq!(at("/home/alice/app.db").unwrap(), home.join("app.db"));
        assert_eq!(at("notes.db").unwrap(), home.join("notes.db"));
        assert!(at("/Projects/../../bob/app.db").is_err());
        assert!(at("/shared/team/app.db").is_err());
        assert!(at("  ").is_err());
    }

    #[test]
    fn protects_system_databases() {
        assert!(is_protected_db(Engine::Postgres, "postgres"));
        assert!(is_protected_db(Engine::Postgres, "template1"));
        assert!(!is_protected_db(Engine::Postgres, "myapp"));
        assert!(is_protected_db(Engine::Mysql, "information_schema"));
        assert!(!is_protected_db(Engine::Mysql, "web_cetaphil"));
    }

    #[test]
    fn old_stores_keep_their_ssl_choice_and_secrets_stay_hidden() {
        let raw = r#"{"connections":[{"id":"local-mysql","name":"This Server's MySQL","engine":"mysql",
            "host":"127.0.0.1","port":3306,"username":"u","password":"secret","database":"",
            "filePath":"","ssl":true,"createdAt":1}],"history":[]}"#;
        let store: StoreData = serde_json::from_str(raw).unwrap();
        let conn = &store.connections[0];
        assert_eq!(conn.effective_ssl_mode(), SslMode::Require);
        let view = conn.public_view();
        assert_eq!(view["hasPassword"], true);
        assert!(!view.to_string().contains("secret"));
    }

    #[test]
    fn input_keeps_secrets_unless_given_and_forgets_on_request() {
        let mut conn = Connection::new("c".into(), Engine::Postgres, 0);
        let input: ConnectionInput = serde_json::from_value(json!({
            "name": "Prod", "host": "db.example.com", "password": "one",
            "ssh": {"enabled": true, "host": "bastion", "username": "me", "auth": "password", "password": "pw"}
        }))
        .unwrap();
        input.apply(&mut conn).unwrap();
        assert_eq!(
            (conn.password.as_str(), conn.ssh.password.as_str()),
            ("one", "pw")
        );
        conn.ssh.host_key = "SHA256:abc".into();
        // An edit that leaves the secrets empty keeps them.
        let edit: ConnectionInput = serde_json::from_value(
            json!({"name": "Prod 2", "password": "", "ssh": {"password": ""}}),
        )
        .unwrap();
        edit.apply(&mut conn).unwrap();
        assert_eq!(
            (conn.password.as_str(), conn.ssh.host_key.as_str()),
            ("one", "SHA256:abc")
        );
        // Another SSH server forgets the key; clear forgets a secret.
        let moved: ConnectionInput =
            serde_json::from_value(json!({"ssh": {"host": "other"}, "clear": ["password"]}))
                .unwrap();
        moved.apply(&mut conn).unwrap();
        assert!(conn.ssh.host_key.is_empty() && conn.password.is_empty());
        // A key tunnel without a key is refused.
        let bad: ConnectionInput = serde_json::from_value(json!({"ssh": {"auth": "key"}})).unwrap();
        assert!(bad.apply(&mut conn).unwrap_err().contains("private key"));
    }

    #[test]
    fn fingerprint_changes_with_settings_not_with_names() {
        let mut conn = Connection::new("c".into(), Engine::Mysql, 0);
        conn.name = "A".into();
        let first = conn.fingerprint();
        conn.name = "B".into();
        conn.folder = "Work".into();
        conn.ssh.host_key = "SHA256:x".into();
        assert_eq!(first, conn.fingerprint());
        conn.port = 3307;
        assert_ne!(first, conn.fingerprint());
    }
}
