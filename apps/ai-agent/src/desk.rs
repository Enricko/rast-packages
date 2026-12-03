//! `use_app` and `open_app` in the person's own window of an app (RAST host
//! API 10): RAST AI works in the WordCraft on the person's desktop, the one
//! they watch and edit in, the way an agent drives a running app. RAST hands
//! each call to that window on one of the account's open desktop pages
//! ([`Host::desktop_request`](super::host::Host::desktop_request)); the page
//! and window that took the chat's first call keep its work.
//!
//! * Before each call RAST AI waits until the person paused their own clicks
//!   and keys in the window (`rast.pause`); the model hears when they worked
//!   in it, or put another document in front.
//! * What the app saves for RAST AI goes beside the open file (Home for a
//!   new one), as in its window on the server.
//! * With no page of the account open, the work goes on in the chat's
//!   window of the app on the server ([`super::app_window`]). When the
//!   person's page (or the app's window in it) closes in the middle of the
//!   work, the work goes on with the file as last saved, in a page of theirs
//!   still open or on the server: the model hears that it does again what it
//!   did since.
//! * A new document only that window had (never saved) RAST AI keeps a
//!   copy of after each call (WordCraft's Markdown, [`copy_method`]): the
//!   work goes on from it instead.
//! * When a page of theirs is open again, the work comes back to their
//!   window: the server window's document opens there, unsaved, and the
//!   server window closes ([`come_back`]), at the next call or, between
//!   calls, within seconds ([`watch`]).

use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, LazyLock, Mutex},
    time::Duration,
};

use base64::Engine as _;
use serde_json::{json, Value};

use super::app_window::{self, DocumentCopy};
use super::host::{Agent, DesktopRequest, HostApp};
use super::tools::{Available, Output};
use super::use_app;
use crate::auth::AuthUser;

/// How long one call in the person's window may take…
const CALL_WAIT: Duration = Duration::from_secs(120);
/// …and more for each further method of a series…
const STEP_WAIT: Duration = Duration::from_secs(45);
/// …at most.
const MAX_WAIT: Duration = Duration::from_secs(30 * 60);
/// How long opening a document there may take (the app may still start).
const OPEN_WAIT: Duration = Duration::from_secs(180);
/// How often a chat's work on the server looks for the person's page.
const WATCH_EVERY: Duration = Duration::from_secs(5);
/// Tries to bring the work back before the server keeps it.
const WATCH_TRIES: u32 = 3;
/// The largest document that moves to the person's window.
const MAX_MOVE: usize = 32 * 1024 * 1024;
/// How long the person's window may take for a copy of a new document.
const COPY_WAIT: Duration = Duration::from_secs(30);

type Key = (String, String);

/// Where a chat's work in an app is on the person's desktop.
#[derive(Debug, Clone, Default)]
struct Place {
    page: Option<String>,
    window: Option<String>,
    /// The document's file (None: a new document), as last known.
    path: Option<String>,
    /// The document in front of the app after the last call: its id and title.
    front: Option<(Value, String)>,
}

static PLACES: LazyLock<Mutex<HashMap<Key, Place>>> = LazyLock::new(Default::default);
/// One call or move at a time for a chat's work in an app.
static TURNS: LazyLock<Mutex<HashMap<Key, Arc<tokio::sync::Mutex<()>>>>> =
    LazyLock::new(Default::default);
/// What the model hears at its next call (the work moved between calls).
static NOTES: LazyLock<Mutex<HashMap<Key, String>>> = LazyLock::new(Default::default);
/// Chats whose work on the server looks for the person's page.
static WATCHING: LazyLock<Mutex<HashSet<Key>>> = LazyLock::new(Default::default);
/// The copy of a chat's new document in the person's window, as of its
/// last call.
static COPIES: LazyLock<Mutex<HashMap<Key, DocumentCopy>>> = LazyLock::new(Default::default);

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

fn key(conversation: &str, app_id: &str) -> Key {
    (conversation.to_string(), app_id.to_string())
}

fn turn(key: &Key) -> Arc<tokio::sync::Mutex<()>> {
    lock(&TURNS).entry(key.clone()).or_default().clone()
}

/// Whether RAST AI works in the person's own window of `app`: a web page
/// app that answers commands (the Craft apps). RAST's own windows work on
/// the server.
pub fn in_person(app: &HostApp) -> bool {
    app.commands && app.window != "desktop"
}

