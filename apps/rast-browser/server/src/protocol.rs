//! The window's WebSocket messages (`PROTOCOL.md` is the reference). Text
//! messages are JSON with a `type`; the video goes to the window as binary
//! messages (one H.264 access unit each).

use serde::{Deserialize, Serialize};

use crate::tabs::Tab;

/// The window's messages, for the first version of the control path.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(tag = "type", rename_all_fields = "camelCase")]
pub enum Incoming {
    /// Start the account's browser (or pick up the one that runs).
    #[serde(rename = "start")]
    Start(StartParams),
    /// Restart the account's browser at this size (the window's "Fit to
    /// window"); the tabs come back through Chrome's own restore.
    #[serde(rename = "fit")]
    Fit(StartParams),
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
    /// One input event of the viewer, in the session's screen pixels.
    #[serde(rename = "input")]
    Input(InputEvent),
    /// Text the key table lacks: typed into the page as text.
    #[serde(rename = "text")]
    Text { text: String },
    /// Frame `seq` was decoded.
    #[serde(rename = "ack")]
    Ack { seq: u32 },
    /// The decoder needs a key frame.
    #[serde(rename = "keyframe")]
    Keyframe,
    /// The window is hidden.
    #[serde(rename = "pause")]
    Pause,
    /// The window is shown (and becomes the viewer).
    #[serde(rename = "resume")]
    Resume,
    /// The viewer can take WebRTC (R): the stream program makes an offer.
    #[serde(rename = "rtc.start")]
    RtcStart,
    /// The window's answer. Its own ICE candidates are never sent: the
    /// path forms from its checks (PROTOCOL.md, "WebRTC (R)").
    #[serde(rename = "rtc.answer")]
    RtcAnswer { sdp: String },
    /// Picture, sound and input over R (`on`), or back over this socket.
    #[serde(rename = "rtc.use")]
    RtcUse { on: bool },
    #[serde(rename = "rtc.stop")]
    RtcStop,
    /// The window times this socket's round trip; `pong` answers at once.
    #[serde(rename = "ping")]
    Ping { t: f64 },
    /// The device's text for the page's clipboard (at most
    /// [`CLIPBOARD_CAP`] bytes); `paste` types Ctrl+V after it.
    #[serde(rename = "clipboard")]
    Clipboard {
        text: String,
        #[serde(default)]
        paste: bool,
    },
    /// The device's files for chooser `id`, named and sized; their bytes
    /// follow as binary messages of type [`UPLOAD_PIECE_TYPE`], in order.
    #[serde(rename = "upload.device")]
    UploadDevice { id: u32, files: Vec<DeviceFile> },
    /// Files of the account's RAST files for chooser `id`.
    #[serde(rename = "upload.rast")]
    UploadRast { id: u32, paths: Vec<String> },
    /// The person closed chooser `id`, or stopped its upload.
    #[serde(rename = "upload.cancel")]
    UploadCancel { id: u32 },
    /// Stop download `id` (while the browser fetches it or it moves).
    #[serde(rename = "download.cancel")]
    DownloadCancel { id: String },
}

/// One of the device's files the person chose (`upload.device`).
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct DeviceFile {
    pub name: String,
    pub size: u64,
}

/// A binary message from the window: one piece of a device upload. Byte 0
/// is this type, bytes 1 to 4 the chooser's id (big-endian), the rest the
/// file bytes, at most [`UPLOAD_PIECE_MAX`].
pub const UPLOAD_PIECE_TYPE: u8 = 4;
/// The file bytes in one piece.
pub const UPLOAD_PIECE_MAX: usize = 512 * 1024;

/// A download as the window shows it.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadNote {
    /// Chrome's id for it.
    pub id: String,
    pub name: String,
    /// `downloading`, `saving` (moving into the account's files), `done`,
    /// `failed` or `cancelled`.
    pub state: &'static str,
    pub received: u64,
    /// 0 while unknown.
    pub total: u64,
    /// Where it is in the account's files, once `done`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    /// Why it `failed`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<&'static str>,
}

