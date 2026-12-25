//! Backups and restores, as DBeaver makes them: with the database's own
//! tools (`pg_dump` and `psql`, `mysqldump` and `mysql`) and, for SQLite,
//! `VACUUM INTO`.
//!
//! A backup is a gzip file in the app's data (`backups/<id>.sql.gz`, or
//! `.sqlite.gz`) with its description beside it (`<id>.json`). Passwords
//! reach the tools through their environment or a defaults file of mode
//! 0600, never on a command line (`ps` shows those to everyone).

use std::{
    collections::HashMap,
    fs,
    io::{self, Read as _, Write as _},
    os::unix::fs::{DirBuilderExt as _, OpenOptionsExt as _},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc, LazyLock, Mutex,
    },
};

use flate2::{read::GzDecoder, write::GzEncoder, Compression};
use serde::{Deserialize, Serialize};
use sqlx::Row as _;

use crate::{
    model::{make_id, resolve_sqlite_path, Connection, Engine, SslMode},
    pool::{self, mysql_pool, pg_pool, sqlite_pool},
    restore::Meter,
    tunnel::Tunnel,
};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Backup {
    pub id: String,
    pub connection_id: String,
    pub connection_name: String,
    pub engine: Engine,
    pub database: String,
    /// `all`, `schema` or `data`.
    pub what: String,
    /// `running`, `done`, `failed` or `cancelled`.
    pub status: String,
    #[serde(default)]
    pub error: String,
    #[serde(default)]
    pub size: u64,
    pub created_at: i64,
    #[serde(default)]
    pub finished_at: i64,
    /// The tool that made it, with its version.
    #[serde(default)]
    pub tool: String,
    /// Added from the person's files rather than made here.
    #[serde(default)]
    pub imported: bool,
    /// Made of what a database had before a restore went into it.
    #[serde(default)]
    pub before_restore: bool,
    #[serde(default)]
    pub user: String,
}

impl Backup {
    pub fn file_name(&self) -> String {
        match self.engine {
            Engine::Sqlite => format!("{}.sqlite.gz", self.id),
            _ => format!("{}.sql.gz", self.id),
        }
    }

    /// The name it gets in the person's files.
    pub fn download_name(&self) -> String {
        let stamp = chrono::DateTime::from_timestamp(self.created_at, 0)
            .map(|t| t.format("%Y%m%d-%H%M").to_string())
            .unwrap_or_default();
        let base: String = self
            .database
            .chars()
            .map(|c| {
                if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                    c
                } else {
                    '_'
                }
            })
            .collect();
        let base = if base.is_empty() {
            "database".into()
        } else {
            base
        };
        match self.engine {
            Engine::Sqlite => format!("{base}-{stamp}.sqlite.gz"),
            _ => format!("{base}-{stamp}.sql.gz"),
        }
    }
}

/// Running jobs' processes, so Cancel can stop them.
type ChildSlot = Arc<Mutex<Option<Child>>>;
static RUNNING: LazyLock<Mutex<HashMap<String, ChildSlot>>> = LazyLock::new(Default::default);

/// Backups, restores and imports under way. RAST asks (`/busy`) before it
/// stops a program whose window was closed.
static WORK: AtomicUsize = AtomicUsize::new(0);

/// One of them, until it drops.
pub struct Working(());

impl Working {
    pub fn start() -> Self {
        WORK.fetch_add(1, Ordering::SeqCst);
        Working(())
    }
}

impl Drop for Working {
    fn drop(&mut self) {
        WORK.fetch_sub(1, Ordering::SeqCst);
    }
}

pub fn busy() -> bool {
    WORK.load(Ordering::SeqCst) > 0
}

pub fn dir(data_dir: &Path) -> PathBuf {
    data_dir.join("backups")
}

fn ensure_dir(path: &Path) -> Result<(), String> {
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(path)
        .map_err(|e| format!("cannot create {}: {e}", path.display()))
}

pub fn save_meta(data_dir: &Path, backup: &Backup) -> Result<(), String> {
    let folder = dir(data_dir);
    ensure_dir(&folder)?;
    let path = folder.join(format!("{}.json", backup.id));
    let tmp = path.with_extension("json.tmp");
    fs::write(
        &tmp,
        serde_json::to_vec_pretty(backup).map_err(|e| e.to_string())?,
    )
    .map_err(|e| e.to_string())?;
    fs::rename(&tmp, &path).map_err(|e| e.to_string())
}

pub fn list(data_dir: &Path) -> Vec<Backup> {
    let mut out: Vec<Backup> = fs::read_dir(dir(data_dir))
        .into_iter()
        .flatten()
        .flatten()
        .filter(|e| e.file_name().to_string_lossy().ends_with(".json"))
        .filter_map(|e| fs::read(e.path()).ok())
        .filter_map(|raw| serde_json::from_slice(&raw).ok())
        .collect();
    out.sort_by_key(|b| std::cmp::Reverse(b.created_at));
    out
}

pub fn find(data_dir: &Path, id: &str) -> Result<Backup, String> {
    if id.is_empty() || !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
        return Err("Backup not found".into());
    }
    let raw = fs::read(dir(data_dir).join(format!("{id}.json"))).map_err(|_| "Backup not found")?;
    serde_json::from_slice(&raw).map_err(|_| "Backup not found".into())
}