/// The page the chat's work is in now, if it is in the person's window.
fn page_of(key: &Key) -> Option<String> {
    lock(&PLACES).get(key).and_then(|p| p.page.clone())
}

/// The document the chat's work has open in the person's window (for the
/// chat's cards).
pub fn document(conversation: &str, app_id: &str) -> Option<String> {
    lock(&PLACES)
        .get(&key(conversation, app_id))
        .filter(|p| p.page.is_some())
        .and_then(|p| p.path.clone())
}

/// Whether the chat's work in the app is in the person's own window now.
pub fn placed(conversation: &str, app_id: &str) -> bool {
    page_of(&key(conversation, app_id)).is_some()
}

/// Forget a chat (it was deleted).
pub fn forget(conversation: &str) {
    lock(&PLACES).retain(|(c, _), _| c != conversation);
    lock(&NOTES).retain(|(c, _), _| c != conversation);
    lock(&COPIES).retain(|(c, _), _| c != conversation);
}

/// The app's method to the end of the document, where the work goes on
/// after the document moved (WordCraft's `caret.docEnd`).
fn to_end(app: &HostApp) -> Option<(&'static str, Value)> {
    (app.id == "wordcraft").then(|| ("engine.execute", json!({"command": "caret.docEnd"})))
}

/// How the app makes a copy of a new document that leaves the document as
/// it is (`rast.copy`), titled `title`: WordCraft's Save As .md writes a
/// copy (the document stays unsaved and untitled), and its .docx is the
/// file the document takes again from it. None: the app has none.
fn copy_method(app: &HostApp, title: &str) -> Option<(Value, String)> {
    if app.id != "wordcraft" {
        return None;
    }
    let stem: String = title
        .chars()
        .filter(|c| {
            !matches!(
                c,
                '/' | '\\' | '\0' | ':' | '*' | '?' | '"' | '<' | '>' | '|'
            )
        })
        .take(80)
        .collect();
    let stem = match stem.trim() {
        "" => "Document",
        stem => stem,
    };
    Some((
        json!({
            "method": "engine.execute",
            "params": {"command": "file.saveAs", "params": {"path": format!("{stem}.md")}},
        }),
        format!("{stem}.docx"),
    ))
}

/// Keep a copy of the chat's new document in the person's window (one only
/// that window has); forget it once the document is a file.
async fn keep_copy(state: &Agent, user: &AuthUser, app: &HostApp, key: &Key, front: &Value) {
    let place = lock(&PLACES).get(key).cloned().unwrap_or_default();
    // `dirty` is also a document handed over unsaved (the app takes it as saved).
    let unsaved = front["dirty"] == true || front["active"]["dirty"] == true;
    if place.path.is_some() || !unsaved {
        if place.path.is_some() {
            lock(&COPIES).remove(key);
        }
        return;
    }
    let title = front["active"]["title"].as_str().unwrap_or("");
    let Some((params, file)) = copy_method(app, title) else {
        return;
    };
    let Answer::Done { result, .. } =
        ask(state, user, app, &place, "rast.copy", params, COPY_WAIT).await
    else {
        return;
    };
    let bytes = result["bytes"]
        .as_str()
        .and_then(|data| base64::engine::general_purpose::STANDARD.decode(data).ok())
        .filter(|bytes| !bytes.is_empty());
    if let Some(bytes) = bytes {
        let name = result["name"].as_str().unwrap_or("Document.md").to_string();
        lock(&COPIES).insert(key.clone(), DocumentCopy { name, bytes, file });
    }
}

fn take_note(key: &Key) -> String {
    lock(&NOTES).remove(key).unwrap_or_default()
}

/// RAST's answer to a request, read.
#[derive(Debug)]
enum Answer {
    Done {
        result: Value,
        page: Option<String>,
        window: Option<String>,
    },
    /// No page of the account took it.
    NoPage,
    /// The page, or the app's window in it, closed.
    Gone,
    Failed(String),
}

