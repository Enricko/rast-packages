//! Restores run on their own, as backups do: a dump of some hundred
//! megabytes takes minutes to hours, and a proxy in front of RAST gives a
//! request about 100 seconds (Cloudflare answers 524 then, while the restore
//! goes on unseen).
//!
//! Each has its record beside the backups (`restores/<id>.json`): what went
//! where, how far it is, and what stopped it.

use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, LazyLock, Mutex,
    },
    time::Duration,
};

use serde::{Deserialize, Serialize};

use crate::{
    backup::{self, Backup},
    engine,
    model::{ensure_private_dir, is_protected_db, validate_db_name, Connection, Engine},
};

/// Finished restores kept in the list.
const KEPT: usize = 20;
/// How often a window hears how far a restore is.
const TELL_EVERY: Duration = Duration::from_secs(2);

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Restore {
    pub id: String,
    pub backup_id: String,
    /// The database the backup was made of.
    pub backup_database: String,
    pub connection_id: String,
    pub connection_name: String,
    pub engine: Engine,
    /// The database it goes into.
    pub database: String,
    /// Everything in that database goes first.
    #[serde(default)]
    pub replace: bool,
    /// The backup made of that database before anything in it changed.
    #[serde(default)]
    pub saved_as: String,
    /// `running`, `done`, `failed` or `cancelled`.
    pub status: String,
    /// While it runs: `starting`, `saving` (that backup), then `restoring`
    /// and `finishing`, when the database changes.
    #[serde(default)]
    pub step: String,
    /// How much of the backup the database has, in percent.
    #[serde(default)]
    pub percent: u8,
    #[serde(default)]
    pub error: String,
    #[serde(default)]
    pub notices: String,
    pub created_at: i64,
    #[serde(default)]
    pub finished_at: i64,
    #[serde(default)]
    pub user: String,
}

impl Restore {
    /// Whether it got as far as changing the database.
    fn changes(&self) -> bool {
        matches!(self.step.as_str(), "restoring" | "finishing")
    }
}

/// How far a job is, and whether someone stopped it.
#[derive(Debug, Default)]
pub struct Meter {
    /// Bytes of the backup's file, and how many of them were read.
    pub total: AtomicU64,
    pub read: AtomicU64,
    pub cancelled: AtomicBool,
}

impl Meter {
    pub fn percent(&self) -> u8 {
        let total = self.total.load(Ordering::Relaxed);
        if total == 0 {
            return 0;
        }
        let read = self.read.load(Ordering::Relaxed).min(total);
        (read.saturating_mul(100) / total) as u8
    }

    pub fn stopped(&self) -> bool {
        self.cancelled.load(Ordering::Relaxed)
    }

    /// Where the restore is, once the database gets the backup.
    fn step(&self) -> &'static str {
        let total = self.total.load(Ordering::Relaxed);
        if total > 0 && self.read.load(Ordering::Relaxed) >= total {
            "finishing"
        } else {
            "restoring"
        }
    }
}

struct Job {
    restore: Mutex<Restore>,
    meter: Arc<Meter>,
}

impl Job {
    fn now(&self) -> Restore {
        let mut restore = self
            .restore
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone();
        if restore.status == "running" && restore.changes() {
            restore.step = self.meter.step().into();
            restore.percent = self.meter.percent();
        }
        restore
    }

    fn set(&self, change: impl FnOnce(&mut Restore)) -> Restore {
        let mut restore = self.restore.lock().unwrap_or_else(|p| p.into_inner());
        change(&mut restore);
        restore.clone()
    }
}

static JOBS: LazyLock<Mutex<HashMap<String, Arc<Job>>>> = LazyLock::new(Default::default);

fn jobs() -> std::sync::MutexGuard<'static, HashMap<String, Arc<Job>>> {
    JOBS.lock().unwrap_or_else(|p| p.into_inner())
}

fn dir(data_dir: &Path) -> PathBuf {
    data_dir.join("restores")
}