impl Incoming {
    /// The message's `type`, for the log (never its fields).
    pub fn kind(&self) -> &'static str {
        match self {
            Self::Start(_) => "start",
            Self::Fit(_) => "fit",
            Self::Attach { .. } => "attach",
            Self::TabNew { .. } => "tab.new",
            Self::TabClose { .. } => "tab.close",
            Self::TabActivate { .. } => "tab.activate",
            Self::Navigate { .. } => "navigate",
            Self::Back { .. } => "back",
            Self::Forward { .. } => "forward",
            Self::Reload { .. } => "reload",
            Self::Stop { .. } => "stop",
            Self::Close => "close",
            Self::Input(_) => "input",
            Self::Text { .. } => "text",
            Self::Ack { .. } => "ack",
            Self::Keyframe => "keyframe",
            Self::Pause => "pause",
            Self::Resume => "resume",
            Self::RtcStart => "rtc.start",
            Self::RtcAnswer { .. } => "rtc.answer",
            Self::RtcUse { .. } => "rtc.use",
            Self::RtcStop => "rtc.stop",
            Self::Ping { .. } => "ping",
            Self::Clipboard { .. } => "clipboard",
            Self::UploadDevice { .. } => "upload.device",
            Self::UploadRast { .. } => "upload.rast",
            Self::UploadCancel { .. } => "upload.cancel",
            Self::DownloadCancel { .. } => "download.cancel",
        }
    }
}

/// One input event (`PROTOCOL.md`, "Video and input"). Coordinates are the
/// window's guess in screen pixels; [`InputEvent::clamped`] holds them to
/// the screen before they reach the stream program.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum InputEvent {
    Move {
        x: f64,
        y: f64,
    },
    Button {
        button: u8,
        down: bool,
        x: f64,
        y: f64,
    },
    Wheel {
        dx: f64,
        dy: f64,
        x: f64,
        y: f64,
    },
    Key {
        code: String,
        down: bool,
    },
    Release,
}

/// The most a wheel event moves, in pixels each way.
const WHEEL_CAP: f64 = 10_000.0;
/// The most text one `text` message types.
pub const TEXT_CAP: usize = 4096;
/// The longest clipboard text either way (bytes of UTF-8; RAST's socket
/// takes at most 1 MiB from the window, so the window keeps a little under).
pub const CLIPBOARD_CAP: usize = 1024 * 1024;

impl InputEvent {
    /// The event as the stream program takes it (`PROTOCOL.md`, "Stream
    /// socket"): coordinates whole pixels inside a `width` × `height`
    /// screen, wheel deltas capped, buttons 0 to 4, key codes as DOM names
    /// (`KeyA`, `ShiftLeft`, `F12`). `None` for an event to drop.
    pub fn clamped(&self, width: u32, height: u32) -> Option<serde_json::Value> {
        use serde_json::json;
        let px = |v: f64, size: u32| -> i64 {
            let max = i64::from(size.max(1)) - 1;
            if v.is_finite() {
                (v.round() as i64).clamp(0, max)
            } else {
                0
            }
        };
        let event = match self {
            Self::Move { x, y } => {
                json!({"type": "input", "kind": "move", "x": px(*x, width), "y": px(*y, height)})
            }
            Self::Button { button, down, x, y } => {
                if *button > 4 {
                    return None;
                }
                json!({"type": "input", "kind": "button", "button": button, "down": down,
                       "x": px(*x, width), "y": px(*y, height)})
            }
            Self::Wheel { dx, dy, x, y } => {
                let cap = |v: f64| {
                    if v.is_finite() {
                        v.clamp(-WHEEL_CAP, WHEEL_CAP)
                    } else {
                        0.0
                    }
                };
                json!({"type": "input", "kind": "wheel", "dx": cap(*dx), "dy": cap(*dy),
                       "x": px(*x, width), "y": px(*y, height)})
            }
            Self::Key { code, down } => {
                if !valid_code(code) {
                    return None;
                }
                json!({"type": "input", "kind": "key", "code": code, "down": down})
            }
            Self::Release => json!({"type": "input", "kind": "release"}),
        };
        Some(event)
    }
}