fn read_answer(answer: Value) -> Answer {
    let text = |key: &str| answer[key].as_str().map(str::to_string);
    if answer["ok"] == true {
        return Answer::Done {
            result: answer["result"].clone(),
            page: text("page"),
            window: text("window"),
        };
    }
    match answer["code"].as_str() {
        Some("no_page") => Answer::NoPage,
        Some("page_gone" | "window_closed") => Answer::Gone,
        _ => Answer::Failed(text("error").unwrap_or_else(|| "the app could not do it".into())),
    }
}

/// One request to the person's window of `app`, where the chat's work is
/// (anywhere the account has a page, when it is nowhere yet).
async fn ask(
    state: &Agent,
    user: &AuthUser,
    app: &HostApp,
    place: &Place,
    method: &str,
    params: Value,
    wait: Duration,
) -> Answer {
    let request = DesktopRequest {
        app: &app.id,
        method,
        params,
        page: place.page.as_deref(),
        window: place.window.as_deref(),
        wait,
    };
    let mut answer = state.host.desktop_request(user.id, &request).await;
    if answer.is_err() {
        // RAST may be starting again (an update): once more in a moment.
        tokio::time::sleep(Duration::from_secs(3)).await;
        answer = state.host.desktop_request(user.id, &request).await;
    }
    match answer {
        Ok(answer) => read_answer(answer),
        Err(error) => Answer::Failed(error),
    }
}

/// `use_app` of a chat (None: not one for the person's window, see
/// [`in_person`]; RAST before host API 10).
pub async fn use_app(
    state: &Agent,
    user: &AuthUser,
    available: &Available,
    conversation: &str,
    input: &Value,
) -> Option<Result<Output, String>> {
    if !state.host.person_windows() {
        return None;
    }
    let (app, methods, batch) = match use_app::check(available, input) {
        Ok(checked) => checked,
        Err(error) => return Some(Err(error)),
    };
    if !in_person(app) {
        return None;
    }
    if let Some((method, _)) = methods.iter().find(|(m, _)| m.starts_with("rast.")) {
        return Some(Err(format!(
            "{method} is the window's own method: use the app's methods"
        )));
    }
    let key = key(conversation, &app.id);
    let turn = turn(&key);
    let _turn = turn.lock().await;
    let mut notes = take_note(&key);
    if page_of(&key).is_none() {
        if state.host.desktop_pages(user.id).await == 0 {
            // Nobody is there: on the server, until a page of theirs opens.
            return Some(on_server(state, user, available, conversation, app, input, &notes).await);
        }
        if app_window::has_window(conversation, &app.id) {
            match come_back(state, user, conversation, app).await {
                Ok(note) => notes.push_str(&note),
                Err(_) => {
                    return Some(
                        on_server(state, user, available, conversation, app, input, &notes).await,
                    )
                }
            }
        }
    }
    let place = lock(&PLACES).get(&key).cloned().unwrap_or_default();
    let had_page = place.page.is_some();
    // The series as the window runs it: a new document's start screen goes.
    let mut calls = Vec::new();
    let mut shown = Vec::new();
    for (method, params) in &methods {
        shown.push(calls.len());
        calls.push(json!({"method": method, "params": params}));
        if app_window::leaves_start_screen(method, params) {
            calls.push(json!({"method": "ui.key", "params": {"key": "Escape"}}));
        }
    }
    let wait = (CALL_WAIT + STEP_WAIT * (methods.len() as u32).saturating_sub(1)).min(MAX_WAIT);
    let params = json!({
        "before": {"method": "rast.pause", "params": {}},
        "calls": calls,
        "after": {"method": "rast.state", "params": {}},
    });
    let (result, page, window) = match ask(state, user, app, &place, "rast.batch", params, wait)
        .await
    {
        Answer::Done {
            result,
            page,
            window,
        } => (result, page, window),
        Answer::NoPage if !had_page => {
            return Some(on_server(state, user, available, conversation, app, input, &notes).await)
        }
        Answer::NoPage | Answer::Gone => {
            let note = went_away(state, user, conversation, app, place.path.as_deref()).await;
            return Some(Err(format!("{notes}{note}")));
        }
        Answer::Failed(error) => return Some(Err(format!("{notes}{}: {error}", app.name))),
    };
    // Where it is, and what happened there since the last call.
    let before = &result["before"];
    if before["ok"] != true {
        let error = before["error"].as_str().unwrap_or("it did not answer");
        if before["code"] == "window_closed" {
            let note = went_away(state, user, conversation, app, place.path.as_deref()).await;
            return Some(Err(format!("{notes}{note}")));
        }
        return Some(Err(format!("{notes}{}: {error}", app.name)));
    }
    let worked = before["result"]["worked"].as_u64().unwrap_or(0);
    if worked > 0 && had_page {
        notes.push_str(&format!(
            "The person worked in {} since your last step ({worked} clicks or keys in their window): what you saw may have changed; look again (document.inspect or ui.screenshot) before you change their work, and keep what they wrote.\n",
            app.name
        ));
    }
    let front_before = front_of(&before["result"]);
    if let (Some((id, title)), Some((was_id, was_title))) = (&front_before, &place.front) {
        if id != was_id {
            notes.push_str(&format!(
                "{} has another document in front now: {title} (yours was {was_title}; the person put it there). Work in yours again unless they asked otherwise (ui.inspect lists the open documents).\n",
                app.name
            ));
        }
    }
    let after = &result["after"]["result"];
    for saved in after["saved"].as_array().into_iter().flatten() {
        if let Some(path) = saved.as_str() {
            notes.push_str(&format!("Saved {path} to the person's files.\n"));
        }
    }
    {
        let mut places = lock(&PLACES);
        let entry = places.entry(key.clone()).or_default();
        entry.page = page.or(entry.page.take());
        entry.window = window.or(entry.window.take());
        if let Some(path) = after["path"].as_str() {
            entry.path = Some(path.to_string());
        }
        entry.front = front_of(after).or(front_before);
    }
    keep_copy(state, user, app, &key, after).await;
    if !had_page {
        notes.push_str(&format!(
            "This works in the person's own {} window on their desktop: they see each step and can edit in it too.\n",
            app.name
        ));
    }
    // The model's own methods' answers.
    let ran = result["batch"].as_array().cloned().unwrap_or_default();
    let answers: Vec<Value> = shown
        .iter()
        .filter_map(|&at| ran.get(at).cloned())
        .collect();
    let answer = if batch {
        json!({ "batch": answers })
    } else {
        match answers.into_iter().next() {
            Some(one) if one["ok"] == true => one["result"].clone(),
            Some(one) => {
                let error = one["error"].as_str().unwrap_or("the app could not do it");
                return Some(Err(format!("{notes}{}: {error}", app.name)));
            }
            None => return Some(Err(format!("{notes}{}: the call did not run", app.name))),
        }
    };
    Some(
        match use_app::shape(state, user, conversation, app, &methods, batch, answer).await {
            Ok(mut output) => {
                output.text = format!("{notes}{}", output.text);
                Ok(output)
            }
            Err(error) => Err(format!("{notes}{error}")),
        },
    )
}

