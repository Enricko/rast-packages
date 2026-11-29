//! Simultaneous multi-agent (subagent) orchestration, inspired by DeepSeek
//! Harness's `dsh-subagent` + `dsh-tool-subagent`.
//!
//! Each subagent is a real persisted conversation (`ai_conversations` with
//! `parent_id`), so it keeps full message history, reasoning/tool steps,
//! live streaming, and its own artifacts. Multiple subagents run concurrently
//! in Tokio tasks while the parent conversation continues or awaits them.

use std::{
    collections::{HashMap, HashSet, VecDeque},
    sync::{Arc, Mutex},
    time::Duration,
};

use serde_json::{json, Value};
use sqlx::{Row, SqlitePool};
use tokio::sync::Notify;
use uuid::Uuid;

use super::host::Agent;
use super::tools;
use crate::{auth::AuthUser, db::now_ms};

/// Maximum nesting depth for subagent delegation (root = 0, child = 1, grandchild = 2).
pub const MAX_DEPTH: i64 = 2;
/// Maximum simultaneously running subagents under one parent conversation.
pub const MAX_ACTIVE_PER_PARENT: usize = 8;

/// Safe read-only & coordination tools automatically allowed for subagents so
/// parallel workers do not stall waiting on manual read approvals.
const SUBAGENT_AUTO_TOOLS: &[&str] = &[
    tools::LIST_FILES,
    tools::READ_FILE,
    tools::SEARCH_FILES,
    tools::LIST_SERVER_FILES,
    tools::READ_SERVER_FILE,
    tools::WEB_SEARCH,
    tools::FETCH_URL,
    tools::ARTIFACT,
    tools::JOB_LIST,
    tools::JOB_OUTPUT,
    tools::LIST_AGENTS,
    tools::WAIT_AGENTS,
];

#[derive(Debug, Default)]
struct Inner {
    /// parent_conversation_id -> Notify fired whenever any child finishes or updates.
    notifiers: HashMap<String, Arc<Notify>>,
    /// parent_conversation_id -> completion notices waiting to be delivered on next step.
    notices: HashMap<String, VecDeque<String>>,
}

#[derive(Debug, Default)]
pub struct Subagents {
    inner: Mutex<Inner>,
}

impl Subagents {
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    pub fn notifier(&self, parent_id: &str) -> Arc<Notify> {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner
            .notifiers
            .entry(parent_id.to_string())
            .or_insert_with(|| Arc::new(Notify::new()))
            .clone()
    }

    /// Called by `run.rs` whenever a child conversation's reply finishes.
    pub fn notify_finished(
        &self,
        parent_id: &str,
        subagent_id: &str,
        subagent_name: &str,
        status: &str,
        snippet: &str,
    ) {
        let notify = {
            let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            let notice = if snippet.is_empty() {
                format!("Subagent \"{subagent_name}\" ({subagent_id}) finished with status: {status}.")
            } else {
                format!(
                    "Subagent \"{subagent_name}\" ({subagent_id}) finished ({status}): {snippet}"
                )
            };
            let q = inner.notices.entry(parent_id.to_string()).or_default();
            q.push_back(notice);
            while q.len() > 20 {
                q.pop_front();
            }
            inner.notifiers.get(parent_id).cloned()
        };
        if let Some(n) = notify {
            n.notify_waiters();
        }
    }

    pub fn drain_notices(&self, parent_id: &str) -> Vec<String> {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner
            .notices
            .remove(parent_id)
            .map(|q| q.into_iter().collect())
            .unwrap_or_default()
    }
}

/// Summary of one subagent conversation (for tools, API responses, and live UI).
#[derive(Debug, Clone)]
pub struct SubagentSummary {
    pub id: String,
    pub parent_id: String,
    pub name: String,
    pub task: String,
    pub status: String,
    pub running: bool,
    pub waiting: bool,
    pub model: String,
    pub depth: i64,
    pub created_at: i64,
    pub updated_at: i64,
    pub message_count: i64,
    pub artifact_count: usize,
    pub output_preview: String,
    pub full_output: String,
    pub error: String,
    pub artifacts: Vec<Value>,
}

