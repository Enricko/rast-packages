//! A small HTTP/1.1 client for RAST's host API (`host.sock`): this
//! server's own databases (`/v1/db/local`), live events, the audit log, and
//! the person's files (ranged reads and chunked uploads, host API 13).
//!
//! Run for one account (`rast-db serve`), there is no host API: live events
//! go to the account's own windows ([`HostClient::events`]), and the
//! person's files are read and written in their home folder.

use std::{
    path::{Path, PathBuf},
    sync::Arc,
};

use serde_json::{json, Value};
use tokio::{
    io::{AsyncReadExt as _, AsyncWriteExt as _},
    net::UnixStream,
};

/// A chunk sent to File Station (host API 13 takes up to 8 MiB).
pub const UPLOAD_CHUNK: usize = 8 * 1024 * 1024;
/// A chunk read from File Station (host API 13 gives up to 64 MiB).
pub const READ_CHUNK: u64 = 16 * 1024 * 1024;

#[derive(Clone)]
pub struct HostClient {
    socket: Option<PathBuf>,
    token: String,
    account: Option<Arc<Account>>,
}

/// The account this program runs for, without a host API.
pub struct Account {
    pub home: PathBuf,
    pub name: String,
    events: tokio::sync::broadcast::Sender<String>,
}

pub struct Answer {
    pub status: u16,
    pub head: String,
    pub body: Vec<u8>,
}

impl Answer {
    fn header(&self, name: &str) -> Option<String> {
        let prefix = format!("{}:", name.to_ascii_lowercase());
        self.head.lines().find_map(|line| {
            line.to_ascii_lowercase()
                .starts_with(&prefix)
                .then(|| line[prefix.len()..].trim().to_string())
        })
    }

    fn json(&self) -> Value {
        serde_json::from_slice(&self.body).unwrap_or(Value::Null)
    }

    fn ok_json(self) -> Result<Value, String> {
        let parsed = self.json();
        if (200..300).contains(&self.status) {
            Ok(parsed)
        } else {
            let msg = parsed["error"]["message"]
                .as_str()
                .or_else(|| parsed["message"].as_str())
                .unwrap_or("RAST refused the request");
            Err(msg.to_string())
        }
    }
}

