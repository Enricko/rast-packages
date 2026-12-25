//! The account's own PostgreSQL server: App Center's PostgreSQL, run by this
//! program in the account's container. Its data stays in the home folder
//! (`~/.local/share/rast-postgres`), and it is reached over a Unix socket in
//! there only, a folder private to the account.
//!
//! It runs while RAST DB Studio does. RAST ends the container a while after
//! the window is closed: [`stop`] shuts the server down first, and what a
//! container that ended without it leaves behind is out of the way at the
//! next start.

use std::{
    ffi::OsStr,
    fs,
    io::Write as _,
    os::unix::fs::OpenOptionsExt as _,
    path::{Path, PathBuf},
    time::Duration,
};

use tokio::{net::UnixStream, process::Command, time::timeout};

use crate::model::ensure_private_dir;

const PORT: u16 = 5432;

/// Why it did not start: a code for the window, and the reason in words.
pub type Problem = (&'static str, String);

/// Where the server keeps what.
pub struct Place {
    base: PathBuf,
}

impl Place {
    pub fn of(home: &Path) -> Self {
        Self {
            base: home.join(".local/share/rast-postgres"),
        }
    }

    pub fn data(&self) -> PathBuf {
        self.base.join("data")
    }

    pub fn run(&self) -> PathBuf {
        self.base.join("run")
    }

    /// How [`crate::api`] connects to it.
    pub fn client_conf(&self) -> PathBuf {
        self.base.join("client.conf")
    }

    fn socket(&self) -> PathBuf {
        self.run().join(format!(".s.PGSQL.{PORT}"))
    }

    /// The major version its files are of, once there are any.
    fn major(&self) -> Option<String> {
        let text = fs::read_to_string(self.data().join("PG_VERSION")).ok()?;
        Some(text.trim().to_string()).filter(|v| !v.is_empty())
    }

    /// Whether the server answers. The number in `postmaster.pid`, which
    /// `pg_ctl status` goes by, may be another program's in a new container.
    pub async fn runs(&self) -> bool {
        UnixStream::connect(self.socket()).await.is_ok()
    }

    /// Takes away the lock files of a server that ended with its container.
    /// PostgreSQL believes a number in them that some program has now, and
    /// refuses to start; those of a server that lives stay.
    fn forget_leftovers(&self) {
        let lock = format!(".s.PGSQL.{PORT}.lock");
        for file in [self.data().join("postmaster.pid"), self.run().join(lock)] {
            let Ok(text) = fs::read_to_string(&file) else {
                continue;
            };
            let pid = text
                .lines()
                .next()
                .and_then(|l| l.trim().parse::<u32>().ok());
            if !pid.is_some_and(is_postgres) {
                let _ = fs::remove_file(&file);
            }
        }
    }
}

fn is_postgres(pid: u32) -> bool {
    fs::read_to_string(format!("/proc/{pid}/comm")).is_ok_and(|name| name.trim() == "postgres")
}

/// The folder with App Center's PostgreSQL commands: the version that is the
/// default, or for files of an earlier major version one that reads them, as
/// a server opens its own version's only.
fn programs(path: &OsStr, major: Option<&str>) -> Result<PathBuf, Problem> {
    let whole = |dir: &Path| dir.join("pg_ctl").is_file() && dir.join("initdb").is_file();
    let Some(bin) = std::env::split_paths(path)
        .find(|dir| whole(dir))
        .and_then(|dir| dir.join("pg_ctl").canonicalize().ok())
        .and_then(|pg_ctl| Some(pg_ctl.parent()?.to_path_buf()))
    else {
        return Err((
            "postgres_not_installed",
            "Install PostgreSQL from App Center → Developer tools first.".into(),
        ));
    };
    // <packages>/runtimes/postgresql/<version>/bin
    let version = |bin: &Path| Some(bin.parent()?.file_name()?.to_str()?.to_string());
    let of = |version: &str, major: &str| version.split('.').next() == Some(major);
    let (Some(major), Some(default)) = (major, version(&bin)) else {
        return Ok(bin);
    };
    // A PostgreSQL that is not App Center's says itself what it makes of the
    // files.
    if of(&default, major) || !default.starts_with(|c: char| c.is_ascii_digit()) {
        return Ok(bin);
    }
    let others = bin.parent().and_then(Path::parent);
    let numbers = |v: &str| -> Vec<u32> { v.split('.').map_while(|n| n.parse().ok()).collect() };
    let best = others
        .and_then(|dir| fs::read_dir(dir).ok())
        .into_iter()
        .flatten()
        .flatten()
        .map(|entry| entry.path().join("bin"))
        .filter(|bin| whole(bin) && version(bin).is_some_and(|v| of(&v, major)))
        .max_by_key(|bin| numbers(&version(bin).unwrap_or_default()));
    best.ok_or_else(|| {
        (
            "postgres_other_version",
            format!(
                "Your databases are PostgreSQL {major}'s, and this server has PostgreSQL \
                 {default}. Install PostgreSQL {major} beside it from App Center → Developer \
                 tools, then start again."
            ),
        )
    })
}

fn programs_for(place: &Place) -> Result<PathBuf, Problem> {
    let path = std::env::var_os("PATH").unwrap_or_default();
    programs(&path, place.major().as_deref())
}

/// Whether App Center's PostgreSQL is there to start.
pub fn installed() -> bool {
    programs(&std::env::var_os("PATH").unwrap_or_default(), None).is_ok()
}

async fn said(command: &mut Command, code: &'static str) -> Result<(), Problem> {
    let out = command
        .stdin(std::process::Stdio::null())
        .output()
        .await
        .map_err(|e| (code, format!("PostgreSQL's own program did not run: {e}")))?;
    if out.status.success() {
        return Ok(());
    }
    let text = |raw: &[u8]| String::from_utf8_lossy(raw).trim().to_string();
    let (err, out) = (text(&out.stderr), text(&out.stdout));
    Err((code, if err.is_empty() { out } else { err }))
}

/// Starts the account's server, and makes it the first time.
pub async fn start(home: &Path) -> Result<(), Problem> {
    let place = Place::of(home);
    let bin = programs_for(&place)?;
    let (data, run) = (place.data(), place.run());
    for dir in [&place.base, &run, &data] {
        ensure_private_dir(dir).map_err(|e| ("pg_dir_failed", e))?;
    }
    if place.major().is_none() {
        let mut initdb = Command::new(bin.join("initdb"));
        initdb.arg("-D").arg(&data);
        initdb.args(["-U", "postgres", "--auth=trust"]);
        initdb.args(["--encoding=UTF8", "--no-locale"]);
        said(&mut initdb, "pg_init_failed").await?;
    }
    if !place.runs().await {
        place.forget_leftovers();
        let log = place.base.join("server.log");
        let mut pg_ctl = Command::new(bin.join("pg_ctl"));
        pg_ctl.arg("-D").arg(&data).arg("-l").arg(&log);
        // No network: only the socket.
        pg_ctl.args(["-o", &format!("-k {} -h '' -p {PORT}", run.display())]);
        pg_ctl.args(["-w", "start"]);
        if let Err((code, words)) = said(&mut pg_ctl, "pg_start_failed").await {
            return Err((code, format!("{words}{}", last_words(&log))));
        }
    }
    let conf = format!(
        "socket={}\nport={PORT}\nuser=postgres\ndatabase=postgres\npassword=\n",
        run.display()
    );
    fs::OpenOptions::new()
        .create(true)
        .truncate(true)
        .write(true)
        .mode(0o600)
        .open(place.client_conf())
        .and_then(|mut f| f.write_all(conf.as_bytes()))
        .map_err(|e| ("pg_conf_failed", e.to_string()))
}

/// The end of the server's log: `pg_ctl` only says to look there.
fn last_words(log: &Path) -> String {
    let text = fs::read_to_string(log).unwrap_or_default();
    let lines: Vec<&str> = text.lines().rev().take(4).collect();
    lines.iter().rev().map(|l| format!("\n{l}")).collect()
}

/// Shuts the account's server down, waiting at most `patience`.
pub async fn stop(home: &Path, patience: Duration) {
    let place = Place::of(home);
    if place.major().is_none() || !place.runs().await {
        return;
    }
    let Ok(bin) = programs_for(&place) else {
        return;
    };
    let mut pg_ctl = Command::new(bin.join("pg_ctl"));
    pg_ctl.arg("-D").arg(place.data());
    pg_ctl.args(["-m", "fast", "-w", "stop"]);
    let _ = timeout(patience, said(&mut pg_ctl, "pg_stop_failed")).await;
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A folder of a test's own, gone when the test is.
    struct Folder(PathBuf);

    impl Folder {
        fn new() -> Self {
            // Short: a socket's path has 107 characters at most.
            let name = &uuid::Uuid::new_v4().simple().to_string()[..12];
            let dir = Path::new("/tmp").join(format!("rdb-{name}"));
            fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }

        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for Folder {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn installed_at(root: &Path, versions: &[&str], default: &str) -> std::ffi::OsString {
        for version in versions {
            let bin = root.join("runtimes/postgresql").join(version).join("bin");
            fs::create_dir_all(&bin).unwrap();
            for name in ["pg_ctl", "initdb"] {
                fs::write(bin.join(name), "").unwrap();
            }
        }
        let bin = root.join("bin");
        fs::create_dir_all(&bin).unwrap();
        for name in ["pg_ctl", "initdb"] {
            let target = format!("../runtimes/postgresql/{default}/bin/{name}");
            std::os::unix::fs::symlink(target, bin.join(name)).unwrap();
        }
        std::env::join_paths([Path::new("/nonexistent"), &bin]).unwrap()
    }

    #[test]
    fn files_keep_the_version_that_reads_them() {
        let root = Folder::new();
        let path = installed_at(root.path(), &["18.7", "18.10", "19.0"], "19.0");
        let version = |major| {
            let bin = programs(&path, major).unwrap();
            let version = bin.parent().unwrap().file_name().unwrap();
            version.to_str().unwrap().to_string()
        };
        assert_eq!(version(None), "19.0", "a new one takes the default");
        assert_eq!(version(Some("19")), "19.0");
        assert_eq!(version(Some("18")), "18.10", "the newest of its own");
        let (code, words) = programs(&path, Some("17")).unwrap_err();
        assert_eq!(code, "postgres_other_version");
        assert!(words.contains("PostgreSQL 17's"), "{words}");
        assert!(words.contains("PostgreSQL 19.0"), "{words}");
    }

    #[test]
    fn without_postgresql_it_says_where_to_get_it() {
        let (code, words) = programs(OsStr::new("/nonexistent"), None).unwrap_err();
        assert_eq!(code, "postgres_not_installed");
        assert!(words.contains("App Center"), "{words}");
    }

    #[tokio::test]
    async fn a_dead_servers_lock_goes_and_a_living_ones_stays() {
        let home = Folder::new();
        let place = Place::of(home.path());
        fs::create_dir_all(place.data()).unwrap();
        fs::create_dir_all(place.run()).unwrap();
        let pid = place.data().join("postmaster.pid");
        let lock = place.run().join(".s.PGSQL.5432.lock");
        // This test's own number: a program that lives and is no PostgreSQL.
        for file in [&pid, &lock] {
            fs::write(file, format!("{}\n/data\n", std::process::id())).unwrap();
        }
        assert!(!place.runs().await);
        place.forget_leftovers();
        assert!(!pid.exists() && !lock.exists());
        // One that is called postgres.
        let program = home.path().join("postgres");
        fs::copy("/bin/sleep", &program).unwrap();
        let mut lives = Command::new(&program).arg("30").spawn().unwrap();
        let number = lives.id().unwrap();
        for _ in 0..100 {
            if is_postgres(number) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        fs::write(&pid, format!("{number}\n")).unwrap();
        place.forget_leftovers();
        assert!(pid.exists());
        lives.kill().await.unwrap();
    }

    #[tokio::test]
    async fn the_servers_socket_says_whether_it_runs() {
        let home = Folder::new();
        let place = Place::of(home.path());
        fs::create_dir_all(place.run()).unwrap();
        let listener = tokio::net::UnixListener::bind(place.socket()).unwrap();
        assert!(place.runs().await);
        drop(listener);
        assert!(!place.runs().await, "the file alone is no server");
    }
}
