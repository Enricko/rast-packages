//! Connection pools, kept between requests.
//!
//! Each saved connection gets one small pool per database it works in, and
//! (with an SSH tunnel) one tunnel shared by those pools. A pool is keyed by
//! the connection's settings, so changing a connection gives new pools; ones
//! left unused for ten minutes are closed, with their tunnel.

use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{Arc, LazyLock, Mutex, OnceLock},
    time::{Duration, Instant},
};

use sqlx::{
    mysql::{MySqlConnectOptions, MySqlPoolOptions, MySqlSslMode},
    postgres::{PgConnectOptions, PgPoolOptions, PgSslMode},
    sqlite::{SqliteConnectOptions, SqlitePoolOptions},
    Executor as _, MySqlPool, PgPool, SqlitePool,
};
use tokio::sync::OnceCell;

use crate::{
    model::{resolve_sqlite_path, Connection, Engine, SslMode},
    tunnel::{self, Tunnel},
};

pub const CONNECT_TIMEOUT: Duration = Duration::from_secs(8);
const IDLE: Duration = Duration::from_secs(10 * 60);
const MAX_PER_POOL: u32 = 5;

#[derive(Clone)]
pub enum DbPool {
    Pg(PgPool),
    My(MySqlPool),
    Lite(SqlitePool),
}

impl DbPool {
    async fn close(&self) {
        match self {
            DbPool::Pg(p) => p.close().await,
            DbPool::My(p) => p.close().await,
            DbPool::Lite(p) => p.close().await,
        }
    }
}

type Key = (String, u64, String);
type Ready = (DbPool, Option<Arc<Tunnel>>);

struct Slot {
    cell: Arc<OnceCell<Ready>>,
    last_used: Instant,
}

static POOLS: LazyLock<Mutex<HashMap<Key, Slot>>> = LazyLock::new(Default::default);
type TunnelCell = Arc<OnceCell<Arc<Tunnel>>>;
static TUNNELS: LazyLock<Mutex<HashMap<(String, u64), TunnelCell>>> =
    LazyLock::new(Default::default);
static DATA_DIR: OnceLock<PathBuf> = OnceLock::new();
type KeySink = Box<dyn Fn(&str, &str) + Send + Sync>;
static HOST_KEY_SINK: OnceLock<KeySink> = OnceLock::new();

/// Start the pools: `data_dir` holds the tunnels' sockets; `sink` saves the
/// SSH key a connection learned on its first use.
pub fn init(data_dir: PathBuf, sink: KeySink) {
    let _ = DATA_DIR.set(data_dir);
    let _ = HOST_KEY_SINK.set(sink);
    tokio::spawn(async {
        let mut tick = tokio::time::interval(Duration::from_secs(60));
        loop {
            tick.tick().await;
            reap(IDLE).await;
        }
    });
}

async fn reap(idle: Duration) {
    let stale: Vec<Arc<OnceCell<Ready>>> = {
        let mut pools = POOLS.lock().unwrap_or_else(|p| p.into_inner());
        let keys: Vec<Key> = pools
            .iter()
            .filter(|(_, slot)| slot.last_used.elapsed() >= idle)
            .map(|(key, _)| key.clone())
            .collect();
        keys.iter()
            .filter_map(|key| pools.remove(key))
            .map(|slot| slot.cell)
            .collect()
    };
    for cell in stale {
        if let Some((pool, _)) = cell.get() {
            pool.close().await;
        }
    }
    // A tunnel lives while a pool uses it.
    let mut tunnels = TUNNELS.lock().unwrap_or_else(|p| p.into_inner());
    tunnels.retain(|_, cell| cell.get().is_none_or(|t| Arc::strong_count(t) > 1));
}

