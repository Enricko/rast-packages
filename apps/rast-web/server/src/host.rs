//! RAST's host API (`RAST_HOST_SOCKET`): HTTP/1.1 over a Unix socket.

use std::path::PathBuf;

use bytes::Bytes;
use http_body_util::{BodyExt as _, Full};
use hyper::{Method, Request};
use hyper_util::rt::TokioIo;
use serde_json::Value;

#[derive(Clone)]
pub struct Host {
    socket: PathBuf,
    token: String,
}

impl Host {
    pub fn new(socket: PathBuf, token: String) -> Self {
        Self { socket, token }
    }

    /// One request; the answer's status and JSON (or Null).
    pub async fn call(
        &self,
        method: Method,
        path: &str,
        body: Bytes,
        json: bool,
    ) -> Result<(u16, Value), String> {
        let stream = tokio::net::UnixStream::connect(&self.socket)
            .await
            .map_err(|e| format!("RAST could not be reached: {e}"))?;
        let (mut sender, connection) = hyper::client::conn::http1::handshake(TokioIo::new(stream))
            .await
            .map_err(|e| format!("RAST could not be reached: {e}"))?;
        tokio::spawn(connection);
        let request = Request::builder()
            .method(method)
            .uri(path)
            .header("host", "rast")
            .header("authorization", format!("Bearer {}", self.token))
            .header(
                "content-type",
                if json {
                    "application/json"
                } else {
                    "application/octet-stream"
                },
            )
            .body(Full::new(body))
            .map_err(|e| e.to_string())?;
        let response = sender
            .send_request(request)
            .await
            .map_err(|e| e.to_string())?;
        let status = response.status().as_u16();
        let bytes = response
            .into_body()
            .collect()
            .await
            .map_err(|e| e.to_string())?
            .to_bytes();
        Ok((
            status,
            serde_json::from_slice(&bytes).unwrap_or(Value::Null),
        ))
    }

    pub async fn json(
        &self,
        method: Method,
        path: &str,
        body: &Value,
    ) -> Result<(u16, Value), String> {
        self.call(method, path, Bytes::from(body.to_string()), true)
            .await
    }
}

/// Encodes a query value.
pub fn query(value: &str) -> String {
    url::form_urlencoded::byte_serialize(value.as_bytes()).collect()
}