impl SubagentSummary {
    pub fn json(&self) -> Value {
        json!({
            "id": self.id,
            "conversationId": self.id,
            "parentId": self.parent_id,
            "name": self.name,
            "task": self.task,
            "status": self.status,
            "running": self.running,
            "waiting": self.waiting,
            "model": self.model,
            "depth": self.depth,
            "createdAt": self.created_at,
            "updatedAt": self.updated_at,
            "messageCount": self.message_count,
            "artifactCount": self.artifact_count,
            "preview": self.output_preview,
            "error": self.error,
            "artifacts": self.artifacts,
        })
    }
}

/// Inspect a single child conversation and build its summary (including artifacts).
pub async fn summarize_child(state: &Agent, child: &super::Conversation) -> SubagentSummary {
    let running = state.ai.running(&child.id);
    let msgs = super::messages(&state.db, &child.id)
        .await
        .unwrap_or_default();
    let live_blocks = state.ai.get(&child.id).map(|r| r.snapshot().blocks);

    let last_assistant = msgs.iter().rev().find(|m| m.role == "assistant");
    let (status, error, full_output) = if running {
        let text = live_blocks
            .as_ref()
            .map(|b| super::text_of(&Value::Array(b.clone())))
            .unwrap_or_default();
        ("running".to_string(), String::new(), text)
    } else if let Some(msg) = last_assistant {
        (msg.status.clone(), msg.error.clone(), msg.text())
    } else {
        ("idle".to_string(), String::new(), String::new())
    };

    let artifacts = extract_artifacts_from_messages(&child.id, &child.title, &child.subagent_name, &msgs);
    let preview = compact_preview(&full_output, 320);

    SubagentSummary {
        id: child.id.clone(),
        parent_id: child.parent_id.clone().unwrap_or_default(),
        name: if child.subagent_name.is_empty() {
            child.title.clone()
        } else {
            child.subagent_name.clone()
        },
        task: child.subagent_task.clone(),
        status: status.clone(),
        running,
        waiting: status == "waiting" && !running,
        model: child.model.clone(),
        depth: child.subagent_depth,
        created_at: child.created_at,
        updated_at: child.updated_at,
        message_count: msgs.len() as i64,
        artifact_count: artifacts.len(),
        output_preview: preview,
        full_output,
        error,
        artifacts,
    }
}

/// List all direct child subagents for `parent_id`.
pub async fn list_for_parent(state: &Agent, parent_id: &str) -> Result<Vec<SubagentSummary>, String> {
    let rows = sqlx::query(
        "SELECT c.*, (SELECT status FROM ai_messages m WHERE m.conversation_id = c.id
                      ORDER BY m.id DESC LIMIT 1) AS last_status
         FROM ai_conversations c
         WHERE c.parent_id = ?
         ORDER BY c.created_at ASC",
    )
    .bind(parent_id)
    .fetch_all(&state.db)
    .await
    .map_err(|e| e.to_string())?;

    let mut out = Vec::with_capacity(rows.len());
    for row in &rows {
        let conv = super::conversation_from_row(row);
        out.push(summarize_child(state, &conv).await);
    }
    Ok(out)
}

/// Publish a live `ai.subagent` event to the owner and administrators.
pub fn publish_subagent(state: &Agent, owner_id: i64, summary: &SubagentSummary) {
    state.host.publish_user_and_admin(
        "ai.subagent",
        owner_id,
        json!({
            "parentId": summary.parent_id,
            "subagent": summary.json(),
        }),
    );
}