pub fn file_path(data_dir: &Path, backup: &Backup) -> PathBuf {
    dir(data_dir).join(backup.file_name())
}

pub fn delete(data_dir: &Path, id: &str) -> Result<(), String> {
    let backup = find(data_dir, id)?;
    if backup.status == "running" {
        return Err("This backup is still running: cancel it first".into());
    }
    let _ = fs::remove_file(file_path(data_dir, &backup));
    fs::remove_file(dir(data_dir).join(format!("{id}.json"))).map_err(|e| e.to_string())
}

/// Backups that were running when the app stopped did not finish; what
/// their tools were given (a defaults file has a password) goes.
pub fn settle_after_restart(data_dir: &Path) {
    for entry in fs::read_dir(dir(data_dir)).into_iter().flatten().flatten() {
        if entry.file_name().to_string_lossy().starts_with(".job-") {
            let _ = fs::remove_dir_all(entry.path());
        }
    }
    for mut backup in list(data_dir) {
        if backup.status == "running" {
            backup.status = "failed".into();
            backup.error = "RAST DB Studio restarted while this ran".into();
            let _ = fs::remove_file(file_path(data_dir, &backup));
            let _ = save_meta(data_dir, &backup);
        }
    }
}

pub fn cancel(id: &str) -> bool {
    let child = RUNNING
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .get(id)
        .cloned();
    match child {
        Some(child) => {
            if let Some(child) = child.lock().unwrap_or_else(|p| p.into_inner()).as_mut() {
                let _ = child.kill();
            }
            true
        }
        None => false,
    }
}

// ---------------------------------------------------------------------------
// Finding the tools

/// A tool found on this server, with its major version.
#[derive(Debug, Clone)]
pub struct Tool {
    pub path: PathBuf,
    pub major: u32,
    pub label: String,
}

fn version_of(path: &Path) -> Option<(u32, String)> {
    let out = Command::new(path).arg("--version").output().ok()?;
    let text = String::from_utf8_lossy(&out.stdout).trim().to_string();
    // "pg_dump (PostgreSQL) 18.7 (Ubuntu …)", "mysqldump  Ver 8.4.13 for Linux",
    // "mariadb-dump from 11.4.5-MariaDB, client 10.19".
    let number = text
        .split(|c: char| c.is_whitespace() || c == ',')
        .find(|w| w.chars().next().is_some_and(|c| c.is_ascii_digit()) && w.contains('.'))?;
    let major = number.split('.').next()?.parse().ok()?;
    Some((major, text))
}

/// App Center's runtimes: next to the folder of its commands. RAST names
/// that folder to some programs, and puts it first in the PATH of those it
/// runs in an account's container.
fn runtimes_dir() -> PathBuf {
    let path = std::env::var_os("PATH").unwrap_or_default();
    std::env::var_os("RAST_PACKAGES_BIN")
        .map(PathBuf::from)
        .into_iter()
        .chain(std::env::split_paths(&path))
        .find_map(|bin| runtimes_beside(&bin))
        .unwrap_or_else(|| PathBuf::from("/var/lib/rast/packages/runtimes"))
}

fn runtimes_beside(bin: &Path) -> Option<PathBuf> {
    Some(bin.parent()?.join("runtimes")).filter(|dir| dir.is_dir())
}

/// Folders where PostgreSQL's client programs live, newest first: App
/// Center's official PostgreSQL (when RAST shows it to this app), Debian and
/// Ubuntu's, RHEL's, then the plain paths.
fn pg_tool_candidates(name: &str) -> Vec<PathBuf> {
    let mut found = Vec::new();
    let mut dirs = vec![runtimes_dir().join("postgresql")];
    for dir in [
        "/var/lib/rast/packages/runtimes/postgresql",
        "/usr/lib/postgresql",
    ] {
        if !dirs.iter().any(|known| known == Path::new(dir)) {
            dirs.push(PathBuf::from(dir));
        }
    }
    for pattern_dir in dirs {
        if let Ok(entries) = fs::read_dir(pattern_dir) {
            for entry in entries.flatten() {
                let path = entry.path().join("bin").join(name);
                if path.is_file() {
                    found.push(path);
                }
            }
        }
    }
    if let Ok(entries) = fs::read_dir("/usr") {
        for entry in entries.flatten() {
            if entry.file_name().to_string_lossy().starts_with("pgsql-") {
                let path = entry.path().join("bin").join(name);
                if path.is_file() {
                    found.push(path);
                }
            }
        }
    }
    for base in ["/usr/local/bin", "/usr/bin"] {
        let path = Path::new(base).join(name);
        if path.is_file() {
            found.push(path);
        }
    }
    found
}