/// Close every pool and tunnel of a connection (changed or removed).
pub async fn forget(connection_id: &str) {
    let cells: Vec<Arc<OnceCell<Ready>>> = {
        let mut pools = POOLS.lock().unwrap_or_else(|p| p.into_inner());
        let keys: Vec<Key> = pools
            .keys()
            .filter(|(id, _, _)| id == connection_id)
            .cloned()
            .collect();
        keys.iter()
            .filter_map(|key| pools.remove(key))
            .map(|slot| slot.cell)
            .collect()
    };
    for cell in cells {
        if let Some((pool, _)) = cell.get() {
            pool.close().await;
        }
    }
    TUNNELS
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .retain(|(id, _), _| id != connection_id);
}

fn data_dir() -> PathBuf {
    DATA_DIR
        .get()
        .cloned()
        .unwrap_or_else(|| std::env::temp_dir().join("rast-db"))
}

/// The database a request works in, with the connection's own as default.
fn database_for<'a>(conn: &'a Connection, database: Option<&'a str>) -> &'a str {
    database
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| Some(conn.database.trim()).filter(|s| !s.is_empty()))
        .unwrap_or(conn.engine.default_database())
}

async fn get(conn: &Connection, database: &str) -> Result<Ready, String> {
    let key = (conn.id.clone(), conn.fingerprint(), database.to_string());
    let cell = {
        let mut pools = POOLS.lock().unwrap_or_else(|p| p.into_inner());
        let slot = pools.entry(key).or_insert_with(|| Slot {
            cell: Arc::new(OnceCell::new()),
            last_used: Instant::now(),
        });
        slot.last_used = Instant::now();
        slot.cell.clone()
    };
    cell.get_or_try_init(|| open(conn, database, true))
        .await
        .cloned()
}

/// A pool used once and closed (testing settings before they are saved).
pub async fn probe(
    conn: &Connection,
) -> Result<(DbPool, Option<Arc<Tunnel>>, Option<String>), String> {
    let database = database_for(conn, None).to_string();
    let learned = Arc::new(Mutex::new(None));
    let (pool, tunnel) = open_with(conn, &database, false, learned.clone()).await?;
    let key = learned.lock().unwrap_or_else(|p| p.into_inner()).take();
    Ok((pool, tunnel, key))
}

pub async fn close_probe(pool: DbPool) {
    pool.close().await;
}

/// A failed connection's message: the tunnel's own reason when the SSH side
/// failed (the driver only saw its socket close), else the driver's.
fn through(tunnel: &Option<Arc<Tunnel>>, driver: String) -> String {
    tunnel
        .as_ref()
        .and_then(|t| t.last_error())
        .unwrap_or(driver)
}

async fn open(conn: &Connection, database: &str, shared: bool) -> Result<Ready, String> {
    open_with(conn, database, shared, Arc::new(Mutex::new(None))).await
}

async fn tunnel_for(
    conn: &Connection,
    shared: bool,
    learned: Arc<Mutex<Option<String>>>,
) -> Result<Arc<Tunnel>, String> {
    let fingerprint = conn.fingerprint();
    let name = match conn.engine {
        Engine::Postgres => format!(".s.PGSQL.{}", conn.port_or_default()),
        _ => "mysql.sock".to_string(),
    };
    let opener = |dir: PathBuf| {
        let ssh = conn.ssh.clone();
        let host = conn.host_or_default().to_string();
        let port = conn.port_or_default();
        let id = conn.id.clone();
        let learned = learned.clone();
        let name = name.clone();
        async move {
            let opened = tunnel::open(&ssh, dir, &name, host, port).await?;
            if let Some(key) = opened.learned_key {
                if let Some(sink) = HOST_KEY_SINK.get() {
                    if shared {
                        sink(&id, &key);
                    }
                }
                *learned.lock().unwrap_or_else(|p| p.into_inner()) = Some(key);
            }
            Ok::<_, String>(opened.tunnel)
        }
    };
    if !shared {
        let dir = data_dir().join("t").join(format!("p{fingerprint:x}"));
        return opener(dir).await;
    }
    let cell = TUNNELS
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .entry((conn.id.clone(), fingerprint))
        .or_insert_with(|| Arc::new(OnceCell::new()))
        .clone();
    let dir = data_dir().join("t").join(format!("{fingerprint:x}"));
    cell.get_or_try_init(|| opener(dir)).await.cloned()
}