/// The document in front of the app, as the window says: its id and title.
fn front_of(state: &Value) -> Option<(Value, String)> {
    let active = &state["active"];
    if !active.is_object() {
        return None;
    }
    Some((
        active["id"].clone(),
        active["title"].as_str().unwrap_or("").to_string(),
    ))
}

/// The call in the chat's window of the app on the server, which then looks
/// for the person's page ([`watch`]).
async fn on_server(
    state: &Agent,
    user: &AuthUser,
    available: &Available,
    conversation: &str,
    app: &HostApp,
    input: &Value,
    notes: &str,
) -> Result<Output, String> {
    let answer = app_window::use_app(state, user, available, conversation, input).await;
    watch(state, user, conversation, app);
    match answer {
        Ok(mut output) => {
            output.text = format!("{notes}{}", output.text);
            Ok(output)
        }
        Err(error) => Err(format!("{notes}{error}")),
    }
}

/// The person's page, or the app's window in it, closed with the chat's
/// work: it goes on with the file as last saved, in a page of theirs still
/// open or on the server. What the model hears (the call did not run).
async fn went_away(
    state: &Agent,
    user: &AuthUser,
    conversation: &str,
    app: &HostApp,
    path: Option<&str>,
) -> String {
    let key = key(conversation, &app.id);
    lock(&PLACES).remove(&key);
    let copy = match path {
        Some(_) => None,
        None => lock(&COPIES).get(&key).cloned(),
    };
    let what = match (path, &copy) {
        (Some(path), _) => format!("{path} as last saved"),
        (None, Some(_)) => "your new document as it was at your last step, the cursor at its end (from a copy of its text, headings and lists; pictures and set fonts may need doing again)".to_string(),
        (None, None) => "no document of yours (it was new and not saved)".to_string(),
    };
    let redo = if copy.is_some() {
        "Look (document.inspect) and do again what is missing."
    } else {
        "What you did since it was last saved was only in that window: look (document.inspect) and do it again."
    };
    // A page of theirs is still open (another, or the same one loaded again).
    if state.host.desktop_pages(user.id).await > 0 {
        let place = Place::default();
        let (method, params) = match (path, &copy) {
            (Some(path), _) => (
                "rast.openFile",
                json!({"path": path, "holder": conversation}),
            ),
            (None, Some(copy)) => (
                "rast.open",
                json!({
                    "name": copy.name,
                    "bytes": base64::engine::general_purpose::STANDARD.encode(&copy.bytes),
                    "unsaved": true,
                    "holder": conversation,
                }),
            ),
            (None, None) => ("rast.state", json!({})),
        };
        if let Answer::Done {
            result,
            page,
            window,
        } = ask(state, user, app, &place, method, params, OPEN_WAIT).await
        {
            if let Some(copy) = &copy {
                // The document takes its own format again (the file stays
                // out of the person's files).
                let place = Place {
                    page: page.clone(),
                    window: window.clone(),
                    ..Place::default()
                };
                let again = json!({
                    "method": "engine.execute",
                    "params": {"command": "file.saveAs", "params": {"path": copy.file}},
                });
                let _ = ask(state, user, app, &place, "rast.copy", again, COPY_WAIT).await;
                if let Some((method, params)) = to_end(app) {
                    let _ = ask(state, user, app, &place, method, params, CALL_WAIT).await;
                }
            }
            lock(&PLACES).insert(
                key,
                Place {
                    page,
                    window,
                    path: path.map(str::to_string),
                    front: front_of(&result),
                },
            );
            return format!(
                "This call did not run: the person's {name} window closed (or their page loaded again). {name} is open on their desktop again with {what}. {redo}",
                name = app.name
            );
        }
    }
    match app_window::take_over(state, user, conversation, app, path, copy.as_ref()).await {
        Ok(()) => {
            watch(state, user, conversation, app);
            format!(
                "This call did not run: the person's {name} window closed with their page (their browser). The work goes on in {name}'s window on the server, which has {what}; it comes back to their window when they open RAST again. {redo}",
                name = app.name
            )
        }
        Err(error) => format!(
            "This call did not run: the person's {} window closed with their page, and its window on the server did not start: {error}",
            app.name
        ),
    }
}

