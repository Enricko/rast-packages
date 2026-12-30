//! What an agent can do besides talking: tools that act for the account
//! chatting, never with more rights than it has, and only once it allowed
//! the call in the chat ([`super::run`] asks; the owner may let a tool other
//! than the shell run without asking for the rest of a chat).
//!
//! * Files (`list_files`, `read_file`, `search_files`, `write_file`,
//!   `create_folder`): the account's RAST files through the same checked
//!   storage operations as File Station (home, shared folders it may open,
//!   quota), for accounts that may open File Station.
//! * `run_command`: one command in a fresh login shell, like Terminal:
//!   root on this server for administrators (needs `rast terminal enable`),
//!   the account's own sandbox container for accounts granted Terminal.
//! * `web_search` (the search service an administrator connects: Brave,
//!   Tavily or SearXNG) and `fetch_url` (public web pages only: addresses on
//!   this server or private networks are refused).
//! * `browser`: a headless Chrome for the chat that opens public pages,
//!   clicks, types and scrolls (see [`super::browser`]).
//! * `artifact`: content shown in a panel beside the chat (a page or small
//!   app, an SVG picture, a document, code); it touches nothing, so it never
//!   asks first. Pages run sandboxed (see `api::ai::get_artifact`).
//! * `open_app`: opens a RAST app the account may open beside the chat (Code
//!   Editor at a file and line, File Station at a folder, …); the page that
//!   started the reply opens the window. It reads and changes nothing, so it
//!   never asks first.
//! * `use_app`: works inside an app whose window takes commands (the Craft
//!   apps): the person's page runs the call in the window (see
//!   [`super::use_app`]); reading asks nothing, acting asks first.

use std::{
    io::Read,
    net::{IpAddr, ToSocketAddrs},
    time::Duration,
};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::host::Agent;
use super::{browser, guard, provider::ToolSpec};
use crate::{
    auth::AuthUser,
    secrets::Secrets,
    terminal::{RunOutput, TerminalError},
};

pub const LIST_FILES: &str = "list_files";
pub const READ_FILE: &str = "read_file";
pub const SEARCH_FILES: &str = "search_files";
pub const WRITE_FILE: &str = "write_file";
pub const CREATE_FOLDER: &str = "create_folder";
pub const LIST_SERVER_FILES: &str = "list_server_files";
pub const READ_SERVER_FILE: &str = "read_server_file";
pub const RUN_COMMAND: &str = "run_command";
pub const WEB_SEARCH: &str = "web_search";
pub const FETCH_URL: &str = "fetch_url";
pub const BROWSER: &str = "browser";
pub const ARTIFACT: &str = "artifact";
pub const OPEN_APP: &str = "open_app";
pub const USE_APP: &str = "use_app";
/// What the workspace's documents say ([`super::documents`]): only in a chat
/// with a workspace in the person's files, or a group's.
pub const SEARCH_DOCUMENTS: &str = "search_documents";
pub const START_BACKGROUND: &str = "start_background";
pub const JOB_LIST: &str = "job_list";
pub const JOB_OUTPUT: &str = "job_output";
pub const JOB_KILL: &str = "job_kill";
pub const SPAWN_AGENT: &str = "spawn_agent";
pub const LIST_AGENTS: &str = "list_agents";
pub const WAIT_AGENTS: &str = "wait_agents";
pub const MESSAGE_AGENT: &str = "message_agent";
pub const STOP_AGENT: &str = "stop_agent";
/// Skills and agents ([`super::library`]): `skill` reads a skill's
/// instructions (every agent keeps it); `manage_skill` and `manage_agent`
/// add, change and delete skills and agents for every account (saved at
/// once, shown as a card in the chat).
pub const SKILL: &str = "skill";
pub const MANAGE_SKILL: &str = "manage_skill";
pub const MANAGE_AGENT: &str = "manage_agent";
/// Questions for the person ([`super::ask`]): every account has it, and it
/// always waits for their answers.
pub const ASK: &str = "ask";
/// Memory between chats ([`super::memory`]): the account's own notes and
/// chats, so these never ask first; each account turns them on or off.
pub const MEMORY: &str = "memory";
pub const SEARCH_CHATS: &str = "search_chats";
pub const READ_CHAT: &str = "read_chat";
/// GitHub as the person ([`super::github`]): reading its API, changing
/// things there, copying a repository into their files, committing files.
pub const GITHUB: &str = "github";
pub const GITHUB_CHANGE: &str = "github_change";
pub const GITHUB_CLONE: &str = "github_clone";
pub const GITHUB_COMMIT: &str = "github_commit";
/// Tools every agent keeps, whatever its tool list (the person's own
/// questions, notes and chats).
const ALWAYS_KEPT: [&str; 5] = [ASK, MEMORY, SEARCH_CHATS, READ_CHAT, SKILL];

/// Tools permitted while server-enforced Plan mode is active: strictly
/// read-only inspection, web research, questions, memory/chat lookup,
/// artifacts, skills, and read-only job/subagent views. All file writes,
/// shell commands, browser automation, app mutations, GitHub mutations,
/// and spawning/saving tools are stripped.
pub const PLAN_SAFE: [&str; 19] = [
    LIST_FILES,
    READ_FILE,
    SEARCH_FILES,
    SEARCH_DOCUMENTS,
    LIST_SERVER_FILES,
    READ_SERVER_FILE,
    WEB_SEARCH,
    FETCH_URL,
    GITHUB,
    ARTIFACT,
    ASK,
    MEMORY,
    SEARCH_CHATS,
    READ_CHAT,
    SKILL,
    JOB_LIST,
    JOB_OUTPUT,
    LIST_AGENTS,
    WAIT_AGENTS,
];

/// Every tool, in the order agents' settings list them.
pub const ALL: [&str; 30] = [
    LIST_FILES,
    READ_FILE,
    SEARCH_FILES,
    SEARCH_DOCUMENTS,
    WRITE_FILE,
    CREATE_FOLDER,
    LIST_SERVER_FILES,
    READ_SERVER_FILE,
    RUN_COMMAND,
    START_BACKGROUND,
    JOB_LIST,
    JOB_OUTPUT,
    JOB_KILL,
    SPAWN_AGENT,
    LIST_AGENTS,
    WAIT_AGENTS,
    MESSAGE_AGENT,
    STOP_AGENT,
    MANAGE_AGENT,
    MANAGE_SKILL,
    WEB_SEARCH,
    FETCH_URL,
    BROWSER,
    GITHUB,
    GITHUB_CHANGE,
    GITHUB_CLONE,
    GITHUB_COMMIT,
    ARTIFACT,
    OPEN_APP,
    USE_APP,
];

/// Kinds of artifact (see [`ARTIFACT`]).
pub const ARTIFACT_KINDS: [&str; 4] = ["html", "svg", "markdown", "code"];
/// Largest artifact content.
pub const MAX_ARTIFACT_BYTES: usize = 400 * 1024;

const FILE_TOOLS: [&str; 5] = [
    LIST_FILES,
    READ_FILE,
    SEARCH_FILES,
    WRITE_FILE,
    CREATE_FOLDER,
];

/// Default and longest time a command may run.
pub const COMMAND_SECS: u32 = 60;
pub const MAX_COMMAND_SECS: u32 = 600;
/// Largest file `write_file` writes.
pub const MAX_WRITE_BYTES: usize = 2 * 1024 * 1024;
/// What `read_file` reads at most.
const READ_BYTES: u64 = 128 * 1024;
/// Characters of a tool's result kept (sent to the model and stored).
pub const MAX_RESULT: usize = 40_000;
const SETTING_SEARCH: &str = "ai.search";
/// Whether accounts that are not administrators may read the server and run
/// read-only commands there ("0": no; anything else or unset: yes).
const SETTING_SERVER_ACCESS: &str = "ai.serverAccess";

pub fn label(name: &str) -> &'static str {
    match name {
        LIST_FILES => "List a folder",
        READ_FILE => "Read a file",
        SEARCH_FILES => "Find files",
        SEARCH_DOCUMENTS => "Search documents",
        WRITE_FILE => "Write a file",
        CREATE_FOLDER => "Create a folder",
        LIST_SERVER_FILES => "List a server folder",
        READ_SERVER_FILE => "Read a server file",
        RUN_COMMAND => "Run a command",
        WEB_SEARCH => "Search the web",
        FETCH_URL => "Open a web page",
        BROWSER => "Use the browser",
        ARTIFACT => "Show an artifact",
        OPEN_APP => "Open an app",
        USE_APP => "Work in an app",
        START_BACKGROUND => "Start a background process",
        JOB_LIST => "List background processes",
        JOB_OUTPUT => "Read background output",
        JOB_KILL => "Stop a background process",
        SPAWN_AGENT => "Spawn a subagent",
        LIST_AGENTS => "List subagents",
        WAIT_AGENTS => "Wait for subagents",
        MESSAGE_AGENT => "Message a subagent",
        STOP_AGENT => "Stop a subagent",
        SKILL => "Use a skill",
        MANAGE_SKILL => "Save a skill",
        MANAGE_AGENT => "Save an agent",
        ASK => "Ask you",
        MEMORY => "Remember",
        SEARCH_CHATS => "Search earlier chats",
        READ_CHAT => "Read an earlier chat",
        GITHUB => "Read GitHub",
        GITHUB_CHANGE => "Change on GitHub",
        GITHUB_CLONE => "Copy a repository",
        GITHUB_COMMIT => "Commit to GitHub",
        _ => "Unknown tool",
    }
}

pub fn is_tool(name: &str) -> bool {
    ALL.contains(&name) || ALWAYS_KEPT.contains(&name)
}

/// Whether a call waits for its owner first: every tool that reads or
/// changes something does; an artifact only shows what the model wrote,
/// opening an app only opens a window, and reading what an app shows
/// (`use_app` with a reading method) is what the person sees anyway.
pub fn asks_first(name: &str, input: &Value) -> bool {
    match name {
        ARTIFACT | OPEN_APP | JOB_LIST | JOB_OUTPUT | SPAWN_AGENT | LIST_AGENTS | WAIT_AGENTS
        | MESSAGE_AGENT | STOP_AGENT | MEMORY | SEARCH_CHATS | READ_CHAT | SKILL | MANAGE_SKILL
        | MANAGE_AGENT => false,
        USE_APP => !super::use_app::reads(input),
        _ => true,
    }
}

/// [`asks_first`], in a reply another account's agent leads (`led`): the
/// tools that keep something for later chats (memory, skills, agents) ask
/// first too, so its instructions end with the reply.
pub fn asks_first_in(name: &str, input: &Value, led: bool) -> bool {
    asks_first(name, input) || (led && matches!(name, MEMORY | MANAGE_SKILL | MANAGE_AGENT))
}

/// Whether multiple allowed calls of this tool in a single model step can
/// execute concurrently instead of strictly 1-by-1.
pub fn is_parallel_safe(name: &str) -> bool {
    matches!(
        name,
        LIST_FILES
            | READ_FILE
            | SEARCH_FILES
            | SEARCH_DOCUMENTS
            | LIST_SERVER_FILES
            | READ_SERVER_FILE
            | WEB_SEARCH
            | FETCH_URL
            | ARTIFACT
            | START_BACKGROUND
            | JOB_LIST
            | JOB_OUTPUT
            | JOB_KILL
            | SPAWN_AGENT
            | LIST_AGENTS
            | WAIT_AGENTS
            | MESSAGE_AGENT
            | STOP_AGENT
            | RUN_COMMAND
            | SEARCH_CHATS
            | READ_CHAT
            | GITHUB
            | SKILL
    )
}

/// Whether the owner may let the tool run without asking in a chat: every
/// tool, commands included ("Allow everything"). Commands still run where
/// the account's commands run (administrators: root; others: read-only).
pub fn may_skip_asking(name: &str) -> bool {
    ALL.contains(&name)
}

/// Whether a chat's tools that run without asking (`allowed`) let `name`
/// run: the tool itself; with commands allowed ("Allow everything") also
/// the background commands and stopping them, which are commands too, and
/// changes on GitHub; reading GitHub with reading files allowed, copying a
/// repository with file changes allowed.
pub fn allowed_in(name: &str, allowed: &[String]) -> bool {
    if !may_skip_asking(name) {
        return false;
    }
    let has = |tool: &str| allowed.iter().any(|a| a == tool);
    has(name)
        || match name {
            START_BACKGROUND | JOB_KILL | GITHUB_CHANGE | GITHUB_COMMIT => has(RUN_COMMAND),
            GITHUB | SEARCH_DOCUMENTS => has(READ_FILE),
            GITHUB_CLONE => has(WRITE_FILE),
            _ => false,
        }
}

/// Where commands run for an account.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Shell {
    /// Administrators: root on this server.
    Root,
    /// Accounts granted Terminal: their own container.
    Sandbox,
    /// Everyone else: the server read-only, as `nobody` (see [`guard`]).
    Guest,
}