/// A DOM `KeyboardEvent.code`: ASCII letters and digits, at most 32.
fn valid_code(code: &str) -> bool {
    !code.is_empty() && code.len() <= 32 && code.bytes().all(|b| b.is_ascii_alphanumeric())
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
    /// Whether this window gets the video.
    #[serde(rename = "viewer")]
    Viewer { active: bool },
    /// The pointer's shape: in full the first time a window sees `serial`,
    /// by `serial` alone after.
    #[serde(rename = "cursor")]
    Cursor(Cursor),
    /// WebRTC from the stream program, for the viewer only.
    #[serde(rename = "rtc.offer")]
    RtcOffer { sdp: String },
    #[serde(rename = "rtc.candidate")]
    RtcCandidate {
        candidate: String,
        sdp_m_line_index: u32,
    },
    /// The ICE connection's state.
    #[serde(rename = "rtc.state")]
    RtcState { state: String },
    /// The `input` channel opened or closed.
    #[serde(rename = "rtc.channel")]
    RtcChannel { open: bool },
    #[serde(rename = "pong")]
    Pong { t: f64 },
    /// Text the page copied, for the device's clipboard.
    #[serde(rename = "clipboard")]
    Clipboard { text: String },
    /// A download's progress (PROTOCOL.md, "Downloads").
    #[serde(rename = "download")]
    Download(DownloadNote),
    /// A page opened a file chooser: the window asks where the files come
    /// from. `accept` is the input's own (`.pdf,image/*`), at most 1024
    /// characters.
    #[serde(rename = "chooser")]
    Chooser {
        id: u32,
        multiple: bool,
        accept: String,
    },
    /// Chooser `id` is over: its files are in the page (`done`), or not
    /// (`code` says why when something failed).
    #[serde(rename = "chooser.closed")]
    ChooserClosed {
        id: u32,
        done: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        code: Option<&'static str>,
    },
    /// The bytes of chooser `id` written so far; for a device upload also
    /// the acknowledgement its window paces its pieces by.
    #[serde(rename = "upload.progress")]
    UploadProgress { id: u32, received: u64, total: u64 },
}

/// A pointer shape from the stream program (`PROTOCOL.md`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Cursor {
    pub serial: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub width: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub height: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub xhot: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub yhot: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rgba: Option<String>,
}

impl Cursor {
    /// A shape in full: its size within 128 × 128 and its pixels' length
    /// right (base64 of `width × height × 4` bytes).
    pub fn is_full(&self) -> bool {
        match (self.width, self.height, self.xhot, self.yhot, &self.rgba) {
            (Some(w), Some(h), Some(x), Some(y), Some(rgba)) => {
                (1..=128).contains(&w)
                    && (1..=128).contains(&h)
                    && x < w
                    && y < h
                    && rgba.len() == (w as usize * h as usize * 4).div_ceil(3) * 4
            }
            _ => false,
        }
    }

