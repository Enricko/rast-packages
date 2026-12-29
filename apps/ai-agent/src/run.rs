//! Replies run on the server, one per conversation at a time.
//!
//! A reply goes in steps. Each step streams the model's answer: the run
//! task batches what arrives and publishes it to the account's pages as
//! `ai.delta` events (`{conversationId, messageId, seq, text, reasoning}`:
//! text added to the current step since the previous delta, see
//! [`super::apply_delta`]; `seq` counts up from 1 within a run). When the
//! model asks for tools, their blocks are added and the message is published
//! whole (`ai.message` with `running` and `seq`); calls the owner let run
//! without asking run at once, then the next step starts. A call that needs
//! an answer ends the run with the message `waiting`; answering it
//! (`POST …/tools/{callId}`) starts a new run that goes on from there.
//!
//! The run keeps the reply's blocks for pages that load the conversation
//! meanwhile (`seq` tells which deltas they still need) and stores them at
//! every tool change and when it ends. Stopping marks the reply stopped at
//! once; the provider's thread ends at its next line.
//!
//! A step that fails in passing (a timeout, the network, the provider busy:
//! [`provider::ChatError::transient`]) is tried again after
//! [`Agent::retry_wait`], up to [`RETRY_TRIES`] times in a row; what it had
//! written is taken back first. While it waits the reply's message carries
//! `retry: {attempt, of, inMs, error}` (in `ai.message` and in the
//! conversation); Stop ends the wait, Retry now (`POST …/retry`) cuts it
//! short.

use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicBool, AtomicI64, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};

use serde_json::{json, Value};
use sqlx::{Row, SqlitePool};
use tokio::sync::{mpsc, Notify};

use super::host::Agent;
use super::{
    provider::{self, ChatError, ChatRequest, Delta, Turn},
    tools, Effective,
};
use crate::{
    audit::AuditLog,
    auth::{AuthUser, Role},
    db::now_ms,
};

/// How often streamed text is published.
const PUBLISH_EVERY: Duration = Duration::from_millis(120);
/// Tries again after a passing failure, in a row (a step that works starts
/// the count again).
pub const RETRY_TRIES: u32 = 10;
/// The wait before each try again.
pub const RETRY_WAIT: Duration = Duration::from_secs(30);

/// What a reply used so far.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Tally {
    pub input: i64,
    pub output: i64,
    /// Input read back from the provider's cache (part of `input`).
    pub cache_read: i64,
    /// The last step's input and output: how full the model's context is.
    pub context: i64,
    /// Time spent writing (from the first word of each step to its end).
    pub writing_ms: i64,
}

impl Tally {
    /// A stored reply's, to go on from (after an answer to a tool request).
    pub fn of(message: &super::Message) -> Self {
        Self {
            input: message.input_tokens,
            output: message.output_tokens,
            cache_read: message.cache_read_tokens,
            context: message.context_tokens,
            writing_ms: message.writing_ms,
        }
    }

    /// Add one step.
    pub fn add(&mut self, usage: &provider::Usage, writing_ms: i64) {
        let input = usage.input.max(0);
        let output = usage.output.max(0);
        self.input += input;
        self.output += output;
        self.cache_read += usage.cache_read.clamp(0, input);
        self.context = input + output;
        self.writing_ms += writing_ms.max(0);
    }
}

/// A reply waiting to try its step again.
#[derive(Debug, Clone)]
pub struct Retry {
    /// This try again, from 1 to [`RETRY_TRIES`].
    pub attempt: u32,
    /// When it starts (ms).
    pub at: i64,
    /// What failed.
    pub error: String,
}

impl Retry {
    /// As pages get it: the time left rather than a time on the server's clock.
    pub fn json(&self, now: i64) -> Value {
        json!({
            "attempt": self.attempt,
            "of": RETRY_TRIES,
            "inMs": (self.at - now).max(0),
            "error": self.error,
        })
    }
}

/// What a running reply has so far.
#[derive(Debug, Clone, Default)]
pub struct Snapshot {
    pub blocks: Vec<Value>,
    /// Deltas published so far in this run.
    pub seq: u64,
    /// Waiting to try the step again.
    pub retry: Option<Retry>,
}

#[derive(Debug, Default)]
pub struct Active {
    message_id: AtomicI64,
    cancel: Arc<AtomicBool>,
    stopped: Notify,
    /// Retry now: ends the wait before a try again.
    retry_now: Notify,
    snapshot: Mutex<Snapshot>,
    /// The blocks pages last heard (live events carry what changed since).
    published: Mutex<Vec<Value>>,
}

impl Active {
    pub fn message_id(&self) -> i64 {
        self.message_id.load(Ordering::Relaxed)
    }

    pub fn snapshot(&self) -> Snapshot {
        self.snapshot.lock().map(|s| s.clone()).unwrap_or_default()
    }

    fn with<T>(&self, f: impl FnOnce(&mut Snapshot) -> T) -> T {
        let mut snapshot = match self.snapshot.lock() {
            Ok(s) => s,
            Err(poisoned) => poisoned.into_inner(),
        };
        f(&mut snapshot)
    }

    fn cancelled(&self) -> bool {
        self.cancel.load(Ordering::Relaxed)
    }
}

#[derive(Debug, Default)]
pub struct Runs {
    active: Mutex<HashMap<String, Arc<Active>>>,
    /// Held while answering tool requests, sending, or stopping a waiting
    /// reply: one change to a waiting reply at a time.
    pub decide: tokio::sync::Mutex<()>,
    /// `use_app` calls waiting for the person's page.
    pub pages: super::use_app::Pages,
}

impl Runs {
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    pub fn get(&self, conversation_id: &str) -> Option<Arc<Active>> {
        self.active.lock().ok()?.get(conversation_id).cloned()
    }

    pub fn running(&self, conversation_id: &str) -> bool {
        self.get(conversation_id).is_some()
    }

    /// Claim the conversation for a new run (`None`: one is running).
    pub fn reserve(self: &Arc<Self>, conversation_id: &str) -> Option<Reservation> {
        let mut active = self.active.lock().ok()?;
        if active.contains_key(conversation_id) {
            return None;
        }
        let run = Arc::new(Active::default());
        active.insert(conversation_id.to_string(), run.clone());
        Some(Reservation {
            runs: self.clone(),
            conversation_id: conversation_id.to_string(),
            run,
            armed: true,
        })
    }