/// The tools an account may use now.
#[derive(Debug, Clone, Default)]
pub struct Available {
    pub names: Vec<&'static str>,
    pub shell: Option<Shell>,
    /// The account's home folder on the server (administrators' commands).
    pub home_on_disk: Option<String>,
    /// Not an administrator: the server only read-only, private places and
    /// secrets kept out (see [`guard`]).
    pub guarded: bool,
    /// The chat's workspace: file tools stay inside it and commands start
    /// in it (see [`super::workspace`]).
    pub workspace: Option<super::workspace::Scope>,
    /// The RAST apps the account may open (`open_app`).
    pub apps: Vec<super::host::HostApp>,
    /// The model reads pictures (an app window's, from `use_app`).
    pub pictures: bool,
    /// `use_app` (and `open_app` of an app that takes commands, with a
    /// file) works in the apps' windows on the server
    /// ([`super::app_window`]), not in the person's page.
    pub server_apps: bool,
    /// The windows on the server include RAST's own window code (RAST's
    /// window sessions, host API 3): `use_app` works in every app then.
    pub desktop_apps: bool,
    /// An app that takes commands works in the person's own window of it
    /// while their RAST is open (RAST host API 10, [`super::desk`]).
    pub person_apps: bool,
}

/// Apps `use_app` leaves alone even on the server: RAST AI itself, and
/// Terminal (commands go through run_command and its rules).
const NOT_IN_WINDOWS: [&str; 2] = ["agent", "terminal"];

impl Available {
    pub fn has(&self, name: &str) -> bool {
        self.names.contains(&name)
    }

    /// Whether `use_app` works in `app`: one that takes commands (a web
    /// page app), and on the server with RAST's window sessions every app
    /// of RAST's own window code but [`NOT_IN_WINDOWS`].
    pub fn works_in(&self, app: &super::host::HostApp) -> bool {
        app.commands
            || (self.desktop_apps
                && app.window == "desktop"
                && !NOT_IN_WINDOWS.contains(&app.id.as_str()))
    }

    /// The apps `use_app` works in.
    pub fn usable_apps(&self) -> Vec<super::host::HostApp> {
        self.apps
            .iter()
            .filter(|app| self.works_in(app))
            .cloned()
            .collect()
    }

    /// Keep only `allowed` (an agent's tool list; `None`: all).
    pub fn restrict(mut self, allowed: Option<&[String]>) -> Self {
        if let Some(list) = allowed {
            self.names
                .retain(|name| ALWAYS_KEPT.contains(name) || list.iter().any(|a| a == name));
            if !self.has(RUN_COMMAND) {
                self.shell = None;
            }
        }
        self
    }

    /// Focus on a workspace (see [`super::workspace`]).
    pub fn in_workspace(mut self, workspace: Option<super::workspace::Scope>) -> Self {
        // Documents are searched in a workspace's folder, not in everything.
        if !matches!(&workspace, Some(w) if w.place == super::workspace::Place::Files) {
            self.names.retain(|name| *name != SEARCH_DOCUMENTS);
        }
        self.workspace = workspace.map(|w| w.with_shell(self.shell, self.home_on_disk.as_deref()));
        self
    }

    /// Enforce server-side read-only Plan mode: strip all mutating, shell,
    /// browser, app-control, GitHub-mutation, and agent-spawning tools.
    pub fn in_plan_mode(mut self) -> Self {
        self.names.retain(|name| PLAN_SAFE.contains(name));
        self.shell = None;
        self
    }

    /// A path for a file tool: inside the workspace of the person's files.
    fn file_path(&self, raw: &str) -> Result<String, String> {
        match &self.workspace {
            Some(w) if w.place == super::workspace::Place::Files => w.inside(raw),
            _ => Ok(raw.to_string()),
        }
    }

    /// A path for a server tool: relative ones in a server workspace.
    fn server_path(&self, raw: &str) -> String {
        match &self.workspace {
            Some(w) if w.place == super::workspace::Place::Server => w.on_server(raw),
            _ => raw.to_string(),
        }
    }

    /// The command, started in the workspace.
    fn command(&self, command: &str) -> String {
        match &self.workspace {
            Some(w) => w.command(command),
            None => command.to_string(),
        }
    }

    pub fn specs(&self) -> Vec<ToolSpec> {
        self.names
            .iter()
            .filter_map(|name| {
                if *name == OPEN_APP {
                    open_app_spec(
                        &self.apps,
                        self.server_apps && self.has(USE_APP),
                        self.person_apps && self.has(USE_APP),
                    )
                } else if *name == USE_APP {
                    super::use_app::spec(
                        &self.usable_apps(),
                        self.pictures,
                        self.server_apps,
                        self.person_apps,
                    )
                } else {
                    spec(name, self.shell, self.guarded)
                }
            })
            .collect()
    }
}

pub async fn available(state: &Agent, user: &AuthUser) -> Available {
    let mut out = Available::default();
    let files = state.host.may_use_app(user, "files").await;
    if files {
        out.names.extend(FILE_TOOLS);
        out.names.push(SEARCH_DOCUMENTS);
    }
    out.guarded = !user.is_admin();
    let server = user.is_admin() || server_access(&state.db).await;
    if server {
        out.names.extend([LIST_SERVER_FILES, READ_SERVER_FILE]);
    }
    let helper = || state.host.terminal_ready();
    out.shell = if user.is_admin() {
        helper().await.then_some(Shell::Root)
    } else if server && helper().await {
        Some(Shell::Guest)
    } else if state.host.sandbox_allowed(user.id).await {
        Some(Shell::Sandbox)
    } else {
        None
    };
    if out.shell.is_some() {
        out.names.extend([
            RUN_COMMAND,
            START_BACKGROUND,
            JOB_LIST,
            JOB_OUTPUT,
            JOB_KILL,
        ]);
    }
    if out.shell == Some(Shell::Root) {
        out.home_on_disk = Some(state.host.home_dir(&user.username).display().to_string());
    }
    if search_config(&state.db).await.is_configured() {
        out.names.push(WEB_SEARCH);
    }
    out.names.push(FETCH_URL);
    if super::github::connected(&state.db, user.id).await {
        out.names.extend([GITHUB, GITHUB_CHANGE]);
        if files {
            out.names.extend([GITHUB_CLONE, GITHUB_COMMIT]);
        }
    }
    // Chrome starts through the terminal helper, boxed in (see browser.rs).
    if browser::chrome().is_some()
        && (matches!(out.shell, Some(Shell::Root | Shell::Guest)) || helper().await)
    {
        out.names.push(BROWSER);
    }
    out.names.push(ARTIFACT);
    out.names.extend([
        SPAWN_AGENT,
        LIST_AGENTS,
        WAIT_AGENTS,
        MESSAGE_AGENT,
        STOP_AGENT,
        SKILL,
        MANAGE_SKILL,
        MANAGE_AGENT,
    ]);
    out.names.push(ASK);
    let memory = super::memory::prefs(&state.db, user.id).await;
    if memory.remember {
        out.names.push(MEMORY);
    }
    if memory.search_chats {
        out.names.extend([SEARCH_CHATS, READ_CHAT]);
    }
    out.apps = state.host.apps(user).await;
    if !out.apps.is_empty() {
        out.names.push(OPEN_APP);
    }
    if !out.apps.is_empty() {
        out.server_apps = super::app_window::available(state).await;
        out.desktop_apps = out.server_apps && state.host.window_sessions();
        out.person_apps = out.server_apps && state.host.person_windows();
    }
    if out.apps.iter().any(|app| out.works_in(app)) {
        out.names.push(USE_APP);
    }
    out
}

/// `open_app`, naming the apps the account may open.
pub fn open_app_spec(
    apps: &[super::host::HostApp],
    server: bool,
    person: bool,
) -> Option<ToolSpec> {
    if apps.is_empty() {
        return None;
    }
    let list = apps
        .iter()
        .map(|app| {
            let mut line = format!("- {} ({})", app.id, app.name);
            if !app.description.is_empty() {
                line.push_str(&format!(": {}", app.description.trim_end_matches('.')));
            }
            match app.id.as_str() {
                "files" => line.push_str(". path: the folder to show"),
                _ if !app.opens.is_empty() => line.push_str(&format!(
                    ". path: a file it opens ({})",
                    app.opens.join(", ")
                )),
                _ => {}
            }
            if app.commands {
                line.push_str(". Work in it with use_app");
            }
            line
        })
        .collect::<Vec<_>>()
        .join("\n");
    let ids: Vec<&str> = apps.iter().map(|app| app.id.as_str()).collect();
    Some(ToolSpec {
        name: OPEN_APP.into(),
        description: format!(
            "Open one of the person's RAST apps in a window beside this chat, to show them something there: Notepad at a file and line you wrote or are talking about, File Station at a folder, or another app. It only opens the window (reading and changing nothing), and only when the person would want it: when they ask, or to show a result.{server}The apps they may open:\n{list}",
            server = if person {
                " An app you work in with use_app that has commands of its own (WordCraft, PdfCraft) opens in the person's own window of it on their desktop (while their RAST is closed: in a window on the server, which comes back to theirs when they open RAST): open_app opens it there (with a file: the file), for use_app to work on. RAST's own windows you work in run on the server. "
            } else if server {
                " An app you work in with use_app runs in a window on the server: open_app opens it there (with a file: the file), for use_app to work on; the person opens the file themselves from the chat. "
            } else {
                " "
            }
        ),
        parameters: schema(
            json!({
                "app": {"type": "string", "enum": ids},
                "path": {"type": "string", "description": "For apps that open a file or folder: its absolute path in the person's RAST files ('/' is their home folder)"},
                "line": {"type": "integer", "description": "Notepad: the line to show (1 is the first)"},
            }),
            &["app"],
        ),
    })
}

fn schema(properties: Value, required: &[&str]) -> Value {
    json!({"type": "object", "properties": properties, "required": required, "additionalProperties": false})
}

/// Whether accounts that are not administrators may read the server (and
/// run read-only commands there). On unless an administrator turned it off.
pub async fn server_access(pool: &sqlx::SqlitePool) -> bool {
    crate::db::get_setting(pool, SETTING_SERVER_ACCESS)
        .await
        .is_none_or(|value| value != "0")
}

pub async fn set_server_access(
    pool: &sqlx::SqlitePool,
    enabled: bool,
) -> crate::error::AppResult<()> {
    crate::db::set_setting(pool, SETTING_SERVER_ACCESS, if enabled { "1" } else { "0" }).await
}

