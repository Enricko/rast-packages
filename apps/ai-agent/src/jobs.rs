//! Background process registry (inspired by DeepSeek Harness's `dsh-jobs-local`).
//!
//! Long-running shell commands can run in the background while the agent
//! continues working, spawning other agents, or answering the user. Each job
//! belongs to a conversation, keeps a bounded UTF-8 output buffer, publishes
//! live `ai.job` events to the UI, and delivers completion notices on the
//! conversation's next step.

use std::{
    collections::{HashMap, VecDeque},
    sync::{Arc, Mutex},
    time::Duration,
};

use serde::Serialize;
use serde_json::{json, Value};
use tokio::{sync::Notify, task::AbortHandle};

use super::host::Agent;
use super::tools;
use crate::{auth::AuthUser, db::now_ms};

/// Maximum concurrent running background jobs per conversation.
pub const MAX_CONCURRENT_PER_CHAT: usize = 10;
/// Maximum finished jobs retained per conversation for UI inspection.
const MAX_RETAINED_PER_CHAT: usize = 40;
/// Maximum UTF-8 bytes retained in a job's output buffer.
const MAX_OUTPUT_BYTES: usize = 256 * 1024;
/// Default timeout for background commands (seconds; RAST terminal max is 600).
pub const DEFAULT_BG_SECS: u32 = 300;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum JobStatus {
    Running,
    Done,
    Error,
    Stopped,
}

impl JobStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Running => "running",
            Self::Done => "done",
            Self::Error => "error",
            Self::Stopped => "stopped",
        }
    }

    pub fn is_terminal(self) -> bool {
        !matches!(self, Self::Running)
    }
}

#[derive(Debug, Clone)]
pub struct JobSnapshot {
    pub id: String,
    pub conversation_id: String,
    pub owner_id: i64,
    pub label: String,
    pub command: String,
    pub status: JobStatus,
    pub exit_code: Option<i32>,
    pub timed_out: bool,
    pub output: String,
    pub error: String,
    pub started_at: i64,
    pub finished_at: Option<i64>,
    pub read_offset: usize,
    pub unread_bytes: usize,
}

impl JobSnapshot {
    pub fn json(&self, include_output: bool) -> Value {
        let elapsed_ms = self
            .finished_at
            .unwrap_or_else(now_ms)
            .saturating_sub(self.started_at);
        let preview = tail_chars(&self.output, 1200);
        let mut v = json!({
            "id": self.id,
            "conversationId": self.conversation_id,
            "label": self.label,
            "command": self.command,
            "status": self.status.as_str(),
            "exitCode": self.exit_code,
            "timedOut": self.timed_out,
            "error": self.error,
            "startedAt": self.started_at,
            "finishedAt": self.finished_at,
            "elapsedMs": elapsed_ms,
            "outputBytes": self.output.len(),
            "unreadBytes": self.unread_bytes,
            "preview": preview,
        });
        if include_output {
            v["output"] = json!(tail_chars(&self.output, 32_000));
        }
        v
    }
}

#[derive(Debug)]
struct JobEntry {
    id: String,
    conversation_id: String,
    owner_id: i64,
    label: String,
    command: String,
    status: JobStatus,
    exit_code: Option<i32>,
    timed_out: bool,
    output: String,
    error: String,
    started_at: i64,
    finished_at: Option<i64>,
    /// Offset already read by the model via `job_output`.
    read_offset: usize,
    abort: Option<AbortHandle>,
    notify: Arc<Notify>,
}

impl JobEntry {
    fn snapshot(&self) -> JobSnapshot {
        let unread_bytes = self.output.len().saturating_sub(self.read_offset);
        JobSnapshot {
            id: self.id.clone(),
            conversation_id: self.conversation_id.clone(),
            owner_id: self.owner_id,
            label: self.label.clone(),
            command: self.command.clone(),
            status: self.status,
            exit_code: self.exit_code,
            timed_out: self.timed_out,
            output: self.output.clone(),
            error: self.error.clone(),
            started_at: self.started_at,
            finished_at: self.finished_at,
            read_offset: self.read_offset,
            unread_bytes,
        }
    }
}

#[derive(Debug, Default)]
struct Inner {
    /// conversation_id -> ordered list of jobs (newest last)
    by_chat: HashMap<String, Vec<JobEntry>>,
    /// Completion notices waiting to be shown to the parent conversation on its next step.
    notices: HashMap<String, VecDeque<String>>,
    /// Sequence counter for short readable job ids (bg-1, bg-2, ...).
    seq: u64,
}

/// Process-local background process registry shared across the AI Agent server.
#[derive(Debug, Default)]
pub struct Jobs {
    inner: Mutex<Inner>,
}