/// Spawn a new subagent conversation and start its reply concurrently.
#[allow(clippy::too_many_arguments)]
pub async fn spawn(
    state: &Agent,
    owner: &AuthUser,
    parent_id: &str,
    name: String,
    task: String,
    context: Option<String>,
    agent_id_override: Option<String>,
    model_override: Option<String>,
    background: bool,
    timeout_secs: u32,
) -> Result<SubagentSummary, String> {
    let name = name.trim().to_string();
    let task = task.trim().to_string();
    if name.is_empty() {
        return Err("give the subagent a short name".into());
    }
    if task.is_empty() {
        return Err("give the subagent a task to work on".into());
    }

    let parent = super::conversation(&state.db, parent_id)
        .await
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "parent conversation not found".to_string())?;

    if parent.subagent_depth >= MAX_DEPTH {
        return Err(format!(
            "subagent nesting limit reached (max depth {MAX_DEPTH}); complete this task directly"
        ));
    }

    // Check active subagent count for this parent.
    let existing = list_for_parent(state, parent_id).await?;
    let active_count = existing.iter().filter(|s| s.running).count();
    if active_count >= MAX_ACTIVE_PER_PARENT {
        return Err(format!(
            "subagent limit reached ({MAX_ACTIVE_PER_PARENT} active in this chat); wait for one with wait_agents or stop one with stop_agent"
        ));
    }

    // Inherit parent's auto-approved tools + safe read-only/coordination tools.
    let mut allowed_set: HashSet<String> = parent.allowed_tools.iter().cloned().collect();
    for tool in SUBAGENT_AUTO_TOOLS {
        allowed_set.insert((*tool).to_string());
    }
    let mut allowed_tools: Vec<String> = allowed_set.into_iter().collect();
    allowed_tools.sort();

    // Determine agent / provider / model (inherit from parent unless overridden).
    let child_agent_id = agent_id_override
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| parent.agent_id.clone());
    let child_provider_id = parent.provider_id.clone();
    let child_model = model_override
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| parent.model.clone());

    let child_id = Uuid::new_v4().to_string();
    let now = now_ms();
    let allowed_json = serde_json::to_string(&allowed_tools).unwrap_or_else(|_| "[]".into());

    sqlx::query(
        "INSERT INTO ai_conversations (
            id, user_id, agent_id, provider_id, model, title, allowed_tools, effort,
            workspace_id, parent_id, subagent_name, subagent_task, subagent_depth,
            created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&child_id)
    .bind(owner.id)
    .bind(&child_agent_id)
    .bind(&child_provider_id)
    .bind(&child_model)
    .bind(&name)
    .bind(&allowed_json)
    .bind(parent.effort.map_or("", super::Effort::as_str))
    .bind(&parent.workspace_id)
    .bind(parent_id)
    .bind(&name)
    .bind(&task)
    .bind(parent.subagent_depth + 1)
    .bind(now)
    .bind(now)
    .execute(&state.db)
    .await
    .map_err(|e| format!("could not create subagent conversation: {e}"))?;

    let prompt = match context.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(ctx) => format!("Task:\n{task}\n\nContext from parent agent:\n{ctx}"),
        None => task.clone(),
    };

    start_subagent_turn(state, owner, &child_id, &prompt).await?;

    let child = super::conversation(&state.db, &child_id)
        .await
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "subagent disappeared".to_string())?;
    let summary = summarize_child(state, &child).await;
    publish_subagent(state, owner.id, &summary);

    if background {
        Ok(summary)
    } else {
        let results = wait_for(state, parent_id, Some(vec![child_id.clone()]), "all", timeout_secs).await?;
        results
            .into_iter()
            .next()
            .ok_or_else(|| "subagent finished with no summary".to_string())
    }
}

/// Send a follow-up message to an existing child subagent, keeping its full
/// chat history & context.
pub async fn send_followup(
    state: &Agent,
    owner: &AuthUser,
    parent_id: &str,
    subagent_id: &str,
    message: String,
    background: bool,
    timeout_secs: u32,
) -> Result<SubagentSummary, String> {
    let message = message.trim().to_string();
    if message.is_empty() {
        return Err("write a message for the subagent".into());
    }
    let child = super::conversation(&state.db, subagent_id)
        .await
        .map_err(|e| e.to_string())?
        .ok_or_else(|| format!("no subagent {subagent_id:?}"))?;
    if child.parent_id.as_deref() != Some(parent_id) {
        return Err(format!("subagent {subagent_id:?} does not belong to this conversation"));
    }
    if state.ai.running(subagent_id) {
        return Err(format!(
            "subagent \"{}\" is still running; wait for it with wait_agents or stop it first",
            child.subagent_name
        ));
    }

    start_subagent_turn(state, owner, subagent_id, &message).await?;
    let updated = super::conversation(&state.db, subagent_id)
        .await
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "subagent disappeared".to_string())?;
    let summary = summarize_child(state, &updated).await;
    publish_subagent(state, owner.id, &summary);

    if background {
        Ok(summary)
    } else {
        let results = wait_for(
            state,
            parent_id,
            Some(vec![subagent_id.to_string()]),
            "all",
            timeout_secs,
        )
        .await?;
        results
            .into_iter()
            .next()
            .ok_or_else(|| "subagent finished with no summary".to_string())
    }
}

