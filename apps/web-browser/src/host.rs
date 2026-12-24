//! What the program asks of RAST (its host API, HTTP over a Unix socket):
//! which ports and which name are RAST's own, and live events for an
//! account's windows.

use std::path::PathBuf;
use std::time::Duration;

use http_body_util::{BodyExt as _, Full, Limited};
use hyper::Request;
use hyper_util::rt::TokioIo;
use serde_json::{Value, json};

const CALL: Duration = Duration::from_secs(20);
const ANSWER_MAX: usize = 1024 * 1024;

#[derive(Clone)]
pub struct Host {
    socket: PathBuf,
    token: String,
}

impl Host {
    pub fn new(socket: PathBuf, token: String) -> Self {
        Self { socket, token }
    }

    async fn call(&self, method: &str, path: &str, body: Option<&Value>) -> Result<Value, String> {
        let ask = async {
            let stream = tokio::net::UnixStream::connect(&self.socket)
                .await
                .map_err(|e| e.to_string())?;
            let (mut sender, connection) =
                hyper::client::conn::http1::handshake(TokioIo::new(stream))
                    .await
                    .map_err(|e| e.to_string())?;
            tokio::spawn(connection);
            let bytes = body.map(Value::to_string).unwrap_or_default();
            let request = Request::builder()
                .method(method)
                .uri(path)
                .header("host", "rast")
                .header("authorization", format!("Bearer {}", self.token))
                .header("content-type", "application/json")
                .body(Full::new(bytes::Bytes::from(bytes)))
                .map_err(|e| e.to_string())?;
            let answer = sender
                .send_request(request)
                .await
                .map_err(|e| e.to_string())?;
            let status = answer.status();
            let bytes = Limited::new(answer.into_body(), ANSWER_MAX)
                .collect()
                .await
                .map_err(|e| e.to_string())?
                .to_bytes();
            match status.is_success() {
                true => Ok(serde_json::from_slice(&bytes).unwrap_or(Value::Null)),
                false => Err(format!("RAST answered {status}")),
            }
        };
        tokio::time::timeout(CALL, ask)
            .await
            .unwrap_or_else(|_| Err("RAST took too long to answer".into()))
    }

    /// The ports RAST itself listens on, and the name people open it at.
    pub async fn rasts_own(&self) -> Result<(Vec<u16>, Option<String>), String> {
        let info = self.call("GET", "/v1/info", None).await?;
        let ports = own_ports(&info).ok_or("this RAST does not name its own ports")?;
        Ok((ports, info["publicUrl"].as_str().and_then(host_of)))
    }

    /// An account's settings changed: its open windows follow.
    pub async fn settings_changed(&self, user: i64) {
        let event = json!({
            "kind": "webbrowser.settings",
            "scope": {"to": "user", "userId": user},
            "data": {},
        });
        if let Err(error) = self.call("POST", "/v1/events", Some(&event)).await {
            tracing::warn!("a live event was not delivered: {error}");
        }
    }
}

fn own_ports(info: &Value) -> Option<Vec<u16>> {
    info["ownPorts"]
        .as_array()?
        .iter()
        .map(|port| port.as_u64().and_then(|port| u16::try_from(port).ok()))
        .collect()
}

/// The host of an `http(s)` address.
fn host_of(url: &str) -> Option<String> {
    let (_, rest) = url.split_once("://")?;
    let authority = rest.split(['/', '?', '#']).next()?;
    let host = match authority.strip_prefix('[') {
        Some(six) => six.split(']').next()?,
        None => authority.split(':').next()?,
    };
    (!host.is_empty()).then(|| host.to_ascii_lowercase())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_address_names_its_host() {
        for (url, host) in [
            ("https://Desktop.Example.com", Some("desktop.example.com")),
            ("http://rast.example.com:8443/x?y", Some("rast.example.com")),
            ("http://[fd00::1]:8720/", Some("fd00::1")),
            ("rast.example.com", None),
            ("https:///", None),
        ] {
            assert_eq!(host_of(url).as_deref(), host, "{url}");
        }
    }

    #[test]
    fn rasts_ports_are_read_whole_or_not_at_all() {
        assert_eq!(
            own_ports(&json!({"ownPorts": [8720, 8722]})),
            Some(vec![8720, 8722])
        );
        assert_eq!(own_ports(&json!({"ownPorts": [8720, "x"]})), None);
        assert_eq!(
            own_ports(&json!({"localUrl": "http://127.0.0.1:8720"})),
            None
        );
    }
}
