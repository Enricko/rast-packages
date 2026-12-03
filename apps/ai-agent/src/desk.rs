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
//! * Chats take turns in the person's window of an app (one call of one chat
//!   at a time, [`DESKS`]), and each works in its own document: when another
//!   is in front (another chat's, or the person's), the chat's own comes to
//!   the front before its call ([`switch_method`]), and when the person
//!   closed it, it opens again from its checkpoint.
//! * What the app saves for RAST AI goes where the method said
//!   (`file.saveAs {path}`), else beside the open file (Home for a new one).
//! * The document goes on exactly as it was when the window goes away: after
//!   each call, and before one when the person worked in the window, RAST AI
//!   keeps a checkpoint of it ([`Checkpoint`]: the app's own Save of it, kept
//!   out of the person's files, and where the cursor was). When the person's
//!   page or the app's window in it closes (or the page loads again) during a
//!   call, the document opens from the checkpoint in a page of theirs still
//!   open, or in the chat's window of the app on the server
//!   ([`super::app_window`]) when their browser closed, the cursor where it
//!   was, and the call runs again there: the model reads its answer as if
//!   nothing happened (a call that clicks at points is not run again: the
//!   window's points may differ).
//! * With no page of the account open, the work goes on in that window on
//!   the server. When a page of theirs is open again, the work comes back to
//!   their window: the server window's document opens there, unsaved, the
//!   cursor where it was, and the server window closes ([`come_back`]), at
//!   the next call or, between calls, within seconds ([`watch`]).

use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, LazyLock, Mutex},
    time::Duration,
};

use base64::Engine as _;
use serde_json::{json, Value};

use super::app_window::{self, Resume};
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
/// How long a checkpoint may take.
const CHECKPOINT_WAIT: Duration = Duration::from_secs(30);
/// How long a page that went away may take to load again (a reload) before
/// the work goes on on the server.
const RELOAD_WAIT: Duration = Duration::from_secs(8);
/// How often a step cut short runs again.
const REPLAYS: u32 = 3;

type Key = (String, String);
/// A turn at a window: one at a time.
type Turn = Arc<tokio::sync::Mutex<()>>;

/// Where a chat's work in an app is on the person's desktop.
#[derive(Debug, Clone, Default)]
struct Place {
    page: Option<String>,
    window: Option<String>,
    /// The document's file (None: a new document), as last known.
    path: Option<String>,
    /// The document in front of the app after the last call: its id and title.
    front: Option<(Value, String)>,
    /// Calls done in this window.
    done: u64,
    /// The person worked in the window after the last checkpoint, and no
    /// checkpoint has it.
    unkept: bool,
}

/// The document as it was in the person's window between calls, to go on
/// from exactly.
#[derive(Debug, Clone)]
struct Checkpoint {
    /// The calls done in the window when it was kept ([`Place::done`]).
    done: u64,
    resume: Resume,
    /// Where the cursor was (the app's own selection).
    selection: Option<Value>,
}

static PLACES: LazyLock<Mutex<HashMap<Key, Place>>> = LazyLock::new(Default::default);
static CHECKPOINTS: LazyLock<Mutex<HashMap<Key, Checkpoint>>> = LazyLock::new(Default::default);
/// One call or move at a time for a chat's work in an app.
static TURNS: LazyLock<Mutex<HashMap<Key, Turn>>> = LazyLock::new(Default::default);
/// What the model hears at its next call (the work moved between calls).
static NOTES: LazyLock<Mutex<HashMap<Key, String>>> = LazyLock::new(Default::default);
/// Chats whose work on the server looks for the person's page.
static WATCHING: LazyLock<Mutex<HashSet<Key>>> = LazyLock::new(Default::default);
/// One chat's call at a time in a person's window of an app (an account's
/// id and the app's), so that two chats' calls go each into its own
/// document, whole.
static DESKS: LazyLock<Mutex<HashMap<(i64, String), Turn>>> = LazyLock::new(Default::default);

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

fn key(conversation: &str, app_id: &str) -> Key {
    (conversation.to_string(), app_id.to_string())
}

fn turn(key: &Key) -> Turn {
    lock(&TURNS).entry(key.clone()).or_default().clone()
}