/// Stop a running subagent cleanly.
pub async fn stop(
    state: &Agent,
    owner_id: i64,
    parent_id: &str,
    subagent_id: &str,
) -> Result<SubagentSummary, String> {
    let child = super::conversation(&state.db, subagent_id)
        .await
        .map_err(|e| e.to_string())?
        .ok_or_else(|| format!("no subagent {subagent_id:?}"))?;
    if child.parent_id.as_deref() != Some(parent_id) {
        return Err(format!("subagent {subagent_id:?} does not belong to this conversation"));
    }
    state.ai.stop(subagent_id);
    // Give the cancelled run a brief moment to record its stopped status.
    tokio::time::sleep(Duration::from_millis(80)).await;
    let updated = super::conversation(&state.db, subagent_id)
        .await
        .map_err(|e| e.to_string())?
        .unwrap_or(child);
    let summary = summarize_child(state, &updated).await;
    publish_subagent(state, owner_id, &summary);
    Ok(summary)
}

/// Wait for one, several, or all subagents of `parent_id`.
/// `mode`: `"all"` (default) waits until every targeted subagent settles;
/// `"any"` returns as soon as at least one targeted subagent is not running.
pub async fn wait_for(
    state: &Agent,
    parent_id: &str,
    ids: Option<Vec<String>>,
    mode: &str,
    timeout_secs: u32,
) -> Result<Vec<SubagentSummary>, String> {
    let wait_any = mode.eq_ignore_ascii_case("any");
    let deadline = tokio::time::Instant::now() + Duration::from_secs(u64::from(timeout_secs.min(300)));
    let notifier = state.subagents.notifier(parent_id);

    loop {
        let all = list_for_parent(state, parent_id).await?;
        let target: Vec<SubagentSummary> = match &ids {
            Some(wanted) if !wanted.is_empty() => all
                .into_iter()
                .filter(|s| wanted.iter().any(|w| w == &s.id || w.eq_ignore_ascii_case(&s.name)))
                .collect(),
            _ => all,
        };
        if target.is_empty() || timeout_secs == 0 {
            return Ok(target);
        }
        let settled = if wait_any {
            target.iter().any(|s| !s.running)
        } else {
            target.iter().all(|s| !s.running)
        };
        if settled || tokio::time::Instant::now() >= deadline {
            return Ok(target);
        }
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        let step = remaining.min(Duration::from_millis(500));
        let _ = tokio::time::timeout(step, notifier.notified()).await;
    }
}

/// Start one assistant reply turn inside a subagent conversation.
async fn start_subagent_turn(
    state: &Agent,
    owner: &AuthUser,
    child_id: &str,
    user_text: &str,
) -> Result<(), String> {
    let child = super::conversation(&state.db, child_id)
        .await
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "subagent conversation not found".to_string())?;

    let reservation = state
        .ai
        .reserve(child_id)
        .ok_or_else(|| "that subagent is already running".to_string())?;

    let prepared = super::api::ai::prepare_for_subagent(state, owner, &child)
        .await
        .map_err(|e| e.public_message())?;

    let now = now_ms();
    let user_content = json!([{ "type": "text", "text": user_text }]);
    let mut tx = state.db.begin().await.map_err(|e| e.to_string())?;
    sqlx::query(
        "INSERT INTO ai_messages (conversation_id, role, content, created_at, finished_at)
         VALUES (?, 'user', ?, ?, ?)",
    )
    .bind(child_id)
    .bind(user_content.to_string())
    .bind(now)
    .bind(now)
    .execute(&mut *tx)
    .await
    .map_err(|e| e.to_string())?;

    let reply_id = sqlx::query(
        "INSERT INTO ai_messages (conversation_id, role, content, provider_id, model, status, created_at)
         VALUES (?, 'assistant', '[]', ?, ?, 'streaming', ?)",
    )
    .bind(child_id)
    .bind(&prepared.provider_id)
    .bind(&prepared.model)
    .bind(now)
    .execute(&mut *tx)
    .await
    .map_err(|e| e.to_string())?
    .last_insert_rowid();

    sqlx::query("UPDATE ai_conversations SET updated_at = ? WHERE id = ?")
        .bind(now)
        .bind(child_id)
        .execute(&mut *tx)
        .await
        .map_err(|e| e.to_string())?;
    tx.commit().await.map_err(|e| e.to_string())?;

    let job = super::api::ai::build_subagent_job(
        state,
        owner,
        &child,
        prepared,
        reply_id,
    )
    .await
    .map_err(|e| e.public_message())?;

    reservation.start(state.clone(), job);
    Ok(())
}