/// The chat's work on the server comes to the person's own window: its
/// document opens there (unsaved, as it was) and the server's window
/// closes. What the model hears.
async fn come_back(
    state: &Agent,
    user: &AuthUser,
    conversation: &str,
    app: &HostApp,
) -> Result<String, String> {
    let handover = match app_window::hand_over(conversation, &app.id).await {
        Some(Ok(handover)) => handover,
        Some(Err(error)) => return Err(error),
        None => return Err(format!("{}'s window on the server is working", app.name)),
    };
    let holder = conversation;
    let (method, params, what) = match (&handover.bytes, &handover.path) {
        (Some(bytes), _) if bytes.len() > MAX_MOVE => {
            return Err("the document is larger than 32 MB".into())
        }
        (Some(bytes), path) => (
            "rast.open",
            json!({
                "name": handover.name,
                "bytes": base64::engine::general_purpose::STANDARD.encode(bytes),
                "path": path,
                "unsaved": true,
                "holder": holder,
            }),
            format!(
                "your document as it was ({}, not saved yet{})",
                handover.name,
                if to_end(app).is_some() {
                    "; the cursor at its end"
                } else {
                    ""
                }
            ),
        ),
        (None, Some(path)) => (
            "rast.openFile",
            json!({"path": path, "holder": holder}),
            format!("{path} as saved"),
        ),
        (None, None) => (
            "rast.state",
            json!({}),
            "no document of yours yet".to_string(),
        ),
    };
    let answer = ask(
        state,
        user,
        app,
        &Place::default(),
        method,
        params,
        OPEN_WAIT,
    )
    .await;
    let Answer::Done {
        result,
        page,
        window,
    } = answer
    else {
        return Err(format!(
            "{}'s window on their desktop did not take it",
            app.name
        ));
    };
    lock(&PLACES).insert(
        key(conversation, &app.id),
        Place {
            page,
            window,
            path: handover.path.clone(),
            front: front_of(&result),
        },
    );
    app_window::close_app(conversation, &app.id).await;
    lock(&COPIES).remove(&key(conversation, &app.id));
    if handover.bytes.is_some() {
        let place = lock(&PLACES)
            .get(&key(conversation, &app.id))
            .cloned()
            .unwrap_or_default();
        if let Some((method, params)) = to_end(app) {
            let _ = ask(state, user, app, &place, method, params, CALL_WAIT).await;
        }
    }
    if handover.path.is_none() {
        keep_copy(state, user, app, &key(conversation, &app.id), &result).await;
    }
    Ok(format!(
        "The work in {name} moved to the person's own {name} window on their desktop (their RAST is open again): it has {what}. It goes on there; they see each step and can edit in it too.\n",
        name = app.name
    ))
}