    /// Stop the conversation's reply. Returns whether one was running.
    pub fn stop(&self, conversation_id: &str) -> bool {
        match self.get(conversation_id) {
            Some(run) => {
                run.cancel.store(true, Ordering::Relaxed);
                run.stopped.notify_one();
                true
            }
            None => false,
        }
    }

    /// Try the waiting step again now. Returns whether one was waiting.
    pub fn retry_now(&self, conversation_id: &str) -> bool {
        match self.get(conversation_id) {
            Some(run) if run.snapshot().retry.is_some() => {
                run.retry_now.notify_one();
                true
            }
            _ => false,
        }
    }

    fn finish(&self, conversation_id: &str, run: &Arc<Active>) {
        if let Ok(mut active) = self.active.lock() {
            if active
                .get(conversation_id)
                .is_some_and(|current| Arc::ptr_eq(current, run))
            {
                active.remove(conversation_id);
                // Its live windows say the work ended.
                crate::live::reply_ended(conversation_id);
            }
        }
    }
}

/// A claimed conversation; released when dropped before [`Reservation::start`].
pub struct Reservation {
    runs: Arc<Runs>,
    conversation_id: String,
    run: Arc<Active>,
    armed: bool,
}

impl Drop for Reservation {
    fn drop(&mut self) {
        if self.armed {
            self.runs.finish(&self.conversation_id, &self.run);
        }
    }
}

/// Who and what a reply is for.
pub struct ReplyJob {
    pub owner: AuthUser,
    pub conversation_id: String,
    /// Present when this conversation is a child subagent of a parent chat.
    pub parent_id: Option<String>,
    pub message_id: i64,
    pub provider_id: String,
    /// The provider's account answering (the provider itself, or one of
    /// its other accounts); another takes over when it reaches a limit, and
    /// with round robin for each step.
    pub account_id: String,
    /// Accounts that reached a limit in this reply (left out of its next
    /// steps).
    pub tried: Vec<String>,
    pub model: String,
    /// Its messages: the conversation before this reply.
    pub request: ChatRequest,
    pub tools: tools::Available,
    /// Tools the owner let run without asking in this chat.
    pub allowed_tools: Vec<String>,
    /// Another account's agent leads this reply (see
    /// `api::ai::reply_job`): none run without asking, and keeping something
    /// for later chats (memory, skills, agents) asks first too.
    pub led_by_other: bool,
    /// The reply so far (empty for a new one).
    pub blocks: Vec<Value>,
    pub limits: Effective,
    /// Tokens the reply used before this run.
    pub tokens: Tally,
    /// The chat's title from its first message, while the model's first
    /// answer is to name the chat (see [`super::naming`]).
    pub naming: Option<String>,
}

impl Reservation {
    /// The owner stopped the reply before it started.
    pub fn cancelled(&self) -> bool {
        self.run.cancelled()
    }

    /// Write the reply (stored as message `job.message_id`) in the background.
    pub fn start(mut self, state: Agent, job: ReplyJob) {
        self.armed = false;
        self.run.message_id.store(job.message_id, Ordering::Relaxed);
        self.run.with(|s| s.blocks = job.blocks.clone());
        if let Ok(mut published) = self.run.published.lock() {
            *published = job.blocks.clone();
        }
        let runs = self.runs.clone();
        let run = self.run.clone();
        tokio::spawn(async move {
            let conversation_id = job.conversation_id.clone();
            reply(&state, &runs, &run, job).await;
            runs.finish(&conversation_id, &run);
        });
    }
}

enum End {
    Done,
    Waiting,
    Stopped,
    Failed(String),
}

enum Step {
    Answered {
        calls: Vec<provider::ToolCall>,
        usage: provider::Usage,
        quota: provider::limits::Quota,
        /// Time spent writing.
        ms: i64,
    },
    Stopped(provider::Usage, i64),
    Failed {
        error: ChatError,
        wrote: bool,
    },
}