async fn open_with(
    conn: &Connection,
    database: &str,
    shared: bool,
    learned: Arc<Mutex<Option<String>>>,
) -> Result<Ready, String> {
    if conn.engine == Engine::Sqlite {
        let path = resolve_sqlite_path(&data_dir(), &conn.file_path)?;
        if !conn.read_only {
            crate::model::ready_home_folder(&path)?;
        }
        let mut opts = SqliteConnectOptions::new()
            .filename(&path)
            .foreign_keys(true)
            .busy_timeout(Duration::from_secs(5));
        opts = if conn.read_only {
            opts.read_only(true)
        } else {
            opts.create_if_missing(true)
        };
        let pool = SqlitePoolOptions::new()
            .max_connections(MAX_PER_POOL)
            .acquire_timeout(CONNECT_TIMEOUT)
            .idle_timeout(Some(Duration::from_secs(300)))
            .connect_with(opts)
            .await
            .map_err(|e| format!("SQLite cannot open {}: {e}", path.display()))?;
        return Ok((DbPool::Lite(pool), None));
    }

    let tunnel = if conn.ssh.enabled {
        Some(tunnel_for(conn, shared, learned).await?)
    } else {
        None
    };
    if tunnel.is_none() {
        answers(conn).await?;
    }
    // A socket's path is no name for TLS to check: the server is this computer.
    let host = if conn.socket().is_some() {
        "localhost"
    } else {
        conn.host_or_default()
    };
    let port = conn.port_or_default();
    let user = Some(conn.username.trim())
        .filter(|u| !u.is_empty())
        .unwrap_or(conn.engine.default_user());
    let mode = conn.effective_ssl_mode();

    match conn.engine {
        Engine::Postgres => {
            let mut opts = PgConnectOptions::new()
                .host(host)
                .port(port)
                .username(user)
                .database(database)
                .application_name("RAST DB Studio")
                .ssl_mode(match mode {
                    SslMode::Disable => PgSslMode::Disable,
                    SslMode::Prefer => PgSslMode::Prefer,
                    SslMode::Require => PgSslMode::Require,
                    SslMode::VerifyCa => PgSslMode::VerifyCa,
                    SslMode::VerifyFull => PgSslMode::VerifyFull,
                });
            if !conn.password.is_empty() {
                opts = opts.password(&conn.password);
            }
            if !conn.ssl_ca.is_empty() {
                opts = opts.ssl_root_cert_from_pem(conn.ssl_ca.as_bytes().to_vec());
            }
            if !conn.ssl_cert.is_empty() {
                opts = opts
                    .ssl_client_cert_from_pem(conn.ssl_cert.as_bytes())
                    .ssl_client_key_from_pem(conn.ssl_key.as_bytes());
            }
            if conn.read_only {
                opts = opts.options([("default_transaction_read_only", "on")]);
            }
            if let Some(tunnel) = &tunnel {
                opts = opts.socket(tunnel.dir());
            } else if let Some(dir) = conn.socket() {
                // A socket on this computer: nothing to encrypt.
                opts = opts.socket(dir).ssl_mode(PgSslMode::Disable);
            }
            let pool = PgPoolOptions::new()
                .max_connections(MAX_PER_POOL)
                .acquire_timeout(CONNECT_TIMEOUT)
                .idle_timeout(Some(Duration::from_secs(300)))
                .connect_with(opts)
                .await
                .map_err(|e| through(&tunnel, friendly("PostgreSQL", &e.to_string())))?;
            Ok((DbPool::Pg(pool), tunnel))
        }
        Engine::Mysql => {
            let mut opts = MySqlConnectOptions::new()
                .host(host)
                .port(port)
                .username(user)
                .charset("utf8mb4")
                .ssl_mode(match mode {
                    SslMode::Disable => MySqlSslMode::Disabled,
                    SslMode::Prefer => MySqlSslMode::Preferred,
                    SslMode::Require => MySqlSslMode::Required,
                    SslMode::VerifyCa => MySqlSslMode::VerifyCa,
                    SslMode::VerifyFull => MySqlSslMode::VerifyIdentity,
                });
            if !conn.password.is_empty() {
                opts = opts.password(&conn.password);
            }
            if !database.is_empty() {
                opts = opts.database(database);
            }
            if !conn.ssl_ca.is_empty() {
                opts = opts.ssl_ca_from_pem(conn.ssl_ca.as_bytes().to_vec());
            }
            if !conn.ssl_cert.is_empty() {
                opts = opts
                    .ssl_client_cert_from_pem(conn.ssl_cert.as_bytes())
                    .ssl_client_key_from_pem(conn.ssl_key.as_bytes());
            }
            if let Some(tunnel) = &tunnel {
                opts = opts.socket(tunnel.socket());
            } else if let Some(path) = conn.socket() {
                // A socket on this computer, encrypted when the server offers
                // it: MySQL's caching_sha2_password sends the password once
                // in full, which this driver does over TLS only (or with RSA,
                // which RAST DB Studio leaves out).
                opts = opts.socket(path);
                if mode == SslMode::Disable {
                    opts = opts.ssl_mode(MySqlSslMode::Preferred);
                }
            }
            let read_only = conn.read_only;
            let pool = MySqlPoolOptions::new()
                .max_connections(MAX_PER_POOL)
                .acquire_timeout(CONNECT_TIMEOUT)
                .idle_timeout(Some(Duration::from_secs(300)))
                .after_connect(move |c, _| {
                    Box::pin(async move {
                        if read_only {
                            c.execute("SET SESSION TRANSACTION READ ONLY").await?;
                        }
                        Ok(())
                    })
                })
                .connect_with(opts)
                .await
                .map_err(|e| through(&tunnel, friendly("MySQL", &e.to_string())))?;
            Ok((DbPool::My(pool), tunnel))
        }
        Engine::Sqlite => unreachable!("SQLite opened above"),
    }
}

