//! File choosers (`docs/BROWSER-DESIGN.md` §8, §18.9). Every page and every
//! frame of another site has its choosers intercepted
//! (`Page.setInterceptFileChooserDialog`); with the policy's
//! `AllowFileSelectionDialogs` off, a chooser that is not intercepted opens
//! nothing. The window asks where the files come from: the device (bytes
//! over the window's socket in pieces) or the account's RAST files (read
//! here through the host API). They land in the session's `uploads/` folder,
//! which Chrome reads but never writes, one folder per file so each keeps
//! its name, and `DOM.setFileInputFiles` hands them to the page. Names and
//! paths reach no log.

use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};

use serde_json::Value;
use tokio::io::AsyncWriteExt as _;
use tokio::sync::{Mutex, broadcast};
use tokio::task::JoinHandle;

use crate::cdp::{Cdp, Command};
use crate::files::{self, MAX_CHOOSER_BYTES, MAX_CHOOSER_FILES, MAX_SESSION_UPLOADS};
use crate::host::{Host, READ_PIECE};
use crate::protocol::{DeviceFile, Outgoing};

/// The `accept` passed on to the window, in characters.
const ACCEPT_MAX: usize = 1024;

/// Where the session's uploads go, and how to read the account's files.
#[derive(Clone)]
pub struct Place {
    pub host: Host,
    pub user: i64,
    /// The session's `uploads/` folder as the package sees it.
    pub folder: PathBuf,
    /// The same folder as Chrome sees it.
    pub in_browser: String,
}

/// A chooser a page opened.
#[derive(Debug, Clone)]
struct Chooser {
    id: u32,
    /// The CDP session of the page or frame it opened in.
    session: String,
    node: i64,
    multiple: bool,
    accept: String,
}

/// The files of one chooser on their way into the uploads folder.
struct Job {
    chooser: u32,
    /// The window that sends the device's bytes; `None` for RAST files.
    viewer: Option<u64>,
    /// Name and size of each file, as far as known.
    files: Vec<(String, u64)>,
    /// The file being written, its index and what it holds so far.
    current: Option<(tokio::fs::File, usize, u64)>,
    /// Files finished.
    done: usize,
    /// Each file's path as Chrome sees it.
    paths: Vec<String>,
    folders: Vec<PathBuf>,
    received: u64,
    total: u64,
    reader: Option<JoinHandle<()>>,
}

impl Job {
    fn new(chooser: u32, viewer: Option<u64>) -> Self {
        Self {
            chooser,
            viewer,
            files: Vec::new(),
            current: None,
            done: 0,
            paths: Vec::new(),
            folders: Vec::new(),
            received: 0,
            total: 0,
            reader: None,
        }
    }

    fn complete(&self) -> bool {
        self.current.is_none() && self.done == self.files.len()
    }

    /// Opens the next file, and finishes empty ones at once.
    fn next_file(&mut self, place: &Place) -> Result<(), &'static str> {
        while self.current.is_none() && self.done < self.files.len() {
            let index = self.done;
            let (name, size) = self.files[index].clone();
            let folder = format!("c{}-{index}", self.chooser);
            let (file, path) =
                files::create_upload(&place.folder, &folder, &name).map_err(|_| "write_failed")?;
            self.folders.push(place.folder.join(&folder));
            self.paths
                .push(format!("{}/{folder}/{name}", place.in_browser));
            debug_assert!(path.ends_with(&name));
            if size == 0 {
                self.done += 1;
            } else {
                self.current = Some((tokio::fs::File::from_std(file), index, 0));
            }
        }
        Ok(())
    }

    /// Writes bytes in order across the files; never past a file's size.
    async fn write(&mut self, place: &Place, mut bytes: &[u8]) -> Result<(), &'static str> {
        while !bytes.is_empty() {
            self.next_file(place)?;
            let Some((file, index, written)) = self.current.as_mut() else {
                return Err("too_many_bytes");
            };
            let size = self.files[*index].1;
            let take = ((size - *written) as usize).min(bytes.len());
            file.write_all(&bytes[..take])
                .await
                .map_err(|_| "write_failed")?;
            *written += take as u64;
            self.received += take as u64;
            bytes = &bytes[take..];
            if *written == size {
                let (mut file, _, _) = self.current.take().expect("current");
                file.flush().await.map_err(|_| "write_failed")?;
                self.done += 1;
            }
        }
        self.next_file(place)
    }

    fn remove(&mut self) {
        if let Some(reader) = self.reader.take() {
            reader.abort();
        }
        self.current = None;
        for folder in self.folders.drain(..) {
            let _ = std::fs::remove_dir_all(folder);
        }
    }
}