async fn reply(state: &Agent, runs: &Runs, run: &Arc<Active>, mut job: ReplyJob) {
    let history = std::mem::take(&mut job.request.messages);
    let mut tokens = job.tokens;
    let mut tools_on = !job.request.tools.is_empty();
    // A reply runs until the model is done (or the owner stops it): the chat
    // is fitted into the model's window before each step.
    let budget = super::context::budget(&job.model, job.request.system.len());
    let mut pictures_on = super::context::sees_images(&job.model);
    // Tries again since the last step that worked.
    let mut retries = 0u32;
    // The account for the first step was just picked (and after a limit,
    // the next one): round robin's turn goes on from the step after.
    let mut account_picked = true;
    let end = loop {
        if !std::mem::take(&mut account_picked) {
            take_turn(state, &mut job).await;
        }
        if !run_allowed_tools(state, run, &job, tokens).await || run.cancelled() {
            break End::Stopped;
        }
        if !job.owner.is_admin() {
            if let Err(error) = super::check_allowance(&state.db, job.owner.id, &job.limits).await {
                break End::Failed(error.public_message());
            }
        }
        let mut request = job.request.clone();
        if !tools_on {
            request.tools.clear();
        }
        request.messages = history.clone();
        let before = run.snapshot().blocks;
        request
            .messages
            .extend(super::turns_of(&Value::Array(before.clone())));
        super::context::fit(&mut request.messages, budget);
        let pictures = if pictures_on && tools_on {
            super::context::show_pictures(
                &mut request.messages,
                &super::context::pictures(&before),
                state.data_dir(),
                job.owner.id,
            )
            .await
        } else {
            0
        };
        let notices = super::notices::take(state, &job.conversation_id).await;
        if !notices.is_empty() {
            request
                .system
                .push_str("\n\n# Background Updates Since Last Step\n");
            for note in notices {
                request.system.push_str("- ");
                request.system.push_str(&note);
                request.system.push('\n');
            }
        }
        match stream_step(state, run, &job, request).await {
            Step::Stopped(usage, ms) => {
                count(state, &job, &mut tokens, usage, ms).await;
                break End::Stopped;
            }
            Step::Failed { error, wrote } if error.limit.is_some() => {
                let limit = error.limit.clone().unwrap_or_else(|| unreachable!());
                let limited_account = job.account_id.clone();
                let until = super::accounts::reached(
                    &state.db,
                    &limited_account,
                    &job.model,
                    &limit,
                    now_ms(),
                )
                .await;
                job.tried.push(limited_account.clone());
                // With every other account out too, ask the providers that
                // say what is left: a refusal's reset can outlast the real one.
                if !wrote
                    && (next_account(state, &mut job).await
                        || (crate::api::ai::recheck_accounts(state, &job.provider_id, &job.tried)
                            .await
                            && next_account(state, &mut job).await))
                {
                    tracing::info!(provider = %job.provider_id, from = %limited_account, account = %job.account_id, reason = %limit.reason, "AI account reached a limit; the next account answers");
                    account_picked = true;
                    continue;
                }
                break End::Failed(limited(state, &job, error.message, until).await);
            }
            Step::Failed { error, wrote } if error.tools_refused && tools_on && !wrote => {
                tracing::info!(model = %job.model, error = %error.message, "AI model refused tools; answering without them");
                tools_on = false;
            }
            Step::Failed { error, wrote } if pictures > 0 && !wrote && !error.transient => {
                tracing::info!(model = %job.model, error = %error.message, "AI model refused the window pictures; going on without them");
                pictures_on = false;
            }
            Step::Failed { error, wrote } if error.transient && retries < RETRY_TRIES => {
                retries += 1;
                tracing::info!(provider = %job.provider_id, attempt = retries, error = %error.message, "AI reply failed in passing; trying again");
                if wrote {
                    // What the failed step wrote goes; the try writes it anew.
                    run.with(|s| s.blocks = before);
                }
                if !wait_to_retry(state, run, &job, tokens, retries, &error.message).await {
                    break End::Stopped;
                }
            }
            Step::Failed { error, .. } if error.transient => {
                break End::Failed(format!(
                    "{} (tried again {RETRY_TRIES} times, {} seconds apart)",
                    error.message.trim_end_matches('.'),
                    state.retry_wait.as_secs()
                ))
            }
            Step::Failed { error, .. } => break End::Failed(error.message),
            Step::Answered {
                calls,
                usage,
                quota,
                ms,
            } => {
                retries = 0;
                super::accounts::merge_quota(&state.db, &job.account_id, &quota).await;
                count(state, &job, &mut tokens, usage, ms).await;
                if let Some(title) = job.naming.take() {
                    super::naming::start(
                        state,
                        &job,
                        title,
                        &history,
                        &calls,
                        &run.snapshot().blocks,
                    );
                }
                if calls.is_empty() {
                    break End::Done;
                }
                let waiting = run.with(|s| {
                    for call in &calls {
                        let status = if !job.tools.has(&call.name) {
                            "error"
                        } else if !tools::asks_first_in(&call.name, &call.input, job.led_by_other)
                            || tools::allowed_in(&call.name, &job.allowed_tools)
                        {
                            "allowed"
                        } else {
                            "pending"
                        };
                        let mut block = super::tool_block(call, status);
                        if status == "error" {
                            block["error"] = json!(if tools::is_tool(&call.name) {
                                format!("the tool {} is not available to this account", call.name)
                            } else {
                                format!("there is no tool called {:?}", call.name)
                            });
                        }
                        s.blocks.push(block);
                    }
                    s.blocks.iter().any(|b| b["status"] == "pending")
                });
                if waiting {
                    break End::Waiting;
                }
                progress(state, run, &job, tokens).await;
            }
        }
    };

    let (status, error) = match end {
        End::Done => ("done", String::new()),
        End::Waiting => ("waiting", String::new()),
        End::Stopped => ("stopped", String::new()),
        End::Failed(error) => ("error", error),
    };
    if status != "waiting" {
        // Calls that will not run now.
        run.with(|s| {
            for block in s.blocks.iter_mut().filter(|b| super::is_tool_block(b)) {
                if matches!(
                    block["status"].as_str(),
                    Some("pending" | "allowed" | "running")
                ) {
                    block["status"] = json!("skipped");
                }
            }
        });
    }
    let content = Value::Array(run.snapshot().blocks);
    let finished = (status != "waiting").then(now_ms);
    if let Err(e) = store(&state.db, &job, &content, status, &error, tokens, finished).await {
        tracing::warn!(error = %e, "could not store an AI reply");
    }
    // Stored and counted: the conversation takes the next message now
    // (before pages hear the reply ended and send one).
    runs.finish(&job.conversation_id, run);
    publish_message(state, run, &job, false, 0, None).await;
    if status == "done" {
        super::next::start(
            state,
            &job,
            &history,
            content.as_array().map(Vec::as_slice).unwrap_or(&[]),
        );
    }
    if let Ok(Some(conversation)) = super::conversation(&state.db, &job.conversation_id).await {
        state.host.publish_user_and_admin(
            "ai.conversation",
            job.owner.id,
            json!({ "conversation": conversation.json(Some(&job.owner.username), false) }),
        );
        if let Some(parent_id) = conversation.parent_id.as_deref() {
            let summary = super::subagents::summarize_child(state, &conversation).await;
            let news = state.subagents.notify_finished(
                parent_id,
                &summary.id,
                &summary.name,
                &summary.status,
                &summary.output_preview,
            );
            super::subagents::publish_subagent(state, job.owner.id, &summary);
            // One that waits for the person's answer: the chat above says so.
            let news = if status == "waiting" {
                format!(
                    "Subagent \"{}\" ({}) waits for the person to answer a request in its chat (they open it from the Agents button).",
                    summary.name, summary.id
                )
            } else {
                news
            };
            super::notices::add(
                state,
                parent_id,
                super::notices::SUBAGENT,
                &news,
                job.owner.id,
            )
            .await;
            super::notices::kick(state, parent_id);
        }
    }
    // News that came while this reply wrote its last step.
    if status == "done" {
        super::notices::kick(state, &job.conversation_id);
    }
}

/// Whether a call works in an app's window on the server: `use_app`, and
/// `open_app` of an app that takes commands.
fn server_call(available: &tools::Available, block: &Value) -> bool {
    let app = block["input"]["app"].as_str().unwrap_or("").trim();
    match block["name"].as_str().unwrap_or("") {
        tools::USE_APP => true,
        tools::OPEN_APP => available.apps.iter().any(|a| a.id == app && a.commands),
        _ => false,
    }
}