/// Extract all `artifact` tool outputs from a conversation's messages.
pub fn extract_artifacts_from_messages(
    conversation_id: &str,
    conversation_title: &str,
    subagent_name: &str,
    messages: &[super::Message],
) -> Vec<Value> {
    let mut versions: HashMap<String, usize> = HashMap::new();
    let mut out = Vec::new();
    for msg in messages {
        if msg.role != "assistant" {
            continue;
        }
        let Some(blocks) = msg.content.as_array() else {
            continue;
        };
        for block in blocks {
            if !super::is_tool_block(block) || block["name"] != tools::ARTIFACT {
                continue;
            }
            if block["status"] != "done" {
                continue;
            }
            let Ok(art) = tools::check_artifact(&block["input"]) else {
                continue;
            };
            let call_id = block["id"].as_str().unwrap_or("").to_string();
            let v = versions.entry(art.id.clone()).or_insert(0);
            *v += 1;
            out.push(json!({
                "conversationId": conversation_id,
                "conversationTitle": conversation_title,
                "subagentName": subagent_name,
                "callId": call_id,
                "key": art.id,
                "title": art.title,
                "kind": art.kind,
                "language": art.language,
                "version": *v,
                "createdAt": msg.created_at,
                "size": art.content.len(),
            }));
        }
    }
    out
}

/// List all artifacts across a user's conversations (including subagents),
/// newest first, for the Artifacts Hub.
pub async fn list_all_artifacts(
    pool: &SqlitePool,
    user_id: i64,
    query: Option<&str>,
    kind_filter: Option<&str>,
    limit: usize,
) -> Result<Vec<Value>, String> {
    let rows = sqlx::query(
        "SELECT m.id, m.conversation_id, m.content, m.created_at,
                c.title, c.subagent_name, c.parent_id
         FROM ai_messages m
         JOIN ai_conversations c ON c.id = m.conversation_id
         WHERE c.user_id = ?
           AND m.role = 'assistant'
           AND instr(m.content, '\"artifact\"') > 0
         ORDER BY m.created_at DESC, m.id DESC
         LIMIT 500",
    )
    .bind(user_id)
    .fetch_all(pool)
    .await
    .map_err(|e| e.to_string())?;

    let q_lower = query
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_lowercase);
    let kind_lower = kind_filter
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_lowercase);

    // Track per-(conversation, artifact key) latest version in chronological order first.
    let mut ordered = Vec::with_capacity(rows.len());
    for row in rows.into_iter().rev() {
        let conv_id: String = row.get("conversation_id");
        let title: String = row.get("title");
        let sub_name: String = row.get("subagent_name");
        let parent_id: Option<String> = row.get("parent_id");
        let created_at: i64 = row.get("created_at");
        let content: Value =
            serde_json::from_str(&row.get::<String, _>("content")).unwrap_or_else(|_| json!([]));
        ordered.push((conv_id, title, sub_name, parent_id, created_at, content));
    }

    let mut versions: HashMap<(String, String), usize> = HashMap::new();
    let mut results = Vec::new();
    for (conv_id, conv_title, sub_name, parent_id, created_at, content) in ordered {
        let Some(blocks) = content.as_array() else {
            continue;
        };
        for block in blocks {
            if !super::is_tool_block(block)
                || block["name"] != tools::ARTIFACT
                || block["status"] != "done"
            {
                continue;
            }
            let Ok(art) = tools::check_artifact(&block["input"]) else {
                continue;
            };
            let call_id = block["id"].as_str().unwrap_or("").to_string();
            let v = versions
                .entry((conv_id.clone(), art.id.clone()))
                .or_insert(0);
            *v += 1;

            if let Some(ref k) = kind_lower {
                if art.kind != *k {
                    continue;
                }
            }
            if let Some(ref q) = q_lower {
                let hay = format!(
                    "{} {} {} {} {}",
                    art.title, art.id, art.kind, conv_title, sub_name
                )
                .to_lowercase();
                if !hay.contains(q) {
                    continue;
                }
            }

            results.push(json!({
                "conversationId": conv_id,
                "parentId": parent_id,
                "conversationTitle": conv_title,
                "subagentName": sub_name,
                "callId": call_id,
                "key": art.id,
                "title": art.title,
                "kind": art.kind,
                "language": art.language,
                "version": *v,
                "createdAt": created_at,
                "size": art.content.len(),
            }));
        }
    }

    // Return newest first, capped at `limit`.
    results.reverse();
    results.truncate(limit);
    Ok(results)
}