impl Jobs {
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    /// Start a command in the background and return its job snapshot immediately.
    #[allow(clippy::too_many_arguments)]
    pub fn start(
        self: &Arc<Self>,
        state: Agent,
        owner: AuthUser,
        available: tools::Available,
        conversation_id: String,
        command: String,
        label: Option<String>,
        timeout_secs: Option<u32>,
    ) -> Result<JobSnapshot, String> {
        let cmd_trimmed = command.trim();
        if cmd_trimmed.is_empty() {
            return Err("the command is empty".into());
        }
        if cmd_trimmed.len() > crate::terminal::MAX_RUN_COMMAND {
            return Err("the command is too long".into());
        }
        if available.shell.is_none() {
            return Err("commands are not available to this account".into());
        }

        let secs = timeout_secs
            .unwrap_or(DEFAULT_BG_SECS)
            .clamp(1, tools::MAX_COMMAND_SECS);
        let job_label = label
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| compact_label(cmd_trimmed));

        let notify = Arc::new(Notify::new());
        let (job_id, snapshot) = {
            let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            let running_count = inner
                .by_chat
                .get(&conversation_id)
                .map(|list| {
                    list.iter()
                        .filter(|j| j.status == JobStatus::Running)
                        .count()
                })
                .unwrap_or(0);
            if running_count >= MAX_CONCURRENT_PER_CHAT {
                return Err(format!(
                    "background process limit reached ({MAX_CONCURRENT_PER_CHAT} running in this chat); stop an unneeded job with job_kill or wait for one to finish"
                ));
            }
            inner.seq += 1;
            let id = format!("bg-{}", inner.seq);
            let list = inner.by_chat.entry(conversation_id.clone()).or_default();
            let entry = JobEntry {
                id: id.clone(),
                conversation_id: conversation_id.clone(),
                owner_id: owner.id,
                label: job_label.clone(),
                command: command.clone(),
                status: JobStatus::Running,
                exit_code: None,
                timed_out: false,
                output: String::new(),
                error: String::new(),
                started_at: now_ms(),
                finished_at: None,
                read_offset: 0,
                abort: None,
                notify: notify.clone(),
            };
            let snap = entry.snapshot();
            list.push(entry);
            trim_old(list);
            (id, snap)
        };

        // Publish initial running state to UI.
        publish_job(&state, &snapshot);

        let registry = Arc::clone(self);
        let state_task = state.clone();
        let conv_task = conversation_id.clone();
        let id_task = job_id.clone();
        let cmd_task = command.clone();
        let handle = tokio::spawn(async move {
            let run_id = format!("bg-{}-{}", conv_task, id_task);
            let outcome = tools::execute_shell_command(
                &state_task,
                &owner,
                &available,
                &cmd_task,
                secs,
                Some(&run_id),
            )
            .await;

            let finished_snap = {
                let mut inner = registry.inner.lock().unwrap_or_else(|e| e.into_inner());
                let mut snap_out = None;
                if let Some(list) = inner.by_chat.get_mut(&conv_task) {
                    if let Some(entry) = list.iter_mut().find(|j| j.id == id_task) {
                        if entry.status == JobStatus::Running {
                            entry.finished_at = Some(now_ms());
                            entry.abort = None;
                            match outcome {
                                Ok(out) => {
                                    let formatted = tools::command_answer(&available, &out, secs);
                                    entry.output = cap_utf8_tail(&formatted, MAX_OUTPUT_BYTES);
                                    entry.exit_code = out.exit_code;
                                    entry.timed_out = out.timed_out;
                                    entry.status = if out.exit_code == Some(0) && !out.timed_out {
                                        JobStatus::Done
                                    } else {
                                        JobStatus::Error
                                    };
                                    if out.timed_out {
                                        entry.error = format!("Timed out after {secs}s");
                                    } else if let Some(code) = out.exit_code.filter(|&c| c != 0) {
                                        entry.error = format!("Exited with code {code}");
                                    }
                                }
                                Err(err) => {
                                    entry.status = JobStatus::Error;
                                    entry.error = err;
                                }
                            }
                            entry.notify.notify_waiters();
                            snap_out = Some(entry.snapshot());
                        }
                    }
                }
                if let Some(ref snap) = snap_out {
                    let summary = format!(
                        "Background job {} ({}) finished with status {}{}.",
                        snap.id,
                        snap.label,
                        snap.status.as_str(),
                        snap.exit_code
                            .map(|c| format!(" (exit {c})"))
                            .unwrap_or_default()
                    );
                    let q = inner.notices.entry(conv_task.clone()).or_default();
                    q.push_back(summary);
                    while q.len() > 20 {
                        q.pop_front();
                    }
                }
                snap_out
            };

            if let Some(snap) = finished_snap {
                publish_job(&state_task, &snap);
            }
        });

        // Store abort handle so `kill` can cancel the task.
        {
            let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(list) = inner.by_chat.get_mut(&conversation_id) {
                if let Some(entry) = list.iter_mut().find(|j| j.id == job_id) {
                    if entry.status == JobStatus::Running {
                        entry.abort = Some(handle.abort_handle());
                    }
                }
            }
        }