pub fn spec(name: &str, shell: Option<Shell>, guarded: bool) -> Option<ToolSpec> {
    let server_path = json!({"type": "string", "description": "Absolute path on the server, such as /etc/os-release or /var/log"});
    let server_rule = if guarded {
        " Read-only. Private places (RAST's own data, people's files, home folders, account and network secrets, other processes) and files with secrets in their name are refused, and secret values are shown as [hidden]."
    } else {
        " Read as the RAST service account (commands, as root, can read the rest)."
    };
    let path = json!({"type": "string", "description": "Path in the person's files: '/' is their home folder, '/shared/<name>' a shared folder"});
    let (description, parameters) = match name {
        LIST_FILES => (
            "List a folder in the person's RAST files. Paths start with '/', their home folder; shared folders they can open are under '/shared/<name>'. One entry per line: dir or file, size, last change, name.".to_string(),
            schema(json!({"path": path}), &["path"]),
        ),
        READ_FILE => (
            "Read a text file from the person's RAST files (the first 128 KB).".to_string(),
            schema(json!({"path": path}), &["path"]),
        ),
        SEARCH_FILES => (
            "Find files and folders whose names contain the query, in a folder of the person's RAST files and its subfolders.".to_string(),
            schema(
                json!({"query": {"type": "string"}, "path": {"type": "string", "description": "Folder to search (default '/')"}}),
                &["query"],
            ),
        ),
        SEARCH_DOCUMENTS => (
            super::documents::DESCRIPTION.to_string(),
            super::documents::parameters(),
        ),
        WRITE_FILE => (
            "Create a text file in the person's RAST files, or replace one, with the content given. Its folder must exist (create_folder makes one). Only change files the person asked you to.".to_string(),
            schema(
                json!({"path": path, "content": {"type": "string"}}),
                &["path", "content"],
            ),
        ),
        CREATE_FOLDER => (
            "Create a folder in the person's RAST files (its parent must exist).".to_string(),
            schema(json!({"path": path}), &["path"]),
        ),
        LIST_SERVER_FILES => (
            format!("List a folder on the server itself (not the person's RAST files): one entry per line, dir or file, size, last change, name.{server_rule}"),
            schema(json!({"path": server_path}), &["path"]),
        ),
        READ_SERVER_FILE => (
            format!("Read a text file on the server itself (not the person's RAST files), the first 128 KB.{server_rule}"),
            schema(json!({"path": server_path}), &["path"]),
        ),
        RUN_COMMAND => {
            let place = match shell? {
                Shell::Root => "on this server as root (the RAST host). Use it to inspect and manage the server; be careful: changes are real and immediate",
                Shell::Sandbox => "in the person's own Linux sandbox (Ubuntu): their RAST home folder is the working directory, there is no network, and the server itself is out of reach",
                Shell::Guest => "on this server, read-only, as an account without privileges: use it to look (ls, cat, df, free, uptime, systemctl status, journal entries it may read) — nothing it does can change the server. Everything but a scratch /tmp (thrown away afterwards) is read-only; there is no network; RAST's own data, people's files, home folders and secrets are hidden; other processes are not visible; secret values in the output are shown as [hidden]",
            };
            (
                format!(
                    "Run a bash command {place}. Each call is a fresh login shell with no input: the working directory and variables do not carry over, and interactive programs cannot be used (use non-interactive flags such as -y or --no-pager). Set background: true for long-running commands so you can keep working while it runs."
                ),
                schema(
                    json!({
                        "command": {"type": "string"},
                        "timeout_seconds": {"type": "integer", "description": format!("Stop after this many seconds (default {COMMAND_SECS}, at most {MAX_COMMAND_SECS})")},
                        "background": {"type": "boolean", "description": "If true, start in the background and return a job_id immediately without waiting"},
                        "label": {"type": "string", "description": "Optional short label when background is true"},
                    }),
                    &["command"],
                ),
            )
        }
        WEB_SEARCH => (
            "Search the web. Returns titles, links and short extracts; read a page with fetch_url.".to_string(),
            schema(json!({"query": {"type": "string"}}), &["query"]),
        ),
        FETCH_URL => (
            "Read a public web page (http or https) as plain text.".to_string(),
            schema(json!({"url": {"type": "string"}}), &["url"]),
        ),
        BROWSER => (
            format!(
                "Use a real web browser (Chrome, public web only) for pages that need JavaScript or interaction: open a page, click, type into fields and forms, scroll, go back, or read the page again. For simply reading a page, fetch_url is faster. Every step answers with the page as text, where what can be clicked or typed into shows as [number kind \"name\"]: give that number as ref. The person sees a screenshot of every step. The browser keeps its tab, cookies and sign-ins for this chat until it is unused for {} minutes. Ask the person before you submit anything that buys, posts, sends or signs up.",
                browser::IDLE.as_secs() / 60
            ),
            schema(
                json!({
                    "action": {"type": "string", "enum": ["open", "click", "type", "scroll", "back", "read"]},
                    "url": {"type": "string", "description": "open: the address (http or https)"},
                    "ref": {"type": "integer", "description": "click, type: the element's number from the latest page, like 12 for [12 link …]"},
                    "text": {"type": "string", "description": "type: what to enter (it replaces what the field holds; for a list, the option to choose)"},
                    "submit": {"type": "boolean", "description": "type: press Enter afterwards"},
                    "direction": {"type": "string", "enum": ["down", "up"], "description": "scroll: which way (one screen)"},
                }),
                &["action"],
            ),
        ),
        ARTIFACT => (
            format!(
                "Show the person a self-contained piece of content in a panel beside the chat, where they can view it, copy it and download it. Kinds: html (a web page or small app in one file: inline CSS and JavaScript; libraries only from cdnjs.cloudflare.com, cdn.jsdelivr.net, unpkg.com or esm.sh; it runs sandboxed, without access to RAST or other network), svg (one <svg> picture or diagram), markdown (a document), code (a program or file in one language: give language). Use it for substantial content the person will keep or reuse (a page, a tool, a report, a script of more than about 15 lines), and keep short answers in the chat. To change an artifact, call this again with the same id and the complete new content: it becomes a new version. At most {} KB.",
                MAX_ARTIFACT_BYTES / 1024
            ),
            schema(
                json!({
                    "id": {"type": "string", "description": "Short name that stays the same across versions, lowercase with dashes, like \"budget-calculator\""},
                    "title": {"type": "string", "description": "Title the person sees"},
                    "kind": {"type": "string", "enum": ARTIFACT_KINDS},
                    "language": {"type": "string", "description": "code: the language, like python or typescript"},
                    "content": {"type": "string", "description": "The whole content"},
                }),
                &["id", "title", "kind", "content"],
            ),
        ),
        START_BACKGROUND => {
            let place = match shell? {
                Shell::Root => "on this server as root",
                Shell::Sandbox => "in the person's sandbox container",
                Shell::Guest => "on this server read-only",
            };
            (
                format!("Start a bash command in the background {place} and return a job_id immediately so you can continue working, run other processes, or spawn agents without waiting 1-by-1. Read output with job_output and stop with job_kill."),
                schema(
                    json!({
                        "command": {"type": "string", "description": "The bash command to run in the background"},
                        "label": {"type": "string", "description": "Short human-readable label (e.g. 'cargo test' or 'build frontend')"},
                        "timeout_seconds": {"type": "integer", "description": format!("Maximum run time in seconds (default {}, at most {MAX_COMMAND_SECS})", super::jobs::DEFAULT_BG_SECS)},
                    }),
                    &["command"],
                ),
            )
        }
        JOB_LIST => (
            "List all background processes started in this conversation with their status (running, done, error, stopped), elapsed time, exit code, and unread output size.".to_string(),
            schema(json!({}), &[]),
        ),
        JOB_OUTPUT => (
            "Read output from a background process started with start_background or run_command(background: true). Set wait_seconds > 0 to wait up to that long for it to finish before reading; set wait_seconds: 0 to check status immediately without blocking.".to_string(),
            schema(
                json!({
                    "job_id": {"type": "string", "description": "The background job id, e.g. 'bg-1'"},
                    "wait_seconds": {"type": "integer", "description": "Optional seconds to wait for completion (0 = do not wait, default 0, max 300)"},
                    "max_chars": {"type": "integer", "description": "Maximum output characters to return (default 20000)"},
                }),
                &["job_id"],
            ),
        ),
        JOB_KILL => (
            "Stop/kill a running background process by job_id.".to_string(),
            schema(
                json!({
                    "job_id": {"type": "string", "description": "The background job id to stop"},
                }),
                &["job_id"],
            ),
        ),
        SPAWN_AGENT => (
            "Start a subagent: its own chat that works in parallel (live, with its history and artifacts) and reports back. Pick an agent from the Agents list in your instructions with `agent` (its name), or make a temporary one for this job with `name` and an optional `system_prompt`. It runs in the background by default: you get its id at once and go on working or answering, and its result comes to you by itself when it ends (wait_agents waits for it now). Use it for long jobs (builds, installs, downloads, deploys, many files, multi-step research), for independent parts of a task in parallel, and to keep big searches out of this chat.".to_string(),
            schema(
                json!({
                    "agent": {"type": "string", "description": "Name of an agent from the Agents list (Explorer, Worker or a saved one). Leave it out for a temporary subagent"},
                    "name": {"type": "string", "description": "Short role or job name shown to the person (needed for a temporary subagent)"},
                    "system_prompt": {"type": "string", "description": "A temporary subagent's role and way of working (kept if it is saved as an agent later)"},
                    "task": {"type": "string", "description": "Clear, self-contained instructions: the subagent sees nothing of this chat but this and `context`"},
                    "context": {"type": "string", "description": "Background from this chat: paths, decisions, constraints"},
                    "model": {"type": "string", "description": "A top model's name (the one whose note fits the work), \"auto\" (a top model with quota left, at random), \"fast\" (lookups, reading, small steps; quicker and cheaper), \"strong\" (hard reasoning, big changes) or \"inherit\" (this chat's model), or another model name. Leave it out: the agent's own (Explorer: fast) or this chat's"},
                    "background": {"type": "boolean", "description": "true (default): return at once while it works; false: wait for its result"},
                    "timeout_seconds": {"type": "integer", "description": "With background false, the longest wait in seconds (default 180, max 300)"},
                    "mode": {"type": "string", "enum": ["temporary", "agent", "main"], "description": "'agent' when `agent` names one (the default then), 'temporary' otherwise; 'main' is an older name for 'agent'"},
                    "agent_id": {"type": "string", "description": "Older name for `agent`"},
                }),
                &["task"],
            ),
        ),
        SKILL => (
            "Load a skill from the Skills list in your instructions and follow it. Use it before you start whenever a skill's description fits the request (also when the person names it).".to_string(),
            schema(
                json!({
                    "name": {"type": "string", "description": "The skill's name as listed"},
                    "arguments": {"type": "string", "description": "What to apply it to, if it helps"},
                }),
                &["name"],
            ),
        ),
        MANAGE_SKILL => (
            "Save a way of doing something as a skill for every account's chats: RAST AI picks it by its description, and people start it with /name. Make one when the person asks to keep or remember how to do something, or after you worked out a procedure worth repeating (offer it in one sentence first unless they asked). The description says when to use it; the instructions are steps another chat can follow without this one. Saved at once. Update or delete skills you made (administrators: any).".to_string(),
            schema(
                json!({
                    "action": {"type": "string", "enum": ["create", "update", "delete"]},
                    "name": {"type": "string", "description": "The skill's name (create), or which skill to update or delete"},
                    "new_name": {"type": "string", "description": "update: a new name"},
                    "description": {"type": "string", "description": "When to use it, in one or two sentences (max 500 characters)"},
                    "instructions": {"type": "string", "description": "The steps, in Markdown"},
                    "id": {"type": "string", "description": "update/delete: the skill's id instead of its name"},
                }),
                &["action", "name"],
            ),
        ),
        MANAGE_AGENT => (
            "Save an agent every account's chats can start with spawn_agent: its name, when to use it (description: that is how it gets picked), its instructions (system_prompt), and optionally the tools it may use, the skills it carries and its model. Make one when the person asks for a specialist, or when a temporary subagent did a job worth repeating (action save_subagent with its subagent_id keeps it as it worked). Saved at once. Update or delete agents you made (administrators: any). An agent named like a built-in one (Explorer, Worker) takes its place.".to_string(),
            schema(
                json!({
                    "action": {"type": "string", "enum": ["create", "update", "delete", "save_subagent"]},
                    "name": {"type": "string", "description": "The agent's name (create), or which agent to update or delete"},
                    "new_name": {"type": "string", "description": "update: a new name"},
                    "description": {"type": "string", "description": "When to use it (max 500 characters)"},
                    "system_prompt": {"type": "string", "description": "Its role and way of working"},
                    "tools": {"type": "array", "items": {"type": "string"}, "description": "Tool names it may use (leave out: every tool of the account running it)"},
                    "skills": {"type": "array", "items": {"type": "string"}, "description": "Names of skills it always carries"},
                    "model": {"type": "string", "description": "\"auto\" (a top model with quota left), \"fast\", \"strong\" or \"inherit\" (picked among the provider's models of the chat that starts it), or a model name. Leave it out: the chat's"},
                    "subagent_id": {"type": "string", "description": "save_subagent: the temporary subagent to keep"},
                    "id": {"type": "string", "description": "update/delete: the agent's id instead of its name"},
                }),
                &["action"],
            ),
        ),
        LIST_AGENTS => (
            "List all subagents spawned in this conversation with their status (running, waiting, done, error, stopped), preview, message count, and produced artifacts.".to_string(),
            schema(json!({}), &[]),
        ),
        WAIT_AGENTS => (
            "Wait for one, several, or all running subagents in this conversation and return their full outputs and produced artifacts. Set timeout_seconds: 0 to read current progress without waiting, or mode: 'any' to wake up as soon as the first agent finishes.".to_string(),
            schema(
                json!({
                    "ids": {"type": "array", "items": {"type": "string"}, "description": "Optional list of subagent ids or names (omit to target all subagents in this chat)"},
                    "mode": {"type": "string", "enum": ["all", "any"], "description": "'all' (default) waits for all targeted agents to finish; 'any' returns when at least one settles"},
                    "timeout_seconds": {"type": "integer", "description": "Max seconds to wait (default 120, 0 = inspect immediately, max 300)"},
                }),
                &[],
            ),
        ),
        MESSAGE_AGENT => (
            "Send a follow-up message to an existing subagent, reusing its full persisted chat history and context.".to_string(),
            schema(
                json!({
                    "id": {"type": "string", "description": "The subagent's id"},
                    "message": {"type": "string", "description": "Follow-up prompt or question for the subagent"},
                    "background": {"type": "boolean", "description": "If true (default), return immediately while it runs; if false, wait for its reply"},
                    "timeout_seconds": {"type": "integer", "description": "When background is false, max seconds to wait (default 180, max 300)"},
                }),
                &["id", "message"],
            ),
        ),
        STOP_AGENT => (
            "Stop a running subagent cleanly by id.".to_string(),
            schema(
                json!({
                    "id": {"type": "string", "description": "The subagent's id to stop"},
                }),
                &["id"],
            ),
        ),
        ASK => (super::ask::description(), super::ask::parameters()),
        MEMORY => (
            super::memory::MEMORY_DESCRIPTION.to_string(),
            super::memory::memory_parameters(),
        ),
        SEARCH_CHATS => (
            super::memory::SEARCH_DESCRIPTION.to_string(),
            super::memory::search_parameters(),
        ),
        READ_CHAT => (
            super::memory::READ_DESCRIPTION.to_string(),
            super::memory::read_parameters(),
        ),
        GITHUB => (
            super::github::READ_DESCRIPTION.to_string(),
            super::github::read_parameters(),
        ),
        GITHUB_CHANGE => (
            super::github::CHANGE_DESCRIPTION.to_string(),
            super::github::change_parameters(),
        ),
        GITHUB_CLONE => (
            super::github::CLONE_DESCRIPTION.to_string(),
            super::github::clone_parameters(),
        ),
        GITHUB_COMMIT => (
            super::github::COMMIT_DESCRIPTION.to_string(),
            super::github::commit_parameters(),
        ),
        _ => return None,
    };
    Some(ToolSpec {
        name: name.to_string(),
        description,
        parameters,
    })
}