/// PostgreSQL's `name` for a server of `server_major`: the same major, or
/// else the nearest newer one (pg_dump reads older servers, never newer).
pub fn pg_tool(name: &str, server_major: u32) -> Result<Tool, String> {
    let mut tools: Vec<Tool> = pg_tool_candidates(name)
        .into_iter()
        .filter_map(|path| {
            let (major, label) = version_of(&path)?;
            Some(Tool { path, major, label })
        })
        .collect();
    tools.sort_by_key(|t| t.major);
    if let Some(tool) = tools.iter().find(|t| t.major == server_major) {
        return Ok(tool.clone());
    }
    if let Some(tool) = tools.iter().find(|t| t.major > server_major) {
        return Ok(tool.clone());
    }
    let have = tools
        .iter()
        .map(|t| t.major.to_string())
        .collect::<Vec<_>>()
        .join(", ");
    // App Center's PostgreSQL brings them; the system's packages too, for
    // the app server.
    let install = format!(
        "install PostgreSQL {server_major} from App Center → Developer tools, or the \
         client tools from the system's packages (Ubuntu and Debian: apt install \
         postgresql-client-{server_major})"
    );
    Err(if have.is_empty() {
        format!(
            "Backups of PostgreSQL {server_major} use {name} {server_major} or newer: {install}"
        )
    } else {
        format!(
            "This server has {name} {have}; PostgreSQL {server_major} needs {name} \
             {server_major} or newer: {install}"
        )
    })
}

/// MySQL's or MariaDB's `names[0]` (or its MariaDB name).
pub fn mysql_tool(names: &[&str]) -> Result<Tool, String> {
    for name in names {
        // The system's, then App Center's MySQL (its client programs come
        // with it).
        let app_center = runtimes_dir()
            .join("mysql")
            .join("current")
            .join("mysql")
            .join("bin");
        let bases = [
            PathBuf::from("/usr/bin"),
            PathBuf::from("/usr/local/bin"),
            PathBuf::from("/usr/local/mysql/bin"),
            app_center,
        ];
        for base in &bases {
            let path = base.join(name);
            if path.is_file() {
                if let Some((major, label)) = version_of(&path) {
                    return Ok(Tool { path, major, label });
                }
            }
        }
    }
    Err(format!(
        "Backups of MySQL and MariaDB use {}: install the MySQL or MariaDB client tools \
         from the system's packages (Ubuntu and Debian: apt install mysql-client), or MySQL \
         in App Center → Server",
        names[0]
    ))
}

// ---------------------------------------------------------------------------
// How the tools reach the database

/// A private folder for one job's files (certificates, defaults file),
/// holding the job's SSH tunnel open until the job ends.
struct Scratch {
    path: PathBuf,
    tunnel: Option<Arc<Tunnel>>,
}

impl Scratch {
    fn new(data_dir: &Path, id: &str) -> Result<Self, String> {
        let path = dir(data_dir).join(format!(".job-{id}"));
        let _ = fs::remove_dir_all(&path);
        ensure_dir(&path)?;
        Ok(Scratch { path, tunnel: None })
    }