/// Whether a server on a socket of this computer runs. The driver asks a
/// stopped one again until its time is up, and then says only that.
async fn answers(conn: &Connection) -> Result<(), String> {
    let Some(socket) = conn.socket() else {
        return Ok(());
    };
    let socket = match conn.engine {
        Engine::Postgres => {
            PathBuf::from(socket).join(format!(".s.PGSQL.{}", conn.port_or_default()))
        }
        _ => PathBuf::from(socket),
    };
    match tokio::net::UnixStream::connect(&socket).await {
        Err(e)
            if matches!(
                e.kind(),
                std::io::ErrorKind::NotFound | std::io::ErrorKind::ConnectionRefused
            ) =>
        {
            Err(format!(
                "{} is not running: nothing answers at {}",
                conn.name,
                socket.display()
            ))
        }
        // Any other trouble is the driver's to tell.
        _ => Ok(()),
    }
}

/// Driver errors in words a person can act on.
fn friendly(engine: &str, err: &str) -> String {
    let low = err.to_lowercase();
    if low.contains("pool timed out") || low.contains("timed out") {
        return format!(
            "{engine} gave no answer within 8 seconds: check the host and port, and that its \
             firewall lets this server in"
        );
    }
    if low.contains("connection refused") {
        return format!("{engine} refused the connection: nothing listens on that host and port");
    }
    if low.contains("password authentication failed") || low.contains("access denied") {
        return format!("{engine} refused this user name and password");
    }
    if low.contains("server does not support tls") {
        return format!(
            "{engine} on this server has TLS off: choose the SSL mode prefer or disable"
        );
    }
    if low.contains("invalid peer certificate") || low.contains("unknownissuer") {
        return format!(
            "{engine}'s certificate is signed by an unknown authority: paste its CA certificate, \
             or choose the SSL mode require"
        );
    }
    if low.contains("notvalidforname") || low.contains("not valid for name") {
        return format!(
            "{engine}'s certificate names another host: connect by the name on the certificate, \
             or choose verify-ca"
        );
    }
    format!("{engine}: {err}")
}