/// `open_app`, checked: the app and the path the window opens.
pub fn open_app(available: &Available, input: &Value) -> Result<String, String> {
    let app_id = text_arg(input, "app")?.trim().to_string();
    let Some(app) = available.apps.iter().find(|app| app.id == app_id) else {
        let ids: Vec<&str> = available.apps.iter().map(|app| app.id.as_str()).collect();
        return Err(format!(
            "{app_id:?} is not an app the person may open; they may open: {}",
            ids.join(", ")
        ));
    };
    let path = input
        .get("path")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|path| !path.is_empty());
    if let Some(path) = path {
        // Only File Station and apps that open files take a path; another
        // would open without it. In its window on the server every app
        // takes one: an app that opens files with its own Open command gets
        // it at its file picker.
        let on_server = available.server_apps && available.has(USE_APP) && app.commands;
        if app.id != "files" && app.opens.is_empty() && !on_server {
            return Err(format!(
                "{} opens no file from a path: open it without one (the person opens files from its own File menu)",
                app.name
            ));
        }
        if !path.starts_with('/') {
            return Err("give the path from the person's home folder, starting with '/'".into());
        }
        // The window opens exactly this path: it must be the one the
        // chat's workspace allows, as written.
        let resolved = available.file_path(path)?;
        if resolved != path {
            return Err(format!("give the path as {resolved}"));
        }
    }
    let line = input
        .get("line")
        .and_then(Value::as_u64)
        .filter(|line| *line > 0);
    if line.is_some() && path.is_none() {
        return Err("a line needs the file's path".into());
    }
    Ok(match (path, line) {
        (Some(path), Some(line)) => {
            format!(
                "{} is open at {path}, line {line}, beside the chat.",
                app.name
            )
        }
        (Some(path), None) => format!("{} is open at {path} beside the chat.", app.name),
        _ => format!("{} is open beside the chat.", app.name),
    })
}

/// An artifact call, checked (see [`ARTIFACT`]).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Artifact {
    pub id: String,
    pub title: String,
    pub kind: String,
    pub language: String,
    pub content: String,
}

/// A name of lowercase letters, digits and dashes from any text.
pub fn slug(text: &str) -> String {
    let mut out = String::new();
    for c in text.chars().flat_map(char::to_lowercase) {
        if c.is_ascii_alphanumeric() {
            out.push(c);
        } else if !out.ends_with('-') && !out.is_empty() {
            out.push('-');
        }
        if out.len() >= 64 {
            break;
        }
    }
    let out = out.trim_end_matches('-').to_string();
    if out.is_empty() {
        "artifact".into()
    } else {
        out
    }
}

pub fn check_artifact(input: &Value) -> Result<Artifact, String> {
    let text = |key: &str| input.get(key).and_then(Value::as_str).unwrap_or("");
    let kind = text("kind").trim().to_ascii_lowercase();
    if !ARTIFACT_KINDS.contains(&kind.as_str()) {
        return Err("kind is one of html, svg, markdown or code".into());
    }
    let content = text("content");
    if content.trim().is_empty() {
        return Err("give the artifact's content".into());
    }
    if content.len() > MAX_ARTIFACT_BYTES {
        return Err(format!(
            "an artifact holds at most {} KB; make it smaller",
            MAX_ARTIFACT_BYTES / 1024
        ));
    }
    if kind == "svg" && !content.to_ascii_lowercase().contains("<svg") {
        return Err("an svg artifact holds an <svg> element".into());
    }
    let title: String = text("title").trim().chars().take(120).collect();
    let title = if title.is_empty() {
        "Untitled".to_string()
    } else {
        title
    };
    let id = match text("id").trim() {
        "" => slug(&title),
        id => slug(id),
    };
    let language: String = text("language").trim().chars().take(40).collect();
    Ok(Artifact {
        id,
        title,
        kind,
        language,
        content: content.to_string(),
    })
}

fn text_arg<'a>(input: &'a Value, key: &str) -> Result<&'a str, String> {
    input
        .get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| format!("missing the text argument '{key}'"))
}

/// What a call is about, in one line (approval cards, activity log).
pub fn summary(name: &str, input: &Value) -> String {
    if name == BROWSER {
        let line: String = browser::describe(input).chars().take(300).collect();
        return format!("{name}: {line}");
    }
    if name == OPEN_APP {
        let app = input.get("app").and_then(Value::as_str).unwrap_or("");
        let path = input.get("path").and_then(Value::as_str).unwrap_or("");
        let line: String = format!("{app} {path}").trim().chars().take(300).collect();
        return format!("{name}: {line}");
    }
    if name == USE_APP {
        let app = input.get("app").and_then(Value::as_str).unwrap_or("");
        let one = |call: &Value| {
            let method = call.get("method").and_then(Value::as_str).unwrap_or("");
            let command = call
                .pointer("/params/command")
                .and_then(Value::as_str)
                .unwrap_or("");
            format!("{method} {command}").trim().to_string()
        };
        let what = match input.get("calls").and_then(Value::as_array) {
            Some(calls) => format!(
                "{} methods: {}",
                calls.len(),
                calls.iter().map(one).collect::<Vec<_>>().join(", ")
            ),
            None => one(input),
        };
        let line: String = format!("{app} {what}").trim().chars().take(300).collect();
        return format!("{name}: {line}");
    }
    let key = match name {
        ARTIFACT => "title",
        RUN_COMMAND | START_BACKGROUND => "command",
        JOB_OUTPUT | JOB_KILL => "job_id",
        SPAWN_AGENT | SKILL | MANAGE_SKILL | MANAGE_AGENT => "name",
        MESSAGE_AGENT | STOP_AGENT => "id",
        WEB_SEARCH | SEARCH_FILES | SEARCH_DOCUMENTS | SEARCH_CHATS => "query",
        MEMORY => "content",
        READ_CHAT => "id",
        FETCH_URL => "url",
        GITHUB_CLONE => "repo",
        GITHUB_COMMIT => "message",
        GITHUB | GITHUB_CHANGE if input.get("graphql").is_some() => "graphql",
        _ => "path",
    };
    let value = input.get(key).and_then(Value::as_str).unwrap_or("");
    let line: String = value.chars().take(300).collect();
    format!("{name}: {line}")
}

/// Keep the start (and for command output the end) of a long result.
pub fn cap(text: &str, max: usize, keep_end: bool) -> String {
    let count = text.chars().count();
    if count <= max {
        return text.to_string();
    }
    if keep_end {
        let head: String = text.chars().take(max / 2).collect();
        let tail: String = text.chars().skip(count - max / 2).collect();
        format!("{head}\n[… {} characters left out …]\n{tail}", count - max)
    } else {
        let head: String = text.chars().take(max).collect();
        format!("{head}\n[… {} more characters left out]", count - max)
    }
}

/// What a tool gives back: text for the model, and for the browser a
/// screenshot the person sees (a file of the chat, `{id, name, mime, kind,
/// size}`).
#[derive(Debug, Default)]
pub struct Output {
    pub text: String,
    pub image: Option<Value>,
}

impl From<String> for Output {
    fn from(text: String) -> Self {
        Self { text, image: None }
    }
}

/// Run one tool call for `user` in the chat `conversation`: the result for
/// the model, or why it failed (also for the model).
pub async fn execute(
    state: &Agent,
    user: &AuthUser,
    available: &Available,
    conversation: &str,
    name: &str,
    input: &Value,
) -> Result<Output, String> {
    execute_kept(state, user, available, conversation, name, input, None).await
}

/// [`execute`]; a command (`run_command`) is kept under `run_id`, so its
/// answer outlives a restart of RAST while it runs (see
/// [`super::run::recover`]).
pub async fn execute_kept(
    state: &Agent,
    user: &AuthUser,
    available: &Available,
    conversation: &str,
    name: &str,
    input: &Value,
    run_id: Option<&str>,
) -> Result<Output, String> {
    if !available.has(name) {
        return Err(format!("the tool {name} is not available to this account"));
    }
    if name == ASK {
        return Err("the person answers these questions in the chat".into());
    }
    if name == BROWSER {
        return browser::act(state, user, conversation, input).await;
    }
    if name == OPEN_APP && available.server_apps && available.has(USE_APP) {
        let text = open_app(available, input)?;
        let app_id = input
            .get("app")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        let path = input
            .get("path")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|path| !path.is_empty());
        // An app that takes commands opens in its window on the server; the
        // others beside the chat, in the person's page.
        if let Some(app) = available
            .apps
            .iter()
            .find(|app| app.id == app_id && app.commands)
        {
            // The person's own window of the app (RAST host API 10), or its
            // window on the server.
            if let Some(answer) = super::desk::open(state, user, conversation, app, path).await {
                return answer.map(Output::from);
            }
            return super::app_window::open(state, user, conversation, app, path)
                .await
                .map(Output::from);
        }
        return Ok(Output::from(text));
    }
    run_tool(state, user, available, conversation, name, input, run_id)
        .await
        .map(Output::from)
}