fn query_value(value: &str) -> String {
    let mut out = String::new();
    for b in value.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

impl HostClient {
    pub fn new(socket: Option<PathBuf>, token: String) -> Self {
        Self {
            socket,
            token,
            account: None,
        }
    }

    /// For one account, whose home folder is `home`.
    pub fn for_account(home: PathBuf, name: String) -> Self {
        let (events, _) = tokio::sync::broadcast::channel(64);
        Self {
            socket: None,
            token: String::new(),
            account: Some(Arc::new(Account { home, name, events })),
        }
    }

    pub fn account(&self) -> Option<&Account> {
        self.account.as_deref()
    }

    /// What changed, for the account's open windows.
    pub fn events(&self) -> Option<tokio::sync::broadcast::Receiver<String>> {
        self.account.as_ref().map(|a| a.events.subscribe())
    }

    pub async fn request(
        &self,
        method: &str,
        path: &str,
        content_type: &str,
        body: &[u8],
    ) -> Result<Answer, String> {
        let Some(ref sock) = self.socket else {
            return Err("RAST_HOST_SOCKET is not set".into());
        };
        let mut stream = UnixStream::connect(sock)
            .await
            .map_err(|e| format!("cannot reach RAST: {e}"))?;
        let req = format!(
            "{method} {path} HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer {}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            self.token,
            body.len()
        );
        stream
            .write_all(req.as_bytes())
            .await
            .map_err(|e| format!("cannot write to RAST: {e}"))?;
        stream
            .write_all(body)
            .await
            .map_err(|e| format!("cannot write to RAST: {e}"))?;
        stream.flush().await.ok();
        let mut raw = Vec::new();
        stream
            .read_to_end(&mut raw)
            .await
            .map_err(|e| format!("cannot read RAST's answer: {e}"))?;
        let split = raw
            .windows(4)
            .position(|w| w == b"\r\n\r\n")
            .ok_or_else(|| "RAST's answer is not HTTP".to_string())?;
        let head = String::from_utf8_lossy(&raw[..split]).to_string();
        let status: u16 = head
            .lines()
            .next()
            .and_then(|l| l.split_whitespace().nth(1))
            .and_then(|s| s.parse().ok())
            .unwrap_or(0);
        let body = decode_body(&head, &raw[split + 4..]);
        Ok(Answer { status, head, body })
    }

    pub async fn post_json(&self, path: &str, body: &Value) -> Result<Value, String> {
        let payload = serde_json::to_vec(body).map_err(|e| e.to_string())?;
        self.request("POST", path, "application/json", &payload)
            .await?
            .ok_json()
    }

    /// Tell every administrator's open window that `what` changed (or the
    /// account's, when run for one).
    pub async fn changed(&self, what: &str) {
        if let Some(account) = &self.account {
            let _ = account.events.send(what.to_string());
            return;
        }
        let _ = self
            .post_json(
                "/v1/events",
                &json!({"kind": "db.changed", "scope": {"to": "admins"}, "data": {"what": what}}),
            )
            .await;
    }

    /// A line in RAST's audit log.
    pub async fn audit(
        &self,
        action: &str,
        user_id: i64,
        object: &str,
        result: &str,
        detail: &str,
    ) {
        // An account's own databases are its own business.
        if self.account.is_some() {
            return;
        }
        let _ = self
            .post_json(
                "/v1/audit",
                &json!({
                    "action": action,
                    "userId": user_id,
                    "objectType": "database",
                    "objectId": object,
                    "result": result,
                    "detail": detail,
                }),
            )
            .await;
    }

    /// Up to `length` bytes of the person's file from `offset`, and the
    /// file's size.
    pub async fn read_range(
        &self,
        user_id: i64,
        path: &str,
        offset: u64,
        length: u64,
    ) -> Result<(Vec<u8>, u64), String> {
        if let Some(account) = &self.account {
            return read_home(&account.home, path, offset, length).await;
        }
        let body = serde_json::to_vec(
            &json!({"userId": user_id, "path": path, "offset": offset, "length": length}),
        )
        .map_err(|e| e.to_string())?;
        let answer = self
            .request("POST", "/v1/files/bytes", "application/json", &body)
            .await?;
        if !(200..300).contains(&answer.status) {
            return Err(answer.ok_json().err().unwrap_or_default());
        }
        let size = answer
            .header("x-rast-file-size")
            .and_then(|s| s.parse().ok())
            .unwrap_or(0);
        Ok((answer.body, size))
    }

    /// Start an upload of `size` bytes named `name` into `dir`; answers the
    /// upload's id and the name it got.
    pub async fn upload_init(
        &self,
        user_id: i64,
        dir: &str,
        name: &str,
        size: u64,
    ) -> Result<(String, String), String> {
        let answer = self
            .post_json(
                "/v1/files/upload/init",
                &json!({"userId": user_id, "dir": dir, "name": name, "size": size}),
            )
            .await?;
        let id = answer["uploadId"]
            .as_str()
            .ok_or("RAST gave no upload id")?
            .to_string();
        let name = answer["name"].as_str().unwrap_or(name).to_string();
        Ok((id, name))
    }

    pub async fn upload_chunk(
        &self,
        upload: &str,
        offset: u64,
        bytes: &[u8],
    ) -> Result<(), String> {
        let path = format!(
            "/v1/files/upload/chunk?uploadId={}&offset={offset}",
            query_value(upload)
        );
        self.request("PUT", &path, "application/octet-stream", bytes)
            .await?
            .ok_json()
            .map(|_| ())
    }

    pub async fn upload_complete(&self, upload: &str) -> Result<Value, String> {
        let path = format!("/v1/files/upload/complete?uploadId={}", query_value(upload));
        self.request("POST", &path, "application/json", b"{}")
            .await?
            .ok_json()
    }

    pub async fn upload_cancel(&self, upload: &str) {
        let path = format!("/v1/files/upload?uploadId={}", query_value(upload));
        let _ = self.request("DELETE", &path, "application/json", b"").await;
    }
}

/// Up to `length` bytes from `offset` of a file in the home folder, and its
/// size.
async fn read_home(
    home: &Path,
    raw: &str,
    offset: u64,
    length: u64,
) -> Result<(Vec<u8>, u64), String> {
    use tokio::io::AsyncSeekExt as _;
    let path = crate::model::home_path(home, raw)?;
    let mut file = tokio::fs::File::open(&path)
        .await
        .map_err(|e| format!("Cannot open {raw}: {e}"))?;
    let meta = file.metadata().await.map_err(|e| e.to_string())?;
    if !meta.is_file() {
        return Err(format!("{raw} is not a file"));
    }
    let size = meta.len();
    if offset >= size {
        return Ok((Vec::new(), size));
    }
    file.seek(std::io::SeekFrom::Start(offset))
        .await
        .map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    file.take(length)
        .read_to_end(&mut out)
        .await
        .map_err(|e| e.to_string())?;
    Ok((out, size))
}

/// Copy `from` into the folder `dir` of the home folder as `name`, or as
/// `name (2)`, … when that is taken; answers the path as RAST shows it.
pub async fn save_home(home: &Path, dir: &str, name: &str, from: &Path) -> Result<String, String> {
    let folder = crate::model::home_path(home, if dir.trim().is_empty() { "/" } else { dir })?;
    let meta = tokio::fs::metadata(&folder)
        .await
        .map_err(|_| format!("{dir} is not a folder in your home folder"))?;
    if !meta.is_dir() {
        return Err(format!("{dir} is not a folder"));
    }
    let (stem, ext) = match name.find('.') {
        Some(at) if at > 0 => (&name[..at], &name[at..]),
        _ => (name, ""),
    };
    for n in 1..1000 {
        let candidate = match n {
            1 => name.to_string(),
            n => format!("{stem} ({n}){ext}"),
        };
        let target = folder.join(&candidate);
        let made = tokio::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&target)
            .await;
        let mut out = match made {
            Ok(file) => file,
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(format!("Cannot write in {dir}: {e}")),
        };
        let copied = async {
            let mut source = tokio::fs::File::open(from).await?;
            tokio::io::copy(&mut source, &mut out).await?;
            out.flush().await
        }
        .await;
        if let Err(e) = copied {
            let _ = tokio::fs::remove_file(&target).await;
            return Err(format!("Cannot write in {dir}: {e}"));
        }
        let shown = target
            .strip_prefix(home)
            .map(|rest| format!("/{}", rest.display()))
            .unwrap_or_else(|_| target.display().to_string());
        return Ok(shown);
    }
    Err(format!("{dir} has too many files named {name}"))
}