fn save(data_dir: &Path, restore: &Restore) -> Result<(), String> {
    let folder = dir(data_dir);
    ensure_private_dir(&folder)?;
    let path = folder.join(format!("{}.json", restore.id));
    let tmp = path.with_extension("json.tmp");
    let text = serde_json::to_vec_pretty(restore).map_err(|e| e.to_string())?;
    fs::write(&tmp, text).map_err(|e| e.to_string())?;
    fs::rename(&tmp, &path).map_err(|e| e.to_string())
}

/// The restores, newest first; a running one as far as it is now.
pub fn list(data_dir: &Path) -> Vec<Restore> {
    let mut out: Vec<Restore> = fs::read_dir(dir(data_dir))
        .into_iter()
        .flatten()
        .flatten()
        .filter(|e| e.file_name().to_string_lossy().ends_with(".json"))
        .filter_map(|e| fs::read(e.path()).ok())
        .filter_map(|raw| serde_json::from_slice(&raw).ok())
        .collect();
    let live = jobs();
    for restore in &mut out {
        if let Some(job) = live.get(&restore.id) {
            *restore = job.now();
        }
    }
    drop(live);
    out.sort_by(|a, b| (b.created_at, &b.id).cmp(&(a.created_at, &a.id)));
    out
}

/// Take a finished restore off the list.
pub fn forget(data_dir: &Path, id: &str) -> Result<(), String> {
    let found = list(data_dir)
        .into_iter()
        .find(|r| r.id == id)
        .ok_or("Restore not found")?;
    if found.status == "running" {
        return Err("This restore is still running: stop it first".into());
    }
    fs::remove_file(dir(data_dir).join(format!("{}.json", found.id))).map_err(|e| e.to_string())
}

/// Stop a running restore.
pub fn cancel(id: &str) -> bool {
    let Some(job) = jobs().get(id).cloned() else {
        return false;
    };
    job.meter.cancelled.store(true, Ordering::Relaxed);
    let saving = job.now().saved_as;
    if !saving.is_empty() {
        backup::cancel(&saving);
    }
    backup::cancel(id);
    true
}

/// Whether a running restore reads this backup.
pub fn reads(backup_id: &str) -> bool {
    jobs().values().any(|job| {
        let now = job.now();
        now.backup_id == backup_id || now.saved_as == backup_id
    })
}

/// Restores that ran when the program stopped did not finish.
pub fn settle_after_restart(data_dir: &Path) {
    for mut restore in list(data_dir) {
        if restore.status == "running" {
            restore.status = "failed".into();
            restore.error = with_hint(&restore, "RAST DB Studio stopped while this ran".into());
            let _ = save(data_dir, &restore);
        }
    }
}

/// Why a database is not made, emptied or restored into here.
fn refuse_database(conn: &Connection, database: &str) -> Result<(), String> {
    if conn.engine != Engine::Sqlite {
        let clean = validate_db_name(database)?;
        if conn.engine == Engine::Mysql && is_protected_db(conn.engine, &clean) {
            return Err(format!("{clean} belongs to the server itself"));
        }
    }
    Ok(())
}

/// What a failed restore means for the database, after the tool's message.
fn with_hint(restore: &Restore, error: String) -> String {
    let mut lines = vec![error.trim().to_string()];
    let said = error.to_ascii_lowercase();
    let in_the_way = said.contains("foreign key constraint") || said.contains("already exists");
    if !restore.replace && in_the_way {
        lines.push(
            "Tables that were in the database before are in the way. Restore again and choose \
             “Replace everything in it”."
                .into(),
        );
    }
    if restore.changes() && restore.engine == Engine::Mysql {
        lines.push(format!(
            "{} has the part of the backup that went in before this.",
            restore.database
        ));
    }
    if restore.changes() && !restore.saved_as.is_empty() && restore.engine == Engine::Mysql {
        lines.push("What it had before is in the backup made first.".into());
    }
    lines.join("\n")
}

/// What the program tells its windows, and RAST's audit log.
pub trait Tell: Clone + Send + Sync + 'static {
    fn changed(&self, what: &str) -> impl std::future::Future<Output = ()> + Send;
    fn finished(&self, restore: &Restore) -> impl std::future::Future<Output = ()> + Send;
}

