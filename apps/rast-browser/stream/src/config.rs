//! What the stream program is told: the session's `session.json` (written by
//! RAST, read-only here) and the server's `config` message.

use serde::Deserialize;
use serde_json::Value;
use std::io::Read as _;
use std::path::Path;

/// `session.json` is small; a longer file is refused.
const SESSION_FILE_CAP: u64 = 64 * 1024;

/// The fields of `session.json` (format 1) this program uses.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionFile {
    pub format: u32,
    pub width: u32,
    pub height: u32,
    #[serde(default)]
    pub audio: bool,
    pub package_uid: u32,
    pub browser_uid: u32,
    pub stream_uid: u32,
}

impl SessionFile {
    pub fn parse(bytes: &[u8]) -> Result<Self, String> {
        let file: Self = serde_json::from_slice(bytes)
            .map_err(|_| "session.json is unreadable or lacks a field".to_string())?;
        if file.format != 1 {
            return Err(format!(
                "session.json has format {}, this program reads 1",
                file.format
            ));
        }
        Ok(file)
    }

    pub fn load(path: &Path) -> Result<Self, String> {
        let mut bytes = Vec::new();
        std::fs::File::open(path)
            .and_then(|f| f.take(SESSION_FILE_CAP).read_to_end(&mut bytes))
            .map_err(|e| format!("session.json is unreadable ({})", e.kind()))?;
        Self::parse(&bytes)
    }
}

/// The encoder elements the lease can name.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Element {
    Nvh264enc,
    Vah264enc,
    X264enc,
}

impl Element {
    pub fn name(self) -> &'static str {
        match self {
            Element::Nvh264enc => "nvh264enc",
            Element::Vah264enc => "vah264enc",
            Element::X264enc => "x264enc",
        }
    }
}

/// The server's `config`, checked.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Config {
    pub element: Element,
    pub fps: u32,
    /// The start bitrate, within the floor and `max_kbps`.
    pub kbps: u32,
    pub max_kbps: u32,
}

/// The most a bitrate can ask for (kbit/s).
pub const KBPS_LIMIT: u64 = 200_000;

fn whole(value: &Value, name: &str) -> Result<u64, String> {
    value
        .get(name)
        .and_then(Value::as_u64)
        .ok_or_else(|| format!("config needs a whole number `{name}`"))
}

/// Checks a `config` message; the error is a sentence for the server.
pub fn parse_config(value: &Value) -> Result<Config, String> {
    let element = match value.get("element").and_then(Value::as_str) {
        Some("nvh264enc") => Element::Nvh264enc,
        Some("vah264enc") => Element::Vah264enc,
        Some("x264enc") => Element::X264enc,
        _ => return Err("config names an encoder this program does not know".into()),
    };
    let fps = whole(value, "fps")?;
    if fps != 30 && fps != 60 {
        return Err("config asks for a frame rate other than 30 or 60".into());
    }
    let max_kbps = whole(value, "maxKbps")?;
    if !(u64::from(crate::flow::RATE_FLOOR)..=KBPS_LIMIT).contains(&max_kbps) {
        return Err("config's maxKbps is out of range".into());
    }
    let kbps = whole(value, "kbps")?;
    if kbps == 0 || kbps > KBPS_LIMIT {
        return Err("config's kbps is out of range".into());
    }
    Ok(Config {
        element,
        fps: fps as u32,
        kbps: kbps.clamp(u64::from(crate::flow::RATE_FLOOR), max_kbps) as u32,
        max_kbps: max_kbps as u32,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn config(extra: Value) -> Value {
        let mut base = json!({"type": "config", "element": "x264enc", "fps": 30, "kbps": 3000, "maxKbps": 8000});
        for (k, v) in extra.as_object().unwrap() {
            base[k] = v.clone();
        }
        base
    }

    #[test]
    fn a_good_config_is_taken() {
        let c = parse_config(&config(json!({}))).unwrap();
        assert_eq!(
            c,
            Config {
                element: Element::X264enc,
                fps: 30,
                kbps: 3000,
                max_kbps: 8000
            }
        );
        let c = parse_config(&config(
            json!({"element": "nvh264enc", "fps": 60, "maxKbps": 16000}),
        ))
        .unwrap();
        assert_eq!(
            (c.element, c.fps, c.max_kbps),
            (Element::Nvh264enc, 60, 16000)
        );
        assert_eq!(
            parse_config(&config(json!({"element": "vah264enc"})))
                .unwrap()
                .element
                .name(),
            "vah264enc"
        );
    }

    #[test]
    fn the_start_bitrate_stays_between_the_floor_and_the_cap() {
        assert_eq!(
            parse_config(&config(json!({"kbps": 9000}))).unwrap().kbps,
            8000
        );
        assert_eq!(
            parse_config(&config(json!({"kbps": 100}))).unwrap().kbps,
            500
        );
    }

    #[test]
    fn odd_configs_are_refused() {
        for extra in [
            json!({"element": "openh264enc"}),
            json!({"element": 5}),
            json!({"element": null}),
            json!({"fps": 24}),
            json!({"fps": "30"}),
            json!({"kbps": 0}),
            json!({"kbps": -5}),
            json!({"kbps": 3000.5}),
            json!({"kbps": 99_999_999}),
            json!({"maxKbps": 100}),
            json!({"maxKbps": 99_999_999}),
            json!({"maxKbps": null}),
        ] {
            assert!(parse_config(&config(extra.clone())).is_err(), "{extra}");
        }
        assert!(parse_config(&json!({"element": "x264enc", "fps": 30, "kbps": 3000})).is_err());
        assert!(parse_config(&json!(null)).is_err());
    }

    fn session_json(format: u32) -> String {
        format!(
            r#"{{"format":{format},"session":"s1","kind":"browser","width":1280,"height":720,"scale":1.0,"locale":"en-US","timezone":"UTC","audio":true,"browserPath":"/opt/x","browserKind":"chrome","packageUid":1001,"browserUid":1002,"streamUid":1003,"profileDev":1,"profileIno":2,"cacheDev":3,"cacheIno":4}}"#
        )
    }

    #[test]
    fn session_json_is_read_and_its_format_checked() {
        let file = SessionFile::parse(session_json(1).as_bytes()).unwrap();
        assert_eq!((file.width, file.height, file.audio), (1280, 720, true));
        assert_eq!(
            (file.package_uid, file.browser_uid, file.stream_uid),
            (1001, 1002, 1003)
        );
        assert!(
            SessionFile::parse(session_json(2).as_bytes())
                .unwrap_err()
                .contains("format 2")
        );
        assert!(SessionFile::parse(b"{").is_err());
        assert!(SessionFile::parse(b"{\"format\":1}").is_err());
    }

    #[test]
    fn session_json_loads_from_a_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("session.json");
        std::fs::write(&path, session_json(1)).unwrap();
        assert_eq!(SessionFile::load(&path).unwrap().package_uid, 1001);
        assert!(SessionFile::load(&dir.path().join("none.json")).is_err());
    }
}