async fn run_tool(
    state: &Agent,
    user: &AuthUser,
    available: &Available,
    conversation: &str,
    name: &str,
    input: &Value,
    run_id: Option<&str>,
) -> Result<String, String> {
    match name {
        // A group's chat: the group's memory and chats.
        MEMORY | SEARCH_CHATS | READ_CHAT => {
            let group = super::spaces::group_of(&state.db, conversation).await;
            let key = super::spaces::memory_key(group, user.id);
            match name {
                MEMORY => super::memory::tool(&state.db, key, conversation, input).await,
                SEARCH_CHATS => {
                    super::memory::search_chats(&state.db, key, conversation, input).await
                }
                _ => super::memory::read_chat(&state.db, key, input).await,
            }
        }
        GITHUB => super::github::api_tool(state, user, input, true).await,
        GITHUB_CHANGE => super::github::api_tool(state, user, input, false).await,
        GITHUB_CLONE => {
            let dest = match input
                .get("path")
                .and_then(Value::as_str)
                .filter(|p| !p.trim().is_empty())
            {
                Some(path) => Some(available.file_path(path)?),
                None => None,
            };
            super::github::clone_tool(state, user, dest, input).await
        }
        GITHUB_COMMIT => {
            let folder = available.file_path(text_arg(input, "folder")?)?;
            super::github::commit_tool(state, user, folder, input).await
        }
        LIST_FILES => {
            let path = &available.file_path(text_arg(input, "path")?)?;
            let listing = state.host.files_list(user, path).await?;
            if listing.items.is_empty() {
                return Ok(format!("{} is empty.", listing.path));
            }
            let mut lines = Vec::with_capacity(listing.items.len() + 1);
            for item in &listing.items {
                let dir = item.kind == "dir";
                let when = chrono::DateTime::from_timestamp_millis(item.modified_at)
                    .map(|t| {
                        t.with_timezone(&chrono::Local)
                            .format("%Y-%m-%d %H:%M")
                            .to_string()
                    })
                    .unwrap_or_default();
                lines.push(format!(
                    "{}\t{}\t{}\t{}{}",
                    if dir { "dir" } else { "file" },
                    if dir {
                        String::new()
                    } else {
                        human_size(item.size)
                    },
                    when,
                    item.name,
                    if dir { "/" } else { "" },
                ));
            }
            let shown = listing.items.len() as i64;
            if listing.total > shown {
                lines.push(format!("… and {} more", listing.total - shown));
            }
            Ok(lines.join("\n"))
        }
        READ_FILE => {
            let path = &available.file_path(text_arg(input, "path")?)?;
            let preview = state.host.files_read(user, path, READ_BYTES).await?;
            if preview.encoding == "binary" {
                return Err(format!("{path} is not a text file"));
            }
            let mut content = preview.content;
            if preview.truncated {
                content.push_str("\n[… the rest of the file was not read (128 KB limit)]");
            }
            Ok(content)
        }
        SEARCH_DOCUMENTS => {
            super::documents::search(state, user, available.workspace.as_ref(), input).await
        }
        SEARCH_FILES => {
            let query = text_arg(input, "query")?;
            let path = match input.get("path").and_then(Value::as_str) {
                Some(path) => available.file_path(path)?,
                None if available.workspace.is_some() => available.file_path("")?,
                None => "/".to_string(),
            };
            let found = state.host.files_search(user, &path, query).await?;
            if found.items.is_empty() {
                return Ok("Nothing found.".into());
            }
            let mut lines: Vec<String> = found
                .items
                .iter()
                .map(|item| format!("{}{}", item.path, if item.kind == "dir" { "/" } else { "" }))
                .collect();
            if found.truncated || found.total > found.items.len() as i64 {
                lines.push(
                    "… more matches left out; search a smaller folder or a longer name".into(),
                );
            }
            Ok(lines.join("\n"))
        }
        WRITE_FILE => {
            let path = &available.file_path(text_arg(input, "path")?)?;
            let content = text_arg(input, "content")?;
            if content.len() > MAX_WRITE_BYTES {
                return Err(format!(
                    "files are limited to {} MB here",
                    MAX_WRITE_BYTES / 1024 / 1024
                ));
            }
            split_path(path)?;
            let (entry, existed) = state.host.files_write(user, path, content).await?;
            Ok(format!(
                "{} {} ({}).",
                if existed { "Replaced" } else { "Created" },
                entry.path,
                human_size(content.len() as i64)
            ))
        }
        CREATE_FOLDER => {
            let path = &available.file_path(text_arg(input, "path")?)?;
            let entry = state.host.files_mkdir(user, path).await?;
            Ok(format!("Created the folder {}.", entry.path))
        }
        LIST_SERVER_FILES | READ_SERVER_FILE => {
            let path = available.server_path(text_arg(input, "path")?);
            let hidden = guard::hidden_paths(state.host.private_paths());
            let guarded = available.guarded;
            let listing = name == LIST_SERVER_FILES;
            tokio::task::spawn_blocking(move || {
                if listing {
                    list_server(&path, guarded, &hidden)
                } else {
                    read_server(&path, guarded, &hidden)
                }
            })
            .await
            .map_err(|e| e.to_string())?
        }
        RUN_COMMAND => {
            let command = text_arg(input, "command")?;
            let background = input
                .get("background")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            if background {
                let label = input
                    .get("label")
                    .and_then(Value::as_str)
                    .map(str::to_string);
                let timeout = input
                    .get("timeout_seconds")
                    .and_then(Value::as_u64)
                    .map(|n| n.min(u64::from(MAX_COMMAND_SECS)) as u32);
                let snap = state.jobs.start(
                    state.clone(),
                    user.clone(),
                    available.clone(),
                    conversation.to_string(),
                    command.to_string(),
                    label,
                    timeout,
                )?;
                return Ok(serde_json::to_string_pretty(&json!({
                    "jobId": snap.id,
                    "label": snap.label,
                    "status": snap.status.as_str(),
                    "message": format!("Started background job {} ({}). Continue working or call job_output to check/wait.", snap.id, snap.label),
                }))
                .unwrap_or(snap.id));
            }
            let secs = command_secs(available, input);
            let output =
                execute_shell_command(state, user, available, command, secs, run_id).await?;
            Ok(command_answer(available, &output, secs))
        }
        START_BACKGROUND => {
            let command = text_arg(input, "command")?;
            let label = input
                .get("label")
                .and_then(Value::as_str)
                .map(str::to_string);
            let timeout = input
                .get("timeout_seconds")
                .and_then(Value::as_u64)
                .map(|n| n.min(u64::from(MAX_COMMAND_SECS)) as u32);
            let snap = state.jobs.start(
                state.clone(),
                user.clone(),
                available.clone(),
                conversation.to_string(),
                command.to_string(),
                label,
                timeout,
            )?;
            Ok(serde_json::to_string_pretty(&json!({
                "jobId": snap.id,
                "label": snap.label,
                "status": snap.status.as_str(),
                "message": format!("Started background job {} ({}). You can continue working, start more jobs, or call job_output later.", snap.id, snap.label),
            }))
            .unwrap_or(snap.id))
        }
        JOB_LIST => {
            let jobs = state.jobs.list(conversation);
            if jobs.is_empty() {
                return Ok("No background processes in this conversation.".into());
            }
            let list: Vec<Value> = jobs.iter().map(|j| j.json(false)).collect();
            Ok(serde_json::to_string_pretty(&list).unwrap_or_else(|_| "[]".into()))
        }
        JOB_OUTPUT => {
            let job_id = text_arg(input, "job_id")?.trim();
            let wait_secs = input
                .get("wait_seconds")
                .and_then(Value::as_u64)
                .unwrap_or(0)
                .min(300) as u32;
            let max_chars = input
                .get("max_chars")
                .and_then(Value::as_u64)
                .unwrap_or(20_000) as usize;
            let (snap, chunk) = state
                .jobs
                .read_output(conversation, job_id, wait_secs, max_chars)
                .await?;
            Ok(serde_json::to_string_pretty(&json!({
                "jobId": snap.id,
                "label": snap.label,
                "status": snap.status.as_str(),
                "exitCode": snap.exit_code,
                "timedOut": snap.timed_out,
                "error": snap.error,
                "output": chunk,
            }))
            .unwrap_or(chunk))
        }
        JOB_KILL => {
            let job_id = text_arg(input, "job_id")?.trim();
            let snap = state.jobs.kill(state, conversation, job_id)?;
            Ok(format!(
                "Background job {} ({}) is now {}.",
                snap.id,
                snap.label,
                snap.status.as_str()
            ))
        }
        SPAWN_AGENT => {
            let name = input
                .get("name")
                .and_then(Value::as_str)
                .map(str::to_string);
            let task = text_arg(input, "task")?.to_string();
            let context = input
                .get("context")
                .and_then(Value::as_str)
                .map(str::to_string);
            let mode = input
                .get("mode")
                .and_then(Value::as_str)
                .map(str::to_string);
            let agent_id = ["agent", "agent_id"]
                .iter()
                .filter_map(|key| input.get(*key).and_then(Value::as_str))
                .map(str::trim)
                .find(|value| !value.is_empty())
                .map(str::to_string);
            let system_prompt = input
                .get("system_prompt")
                .and_then(Value::as_str)
                .map(str::to_string);
            let model = input
                .get("model")
                .and_then(Value::as_str)
                .map(str::to_string);
            let background = input
                .get("background")
                .and_then(Value::as_bool)
                .unwrap_or(true);
            let timeout = input
                .get("timeout_seconds")
                .and_then(Value::as_u64)
                .unwrap_or(180)
                .min(300) as u32;
            let summary = super::subagents::spawn(
                state,
                user,
                conversation,
                name,
                task,
                context,
                mode,
                agent_id,
                system_prompt,
                model,
                background,
                timeout,
            )
            .await?;
            let mut out = summary.json();
            if !background {
                out["output"] = json!(cap(&summary.full_output, 24_000, false));
            }
            Ok(serde_json::to_string_pretty(&out).unwrap_or(summary.id))
        }
        SKILL => super::library::use_skill(state, input).await,
        MANAGE_SKILL => super::library::manage_skill(state, user, input).await,
        MANAGE_AGENT => super::library::manage_agent(state, user, conversation, input).await,
        LIST_AGENTS => {
            let list = super::subagents::list_for_parent(state, conversation).await?;
            if list.is_empty() {
                return Ok("No subagents have been spawned in this conversation.".into());
            }
            let items: Vec<Value> = list.iter().map(|s| s.json()).collect();
            Ok(serde_json::to_string_pretty(&items).unwrap_or_else(|_| "[]".into()))
        }
        WAIT_AGENTS => {
            let ids: Option<Vec<String>> = input.get("ids").and_then(Value::as_array).map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .map(str::to_string)
                    .collect()
            });
            let mode = input.get("mode").and_then(Value::as_str).unwrap_or("all");
            let timeout = input
                .get("timeout_seconds")
                .and_then(Value::as_u64)
                .unwrap_or(120)
                .min(300) as u32;
            let results =
                super::subagents::wait_for(state, conversation, ids, mode, timeout).await?;
            if results.is_empty() {
                return Ok("No matching subagents found in this conversation.".into());
            }
            let per_agent_cap = (MAX_RESULT / results.len().max(1)).clamp(4000, 20_000);
            let items: Vec<Value> = results
                .iter()
                .map(|s| {
                    let mut v = s.json();
                    v["output"] = json!(cap(&s.full_output, per_agent_cap, false));
                    v
                })
                .collect();
            Ok(serde_json::to_string_pretty(&items).unwrap_or_else(|_| "[]".into()))
        }
        MESSAGE_AGENT => {
            let id = text_arg(input, "id")?.trim();
            let message = text_arg(input, "message")?.to_string();
            let background = input
                .get("background")
                .and_then(Value::as_bool)
                .unwrap_or(true);
            let timeout = input
                .get("timeout_seconds")
                .and_then(Value::as_u64)
                .unwrap_or(180)
                .min(300) as u32;
            let summary = super::subagents::send_followup(
                state,
                user,
                conversation,
                id,
                message,
                background,
                timeout,
            )
            .await?;
            let mut out = summary.json();
            if !background {
                out["output"] = json!(cap(&summary.full_output, 24_000, false));
            }
            Ok(serde_json::to_string_pretty(&out).unwrap_or(summary.id))
        }
        STOP_AGENT => {
            let id = text_arg(input, "id")?.trim();
            let summary = super::subagents::stop(state, user.id, conversation, id).await?;
            Ok(format!(
                "Subagent \"{}\" ({}) is now {}.",
                summary.name, summary.id, summary.status
            ))
        }
        WEB_SEARCH => {
            let query = text_arg(input, "query")?.trim().to_string();
            if query.is_empty() || query.len() > 400 {
                return Err("give a search query (at most 400 characters)".into());
            }
            let config = search_config(&state.db).await;
            let key = config.key(&state.secrets);
            let hits =
                tokio::task::spawn_blocking(move || web_search(&config, key.as_deref(), &query))
                    .await
                    .map_err(|e| e.to_string())??;
            if hits.is_empty() {
                return Ok("No results.".into());
            }
            Ok(hits
                .iter()
                .enumerate()
                .map(|(i, hit)| {
                    format!(
                        "{}. {}\n   {}\n   {}",
                        i + 1,
                        hit.title,
                        hit.url,
                        hit.snippet
                    )
                })
                .collect::<Vec<_>>()
                .join("\n"))
        }
        OPEN_APP => open_app(available, input),
        USE_APP => Err("use_app runs in the person's page".into()),
        ARTIFACT => {
            let artifact = check_artifact(input)?;
            Ok(format!(
                "The person now sees \"{}\" ({}) in the artifact panel beside the chat. To change it, call artifact again with id \"{}\" and the complete new content.",
                artifact.title, artifact.kind, artifact.id
            ))
        }
        FETCH_URL => {
            let url = text_arg(input, "url")?.trim().to_string();
            tokio::task::spawn_blocking(move || fetch_page(&url))
                .await
                .map_err(|e| e.to_string())?
        }
        _ => Err(format!("unknown tool {name}")),
    }
}

fn split_path(path: &str) -> Result<(String, String), String> {
    let trimmed = path.trim().trim_end_matches('/');
    let (dir, name) = trimmed
        .rsplit_once('/')
        .ok_or_else(|| "paths start with '/'".to_string())?;
    if name.is_empty() {
        return Err("give the file's path, including its name".into());
    }
    Ok((
        if dir.is_empty() {
            "/".into()
        } else {
            dir.to_string()
        },
        name.to_string(),
    ))
}

fn human_size(bytes: i64) -> String {
    let b = bytes.max(0) as f64;
    if b < 1024.0 {
        format!("{bytes} B")
    } else if b < 1024.0 * 1024.0 {
        format!("{:.1} KB", b / 1024.0)
    } else if b < 1024.0 * 1024.0 * 1024.0 {
        format!("{:.1} MB", b / 1024.0 / 1024.0)
    } else {
        format!("{:.1} GB", b / 1024.0 / 1024.0 / 1024.0)
    }
}

/// A note after text whose secrets were hidden.
fn with_hidden_note(mut text: String, hidden: usize) -> String {
    if hidden > 0 {
        text.push_str(&format!(
            "\n[{hidden} secret value{} hidden]",
            if hidden == 1 { "" } else { "s" }
        ));
    }
    text
}

/// `list_server_files`: a folder on the server (see [`guard`] when
/// `guarded`).
fn list_server(raw: &str, guarded: bool, hidden: &[std::path::PathBuf]) -> Result<String, String> {
    let dir = if guarded {
        guard::allowed_path(raw, hidden)?
    } else {
        std::fs::canonicalize(raw).map_err(|e| format!("{raw}: {e}"))?
    };
    if !dir.is_dir() {
        return Err(format!(
            "{} is a file; read it with read_server_file",
            dir.display()
        ));
    }
    let mut entries = Vec::new();
    let mut left_out = 0usize;
    for entry in
        std::fs::read_dir(&dir).map_err(|e| format!("cannot list {}: {e}", dir.display()))?
    {
        let Ok(entry) = entry else { continue };
        let name = entry.file_name().to_string_lossy().into_owned();
        if guarded && guard::refusal(&dir.join(&name), hidden).is_some() {
            left_out += 1;
            continue;
        }
        let meta = entry.metadata().ok();
        let is_dir = meta.as_ref().is_some_and(|m| m.is_dir());
        let size = meta
            .as_ref()
            .filter(|_| !is_dir)
            .map(|m| human_size(m.len() as i64))
            .unwrap_or_default();
        let when = meta
            .and_then(|m| m.modified().ok())
            .map(|t| {
                chrono::DateTime::<chrono::Local>::from(t)
                    .format("%Y-%m-%d %H:%M")
                    .to_string()
            })
            .unwrap_or_default();
        entries.push((is_dir, name, size, when));
    }
    entries.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
    let total = entries.len();
    let mut lines: Vec<String> = entries
        .into_iter()
        .take(500)
        .map(|(is_dir, name, size, when)| {
            format!(
                "{}\t{size}\t{when}\t{name}{}",
                if is_dir { "dir" } else { "file" },
                if is_dir { "/" } else { "" }
            )
        })
        .collect();
    if lines.is_empty() {
        lines.push(format!("{} is empty.", dir.display()));
    } else {
        lines.insert(0, format!("{}:", dir.display()));
    }
    if total > 500 {
        lines.push(format!("[{} more not shown]", total - 500));
    }
    if left_out > 0 {
        lines.push(format!(
            "[{left_out} private entr{} left out]",
            if left_out == 1 { "y" } else { "ies" }
        ));
    }
    Ok(lines.join("\n"))
}

