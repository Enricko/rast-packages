//! Downloads (`docs/BROWSER-DESIGN.md` §8, §18.9). Chrome handles each
//! download its own way (`Browser.setDownloadBehavior` `default`, so RAST's
//! `DownloadRestrictions` and Safe Browsing apply) into the session's
//! `downloads/` folder (RAST's `DownloadDirectory`) and reports its
//! progress. A finished one, named by the path Chrome reports and only
//! right in that folder, is checked ([`crate::files::open_download`]), moves into
//! the account's Home → Downloads with RAST's chunked upload, is recorded
//! (`browser.download`) and leaves the session's folder. Names and paths
//! reach the window and the activity log only, never this program's log.

use std::collections::HashMap;
#[cfg(test)]
use std::path::Path;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use bytes::Bytes;
use serde_json::{Value, json};
use tokio::io::AsyncReadExt as _;
use tokio::sync::broadcast;
use tokio::task::JoinHandle;

use crate::cdp::{Cdp, Command};
use crate::files::{self, MAX_DOWNLOAD, MAX_DOWNLOADS};
use crate::host::{Host, HostError, UPLOAD_PIECE};
use crate::protocol::{DownloadNote, Outgoing};

/// The folder of the account's files that downloads land in.
pub const DOWNLOADS_DIR: &str = "/Downloads";
/// The least time between two progress notes of one download.
const NOTE_GAP: Duration = Duration::from_millis(250);

struct Item {
    name: String,
    state: &'static str,
    received: u64,
    total: u64,
    noted: Instant,
    /// Its name in the session's `downloads/` once Chrome finished it.
    file: Option<String>,
    /// The move into the account's files, while it runs.
    mover: Option<JoinHandle<()>>,
}

impl Item {
    fn note(&self, id: &str) -> DownloadNote {
        DownloadNote {
            id: id.to_string(),
            name: self.name.clone(),
            state: self.state,
            received: self.received,
            total: self.total,
            path: None,
            code: None,
        }
    }
}

/// Where the session's downloads go, and how to reach everything they need.
#[derive(Clone)]
pub struct Place {
    pub host: Host,
    pub user: i64,
    /// The session's `downloads/` folder as the package sees it.
    pub folder: PathBuf,
    /// The same folder as the browser sees it (the paths Chrome reports).
    pub in_browser: String,
    /// The browser's user, the only owner a download may have.
    pub owner: u32,
}

pub struct Downloads {
    place: Place,
    cdp: Cdp,
    tx: broadcast::Sender<Outgoing>,
    items: Mutex<HashMap<String, Item>>,
}

impl Downloads {
    pub fn new(place: Place, cdp: Cdp, tx: broadcast::Sender<Outgoing>) -> Arc<Self> {
        Arc::new(Self {
            place,
            cdp,
            tx,
            items: Mutex::new(HashMap::new()),
        })
    }

    fn say(&self, note: DownloadNote) {
        let _ = self.tx.send(Outgoing::Download(note));
    }

    /// The downloads under way, for a window that joins.
    pub fn notes(&self) -> Vec<Outgoing> {
        let items = self.items.lock().unwrap();
        items
            .iter()
            .map(|(id, item)| Outgoing::Download(item.note(id)))
            .collect()
    }

    /// `Browser.downloadWillBegin`.
    pub fn will_begin(self: &Arc<Self>, params: &Value) {
        let Some(id) = params["guid"].as_str().filter(|id| files::valid_guid(id)) else {
            return;
        };
        let name = files::safe_name(
            params["suggestedFilename"].as_str().unwrap_or(""),
            "download",
        );
        let mut items = self.items.lock().unwrap();
        if items.contains_key(id) {
            return;
        }
        let item = Item {
            name,
            state: "downloading",
            received: 0,
            total: 0,
            noted: Instant::now(),
            file: None,
            mover: None,
        };
        let mut note = item.note(id);
        if items.len() >= MAX_DOWNLOADS {
            drop(items);
            note.state = "failed";
            note.code = Some("too_many");
            self.say(note);
            self.cancel_in_browser(id);
            return;
        }
        items.insert(id.to_string(), item);
        drop(items);
        self.say(note);
    }

