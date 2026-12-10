//! RAST's host API (`RAST_HOST_SOCKET`): HTTP/1.1 over a Unix socket. This
//! is the client for what RAST Browser uses of host API 12 and 13: the
//! encoder lease a session holds, the `/v1/sessions` routes, and the file
//! routes that move downloads and uploads (`docs/BROWSER-DESIGN.md` §18.3).
//! No file name or path reaches a log here.

use std::path::PathBuf;
use std::time::Duration;

use bytes::Bytes;
use http_body_util::{BodyExt as _, Full};
use hyper::{Method, Request};
use hyper_util::rt::TokioIo;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

/// The first host API version with `/v1/sessions`.
pub const SESSIONS_API: u32 = 13;

/// A start waits for RAST's helper (at most 80 s there, 100 s here).
const START_TIMEOUT: Duration = Duration::from_secs(105);
/// Plain calls.
const CALL_TIMEOUT: Duration = Duration::from_secs(20);
/// The long poll waits at most this long on RAST's side.
pub const WATCH_SECS: u32 = 50;
/// One piece of a chunked upload (RAST takes at most 8 MiB).
pub const UPLOAD_PIECE: usize = 8 * 1024 * 1024;
/// One read of a file in the account's RAST files (RAST answers at most
/// 64 MiB).
pub const READ_PIECE: u64 = 8 * 1024 * 1024;
/// A call that moves one piece of a file.
const FILE_TIMEOUT: Duration = Duration::from_secs(120);

/// What a call to RAST came back with when it did not work out.
#[derive(Debug, Clone, PartialEq)]
pub struct HostError {
    /// HTTP status; 0 when RAST was not reached.
    pub status: u16,
    pub code: String,
    pub message: String,
    /// The whole `error` object (`sessionId`, `retryAfterSecs`, …).
    pub detail: Value,
}

impl HostError {
    fn unreachable(message: impl Into<String>) -> Self {
        Self {
            status: 0,
            code: "unreachable".into(),
            message: message.into(),
            detail: Value::Null,
        }
    }

    fn from_answer(status: u16, body: &Value) -> Self {
        let error = body.get("error").cloned().unwrap_or(Value::Null);
        let text = |key: &str| error.get(key).and_then(Value::as_str).map(str::to_string);
        Self {
            status,
            code: text("code").unwrap_or_else(|| format!("http_{status}")),
            message: text("message").unwrap_or_default(),
            detail: error,
        }
    }
}

impl std::fmt::Display for HostError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{} ({}): {}", self.code, self.status, self.message)
    }
}

pub type HostResult<T> = Result<T, HostError>;

#[derive(Debug, Clone, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Info {
    #[serde(default)]
    pub host_api: u32,
}

#[derive(Debug, Clone, Deserialize, PartialEq)]
pub struct Encoder {
    pub api: String,
    pub element: String,
}

#[derive(Debug, Clone, Deserialize, PartialEq)]
pub struct BrowserInfo {
    pub name: String,
    #[serde(default)]
    pub version: Option<String>,
}

/// The users the package expects at the other end of each socket.
#[derive(Debug, Clone, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Peers {
    pub browser_uid: u32,
    pub stream_uid: u32,
}

#[derive(Debug, Clone, Deserialize, PartialEq)]
pub struct Sockets {
    pub cdp: PathBuf,
    pub stream: PathBuf,
}

#[derive(Debug, Clone, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Folders {
    pub downloads: PathBuf,
    pub uploads: PathBuf,
    pub downloads_in_browser: String,
    pub uploads_in_browser: String,
}

/// One session, as `POST /v1/sessions` and `GET /v1/sessions/{id}` answer.
#[derive(Debug, Clone, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SessionInfo {
    pub session_id: String,
    pub user_id: i64,
    #[serde(default)]
    pub lease_id: String,
    #[serde(default)]
    pub state: String,
    pub width: u32,
    pub height: u32,
    #[serde(default = "one")]
    pub scale: f64,
    #[serde(default)]
    pub audio: bool,
    pub encoder: Encoder,
    pub browser: BrowserInfo,
    pub peers: Peers,
    pub sockets: Sockets,
    pub folders: Folders,
    #[serde(default)]
    pub started_at: i64,
}

