//! The window's WebSocket messages (`PROTOCOL.md` is the reference). Text
//! messages are JSON with a `type`; the video's binary messages arrive with
//! tasks 17 and 18.

use serde::{Deserialize, Serialize};

use crate::tabs::Tab;

/// The window's messages, for the first version of the control path.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(tag = "type", rename_all_fields = "camelCase")]
pub enum Incoming {
    /// Start the account's browser (or pick up the one that runs).
    #[serde(rename = "start")]
    Start(StartParams),
    /// Pick up the account's running browser. `session_id` is a hint.
    #[serde(rename = "attach")]
    Attach { session_id: String },
    #[serde(rename = "tab.new")]
    TabNew {
        #[serde(default)]
        url: Option<String>,
    },
    #[serde(rename = "tab.close")]
    TabClose { tab_id: String },
    #[serde(rename = "tab.activate")]
    TabActivate { tab_id: String },
    /// An address or a search, for the front tab (or `tab_id`).
    #[serde(rename = "navigate")]
    Navigate {
        url: String,
        #[serde(default)]
        tab_id: Option<String>,
    },
    #[serde(rename = "back")]
    Back {
        #[serde(default)]
        tab_id: Option<String>,
    },
    #[serde(rename = "forward")]
    Forward {
        #[serde(default)]
        tab_id: Option<String>,
    },
    #[serde(rename = "reload")]
    Reload {
        #[serde(default)]
        tab_id: Option<String>,
    },
    #[serde(rename = "stop")]
    Stop {
        #[serde(default)]
        tab_id: Option<String>,
    },
    /// Stop the browser.
    #[serde(rename = "close")]
    Close,
    // TODO(task 17/18): the video's `ack {seq}`, `pause`, `resume`, `input`,
    // `clipboard`, `rtc.*`, `upload.*` and `dialog.answer`. They are
    // accepted and dropped until then, so a newer window works with this
    // server.
    #[serde(
        rename = "ack",
        alias = "pause",
        alias = "resume",
        alias = "input",
        alias = "clipboard"
    )]
    Later,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartParams {
    pub width: u32,
    pub height: u32,
    #[serde(default = "one")]
    pub scale: f64,
    #[serde(default)]
    pub audio: bool,
    #[serde(default)]
    pub locale: Option<String>,
    #[serde(default)]
    pub timezone: Option<String>,
}

fn one() -> f64 {
    1.0
}

/// A size and scale RAST takes (§18.3): even, 320–3840 by 240–2160.
#[derive(Debug, Clone, PartialEq)]
pub struct Screen {
    pub width: u32,
    pub height: u32,
    pub scale: f64,
}

/// What a window asked for, brought into what RAST accepts. Sizes are cut
/// to the range and to even numbers; a scale RAST lacks becomes 1.
pub fn screen(params: &StartParams) -> Screen {
    let even = |n: u32, min: u32, max: u32| (n.clamp(min, max)) & !1;
    let scale = [1.0, 1.25, 1.5, 2.0]
        .into_iter()
        .find(|s| (s - params.scale).abs() < 1e-6)
        .unwrap_or(1.0);
    Screen {
        width: even(params.width, 320, 3840),
        height: even(params.height, 240, 2160),
        scale,
    }
}

/// `ll` or `ll-CC` (RAST's rule); anything else is left out, so RAST uses
/// its default.
pub fn locale(text: Option<&str>) -> Option<String> {
    let text = text?;
    let (lang, region) = match text.split_once('-') {
        Some((l, r)) => (l, Some(r)),
        None => (text, None),
    };
    let lang_ok = (2..=3).contains(&lang.len()) && lang.bytes().all(|b| b.is_ascii_lowercase());
    let region_ok =
        region.is_none_or(|r| r.len() == 2 && r.bytes().all(|b| b.is_ascii_uppercase()));
    (lang_ok && region_ok).then(|| text.to_string())
}