    /// `Browser.downloadProgress`.
    pub fn progress(self: &Arc<Self>, params: &Value) {
        let Some(id) = params["guid"].as_str().filter(|id| files::valid_guid(id)) else {
            return;
        };
        let received = params["receivedBytes"].as_f64().unwrap_or(0.0).max(0.0) as u64;
        let total = params["totalBytes"].as_f64().unwrap_or(0.0).max(0.0) as u64;
        let state = params["state"].as_str().unwrap_or("");
        let mut items = self.items.lock().unwrap();
        let Some(item) = items.get_mut(id) else {
            return;
        };
        if item.state != "downloading" {
            return;
        }
        item.received = received;
        item.total = total;
        match state {
            "inProgress" => {
                if received > MAX_DOWNLOAD || total > MAX_DOWNLOAD {
                    let mut note = item.note(id);
                    items.remove(id);
                    drop(items);
                    note.state = "failed";
                    note.code = Some("too_large");
                    self.say(note);
                    self.cancel_in_browser(id);
                    return;
                }
                if item.noted.elapsed() >= NOTE_GAP {
                    item.noted = Instant::now();
                    let note = item.note(id);
                    drop(items);
                    self.say(note);
                }
            }
            "completed" => {
                let file = params["filePath"]
                    .as_str()
                    .and_then(|path| files::download_name(path, &self.place.in_browser));
                let Some(file) = file else {
                    // Not right in the session's folder: left where it is
                    // (RAST clears the session's folders as it ends).
                    let mut note = item.note(id);
                    items.remove(id);
                    drop(items);
                    tracing::info!("a finished download is outside the session's folder");
                    note.state = "failed";
                    note.code = Some("unsafe_file");
                    self.say(note);
                    return;
                };
                item.state = "saving";
                item.received = 0;
                item.noted = Instant::now();
                item.file = Some(file.clone());
                let note = item.note(id);
                let name = item.name.clone();
                let me = self.clone();
                let guid = id.to_string();
                item.mover = Some(tokio::spawn(
                    async move { me.save(&guid, &file, &name).await },
                ));
                drop(items);
                self.say(note);
            }
            "canceled" => {
                // Chrome removes what it had written (also when its policy
                // or Safe Browsing blocks the file).
                let mut note = item.note(id);
                items.remove(id);
                drop(items);
                note.state = "cancelled";
                self.say(note);
            }
            _ => {}
        }
    }

    /// The window stops download `id`.
    pub fn cancel(&self, id: &str) {
        let mut items = self.items.lock().unwrap();
        let Some(item) = items.remove(id) else {
            return;
        };
        drop(items);
        let mut note = item.note(id);
        note.state = "cancelled";
        if let Some(mover) = item.mover {
            // The upload RAST holds ends with its idle drop; the file here
            // goes at once.
            mover.abort();
            if let Some(file) = &item.file {
                files::remove_download(&self.place.folder, file);
            }
        } else {
            self.cancel_in_browser(id);
        }
        self.say(note);
    }

    fn cancel_in_browser(&self, id: &str) {
        let cdp = self.cdp.clone();
        let command = Command::cancel_download(id);
        tokio::spawn(async move {
            let _ = cdp.call(&command, None).await;
        });
    }

    /// Moves finished download `id`, `file` in the session's folder, into
    /// the account's files as `name`.
    async fn save(self: Arc<Self>, id: &str, file: &str, name: &str) {
        let me = self.clone();
        let progress = move |received: u64, total: u64| {
            let mut items = me.items.lock().unwrap();
            if let Some(item) = items.get_mut(id)
                && (item.noted.elapsed() >= NOTE_GAP || received == total)
            {
                item.received = received;
                item.total = total;
                item.noted = Instant::now();
                let note = item.note(id);
                drop(items);
                me.say(note);
            }
        };
        let result = move_into_files(&self.place, file, name, progress).await;
        files::remove_download(&self.place.folder, file);
        let Some(item) = self.items.lock().unwrap().remove(id) else {
            return; // cancelled meanwhile
        };
        let mut note = item.note(id);
        match result {
            Ok((path, size)) => {
                note.state = "done";
                note.received = size;
                note.total = size;
                note.path = Some(path);
            }
            Err(code) => {
                tracing::info!(code, "a download could not be moved");
                note.state = "failed";
                note.code = Some(code);
            }
        }
        self.say(note);
    }
}

