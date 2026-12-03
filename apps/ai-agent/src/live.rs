//! Live windows: the person watches RAST AI work in an app's window on the
//! server as it happens, also after they closed their browser and opened it
//! again. RAST (host API 9) puts a live window of the app on their desktop
//! when the window starts (`frontend/src/apps/live` in RAST); it reads
//! `GET /api/ai/live/{conversation}/{app}`, a `text/event-stream` of
//!
//! * `status` `{state, text, by, chat, stop, open, input}`: how the work
//!   stands (`working` while the chat replies, `done` after, `closed` once
//!   the window closed), the chat it comes from, where to stop it, the file
//!   it has open, to open in the person's own app, and where the person's
//!   clicks and keys go while the window is open (`POST .../input`, see
//!   [`crate::app_window::person_input`]): they edit in it too;
//! * `frame` `{jpeg, w, h}`: a picture of the window (Chrome's screencast,
//!   only while someone watches, at most [`FRAMES_PER_SECOND`]);
//! * `pointer` `{x, y, action, toX?, toY?}`: where RAST AI pointed, clicked,
//!   dragged, scrolled or typed (the screencast shows no mouse pointer).
//!
//! A stream opened before the window starts (or after it closed) waits for
//! it: what happens in that chat's window of that app reaches it.

use std::{
    collections::HashMap,
    convert::Infallible,
    sync::{
        atomic::{AtomicI64, AtomicUsize, Ordering},
        Arc, LazyLock, Mutex,
    },
    time::Duration,
};

use axum::response::sse::{Event as SseEvent, KeepAlive, Sse};
use futures::{Stream, StreamExt};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tokio::sync::broadcast;
use tokio_stream::wrappers::{errors::BroadcastStreamRecvError, BroadcastStream};

/// A chat's window of an app: (conversation id, app id).
pub type Key = (String, String);

/// Pictures sent per second at most.
pub const FRAMES_PER_SECOND: u64 = 8;
/// ... and while the person clicks and types in the window.
pub const FRAMES_PER_SECOND_EDITING: u64 = 15;
/// How long a live entry stays after its window closed and nobody watches.
const KEEP_CLOSED_MS: i64 = 12 * 3600 * 1000;
/// Who works in the windows.
const BY: &str = "RAST AI";

#[derive(Clone, Debug)]
enum Event {
    Status(Arc<str>),
    Frame(Arc<str>),
    Pointer(Arc<str>),
}

/// Starts (`true`) or stops the window's pictures.
pub type Screen = Box<dyn Fn(bool) + Send + Sync>;

struct Live {
    tx: broadcast::Sender<Event>,
    app_name: Mutex<String>,
    status: Mutex<Value>,
    frame: Mutex<Option<Arc<str>>>,
    /// The file the window has open (or last saved).
    document: Mutex<Option<String>>,
    watchers: AtomicUsize,
    screen: Mutex<Option<Screen>>,
    /// When the entry last changed (for [`prune`]).
    touched: AtomicI64,
}

static LIVE: LazyLock<Mutex<HashMap<Key, Arc<Live>>>> = LazyLock::new(Default::default);

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

fn now() -> i64 {
    crate::db::now_ms()
}

fn entry(key: &Key) -> Arc<Live> {
    let mut map = lock(&LIVE);
    prune(&mut map);
    map.entry(key.clone())
        .or_insert_with(|| {
            let (tx, _) = broadcast::channel(64);
            Arc::new(Live {
                tx,
                app_name: Mutex::new(key.1.clone()),
                status: Mutex::new(Value::Null),
                frame: Mutex::new(None),
                document: Mutex::new(None),
                watchers: AtomicUsize::new(0),
                screen: Mutex::new(None),
                touched: AtomicI64::new(now()),
            })
        })
        .clone()
}

/// Entries of windows that closed long ago and that nobody watches go.
fn prune(map: &mut HashMap<Key, Arc<Live>>) {
    let at = now();
    map.retain(|_, live| {
        live.watchers.load(Ordering::Relaxed) > 0
            || lock(&live.screen).is_some()
            || at - live.touched.load(Ordering::Relaxed) < KEEP_CLOSED_MS
    });
}

fn existing(key: &Key) -> Option<Arc<Live>> {
    lock(&LIVE).get(key).cloned()
}