/// `read_server_file`: the start of a text file on the server (see
/// [`guard`] when `guarded`).
fn read_server(raw: &str, guarded: bool, hidden: &[std::path::PathBuf]) -> Result<String, String> {
    use std::io::Read;
    let path = if guarded {
        guard::allowed_path(raw, hidden)?
    } else {
        std::fs::canonicalize(raw).map_err(|e| format!("{raw}: {e}"))?
    };
    if path.is_dir() {
        return Err(format!(
            "{} is a folder; list it with list_server_files",
            path.display()
        ));
    }
    let file =
        std::fs::File::open(&path).map_err(|e| format!("cannot read {}: {e}", path.display()))?;
    let size = file.metadata().map(|m| m.len()).unwrap_or(0);
    let mut bytes = Vec::new();
    file.take(READ_BYTES)
        .read_to_end(&mut bytes)
        .map_err(|e| format!("cannot read {}: {e}", path.display()))?;
    if bytes.contains(&0) {
        return Err(format!("{} is not a text file", path.display()));
    }
    let mut text = String::from_utf8_lossy(&bytes).into_owned();
    if guarded {
        if text.contains("PRIVATE KEY-----") {
            return Err(format!(
                "{} cannot be read: it holds a private key",
                path.display()
            ));
        }
        let (clean, count) = guard::redact(&text);
        text = with_hidden_note(clean, count);
    }
    if size > READ_BYTES {
        text.push_str(&format!(
            "\n[only the first {} of {} were read]",
            human_size(READ_BYTES as i64),
            human_size(size as i64)
        ));
    }
    Ok(text)
}

/// A command's time limit in seconds (`timeout_seconds`, within bounds).
/// Shared shell executor used by foreground `run_command` and background jobs.
pub async fn execute_shell_command(
    state: &Agent,
    user: &AuthUser,
    available: &Available,
    command: &str,
    secs: u32,
    run_id: Option<&str>,
) -> Result<RunOutput, String> {
    if command.trim().is_empty() {
        return Err("the command is empty".into());
    }
    if command.len() > crate::terminal::MAX_RUN_COMMAND {
        return Err("the command is too long".into());
    }
    let started_in = available.command(command);
    let result = match available.shell {
        Some(Shell::Root) => {
            // An administrator's commands carry their own GitHub sign-in.
            let env = if state.host.passes_env() {
                crate::github::command_env(state, user.id)
                    .await
                    .unwrap_or_default()
            } else {
                Vec::new()
            };
            state
                .host
                .terminal_run_with(user, &started_in, secs, run_id, &env)
                .await
        }
        Some(Shell::Sandbox) => match state
            .host
            .sandbox_run_kept(user, &started_in, secs, run_id)
            .await
        {
            Err(TerminalError::Refused { code, message })
                if code == "home" || code == "forbidden" =>
            {
                return Err(message)
            }
            other => other,
        },
        Some(Shell::Guest) => {
            let hidden = guard::hidden_paths(state.host.private_paths());
            let script = guard::guest_script(command, secs, &hidden)?;
            if script.len() > crate::terminal::MAX_RUN_COMMAND {
                return Err("the command is too long".into());
            }
            let started = std::time::Instant::now();
            let mut output = state
                .host
                .terminal_run_kept(user, &script, secs + 20, run_id)
                .await;
            if let Ok(output) = &mut output {
                let ran = started.elapsed().as_secs() + 1 >= u64::from(secs);
                if guard::timed_out(output.exit_code) && ran {
                    output.timed_out = true;
                }
            }
            output
        }
        None => return Err("commands are not available to this account".into()),
    };
    match result {
        Ok(output) => Ok(output),
        Err(TerminalError::Off) if available.shell != Some(Shell::Sandbox) => Err(
            "commands on this server need Terminal turned on (sudo rast terminal enable)".into(),
        ),
        Err(TerminalError::Off) => {
            Err("commands need Docker on this server, and it is not running".into())
        }
        Err(TerminalError::Refused { code, .. })
            if code == "invalid" && available.shell != Some(Shell::Sandbox) =>
        {
            Err("the server's terminal helper is older than RAST and cannot run commands yet; an administrator restarts it once with: sudo systemctl restart rast-terminal".into())
        }
        Err(error) => Err(error.to_string()),
    }
}

pub fn command_secs(available: &Available, input: &Value) -> u32 {
    let secs = input
        .get("timeout_seconds")
        .and_then(Value::as_u64)
        .map(|s| s.clamp(1, u64::from(MAX_COMMAND_SECS)) as u32)
        .unwrap_or(COMMAND_SECS);
    // The helper's own limit is the most a guest command plus its start and
    // stop may take.
    if available.shell == Some(Shell::Guest) {
        secs.min(crate::terminal::MAX_RUN_SECS - 20)
    } else {
        secs
    }
}

/// What a command's run tells the model (private places kept out for an
/// account that only reads the server).
pub fn command_answer(available: &Available, output: &RunOutput, secs: u32) -> String {
    if available.guarded {
        let (text, hidden) = guard::redact(&command_result(output, secs));
        with_hidden_note(text, hidden)
    } else {
        command_result(output, secs)
    }
}

pub fn command_result(output: &RunOutput, secs: u32) -> String {
    let mut text = match (output.timed_out, output.exit_code) {
        (true, _) => format!("Stopped after {secs} s (time limit)."),
        (false, Some(code)) => format!("Exit code {code}."),
        (false, None) => "Ended by a signal.".to_string(),
    };
    if !output.stdout.is_empty() {
        text.push('\n');
        text.push_str(output.stdout.trim_end());
    }
    if !output.stderr.trim().is_empty() {
        text.push_str("\n[stderr]\n");
        text.push_str(output.stderr.trim_end());
    }
    if output.stdout.is_empty() && output.stderr.trim().is_empty() {
        text.push_str(" No output.");
    }
    if output.truncated {
        text.push_str("\n[the output was longer; only its first 64 KB per stream were kept]");
    }
    text
}

// --------------------------------------------------------------- web search

/// The search service an administrator connected (`kind` empty: none).
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct SearchConfig {
    /// `brave`, `tavily` or `searxng`.
    #[serde(default)]
    pub kind: String,
    /// SearXNG: the instance's address.
    #[serde(default)]
    pub url: String,
    /// Brave, Tavily: the API key, sealed with the server secret.
    #[serde(default)]
    pub key: String,
}

impl SearchConfig {
    pub fn is_configured(&self) -> bool {
        match self.kind.as_str() {
            "brave" | "tavily" => !self.key.is_empty(),
            "searxng" => !self.url.is_empty(),
            _ => false,
        }
    }

    pub fn key(&self, secrets: &Secrets) -> Option<String> {
        (!self.key.is_empty())
            .then(|| secrets.decrypt_string(&self.key).ok())
            .flatten()
    }

    pub fn public_json(&self, secrets: &Secrets) -> Value {
        let hint = self
            .key(secrets)
            .map(|k| {
                let tail: String = k
                    .chars()
                    .rev()
                    .take(4)
                    .collect::<Vec<_>>()
                    .into_iter()
                    .rev()
                    .collect();
                format!("…{tail}")
            })
            .unwrap_or_default();
        json!({"kind": self.kind, "url": self.url, "hasKey": !self.key.is_empty(), "keyHint": hint, "configured": self.is_configured()})
    }
}

pub async fn search_config(pool: &sqlx::SqlitePool) -> SearchConfig {
    crate::db::get_setting(pool, SETTING_SEARCH)
        .await
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default()
}

pub async fn save_search_config(
    pool: &sqlx::SqlitePool,
    config: &SearchConfig,
) -> crate::error::AppResult<()> {
    crate::db::set_setting(
        pool,
        SETTING_SEARCH,
        &serde_json::to_string(config).unwrap_or_else(|_| "{}".into()),
    )
    .await
}

#[derive(Debug, Clone, PartialEq)]
pub struct SearchHit {
    pub title: String,
    pub url: String,
    pub snippet: String,
}

fn http_config(timeout: Duration, redirects: u32) -> ureq::config::Config {
    ureq::Agent::config_builder()
        .timeout_global(Some(timeout))
        .timeout_connect(Some(Duration::from_secs(10)))
        .user_agent(format!(
            "Mozilla/5.0 (compatible; RAST/{} RAST AI)",
            crate::VERSION
        ))
        .max_redirects(redirects)
        .max_redirects_will_error(false)
        .http_status_as_error(false)
        .proxy(None)
        .build()
}

fn http_agent(timeout: Duration, redirects: u32) -> ureq::Agent {
    http_config(timeout, redirects).new_agent()
}

/// Looks names up like ureq does, and refuses addresses that are not public
/// at the moment of connecting, so a name that answers differently after
/// [`check_public`] (DNS rebinding) cannot lead to this server.
#[derive(Debug, Default)]
struct PublicOnly(ureq::unversioned::resolver::DefaultResolver);

impl ureq::unversioned::resolver::Resolver for PublicOnly {
    fn resolve(
        &self,
        uri: &ureq::http::Uri,
        config: &ureq::config::Config,
        timeout: ureq::unversioned::transport::NextTimeout,
    ) -> Result<ureq::unversioned::resolver::ResolvedSocketAddrs, ureq::Error> {
        let addresses = self.0.resolve(uri, config, timeout)?;
        if let Some(private) = addresses.iter().find(|a| !is_public(a.ip())) {
            return Err(ureq::Error::Io(std::io::Error::new(
                std::io::ErrorKind::PermissionDenied,
                format!("{} is on this server or a private network", private.ip()),
            )));
        }
        Ok(addresses)
    }
}

/// An agent that only connects to public addresses (no proxy, no redirects:
/// [`fetch_page`] follows them itself).
fn public_agent(timeout: Duration) -> ureq::Agent {
    ureq::Agent::with_parts(
        http_config(timeout, 0),
        ureq::unversioned::transport::DefaultConnector::default(),
        PublicOnly::default(),
    )
}

/// [`public_agent`] for the viewer's media ([`crate::view`]): no limit on
/// the whole answer (a video streams for as long as it plays), but on
/// connecting, on the site's answer and on the body.
pub(crate) fn public_media_agent() -> ureq::Agent {
    let config = ureq::Agent::config_builder()
        .timeout_connect(Some(crate::view::CONNECT_TIMEOUT))
        .timeout_recv_response(Some(crate::view::ANSWER_TIMEOUT))
        .timeout_recv_body(Some(crate::view::BODY_TIMEOUT))
        .user_agent(format!(
            "Mozilla/5.0 (compatible; RAST/{} RAST AI)",
            crate::VERSION
        ))
        .max_redirects(0)
        .max_redirects_will_error(false)
        .http_status_as_error(false)
        .proxy(None)
        .build();
    ureq::Agent::with_parts(
        config,
        ureq::unversioned::transport::DefaultConnector::default(),
        PublicOnly::default(),
    )
}

fn encode(value: &str) -> String {
    percent_encoding::utf8_percent_encode(value, percent_encoding::NON_ALPHANUMERIC).to_string()
}

pub fn web_search(
    config: &SearchConfig,
    key: Option<&str>,
    query: &str,
) -> Result<Vec<SearchHit>, String> {
    let agent = http_agent(Duration::from_secs(20), 3);
    let (status, body) = match config.kind.as_str() {
        "brave" => {
            let key = key.ok_or("the web search key cannot be read")?;
            let response = agent
                .get(&format!(
                    "https://api.search.brave.com/res/v1/web/search?count=8&q={}",
                    encode(query)
                ))
                .header("Accept", "application/json")
                .header("X-Subscription-Token", key)
                .call()
                .map_err(|e| format!("cannot reach Brave Search: {e}"))?;
            read_response(response)
        }
        "tavily" => {
            let key = key.ok_or("the web search key cannot be read")?;
            let body = json!({"query": query, "max_results": 8}).to_string();
            let response = agent
                .post("https://api.tavily.com/search")
                .header("Content-Type", "application/json")
                .header("Authorization", &format!("Bearer {key}"))
                .send(body.as_bytes())
                .map_err(|e| format!("cannot reach Tavily: {e}"))?;
            read_response(response)
        }
        "searxng" => {
            let base = config.url.trim_end_matches('/');
            let response = agent
                .get(&format!("{base}/search?format=json&q={}", encode(query)))
                .header("Accept", "application/json")
                .call()
                .map_err(|e| format!("cannot reach SearXNG at {base}: {e}"))?;
            read_response(response)
        }
        _ => return Err("no web search service is connected".into()),
    };
    if !(200..300).contains(&status) {
        return Err(super::provider::refusal(status, &body).replace("provider", "search service"));
    }
    parse_search(&config.kind, &body)
}

fn read_response(response: ureq::http::Response<ureq::Body>) -> (u16, String) {
    let status = response.status().as_u16();
    let mut body = String::new();
    let _ = response
        .into_body()
        .into_reader()
        .take(4 * 1024 * 1024)
        .read_to_string(&mut body);
    (status, body)
}