/// Run the calls the owner allowed, in order. False when stopped.
async fn run_allowed_tools(
    state: &Agent,
    run: &Arc<Active>,
    job: &ReplyJob,
    tokens: Tally,
) -> bool {
    loop {
        if run.cancelled() {
            return false;
        }
        let on_server = job.tools.server_apps && job.tools.has(tools::USE_APP);
        let keeps_runs = state.host.keeps_runs();
        // Collect a batch: either all consecutive parallel-safe allowed tools
        // so they execute simultaneously, or a single sequential tool.
        let batch = run.with(|s| {
            let first = s
                .blocks
                .iter()
                .position(|b| super::is_tool_block(b) && b["status"] == "allowed")?;
            let first_name = s.blocks[first]["name"].as_str().unwrap_or("");
            let mut indices = vec![first];
            if tools::is_parallel_safe(first_name) {
                for (i, b) in s.blocks.iter().enumerate().skip(first + 1) {
                    if !super::is_tool_block(b) {
                        continue;
                    }
                    if b["status"] != "allowed" {
                        continue;
                    }
                    let n = b["name"].as_str().unwrap_or("");
                    if tools::is_parallel_safe(n) {
                        indices.push(i);
                    } else {
                        break;
                    }
                }
            }
            let mut items = Vec::with_capacity(indices.len());
            for at in indices {
                s.blocks[at]["status"] = json!("running");
                if on_server && server_call(&job.tools, &s.blocks[at]) {
                    s.blocks[at]["server"] = json!(true);
                }
                if keeps_runs && s.blocks[at]["name"] == tools::RUN_COMMAND {
                    let is_bg = s.blocks[at]["input"]
                        .get("background")
                        .and_then(Value::as_bool)
                        .unwrap_or(false);
                    if !is_bg {
                        s.blocks[at]["runId"] = json!(run_id(job.message_id, at));
                        s.blocks[at]["runOn"] = json!(match job.tools.shell {
                            Some(tools::Shell::Sandbox) => "sandbox",
                            _ => "terminal",
                        });
                    }
                }
                items.push((
                    at,
                    s.blocks[at]["name"].as_str().unwrap_or("").to_string(),
                    s.blocks[at]["input"].clone(),
                    s.blocks[at]["id"].as_str().unwrap_or("").to_string(),
                    s.blocks[at]["runId"].as_str().map(str::to_string),
                ));
            }
            Some(items)
        });
        let Some(batch) = batch else {
            return true;
        };

        if batch.len() == 1 {
            let (at, name, input, call_id, kept) = batch.into_iter().next().unwrap();
            let page = (name == tools::USE_APP && job.tools.has(tools::USE_APP) && !on_server)
                .then(|| {
                    state
                        .ai
                        .pages
                        .wait(&job.conversation_id, &call_id, job.owner.id)
                });
            progress(state, run, job, tokens).await;
            let outcome = tokio::select! {
                biased;
                _ = run.stopped.notified() => None,
                result = async {
                    match page {
                        Some(answer) => super::use_app::run(state, &job.owner, &job.tools, &job.conversation_id, &input, answer).await,
                        None if on_server && name == tools::USE_APP => match super::desk::use_app(state, &job.owner, &job.tools, &job.conversation_id, &input).await {
                            // The person's own window of the app (RAST host API 10).
                            Some(answer) => answer,
                            None => super::app_window::use_app(state, &job.owner, &job.tools, &job.conversation_id, &input).await,
                        },
                        None => tools::execute_kept(state, &job.owner, &job.tools, &job.conversation_id, &name, &input, kept.as_deref()).await,
                    }
                } => Some(result),
            };
            if name == tools::USE_APP {
                state.ai.pages.forget(&job.conversation_id, &call_id);
            }
            let stopped = outcome.is_none();
            let failed = !matches!(outcome, Some(Ok(_)));
            let document = (on_server
                && server_call(&job.tools, &json!({"name": name, "input": input})))
            .then(|| input.get("app").and_then(Value::as_str))
            .flatten()
            .and_then(|app| super::app_window::document(&job.conversation_id, app));
            // The work is in the person's own window of the app (the card
            // brings it forward).
            let in_person = name == tools::USE_APP
                && input
                    .get("app")
                    .and_then(Value::as_str)
                    .is_some_and(|app| super::desk::placed(&job.conversation_id, app));
            run.with(|s| {
                let block = &mut s.blocks[at];
                if let Some(path) = &document {
                    block["document"] = json!(path);
                }
                if in_person {
                    block["place"] = json!("desk");
                }
                match outcome {
                    Some(Ok(output)) => {
                        block["status"] = json!("done");
                        block["output"] = json!(tools::cap(
                            &output.text,
                            tools::MAX_RESULT,
                            name == tools::RUN_COMMAND
                        ));
                        if let Some(image) = output.image {
                            block["image"] = image;
                        }
                    }
                    Some(Err(error)) => {
                        block["status"] = json!("error");
                        block["error"] = json!(tools::cap(&error, 4000, false));
                    }
                    None => {
                        block["status"] = json!("error");
                        block["error"] = json!("Stopped while it ran.");
                    }
                }
            });
            let mut log = AuditLog::new(format!("ai.tool.{name}"))
                .actor(&job.owner)
                .object("ai_conversation", &job.conversation_id)
                .path(tools::summary(&name, &input));
            log = if failed { log.failure() } else { log.success() };
            state.host.audit(log).await;
            progress(state, run, job, tokens).await;
            if stopped {
                return false;
            }
        } else {
            // Execute all parallel-safe tools simultaneously!
            progress(state, run, job, tokens).await;
            let futs = batch.iter().map(|(_, name, input, _, kept)| {
                let state = state.clone();
                let owner = job.owner.clone();
                let avail = job.tools.clone();
                let conv = job.conversation_id.clone();
                let name = name.clone();
                let input = input.clone();
                let kept = kept.clone();
                async move {
                    tools::execute_kept(
                        &state,
                        &owner,
                        &avail,
                        &conv,
                        &name,
                        &input,
                        kept.as_deref(),
                    )
                    .await
                }
            });
            let outcomes = tokio::select! {
                biased;
                _ = run.stopped.notified() => None,
                results = futures::future::join_all(futs) => Some(results),
            };
            let stopped = outcomes.is_none();
            let results: Vec<Option<Result<tools::Output, String>>> = match outcomes {
                Some(list) => list.into_iter().map(Some).collect(),
                None => (0..batch.len()).map(|_| None).collect(),
            };
            run.with(|s| {
                for ((at, name, _, _, _), outcome) in batch.iter().zip(results.iter()) {
                    let block = &mut s.blocks[*at];
                    match outcome {
                        Some(Ok(output)) => {
                            block["status"] = json!("done");
                            block["output"] = json!(tools::cap(
                                &output.text,
                                tools::MAX_RESULT,
                                name == tools::RUN_COMMAND
                            ));
                            if let Some(image) = &output.image {
                                block["image"] = image.clone();
                            }
                        }
                        Some(Err(error)) => {
                            block["status"] = json!("error");
                            block["error"] = json!(tools::cap(error, 4000, false));
                        }
                        None => {
                            block["status"] = json!("error");
                            block["error"] = json!("Stopped while it ran.");
                        }
                    }
                }
            });
            for ((_, name, input, _, _), outcome) in batch.iter().zip(results.iter()) {
                let failed = !matches!(outcome, Some(Ok(_)));
                let mut log = AuditLog::new(format!("ai.tool.{name}"))
                    .actor(&job.owner)
                    .object("ai_conversation", &job.conversation_id)
                    .path(tools::summary(name, input));
                log = if failed { log.failure() } else { log.success() };
                state.host.audit(log).await;
            }
            progress(state, run, job, tokens).await;
            if stopped {
                return false;
            }
        }
    }
}