/// The turn of the person's window of an app (taken after the chat's own).
fn desk(user_id: i64, app_id: &str) -> Turn {
    lock(&DESKS)
        .entry((user_id, app_id.to_string()))
        .or_default()
        .clone()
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
    lock(&CHECKPOINTS).retain(|(c, _), _| c != conversation);
    lock(&NOTES).retain(|(c, _), _| c != conversation);
}

fn take_note(key: &Key) -> String {
    lock(&NOTES).remove(key).unwrap_or_default()
}

/// The app's own Save of its document, for `rast.copy` (the window keeps
/// it out of the person's files): WordCraft's `file.save`, which keeps
/// everything the document has. None: the app keeps no checkpoints.
fn snapshot_method(app: &HostApp) -> Option<Value> {
    (app.id == "wordcraft").then(|| {
        json!({
            "method": "engine.execute",
            "params": {"command": "file.save"},
        })
    })
}

/// The app's method that puts one of its open documents (by the id its
/// `rast.state` gives) in front: WordCraft's `view.switchWindows`. None: the
/// app has one document, or RAST AI does not switch them.
fn switch_method(app: &HostApp, id: &Value) -> Option<Value> {
    (app.id == "wordcraft" && !id.is_null()).then(|| {
        json!({
            "method": "engine.execute",
            "params": {"command": "view.switchWindows", "params": {"id": id}},
        })
    })
}