#[derive(Default)]
struct State {
    chooser: Option<Chooser>,
    job: Option<Job>,
}

pub struct Uploads {
    place: Place,
    cdp: Cdp,
    tx: broadcast::Sender<Outgoing>,
    next: AtomicU32,
    /// Bytes handed to pages in this session.
    used: AtomicU64,
    state: Mutex<State>,
}

impl Uploads {
    pub fn new(place: Place, cdp: Cdp, tx: broadcast::Sender<Outgoing>) -> Arc<Self> {
        Arc::new(Self {
            place,
            cdp,
            tx,
            next: AtomicU32::new(1),
            used: AtomicU64::new(0),
            state: Mutex::new(State::default()),
        })
    }

    fn say(&self, message: Outgoing) {
        let _ = self.tx.send(message);
    }

    /// The open chooser, for a window that joins.
    pub async fn welcome(&self) -> Vec<Outgoing> {
        let state = self.state.lock().await;
        let mut out = Vec::new();
        if let Some(c) = &state.chooser {
            out.push(Outgoing::Chooser {
                id: c.id,
                multiple: c.multiple,
                accept: c.accept.clone(),
            });
            if let Some(job) = &state.job {
                out.push(Outgoing::UploadProgress {
                    id: c.id,
                    received: job.received,
                    total: job.total,
                });
            }
        }
        out
    }

    /// `Page.fileChooserOpened` in the page or frame of CDP `session`.
    pub fn opened(self: &Arc<Self>, session: &str, params: &Value) {
        let Some(node) = params["backendNodeId"].as_i64() else {
            return; // no input element behind it
        };
        let multiple = params["mode"].as_str() == Some("selectMultiple");
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        let me = self.clone();
        let session = session.to_string();
        // Off the event pump: a call waits for its answer.
        tokio::spawn(async move {
            let accept = me.accept_of(&session, node).await;
            let mut state = me.state.lock().await;
            if state.chooser.as_ref().is_some_and(|c| c.id > id) {
                return; // a newer chooser came first
            }
            me.close(&mut state, None);
            state.chooser = Some(Chooser {
                id,
                session,
                node,
                multiple,
                accept: accept.clone(),
            });
            drop(state);
            me.say(Outgoing::Chooser {
                id,
                multiple,
                accept,
            });
        });
    }

    /// The input's `accept`, or nothing when it cannot be read.
    async fn accept_of(&self, session: &str, node: i64) -> String {
        let Ok(answer) = self
            .cdp
            .call(&Command::describe_node(node), Some(session))
            .await
        else {
            return String::new();
        };
        let attributes = answer["node"]["attributes"]
            .as_array()
            .cloned()
            .unwrap_or_default();
        let accept = attributes
            .chunks(2)
            .find(|pair| pair[0].as_str() == Some("accept"))
            .and_then(|pair| pair.get(1).and_then(Value::as_str))
            .unwrap_or("");
        if accept.chars().count() > ACCEPT_MAX || accept.chars().any(char::is_control) {
            String::new()
        } else {
            accept.to_string()
        }
    }

    /// Closes the open chooser (none is in the page), with `code` when it
    /// failed.
    fn close(&self, state: &mut State, code: Option<&'static str>) {
        if let Some(mut job) = state.job.take() {
            job.remove();
        }
        if let Some(chooser) = state.chooser.take() {
            self.say(Outgoing::ChooserClosed {
                id: chooser.id,
                done: false,
                code,
            });
        }
    }