/// The live window's key on the person's desktop (1-48 plain characters).
pub fn desktop_key(key: &Key) -> String {
    let digest = Sha256::digest(format!("{}\n{}", key.0, key.1).as_bytes());
    format!("ai-{}", &hex::encode(digest)[..24])
}

/// The stream's address (`source` of the live window).
pub fn source(key: &Key) -> String {
    format!("/api/ai/live/{}/{}", key.0, key.1)
}

/// Where the live window sends the person's clicks and keys.
pub fn input_path(key: &Key) -> String {
    format!("{}/input", source(key))
}

/// Whether `id` may be part of a stream's address.
pub fn plain(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

/// The status event for `state`: `text` says what happens now.
fn status_value(key: &Key, live: &Live, state: &str, text: String) -> Value {
    let document = lock(&live.document).clone();
    let open = document.map(|path| {
        let name = path.rsplit('/').next().unwrap_or(&path).to_string();
        json!({"appId": key.1, "params": {"path": path}, "label": format!("Open {name}")})
    });
    let stop = (state == "working").then(|| format!("/api/ai/conversations/{}/stop", key.0));
    let input = (state != "closed").then(|| input_path(key));
    json!({
        "state": state,
        "text": text,
        "by": BY,
        "chat": {"appId": "agent", "params": {"conversationId": key.0}},
        "stop": stop,
        "open": open,
        "input": input,
    })
}

fn publish_status(key: &Key, live: &Live, state: &str, text: String) {
    let value = status_value(key, live, state, text);
    let raw: Arc<str> = value.to_string().into();
    *lock(&live.status) = value;
    live.touched.store(now(), Ordering::Relaxed);
    let _ = live.tx.send(Event::Status(raw));
}

/// The chat's window of the app started: `screen` starts and stops its
/// pictures (started now when someone watches already).
pub fn started(key: &Key, app_name: &str, screen: Screen) {
    let live = entry(key);
    *lock(&live.app_name) = app_name.to_string();
    if live.watchers.load(Ordering::Relaxed) > 0 {
        screen(true);
    }
    *lock(&live.screen) = Some(screen);
    publish_status(key, &live, "working", format!("{BY} opened {app_name}"));
}

/// The window has `path` open (or saved it there).
pub fn document(key: &Key, path: &str) {
    if let Some(live) = existing(key) {
        *lock(&live.document) = Some(path.to_string());
        let state = lock(&live.status)["state"]
            .as_str()
            .unwrap_or("working")
            .to_string();
        let text = lock(&live.status)["text"]
            .as_str()
            .unwrap_or("")
            .to_string();
        publish_status(key, &live, &state, text);
    }
}

/// The window saved `path`; it has `document` open (a copy, such as an
/// export, leaves the document as it was).
pub fn saved(key: &Key, path: &str, document: Option<&str>, by_person: bool) {
    if let Some(live) = existing(key) {
        if let Some(document) = document {
            *lock(&live.document) = Some(document.to_string());
        }
        let name = path.rsplit('/').next().unwrap_or(path);
        // A save of the person's (after RAST AI finished, too) keeps the
        // state as it was.
        let state = match lock(&live.status)["state"].as_str() {
            Some(state @ ("done" | "idle")) if by_person => state.to_string(),
            _ => "working".to_string(),
        };
        let text = if by_person {
            format!("You saved {name}")
        } else {
            format!("{BY} saved {name}")
        };
        publish_status(key, &live, &state, text);
    }
}

/// What a control method does, for the person: a line about `subject` (the
/// document, or the app when it has none), and where the pointer goes for
/// the methods of the mouse and keys.
pub fn describe(
    method: &str,
    params: &Value,
    app_name: &str,
    subject: &str,
) -> (String, Option<Value>) {
    let number = |name: &str| params[name].as_f64().filter(|v| v.is_finite());
    let at = number("x").zip(number("y"));
    let pointer = |action: &str| at.map(|(x, y)| json!({"x": x, "y": y, "action": action}));
    match method {
        "ui.click" => {
            let action = match (params["button"].as_str(), params["count"].as_u64()) {
                (Some("right"), _) => "right",
                (_, Some(n)) if n >= 2 => "double",
                _ => "click",
            };
            (format!("{BY} clicks in {subject}"), pointer(action))
        }
        "ui.move" => (
            format!("{BY} moves the pointer over {subject}"),
            pointer("move"),
        ),
        "ui.drag" => {
            let mut value = pointer("drag");
            if let (Some(v), Some((tx, ty))) = (value.as_mut(), number("toX").zip(number("toY"))) {
                v["toX"] = json!(tx);
                v["toY"] = json!(ty);
            }
            (format!("{BY} drags in {subject}"), value)
        }
        "ui.scroll" => (format!("{BY} scrolls through {subject}"), pointer("scroll")),
        "ui.text" => (
            format!("{BY} is typing in {subject}"),
            Some(json!({"x": 0, "y": 0, "action": "type"})),
        ),
        "ui.key" => {
            let key = params["key"].as_str().unwrap_or("a key");
            let with = ["cmd", "ctrl", "alt", "shift"]
                .iter()
                .filter(|m| params[**m] == true)
                .map(|m| if *m == "cmd" { "Ctrl" } else { *m })
                .map(|m| {
                    let mut c = m.chars();
                    c.next()
                        .map(|f| f.to_uppercase().collect::<String>() + c.as_str())
                        .unwrap_or_default()
                })
                .collect::<Vec<_>>();
            let keys = if with.is_empty() {
                key.to_string()
            } else {
                format!("{}+{key}", with.join("+"))
            };
            (
                format!("{BY} presses {keys} in {subject}"),
                Some(json!({"x": 0, "y": 0, "action": "key"})),
            )
        }
        "ui.screenshot" | "ui.inspect" | "ui.render" => (format!("{BY} looks at {subject}"), None),
        "document.inspect" => (format!("{BY} reads {subject}"), None),
        "engine.commands" => (format!("{BY} looks through {app_name}'s commands"), None),
        "engine.execute" => {
            let command = params["command"].as_str().unwrap_or("a command");
            (command_line(command, app_name, subject), None)
        }
        "app.open" => (format!("{BY} opens a file in {app_name}"), None),
        _ => (format!("{BY} works in {subject}"), None),
    }
}

/// What an app command does, in words (Craft apps' command ids, as
/// `group.name`), and its id for the rest.
fn command_line(command: &str, app_name: &str, subject: &str) -> String {
    let (group, name) = command.split_once('.').unwrap_or((command, ""));
    match (group, name) {
        ("file", "new") => format!("{BY} starts a new document in {app_name}"),
        ("file", n) if n.starts_with("save") => format!("{BY} saves {subject}"),
        ("file", n) if n.starts_with("export") || n.starts_with("print") => {
            format!("{BY} exports {subject}")
        }
        ("text", _) | ("edit", _) => format!("{BY} is writing in {subject}"),
        ("para", _) | ("format", _) | ("font", _) | ("styles", _) | ("style", _) => {
            format!("{BY} formats {subject}")
        }
        ("caret", _) | ("select", _) => format!("{BY} moves through {subject}"),
        ("insert", _) | ("table", _) => format!("{BY} adds to {subject}"),
        ("review", _) => format!("{BY} checks {subject}"),
        _ => format!("{BY} runs {command} in {subject}"),
    }
}

/// RAST AI runs `method` in the window now.
pub fn acting(key: &Key, method: &str, params: &Value) {
    let Some(live) = existing(key) else {
        return;
    };
    let app_name = lock(&live.app_name).clone();
    let subject = match lock(&live.document).as_deref() {
        Some(path) => path.rsplit('/').next().unwrap_or(path).to_string(),
        None => app_name.clone(),
    };
    let (text, pointer) = describe(method, params, &app_name, &subject);
    publish_status(key, &live, "working", text);
    if let Some(pointer) = pointer {
        let _ = live.tx.send(Event::Pointer(pointer.to_string().into()));
    }
}

/// A picture of the window (JPEG, base64), from its screencast.
pub fn frame(key: &Key, jpeg: &str, w: u32, h: u32) {
    if let Some(live) = existing(key) {
        let raw: Arc<str> = json!({"jpeg": jpeg, "w": w, "h": h}).to_string().into();
        *lock(&live.frame) = Some(raw.clone());
        let _ = live.tx.send(Event::Frame(raw));
    }
}

/// The chat's reply ended: its windows wait for more work.
pub fn reply_ended(conversation: &str) {
    let lives: Vec<(Key, Arc<Live>)> = lock(&LIVE)
        .iter()
        .filter(|((c, _), live)| c == conversation && lock(&live.screen).is_some())
        .map(|(k, l)| (k.clone(), l.clone()))
        .collect();
    for (key, live) in lives {
        let app_name = lock(&live.app_name).clone();
        let text = match lock(&live.document).as_deref() {
            Some(path) => format!(
                "{BY} finished · keep editing {} here, or open it in your {app_name}",
                path.rsplit('/').next().unwrap_or(path)
            ),
            None => format!("{BY} finished · keep working in {app_name} here"),
        };
        publish_status(&key, &live, "done", text);
    }
}

/// The window closed: what it showed last stays, with the file to open.
pub fn closed(key: &Key) {
    if let Some(live) = existing(key) {
        if let Some(screen) = lock(&live.screen).take() {
            screen(false);
        }
        let app_name = lock(&live.app_name).clone();
        publish_status(
            key,
            &live,
            "closed",
            format!(
                "{app_name} on the server closed · RAST AI opens it again when the chat needs it"
            ),
        );
    }
}

/// One watcher of a live entry: the pictures stop with the last.
struct Watching(Arc<Live>);

impl Drop for Watching {
    fn drop(&mut self) {
        if self.0.watchers.fetch_sub(1, Ordering::Relaxed) == 1 {
            if let Some(screen) = lock(&self.0.screen).as_ref() {
                screen(false);
            }
        }
    }
}

fn sse(event: &Event) -> SseEvent {
    match event {
        Event::Status(data) => SseEvent::default().event("status").data(data.as_ref()),
        Event::Frame(data) => SseEvent::default().event("frame").data(data.as_ref()),
        Event::Pointer(data) => SseEvent::default().event("pointer").data(data.as_ref()),
    }
}

/// The stream of the chat's window of the app: what it shows now, then what
/// happens in it.
pub fn stream(key: Key) -> Sse<impl Stream<Item = Result<SseEvent, Infallible>>> {
    let live = entry(&key);
    let receiver = live.tx.subscribe();
    let first = {
        let status = lock(&live.status).clone();
        let status = if status.is_null() {
            let app_name = lock(&live.app_name).clone();
            status_value(
                &key,
                &live,
                "closed",
                format!("{BY} shows {app_name} here when it works in it for this chat"),
            )
        } else {
            status
        };
        let mut events = vec![Event::Status(status.to_string().into())];
        if let Some(frame) = lock(&live.frame).clone() {
            events.push(Event::Frame(frame));
        }
        events
    };
    if live.watchers.fetch_add(1, Ordering::Relaxed) == 0 {
        if let Some(screen) = lock(&live.screen).as_ref() {
            screen(true);
        }
    }
    let watching = Arc::new(Watching(live));
    let later = BroadcastStream::new(receiver).filter_map(move |item| {
        // The watcher stays while the stream does.
        let _watching = watching.clone();
        async move {
            match item {
                Ok(event) => Some(Ok(sse(&event))),
                // A slow connection skips pictures; the next one shows all.
                Err(BroadcastStreamRecvError::Lagged(_)) => None,
            }
        }
    });
    let all = futures::stream::iter(first.into_iter().map(|e| Ok(sse(&e)))).chain(later);
    Sse::new(all).keep_alive(KeepAlive::new().interval(Duration::from_secs(15)))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn key(c: &str) -> Key {
        (c.to_string(), "wordcraft".to_string())
    }

    #[test]
    fn methods_say_what_they_do_and_where_the_pointer_goes() {
        let d = |method: &str, params: Value| describe(method, &params, "WordCraft", "Report.docx");
        let (text, pointer) = d("ui.click", json!({"x": 10, "y": 20, "count": 2}));
        assert_eq!(text, "RAST AI clicks in Report.docx");
        assert_eq!(
            pointer,
            Some(json!({"x": 10.0, "y": 20.0, "action": "double"}))
        );
        let (_, pointer) = d("ui.click", json!({"x": 1, "y": 2, "button": "right"}));
        assert_eq!(pointer.unwrap()["action"], "right");
        let (_, pointer) = d("ui.drag", json!({"x": 1, "y": 2, "toX": 30, "toY": 40}));
        assert_eq!(
            pointer,
            Some(json!({"x": 1.0, "y": 2.0, "action": "drag", "toX": 30.0, "toY": 40.0}))
        );
        let (text, pointer) = d("ui.key", json!({"key": "S", "cmd": true}));
        assert_eq!(text, "RAST AI presses Ctrl+S in Report.docx");
        assert_eq!(pointer.unwrap()["action"], "key");
        let (text, pointer) = d("engine.execute", json!({"command": "text.insert"}));
        assert_eq!(
            (text.as_str(), pointer),
            ("RAST AI is writing in Report.docx", None)
        );
        let line = |command: &str| d("engine.execute", json!({"command": command})).0;
        assert_eq!(
            line("file.new"),
            "RAST AI starts a new document in WordCraft"
        );
        assert_eq!(line("file.saveAs"), "RAST AI saves Report.docx");
        assert_eq!(line("para.heading2"), "RAST AI formats Report.docx");
        assert_eq!(line("review.wordCount"), "RAST AI checks Report.docx");
        assert_eq!(line("draw.shape"), "RAST AI runs draw.shape in Report.docx");
        assert_eq!(
            d("ui.screenshot", json!({})).0,
            "RAST AI looks at Report.docx"
        );
        assert_eq!(
            d("engine.commands", json!({})).0,
            "RAST AI looks through WordCraft's commands"
        );
        assert_eq!(d("ui.click", json!({})).1, None, "no point, no pointer");
    }

    #[test]
    fn a_live_entry_follows_its_window() {
        let k = key("live-test-1");
        let screens = Arc::new(Mutex::new(Vec::new()));
        let seen = screens.clone();
        started(&k, "WordCraft", Box::new(move |on| lock(&seen).push(on)));
        assert_eq!(lock(&entry(&k).status)["state"], "working");
        assert!(lock(&screens).is_empty(), "nobody watches yet");
        document(&k, "/Docs/Report.docx");
        acting(&k, "ui.text", &json!({"text": "hi"}));
        let status = lock(&entry(&k).status).clone();
        assert_eq!(status["text"], "RAST AI is typing in Report.docx");
        assert_eq!(
            status["stop"],
            format!("/api/ai/conversations/{}/stop", k.0)
        );
        assert_eq!(status["open"]["params"]["path"], "/Docs/Report.docx");
        assert_eq!(status["chat"]["params"]["conversationId"], k.0);
        assert_eq!(
            status["input"],
            format!("/api/ai/live/{}/wordcraft/input", k.0)
        );
        reply_ended(&k.0);
        let status = lock(&entry(&k).status).clone();
        assert_eq!(status["state"], "done");
        assert_eq!(
            status["text"],
            "RAST AI finished · keep editing Report.docx here, or open it in your WordCraft"
        );
        assert!(status["stop"].is_null(), "nothing to stop");
        saved(&k, "/Docs/Report.docx", Some("/Docs/Report.docx"), true);
        let status = lock(&entry(&k).status).clone();
        assert_eq!(
            (status["state"].as_str(), status["text"].as_str()),
            (Some("done"), Some("You saved Report.docx"))
        );
        closed(&k);
        assert_eq!(lock(&entry(&k).status)["state"], "closed");
        assert!(
            lock(&entry(&k).status)["input"].is_null(),
            "a closed window takes no input"
        );
        assert_eq!(*lock(&screens), vec![false]);
        assert!(desktop_key(&k).len() <= 48 && plain(&desktop_key(&k)));
        assert_eq!(source(&k), "/api/ai/live/live-test-1/wordcraft");
    }

    #[tokio::test]
    async fn watching_starts_and_stops_the_pictures() {
        let k = key("live-test-2");
        let screens = Arc::new(Mutex::new(Vec::new()));
        let seen = screens.clone();
        started(&k, "WordCraft", Box::new(move |on| lock(&seen).push(on)));
        frame(&k, "AAAA", 1440, 900);
        let stream = stream(k.clone());
        assert_eq!(*lock(&screens), vec![true]);
        drop(stream);
        assert_eq!(*lock(&screens), vec![true, false]);
        assert_eq!(entry(&k).watchers.load(Ordering::Relaxed), 0);
    }
}