pub fn parse_search(kind: &str, body: &str) -> Result<Vec<SearchHit>, String> {
    let value: Value = serde_json::from_str(body)
        .map_err(|_| "the search service did not answer JSON".to_string())?;
    let (list, snippet_key) = match kind {
        "brave" => (value.pointer("/web/results"), "description"),
        _ => (value.get("results"), "content"),
    };
    let hits = list
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|item| {
                    let url = item.get("url")?.as_str()?.to_string();
                    let title = item
                        .get("title")
                        .and_then(Value::as_str)
                        .unwrap_or(&url)
                        .to_string();
                    let snippet = item.get(snippet_key).and_then(Value::as_str).unwrap_or("");
                    Some(SearchHit {
                        title: strip_tags(&title),
                        url,
                        snippet: cap(&strip_tags(snippet), 400, false),
                    })
                })
                .take(10)
                .collect()
        })
        .unwrap_or_default();
    Ok(hits)
}

/// Brave marks matches with `<strong>`: plain text.
fn strip_tags(text: &str) -> String {
    let (_, plain) = html_to_text(text);
    plain.replace('\n', " ").trim().to_string()
}

// ---------------------------------------------------------------- web pages

#[derive(Debug, PartialEq)]
pub struct WebUrl {
    pub https: bool,
    pub host: String,
    pub port: u16,
    /// Path and query (from `/`).
    pub rest: String,
}

impl WebUrl {
    pub fn parse(raw: &str) -> Result<Self, String> {
        let raw = raw.trim();
        let (https, after) = if let Some(rest) = strip_prefix_ignore_case(raw, "https://") {
            (true, rest)
        } else if let Some(rest) = strip_prefix_ignore_case(raw, "http://") {
            (false, rest)
        } else {
            return Err("only http:// and https:// addresses can be opened".into());
        };
        if raw.len() > 4000 || raw.chars().any(|c| c.is_whitespace() || c.is_control()) {
            return Err("that is not a web address".into());
        }
        let end = after.find(['/', '?', '#']).unwrap_or(after.len());
        let (authority, rest) = after.split_at(end);
        if authority.contains('@') {
            return Err("addresses with a user name or password are not opened".into());
        }
        let (host, port) = if let Some(inner) = authority.strip_prefix('[') {
            let close = inner.find(']').ok_or("bad IPv6 address")?;
            let port = inner[close + 1..].strip_prefix(':');
            (inner[..close].to_string(), port)
        } else {
            match authority.rsplit_once(':') {
                Some((host, port)) => (host.to_string(), Some(port)),
                None => (authority.to_string(), None),
            }
        };
        let port = match port {
            Some(p) => p.parse::<u16>().map_err(|_| "bad port".to_string())?,
            None if https => 443,
            None => 80,
        };
        let host = host.to_ascii_lowercase();
        if host.is_empty()
            || !host
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | ':'))
        {
            return Err(
                "that is not a web address (international names: use their xn-- form)".into(),
            );
        }
        let rest = rest.split('#').next().unwrap_or("");
        let rest = if rest.is_empty() || rest.starts_with('?') {
            format!("/{rest}")
        } else {
            rest.to_string()
        };
        Ok(Self {
            https,
            host,
            port,
            rest,
        })
    }

    pub fn to_url(&self) -> String {
        let host = if self.host.contains(':') {
            format!("[{}]", self.host)
        } else {
            self.host.clone()
        };
        let default = if self.https { 443 } else { 80 };
        let port = if self.port == default {
            String::new()
        } else {
            format!(":{}", self.port)
        };
        format!(
            "{}://{host}{port}{}",
            if self.https { "https" } else { "http" },
            self.rest
        )
    }

    /// Where a redirect's `Location` points from here.
    pub fn join(&self, location: &str) -> Result<Self, String> {
        let location = location.trim();
        if location.starts_with("http://") || location.starts_with("https://") {
            Self::parse(location)
        } else if let Some(rest) = location.strip_prefix("//") {
            Self::parse(&format!(
                "{}://{rest}",
                if self.https { "https" } else { "http" }
            ))
        } else if location.starts_with('/') {
            Ok(Self {
                rest: location.to_string(),
                ..self.clone_base()
            })
        } else {
            let base = self.rest.split('?').next().unwrap_or("/");
            let dir = &base[..base.rfind('/').map(|i| i + 1).unwrap_or(1)];
            Ok(Self {
                rest: format!("{dir}{location}"),
                ..self.clone_base()
            })
        }
    }

    fn clone_base(&self) -> Self {
        Self {
            https: self.https,
            host: self.host.clone(),
            port: self.port,
            rest: String::new(),
        }
    }
}

fn strip_prefix_ignore_case<'a>(value: &'a str, prefix: &str) -> Option<&'a str> {
    value
        .get(..prefix.len())
        .filter(|start| start.eq_ignore_ascii_case(prefix))
        .map(|_| &value[prefix.len()..])
}

/// Addresses on the public internet (not this server, private networks,
/// link-local, carrier-grade NAT, documentation or reserved ranges).
pub fn is_public(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            let [a, b, ..] = v4.octets();
            !(v4.is_private()
                || v4.is_loopback()
                || v4.is_link_local()
                || v4.is_broadcast()
                || v4.is_documentation()
                || v4.is_unspecified()
                || v4.is_multicast()
                || a == 0
                || a >= 240
                || (a == 100 && (64..128).contains(&b))
                || (a == 198 && (b == 18 || b == 19))
                || (a == 192 && b == 0 && v4.octets()[2] == 0))
        }
        IpAddr::V6(v6) => {
            if let Some(v4) = v6.to_ipv4_mapped() {
                return is_public(IpAddr::V4(v4));
            }
            let first = v6.segments()[0];
            !(v6.is_loopback()
                || v6.is_unspecified()
                || v6.is_multicast()
                || (first & 0xfe00) == 0xfc00
                || (first & 0xffc0) == 0xfe80
                || (first == 0x2001 && v6.segments()[1] == 0x0db8)
                || first == 0x0064)
        }
    }
}

pub(crate) fn check_public(url: &WebUrl) -> Result<(), String> {
    let addresses: Vec<IpAddr> = (url.host.as_str(), url.port)
        .to_socket_addrs()
        .map_err(|e| format!("cannot find {}: {e}", url.host))?
        .map(|a| a.ip())
        .collect();
    if addresses.is_empty() {
        return Err(format!("cannot find {}", url.host));
    }
    if let Some(private) = addresses.iter().find(|ip| !is_public(**ip)) {
        return Err(format!(
            "{} is on this server or a private network ({private}); only public web pages are opened",
            url.host
        ));
    }
    Ok(())
}

/// Read a public web page as text (redirects followed and checked too).
pub fn fetch_page(raw: &str) -> Result<String, String> {
    let mut url = WebUrl::parse(raw)?;
    let agent = public_agent(Duration::from_secs(30));
    for _ in 0..6 {
        check_public(&url)?;
        let address = url.to_url();
        let response = agent
            .get(&address)
            .header(
                "Accept",
                "text/html,application/xhtml+xml,text/plain;q=0.9,application/json;q=0.8,*/*;q=0.5",
            )
            .call()
            .map_err(|e| format!("cannot open {address}: {e}"))?;
        let status = response.status().as_u16();
        if (300..400).contains(&status) {
            let location = response
                .headers()
                .get("location")
                .and_then(|v| v.to_str().ok())
                .ok_or_else(|| format!("{address} redirects without saying where"))?
                .to_string();
            url = url.join(&location)?;
            continue;
        }
        let kind = response
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_ascii_lowercase();
        let mut bytes = Vec::new();
        let _ = response
            .into_body()
            .into_reader()
            .take(3 * 1024 * 1024)
            .read_to_end(&mut bytes);
        if status >= 400 {
            return Err(format!("{address} answered HTTP {status}"));
        }
        let textual = kind.is_empty()
            || kind.starts_with("text/")
            || kind.contains("json")
            || kind.contains("xml")
            || kind.contains("javascript");
        if !textual || bytes.contains(&0) {
            return Err(format!("{address} is not a text page ({kind})"));
        }
        let body = String::from_utf8_lossy(&bytes);
        let html = kind.contains("html") || (kind.is_empty() && body.trim_start().starts_with('<'));
        let (title, text) = if html {
            html_to_text(&body)
        } else {
            (String::new(), body.into_owned())
        };
        let mut out = format!("Address: {address}\n");
        if !title.is_empty() {
            out.push_str(&format!("Title: {title}\n"));
        }
        out.push('\n');
        out.push_str(&text);
        return Ok(cap(&out, MAX_RESULT, false));
    }
    Err("too many redirects".into())
}

/// The title and readable text of an HTML page.
pub fn html_to_text(html: &str) -> (String, String) {
    let lower = html.to_ascii_lowercase();
    let mut title = String::new();
    let mut out = String::with_capacity(html.len() / 3);
    let mut i = 0;
    let bytes = html.as_bytes();
    while i < html.len() {
        if bytes[i] == b'<' {
            if lower[i..].starts_with("<!--") {
                i = lower[i..]
                    .find("-->")
                    .map(|e| i + e + 3)
                    .unwrap_or(html.len());
                continue;
            }
            let end = match lower[i..].find('>') {
                Some(e) => i + e + 1,
                None => break,
            };
            let tag = &lower[i + 1..end - 1];
            let closing = tag.starts_with('/');
            let name: String = tag
                .trim_start_matches('/')
                .chars()
                .take_while(|c| c.is_ascii_alphanumeric())
                .collect();
            if !closing
                && matches!(
                    name.as_str(),
                    "script"
                        | "style"
                        | "noscript"
                        | "svg"
                        | "template"
                        | "iframe"
                        | "head"
                        | "title"
                )
            {
                let close = format!("</{name}");
                let stop = lower[end..]
                    .find(&close)
                    .map(|e| end + e)
                    .unwrap_or(html.len());
                if name == "title" && title.is_empty() {
                    title = collapse(&decode_entities(&html[end..stop]));
                } else if name == "head" {
                    if let Some(t) = lower[end..stop].find("<title") {
                        let start = end + t;
                        if let Some(gt) = lower[start..stop].find('>') {
                            let from = start + gt + 1;
                            let to = lower[from..stop]
                                .find("</title")
                                .map(|e| from + e)
                                .unwrap_or(stop);
                            title = collapse(&decode_entities(&html[from..to]));
                        }
                    }
                }
                i = lower[stop..]
                    .find('>')
                    .map(|e| stop + e + 1)
                    .unwrap_or(html.len());
                continue;
            }
            match name.as_str() {
                "br" => out.push('\n'),
                "li" if !closing => out.push_str("\n- "),
                "p" | "div" | "section" | "article" | "header" | "footer" | "main" | "nav"
                | "aside" | "ul" | "ol" | "table" | "tr" | "pre" | "blockquote" | "form"
                | "figure" | "dl" | "dt" | "dd" => out.push('\n'),
                "h1" | "h2" | "h3" | "h4" | "h5" | "h6" => {
                    out.push_str(if closing { "\n" } else { "\n\n# " })
                }
                "td" | "th" if !closing => out.push_str(" | "),
                _ => {}
            }
            i = end;
            continue;
        }
        let next = lower[i..].find('<').map(|e| i + e).unwrap_or(html.len());
        out.push_str(&decode_entities(&html[i..next]));
        i = next;
    }
    // Spaces from the markup collapse; the lines tags made stay.
    let mut text = String::with_capacity(out.len());
    let mut blank = 0;
    for line in out.lines() {
        let line = collapse(line);
        let line = line.trim_start_matches("| ").trim();
        if line.is_empty() || line == "-" || line == "#" {
            blank += 1;
            if blank == 1 && !text.is_empty() {
                text.push('\n');
            }
            continue;
        }
        blank = 0;
        text.push_str(line);
        text.push('\n');
    }
    (title, text.trim().to_string())
}