    /// Takes a chooser's files: checks them against the caps and starts
    /// the job.
    async fn begin(
        &self,
        id: u32,
        count: usize,
    ) -> Result<tokio::sync::MutexGuard<'_, State>, &'static str> {
        let state = self.state.lock().await;
        let Some(chooser) = &state.chooser else {
            return Err("no_chooser");
        };
        if chooser.id != id || state.job.is_some() {
            return Err("no_chooser");
        }
        if count == 0 || count > MAX_CHOOSER_FILES || (!chooser.multiple && count > 1) {
            return Err("too_many_files");
        }
        Ok(state)
    }

    /// The device's files for chooser `id`, from window `viewer`.
    pub async fn device(&self, viewer: u64, id: u32, list: &[DeviceFile]) {
        let mut state = match self.begin(id, list.len()).await {
            Ok(state) => state,
            Err(code) => return self.refuse(id, code).await,
        };
        let total: u64 = list.iter().map(|f| f.size).fold(0, u64::saturating_add);
        if let Err(code) = self.room_for(total) {
            drop(state);
            return self.refuse(id, code).await;
        }
        let mut job = Job::new(id, Some(viewer));
        job.files = list
            .iter()
            .map(|f| (files::safe_name(&f.name, "file"), f.size))
            .collect();
        job.total = total;
        if let Err(code) = job.next_file(&self.place) {
            job.remove();
            state.job = None;
            self.close(&mut state, Some(code));
            return;
        }
        state.job = Some(job);
        self.say(Outgoing::UploadProgress {
            id,
            received: 0,
            total,
        });
        self.finish_if_complete(state).await;
    }

    /// One piece of the device's bytes from window `viewer`.
    pub async fn piece(&self, viewer: u64, id: u32, bytes: &[u8]) {
        let mut state = self.state.lock().await;
        let Some(job) = state.job.as_mut() else {
            return;
        };
        if job.chooser != id || job.viewer != Some(viewer) {
            return;
        }
        if let Err(code) = job.write(&self.place, bytes).await {
            self.close(&mut state, Some(code));
            return;
        }
        let (received, total) = (job.received, job.total);
        self.say(Outgoing::UploadProgress {
            id,
            received,
            total,
        });
        self.finish_if_complete(state).await;
    }

    /// Files of the account's RAST files for chooser `id`.
    pub async fn rast(self: &Arc<Self>, id: u32, paths: Vec<String>) {
        let mut state = match self.begin(id, paths.len()).await {
            Ok(state) => state,
            Err(code) => return self.refuse(id, code).await,
        };
        if !paths.iter().all(|p| files::valid_rast_path(p)) {
            drop(state);
            return self.refuse(id, "bad_path").await;
        }
        let mut job = Job::new(id, None);
        let me = self.clone();
        job.reader = Some(tokio::spawn(async move {
            if let Err(code) = me.read_rast(id, &paths).await {
                let mut state = me.state.lock().await;
                if let Some(job) = state.job.as_mut().filter(|j| j.chooser == id) {
                    job.reader = None; // this task: it ends here
                    me.close(&mut state, Some(code));
                }
            }
        }));
        state.job = Some(job);
    }