/// One model call: stream its answer into the current step.
async fn stream_step(
    state: &Agent,
    run: &Arc<Active>,
    job: &ReplyJob,
    request: ChatRequest,
) -> Step {
    let prompt_chars =
        request.system.len() + request.messages.iter().map(Turn::chars).sum::<usize>();
    let (tx, mut rx) = mpsc::unbounded_channel::<Delta>();
    let cancel = run.cancel.clone();
    let started = std::time::Instant::now();
    // The first word: writing starts (the wait before it is reading).
    let mut first: Option<std::time::Instant> = None;
    let mut reading = tokio::task::spawn_blocking(move || {
        provider::stream_chat(&request, &cancel, &mut |delta| {
            let _ = tx.send(delta);
        })
    });
    let mut wrote = 0usize;
    let mut pending_text = String::new();
    let mut pending_reasoning = String::new();
    let mut ticker = tokio::time::interval(PUBLISH_EVERY);
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let publish = |pending_text: &mut String, pending_reasoning: &mut String| {
        if pending_text.is_empty() && pending_reasoning.is_empty() {
            return;
        }
        let seq = run.with(|s| {
            super::apply_delta(&mut s.blocks, pending_text, pending_reasoning);
            s.seq += 1;
            s.seq
        });
        state.host.publish_user_and_admin(
            "ai.delta",
            job.owner.id,
            json!({
                "conversationId": job.conversation_id,
                "parentId": job.parent_id,
                "messageId": job.message_id,
                "seq": seq,
                "text": pending_text,
                "reasoning": pending_reasoning,
            }),
        );
        pending_text.clear();
        pending_reasoning.clear();
    };
    let result = loop {
        tokio::select! {
            biased;
            _ = run.stopped.notified() => break None,
            delta = rx.recv() => match delta {
                Some(Delta::Text(t)) => { first.get_or_insert_with(std::time::Instant::now); wrote += t.len(); pending_text.push_str(&t); }
                Some(Delta::Reasoning(r)) => { first.get_or_insert_with(std::time::Instant::now); wrote += r.len(); pending_reasoning.push_str(&r); }
                None => {
                    // The reader is done (its sender dropped): take its result.
                    break Some((&mut reading).await.unwrap_or_else(|e| {
                        Err(format!("the reply stopped unexpectedly: {e}").into())
                    }));
                }
            },
            _ = ticker.tick() => publish(&mut pending_text, &mut pending_reasoning),
        }
    };
    publish(&mut pending_text, &mut pending_reasoning);
    let ms = first.unwrap_or(started).elapsed().as_millis() as i64;
    // Tokens the provider reported; otherwise about four characters each,
    // when anything was written (a refused request costs nothing).
    let tokens = |usage: provider::Usage, extra: usize| {
        if !usage.is_empty() {
            usage
        } else if wrote + extra > 0 {
            provider::Usage {
                input: (prompt_chars / 4) as i64,
                output: ((wrote + extra) / 4).max(1) as i64,
                ..Default::default()
            }
        } else {
            provider::Usage::default()
        }
    };
    match result {
        None => Step::Stopped(tokens(provider::Usage::default(), 0), ms),
        Some(Ok(outcome)) if run.cancelled() => Step::Stopped(tokens(outcome.usage, 0), ms),
        Some(Ok(outcome)) => {
            let call_chars: usize = outcome
                .calls
                .iter()
                .map(|c| c.name.len() + c.input.to_string().len())
                .sum();
            Step::Answered {
                usage: tokens(outcome.usage, call_chars),
                calls: outcome.calls,
                quota: outcome.quota,
                ms,
            }
        }
        Some(Err(error)) => Step::Failed {
            error,
            wrote: wrote > 0,
        },
    }
}

async fn count(
    state: &Agent,
    job: &ReplyJob,
    tokens: &mut Tally,
    usage: provider::Usage,
    writing_ms: i64,
) {
    if usage.is_empty() {
        return;
    }
    tokens.add(&usage, writing_ms);
    match super::record_usage(
        &state.db,
        job.owner.id,
        &job.provider_id,
        &job.account_id,
        &job.model,
        &usage,
    )
    .await
    {
        // The reply's estimate grows with each step (also across a pause
        // for a tool answer).
        Ok(estimate) if estimate > 0 => {
            let added = sqlx::query(
                "UPDATE ai_messages SET estimated_cost = estimated_cost + ? WHERE id = ?",
            )
            .bind(estimate)
            .bind(job.message_id)
            .execute(&state.db)
            .await;
            if let Err(e) = added {
                tracing::warn!(error = %e, "could not store an AI reply's estimate");
            }
        }
        Ok(_) => {}
        Err(e) => tracing::warn!(error = %e, "could not record AI usage"),
    }
}

/// Go on with the provider's next account that is not resting (after a
/// limit). False when none is left.
async fn next_account(state: &Agent, job: &mut ReplyJob) -> bool {
    let Ok(Some(provider)) = super::provider(&state.db, &job.provider_id).await else {
        return false;
    };
    let picked = super::accounts::pick(
        &state.db,
        &state.secrets,
        &provider,
        &job.model,
        &job.tried,
        false,
    )
    .await;
    match picked {
        Ok(Some(picked)) => {
            switch_to(job, picked);
            true
        }
        Ok(None) => false,
        Err(error) => {
            tracing::warn!(error = %error.public_message(), "no other AI account could take over");
            false
        }
    }
}

