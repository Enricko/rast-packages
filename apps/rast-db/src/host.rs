//! Minimal Unix-socket HTTP/1.1 client for RAST's `host.sock` API (`/v1/db/local`).

use std::path::PathBuf;

use serde_json::Value;
use tokio::{
    io::{AsyncReadExt as _, AsyncWriteExt as _},
    net::UnixStream,
};

#[derive(Clone)]
pub struct HostClient {
    socket: Option<PathBuf>,
    token: String,
}

impl HostClient {
    pub fn new(socket: Option<PathBuf>, token: String) -> Self {
        Self { socket, token }
    }

    pub async fn post_json(&self, path: &str, body: &Value) -> Result<Value, String> {
        let Some(ref sock) = self.socket else {
            return Err("RAST_HOST_SOCKET is not set".into());
        };
        let payload = serde_json::to_vec(body).map_err(|e| e.to_string())?;
        let mut stream = UnixStream::connect(sock)
            .await
            .map_err(|e| format!("cannot reach RAST host socket: {e}"))?;
        let req = format!(
            "POST {path} HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            self.token,
            payload.len()
        );
        stream
            .write_all(req.as_bytes())
            .await
            .map_err(|e| format!("write host request: {e}"))?;
        stream
            .write_all(&payload)
            .await
            .map_err(|e| format!("write host body: {e}"))?;
        stream.flush().await.ok();

        let mut raw = Vec::new();
        stream
            .read_to_end(&mut raw)
            .await
            .map_err(|e| format!("read host response: {e}"))?;

        let split = raw
            .windows(4)
            .position(|w| w == b"\r\n\r\n")
            .ok_or_else(|| "invalid HTTP response from RAST host".to_string())?;
        let head = String::from_utf8_lossy(&raw[..split]);
        let status: u16 = head
            .lines()
            .next()
            .and_then(|l| l.split_whitespace().nth(1))
            .and_then(|s| s.parse().ok())
            .unwrap_or(0);
        let body_bytes = decode_body(&head, &raw[split + 4..]);
        let parsed: Value = serde_json::from_slice(&body_bytes).unwrap_or(Value::Null);
        if (200..300).contains(&status) {
            Ok(parsed)
        } else {
            let msg = parsed["error"]["message"]
                .as_str()
                .or_else(|| parsed["message"].as_str())
                .unwrap_or("RAST host API refused the request");
            Err(format!("HTTP {status}: {msg}"))
        }
    }
}

fn decode_body(headers: &str, body: &[u8]) -> Vec<u8> {
    let chunked = headers
        .lines()
        .any(|l| l.to_ascii_lowercase().starts_with("transfer-encoding:") && l.to_ascii_lowercase().contains("chunked"));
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
        let Ok(len) = usize::from_str_radix(len_str.trim().split(';').next().unwrap_or(""), 16) else {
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