/// Moves finished download `file` (its name in the session's folder) into
/// the account's Home → Downloads as `name` (RAST adds ` (1)` when it is
/// taken) and records it. The file's path there and its size, or the
/// reason it failed.
pub async fn move_into_files(
    place: &Place,
    file: &str,
    name: &str,
    progress: impl Fn(u64, u64),
) -> Result<(String, u64), &'static str> {
    let (file, size) = files::open_download(&place.folder, file, place.owner).map_err(|e| {
        if e.kind() == std::io::ErrorKind::FileTooLarge {
            "too_large"
        } else {
            "unsafe_file"
        }
    })?;
    let host = &place.host;
    host.ensure_folder(place.user, DOWNLOADS_DIR)
        .await
        .map_err(|e| why(&e))?;
    let (upload, saved_as) = host
        .upload_init(place.user, DOWNLOADS_DIR, name, size)
        .await
        .map_err(|e| why(&e))?;
    match send_bytes(host, &upload, file, size, &progress).await {
        Ok(()) => {}
        Err(code) => {
            let _ = host.upload_cancel(&upload).await;
            return Err(code);
        }
    }
    let path = host.upload_complete(&upload).await.map_err(|e| why(&e))?;
    let _ = host
        .audit(&json!({
            "action": "browser.download",
            "userId": place.user,
            "objectType": "file",
            "objectPath": path,
            "result": "success",
            "detail": format!("{saved_as}, {}", size_text(size)),
        }))
        .await;
    Ok((path, size))
}

async fn send_bytes(
    host: &Host,
    upload: &str,
    file: std::fs::File,
    size: u64,
    progress: &impl Fn(u64, u64),
) -> Result<(), &'static str> {
    // Exactly the size checked at open, whatever the file does after.
    let mut file = tokio::fs::File::from_std(file).take(size);
    let mut offset = 0u64;
    let mut buffer = vec![0u8; UPLOAD_PIECE];
    loop {
        let mut filled = 0;
        while filled < buffer.len() {
            let n = file
                .read(&mut buffer[filled..])
                .await
                .map_err(|_| "unsafe_file")?;
            if n == 0 {
                break;
            }
            filled += n;
        }
        if filled == 0 {
            break;
        }
        let piece = Bytes::copy_from_slice(&buffer[..filled]);
        let received = host
            .upload_chunk(upload, offset, piece)
            .await
            .map_err(|e| why(&e))?;
        if received != offset + filled as u64 {
            return Err("failed");
        }
        offset = received;
        progress(offset, size);
    }
    if offset != size {
        return Err("unsafe_file");
    }
    Ok(())
}

/// A host error as the window's reason.
fn why(error: &HostError) -> &'static str {
    match (error.status, error.code.as_str()) {
        (413, _) | (_, "quota_exceeded") => "quota",
        (0, _) | (503, _) => "unavailable",
        (403, _) => "no_access",
        _ => "failed",
    }
}