pub struct Order {
    pub backup: Backup,
    pub conn: Connection,
    pub database: String,
    /// Remove everything in the database first.
    pub replace: bool,
    /// Back up what is in the database before that.
    pub save_first: bool,
    pub id: String,
    pub user: String,
    pub now: i64,
}

/// Start a restore. Answers its record at once; it goes on by itself.
pub fn start(data_dir: &Path, order: Order, tell: impl Tell) -> Result<Restore, String> {
    refuse_database(&order.conn, &order.database)?;
    if order.backup.engine != order.conn.engine {
        return Err(format!(
            "This is a {} backup; the connection is {}",
            order.backup.engine.label(),
            order.conn.engine.label()
        ));
    }
    let file = backup::file_path(data_dir, &order.backup);
    let size = fs::metadata(&file)
        .map_err(|_| "This backup's file is gone")?
        .len();
    let restore = Restore {
        id: order.id.clone(),
        backup_id: order.backup.id.clone(),
        backup_database: order.backup.database.clone(),
        connection_id: order.conn.id.clone(),
        connection_name: order.conn.name.clone(),
        engine: order.conn.engine,
        database: order.database.clone(),
        replace: order.replace,
        saved_as: String::new(),
        status: "running".into(),
        step: "starting".into(),
        percent: 0,
        error: String::new(),
        notices: String::new(),
        created_at: order.now,
        finished_at: 0,
        user: order.user.clone(),
    };
    let job = Arc::new(Job {
        restore: Mutex::new(restore.clone()),
        meter: Arc::new(Meter::default()),
    });
    job.meter.total.store(size, Ordering::Relaxed);
    {
        // Two at once in one database undo each other's tables.
        let mut live = jobs();
        if live.values().any(|other| {
            let other = other.now();
            other.connection_id == restore.connection_id && other.database == restore.database
        }) {
            return Err(format!(
                "A restore into {} is running already",
                restore.database
            ));
        }
        live.insert(restore.id.clone(), job.clone());
    }
    if let Err(error) = save(data_dir, &restore) {
        jobs().remove(&restore.id);
        return Err(error);
    }
    for old in list(data_dir)
        .iter()
        .filter(|r| r.status != "running")
        .skip(KEPT)
    {
        let _ = fs::remove_file(dir(data_dir).join(format!("{}.json", old.id)));
    }
    let working = backup::Working::start();
    let data_dir = data_dir.to_path_buf();
    tokio::spawn(async move {
        let ticker = tokio::spawn(tell_progress(job.clone(), tell.clone()));
        let result = run(&data_dir, &job, &order, &tell).await;
        ticker.abort();
        let stopped = job.meter.stopped();
        let done = job.set(|r| {
            if r.changes() {
                r.step = job.meter.step().into();
                r.percent = job.meter.percent();
            }
            match result {
                Ok(notices) => {
                    r.status = "done".into();
                    r.percent = 100;
                    r.notices = notices;
                }
                Err(error) => {
                    r.status = if stopped { "cancelled" } else { "failed" }.into();
                    r.error = with_hint(r, if stopped { "Stopped".into() } else { error });
                }
            }
            r.step = String::new();
            r.finished_at = crate::api::unix_now();
        });
        let _ = save(&data_dir, &done);
        jobs().remove(&done.id);
        tell.finished(&done).await;
        for what in [
            "restores".to_string(),
            format!("databases:{}", done.connection_id),
            format!("tables:{}:{}", done.connection_id, done.database),
        ] {
            tell.changed(&what).await;
        }
        drop(working);
    });
    Ok(restore)
}

async fn tell_progress(job: Arc<Job>, tell: impl Tell) {
    let mut last = (String::new(), 0);
    loop {
        tokio::time::sleep(TELL_EVERY).await;
        let now = job.now();
        let at = (now.step, now.percent);
        if at != last {
            last = at;
            tell.changed("restores").await;
        }
    }
}