fn one() -> f64 {
    1.0
}

/// A session RAST ended in the last 10 minutes.
#[derive(Debug, Clone, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct EndedInfo {
    pub session_id: String,
    #[serde(default)]
    pub user_id: i64,
    pub reason: String,
    #[serde(default)]
    pub detail: Option<String>,
    #[serde(default)]
    pub ended_at: i64,
}

/// `GET /v1/sessions`. With the grant off only `granted` is present.
#[derive(Debug, Clone, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SessionsList {
    pub granted: bool,
    #[serde(default)]
    pub kinds: Vec<String>,
    #[serde(default)]
    pub requirements: Value,
    #[serde(default)]
    pub revision: u64,
    #[serde(default)]
    pub sessions: Vec<SessionInfo>,
    #[serde(default)]
    pub ended: Vec<EndedInfo>,
}

/// The body of `POST /v1/sessions`.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct StartRequest {
    pub kind: &'static str,
    pub user_id: i64,
    pub lease_id: String,
    pub width: u32,
    pub height: u32,
    pub scale: f64,
    pub audio: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub locale: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub timezone: Option<String>,
}

/// An encoder lease (`POST /v1/hardware/leases`); a session holds one.
#[derive(Debug, Clone, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Lease {
    pub lease_id: String,
    #[serde(default)]
    pub api: String,
}

/// What `DELETE /v1/sessions/{id}` says.
#[derive(Debug, Clone, PartialEq)]
pub enum Stopped {
    /// This call ended it.
    Ended,
    /// RAST had ended it already, for this reason.
    Already(String),
}

#[derive(Clone)]
pub struct Host {
    socket: PathBuf,
    token: String,
}