/// "2.1 MB": the size as the activity log shows it.
pub fn size_text(bytes: u64) -> String {
    const UNITS: [&str; 4] = ["KB", "MB", "GB", "TB"];
    if bytes < 1000 {
        return format!("{bytes} B");
    }
    let mut value = bytes as f64 / 1000.0;
    let mut unit = 0;
    while value >= 1000.0 && unit < UNITS.len() - 1 {
        value /= 1000.0;
        unit += 1;
    }
    format!("{value:.1} {}", UNITS[unit])
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host::mock::Mock;

    const ID: &str = "3144409a-d083-467a-85a8-b38b88a43f3a";

    fn place(mock: &Mock, dir: &Path) -> Place {
        Place {
            host: mock.host.clone(),
            user: 7,
            folder: dir.to_path_buf(),
            in_browser: "/run/session/downloads".into(),
            owner: unsafe { libc::geteuid() },
        }
    }

    #[test]
    fn sizes_read_as_the_activity_log_shows_them() {
        assert_eq!(size_text(999), "999 B");
        assert_eq!(size_text(2_100_000), "2.1 MB");
        assert_eq!(size_text(4 << 30), "4.3 GB");
    }

    #[tokio::test]
    async fn a_finished_download_moves_into_home_downloads_in_pieces() {
        let mock = Mock::start().await;
        mock.answer(
            "POST /v1/files/mkdir",
            409,
            json!({"error": {"code": "conflict", "message": "exists"}}),
        );
        mock.answer(
            "POST /v1/files/upload/init",
            200,
            json!({"uploadId": "up_1", "name": "report (1).pdf"}),
        );
        mock.answer(
            "POST /v1/files/upload/complete",
            200,
            json!({"entry": {"path": "/Downloads/report (1).pdf"}}),
        );
        mock.answer("POST /v1/audit", 200, json!({}));
        let dir = tempfile::tempdir().unwrap();
        let data: Vec<u8> = (0..(UPLOAD_PIECE + 1000))
            .map(|i| (i % 251) as u8)
            .collect();
        std::fs::write(dir.path().join(ID), &data).unwrap();
        let place = place(&mock, dir.path());
        let seen = std::sync::Mutex::new(Vec::new());
        let (path, size) = move_into_files(&place, ID, "report.pdf", |r, t| {
            seen.lock().unwrap().push((r, t))
        })
        .await
        .unwrap();
        assert_eq!(path, "/Downloads/report (1).pdf");
        assert_eq!(size, data.len() as u64);
        assert_eq!(mock.uploaded(), data);
        let total = data.len() as u64;
        assert_eq!(
            *seen.lock().unwrap(),
            vec![(UPLOAD_PIECE as u64, total), (total, total)]
        );
        let calls = mock.seen();
        let init = calls
            .iter()
            .find(|c| c.path == "/v1/files/upload/init")
            .unwrap();
        assert_eq!(
            init.body,
            json!({"userId": 7, "dir": "/Downloads", "name": "report.pdf", "size": total})
        );
        let chunks: Vec<_> = calls
            .iter()
            .filter(|c| c.path.starts_with("/v1/files/upload/chunk"))
            .collect();
        assert_eq!(
            chunks[0].path,
            "/v1/files/upload/chunk?uploadId=up_1&offset=0"
        );
        assert_eq!(
            chunks[1].path,
            format!("/v1/files/upload/chunk?uploadId=up_1&offset={UPLOAD_PIECE}")
        );
        let audit = calls.iter().find(|c| c.path == "/v1/audit").unwrap();
        assert_eq!(audit.body["action"], "browser.download");
        assert_eq!(audit.body["objectPath"], "/Downloads/report (1).pdf");
        assert_eq!(audit.body["detail"], "report (1).pdf, 8.4 MB");
        assert!(place.folder.join(ID).exists(), "the caller removes it");
    }

    #[tokio::test]
    async fn a_download_past_the_quota_or_not_the_browsers_own_is_refused() {
        let mock = Mock::start().await;
        mock.answer("POST /v1/files/mkdir", 200, json!({"entry": {}}));
        mock.answer(
            "POST /v1/files/upload/init",
            413,
            json!({"error": {"code": "quota_exceeded", "message": "full"}}),
        );
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join(ID), b"x").unwrap();
        let place = place(&mock, dir.path());
        assert_eq!(
            move_into_files(&place, ID, "a", |_, _| {}).await,
            Err("quota")
        );
        // A link in its place is never followed.
        std::fs::remove_file(dir.path().join(ID)).unwrap();
        std::os::unix::fs::symlink("/etc/hostname", dir.path().join(ID)).unwrap();
        assert_eq!(
            move_into_files(&place, ID, "a", |_, _| {}).await,
            Err("unsafe_file")
        );
        // Another owner.
        std::fs::remove_file(dir.path().join(ID)).unwrap();
        std::fs::write(dir.path().join(ID), b"x").unwrap();
        let mut other = place.clone();
        other.owner += 1;
        assert_eq!(
            move_into_files(&other, ID, "a", |_, _| {}).await,
            Err("unsafe_file")
        );
    }

    #[tokio::test]
    async fn a_failed_piece_cancels_the_upload() {
        let mock = Mock::start().await;
        mock.answer("POST /v1/files/mkdir", 200, json!({}));
        mock.answer(
            "POST /v1/files/upload/init",
            200,
            json!({"uploadId": "up_2", "name": "a"}),
        );
        mock.answer(
            "PUT /v1/files/upload/chunk",
            409,
            json!({"error": {"code": "conflict", "message": "offset"}}),
        );
        mock.answer("DELETE /v1/files/upload", 200, json!({"cancelled": true}));
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join(ID), b"abc").unwrap();
        let place = place(&mock, dir.path());
        assert_eq!(
            move_into_files(&place, ID, "a", |_, _| {}).await,
            Err("failed")
        );
        assert!(
            mock.seen()
                .iter()
                .any(|c| c.method == "DELETE" && c.path == "/v1/files/upload?uploadId=up_2")
        );
    }
}