    fn write(&self, name: &str, text: &str) -> Result<PathBuf, String> {
        let path = self.path.join(name);
        let mut file = fs::OpenOptions::new()
            .create(true)
            .truncate(true)
            .write(true)
            .mode(0o600)
            .open(&path)
            .map_err(|e| e.to_string())?;
        file.write_all(text.as_bytes()).map_err(|e| e.to_string())?;
        Ok(path)
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

/// Environment for libpq programs.
async fn pg_env(
    conn: &Connection,
    database: &str,
    scratch: &mut Scratch,
) -> Result<Vec<(String, String)>, String> {
    let mut env = vec![
        ("PGPORT".to_string(), conn.port_or_default().to_string()),
        ("PGUSER".into(), conn.username.trim().to_string()),
        ("PGDATABASE".into(), database.to_string()),
        ("PGAPPNAME".into(), "RAST DB Studio".into()),
        ("PGCONNECT_TIMEOUT".into(), "10".into()),
    ];
    if !conn.password.is_empty() {
        env.push(("PGPASSWORD".into(), conn.password.clone()));
    }
    if conn.ssh.enabled {
        let tunnel = pool::shared_tunnel(conn).await?;
        env.push(("PGHOST".into(), tunnel.dir().display().to_string()));
        scratch.tunnel = Some(tunnel);
    } else {
        env.push(("PGHOST".into(), conn.host_or_default().to_string()));
        let mode = match conn.effective_ssl_mode() {
            SslMode::Disable => "disable",
            SslMode::Prefer => "prefer",
            SslMode::Require => "require",
            SslMode::VerifyCa => "verify-ca",
            SslMode::VerifyFull => "verify-full",
        };
        env.push(("PGSSLMODE".into(), mode.into()));
        if !conn.ssl_ca.is_empty() {
            let path = scratch.write("ca.pem", &conn.ssl_ca)?;
            env.push(("PGSSLROOTCERT".into(), path.display().to_string()));
        } else if matches!(
            conn.effective_ssl_mode(),
            SslMode::VerifyCa | SslMode::VerifyFull
        ) {
            env.push(("PGSSLROOTCERT".into(), "system".into()));
        }
        if !conn.ssl_cert.is_empty() {
            let cert = scratch.write("client.pem", &conn.ssl_cert)?;
            let key = scratch.write("client.key", &conn.ssl_key)?;
            env.push(("PGSSLCERT".into(), cert.display().to_string()));
            env.push(("PGSSLKEY".into(), key.display().to_string()));
        }
    }
    Ok(env)
}

/// A `[client]` defaults file for mysql programs; it goes first on their
/// command line.
async fn mysql_defaults(
    conn: &Connection,
    tool: &Tool,
    scratch: &mut Scratch,
) -> Result<PathBuf, String> {
    let mariadb = tool.label.contains("MariaDB");
    let mut lines = vec!["[client]".to_string()];
    let mut put = |key: &str, value: &str| {
        // Values are quoted; `\` and `"` escaped as option files read them.
        lines.push(format!(
            "{key}=\"{}\"",
            value.replace('\\', "\\\\").replace('"', "\\\"")
        ));
    };
    put("user", conn.username.trim());
    if !conn.password.is_empty() {
        put("password", &conn.password);
    }
    if conn.ssh.enabled {
        let tunnel = pool::shared_tunnel(conn).await?;
        put("socket", &tunnel.socket().display().to_string());
        put("protocol", "SOCKET");
        put("host", "localhost");
        scratch.tunnel = Some(tunnel);
    } else if let Some(socket) = conn.socket() {
        put("socket", socket);
        put("protocol", "SOCKET");
        put("host", "localhost");
    } else {
        put("host", conn.host_or_default());
        put("port", &conn.port_or_default().to_string());
        put("protocol", "TCP");
        let mode = conn.effective_ssl_mode();
        if mariadb {
            match mode {
                SslMode::Disable => lines.push("skip-ssl".into()),
                SslMode::Prefer => {}
                SslMode::Require => lines.push("ssl".into()),
                SslMode::VerifyCa | SslMode::VerifyFull => {
                    lines.push("ssl".into());
                    lines.push("ssl-verify-server-cert".into());
                }
            }
        } else {
            let value = match mode {
                SslMode::Disable => "DISABLED",
                SslMode::Prefer => "PREFERRED",
                SslMode::Require => "REQUIRED",
                SslMode::VerifyCa => "VERIFY_CA",
                SslMode::VerifyFull => "VERIFY_IDENTITY",
            };
            lines.push(format!("ssl-mode={value}"));
        }
        if !conn.ssl_ca.is_empty() {
            let path = scratch.write("ca.pem", &conn.ssl_ca)?;
            lines.push(format!("ssl-ca={}", path.display()));
        }
        if !conn.ssl_cert.is_empty() {
            let cert = scratch.write("client.pem", &conn.ssl_cert)?;
            let key = scratch.write("client.key", &conn.ssl_key)?;
            lines.push(format!("ssl-cert={}", cert.display()));
            lines.push(format!("ssl-key={}", key.display()));
        }
    }
    lines.push("default-character-set=utf8mb4".into());
    scratch.write("my.cnf", &(lines.join("\n") + "\n"))
}

pub async fn pg_server_major(conn: &Connection, database: &str) -> Result<u32, String> {
    let pool = pg_pool(conn, Some(database)).await?;
    let num: String = sqlx::query_scalar("SHOW server_version_num")
        .fetch_one(&pool)
        .await
        .map_err(|e| e.to_string())?;
    Ok(num.parse::<u32>().unwrap_or(0) / 10_000)
}

async fn mysql_server_is_mariadb(conn: &Connection) -> bool {
    let Ok(pool) = mysql_pool(conn, None).await else {
        return false;
    };
    sqlx::query("SELECT VERSION()")
        .fetch_one(&pool)
        .await
        .ok()
        .and_then(|r| r.try_get::<String, _>(0).ok())
        .is_some_and(|v| v.contains("MariaDB"))
}

// ---------------------------------------------------------------------------
// Running

/// Keep the last 4 KiB of a tool's messages, without passwords.
fn tail(text: &str) -> String {
    let lines: Vec<&str> = text
        .lines()
        .filter(|l| !l.trim().is_empty())
        .filter(|l| !l.contains("Using a password on the command line"))
        .collect();
    let joined = lines.join("\n");
    let start = joined.len().saturating_sub(4096);
    let start = (start..joined.len())
        .find(|i| joined.is_char_boundary(*i))
        .unwrap_or(0);
    joined[start..].to_string()
}

fn register(id: &str, child: Child) -> ChildSlot {
    let slot = Arc::new(Mutex::new(Some(child)));
    RUNNING
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .insert(id.to_string(), slot.clone());
    slot
}

fn unregister(id: &str) {
    RUNNING.lock().unwrap_or_else(|p| p.into_inner()).remove(id);
}

/// Wait for a registered tool. Cancel can stop it all the while: the slot is
/// free between looks.
fn wait_for(slot: &ChildSlot) -> bool {
    loop {
        let mut held = slot.lock().unwrap_or_else(|p| p.into_inner());
        match held.as_mut().map(Child::try_wait) {
            Some(Ok(None)) => {}
            Some(Ok(Some(status))) => {
                held.take();
                return status.success();
            }
            Some(Err(_)) | None => return false,
        }
        drop(held);
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
}

fn read_stderr(child: &mut Child) -> std::thread::JoinHandle<String> {
    let stderr = child.stderr.take();
    std::thread::spawn(move || {
        let mut text = String::new();
        if let Some(mut err) = stderr {
            let mut buf = Vec::new();
            let _ = err.read_to_end(&mut buf);
            text = String::from_utf8_lossy(&buf).to_string();
        }
        text
    })
}

/// Run a dump program, gzipping its output into `out`.
fn dump_to(id: &str, mut command: Command, out: &Path) -> Result<(), String> {
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = command.spawn().map_err(|e| {
        format!(
            "cannot start {}: {e}",
            command.get_program().to_string_lossy()
        )
    })?;
    let stdout = child.stdout.take();
    let errors = read_stderr(&mut child);
    let slot = register(id, child);
    let written = (|| -> io::Result<()> {
        let file = fs::OpenOptions::new()
            .create(true)
            .truncate(true)
            .write(true)
            .mode(0o600)
            .open(out)?;
        let mut gz = GzEncoder::new(io::BufWriter::new(file), Compression::new(6));
        if let Some(mut stdout) = stdout {
            io::copy(&mut stdout, &mut gz)?;
        }
        gz.finish()?.flush()
    })();
    let ok = wait_for(&slot);
    unregister(id);
    let errors = errors.join().unwrap_or_default();
    if !ok {
        let message = tail(&errors);
        return Err(if message.is_empty() {
            "The backup stopped".into()
        } else {
            message
        });
    }
    written.map_err(|e| format!("cannot write the backup: {e}"))
}

/// A backup's file, counting what is read of it.
struct Counted<'a> {
    file: fs::File,
    meter: &'a Meter,
}

impl io::Read for Counted<'_> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if self.meter.stopped() {
            return Err(io::Error::other("stopped"));
        }
        let n = self.file.read(buf)?;
        self.meter.read.fetch_add(n as u64, Ordering::Relaxed);
        Ok(n)
    }
}