    /// The shape named by its serial only.
    pub fn named(serial: u64) -> Self {
        Self {
            serial,
            width: None,
            height: None,
            xhot: None,
            yhot: None,
            rgba: None,
        }
    }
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
    fn webrtc_messages_parse_and_serialize_with_the_browsers_names() {
        assert_eq!(
            parse(json!({"type": "rtc.start"})).unwrap(),
            Incoming::RtcStart
        );
        assert!(
            parse(json!({"type": "rtc.candidate", "candidate": "c", "sdpMLineIndex": 1})).is_err(),
            "the window's candidates are not taken"
        );
        assert_eq!(
            parse(json!({"type": "rtc.use", "on": true})).unwrap(),
            Incoming::RtcUse { on: true }
        );
        assert!(parse(json!({"type": "rtc.answer"})).is_err());
        assert_eq!(
            parse(json!({"type": "ping", "t": 12.5})).unwrap(),
            Incoming::Ping { t: 12.5 }
        );
        let out: serde_json::Value = serde_json::from_str(
            &Outgoing::RtcCandidate {
                candidate: "c".into(),
                sdp_m_line_index: 0,
            }
            .text(),
        )
        .unwrap();
        assert_eq!(
            out,
            json!({"type": "rtc.candidate", "candidate": "c", "sdpMLineIndex": 0})
        );
        assert_eq!(
            Outgoing::Pong { t: 1.0 }.text(),
            r#"{"type":"pong","t":1.0}"#
        );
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
    fn the_video_messages_parse() {
        assert_eq!(
            parse(json!({"type": "ack", "seq": 3})).unwrap(),
            Incoming::Ack { seq: 3 }
        );
        assert_eq!(parse(json!({"type": "pause"})).unwrap(), Incoming::Pause);
        assert_eq!(parse(json!({"type": "resume"})).unwrap(), Incoming::Resume);
        assert_eq!(
            parse(json!({"type": "keyframe"})).unwrap(),
            Incoming::Keyframe
        );
        assert_eq!(
            parse(json!({"type": "text", "text": "é"})).unwrap(),
            Incoming::Text { text: "é".into() }
        );
        assert_eq!(
            parse(json!({"type": "input", "kind": "key", "code": "KeyA", "down": true})).unwrap(),
            Incoming::Input(InputEvent::Key {
                code: "KeyA".into(),
                down: true
            })
        );
        assert_eq!(
            parse(json!({"type": "input", "kind": "move", "x": 1.5, "y": 2})).unwrap(),
            Incoming::Input(InputEvent::Move { x: 1.5, y: 2.0 })
        );
        assert_eq!(
            parse(json!({"type": "input", "kind": "release"})).unwrap(),
            Incoming::Input(InputEvent::Release)
        );
        assert_eq!(
            parse(json!({"type": "clipboard", "text": "x"})).unwrap(),
            Incoming::Clipboard {
                text: "x".into(),
                paste: false
            }
        );
        assert_eq!(
            parse(json!({"type": "clipboard", "text": "é", "paste": true})).unwrap(),
            Incoming::Clipboard {
                text: "é".into(),
                paste: true
            }
        );
        assert!(parse(json!({"type": "clipboard"})).is_err());
        // Odd input is refused.
        assert!(parse(json!({"type": "input", "kind": "teleport"})).is_err());
        assert!(parse(json!({"type": "input", "kind": "key", "code": "KeyA"})).is_err());
        assert!(parse(json!({"type": "ack", "seq": -1})).is_err());
    }

    #[test]
    fn input_is_held_to_the_screen_before_it_reaches_the_stream_program() {
        let at = |e: InputEvent| e.clamped(1280, 720);
        assert_eq!(
            at(InputEvent::Move { x: -5.0, y: 9999.6 }).unwrap(),
            json!({"type": "input", "kind": "move", "x": 0, "y": 719})
        );
        assert_eq!(
            at(InputEvent::Move {
                x: f64::NAN,
                y: 10.4
            })
            .unwrap(),
            json!({"type": "input", "kind": "move", "x": 0, "y": 10})
        );
        assert_eq!(
            at(InputEvent::Button {
                button: 2,
                down: true,
                x: 10.0,
                y: 20.0
            })
            .unwrap(),
            json!({"type": "input", "kind": "button", "button": 2, "down": true, "x": 10, "y": 20})
        );
        assert!(
            at(InputEvent::Button {
                button: 5,
                down: true,
                x: 0.0,
                y: 0.0
            })
            .is_none()
        );
        assert_eq!(
            at(InputEvent::Wheel {
                dx: 1e9,
                dy: f64::INFINITY,
                x: 1.0,
                y: 1.0
            })
            .unwrap(),
            json!({"type": "input", "kind": "wheel", "dx": 10000.0, "dy": 0.0, "x": 1, "y": 1})
        );
        for bad in ["", "Key A", "KeyA;rm", &"K".repeat(33)] {
            assert!(
                at(InputEvent::Key {
                    code: bad.into(),
                    down: true
                })
                .is_none(),
                "{bad}"
            );
        }
        assert_eq!(
            at(InputEvent::Key {
                code: "ShiftLeft".into(),
                down: false
            })
            .unwrap(),
            json!({"type": "input", "kind": "key", "code": "ShiftLeft", "down": false})
        );
        assert_eq!(
            at(InputEvent::Release).unwrap(),
            json!({"type": "input", "kind": "release"})
        );
    }

    #[test]
    fn a_cursor_is_full_only_with_a_bounded_size_and_its_pixels() {
        let rgba = |n: usize| "A".repeat(n.div_ceil(3) * 4);
        let full = |w: u32, h: u32, x: u32, y: u32, len: usize| Cursor {
            serial: 7,
            width: Some(w),
            height: Some(h),
            xhot: Some(x),
            yhot: Some(y),
            rgba: Some(rgba(len)),
        };
        assert!(full(24, 24, 1, 1, 24 * 24 * 4).is_full());
        assert!(!full(24, 24, 1, 1, 24 * 24 * 4 - 3).is_full());
        assert!(!full(129, 24, 1, 1, 129 * 24 * 4).is_full());
        assert!(!full(24, 24, 24, 1, 24 * 24 * 4).is_full());
        assert!(!Cursor::named(7).is_full());
        assert_eq!(
            Outgoing::Cursor(Cursor::named(7)).text(),
            r#"{"type":"cursor","serial":7}"#
        );
        assert_eq!(
            Outgoing::Viewer { active: true }.text(),
            r#"{"type":"viewer","active":true}"#
        );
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