/// Whether a call can run again in another window: one that clicks, drags
/// or scrolls at points of the window it was written for cannot.
fn replayable(methods: &[(String, Value)]) -> bool {
    methods.iter().all(|(method, _)| {
        !matches!(
            method.as_str(),
            "ui.click" | "ui.drag" | "ui.move" | "ui.scroll"
        )
    })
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

/// How a call in the person's window went.
enum Ran {
    /// The app's answer (a series': `{"batch": [...]}`), or the error of a
    /// single method.
    Done(Result<Value, String>),
    /// No page of the account took the chat's first call.
    NoPage,
    /// The page, or the app's window in it, went away.
    Gone,
    /// The chat's document (its title) is closed in the window: the person
    /// closed it.
    Closed(String),
    Failed(String),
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
    // Other chats' calls in the person's window wait for this one.
    let desk = desk(user.id, &app.id);
    let mut at_desk = Some(desk.lock().await);
    let mut notes = take_note(&key);
    let mut replays = 0;
    loop {
        if page_of(&key).is_none() {
            if state.host.desktop_pages(user.id).await == 0 {
                // Nobody is there: on the server, until a page of theirs opens.
                drop(at_desk.take());
                return Some(
                    on_server(state, user, available, conversation, app, input, &notes).await,
                );
            }
            if app_window::has_window(conversation, &app.id) {
                match come_back(state, user, conversation, app).await {
                    Ok(note) => notes.push_str(&note),
                    Err(_) => {
                        drop(at_desk.take());
                        return Some(
                            on_server(state, user, available, conversation, app, input, &notes)
                                .await,
                        );
                    }
                }
            }
        }
        match in_window(state, user, app, &key, &methods, batch, &mut notes).await {
            Ran::Done(Ok(answer)) => {
                return Some(
                    match use_app::shape(state, user, conversation, app, &methods, batch, answer)
                        .await
                    {
                        Ok(mut output) => {
                            output.text = format!("{notes}{}", output.text);
                            Ok(output)
                        }
                        Err(error) => Err(format!("{notes}{error}")),
                    },
                )
            }
            Ran::Done(Err(error)) => return Some(Err(format!("{notes}{}: {error}", app.name))),
            Ran::Failed(error) => return Some(Err(format!("{notes}{}: {error}", app.name))),
            Ran::NoPage => {
                drop(at_desk.take());
                return Some(
                    on_server(state, user, available, conversation, app, input, &notes).await,
                );
            }
            ran @ (Ran::Gone | Ran::Closed(_)) => {
                let replay = replays < REPLAYS && replayable(&methods);
                let closed = match ran {
                    Ran::Closed(title) => Some(title),
                    _ => None,
                };
                let recovered = recover(state, user, conversation, app, closed.as_deref()).await;
                let (note, on_the_server) = match recovered {
                    Recovered::InPage(note) => (note, false),
                    Recovered::OnServer(note) => (note, true),
                    Recovered::Lost(note) => return Some(Err(format!("{notes}{note}"))),
                };
                notes.push_str(&note);
                if !replay {
                    let why = if replays >= REPLAYS {
                        "their window went away during it again and again"
                    } else {
                        "it works at points of the window it was written for"
                    };
                    return Some(Err(format!(
                        "{notes}This call did not run ({why}): look (ui.screenshot or document.inspect) and do it again."
                    )));
                }
                replays += 1;
                if on_the_server {
                    notes.push_str("Your step ran there from the start.\n");
                    drop(at_desk.take());
                    return Some(
                        on_server(state, user, available, conversation, app, input, &notes).await,
                    );
                }
                notes.push_str("Your step ran there from the start.\n");
            }
        }
    }
}

/// One call in the person's window where the chat's work is: wait until the
/// person paused, keep a checkpoint when they worked in the window, run the
/// call, keep a checkpoint.
async fn in_window(
    state: &Agent,
    user: &AuthUser,
    app: &HostApp,
    key: &Key,
    methods: &[(String, Value)],
    batch: bool,
    notes: &mut String,
) -> Ran {
    let place = lock(&PLACES).get(key).cloned().unwrap_or_default();
    let had_page = place.page.is_some();
    // The person's own clicks and keys come first.
    let (paused, page, window) =
        match ask(state, user, app, &place, "rast.pause", json!({}), CALL_WAIT).await {
            Answer::Done {
                result,
                page,
                window,
            } => (result, page, window),
            Answer::NoPage if !had_page => return Ran::NoPage,
            Answer::NoPage | Answer::Gone => return Ran::Gone,
            Answer::Failed(error) => return Ran::Failed(error),
        };
    let place = {
        let mut places = lock(&PLACES);
        let entry = places.entry(key.clone()).or_default();
        entry.page = page.or(entry.page.take());
        entry.window = window.or(entry.window.take());
        entry.path = paused["path"].as_str().map(str::to_string);
        entry.clone()
    };
    let worked = paused["worked"].as_u64().unwrap_or(0);
    if worked > 0 && had_page {
        notes.push_str(&format!(
            "The person worked in {} since your last step ({worked} clicks or keys in their window): what you saw may have changed; look again (document.inspect or ui.screenshot) before you change their work, and keep what they wrote.\n",
            app.name
        ));
    }
    let mut paused = paused;
    let mut front_before = front_of(&paused);
    if let Some((mine, my_title)) = place.front.clone() {
        let other = front_before
            .as_ref()
            .map(|(id, title)| (id.clone(), title.clone()));
        if other.as_ref().map(|(id, _)| id) != Some(&mine) {
            match switch_method(app, &mine) {
                // Another chat's document is in front, or the person's, or
                // none: the chat's own comes to the front, and the call goes
                // into it.
                Some(switch) => {
                    let params = json!({
                        "calls": [switch],
                        "after": {"method": "rast.state", "params": {}},
                    });
                    let result = match ask(
                        state,
                        user,
                        app,
                        &place,
                        "rast.batch",
                        params,
                        CALL_WAIT,
                    )
                    .await
                    {
                        Answer::Done { result, .. } => result,
                        Answer::NoPage | Answer::Gone => return Ran::Gone,
                        Answer::Failed(error) => return Ran::Failed(error),
                    };
                    let switched = &result["batch"][0];
                    if switched["ok"] != true {
                        let error = switched["error"].as_str().unwrap_or("");
                        if error.contains("no open document") {
                            return Ran::Closed(my_title);
                        }
                        return Ran::Failed(format!(
                            "your document {my_title} did not come to the front: {error}"
                        ));
                    }
                    paused = result["after"]["result"].clone();
                    front_before = front_of(&paused);
                    if let (Some((_, title)), true) = (&other, worked > 0) {
                        notes.push_str(&format!(
                            "The person had {title} in front; your step went into your own document, {my_title}, as before (to work in theirs when they ask, put it in front: view.switchWindows with its id, from ui.inspect).\n"
                        ));
                    }
                }
                None => {
                    if let Some((_, title)) = &other {
                        notes.push_str(&format!(
                            "{} has another document in front now: {title} (yours was {my_title}; the person put it there). Work in yours again unless they asked otherwise (ui.inspect lists the open documents).\n",
                            app.name
                        ));
                    }
                }
            }
        }
    }
    // What the person changed is kept too, before the call changes more.
    let kept = lock(&CHECKPOINTS)
        .get(key)
        .is_some_and(|checkpoint| checkpoint.done == place.done);
    if worked > 0 || !kept {
        let kept = checkpoint(state, user, app, key, &paused).await;
        if worked > 0 && !kept {
            if let Some(place) = lock(&PLACES).get_mut(key) {
                place.unkept = true;
            }
        }
    }
    // The series as the window runs it: a new document's start screen goes.
    let mut calls = Vec::new();
    let mut shown = Vec::new();
    for (method, params) in methods {
        shown.push(calls.len());
        calls.push(json!({"method": method, "params": params}));
        if app_window::leaves_start_screen(method, params) {
            calls.push(json!({"method": "ui.key", "params": {"key": "Escape"}}));
        }
    }
    let wait = (CALL_WAIT + STEP_WAIT * (methods.len() as u32).saturating_sub(1)).min(MAX_WAIT);
    let params = json!({
        "calls": calls,
        "after": {"method": "rast.state", "params": {}},
    });
    let result = match ask(state, user, app, &place, "rast.batch", params, wait).await {
        Answer::Done { result, .. } => result,
        Answer::NoPage | Answer::Gone => return Ran::Gone,
        Answer::Failed(error) => return Ran::Failed(error),
    };
    let after = &result["after"]["result"];
    for saved in after["saved"].as_array().into_iter().flatten() {
        if let Some(path) = saved.as_str() {
            notes.push_str(&format!("Saved {path} to the person's files.\n"));
        }
    }
    {
        let mut places = lock(&PLACES);
        let entry = places.entry(key.clone()).or_default();
        entry.done += 1;
        if after.is_object() {
            entry.path = after["path"].as_str().map(str::to_string);
        }
        entry.front = front_of(after).or(front_before);
    }
    if after.is_object() && checkpoint(state, user, app, key, after).await {
        if let Some(place) = lock(&PLACES).get_mut(key) {
            place.unkept = false;
        }
    }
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
    if batch {
        return Ran::Done(Ok(json!({ "batch": answers })));
    }
    Ran::Done(match answers.into_iter().next() {
        Some(one) if one["ok"] == true => Ok(one["result"].clone()),
        Some(one) => Err(one["error"]
            .as_str()
            .unwrap_or("the app could not do it")
            .to_string()),
        None => Err("the call did not run".into()),
    })
}

/// Keep the chat's document as the window has it now (`window_state`, its
/// `rast.state`): its file when it is saved, a blank document as blank, the
/// app's own Save of it otherwise (kept out of the person's files), and
/// where the cursor is. Without one (false), a checkpoint kept before stays
/// (it lacks what changed since, and goes unused once a call ran after it).
async fn checkpoint(
    state: &Agent,
    user: &AuthUser,
    app: &HostApp,
    key: &Key,
    window_state: &Value,
) -> bool {
    let Some(snapshot) = snapshot_method(app) else {
        return true;
    };
    let Some(place) = lock(&PLACES).get(key).cloned() else {
        return false;
    };
    let keep = |resume: Resume, selection: Option<Value>| {
        lock(&CHECKPOINTS).insert(
            key.clone(),
            Checkpoint {
                done: place.done,
                resume,
                selection,
            },
        );
    };
    if !window_state["active"].is_object() {
        keep(Resume::Empty, None);
        return true;
    }
    let path = window_state["path"].as_str().map(str::to_string);
    // `dirty` is also a document handed over unsaved (the app takes it as saved).
    let unsaved = window_state["dirty"] == true || window_state["active"]["dirty"] == true;
    let inspect = json!({"method": "document.inspect", "params": {"text": false}});
    let copy = json!({"method": "rast.copy", "params": snapshot});
    let mut calls = vec![inspect];
    if unsaved {
        calls.push(copy.clone());
    }
    let batch = |calls: Vec<Value>| {
        ask(
            state,
            user,
            app,
            &place,
            "rast.batch",
            json!({ "calls": calls }),
            CHECKPOINT_WAIT,
        )
    };
    let Answer::Done { result, .. } = batch(calls).await else {
        return false;
    };
    let ran = result["batch"].as_array().cloned().unwrap_or_default();
    let Some(inspected) = ran.first().filter(|one| one["ok"] == true) else {
        // Its start screen, with no document open.
        if !unsaved && path.is_none() {
            keep(Resume::Empty, None);
            return true;
        }
        return false;
    };
    let selection = Some(inspected["result"]["selection"].clone()).filter(Value::is_object);
    let copied = match (unsaved, &path) {
        (false, Some(path)) => {
            keep(Resume::File(path.clone()), selection);
            return true;
        }
        (false, None) if blank(&inspected["result"]) => {
            // A Save would name it after its first line: a blank one stays blank.
            keep(Resume::Blank, selection);
            return true;
        }
        // A new document from a template: its own Save too.
        (false, None) => match batch(vec![copy]).await {
            Answer::Done { result, .. } => result["batch"][0].clone(),
            _ => return false,
        },
        (true, _) => ran.get(1).cloned().unwrap_or_default(),
    };
    if copied["ok"] != true {
        return false;
    }
    let Some(bytes) = base64::engine::general_purpose::STANDARD
        .decode(copied["result"]["bytes"].as_str().unwrap_or(""))
        .ok()
        .filter(|bytes| !bytes.is_empty())
    else {
        return false;
    };
    if unsaved && state.host.batch_conditions() {
        // The app takes its document as saved now: it has unsaved changes
        // again, its undo steps as they were.
        let _ = batch(still_unsaved()).await;
    }
    let name = app_window::clean_file_name(copied["result"]["name"].as_str().unwrap_or(""));
    keep(
        Resume::Copy {
            name: if name.is_empty() {
                "Document.docx".into()
            } else {
                name
            },
            bytes,
            path,
        },
        selection,
    );
    true
}

/// WordCraft's document has unsaved changes again after its Save made a
/// checkpoint: a property of the document changes (an undo step,
/// "Properties") and is undone, unless the person's own step came on top
/// meanwhile.
fn still_unsaved() -> Vec<Value> {
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or_default();
    vec![
        json!({"method": "engine.execute", "params": {
            "command": "file.properties",
            "params": {"custom": {"RAST AI checkpoint": stamp.to_string()}},
        }}),
        json!({"method": "engine.execute", "params": {"command": "edit.undoHistory"}}),
        json!({
            "method": "engine.execute",
            "params": {"command": "edit.undo"},
            "when": {"call": 1, "path": "undo.0", "equals": "Properties"},
        }),
    ]
}

/// Whether a document holds nothing yet (WordCraft's `document.inspect`:
/// one empty paragraph).
pub fn blank(inspected: &Value) -> bool {
    match inspected["blocks"].as_array() {
        Some(blocks) => {
            blocks.iter().all(|block| {
                block["len"].as_u64().unwrap_or(1) == 0 && block["type"] == "paragraph"
            }) && blocks.len() <= 1
        }
        None => false,
    }
}

/// After a document moved into the person's window (`place`): close
/// WordCraft's offer of missing fonts, close an older copy of the same file
/// it still had open (saved: its page reopened it), and put the cursor
/// where it was (`selection`, the app's own).
async fn settle(
    state: &Agent,
    user: &AuthUser,
    app: &HostApp,
    place: &Place,
    selection: Option<&Value>,
) {
    if app.id != "wordcraft" {
        return;
    }
    if let Answer::Done { result: ui, .. } =
        ask(state, user, app, place, "ui.inspect", json!({}), CALL_WAIT).await
    {
        if ui["dialog"]["dialog"] == "fontDownload" {
            let _ = ask(
                state,
                user,
                app,
                place,
                "ui.key",
                json!({"key": "Escape"}),
                CALL_WAIT,
            )
            .await;
        }
        let documents = ui["documents"].as_array().cloned().unwrap_or_default();
        if let Some(front) = documents.iter().find(|doc| doc["active"] == true) {
            for older in documents.iter().filter(|doc| {
                doc["active"] != true
                    && doc["dirty"] != true
                    && doc["path"].is_string()
                    && doc["path"] == front["path"]
            }) {
                let close = json!({"command": "file.closeDocument", "params": {"id": older["id"]}});
                let _ = ask(state, user, app, place, "engine.execute", close, CALL_WAIT).await;
            }
        }
    }
    if let Some(selection) = selection.filter(|s| s["anchor"].is_object()) {
        let range = json!({
            "command": "select.range",
            "params": {"anchor": selection["anchor"], "focus": selection["focus"]},
        });
        if let Answer::Done { .. } =
            ask(state, user, app, place, "engine.execute", range, CALL_WAIT).await
        {
            return;
        }
    }
    let end = json!({"command": "caret.docEnd"});
    let _ = ask(state, user, app, place, "engine.execute", end, CALL_WAIT).await;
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

/// Where the work went on after the person's window went away.
enum Recovered {
    /// In a page of theirs still open, the document exactly as it was.
    InPage(String),
    /// In the chat's window of the app on the server, the document exactly
    /// as it was.
    OnServer(String),
    /// Without the document as it was (what the model hears: the call did
    /// not run).
    Lost(String),
}

/// The person's page, or the app's window in it, went away during a call:
/// the document opens from the last checkpoint, in a page of theirs still
/// open (another, or the same one loaded again) or on the server.
///
/// `closed`: the page is there, and the person closed the chat's document
/// (its title) in the window.
async fn recover(
    state: &Agent,
    user: &AuthUser,
    conversation: &str,
    app: &HostApp,
    closed: Option<&str>,
) -> Recovered {
    let key = key(conversation, &app.id);
    let place = lock(&PLACES).remove(&key).unwrap_or_default();
    let kept = lock(&CHECKPOINTS)
        .get(&key)
        .filter(|checkpoint| checkpoint.done == place.done)
        .cloned();
    let Some(kept) = kept else {
        lock(&CHECKPOINTS).remove(&key);
        return Recovered::Lost(
            went_away(state, user, conversation, app, place.path.as_deref()).await,
        );
    };
    let name = &app.name;
    let lost = if place.unkept {
        " The person's own edits just before your step went with that page (it closed before RAST AI kept them): tell them, and look (document.inspect) before you go on."
    } else {
        ""
    };
    if page_open(state, user).await {
        if let Some(found) = resume_in_page(state, user, conversation, app, &kept).await {
            lock(&PLACES).insert(
                key.clone(),
                Place {
                    done: place.done,
                    ..found
                },
            );
            return Recovered::InPage(match closed {
                Some(title) => format!(
                    "The person closed your document {title} in {name} before your step: it is open there again exactly as it was, the cursor where it was. When they closed it to stop your work, they say so in the chat: ask them when unsure.\n"
                ),
                None => format!(
                    "The person's {name} window closed during your step (or their page loaded again): {name} is open on their desktop again with the document exactly as it was before the step, the cursor where it was.{lost}\n"
                ),
            });
        }
    }
    match app_window::take_over(
        state,
        user,
        conversation,
        app,
        &kept.resume,
        kept.selection.as_ref(),
    )
    .await
    {
        Ok(()) => {
            lock(&CHECKPOINTS).remove(&key);
            watch(state, user, conversation, app);
            Recovered::OnServer(format!(
                "The person's browser closed during your step: the work goes on in {name}'s window on the server with the document exactly as it was before the step, the cursor where it was (it comes back into their window when they open RAST again).{lost}\n"
            ))
        }
        Err(error) => Recovered::Lost(format!(
            "This call did not run: the person's {name} window closed, and its window on the server did not start: {error}"
        )),
    }
}

/// Whether a page of the person's is open, or opens again within moments
/// (they loaded it again).
async fn page_open(state: &Agent, user: &AuthUser) -> bool {
    let until = tokio::time::Instant::now() + RELOAD_WAIT;
    loop {
        if state.host.desktop_pages(user.id).await > 0 {
            return true;
        }
        if tokio::time::Instant::now() >= until {
            return false;
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
}

/// Open the document a checkpoint kept in a page of the person's (anywhere
/// the account has one), the cursor where it was: where it is then.
async fn resume_in_page(
    state: &Agent,
    user: &AuthUser,
    conversation: &str,
    app: &HostApp,
    kept: &Checkpoint,
) -> Option<Place> {
    let (method, params) = match &kept.resume {
        Resume::Empty => ("rast.state", json!({})),
        Resume::Blank => (
            "rast.batch",
            json!({
                "calls": [
                    {"method": "engine.execute", "params": {"command": "file.new", "params": {"template": "blank"}}},
                    {"method": "ui.key", "params": {"key": "Escape"}},
                ],
                "after": {"method": "rast.state", "params": {}},
            }),
        ),
        Resume::File(path) => (
            "rast.openFile",
            json!({"path": path, "holder": conversation}),
        ),
        Resume::Copy { name, bytes, path } => (
            "rast.open",
            json!({
                "name": name,
                "bytes": base64::engine::general_purpose::STANDARD.encode(bytes),
                "path": path,
                "unsaved": true,
                "holder": conversation,
            }),
        ),
    };
    let Answer::Done {
        result,
        page,
        window,
    } = ask(
        state,
        user,
        app,
        &Place::default(),
        method,
        params,
        OPEN_WAIT,
    )
    .await
    else {
        return None;
    };
    let result = if kept.resume == Resume::Blank {
        result["after"]["result"].clone()
    } else {
        result
    };
    let place = Place {
        page,
        window,
        path: result["path"].as_str().map(str::to_string),
        front: front_of(&result),
        ..Place::default()
    };
    if kept.resume != Resume::Empty {
        settle(state, user, app, &place, kept.selection.as_ref()).await;
    }
    Some(place)
}

/// The person's window went away and no checkpoint has the document as it
/// was: the work goes on with the file as last saved (or none), in a page of
/// theirs still open or on the server. What the model hears (the call did
/// not run).
async fn went_away(
    state: &Agent,
    user: &AuthUser,
    conversation: &str,
    app: &HostApp,
    path: Option<&str>,
) -> String {
    let key = key(conversation, &app.id);
    let name = &app.name;
    let what = match path {
        Some(path) => format!("{path} as last saved"),
        None => "no document of yours (it was new and not saved)".to_string(),
    };
    let redo = "What you did since it was last saved was only in that window: look (document.inspect) and do it again.";
    let resume = match path {
        Some(path) => Resume::File(path.to_string()),
        None => Resume::Empty,
    };
    let kept = Checkpoint {
        done: 0,
        resume: resume.clone(),
        selection: None,
    };
    if page_open(state, user).await {
        if let Some(found) = resume_in_page(state, user, conversation, app, &kept).await {
            lock(&PLACES).insert(key, found);
            return format!(
                "This call did not run: the person's {name} window closed (or their page loaded again). {name} is open on their desktop again with {what}. {redo}"
            );
        }
    }
    match app_window::take_over(state, user, conversation, app, &resume, None).await {
        Ok(()) => {
            watch(state, user, conversation, app);
            format!(
                "This call did not run: the person's {name} window closed with their page (their browser). The work goes on in {name}'s window on the server, which has {what}; it comes back to their window when they open RAST again. {redo}"
            )
        }
        Err(error) => format!(
            "This call did not run: the person's {name} window closed with their page, and its window on the server did not start: {error}"
        ),
    }
}

/// The chat's work on the server comes to the person's own window: its
/// document opens there (unsaved, as it was, the cursor where it was) and
/// the server's window closes. What the model hears.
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
    if handover
        .bytes
        .as_ref()
        .is_some_and(|bytes| bytes.len() > MAX_MOVE)
    {
        return Err("the document is larger than 32 MB".into());
    }
    let (resume, what) = match (&handover.bytes, &handover.path) {
        (Some(bytes), path) => (
            Resume::Copy {
                name: handover.name.clone(),
                bytes: bytes.clone(),
                path: path.clone(),
            },
            format!(
                "your document exactly as it was ({}, not saved yet), the cursor where it was",
                handover.name
            ),
        ),
        (None, Some(path)) => (Resume::File(path.clone()), format!("{path} as saved")),
        (None, None) if handover.blank => (Resume::Blank, "your new document (blank)".to_string()),
        (None, None) => (Resume::Empty, "no document of yours yet".to_string()),
    };
    let kept = Checkpoint {
        done: 0,
        resume,
        selection: handover.selection.clone(),
    };
    let Some(place) = resume_in_page(state, user, conversation, app, &kept).await else {
        return Err(format!(
            "{}'s window on their desktop did not take it",
            app.name
        ));
    };
    let key = key(conversation, &app.id);
    lock(&PLACES).insert(key.clone(), place);
    // What moved is a checkpoint as it is.
    lock(&CHECKPOINTS).insert(key, kept);
    app_window::close_app(conversation, &app.id).await;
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
            let desk = desk(user.id, &app.id);
            let Ok(_desk) = desk.try_lock() else {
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
    let desk = desk(user.id, &app.id);
    let at_desk = desk.lock().await;
    let mut notes = take_note(&key);
    if page_of(&key).is_none() {
        if state.host.desktop_pages(user.id).await == 0 {
            drop(at_desk);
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
                        done: place.done,
                        unkept: false,
                    },
                );
                let _ = checkpoint(state, user, app, &key, &result).await;
                let what = match (path, open) {
                    (Some(path), _) => format!("has {path} open"),
                    (None, Some(open)) => format!("is open with {open}"),
                    (None, None) => "is open".to_string(),
                };
                return Some(Ok(format!(
                    "{notes}{name} {what} in the person's own {name} window on their desktop: work in it with use_app (they see each step and can edit in it too; your next step waits until they pause). Run its save command to write the file back (Save As with a path such as /Docs/Report.docx saves there; without a folder, beside the open file, Home for a new one).",
                    name = app.name
                )));
            }
            Answer::NoPage if !had_page => {
                drop(at_desk);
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
    drop(at_desk);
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
    fn wordcraft_keeps_checkpoints_with_its_own_save() {
        let method = snapshot_method(&app("web", true)).unwrap();
        assert_eq!(method["method"], "engine.execute");
        assert_eq!(method["params"]["command"], "file.save");
        let mut pdf = app("web", true);
        pdf.id = "pdfcraft".into();
        assert!(snapshot_method(&pdf).is_none());
    }

    #[test]
    fn a_blank_document_is_told_from_one_with_words() {
        let blocks = |blocks: Value| json!({ "blocks": blocks });
        assert!(blank(&blocks(
            json!([{"index": 0, "len": 0, "type": "paragraph"}])
        )));
        assert!(!blank(&blocks(
            json!([{"index": 0, "len": 9, "type": "paragraph"}])
        )));
        assert!(!blank(&blocks(json!([
            {"index": 0, "len": 0, "type": "paragraph"},
            {"index": 1, "len": 0, "type": "paragraph"},
        ]))));
        assert!(!blank(&blocks(
            json!([{"index": 0, "len": 0, "type": "table"}])
        )));
        assert!(!blank(&json!({"selection": {}})));
    }

    #[test]
    fn a_checkpoint_leaves_the_document_unsaved_and_its_undo_steps_as_they_were() {
        let calls = still_unsaved();
        assert_eq!(calls.len(), 3);
        assert_eq!(calls[0]["params"]["command"], "file.properties");
        assert!(calls[0]["params"]["params"]["custom"]["RAST AI checkpoint"].is_string());
        assert_eq!(calls[1]["params"]["command"], "edit.undoHistory");
        assert_eq!(calls[2]["params"]["command"], "edit.undo");
        assert_eq!(
            calls[2]["when"],
            json!({"call": 1, "path": "undo.0", "equals": "Properties"})
        );
    }

    #[test]
    fn calls_at_points_of_a_window_do_not_run_again() {
        let step = |method: &str| (method.to_string(), json!({}));
        assert!(replayable(&[
            step("engine.execute"),
            step("ui.key"),
            step("ui.text"),
            step("document.inspect"),
            step("ui.screenshot"),
        ]));
        assert!(!replayable(&[step("engine.execute"), step("ui.click")]));
        assert!(!replayable(&[step("ui.drag")]));
        assert!(!replayable(&[step("ui.scroll")]));
    }

    #[test]
    fn a_chats_own_document_comes_to_the_front() {
        let word = app("web", true);
        assert_eq!(
            switch_method(&word, &json!(7)),
            Some(json!({
                "method": "engine.execute",
                "params": {"command": "view.switchWindows", "params": {"id": 7}},
            }))
        );
        assert_eq!(switch_method(&word, &Value::Null), None);
        let pdf = HostApp {
            id: "pdfcraft".into(),
            ..app("web", true)
        };
        assert_eq!(switch_method(&pdf, &json!(7)), None);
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
        lock(&CHECKPOINTS).insert(
            key.clone(),
            Checkpoint {
                done: 0,
                resume: Resume::Empty,
                selection: None,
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
        assert!(!lock(&CHECKPOINTS).contains_key(&key));
    }
}