/// Round robin goes by request, as 9router's does: before each step the
/// provider's account whose turn it is answers (Sticky steps in a row), so
/// a long reply's steps spread over the accounts. Fill first keeps the
/// account until it reaches a limit.
async fn take_turn(state: &Agent, job: &mut ReplyJob) {
    let Ok(Some(provider)) = super::provider(&state.db, &job.provider_id).await else {
        return;
    };
    if provider.rotation.mode != super::accounts::Mode::Round {
        return;
    }
    let picked = super::accounts::pick(
        &state.db,
        &state.secrets,
        &provider,
        &job.model,
        &job.tried,
        false,
    )
    .await;
    if let Ok(Some(picked)) = picked {
        if picked.account.id != job.account_id {
            switch_to(job, picked);
        }
    }
}

fn switch_to(job: &mut ReplyJob, picked: super::accounts::Picked) {
    job.account_id = picked.account.id;
    job.request.api_key = picked.api_key;
    job.request.account = picked.account_ref;
}

/// The refusal of a provider whose accounts all reached their limits.
async fn limited(state: &Agent, job: &ReplyJob, message: String, until: i64) -> String {
    let Ok(Some(provider)) = super::provider(&state.db, &job.provider_id).await else {
        return message;
    };
    let accounts: Vec<_> = super::accounts::of(&state.db, &provider)
        .await
        .unwrap_or_default()
        .into_iter()
        .filter(|a| !a.paused)
        .collect();
    if accounts.len() < 2 {
        return message;
    }
    let now = now_ms();
    let back = super::accounts::back_soonest(&accounts, &job.model, now).unwrap_or(until);
    format!(
        "{message} All {} accounts of {} reached their limits for {}; the next one is back {}.",
        accounts.len(),
        provider.name,
        job.model,
        super::accounts::in_words(back - now)
    )
}

/// Wait [`Agent::retry_wait`] before try again number `attempt`, showing it.
/// False when the reply was stopped meanwhile.
async fn wait_to_retry(
    state: &Agent,
    run: &Arc<Active>,
    job: &ReplyJob,
    tokens: Tally,
    attempt: u32,
    error: &str,
) -> bool {
    let wait = state.retry_wait;
    run.with(|s| {
        s.retry = Some(Retry {
            attempt,
            at: now_ms() + wait.as_millis() as i64,
            error: error.to_string(),
        })
    });
    progress(state, run, job, tokens).await;
    let go_on = tokio::select! {
        biased;
        _ = run.stopped.notified() => false,
        _ = run.retry_now.notified() => true,
        _ = tokio::time::sleep(wait) => true,
    } && !run.cancelled();
    let seq = run.with(|s| {
        s.retry = None;
        s.seq
    });
    if go_on {
        publish_message(state, run, job, true, seq, None).await;
    }
    go_on
}

/// Store the reply as it is (still being written) and show it.
async fn progress(state: &Agent, run: &Arc<Active>, job: &ReplyJob, tokens: Tally) {
    let (content, seq, retry) =
        run.with(|s| (Value::Array(s.blocks.clone()), s.seq, s.retry.clone()));
    if let Err(e) = store(&state.db, job, &content, "streaming", "", tokens, None).await {
        tracing::warn!(error = %e, "could not store an AI reply");
    }
    publish_message(state, run, job, true, seq, retry.as_ref()).await;
}

/// Tell pages about the reply: a long one only by the blocks that changed
/// since they last heard ([`super::live_message`]).
async fn publish_message(
    state: &Agent,
    run: &Arc<Active>,
    job: &ReplyJob,
    running: bool,
    seq: u64,
    retry: Option<&Retry>,
) {
    if let Ok(Some(message)) = super::message(&state.db, job.message_id).await {
        let mut message = message.json();
        let content = message["content"].as_array().cloned().unwrap_or_default();
        let from = match run.published.lock() {
            Ok(mut published) => {
                let same = published
                    .iter()
                    .zip(&content)
                    .take_while(|(a, b)| a == b)
                    .count();
                *published = content;
                same
            }
            Err(_) => 0,
        };
        if let Some(retry) = retry {
            message["retry"] = retry.json(now_ms());
        }
        let message = super::live_message(message, from);
        state.host.publish_user_and_admin(
            "ai.message",
            job.owner.id,
            json!({
                "conversationId": job.conversation_id,
                "parentId": job.parent_id,
                "message": message,
                "running": running,
                "seq": seq,
            }),
        );
        if running && job.parent_id.is_some() {
            if let Ok(Some(conv)) = super::conversation(&state.db, &job.conversation_id).await {
                let summary = super::subagents::summarize_child(state, &conv).await;
                super::subagents::publish_subagent(state, job.owner.id, &summary);
            }
        }
    }
}

async fn store(
    pool: &SqlitePool,
    job: &ReplyJob,
    content: &Value,
    status: &str,
    error: &str,
    tokens: Tally,
    finished_at: Option<i64>,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "UPDATE ai_messages SET content = ?, status = ?, error = ?, input_tokens = ?, output_tokens = ?,
         cache_read_tokens = ?, context_tokens = ?, writing_ms = ?, finished_at = ? WHERE id = ?",
    )
    .bind(content.to_string())
    .bind(status)
    .bind(error)
    .bind(tokens.input)
    .bind(tokens.output)
    .bind(tokens.cache_read)
    .bind(tokens.context)
    .bind(tokens.writing_ms)
    .bind(finished_at)
    .bind(job.message_id)
    .execute(pool)
    .await?;
    sqlx::query("UPDATE ai_conversations SET updated_at = ? WHERE id = ?")
        .bind(now_ms())
        .bind(&job.conversation_id)
        .execute(pool)
        .await?;
    Ok(())
}

/// A reply goes on by itself after RAST AI started again at most this
/// many times …
const MAX_RESUMES: i64 = 5;
/// … and only when it started within this time.
const RESUME_WITHIN_MS: i64 = 24 * 3600 * 1000;
/// RAST gets this long to finish starting before replies go on.
const RESUME_AFTER: Duration = Duration::from_secs(3);
/// A command's answer is waited for this long past its own time limit.
const COMMAND_GRACE: Duration = Duration::from_secs(120);