/// The connection's shared tunnel (for tools that connect themselves).
pub async fn shared_tunnel(conn: &Connection) -> Result<Arc<Tunnel>, String> {
    tunnel_for(conn, true, Arc::new(Mutex::new(None))).await
}

pub async fn pg_pool(conn: &Connection, database: Option<&str>) -> Result<PgPool, String> {
    match get(conn, database_for(conn, database)).await? {
        (DbPool::Pg(pool), _) => Ok(pool),
        _ => Err("This connection is not PostgreSQL".into()),
    }
}

pub async fn mysql_pool(conn: &Connection, database: Option<&str>) -> Result<MySqlPool, String> {
    match get(conn, database_for(conn, database)).await? {
        (DbPool::My(pool), _) => Ok(pool),
        _ => Err("This connection is not MySQL".into()),
    }
}

pub async fn sqlite_pool(conn: &Connection) -> Result<SqlitePool, String> {
    match get(conn, "main").await? {
        (DbPool::Lite(pool), _) => Ok(pool),
        _ => Err("This connection is not SQLite".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_stopped_server_says_so_at_once() {
        let dir = std::env::temp_dir().join(format!("rast-db-off-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let pg = dir.join(".s.PGSQL.5432");
        // What a server that was killed leaves: a socket nobody listens on.
        drop(std::os::unix::net::UnixListener::bind(&pg).unwrap());
        for (engine, host, at) in [
            (Engine::Postgres, dir.clone(), pg.clone()),
            (Engine::Mysql, dir.join("none.sock"), dir.join("none.sock")),
        ] {
            let mut conn = Connection::new("off".into(), engine, 0);
            conn.name = "Mine".into();
            conn.host = host.display().to_string();
            let started = Instant::now();
            let said = probe(&conn).await.err().unwrap();
            assert_eq!(
                said,
                format!("Mine is not running: nothing answers at {}", at.display())
            );
            assert!(started.elapsed() < CONNECT_TIMEOUT / 2);
        }
        // One that runs is let through to the driver.
        std::fs::remove_file(&pg).unwrap();
        let _there = tokio::net::UnixListener::bind(&pg).unwrap();
        let mut conn = Connection::new("on".into(), Engine::Postgres, 0);
        conn.host = dir.display().to_string();
        assert_eq!(answers(&conn).await, Ok(()));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[tokio::test]
    async fn pools_are_kept_and_closed_when_idle_or_forgotten() {
        let dir = std::env::temp_dir().join(format!("rast-db-pool-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let _ = DATA_DIR.set(dir.clone());
        let mut conn = Connection::new("pool-test".into(), Engine::Sqlite, 0);
        conn.name = "t".into();
        conn.file_path = dir.join("p.db").display().to_string();
        let a = sqlite_pool(&conn).await.unwrap();
        let b = sqlite_pool(&conn).await.unwrap();
        sqlx::query("CREATE TABLE IF NOT EXISTS t (x INTEGER)")
            .execute(&a)
            .await
            .unwrap();
        // The same pool answers both times.
        assert_eq!(a.size(), b.size());
        reap(Duration::from_secs(3600)).await;
        assert!(!a.is_closed());
        forget("pool-test").await;
        assert!(a.is_closed());
        let c = sqlite_pool(&conn).await.unwrap();
        // Only this test's pool grows old (other tests run beside it).
        for (key, slot) in POOLS.lock().unwrap().iter_mut() {
            if key.0 == "pool-test" {
                slot.last_used = Instant::now()
                    .checked_sub(IDLE * 2)
                    .unwrap_or_else(Instant::now);
            }
        }
        reap(IDLE).await;
        assert!(c.is_closed());
        let _ = std::fs::remove_dir_all(dir);
    }
}