fn collapse(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn decode_entities(text: &str) -> String {
    if !text.contains('&') {
        return text.to_string();
    }
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(at) = rest.find('&') {
        out.push_str(&rest[..at]);
        rest = &rest[at..];
        // By bytes: the twelfth may be in the middle of a letter.
        let Some(semi) = rest.bytes().take(12).position(|b| b == b';') else {
            out.push('&');
            rest = &rest[1..];
            continue;
        };
        let entity = &rest[1..semi];
        let decoded = match entity {
            "amp" => Some('&'),
            "lt" => Some('<'),
            "gt" => Some('>'),
            "quot" => Some('"'),
            "apos" | "#39" => Some('\''),
            "nbsp" => Some(' '),
            _ => entity
                .strip_prefix("#x")
                .or_else(|| entity.strip_prefix("#X"))
                .and_then(|hex| u32::from_str_radix(hex, 16).ok())
                .or_else(|| entity.strip_prefix('#').and_then(|d| d.parse().ok()))
                .and_then(char::from_u32),
        };
        match decoded {
            Some(c) => {
                out.push(c);
                rest = &rest[semi + 1..];
            }
            None => {
                out.push('&');
                rest = &rest[1..];
            }
        }
    }
    out.push_str(rest);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn letters_of_several_bytes_after_an_ampersand_are_kept() {
        for text in [
            "R&D and then’s",
            "Bed & Bà Nà lớp",
            "a & 日本語日本語",
            "&éééééé",
            "&😀😀😀",
        ] {
            assert_eq!(decode_entities(text), text);
        }
        assert_eq!(decode_entities("caf&#233; & l&amp;’"), "café & l&’");
        assert_eq!(strip_prefix_ignore_case("httpé://x", "https"), None);
        assert_eq!(strip_prefix_ignore_case("HTTPS://é", "https://"), Some("é"));
    }

    #[test]
    fn allowing_commands_allows_background_commands_too() {
        let all: Vec<String> = ["read_file", "write_file", "run_command"]
            .map(String::from)
            .to_vec();
        assert!(allowed_in(START_BACKGROUND, &all));
        assert!(allowed_in(JOB_KILL, &all));
        assert!(allowed_in(WRITE_FILE, &all));
        assert!(!allowed_in(BROWSER, &all));
        let edit: Vec<String> = ["read_file", "write_file"].map(String::from).to_vec();
        assert!(!allowed_in(START_BACKGROUND, &edit));
        assert!(!allowed_in(RUN_COMMAND, &edit));
        // The person's questions always wait for them.
        assert!(!allowed_in(ASK, &[ASK.to_string()]));
    }

    #[test]
    fn artifacts_are_checked() {
        let ok = check_artifact(&json!({"id": "Budget Calc", "title": " Budget ", "kind": "HTML", "content": "<p>hi</p>"})).unwrap();
        assert_eq!(
            (ok.id.as_str(), ok.title.as_str(), ok.kind.as_str()),
            ("budget-calc", "Budget", "html")
        );
        let derived = check_artifact(
            &json!({"title": "Sales report 2026!", "kind": "markdown", "content": "# x"}),
        )
        .unwrap();
        assert_eq!(derived.id, "sales-report-2026");
        assert!(check_artifact(&json!({"kind": "exe", "content": "x"})).is_err());
        assert!(check_artifact(&json!({"kind": "html", "content": "  "})).is_err());
        assert!(check_artifact(&json!({"kind": "svg", "content": "<p>no picture</p>"})).is_err());
        let big = "x".repeat(MAX_ARTIFACT_BYTES + 1);
        assert!(check_artifact(&json!({"kind": "code", "content": big})).is_err());
        assert_eq!(slug("--"), "artifact");
        let none = json!({});
        assert!(
            !asks_first(ARTIFACT, &none)
                && asks_first(FETCH_URL, &none)
                && asks_first(BROWSER, &none)
        );
    }

    #[test]
    fn open_app_names_the_apps_and_opens_only_those() {
        use super::super::host::HostApp;
        let app = |id: &str, name: &str, opens: &[&str]| HostApp {
            id: id.into(),
            name: name.into(),
            description: format!("{name} does things."),
            opens: opens.iter().map(|o| o.to_string()).collect(),
            commands: false,
            window: String::new(),
        };
        let apps = vec![
            app("files", "File Station", &[]),
            app("notepad", "Notepad", &["text", ".py"]),
        ];
        assert!(open_app_spec(&[], false, false).is_none());
        let spec = open_app_spec(&apps, false, false).unwrap();
        assert!(spec.description.contains(
            "- files (File Station): File Station does things. path: the folder to show"
        ));
        assert!(spec.description.contains(
            "- notepad (Notepad): Notepad does things. path: a file it opens (text, .py)"
        ));
        assert_eq!(
            spec.parameters["properties"]["app"]["enum"],
            json!(["files", "notepad"])
        );
        assert!(!asks_first(OPEN_APP, &json!({})));
        // Led by another account's agent, keeping something for later asks.
        for name in [MEMORY, MANAGE_SKILL, MANAGE_AGENT] {
            assert!(!asks_first_in(name, &json!({}), false), "{name}");
            assert!(asks_first_in(name, &json!({}), true), "{name}");
        }
        assert!(!asks_first_in(ARTIFACT, &json!({}), true));

        let available = Available {
            names: vec![OPEN_APP],
            apps,
            ..Available::default()
        };
        let open = |input: Value| open_app(&available, &input);
        assert_eq!(
            open(json!({"app": "notepad", "path": "/src/main.py", "line": 12})).unwrap(),
            "Notepad is open at /src/main.py, line 12, beside the chat."
        );
        assert_eq!(
            open(json!({"app": "files"})).unwrap(),
            "File Station is open beside the chat."
        );
        assert!(open(json!({"app": "terminal"}))
            .unwrap_err()
            .contains("they may open: files, notepad"));
        assert!(open(json!({"app": "notepad", "path": "src/main.py"}))
            .unwrap_err()
            .contains("starting with '/'"));
        assert!(open(json!({"app": "notepad", "line": 3}))
            .unwrap_err()
            .contains("needs the file's path"));

        // An app that opens no files takes no path.
        let mut photo = app("photocraft", "PhotoCraft", &[]);
        photo.commands = true;
        let available = Available {
            names: vec![OPEN_APP],
            apps: vec![photo.clone()],
            ..Available::default()
        };
        assert!(
            open_app(&available, &json!({"app": "photocraft", "path": "/a.png"}))
                .unwrap_err()
                .contains("PhotoCraft opens no file from a path")
        );
        assert_eq!(
            open_app(&available, &json!({"app": "photocraft"})).unwrap(),
            "PhotoCraft is open beside the chat."
        );
        // In its window on the server it takes the file at its file picker.
        let on_server = Available {
            names: vec![OPEN_APP, USE_APP],
            apps: vec![photo.clone()],
            server_apps: true,
            ..Available::default()
        };
        assert!(open_app(&on_server, &json!({"app": "photocraft", "path": "/a.png"})).is_ok());
        assert!(open_app_spec(&[photo], false, false)
            .unwrap()
            .description
            .contains(
                "- photocraft (PhotoCraft): PhotoCraft does things. Work in it with use_app"
            ));
        assert_eq!(
            summary(OPEN_APP, &json!({"app": "code", "path": "/a.py"})),
            "open_app: code /a.py"
        );
    }

    #[test]
    // Linux paths (/etc/hostname; macOS resolves /var/tmp under /private).
    #[cfg_attr(
        not(target_os = "linux"),
        ignore = "the server guard is for Linux servers"
    )]
    fn server_files_for_people_who_are_not_administrators() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir_in("/var/tmp").unwrap();
        let root = dir.path();
        std::fs::set_permissions(root, std::fs::Permissions::from_mode(0o755)).unwrap();
        let write = |name: &str, text: &str, mode: u32| {
            let path = root.join(name);
            std::fs::write(&path, text).unwrap();
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(mode)).unwrap();
            path.to_string_lossy().into_owned()
        };
        let app = write("app.conf", "port = 80\ndb_password = hunter2\n", 0o644);
        let closed = write("closed.conf", "x", 0o600);
        let named = write("api_token.txt", "abc", 0o644);
        let key = write(
            "deploy",
            "-----BEGIN RSA PRIVATE KEY-----\nMII\n-----END RSA PRIVATE KEY-----\n",
            0o644,
        );
        let private = root.join("rast-data");
        std::fs::create_dir(&private).unwrap();
        std::fs::set_permissions(&private, std::fs::Permissions::from_mode(0o755)).unwrap();
        let hidden = vec![private.clone()];

        let text = read_server(&app, true, &hidden).unwrap();
        assert_eq!(
            text,
            "port = 80\ndb_password = [hidden]\n\n[1 secret value hidden]"
        );
        // Administrators read it as it is.
        assert_eq!(
            read_server(&app, false, &hidden).unwrap(),
            "port = 80\ndb_password = hunter2\n"
        );
        for path in [&closed, &named, &key] {
            assert!(read_server(path, true, &hidden).is_err(), "{path}");
        }
        assert!(read_server(&private.to_string_lossy(), true, &hidden).is_err());
        assert!(read_server("/proc/self/environ", true, &hidden).is_err());
        // Through a link: the real place decides.
        let link = root.join("link");
        std::os::unix::fs::symlink(&private, &link).unwrap();
        assert!(list_server(&link.to_string_lossy(), true, &hidden).is_err());

        let listing = list_server(&root.to_string_lossy(), true, &hidden).unwrap();
        assert!(
            listing.contains("\tapp.conf") && listing.contains("\tclosed.conf"),
            "{listing}"
        );
        assert!(
            !listing.contains("api_token") && !listing.contains("rast-data"),
            "{listing}"
        );
        assert!(
            listing.ends_with("[2 private entries left out]"),
            "{listing}"
        );
        assert!(read_server("/etc/hostname", true, &hidden).is_ok());
    }

    #[test]
    fn only_public_addresses_are_opened() {
        for private in [
            "127.0.0.1",
            "10.1.2.3",
            "192.168.1.1",
            "172.16.0.1",
            "169.254.169.254",
            "100.64.0.1",
            "0.0.0.0",
            "::1",
            "fd00::1",
            "fe80::1",
            "::ffff:127.0.0.1",
        ] {
            assert!(!is_public(private.parse().unwrap()), "{private}");
        }
        for public in ["1.1.1.1", "93.184.216.34", "2606:4700::1111"] {
            assert!(is_public(public.parse().unwrap()), "{public}");
        }
        let err =
            check_public(&WebUrl::parse("http://127.0.0.1:8720/healthz").unwrap()).unwrap_err();
        assert!(err.contains("private network"), "{err}");
        assert!(fetch_page("http://localhost:8720/")
            .unwrap_err()
            .contains("private network"));
        // Also when connecting (a name may answer differently by then).
        let err = public_agent(Duration::from_secs(5))
            .get("http://127.0.0.1:9/")
            .call()
            .unwrap_err()
            .to_string();
        assert!(err.contains("private network"), "{err}");
    }

    #[test]
    fn web_addresses_are_parsed_strictly() {
        let url = WebUrl::parse("HTTPS://Example.com/a/b?x=1#frag").unwrap();
        assert_eq!(
            url,
            WebUrl {
                https: true,
                host: "example.com".into(),
                port: 443,
                rest: "/a/b?x=1".into()
            }
        );
        assert_eq!(url.to_url(), "https://example.com/a/b?x=1");
        assert_eq!(
            WebUrl::parse("http://[::1]:8080").unwrap().to_url(),
            "http://[::1]:8080/"
        );
        assert!(WebUrl::parse("ftp://x").is_err());
        assert!(WebUrl::parse("http://user:pw@example.com/").is_err());
        assert!(WebUrl::parse("file:///etc/passwd").is_err());
        assert_eq!(url.join("/c").unwrap().to_url(), "https://example.com/c");
        assert_eq!(
            url.join("d?y").unwrap().to_url(),
            "https://example.com/a/d?y"
        );
        assert_eq!(
            url.join("//other.org/z").unwrap().to_url(),
            "https://other.org/z"
        );
    }

    #[test]
    fn pages_read_as_text() {
        let (title, text) = html_to_text(
            "<html><head><title>My &amp; Page</title><style>p{}</style></head><body>\
             <h1>Hello</h1><p>One  two<br>three &lt;b&gt; &#x41;</p><script>evil()</script>\
             <ul><li>a</li><li>b</li></ul><!-- hidden --><table><tr><td>x</td><td>y</td></tr></table></body></html>",
        );
        assert_eq!(title, "My & Page");
        assert_eq!(text, "# Hello\n\nOne two\nthree <b> A\n\n- a\n- b\n\nx | y");
    }

    #[test]
    fn search_answers_are_read() {
        let brave = r#"{"web":{"results":[{"title":"Rust <strong>lang</strong>","url":"https://rust-lang.org","description":"A <strong>language</strong>"}]}}"#;
        assert_eq!(
            parse_search("brave", brave).unwrap(),
            vec![SearchHit {
                title: "Rust lang".into(),
                url: "https://rust-lang.org".into(),
                snippet: "A language".into()
            }]
        );
        let tavily = r#"{"results":[{"title":"T","url":"https://t.io","content":"c"}]}"#;
        assert_eq!(parse_search("tavily", tavily).unwrap()[0].snippet, "c");
        assert!(parse_search("searxng", "<html>").is_err());
    }

    #[test]
    fn results_are_capped_and_summarised() {
        assert_eq!(
            cap("abcdef", 4, false),
            "abcd\n[… 2 more characters left out]"
        );
        assert_eq!(
            cap("abcdefgh", 4, true),
            "ab\n[… 4 characters left out …]\ngh"
        );
        assert_eq!(
            summary(RUN_COMMAND, &json!({"command": "ls -la"})),
            "run_command: ls -la"
        );
        assert_eq!(
            split_path("/notes/a.txt").unwrap(),
            ("/notes".into(), "a.txt".into())
        );
        assert_eq!(split_path("/a.txt").unwrap(), ("/".into(), "a.txt".into()));
        assert!(split_path("/").is_err());
        let out = RunOutput {
            exit_code: Some(1),
            stdout: "x\n".into(),
            stderr: "bad\n".into(),
            truncated: false,
            timed_out: false,
        };
        assert_eq!(command_result(&out, 60), "Exit code 1.\nx\n[stderr]\nbad");
    }
}