fn compact_preview(text: &str, max_chars: usize) -> String {
    let trimmed = text.trim();
    if trimmed.chars().count() <= max_chars {
        return trimmed.to_string();
    }
    let cut: String = trimmed.chars().take(max_chars.saturating_sub(1)).collect();
    format!("{cut}…")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db;

    #[tokio::test]
    async fn artifacts_hub_collects_parent_and_subagent_artifacts_with_filters() {
        let dir = tempfile::tempdir().unwrap();
        let pool = db::connect_with(&dir.path().join("agent.db"), 2, &crate::app::MIGRATOR)
            .await
            .unwrap();

        sqlx::query(
            "INSERT INTO ai_conversations (id, user_id, title, created_at, updated_at)
             VALUES ('parent-1', 1, 'Main Project', 100, 100)",
        )
        .execute(&pool)
        .await
        .unwrap();

        sqlx::query(
            "INSERT INTO ai_conversations (id, user_id, title, parent_id, subagent_name, subagent_task, subagent_depth, created_at, updated_at)
             VALUES ('sub-1', 1, 'UI Builder', 'parent-1', 'UI Builder', 'Build dashboard', 1, 110, 110)",
        )
        .execute(&pool)
        .await
        .unwrap();

        let parent_blocks = json!([{
            "type": "tool",
            "id": "call-1",
            "name": "artifact",
            "status": "done",
            "input": {
                "id": "arch-doc",
                "title": "Architecture Plan",
                "kind": "markdown",
                "content": "# Architecture\nDetails here."
            }
        }]);
        let sub_blocks = json!([{
            "type": "tool",
            "id": "call-2",
            "name": "artifact",
            "status": "done",
            "input": {
                "id": "dash-app",
                "title": "Metrics Dashboard",
                "kind": "html",
                "content": "<h1>Metrics</h1>"
            }
        }]);

        sqlx::query(
            "INSERT INTO ai_messages (conversation_id, role, content, created_at, finished_at)
             VALUES ('parent-1', 'assistant', ?, 120, 120)",
        )
        .bind(parent_blocks.to_string())
        .execute(&pool)
        .await
        .unwrap();

        sqlx::query(
            "INSERT INTO ai_messages (conversation_id, role, content, created_at, finished_at)
             VALUES ('sub-1', 'assistant', ?, 130, 130)",
        )
        .bind(sub_blocks.to_string())
        .execute(&pool)
        .await
        .unwrap();

        let all = list_all_artifacts(&pool, 1, None, None, 50).await.unwrap();
        assert_eq!(all.len(), 2);
        assert_eq!(all[0]["title"], "Metrics Dashboard");
        assert_eq!(all[0]["subagentName"], "UI Builder");
        assert_eq!(all[1]["title"], "Architecture Plan");

        let only_html = list_all_artifacts(&pool, 1, None, Some("html"), 50)
            .await
            .unwrap();
        assert_eq!(only_html.len(), 1);
        assert_eq!(only_html[0]["callId"], "call-2");

        let by_query = list_all_artifacts(&pool, 1, Some("builder"), None, 50)
            .await
            .unwrap();
        assert_eq!(by_query.len(), 1);
        assert_eq!(by_query[0]["title"], "Metrics Dashboard");
    }

    #[test]
    fn subagent_notices_drain_once() {
        let mgr = Subagents::new();
        mgr.notify_finished("p1", "s1", "Researcher", "done", "Found 3 APIs");
        let drained = mgr.drain_notices("p1");
        assert_eq!(drained.len(), 1);
        assert!(drained[0].contains("Researcher"));
        assert!(mgr.drain_notices("p1").is_empty());
    }
}