    async fn read_rast(&self, id: u32, paths: &[String]) -> Result<(), &'static str> {
        let host = &self.place.host;
        for path in paths {
            let mut offset = 0u64;
            let mut first = true;
            loop {
                let (bytes, size) = host
                    .read_file(self.place.user, path, offset, READ_PIECE)
                    .await
                    .map_err(|e| match e.status {
                        404 => "not_found",
                        403 => "no_access",
                        413 => "too_large",
                        _ => "unavailable",
                    })?;
                let mut state = self.state.lock().await;
                let Some(job) = state.job.as_mut().filter(|j| j.chooser == id) else {
                    return Ok(()); // closed meanwhile
                };
                if first {
                    first = false;
                    let total = job.total.saturating_add(size);
                    if total > MAX_CHOOSER_BYTES
                        || self.used.load(Ordering::Relaxed).saturating_add(total)
                            > MAX_SESSION_UPLOADS
                    {
                        return Err("too_large");
                    }
                    let name = files::safe_name(path.rsplit('/').next().unwrap_or(""), "file");
                    job.files.push((name, size));
                    job.total = total;
                    job.next_file(&self.place)?;
                }
                if bytes.is_empty() && offset < size {
                    return Err("unavailable"); // the file shrank
                }
                job.write(&self.place, &bytes).await?;
                offset += bytes.len() as u64;
                let (received, total) = (job.received, job.total);
                drop(state);
                self.say(Outgoing::UploadProgress {
                    id,
                    received,
                    total,
                });
                if offset >= size {
                    break;
                }
            }
        }
        let mut state = self.state.lock().await;
        if let Some(job) = state.job.as_mut().filter(|j| j.chooser == id) {
            job.reader = None; // this task: never abort itself
            self.finish_if_complete(state).await;
        }
        Ok(())
    }

    /// The person closed chooser `id`, or stopped its upload.
    pub async fn cancel(&self, id: u32) {
        let mut state = self.state.lock().await;
        if state.chooser.as_ref().is_some_and(|c| c.id == id) {
            self.close(&mut state, None);
        }
    }

    /// Window `viewer` left: a device upload it was sending stops.
    pub async fn viewer_left(&self, viewer: u64) {
        let mut state = self.state.lock().await;
        if state.job.as_ref().is_some_and(|j| j.viewer == Some(viewer)) {
            self.close(&mut state, Some("interrupted"));
        }
    }

    async fn refuse(&self, id: u32, code: &'static str) {
        let mut state = self.state.lock().await;
        if state.chooser.as_ref().is_some_and(|c| c.id == id) {
            self.close(&mut state, Some(code));
        }
    }

    fn room_for(&self, total: u64) -> Result<(), &'static str> {
        if total > MAX_CHOOSER_BYTES
            || self.used.load(Ordering::Relaxed).saturating_add(total) > MAX_SESSION_UPLOADS
        {
            Err("too_large")
        } else {
            Ok(())
        }
    }

    /// Hands the files to the page once every byte is written.
    async fn finish_if_complete(&self, mut state: tokio::sync::MutexGuard<'_, State>) {
        if !state
            .job
            .as_ref()
            .is_some_and(|j| j.complete() && j.reader.is_none())
        {
            return;
        }
        let mut job = state.job.take().expect("job");
        let chooser = state.chooser.take().expect("a job has its chooser");
        drop(state);
        let command = Command::set_input_files(&job.paths, chooser.node);
        match self.cdp.call(&command, Some(&chooser.session)).await {
            Ok(_) => {
                self.used.fetch_add(job.total, Ordering::Relaxed);
                self.say(Outgoing::ChooserClosed {
                    id: chooser.id,
                    done: true,
                    code: None,
                });
            }
            Err(_) => {
                job.remove();
                self.say(Outgoing::ChooserClosed {
                    id: chooser.id,
                    done: false,
                    code: Some("page_gone"),
                });
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use serde_json::json;

    use super::*;
    use crate::host::mock::Mock;
    use crate::live::tests::{FakeBrowser, fake_browser};

    struct Setup {
        uploads: Arc<Uploads>,
        rx: broadcast::Receiver<Outgoing>,
        browser: FakeBrowser,
        dir: tempfile::TempDir,
        mock: Mock,
    }

    async fn setup() -> Setup {
        let mock = Mock::start().await;
        let dir = tempfile::tempdir().unwrap();
        let (ours, theirs) = tokio::io::duplex(1 << 16);
        let browser = fake_browser(theirs);
        let (cdp, _events) = Cdp::over(ours);
        let (tx, rx) = broadcast::channel(64);
        let uploads = Uploads::new(
            Place {
                host: mock.host.clone(),
                user: 7,
                folder: dir.path().to_path_buf(),
                in_browser: "/run/session/uploads".into(),
            },
            cdp,
            tx,
        );
        Setup {
            uploads,
            rx,
            browser,
            dir,
            mock,
        }
    }

    async fn next(rx: &mut broadcast::Receiver<Outgoing>) -> Outgoing {
        tokio::time::timeout(Duration::from_secs(2), rx.recv())
            .await
            .expect("a message")
            .unwrap()
    }

    /// Opens a chooser in session `S-A1` and returns its id.
    async fn open(s: &mut Setup, multiple: bool) -> u32 {
        let mode = if multiple {
            "selectMultiple"
        } else {
            "selectSingle"
        };
        s.uploads.opened(
            "S-A1",
            &json!({"frameId": "F", "mode": mode, "backendNodeId": 5}),
        );
        match next(&mut s.rx).await {
            Outgoing::Chooser {
                id, multiple: m, ..
            } => {
                assert_eq!(m, multiple);
                id
            }
            other => panic!("{other:?}"),
        }
    }

    fn files(list: &[(&str, u64)]) -> Vec<DeviceFile> {
        list.iter()
            .map(|(name, size)| DeviceFile {
                name: name.to_string(),
                size: *size,
            })
            .collect()
    }

    async fn closed(rx: &mut broadcast::Receiver<Outgoing>) -> (u32, bool, Option<&'static str>) {
        loop {
            if let Outgoing::ChooserClosed { id, done, code } = next(rx).await {
                return (id, done, code);
            }
        }
    }

    #[tokio::test]
    async fn device_files_land_in_their_own_folders_and_reach_the_input() {
        let mut s = setup().await;
        let id = open(&mut s, true).await;
        // `describeNode` was asked for the input's `accept`.
        assert_eq!(
            s.browser.last("DOM.describeNode")["params"]["backendNodeId"],
            5
        );
        s.uploads
            .device(
                1,
                id,
                &files(&[("../a.pdf", 5), ("b.txt", 0), ("a.pdf", 3)]),
            )
            .await;
        assert!(matches!(
            next(&mut s.rx).await,
            Outgoing::UploadProgress {
                received: 0,
                total: 8,
                ..
            }
        ));
        // Another window's piece is not taken.
        s.uploads.piece(2, id, b"zzzzzzzz").await;
        s.uploads.piece(1, id, b"hel").await;
        assert!(matches!(
            next(&mut s.rx).await,
            Outgoing::UploadProgress { received: 3, .. }
        ));
        s.uploads.piece(1, id, b"loxyz").await;
        assert!(matches!(
            next(&mut s.rx).await,
            Outgoing::UploadProgress { received: 8, .. }
        ));
        assert_eq!(closed(&mut s.rx).await, (id, true, None));
        let set = s.browser.last("DOM.setFileInputFiles");
        assert_eq!(set["sessionId"], "S-A1");
        assert_eq!(set["params"]["backendNodeId"], 5);
        let prefix = format!("/run/session/uploads/c{id}");
        assert_eq!(
            set["params"]["files"],
            json!([
                format!("{prefix}-0/a.pdf"),
                format!("{prefix}-1/b.txt"),
                format!("{prefix}-2/a.pdf")
            ])
        );
        let read = |n: usize, name: &str| {
            std::fs::read(s.dir.path().join(format!("c{id}-{n}/{name}"))).unwrap()
        };
        assert_eq!(read(0, "a.pdf"), b"hello");
        assert_eq!(read(1, "b.txt"), b"");
        assert_eq!(read(2, "a.pdf"), b"xyz");
        // The chooser is over: more bytes go nowhere.
        s.uploads.piece(1, id, b"more").await;
        assert!(s.rx.try_recv().is_err());
    }

    #[tokio::test]
    async fn caps_and_extra_bytes_close_the_chooser_and_leave_nothing() {
        let mut s = setup().await;
        let id = open(&mut s, false).await;
        s.uploads.device(1, id, &files(&[("a", 1), ("b", 1)])).await;
        assert_eq!(closed(&mut s.rx).await, (id, false, Some("too_many_files")));

        let id = open(&mut s, true).await;
        s.uploads
            .device(1, id, &files(&[("a", MAX_CHOOSER_BYTES), ("b", 1)]))
            .await;
        assert_eq!(closed(&mut s.rx).await, (id, false, Some("too_large")));

        let id = open(&mut s, true).await;
        s.uploads.device(1, id, &files(&[("a", 2)])).await;
        s.uploads.piece(1, id, b"abc").await;
        assert_eq!(closed(&mut s.rx).await, (id, false, Some("too_many_bytes")));
        assert_eq!(std::fs::read_dir(s.dir.path()).unwrap().count(), 0);

        // A chooser that is not the open one.
        let id = open(&mut s, true).await;
        s.uploads.device(1, id + 7, &files(&[("a", 1)])).await;
        assert!(s.rx.try_recv().is_err());
        // The window that sends leaves: the chooser closes.
        s.uploads.device(1, id, &files(&[("a", 4)])).await;
        s.uploads.piece(1, id, b"ab").await;
        s.uploads.viewer_left(1).await;
        assert_eq!(closed(&mut s.rx).await, (id, false, Some("interrupted")));
        assert_eq!(std::fs::read_dir(s.dir.path()).unwrap().count(), 0);
        assert!(
            !s.browser
                .methods()
                .contains(&"DOM.setFileInputFiles".to_string())
        );
    }

    #[tokio::test]
    async fn a_newer_chooser_closes_the_open_one() {
        let mut s = setup().await;
        let first = open(&mut s, false).await;
        s.uploads
            .opened("S-A1", &json!({"mode": "selectSingle", "backendNodeId": 9}));
        assert_eq!(closed(&mut s.rx).await, (first, false, None));
        let Outgoing::Chooser { id, .. } = next(&mut s.rx).await else {
            panic!()
        };
        assert!(id > first);
        s.uploads.cancel(id).await;
        assert_eq!(closed(&mut s.rx).await, (id, false, None));
        // No input element: nothing to answer.
        s.uploads.opened("S-A1", &json!({"mode": "selectSingle"}));
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(s.rx.try_recv().is_err());
    }

    #[tokio::test]
    async fn rast_files_are_read_in_ranges() {
        let mut s = setup().await;
        let id = open(&mut s, true).await;
        let data = vec![7u8; 1000];
        s.mock
            .answer_bytes("POST /v1/files/bytes", 200, 1000, &data);
        s.uploads.rast(id, vec!["/Documents/scan.pdf".into()]).await;
        assert_eq!(closed(&mut s.rx).await, (id, true, None));
        let calls = s.mock.seen();
        let read = calls.iter().find(|c| c.path == "/v1/files/bytes").unwrap();
        assert_eq!(
            read.body,
            json!({"userId": 7, "path": "/Documents/scan.pdf", "offset": 0, "length": READ_PIECE})
        );
        assert!(read.len > 0);
        assert_eq!(
            std::fs::read(s.dir.path().join(format!("c{id}-0/scan.pdf"))).unwrap(),
            data
        );
        let set = s.browser.last("DOM.setFileInputFiles");
        assert_eq!(
            set["params"]["files"],
            json!([format!("/run/session/uploads/c{id}-0/scan.pdf")])
        );

        // A path the window made up, and a file RAST refuses.
        let id = open(&mut s, true).await;
        s.uploads.rast(id, vec!["/a/../../etc/passwd".into()]).await;
        assert_eq!(closed(&mut s.rx).await, (id, false, Some("bad_path")));
        let id = open(&mut s, true).await;
        s.mock.state.lock().unwrap().raw.clear();
        s.mock.answer(
            "POST /v1/files/bytes",
            404,
            json!({"error": {"code": "not_found", "message": "gone"}}),
        );
        s.uploads.rast(id, vec!["/gone.pdf".into()]).await;
        assert_eq!(closed(&mut s.rx).await, (id, false, Some("not_found")));
    }
}