async fn run(
    data_dir: &Path,
    job: &Arc<Job>,
    order: &Order,
    tell: &impl Tell,
) -> Result<String, String> {
    let (conn, database) = (&order.conn, order.database.as_str());
    let mut charset = None;
    if conn.engine != Engine::Sqlite {
        let there = engine::list_databases(data_dir, conn)
            .await?
            .into_iter()
            .any(|d| d.name == database);
        if !there {
            engine::create_database(conn, database).await?;
            tell.changed(&format!("databases:{}", conn.id)).await;
        }
        let full = there
            && !engine::list_tables(data_dir, conn, database)
                .await?
                .is_empty();
        if order.save_first && full {
            save_first(data_dir, job, order, tell).await?;
        }
        if conn.engine == Engine::Mysql {
            charset = Some(engine::mysql_charset(conn, database).await?);
        }
    } else if order.save_first && sqlite_is_there(data_dir, conn) {
        save_first(data_dir, job, order, tell).await?;
    }
    if job.meter.stopped() {
        return Err("Stopped".into());
    }
    let first = match (conn.engine, &charset) {
        (Engine::Mysql, Some((charset, collation))) => {
            backup::mysql_first(conn, database, order.replace, charset, collation)
        }
        (Engine::Postgres, _) if order.replace => backup::PG_EMPTY.to_string(),
        _ => String::new(),
    };
    // Written down first: after a restart the record says what may have
    // changed.
    save(data_dir, &job.set(|r| r.step = "restoring".into()))?;
    backup::restore(
        data_dir,
        conn,
        &order.backup,
        database,
        &order.id,
        first,
        job.meter.clone(),
    )
    .await
}

fn sqlite_is_there(data_dir: &Path, conn: &Connection) -> bool {
    crate::model::resolve_sqlite_path(data_dir, &conn.file_path)
        .ok()
        .and_then(|path| fs::metadata(path).ok())
        .is_some_and(|m| m.len() > 0)
}