/// An IANA-looking name (`Europe/Berlin`); RAST checks it against its
/// zoneinfo, and an odd one is left out.
pub fn timezone(text: Option<&str>) -> Option<String> {
    let text = text?;
    let ok = !text.is_empty()
        && text.len() <= 64
        && !text.contains("..")
        && !text.starts_with('/')
        && text
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"/_+-".contains(&b));
    ok.then(|| text.to_string())
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Browser {
    pub name: String,
    pub version: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct EncoderInfo {
    pub api: String,
    pub element: String,
}

/// Messages to the window.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "type", rename_all_fields = "camelCase")]
pub enum Outgoing {
    /// The browser is starting (up to 30 s).
    #[serde(rename = "starting")]
    Starting,
    /// The browser runs.
    #[serde(rename = "ready")]
    Ready {
        session_id: String,
        browser: Browser,
        encoder: EncoderInfo,
        width: u32,
        height: u32,
        scale: f64,
        audio: bool,
    },
    /// The tabs, with the one in front.
    #[serde(rename = "tabs")]
    Tabs {
        tabs: Vec<Tab>,
        active: Option<String>,
    },
    /// What Back and Forward offer for a tab.
    #[serde(rename = "nav")]
    Nav {
        tab_id: String,
        can_go_back: bool,
        can_go_forward: bool,
    },
    /// The browser ended. `reason` is RAST's (`stopped`, `revoked`,
    /// `ended-by-admin`, `access-lost`, `device-gone`, `server-stopped`,
    /// `exited`, `rast-stopped`) or `idle`; `detail` explains `exited`.
    #[serde(rename = "ended")]
    Ended {
        reason: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        detail: Option<String>,
    },
    /// A request failed; `code` is machine-readable, `message` is for
    /// people.
    #[serde(rename = "error")]
    Error { code: String, message: String },
}

impl Outgoing {
    pub fn error(code: &str, message: &str) -> Self {
        Self::Error {
            code: code.into(),
            message: message.into(),
        }
    }

    pub fn text(&self) -> String {
        serde_json::to_string(self).expect("messages serialize")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn parse(value: serde_json::Value) -> Result<Incoming, serde_json::Error> {
        serde_json::from_value(value)
    }

    #[test]
    fn a_start_names_the_screen() {
        let m = parse(
            json!({"type": "start", "width": 1280, "height": 720, "scale": 1.25,
            "audio": true, "locale": "en-US", "timezone": "Europe/Berlin"}),
        )
        .unwrap();
        let Incoming::Start(p) = m else { panic!() };
        assert_eq!((p.width, p.height, p.audio), (1280, 720, true));
        assert_eq!(p.locale.as_deref(), Some("en-US"));
        // Optional parts default.
        let Incoming::Start(p) =
            parse(json!({"type": "start", "width": 800, "height": 600})).unwrap()
        else {
            panic!()
        };
        assert_eq!((p.scale, p.audio, p.locale), (1.0, false, None));
    }

    #[test]
    fn controls_parse_with_camel_case_fields() {
        assert_eq!(
            parse(json!({"type": "attach", "sessionId": "s3f9a0c41d2b7e655"})).unwrap(),
            Incoming::Attach {
                session_id: "s3f9a0c41d2b7e655".into()
            }
        );
        assert_eq!(
            parse(json!({"type": "tab.new"})).unwrap(),
            Incoming::TabNew { url: None }
        );
        assert_eq!(
            parse(json!({"type": "tab.close", "tabId": "AB"})).unwrap(),
            Incoming::TabClose {
                tab_id: "AB".into()
            }
        );
        assert_eq!(
            parse(json!({"type": "navigate", "url": "example.org"})).unwrap(),
            Incoming::Navigate {
                url: "example.org".into(),
                tab_id: None
            }
        );
        assert_eq!(
            parse(json!({"type": "back"})).unwrap(),
            Incoming::Back { tab_id: None }
        );
        assert_eq!(parse(json!({"type": "close"})).unwrap(), Incoming::Close);
    }

    #[test]
    fn the_video_messages_are_accepted_and_dropped() {
        for kind in ["ack", "pause", "resume", "input", "clipboard"] {
            assert_eq!(
                parse(json!({"type": kind, "seq": 3, "text": "x"})).unwrap(),
                Incoming::Later,
                "{kind}"
            );
        }
    }

    #[test]
    fn odd_messages_are_refused() {
        assert!(parse(json!({"type": "rm -rf"})).is_err());
        assert!(parse(json!({"width": 1})).is_err());
        assert!(parse(json!({"type": "navigate"})).is_err());
        assert!(parse(json!({"type": "start", "width": "wide", "height": 1})).is_err());
    }

    #[test]
    fn sizes_come_out_the_way_rast_takes_them() {
        let s = |w, h, scale| {
            screen(&StartParams {
                width: w,
                height: h,
                scale,
                audio: false,
                locale: None,
                timezone: None,
            })
        };
        assert_eq!(
            s(1281, 721, 1.0),
            Screen {
                width: 1280,
                height: 720,
                scale: 1.0
            }
        );
        assert_eq!(
            s(10, 10, 1.0),
            Screen {
                width: 320,
                height: 240,
                scale: 1.0
            }
        );
        assert_eq!(
            s(9000, 9000, 2.0),
            Screen {
                width: 3840,
                height: 2160,
                scale: 2.0
            }
        );
        assert_eq!(s(1920, 1080, 1.1).scale, 1.0);
        assert_eq!(s(1920, 1080, 1.25).scale, 1.25);
    }

    #[test]
    fn locale_and_timezone_follow_rasts_rules() {
        assert_eq!(locale(Some("en-US")).as_deref(), Some("en-US"));
        assert_eq!(locale(Some("de")).as_deref(), Some("de"));
        for bad in ["EN", "en_US", "en-us", "english", "", "en-USA"] {
            assert_eq!(locale(Some(bad)), None, "{bad}");
        }
        assert_eq!(locale(None), None);
        assert_eq!(
            timezone(Some("Europe/Berlin")).as_deref(),
            Some("Europe/Berlin")
        );
        assert_eq!(timezone(Some("Etc/GMT+5")).as_deref(), Some("Etc/GMT+5"));
        for bad in ["../etc/passwd", "/etc/passwd", "", "a b", "Europe/Berlin\n"] {
            assert_eq!(timezone(Some(bad)), None, "{bad:?}");
        }
    }

    #[test]
    fn messages_to_the_window_are_tagged_and_camel_cased() {
        let ready = Outgoing::Ready {
            session_id: "s3f9a0c41d2b7e655".into(),
            browser: Browser {
                name: "Google Chrome".into(),
                version: Some("158".into()),
            },
            encoder: EncoderInfo {
                api: "software".into(),
                element: "x264enc".into(),
            },
            width: 1280,
            height: 720,
            scale: 1.0,
            audio: true,
        };
        let v: serde_json::Value = serde_json::from_str(&ready.text()).unwrap();
        assert_eq!(v["type"], "ready");
        assert_eq!(v["sessionId"], "s3f9a0c41d2b7e655");
        assert_eq!(v["encoder"]["element"], "x264enc");
        let nav: serde_json::Value = serde_json::from_str(
            &Outgoing::Nav {
                tab_id: "A".into(),
                can_go_back: true,
                can_go_forward: false,
            }
            .text(),
        )
        .unwrap();
        assert_eq!(
            nav,
            json!({"type": "nav", "tabId": "A", "canGoBack": true, "canGoForward": false})
        );
        let ended: serde_json::Value = serde_json::from_str(
            &Outgoing::Ended {
                reason: "exited".into(),
                detail: None,
            }
            .text(),
        )
        .unwrap();
        assert_eq!(ended, json!({"type": "ended", "reason": "exited"}));
        let tabs: serde_json::Value = serde_json::from_str(
            &Outgoing::Tabs {
                tabs: vec![Tab {
                    id: "A".into(),
                    title: "T".into(),
                    url: "u".into(),
                }],
                active: Some("A".into()),
            }
            .text(),
        )
        .unwrap();
        assert_eq!(tabs["tabs"][0]["id"], "A");
        assert_eq!(tabs["active"], "A");
        assert_eq!(Outgoing::Starting.text(), r#"{"type":"starting"}"#);
    }
}