/// Session ids are `s` and 16 lower-case hex characters.
pub fn valid_session_id(id: &str) -> bool {
    id.len() == 17
        && id.starts_with('s')
        && id[1..]
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// Lease ids come from RAST: letters, digits, `_` and `-`.
fn valid_lease_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

impl Host {
    pub fn new(socket: PathBuf, token: String) -> Self {
        Self { socket, token }
    }

    /// One request; the answer's status and JSON (Null when the body is
    /// empty or not JSON).
    async fn request(
        &self,
        method: Method,
        path: &str,
        body: Option<&Value>,
        timeout: Duration,
    ) -> HostResult<(u16, Value)> {
        match tokio::time::timeout(timeout, self.request_inner(method, path, body)).await {
            Ok(done) => done,
            Err(_) => Err(HostError::unreachable("RAST took too long to answer")),
        }
    }

    async fn request_inner(
        &self,
        method: Method,
        path: &str,
        body: Option<&Value>,
    ) -> HostResult<(u16, Value)> {
        let payload = body.map(|b| Bytes::from(b.to_string()));
        let kind = payload.as_ref().map(|_| "application/json");
        let (status, _, bytes) = self
            .send(method, path, kind, payload.unwrap_or_default())
            .await?;
        Ok((
            status,
            serde_json::from_slice(&bytes).unwrap_or(Value::Null),
        ))
    }

    /// One request with a body of any kind; the answer's status, headers
    /// and bytes.
    async fn send(
        &self,
        method: Method,
        path: &str,
        content_type: Option<&str>,
        payload: Bytes,
    ) -> HostResult<(u16, hyper::HeaderMap, Bytes)> {
        let reach = |e: &dyn std::fmt::Display| {
            HostError::unreachable(format!("RAST could not be reached: {e}"))
        };
        let stream = tokio::net::UnixStream::connect(&self.socket)
            .await
            .map_err(|e| reach(&e))?;
        let (mut sender, connection) = hyper::client::conn::http1::handshake(TokioIo::new(stream))
            .await
            .map_err(|e| reach(&e))?;
        tokio::spawn(connection);
        let mut request = Request::builder()
            .method(method)
            .uri(path)
            .header("host", "rast")
            .header("authorization", format!("Bearer {}", self.token));
        if let Some(kind) = content_type {
            request = request.header("content-type", kind);
        }
        let request = request.body(Full::new(payload)).map_err(|e| reach(&e))?;
        let response = sender.send_request(request).await.map_err(|e| reach(&e))?;
        let status = response.status().as_u16();
        let headers = response.headers().clone();
        let bytes = response
            .into_body()
            .collect()
            .await
            .map_err(|e| reach(&e))?
            .to_bytes();
        Ok((status, headers, bytes))
    }

    /// [`Self::send`] within `timeout`.
    async fn send_within(
        &self,
        method: Method,
        path: &str,
        content_type: Option<&str>,
        payload: Bytes,
        timeout: Duration,
    ) -> HostResult<(u16, hyper::HeaderMap, Bytes)> {
        match tokio::time::timeout(timeout, self.send(method, path, content_type, payload)).await {
            Ok(done) => done,
            Err(_) => Err(HostError::unreachable("RAST took too long to answer")),
        }
    }

    /// A call whose answer is the typed body, or RAST's error.
    async fn typed<T: serde::de::DeserializeOwned>(
        &self,
        method: Method,
        path: &str,
        body: Option<&Value>,
        timeout: Duration,
    ) -> HostResult<T> {
        let (status, answer) = self.request(method, path, body, timeout).await?;
        if !(200..300).contains(&status) {
            return Err(HostError::from_answer(status, &answer));
        }
        serde_json::from_value(answer).map_err(|e| HostError {
            status,
            code: "bad_answer".into(),
            message: format!("RAST's answer was not understood: {e}"),
            detail: Value::Null,
        })
    }

    /// `GET /v1/info`.
    pub async fn info(&self) -> HostResult<Info> {
        self.typed(Method::GET, "/v1/info", None, CALL_TIMEOUT)
            .await
    }

    /// `GET /v1/sessions`: with `since` equal to the current revision RAST
    /// waits up to `wait_secs` for a change.
    pub async fn sessions(&self, since: Option<u64>, wait_secs: u32) -> HostResult<SessionsList> {
        let path = match since {
            Some(since) => format!("/v1/sessions?since={since}&waitSecs={}", wait_secs.min(60)),
            None => "/v1/sessions".to_string(),
        };
        let timeout = CALL_TIMEOUT + Duration::from_secs(u64::from(wait_secs.min(60)));
        self.typed(Method::GET, &path, None, timeout).await
    }

    /// `POST /v1/sessions`: answers once the session's three units run.
    pub async fn start_session(&self, request: &StartRequest) -> HostResult<SessionInfo> {
        let body = serde_json::to_value(request).unwrap_or(Value::Null);
        self.typed(Method::POST, "/v1/sessions", Some(&body), START_TIMEOUT)
            .await
    }

    /// `GET /v1/sessions/{id}`.
    pub async fn session(&self, id: &str) -> HostResult<SessionInfo> {
        let path = session_path(id)?;
        self.typed(Method::GET, &path, None, CALL_TIMEOUT).await
    }

    /// `DELETE /v1/sessions/{id}`; the session's lease ends with it.
    pub async fn stop_session(&self, id: &str) -> HostResult<Stopped> {
        let path = session_path(id)?;
        let answer: Value = self
            .typed(Method::DELETE, &path, None, CALL_TIMEOUT)
            .await?;
        Ok(match answer.get("ended").and_then(Value::as_bool) {
            Some(false) => Stopped::Already(
                answer
                    .get("reason")
                    .and_then(Value::as_str)
                    .unwrap_or("ended")
                    .to_string(),
            ),
            _ => Stopped::Ended,
        })
    }

    /// `POST /v1/hardware/leases`: an encoder for the session's size. The
    /// CPU's software encoder is allowed, so a server without a GPU works.
    pub async fn create_lease(&self, user_id: i64, width: u32, height: u32) -> HostResult<Lease> {
        let body = json!({
            "kind": "video-encode", "userId": user_id, "codec": "h264",
            "width": width, "height": height, "fps": 60, "software": true,
        });
        self.typed(
            Method::POST,
            "/v1/hardware/leases",
            Some(&body),
            CALL_TIMEOUT,
        )
        .await
    }

    /// `GET /v1/hardware`: whether an administrator allowed this app an
    /// encoder (the processor or a graphics card).
    pub async fn encoder_granted(&self) -> HostResult<bool> {
        let answer: Value = self
            .typed(Method::GET, "/v1/hardware", None, CALL_TIMEOUT)
            .await?;
        Ok(answer.get("granted").and_then(Value::as_bool) == Some(true))
    }

    /// `DELETE /v1/hardware/leases/{id}`, for a lease no session took.
    pub async fn end_lease(&self, id: &str) -> HostResult<()> {
        if !valid_lease_id(id) {
            return Err(bad_id());
        }
        let path = format!("/v1/hardware/leases/{id}");
        let _: Value = self
            .typed(Method::DELETE, &path, None, CALL_TIMEOUT)
            .await?;
        Ok(())
    }
}

impl Host {
    /// `POST /v1/files/mkdir`; a folder that is there already is fine (409).
    pub async fn ensure_folder(&self, user: i64, path: &str) -> HostResult<()> {
        let body = json!({"userId": user, "path": path});
        let (status, answer) = self
            .request(Method::POST, "/v1/files/mkdir", Some(&body), CALL_TIMEOUT)
            .await?;
        if (200..300).contains(&status) || status == 409 {
            Ok(())
        } else {
            Err(HostError::from_answer(status, &answer))
        }
    }

    /// `POST /v1/files/upload/init`: the upload's id and the name RAST
    /// gave the file (`report (1).pdf` when the name was taken).
    pub async fn upload_init(
        &self,
        user: i64,
        dir: &str,
        name: &str,
        size: u64,
    ) -> HostResult<(String, String)> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Init {
            upload_id: String,
            name: String,
        }
        let body = json!({"userId": user, "dir": dir, "name": name, "size": size});
        let init: Init = self
            .typed(
                Method::POST,
                "/v1/files/upload/init",
                Some(&body),
                CALL_TIMEOUT,
            )
            .await?;
        if !valid_upload_id(&init.upload_id) {
            return Err(bad_answer("an upload id"));
        }
        Ok((init.upload_id, init.name))
    }

    /// `PUT /v1/files/upload/chunk`: the bytes RAST holds now.
    pub async fn upload_chunk(&self, id: &str, offset: u64, bytes: Bytes) -> HostResult<u64> {
        let path = format!(
            "/v1/files/upload/chunk?uploadId={}&offset={offset}",
            upload_id(id)?
        );
        let (status, _, answer) = self
            .send_within(
                Method::PUT,
                &path,
                Some("application/octet-stream"),
                bytes,
                FILE_TIMEOUT,
            )
            .await?;
        let answer: Value = serde_json::from_slice(&answer).unwrap_or(Value::Null);
        if !(200..300).contains(&status) {
            return Err(HostError::from_answer(status, &answer));
        }
        answer["received"]
            .as_u64()
            .ok_or_else(|| bad_answer("the bytes received"))
    }

    /// `POST /v1/files/upload/complete`: the file's path in the account's
    /// files.
    pub async fn upload_complete(&self, id: &str) -> HostResult<String> {
        let path = format!("/v1/files/upload/complete?uploadId={}", upload_id(id)?);
        let answer: Value = self.typed(Method::POST, &path, None, FILE_TIMEOUT).await?;
        answer["entry"]["path"]
            .as_str()
            .map(str::to_string)
            .ok_or_else(|| bad_answer("the file's path"))
    }

    /// `DELETE /v1/files/upload`.
    pub async fn upload_cancel(&self, id: &str) -> HostResult<()> {
        let path = format!("/v1/files/upload?uploadId={}", upload_id(id)?);
        let (status, answer) = self
            .request(Method::DELETE, &path, None, CALL_TIMEOUT)
            .await?;
        if (200..300).contains(&status) {
            Ok(())
        } else {
            Err(HostError::from_answer(status, &answer))
        }
    }

    /// `POST /v1/files/bytes` with a range: up to `length` bytes from
    /// `offset`, and the file's whole size.
    pub async fn read_file(
        &self,
        user: i64,
        path: &str,
        offset: u64,
        length: u64,
    ) -> HostResult<(Bytes, u64)> {
        let body = json!({"userId": user, "path": path, "offset": offset, "length": length});
        let (status, headers, bytes) = self
            .send_within(
                Method::POST,
                "/v1/files/bytes",
                Some("application/json"),
                Bytes::from(body.to_string()),
                FILE_TIMEOUT,
            )
            .await?;
        if !(200..300).contains(&status) {
            let answer: Value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
            return Err(HostError::from_answer(status, &answer));
        }
        let size = headers
            .get("x-rast-file-size")
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.parse::<u64>().ok())
            .ok_or_else(|| bad_answer("the file's size"))?;
        if bytes.len() as u64 > length {
            return Err(bad_answer("a range"));
        }
        Ok((bytes, size))
    }

    /// `POST /v1/audit`.
    pub async fn audit(&self, entry: &Value) -> HostResult<()> {
        let (status, answer) = self
            .request(Method::POST, "/v1/audit", Some(entry), CALL_TIMEOUT)
            .await?;
        if (200..300).contains(&status) {
            Ok(())
        } else {
            Err(HostError::from_answer(status, &answer))
        }
    }
}