/// The id a reply's command is kept under (see
/// [`tools::execute_kept`]): its message and the call's place in it.
pub fn run_id(message_id: i64, at: usize) -> String {
    format!("m{message_id}-b{at}")
}

/// What RAST's restart did to a stored reply's calls (see [`recover`]).
#[derive(Debug, PartialEq, Eq)]
pub enum Interrupted {
    /// It goes on: the commands at these places are taken up again by
    /// their run ids, and a call left to answer makes it wait.
    GoesOn { commands: Vec<usize>, waits: bool },
    /// It ends as interrupted.
    Ends,
}

/// Mark what RAST's restart cut short in `blocks`. `goes_on`: the reply
/// goes on (otherwise every call left ends); `keeps_runs`: RAST kept the
/// commands' answers.
pub fn interrupted(blocks: &mut [Value], goes_on: bool, keeps_runs: bool) -> Interrupted {
    let mut commands = Vec::new();
    for (at, block) in blocks.iter_mut().enumerate() {
        if !super::is_tool_block(block) {
            continue;
        }
        match block["status"].as_str() {
            Some("running")
                if goes_on
                    && keeps_runs
                    && block["name"] == tools::RUN_COMMAND
                    && block["runId"].is_string() =>
            {
                commands.push(at);
            }
            Some("running") => {
                block["status"] = json!("error");
                block["error"] = json!("Interrupted: RAST restarted while it ran.");
            }
            Some("pending" | "allowed") if !goes_on => block["status"] = json!("skipped"),
            _ => {}
        }
    }
    if !goes_on {
        return Interrupted::Ends;
    }
    let waits = blocks
        .iter()
        .any(|b| super::is_tool_block(b) && b["status"] == "pending");
    Interrupted::GoesOn { commands, waits }
}

/// What stays of a reply that failed or was stopped when it goes on: its
/// steps up to the last tool call. The words of the step that was cut short
/// go; the model writes them anew, as a try after a passing failure does.
pub fn finished_steps(mut blocks: Vec<Value>) -> Vec<Value> {
    let keep = blocks
        .iter()
        .rposition(super::is_tool_block)
        .map_or(0, |at| at + 1);
    blocks.truncate(keep);
    blocks
}

/// Replies that were being written when RAST AI stopped (RAST restarting,
/// an update, the server starting again) go on by themselves from where
/// they were stored: a command that ran meanwhile gives its answer by its
/// run id (RAST's terminal helper ran it to its end), other calls cut short
/// say so, and the model takes the next step. A reply that went on
/// [`MAX_RESUMES`] times, started more than a day ago, or whose owner can
/// no longer sign in ends as interrupted. Replies waiting for an answer
/// stay waiting.
pub async fn recover(state: &Agent) {
    let rows = match sqlx::query(
        // It goes on as who asked for it (in a group's chat, a member).
        "SELECT m.id, m.conversation_id, m.content, m.created_at, m.resumed,
                COALESCE((SELECT u.user_id FROM ai_messages u
                          WHERE u.conversation_id = m.conversation_id AND u.role = 'user' AND u.id < m.id
                          ORDER BY u.id DESC LIMIT 1), c.user_id) AS user_id
         FROM ai_messages m JOIN ai_conversations c ON c.id = m.conversation_id
         WHERE m.status = 'streaming'",
    )
    .fetch_all(&state.db)
    .await
    {
        Ok(rows) => rows,
        Err(e) => {
            tracing::warn!(error = %e, "could not read interrupted AI replies");
            return;
        }
    };
    for row in rows {
        let id: i64 = row.get("id");
        let conversation_id: String = row.get("conversation_id");
        let created_at: i64 = row.get("created_at");
        let resumed: i64 = row.get("resumed");
        let user_id: i64 = row.get("user_id");
        let mut content: Value =
            serde_json::from_str(&row.get::<String, _>("content")).unwrap_or_else(|_| json!([]));
        let owner = if resumed < MAX_RESUMES && now_ms() - created_at < RESUME_WITHIN_MS {
            match state.host.account(user_id).await {
                Ok(Some(account)) if account.active => Some(AuthUser {
                    id: account.id,
                    username: account.username,
                    display_name: account.display_name,
                    role: Role::parse(&account.role).unwrap_or(Role::User),
                    session_id: String::new(),
                    quota_bytes: 0,
                    must_change_password: false,
                }),
                _ => None,
            }
        } else {
            None
        };
        let blocks = content
            .as_array_mut()
            .map(std::mem::take)
            .unwrap_or_default();
        let mut blocks = blocks;
        let what = interrupted(&mut blocks, owner.is_some(), state.host.keeps_runs());
        let (Some(owner), Interrupted::GoesOn { commands, waits }) = (owner, what) else {
            end_interrupted(state, id, &blocks).await;
            continue;
        };
        let stored =
            sqlx::query("UPDATE ai_messages SET content = ?, resumed = resumed + 1 WHERE id = ?")
                .bind(Value::Array(blocks.clone()).to_string())
                .bind(id)
                .execute(&state.db)
                .await;
        if let Err(e) = stored {
            tracing::warn!(error = %e, "could not take up an interrupted AI reply");
            continue;
        }
        let Some(reservation) = state.ai.reserve(&conversation_id) else {
            continue;
        };
        tracing::info!(message = id, conversation = %conversation_id, "an interrupted AI reply goes on");
        let state = state.clone();
        tokio::spawn(async move {
            go_on(
                &state,
                &owner,
                reservation,
                &conversation_id,
                id,
                blocks,
                &commands,
                waits,
            )
            .await;
        });
    }
}

/// End a reply RAST's restart cut short.
async fn end_interrupted(state: &Agent, id: i64, blocks: &[Value]) {
    let result = sqlx::query(
        "UPDATE ai_messages SET status = 'error', content = ?,
         error = 'Interrupted: RAST restarted while this reply was written.', finished_at = ?
         WHERE id = ?",
    )
    .bind(Value::Array(blocks.to_vec()).to_string())
    .bind(now_ms())
    .bind(id)
    .execute(&state.db)
    .await;
    if let Err(e) = result {
        tracing::warn!(error = %e, "could not mark an interrupted AI reply");
    }
}