/// Run a restore program, feeding it `first`, then `input` un-gzipped.
fn restore_from(
    id: &str,
    mut command: Command,
    first: &str,
    input: &Path,
    meter: &Meter,
) -> Result<String, String> {
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    let mut child = command.spawn().map_err(|e| {
        format!(
            "cannot start {}: {e}",
            command.get_program().to_string_lossy()
        )
    })?;
    let stdin = child.stdin.take();
    let errors = read_stderr(&mut child);
    let slot = register(id, child);
    let fed = (|| -> io::Result<()> {
        let file = fs::File::open(input)?;
        let mut gz = GzDecoder::new(io::BufReader::new(Counted { file, meter }));
        if let Some(mut stdin) = stdin {
            stdin.write_all(first.as_bytes())?;
            io::copy(&mut gz, &mut stdin)?;
        }
        Ok(())
    })();
    if meter.stopped() {
        // Stopped before the tool was known to `cancel`, or while it read.
        cancel(id);
    }
    let ok = wait_for(&slot);
    unregister(id);
    let errors = errors.join().unwrap_or_default();
    if !ok {
        let message = tail(&errors);
        return Err(if message.is_empty() {
            "The restore stopped".into()
        } else {
            message
        });
    }
    if let Err(e) = fed {
        return Err(format!("cannot read the backup: {e}"));
    }
    Ok(tail(&errors))
}

/// Make a backup; the description is saved as it goes, so the window
/// shows it running.
pub async fn run_backup(data_dir: PathBuf, conn: Connection, mut backup: Backup) -> Backup {
    let _working = Working::start();
    let result = make_backup(&data_dir, &conn, &mut backup).await;
    let path = file_path(&data_dir, &backup);
    match result {
        Ok(()) => {
            backup.status = "done".into();
            backup.size = fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
        }
        Err(err) => {
            // Cancel wrote that down; this is the job's own copy.
            let cancelled = find(&data_dir, &backup.id).is_ok_and(|b| b.status == "cancelled");
            backup.status = if cancelled {
                "cancelled".into()
            } else {
                "failed".into()
            };
            backup.error = if cancelled { String::new() } else { err };
            let _ = fs::remove_file(&path);
        }
    }
    backup.finished_at = crate::api::unix_now();
    let _ = save_meta(&data_dir, &backup);
    backup
}