fn valid_upload_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn upload_id(id: &str) -> HostResult<&str> {
    if valid_upload_id(id) {
        Ok(id)
    } else {
        Err(bad_id())
    }
}

fn bad_answer(what: &str) -> HostError {
    HostError {
        status: 0,
        code: "bad_answer".into(),
        message: format!("RAST's answer lacked {what}."),
        detail: Value::Null,
    }
}

fn bad_id() -> HostError {
    HostError {
        status: 400,
        code: "bad_request".into(),
        message: "that id is not one RAST hands out".into(),
        detail: Value::Null,
    }
}

fn session_path(id: &str) -> HostResult<String> {
    if valid_session_id(id) {
        Ok(format!("/v1/sessions/{id}"))
    } else {
        Err(bad_id())
    }
}

#[cfg(test)]
pub mod mock {
    //! A stand-in for RAST's `host.sock`: records each request and answers
    //! from per-route queues of canned answers.

    use std::collections::{HashMap, VecDeque};
    use std::sync::{Arc, Mutex};

    use axum::Router;
    use axum::body::Bytes;
    use axum::extract::{Request, State};
    use axum::http::StatusCode;
    use axum::response::IntoResponse;
    use serde_json::Value;

    use super::Host;

    #[derive(Debug, Clone)]
    pub struct Seen {
        pub method: String,
        pub path: String,
        pub auth: String,
        pub body: Value,
        /// The body's length in bytes.
        pub len: usize,
    }