/// While the chat's work is in its window of the app on the server, look
/// for a page of the person's every few seconds, and bring the work back to
/// their window between calls.
fn watch(state: &Agent, user: &AuthUser, conversation: &str, app: &HostApp) {
    let key = key(conversation, &app.id);
    if !lock(&WATCHING).insert(key.clone()) {
        return;
    }
    let (state, user, app) = (state.clone(), user.clone(), app.clone());
    let conversation = conversation.to_string();
    tokio::spawn(async move {
        let mut tries = 0;
        loop {
            tokio::time::sleep(WATCH_EVERY).await;
            if !app_window::has_window(&conversation, &app.id) || page_of(&key).is_some() {
                break;
            }
            if state.host.desktop_pages(user.id).await == 0 {
                continue;
            }
            // A call runs: it brings the work back itself.
            let turn = turn(&key);
            let Ok(_turn) = turn.try_lock() else {
                continue;
            };
            match come_back(&state, &user, &conversation, &app).await {
                Ok(note) => {
                    lock(&NOTES).entry(key.clone()).or_default().push_str(&note);
                    break;
                }
                Err(error) => {
                    tries += 1;
                    tracing::warn!(%error, app = %app.id, "the work did not move to the person's window");
                    if tries >= WATCH_TRIES {
                        break;
                    }
                }
            }
        }
        lock(&WATCHING).remove(&key);
    });
}