async fn make_backup(
    data_dir: &Path,
    conn: &Connection,
    backup: &mut Backup,
) -> Result<(), String> {
    let out = file_path(data_dir, backup);
    let id = backup.id.clone();
    match conn.engine {
        Engine::Sqlite => {
            let pool = sqlite_pool(conn).await?;
            let scratch = Scratch::new(data_dir, &id)?;
            let copy = scratch.path.join("copy.sqlite");
            // SQLite's literal: only ' is doubled.
            let text = copy.display().to_string().replace('\'', "''");
            sqlx::raw_sql(sqlx::AssertSqlSafe(format!("VACUUM INTO '{text}'")))
                .execute(&pool)
                .await
                .map_err(|e| e.to_string())?;
            backup.tool = "SQLite VACUUM INTO".into();
            tokio::task::spawn_blocking(move || -> Result<(), String> {
                let file = fs::OpenOptions::new()
                    .create(true)
                    .truncate(true)
                    .write(true)
                    .mode(0o600)
                    .open(&out)
                    .map_err(|e| e.to_string())?;
                let mut gz = GzEncoder::new(io::BufWriter::new(file), Compression::new(6));
                io::copy(
                    &mut fs::File::open(&copy).map_err(|e| e.to_string())?,
                    &mut gz,
                )
                .map_err(|e| e.to_string())?;
                gz.finish()
                    .map_err(|e| e.to_string())?
                    .flush()
                    .map_err(|e| e.to_string())?;
                drop(scratch);
                Ok(())
            })
            .await
            .map_err(|e| e.to_string())?
        }
        Engine::Postgres => {
            let major = pg_server_major(conn, &backup.database).await?;
            let tool = pg_tool("pg_dump", major)?;
            backup.tool = tool.label.clone();
            let mut scratch = Scratch::new(data_dir, &id)?;
            let env = pg_env(conn, &backup.database, &mut scratch).await?;
            let mut command = Command::new(&tool.path);
            command
                .env_clear()
                .env("PATH", "/usr/bin:/bin")
                .env("LANG", "C.UTF-8")
                .envs(env)
                .args([
                    "--format=plain",
                    "--no-password",
                    "--no-owner",
                    "--no-privileges",
                ]);
            match backup.what.as_str() {
                "schema" => {
                    command.arg("--schema-only");
                }
                "data" => {
                    command.arg("--data-only");
                }
                _ => {}
            }
            tokio::task::spawn_blocking(move || {
                let result = dump_to(&id, command, &out);
                drop(scratch);
                result
            })
            .await
            .map_err(|e| e.to_string())?
        }
        Engine::Mysql => {
            let tool = mysql_tool(&["mysqldump", "mariadb-dump"])?;
            backup.tool = tool.label.clone();
            let server_mariadb = mysql_server_is_mariadb(conn).await;
            let mut scratch = Scratch::new(data_dir, &id)?;
            let defaults = mysql_defaults(conn, &tool, &mut scratch).await?;
            let mut command = Command::new(&tool.path);
            command
                .env_clear()
                .env("PATH", "/usr/bin:/bin")
                .env("LANG", "C.UTF-8")
                .arg(format!("--defaults-extra-file={}", defaults.display()))
                .args([
                    "--single-transaction",
                    "--routines",
                    "--triggers",
                    "--hex-blob",
                    "--no-tablespaces",
                    "--skip-lock-tables",
                ]);
            let client_mariadb = tool.label.contains("MariaDB");
            if !client_mariadb {
                command.arg("--set-gtid-purged=OFF");
                if server_mariadb {
                    command.arg("--column-statistics=0");
                }
            }
            match backup.what.as_str() {
                "schema" => {
                    command.arg("--no-data");
                }
                "data" => {
                    command.arg("--no-create-info");
                }
                _ => {}
            }
            command.arg("--").arg(&backup.database);
            tokio::task::spawn_blocking(move || {
                let result = dump_to(&id, command, &out);
                drop(scratch);
                result
            })
            .await
            .map_err(|e| e.to_string())?
        }
    }
}

/// Remove what a PostgreSQL database has, before a backup goes in. psql runs
/// it in the restore's own transaction, so a failure brings everything back.
/// Schema public stays with its grants, extensions stay with their parts.
pub const PG_EMPTY: &str = r#"SET LOCAL client_min_messages = warning;
DO $rast$
DECLARE r record;
BEGIN
  FOR r IN SELECT n.nspname FROM pg_namespace n
    WHERE n.nspname NOT LIKE 'pg\_%' AND n.nspname NOT IN ('information_schema', 'public')
      AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_namespace'::regclass AND d.objid = n.oid AND d.deptype = 'e')
  LOOP
    EXECUTE format('DROP SCHEMA IF EXISTS %I CASCADE', r.nspname);
  END LOOP;
  FOR r IN SELECT c.relname, CASE c.relkind WHEN 'v' THEN 'VIEW' WHEN 'm' THEN 'MATERIALIZED VIEW' WHEN 'f' THEN 'FOREIGN TABLE' WHEN 'S' THEN 'SEQUENCE' ELSE 'TABLE' END AS kind
    FROM pg_class c
    WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
      AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e')
    ORDER BY c.relkind = 'S'
  LOOP
    EXECUTE format('DROP %s IF EXISTS public.%I CASCADE', r.kind, r.relname);
  END LOOP;
  FOR r IN SELECT p.proname, pg_get_function_identity_arguments(p.oid) AS args FROM pg_proc p
    WHERE p.pronamespace = 'public'::regnamespace
      AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
  LOOP
    EXECUTE format('DROP ROUTINE IF EXISTS public.%I(%s) CASCADE', r.proname, r.args);
  END LOOP;
  FOR r IN SELECT t.typname FROM pg_type t LEFT JOIN pg_class c ON c.oid = t.typrelid
    WHERE t.typnamespace = 'public'::regnamespace AND (t.typtype IN ('e', 'd', 'r') OR c.relkind = 'c')
      AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_type'::regclass AND d.objid = t.oid AND d.deptype = 'e')
  LOOP
    EXECUTE format('DROP TYPE IF EXISTS public.%I CASCADE', r.typname);
  END LOOP;
END
$rast$;
"#;

/// What the mysql client runs before a backup: with `empty`, the database is
/// made again (accounts keep their access to it: that goes by its name).
pub fn mysql_first(
    conn: &Connection,
    database: &str,
    empty: bool,
    charset: &str,
    collation: &str,
) -> String {
    let mut first = String::new();
    if conn.id == crate::api::MY_MYSQL {
        // The account's own server copies itself nowhere: its binary log
        // would only write all of it twice.
        first.push_str("SET SESSION sql_log_bin=0;\n");
    }
    if empty {
        let name = crate::model::quote_mysql(database);
        first.push_str(&format!(
            "DROP DATABASE IF EXISTS {name};\nCREATE DATABASE {name} CHARACTER SET {charset} COLLATE {collation};\nUSE {name};\n"
        ));
    }
    first
}