/// Back up what is in the database; nothing in it changes when that fails.
async fn save_first(
    data_dir: &Path,
    job: &Arc<Job>,
    order: &Order,
    tell: &impl Tell,
) -> Result<(), String> {
    let mut copy = backup::new_backup(
        &order.conn,
        &order.database,
        "all",
        &order.user,
        crate::api::unix_now(),
    );
    copy.before_restore = true;
    backup::save_meta(data_dir, &copy)?;
    let saving = job.set(|r| {
        r.step = "saving".into();
        r.saved_as = copy.id.clone();
    });
    save(data_dir, &saving)?;
    tell.changed("backups").await;
    tell.changed("restores").await;
    let copy = backup::run_backup(data_dir.to_path_buf(), order.conn.clone(), copy).await;
    tell.changed("backups").await;
    if job.meter.stopped() {
        return Err("Stopped".into());
    }
    if copy.status != "done" {
        return Err(format!(
            "The backup of what is in {} did not finish, so nothing in it changed: {}",
            order.database, copy.error
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Clone, Default)]
    struct Heard(Arc<Mutex<Vec<String>>>);

    impl Tell for Heard {
        async fn changed(&self, what: &str) {
            self.0.lock().unwrap().push(what.to_string());
        }
        async fn finished(&self, restore: &Restore) {
            self.0
                .lock()
                .unwrap()
                .push(format!("finished:{}", restore.status));
        }
    }

    fn record(replace: bool, saved_as: &str) -> Restore {
        Restore {
            id: "r-1".into(),
            backup_id: "b-1".into(),
            backup_database: "shop".into(),
            connection_id: "c".into(),
            connection_name: "C".into(),
            engine: Engine::Mysql,
            database: "shop".into(),
            replace,
            saved_as: saved_as.into(),
            status: "running".into(),
            step: "restoring".into(),
            percent: 0,
            error: String::new(),
            notices: String::new(),
            created_at: 1,
            finished_at: 0,
            user: String::new(),
        }
    }

    fn folder(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("rast-db-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    async fn settled(dir: &Path, id: &str) -> Restore {
        for _ in 0..2400 {
            let found = list(dir).into_iter().find(|r| r.id == id).unwrap();
            if found.status != "running" {
                return found;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        panic!("the restore did not finish");
    }

    #[test]
    fn a_failure_says_what_to_do_and_what_the_database_has() {
        let fk = "ERROR 6125 (HY000) at line 1582: Failed to add the foreign key constraint.";
        let kept = with_hint(&record(false, ""), fk.into());
        assert!(kept.contains("Replace everything in it"), "{kept}");
        assert!(kept.contains("the part of the backup"), "{kept}");
        let replaced = with_hint(&record(true, "b-2"), fk.into());
        assert!(!replaced.contains("Replace everything in it"), "{replaced}");
        assert!(replaced.contains("the backup made first"), "{replaced}");
        let mut saving = record(true, "b-2");
        for step in ["starting", "saving"] {
            saving.step = step.into();
            assert_eq!(with_hint(&saving, "disk full".into()), "disk full");
        }
    }

    #[test]
    fn progress_counts_the_backup_s_bytes() {
        let meter = Meter::default();
        assert_eq!(meter.percent(), 0);
        meter.total.store(200, Ordering::Relaxed);
        meter.read.store(90, Ordering::Relaxed);
        assert_eq!((meter.percent(), meter.step()), (45, "restoring"));
        meter.read.store(200, Ordering::Relaxed);
        assert_eq!((meter.percent(), meter.step()), (100, "finishing"));
    }

    #[test]
    fn restores_that_ran_at_a_restart_did_not_finish() {
        let dir = folder("restore-settle");
        save(&dir, &record(true, "b-2")).unwrap();
        settle_after_restart(&dir);
        let found = &list(&dir)[0];
        assert_eq!(found.status, "failed");
        assert!(
            found.error.contains("the backup made first"),
            "{}",
            found.error
        );
        forget(&dir, "r-1").unwrap();
        assert!(list(&dir).is_empty());
        let _ = fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn a_restore_goes_on_by_itself_and_keeps_what_was_there() {
        let dir = folder("restore-job");
        let mut conn = Connection::new("restore-job".into(), Engine::Sqlite, 0);
        conn.file_path = dir.join("b.db").display().to_string();
        let sql = |text: &'static str| {
            let conn = conn.clone();
            async move { crate::sql::run_script(&conn, "main", text).await.unwrap() }
        };
        sql("CREATE TABLE t (x TEXT); INSERT INTO t VALUES ('old');").await;
        let first = backup::new_backup(&conn, "main", "all", "admin", 100);
        let made = backup::run_backup(dir.clone(), conn.clone(), first).await;
        assert_eq!(made.status, "done", "{}", made.error);
        sql("UPDATE t SET x = 'new'").await;

        let heard = Heard::default();
        let order = |id: &str| Order {
            backup: made.clone(),
            conn: conn.clone(),
            database: "main".into(),
            replace: true,
            save_first: true,
            id: id.into(),
            user: "admin".into(),
            now: 200,
        };
        let started = start(&dir, order("r-a"), heard.clone()).unwrap();
        assert_eq!(started.status, "running");
        // One at a time for a database, and its backup stays while it is read.
        assert!(start(&dir, order("r-b"), heard.clone()).is_err());
        assert!(reads(&made.id));

        let done = settled(&dir, "r-a").await;
        assert_eq!(done.status, "done", "{}", done.error);
        assert_eq!(done.percent, 100);
        let rows = sql("SELECT x FROM t").await;
        assert_eq!(rows.results[0].rows, vec![vec![serde_json::json!("old")]]);
        // What was there is a backup of its own.
        let kept = backup::find(&dir, &done.saved_as).unwrap();
        assert!(kept.before_restore && kept.status == "done");
        for _ in 0..400 {
            if heard
                .0
                .lock()
                .unwrap()
                .iter()
                .any(|w| w == "tables:restore-job:main")
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        let heard = heard.0.lock().unwrap().clone();
        assert!(heard.contains(&"finished:done".to_string()), "{heard:?}");
        assert!(heard.contains(&"restores".to_string()), "{heard:?}");
        crate::pool::forget("restore-job").await;
        let _ = fs::remove_dir_all(dir);
    }
}