        Ok(snapshot)
    }

    pub fn list(&self, conversation_id: &str) -> Vec<JobSnapshot> {
        let inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner
            .by_chat
            .get(conversation_id)
            .map(|list| list.iter().map(JobEntry::snapshot).collect())
            .unwrap_or_default()
    }

    pub fn active_count(&self, conversation_id: &str) -> usize {
        let inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner
            .by_chat
            .get(conversation_id)
            .map(|list| {
                list.iter()
                    .filter(|j| j.status == JobStatus::Running)
                    .count()
            })
            .unwrap_or(0)
    }

    pub fn get(&self, conversation_id: &str, job_id: &str) -> Option<JobSnapshot> {
        let inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner
            .by_chat
            .get(conversation_id)?
            .iter()
            .find(|j| j.id == job_id)
            .map(JobEntry::snapshot)
    }

    /// Wait up to `wait_secs` for `job_id` to settle, then read its output
    /// (advancing the model's read cursor).
    pub async fn read_output(
        &self,
        conversation_id: &str,
        job_id: &str,
        wait_secs: u32,
        max_chars: usize,
    ) -> Result<(JobSnapshot, String), String> {
        let notify = {
            let inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            let entry = inner
                .by_chat
                .get(conversation_id)
                .and_then(|list| list.iter().find(|j| j.id == job_id))
                .ok_or_else(|| format!("no background job {job_id:?} in this conversation"))?;
            if entry.status.is_terminal() || wait_secs == 0 {
                None
            } else {
                Some(entry.notify.clone())
            }
        };

        if let Some(notify) = notify {
            let timeout = Duration::from_secs(u64::from(wait_secs.min(300)));
            let _ = tokio::time::timeout(timeout, notify.notified()).await;
        }

        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let entry = inner
            .by_chat
            .get_mut(conversation_id)
            .and_then(|list| list.iter_mut().find(|j| j.id == job_id))
            .ok_or_else(|| format!("no background job {job_id:?} in this conversation"))?;
        let slice = if entry.read_offset < entry.output.len() {
            &entry.output[entry.read_offset..]
        } else {
            &entry.output[..]
        };
        let chunk = tail_chars(slice, max_chars.clamp(1000, tools::MAX_RESULT));
        entry.read_offset = entry.output.len();
        Ok((entry.snapshot(), chunk))
    }

    /// Kill/stop a running background job.
    pub fn kill(
        &self,
        state: &Agent,
        conversation_id: &str,
        job_id: &str,
    ) -> Result<JobSnapshot, String> {
        let snap = {
            let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            let entry = inner
                .by_chat
                .get_mut(conversation_id)
                .and_then(|list| list.iter_mut().find(|j| j.id == job_id))
                .ok_or_else(|| format!("no background job {job_id:?} in this conversation"))?;
            if entry.status == JobStatus::Running {
                if let Some(abort) = entry.abort.take() {
                    abort.abort();
                }
                entry.status = JobStatus::Stopped;
                entry.finished_at = Some(now_ms());
                entry.error = "Stopped by request.".into();
                entry.notify.notify_waiters();
            }
            entry.snapshot()
        };
        publish_job(state, &snap);
        Ok(snap)
    }

    /// Drain completion notices for a conversation so the model learns about
    /// recently settled background jobs without polling.
    pub fn drain_notices(&self, conversation_id: &str) -> Vec<String> {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner
            .notices
            .remove(conversation_id)
            .map(|q| q.into_iter().collect())
            .unwrap_or_default()
    }

    /// Remove all jobs for a deleted conversation (stopping any running ones).
    pub fn remove_conversation(&self, conversation_id: &str) {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner.notices.remove(conversation_id);
        if let Some(list) = inner.by_chat.remove(conversation_id) {
            for mut entry in list {
                if let Some(abort) = entry.abort.take() {
                    abort.abort();
                }
                entry.notify.notify_waiters();
            }
        }
    }
}

fn publish_job(state: &Agent, snapshot: &JobSnapshot) {
    let include_output = snapshot.status.is_terminal();
    state.host.publish_user_and_admin(
        "ai.job",
        snapshot.owner_id,
        json!({
            "conversationId": snapshot.conversation_id,
            "job": snapshot.json(include_output),
        }),
    );
}

fn trim_old(list: &mut Vec<JobEntry>) {
    while list.len() > MAX_RETAINED_PER_CHAT {
        if let Some(pos) = list.iter().position(|j| j.status.is_terminal()) {
            list.remove(pos);
        } else {
            break;
        }
    }
}

fn compact_label(command: &str) -> String {
    let first = command
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty() && !line.starts_with('#'))
        .unwrap_or(command.trim());
    if first.chars().count() <= 60 {
        first.to_string()
    } else {
        let cut: String = first.chars().take(59).collect();
        format!("{cut}…")
    }
}

fn cap_utf8_tail(text: &str, max_bytes: usize) -> String {
    if text.len() <= max_bytes {
        return text.to_string();
    }
    let mut start = text.len() - max_bytes;
    while !text.is_char_boundary(start) {
        start += 1;
    }
    text[start..].to_string()
}

fn tail_chars(text: &str, max_chars: usize) -> String {
    let count = text.chars().count();
    if count <= max_chars {
        return text.to_string();
    }
    let skip = count - max_chars;
    let tail: String = text.chars().skip(skip).collect();
    format!("…(earlier output omitted)…\n{tail}")
}