/// Restore `backup` into `database` (which exists), after the statements in
/// `first`. Answers the tool's notices.
pub async fn restore(
    data_dir: &Path,
    conn: &Connection,
    backup: &Backup,
    database: &str,
    job: &str,
    first: String,
    meter: Arc<Meter>,
) -> Result<String, String> {
    let input = file_path(data_dir, backup);
    if !input.is_file() {
        return Err("This backup's file is gone".into());
    }
    if backup.engine != conn.engine {
        return Err(format!(
            "This is a {} backup; the connection is {}",
            backup.engine.label(),
            conn.engine.label()
        ));
    }
    let job = job.to_string();
    match conn.engine {
        Engine::Sqlite => {
            let target = resolve_sqlite_path(data_dir, &conn.file_path)?;
            pool::forget(&conn.id).await;
            tokio::task::spawn_blocking(move || -> Result<String, String> {
                let tmp = target.with_extension("restoring");
                {
                    let file = fs::File::open(&input).map_err(|e| e.to_string())?;
                    let mut gz = GzDecoder::new(io::BufReader::new(Counted {
                        file,
                        meter: &meter,
                    }));
                    let mut out = fs::File::create(&tmp).map_err(|e| e.to_string())?;
                    io::copy(&mut gz, &mut out)
                        .map_err(|e| format!("cannot read the backup: {e}"))?;
                    out.sync_all().ok();
                }
                let mut head = [0u8; 16];
                fs::File::open(&tmp)
                    .and_then(|mut f| f.read_exact(&mut head))
                    .map_err(|e| e.to_string())?;
                if &head != b"SQLite format 3\0" {
                    let _ = fs::remove_file(&tmp);
                    return Err("This file is not a SQLite database".into());
                }
                let mut wal = target.clone().into_os_string();
                wal.push("-wal");
                let mut shm = target.clone().into_os_string();
                shm.push("-shm");
                let _ = fs::remove_file(PathBuf::from(wal));
                let _ = fs::remove_file(PathBuf::from(shm));
                fs::rename(&tmp, &target).map_err(|e| e.to_string())?;
                Ok(String::new())
            })
            .await
            .map_err(|e| e.to_string())?
        }
        Engine::Postgres => {
            let major = pg_server_major(conn, database).await?;
            let tool = pg_tool("psql", major)?;
            let mut scratch = Scratch::new(data_dir, &job)?;
            let env = pg_env(conn, database, &mut scratch).await?;
            let mut command = Command::new(&tool.path);
            command
                .env_clear()
                .env("PATH", "/usr/bin:/bin")
                .env("LANG", "C.UTF-8")
                .envs(env)
                .args([
                    "--no-password",
                    "--no-psqlrc",
                    "--quiet",
                    "--single-transaction",
                    "--set",
                    "ON_ERROR_STOP=1",
                    "--file",
                    "-",
                ]);
            tokio::task::spawn_blocking(move || {
                let result = restore_from(&job, command, &first, &input, &meter);
                drop(scratch);
                result
            })
            .await
            .map_err(|e| e.to_string())?
        }
        Engine::Mysql => {
            let tool = mysql_tool(&["mysql", "mariadb"])?;
            let mut scratch = Scratch::new(data_dir, &job)?;
            let defaults = mysql_defaults(conn, &tool, &mut scratch).await?;
            let mut command = Command::new(&tool.path);
            command
                .env_clear()
                .env("PATH", "/usr/bin:/bin")
                .env("LANG", "C.UTF-8")
                .arg(format!("--defaults-extra-file={}", defaults.display()))
                .arg("--batch")
                .arg(format!("--database={database}"));
            tokio::task::spawn_blocking(move || {
                let result = restore_from(&job, command, &first, &input, &meter);
                drop(scratch);
                result
            })
            .await
            .map_err(|e| e.to_string())?
        }
    }
}

/// A new backup's description.
pub fn new_backup(conn: &Connection, database: &str, what: &str, user: &str, now: i64) -> Backup {
    Backup {
        id: make_id("b", now),
        connection_id: conn.id.clone(),
        connection_name: conn.name.clone(),
        engine: conn.engine,
        database: database.to_string(),
        what: match what {
            "schema" | "data" => what.to_string(),
            _ => "all".to_string(),
        },
        status: "running".into(),
        error: String::new(),
        size: 0,
        created_at: now,
        finished_at: 0,
        tool: String::new(),
        imported: false,
        before_restore: false,
        user: user.to_string(),
    }
}

/// Is this file (first bytes) gzip? Imported plain SQL is gzipped on the way in.
pub fn is_gzip(head: &[u8]) -> bool {
    head.starts_with(&[0x1f, 0x8b])
}