/// `open_app` of an app the person's window works in (None: not one, see
/// [`use_app`]).
pub async fn open(
    state: &Agent,
    user: &AuthUser,
    conversation: &str,
    app: &HostApp,
    path: Option<&str>,
) -> Option<Result<String, String>> {
    if !state.host.person_windows() || !in_person(app) {
        return None;
    }
    let key = key(conversation, &app.id);
    let turn = turn(&key);
    let _turn = turn.lock().await;
    let mut notes = take_note(&key);
    if page_of(&key).is_none() {
        if state.host.desktop_pages(user.id).await == 0 {
            let answer = app_window::open(state, user, conversation, app, path).await;
            watch(state, user, conversation, app);
            return Some(answer.map(|text| format!("{notes}{text}")));
        }
        if app_window::has_window(conversation, &app.id) {
            if let Ok(note) = come_back(state, user, conversation, app).await {
                notes.push_str(&note);
            }
        }
    }
    let (method, params) = match path {
        Some(path) => (
            "rast.openFile",
            json!({"path": path, "holder": conversation}),
        ),
        None => ("rast.state", json!({})),
    };
    for attempt in 0..2 {
        let place = lock(&PLACES).get(&key).cloned().unwrap_or_default();
        let had_page = place.page.is_some();
        match ask(state, user, app, &place, method, params.clone(), OPEN_WAIT).await {
            Answer::Done {
                result,
                page,
                window,
            } => {
                let open = result["path"].as_str().map(str::to_string);
                lock(&PLACES).insert(
                    key.clone(),
                    Place {
                        page,
                        window,
                        path: open.clone().or(path.map(str::to_string)),
                        front: front_of(&result),
                    },
                );
                let what = match (path, open) {
                    (Some(path), _) => format!("has {path} open"),
                    (None, Some(open)) => format!("is open with {open}"),
                    (None, None) => "is open".to_string(),
                };
                return Some(Ok(format!(
                    "{notes}{name} {what} in the person's own {name} window on their desktop: work in it with use_app (they see each step and can edit in it too; your next step waits until they pause). Run its save command to write the file back (Save As and exports go beside the open file, Home for a new one).",
                    name = app.name
                )));
            }
            Answer::NoPage if !had_page => {
                let answer = app_window::open(state, user, conversation, app, path).await;
                watch(state, user, conversation, app);
                return Some(answer.map(|text| format!("{notes}{text}")));
            }
            Answer::NoPage | Answer::Gone if attempt == 0 => {
                // Its page or window closed: anywhere the account has one.
                lock(&PLACES).remove(&key);
            }
            Answer::NoPage | Answer::Gone => break,
            Answer::Failed(error) => return Some(Err(format!("{notes}{}: {error}", app.name))),
        }
    }
    let answer = app_window::open(state, user, conversation, app, path).await;
    watch(state, user, conversation, app);
    Some(answer.map(|text| format!("{notes}{text}")))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn app(window: &str, commands: bool) -> HostApp {
        HostApp {
            id: "wordcraft".into(),
            name: "WordCraft".into(),
            description: String::new(),
            opens: vec![".docx".into()],
            commands,
            window: window.into(),
        }
    }

    #[test]
    fn web_apps_with_commands_work_in_the_persons_window() {
        assert!(in_person(&app("web", true)));
        assert!(in_person(&app("", true)));
        assert!(!in_person(&app("desktop", true)));
        assert!(!in_person(&app("web", false)));
    }

    #[test]
    fn rasts_answers_are_read() {
        match read_answer(json!({"ok": true, "result": {"a": 1}, "page": "p-1", "window": "w-1"})) {
            Answer::Done {
                result,
                page,
                window,
            } => {
                assert_eq!(result, json!({"a": 1}));
                assert_eq!(page.as_deref(), Some("p-1"));
                assert_eq!(window.as_deref(), Some("w-1"));
            }
            other => panic!("{other:?}"),
        }
        assert!(matches!(
            read_answer(json!({"ok": false, "code": "no_page"})),
            Answer::NoPage
        ));
        assert!(matches!(
            read_answer(json!({"ok": false, "code": "page_gone"})),
            Answer::Gone
        ));
        assert!(matches!(
            read_answer(json!({"ok": false, "code": "window_closed"})),
            Answer::Gone
        ));
        match read_answer(json!({"ok": false, "code": "timeout", "error": "slow"})) {
            Answer::Failed(error) => assert_eq!(error, "slow"),
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn wordcraft_copies_a_new_document_as_markdown() {
        let (params, file) = copy_method(&app("web", true), "Plan: Q3/Q4?").unwrap();
        assert_eq!(params["method"], "engine.execute");
        assert_eq!(params["params"]["command"], "file.saveAs");
        assert_eq!(params["params"]["params"]["path"], "Plan Q3Q4.md");
        assert_eq!(file, "Plan Q3Q4.docx");
        let (params, file) = copy_method(&app("web", true), "  ").unwrap();
        assert_eq!(params["params"]["params"]["path"], "Document.md");
        assert_eq!(file, "Document.docx");
        let mut pdf = app("web", true);
        pdf.id = "pdfcraft".into();
        assert!(copy_method(&pdf, "Scan").is_none());
    }

    #[test]
    fn the_document_in_front_is_read() {
        let state = json!({"active": {"id": 3, "title": "Report", "dirty": true}});
        assert_eq!(front_of(&state), Some((json!(3), "Report".to_string())));
        assert_eq!(front_of(&json!({"active": null})), None);
    }

    #[test]
    fn a_chats_place_is_its_own() {
        let key = key("chat-desk-test", "wordcraft");
        lock(&PLACES).insert(
            key.clone(),
            Place {
                page: Some("p-1".into()),
                path: Some("/Docs/A.docx".into()),
                ..Place::default()
            },
        );
        assert!(placed("chat-desk-test", "wordcraft"));
        assert_eq!(
            document("chat-desk-test", "wordcraft").as_deref(),
            Some("/Docs/A.docx")
        );
        assert!(!placed("chat-desk-test", "pdfcraft"));
        forget("chat-desk-test");
        assert!(!placed("chat-desk-test", "wordcraft"));
    }
}