    #[derive(Default)]
    pub struct State_ {
        pub seen: Vec<Seen>,
        /// `"METHOD /path?query"` (the path without the query matches too)
        /// → answers, the last one repeating.
        pub answers: HashMap<String, VecDeque<(u16, Value)>>,
        /// Answers of raw bytes with an `X-Rast-File-Size` header, by route
        /// as `answers`: (status, size, bytes).
        pub raw: HashMap<String, VecDeque<(u16, u64, Vec<u8>)>>,
        /// The bytes `PUT /v1/files/upload/chunk` received, in order; that
        /// route answers `{received}` by itself unless an answer is queued.
        pub uploaded: Vec<u8>,
    }

    pub struct Mock {
        pub host: Host,
        pub state: Arc<Mutex<State_>>,
        _dir: tempfile::TempDir,
    }

    impl Mock {
        pub async fn start() -> Self {
            let dir = tempfile::tempdir().unwrap();
            let socket = dir.path().join("host.sock");
            let listener = tokio::net::UnixListener::bind(&socket).unwrap();
            let state = Arc::new(Mutex::new(State_::default()));
            let app = Router::new().fallback(answer).with_state(state.clone());
            tokio::spawn(async move {
                let _ = axum::serve(listener, app).await;
            });
            Self {
                host: Host::new(socket, "secret-token".into()),
                state,
                _dir: dir,
            }
        }