/// Take up one interrupted reply (see [`recover`]).
#[allow(clippy::too_many_arguments)]
async fn go_on(
    state: &Agent,
    owner: &AuthUser,
    reservation: Reservation,
    conversation_id: &str,
    message_id: i64,
    mut blocks: Vec<Value>,
    commands: &[usize],
    waits: bool,
) {
    tokio::time::sleep(RESUME_AFTER).await;
    let available = tools::available(state, owner).await;
    for &at in commands {
        if reservation.cancelled() {
            break;
        }
        let input = blocks[at]["input"].clone();
        let run_id = blocks[at]["runId"].as_str().unwrap_or("").to_string();
        let sandbox = blocks[at]["runOn"] == "sandbox";
        let secs = tools::command_secs(&available, &input);
        let until =
            std::time::Instant::now() + Duration::from_secs(u64::from(secs)) + COMMAND_GRACE;
        let answer = loop {
            match state.host.run_result(sandbox, owner.id, &run_id, 30).await {
                Ok(Some(output)) => break Some(output),
                Ok(None) if std::time::Instant::now() < until && !reservation.cancelled() => {}
                // RAST is still starting.
                Err(crate::terminal::TerminalError::Io(_))
                    if std::time::Instant::now() < until && !reservation.cancelled() =>
                {
                    tokio::time::sleep(Duration::from_secs(2)).await;
                }
                _ => break None,
            }
        };
        let block = &mut blocks[at];
        match answer {
            Some(output) => {
                block["status"] = json!("done");
                block["output"] = json!(tools::cap(
                    &tools::command_answer(&available, &output, secs),
                    tools::MAX_RESULT,
                    true
                ));
            }
            None => {
                block["status"] = json!("error");
                block["error"] = json!(
                    "Interrupted: RAST restarted while it ran, and its answer is gone (check what it did)."
                );
            }
        }
        let _ = sqlx::query("UPDATE ai_messages SET content = ? WHERE id = ?")
            .bind(Value::Array(blocks.clone()).to_string())
            .bind(message_id)
            .execute(&state.db)
            .await;
    }
    if reservation.cancelled() {
        drop(reservation);
        for block in blocks.iter_mut().filter(|b| super::is_tool_block(b)) {
            if matches!(
                block["status"].as_str(),
                Some("pending" | "allowed" | "running")
            ) {
                block["status"] = json!("skipped");
            }
        }
        let _ = sqlx::query(
            "UPDATE ai_messages SET status = 'stopped', content = ?, finished_at = ? WHERE id = ?",
        )
        .bind(Value::Array(blocks).to_string())
        .bind(now_ms())
        .bind(message_id)
        .execute(&state.db)
        .await;
        super::api::ai::told_again(state, owner, conversation_id, message_id).await;
        return;
    }
    if waits {
        // A call waits for the owner's answer, as before RAST restarted.
        drop(reservation);
        let _ = sqlx::query("UPDATE ai_messages SET status = 'waiting', content = ? WHERE id = ?")
            .bind(Value::Array(blocks).to_string())
            .bind(message_id)
            .execute(&state.db)
            .await;
        super::api::ai::told_again(state, owner, conversation_id, message_id).await;
        return;
    }
    if let Err(error) = super::api::ai::resume(
        state,
        owner,
        reservation,
        conversation_id,
        message_id,
        blocks.clone(),
    )
    .await
    {
        tracing::warn!(error = %error, message = message_id, "an interrupted AI reply could not go on");
        let _ = sqlx::query(
            "UPDATE ai_messages SET status = 'error', content = ?, error = ?, finished_at = ? WHERE id = ?",
        )
        .bind(Value::Array(blocks).to_string())
        .bind(format!(
            "Interrupted: RAST restarted while this reply was written, and it could not go on: {}",
            error.public_message()
        ))
        .bind(now_ms())
        .bind(message_id)
        .execute(&state.db)
        .await;
        super::api::ai::told_again(state, owner, conversation_id, message_id).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tool(name: &str, status: &str) -> Value {
        json!({"type": "tool", "id": "c", "name": name, "input": {}, "status": status})
    }

    #[test]
    fn a_reply_goes_on_after_its_last_step() {
        let words = |text: &str| json!({"type": "text", "text": text});
        let kept = vec![words("Looking."), tool(tools::READ_FILE, "done")];
        let mut cut = kept.clone();
        cut.push(json!({"type": "reasoning", "text": "So"}));
        cut.push(words("The file sa"));
        assert_eq!(finished_steps(cut), kept);
        assert_eq!(finished_steps(kept.clone()), kept);
        // Nothing but words: written anew.
        assert!(finished_steps(vec![words("Once upon")]).is_empty());
        assert!(finished_steps(Vec::new()).is_empty());
    }

    #[test]
    fn a_restart_takes_up_kept_commands_and_says_what_it_cut_short() {
        let mut command = tool(tools::RUN_COMMAND, "running");
        command["runId"] = json!(run_id(7, 1));
        let mut blocks = vec![
            json!({"type": "text", "text": "Deploying."}),
            command.clone(),
            tool(tools::WRITE_FILE, "running"),
            tool(tools::READ_FILE, "allowed"),
        ];
        assert_eq!(
            interrupted(&mut blocks, true, true),
            Interrupted::GoesOn {
                commands: vec![1],
                waits: false
            }
        );
        assert_eq!(blocks[1]["status"], "running");
        assert_eq!(blocks[1]["runId"], "m7-b1");
        assert_eq!(blocks[2]["status"], "error");
        assert_eq!(
            blocks[2]["error"],
            "Interrupted: RAST restarted while it ran."
        );
        assert_eq!(
            blocks[3]["status"], "allowed",
            "it runs when the reply goes on"
        );

        // A RAST that keeps no answers: the command was cut short too.
        let mut blocks = vec![command.clone(), tool(tools::WRITE_FILE, "pending")];
        assert_eq!(
            interrupted(&mut blocks, true, false),
            Interrupted::GoesOn {
                commands: vec![],
                waits: true
            }
        );
        assert_eq!(blocks[0]["status"], "error");
        assert_eq!(
            blocks[1]["status"], "pending",
            "it still waits for its answer"
        );

        // A reply that does not go on: every call left ends.
        let mut blocks = vec![command, tool(tools::WRITE_FILE, "pending")];
        assert_eq!(interrupted(&mut blocks, false, true), Interrupted::Ends);
        assert_eq!(blocks[0]["status"], "error");
        assert_eq!(blocks[1]["status"], "skipped");
    }
}