fn decode_body(headers: &str, body: &[u8]) -> Vec<u8> {
    let chunked = headers.lines().any(|l| {
        let l = l.to_ascii_lowercase();
        l.starts_with("transfer-encoding:") && l.contains("chunked")
    });
    if !chunked {
        return body.to_vec();
    }
    let mut out = Vec::new();
    let mut i = 0;
    while i < body.len() {
        let Some(end) = body[i..].windows(2).position(|w| w == b"\r\n") else {
            break;
        };
        let len_str = String::from_utf8_lossy(&body[i..i + end]);
        let Ok(len) = usize::from_str_radix(len_str.trim().split(';').next().unwrap_or(""), 16)
        else {
            break;
        };
        i += end + 2;
        if len == 0 || i + len > body.len() {
            break;
        }
        out.extend_from_slice(&body[i..i + len]);
        i += len + 2;
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_chunked_bodies_and_escapes_query_values() {
        let body = decode_body(
            "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked",
            b"3\r\nabc\r\n2\r\nde\r\n0\r\n\r\n",
        );
        assert_eq!(body, b"abcde");
        assert_eq!(query_value("a b&c"), "a%20b%26c");
        let answer = Answer {
            status: 200,
            head: "HTTP/1.1 200 OK\r\nX-Rast-File-Size: 42".into(),
            body: Vec::new(),
        };
        assert_eq!(answer.header("x-rast-file-size").as_deref(), Some("42"));
    }

    #[tokio::test]
    async fn an_account_reads_and_saves_in_its_home_folder() {
        let home = std::env::temp_dir().join(format!("rast-db-home-{}", std::process::id()));
        std::fs::create_dir_all(home.join("Backups")).unwrap();
        let source = home.join("dump.sql.gz");
        std::fs::write(&source, b"0123456789").unwrap();

        let (bytes, size) = read_home(&home, "/dump.sql.gz", 2, 3).await.unwrap();
        assert_eq!((bytes.as_slice(), size), (&b"234"[..], 10));
        let (bytes, _) = read_home(&home, "/dump.sql.gz", 20, 3).await.unwrap();
        assert!(bytes.is_empty());
        assert!(read_home(&home, "/../etc/passwd", 0, 3).await.is_err());

        let first = save_home(&home, "/Backups", "shop.sql.gz", &source)
            .await
            .unwrap();
        let second = save_home(&home, "/Backups", "shop.sql.gz", &source)
            .await
            .unwrap();
        assert_eq!(first, "/Backups/shop.sql.gz");
        assert_eq!(second, "/Backups/shop (2).sql.gz");
        assert_eq!(
            std::fs::read(home.join("Backups/shop (2).sql.gz")).unwrap(),
            b"0123456789"
        );
        assert!(save_home(&home, "/Nowhere", "a.gz", &source).await.is_err());

        let client = HostClient::for_account(home.clone(), "alice".into());
        let mut events = client.events().unwrap();
        client.changed("connections").await;
        assert_eq!(events.recv().await.unwrap(), "connections");
        std::fs::remove_dir_all(&home).unwrap();
    }
}