        pub fn answer(&self, route: &str, status: u16, body: Value) {
            self.state
                .lock()
                .unwrap()
                .answers
                .entry(route.to_string())
                .or_default()
                .push_back((status, body));
        }

        pub fn answer_bytes(&self, route: &str, status: u16, size: u64, bytes: &[u8]) {
            self.state
                .lock()
                .unwrap()
                .raw
                .entry(route.to_string())
                .or_default()
                .push_back((status, size, bytes.to_vec()));
        }

        pub fn uploaded(&self) -> Vec<u8> {
            self.state.lock().unwrap().uploaded.clone()
        }

        pub fn seen(&self) -> Vec<Seen> {
            self.state.lock().unwrap().seen.clone()
        }
    }

    async fn answer(
        State(state): State<Arc<Mutex<State_>>>,
        request: Request,
    ) -> impl IntoResponse {
        let method = request.method().to_string();
        let path = request
            .uri()
            .path_and_query()
            .map(|p| p.as_str().to_string())
            .unwrap_or_default();
        let auth = request
            .headers()
            .get("authorization")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_string();
        let bytes: Bytes = axum::body::to_bytes(request.into_body(), 16 << 20)
            .await
            .unwrap_or_default();
        let body = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
        let mut state = state.lock().unwrap();
        state.seen.push(Seen {
            method: method.clone(),
            path: path.clone(),
            auth,
            body,
            len: bytes.len(),
        });
        let bare = path.split('?').next().unwrap_or("").to_string();
        for key in [format!("{method} {path}"), format!("{method} {bare}")] {
            if let Some(queue) = state.raw.get_mut(&key) {
                let (status, size, bytes) = if queue.len() > 1 {
                    queue.pop_front().unwrap()
                } else {
                    queue.front().cloned().unwrap()
                };
                return (
                    StatusCode::from_u16(status).unwrap(),
                    [("x-rast-file-size", size.to_string())],
                    bytes,
                )
                    .into_response();
            }
        }
        if method == "PUT"
            && bare == "/v1/files/upload/chunk"
            && !state.answers.contains_key("PUT /v1/files/upload/chunk")
        {
            state.uploaded.extend_from_slice(&bytes);
            let received = state.uploaded.len();
            return axum::Json(serde_json::json!({ "received": received })).into_response();
        }
        for key in [format!("{method} {path}"), format!("{method} {bare}")] {
            if let Some(queue) = state.answers.get_mut(&key) {
                let (status, body) = if queue.len() > 1 {
                    queue.pop_front().unwrap()
                } else {
                    queue.front().cloned().unwrap()
                };
                return (StatusCode::from_u16(status).unwrap(), axum::Json(body)).into_response();
            }
        }
        (
            StatusCode::NOT_FOUND,
            axum::Json(serde_json::json!({"error": {"code": "unknown", "message": "mock"}})),
        )
            .into_response()
    }