/// The engine a dump says it is of, from its first lines.
pub fn dump_engine(head: &[u8]) -> Option<Engine> {
    let mut text = [0u8; 512];
    let mut filled = 0;
    let mut gz;
    let mut plain = head;
    let from: &mut dyn io::Read = if is_gzip(head) {
        gz = GzDecoder::new(head);
        &mut gz
    } else {
        &mut plain
    };
    while filled < text.len() {
        match from.read(&mut text[filled..]) {
            Ok(n) if n > 0 => filled += n,
            _ => break,
        }
    }
    let text = String::from_utf8_lossy(&text[..filled]);
    if text.starts_with("SQLite format 3\0") {
        Some(Engine::Sqlite)
    } else if text.contains("-- PostgreSQL database dump") {
        Some(Engine::Postgres)
    } else if ["-- MySQL dump", "-- MariaDB dump", "-- mysqldump"]
        .iter()
        .any(|mark| text.contains(mark))
    {
        Some(Engine::Mysql)
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_dump_says_what_it_is_of() {
        let mysql = b"-- MySQL dump 10.13  Distrib 8.4.13, for Linux (x86_64)\n--\n";
        assert_eq!(dump_engine(mysql), Some(Engine::Mysql));
        let mut gz = GzEncoder::new(Vec::new(), Compression::new(6));
        gz.write_all(mysql).unwrap();
        assert_eq!(dump_engine(&gz.finish().unwrap()), Some(Engine::Mysql));
        assert_eq!(
            dump_engine(b"--\n-- PostgreSQL database dump\n--\n"),
            Some(Engine::Postgres)
        );
        assert_eq!(dump_engine(b"SQLite format 3\0..."), Some(Engine::Sqlite));
        assert_eq!(dump_engine(b"CREATE TABLE t (x int);"), None);
    }

    #[test]
    fn only_a_replace_makes_the_mysql_database_again() {
        let mut conn = Connection::new("c".into(), Engine::Mysql, 0);
        let (charset, collation) = ("utf8mb4", "utf8mb4_unicode_ci");
        assert_eq!(mysql_first(&conn, "shop", false, charset, collation), "");
        assert_eq!(
            mysql_first(&conn, "a`b", true, charset, collation),
            "DROP DATABASE IF EXISTS `a``b`;\nCREATE DATABASE `a``b` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;\nUSE `a``b`;\n"
        );
        conn.id = crate::api::MY_MYSQL.into();
        assert_eq!(
            mysql_first(&conn, "shop", false, charset, collation),
            "SET SESSION sql_log_bin=0;\n"
        );
    }

    #[test]
    fn app_centers_runtimes_are_beside_its_commands() {
        let root = std::env::temp_dir().join(format!("rast-db-bin-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(root.join("packages/bin")).unwrap();
        assert_eq!(runtimes_beside(&root.join("packages/bin")), None);
        fs::create_dir_all(root.join("packages/runtimes")).unwrap();
        assert_eq!(
            runtimes_beside(&root.join("packages/bin")),
            Some(root.join("packages/runtimes"))
        );
        assert_eq!(runtimes_beside(Path::new("/")), None);
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn tool_versions_are_read_from_their_banners() {
        let parse = |text: &str| {
            text.split(|c: char| c.is_whitespace() || c == ',')
                .find(|w| w.chars().next().is_some_and(|c| c.is_ascii_digit()) && w.contains('.'))
                .and_then(|n| n.split('.').next()?.parse::<u32>().ok())
        };
        assert_eq!(
            parse("pg_dump (PostgreSQL) 18.7 (Ubuntu 18.7-0ubuntu0.26.04.1)"),
            Some(18)
        );
        assert_eq!(
            parse("mysqldump  Ver 8.4.13 for Linux on x86_64 (MySQL Community Server - GPL)"),
            Some(8)
        );
        assert_eq!(
            parse("mariadb-dump from 11.4.5-MariaDB, client 10.19"),
            Some(11)
        );
        assert_eq!(
            tail("a\n\nmysqldump: [Warning] Using a password on the command line\nb"),
            "a\nb"
        );
    }

    #[tokio::test]
    async fn sqlite_backs_up_and_restores() {
        let dir = std::env::temp_dir().join(format!("rast-db-backup-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let mut conn = Connection::new("backup-test".into(), Engine::Sqlite, 0);
        conn.name = "t".into();
        conn.file_path = dir.join("b.db").display().to_string();
        crate::sql::run_script(
            &conn,
            "main",
            "CREATE TABLE t (x TEXT); INSERT INTO t VALUES ('kept');",
        )
        .await
        .unwrap();
        let backup = new_backup(&conn, "main", "all", "admin", 100);
        save_meta(&dir, &backup).unwrap();
        let done = run_backup(dir.clone(), conn.clone(), backup).await;
        assert_eq!(done.status, "done", "{}", done.error);
        assert!(done.size > 0);
        crate::sql::run_script(&conn, "main", "DELETE FROM t")
            .await
            .unwrap();
        let meter = Arc::new(Meter::default());
        restore(&dir, &conn, &done, "main", "r1", String::new(), meter)
            .await
            .unwrap();
        let out = crate::sql::run_script(&conn, "main", "SELECT x FROM t")
            .await
            .unwrap();
        assert_eq!(out.results[0].rows, vec![vec![serde_json::json!("kept")]]);
        assert_eq!(list(&dir).len(), 1);
        delete(&dir, &done.id).unwrap();
        assert!(list(&dir).is_empty());
        crate::pool::forget("backup-test").await;
        let _ = std::fs::remove_dir_all(dir);
    }
}