    /// A session as RAST answers a start.
    pub fn session_json(id: &str, user: i64) -> Value {
        serde_json::json!({
            "sessionId": id, "kind": "browser", "userId": user,
            "leaseId": "hl_q8KX2m4TfJ1vZ7bNc0rW5a", "state": "running",
            "width": 1280, "height": 720, "scale": 1, "audio": true,
            "encoder": {"api": "software", "element": "x264enc"},
            "browser": {"name": "Google Chrome", "version": "158.0.8127.36"},
            "peers": {"browserUid": 976, "streamUid": 972},
            "sockets": {
                "cdp": format!("/run/rast-sessions/browser/{id}/cdp/cdp.sock"),
                "stream": format!("/run/rast-sessions/browser/{id}/stream/stream.sock"),
            },
            "folders": {
                "downloads": format!("/data/apps/browser/sessions/{id}/downloads"),
                "uploads": format!("/data/apps/browser/sessions/{id}/uploads"),
                "downloadsInBrowser": "/run/session/downloads",
                "uploadsInBrowser": "/run/session/uploads",
            },
            "startedAt": 1_796_529_600_000_i64,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::mock::{Mock, session_json};
    use super::*;

    const ID: &str = "s3f9a0c41d2b7e655";

    #[test]
    fn session_ids_are_a_handle_of_17_characters() {
        assert!(valid_session_id(ID));
        for bad in [
            "",
            "s3f9a0c41d2b7e65",
            "S3f9a0c41d2b7e655",
            "s3f9a0c41d2b7e65G",
            "../etc/passwd",
            "s3f9a0c41d2b7e655/x",
        ] {
            assert!(!valid_session_id(bad), "{bad}");
        }
    }

    #[tokio::test]
    async fn info_and_the_token_header() {
        let mock = Mock::start().await;
        mock.answer("GET /v1/info", 200, json!({"hostApi": 13, "extra": 1}));
        assert_eq!(mock.host.info().await.unwrap().host_api, 13);
        let seen = mock.seen();
        assert_eq!(seen[0].auth, "Bearer secret-token");
        assert_eq!(seen[0].path, "/v1/info");
    }

    #[tokio::test]
    async fn the_long_poll_names_the_revision_and_reads_the_answer() {
        let mock = Mock::start().await;
        mock.answer(
            "GET /v1/sessions",
            200,
            json!({
                "granted": true, "kinds": ["browser"], "revision": 4,
                "requirements": {"ready": true},
                "sessions": [session_json(ID, 7)],
                "ended": [{"sessionId": "s0b6e2d94a1c7f310", "userId": 7, "reason": "exited", "detail": "sandbox", "endedAt": 5}],
            }),
        );
        let list = mock.host.sessions(Some(3), 50).await.unwrap();
        assert!(list.granted);
        assert_eq!(list.revision, 4);
        assert_eq!(list.sessions[0].peers.browser_uid, 976);
        assert_eq!(list.ended[0].detail.as_deref(), Some("sandbox"));
        assert_eq!(mock.seen()[0].path, "/v1/sessions?since=3&waitSecs=50");
        // A wait over RAST's limit is cut to it.
        mock.host.sessions(Some(4), 500).await.unwrap();
        assert_eq!(mock.seen()[1].path, "/v1/sessions?since=4&waitSecs=60");
        mock.host.sessions(None, 0).await.unwrap();
        assert_eq!(mock.seen()[2].path, "/v1/sessions");
    }

    #[tokio::test]
    async fn without_the_grant_only_granted_is_there() {
        let mock = Mock::start().await;
        mock.answer("GET /v1/sessions", 200, json!({"granted": false}));
        let list = mock.host.sessions(None, 0).await.unwrap();
        assert!(!list.granted && list.sessions.is_empty() && list.ended.is_empty());
    }

    #[tokio::test]
    async fn a_start_posts_exactly_the_documented_fields() {
        let mock = Mock::start().await;
        mock.answer("POST /v1/sessions", 200, session_json(ID, 7));
        let started = mock
            .host
            .start_session(&StartRequest {
                kind: "browser",
                user_id: 7,
                lease_id: "hl_x".into(),
                width: 1280,
                height: 720,
                scale: 1.25,
                audio: true,
                locale: Some("en-US".into()),
                timezone: None,
            })
            .await
            .unwrap();
        assert_eq!(started.session_id, ID);
        assert_eq!(started.sockets.stream.file_name().unwrap(), "stream.sock");
        assert_eq!(started.folders.uploads_in_browser, "/run/session/uploads");
        assert_eq!(
            mock.seen()[0].body,
            json!({"kind": "browser", "userId": 7, "leaseId": "hl_x", "width": 1280,
                   "height": 720, "scale": 1.25, "audio": true, "locale": "en-US"})
        );
    }

    #[tokio::test]
    async fn refusals_keep_their_code_and_details() {
        let mock = Mock::start().await;
        mock.answer(
            "POST /v1/sessions",
            409,
            json!({"error": {"code": "session_exists", "message": "m", "sessionId": ID}}),
        );
        let request = StartRequest {
            kind: "browser",
            user_id: 7,
            lease_id: "hl_x".into(),
            width: 320,
            height: 240,
            scale: 1.0,
            audio: false,
            locale: None,
            timezone: None,
        };
        let error = mock.host.start_session(&request).await.unwrap_err();
        assert_eq!((error.status, error.code.as_str()), (409, "session_exists"));
        assert_eq!(error.detail["sessionId"], ID);
    }

    #[tokio::test]
    async fn stopping_tells_who_ended_it() {
        let mock = Mock::start().await;
        mock.answer(
            &format!("DELETE /v1/sessions/{ID}"),
            200,
            json!({"ended": true}),
        );
        assert_eq!(mock.host.stop_session(ID).await.unwrap(), Stopped::Ended);
        mock.answer(
            "DELETE /v1/sessions/s0b6e2d94a1c7f310",
            200,
            json!({"ended": false, "reason": "revoked"}),
        );
        assert_eq!(
            mock.host.stop_session("s0b6e2d94a1c7f310").await.unwrap(),
            Stopped::Already("revoked".into())
        );
        // 404 for any other id.
        let error = mock
            .host
            .stop_session("s1111111111111111")
            .await
            .unwrap_err();
        assert_eq!(error.status, 404);
    }

    #[tokio::test]
    async fn an_id_that_is_no_handle_never_reaches_a_path() {
        let mock = Mock::start().await;
        let error = mock.host.session("../v1/info").await.unwrap_err();
        assert_eq!(error.code, "bad_request");
        assert!(mock.host.end_lease("hl_a/../b").await.is_err());
        assert!(mock.seen().is_empty());
    }

    #[tokio::test]
    async fn a_lease_asks_for_software_encoding_at_the_windows_size() {
        let mock = Mock::start().await;
        mock.answer(
            "POST /v1/hardware/leases",
            200,
            json!({"leaseId": "hl_q8KX2m4TfJ1vZ7bNc0rW5a", "api": "software", "element": "x264enc"}),
        );
        let lease = mock.host.create_lease(7, 1280, 720).await.unwrap();
        assert_eq!(lease.lease_id, "hl_q8KX2m4TfJ1vZ7bNc0rW5a");
        assert_eq!(
            mock.seen()[0].body,
            json!({"kind": "video-encode", "userId": 7, "codec": "h264", "width": 1280,
                   "height": 720, "fps": 60, "software": true})
        );
    }

    #[tokio::test]
    async fn an_unreachable_rast_is_status_zero() {
        let host = Host::new("/nonexistent/host.sock".into(), "t".into());
        let error = host.info().await.unwrap_err();
        assert_eq!((error.status, error.code.as_str()), (0, "unreachable"));
    }
}
