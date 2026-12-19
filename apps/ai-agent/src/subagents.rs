//! Simultaneous multi-agent (subagent) orchestration, inspired by DeepSeek
//! Harness's `dsh-subagent` + `dsh-tool-subagent`.
//!
//! Subagents can be:
//! - **Main Agent subagents** (`subagent_kind = "main"`): backed by one of the
//!   reusable persistent agents in `ai_agents`.
//! - **Temporary subagents** (`subagent_kind = "temporary"`): ad-hoc workers
//!   created for a single conversation with an optional custom system prompt;
//!   users can promote any temporary subagent into a permanent Main Agent so it
//!   can be reused across all other conversations.

use std::{
    collections::{HashMap, HashSet},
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

pub const MAX_DEPTH: i64 = 2;
pub const MAX_ACTIVE_PER_PARENT: usize = 8;

const SUBAGENT_AUTO_TOOLS: &[&str] = &[
    tools::LIST_FILES,
    tools::READ_FILE,
    tools::SEARCH_FILES,
    tools::SEARCH_DOCUMENTS,
    tools::LIST_SERVER_FILES,
    tools::READ_SERVER_FILE,
    tools::WEB_SEARCH,
    tools::FETCH_URL,
    tools::ARTIFACT,
    tools::JOB_LIST,
    tools::JOB_OUTPUT,
    tools::LIST_AGENTS,
    tools::WAIT_AGENTS,
    tools::SKILL,
];

#[derive(Debug, Default)]
struct Inner {
    notifiers: HashMap<String, Arc<Notify>>,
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

    /// A subagent of `parent_id` ended: wake whoever waits for it, and
    /// say so for the parent's news (see [`super::notices`]).
    pub fn notify_finished(
        &self,
        parent_id: &str,
        subagent_id: &str,
        subagent_name: &str,
        status: &str,
        snippet: &str,
    ) -> String {
        let notify = {
            let inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            inner.notifiers.get(parent_id).cloned()
        };
        if let Some(n) = notify {
            n.notify_waiters();
        }
        if snippet.is_empty() {
            format!("Subagent \"{subagent_name}\" ({subagent_id}) finished with status: {status}.")
        } else {
            format!("Subagent \"{subagent_name}\" ({subagent_id}) finished ({status}): {snippet}")
        }
    }
}

#[derive(Debug, Clone)]
pub struct SubagentSummary {
    pub id: String,
    pub parent_id: String,
    pub name: String,
    pub task: String,
    pub kind: String,
    pub agent_id: Option<String>,
    pub agent_name: String,
    pub system_prompt: String,
    pub promoted_agent_id: Option<String>,
    pub status: String,
    pub running: bool,
    pub waiting: bool,
    pub model: String,
    pub depth: i64,
    pub created_at: i64,
    pub updated_at: i64,
    pub elapsed_ms: i64,
    pub message_count: i64,
    pub artifact_count: usize,
    pub tool_count: usize,
    pub active_tool: Option<String>,
    pub input_tokens: i64,
    pub output_tokens: i64,
    pub cache_read_tokens: i64,
    pub estimated_cost: i64,
    pub output_preview: String,
    pub reasoning_preview: String,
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
            "kind": self.kind,
            "agentId": self.agent_id,
            "agentName": self.agent_name,
            "systemPrompt": self.system_prompt,
            "promotedAgentId": self.promoted_agent_id,
            "status": self.status,
            "running": self.running,
            "waiting": self.waiting,
            "model": self.model,
            "depth": self.depth,
            "createdAt": self.created_at,
            "updatedAt": self.updated_at,
            "elapsedMs": self.elapsed_ms,
            "messageCount": self.message_count,
            "artifactCount": self.artifact_count,
            "toolCount": self.tool_count,
            "activeTool": self.active_tool,
            "inputTokens": self.input_tokens,
            "outputTokens": self.output_tokens,
            "cacheReadTokens": self.cache_read_tokens,
            "estimatedCost": self.estimated_cost,
            "preview": self.output_preview,
            "reasoningPreview": self.reasoning_preview,
            "error": self.error,
            "artifacts": self.artifacts,
        })
    }
}

fn extract_reasoning(blocks: &[Value]) -> String {
    let mut out = String::new();
    for b in blocks {
        if b["type"] == "reasoning" {
            if let Some(t) = b["text"].as_str() {
                if !out.is_empty() && !t.is_empty() {
                    out.push('\n');
                }
                out.push_str(t);
            }
        }
    }
    out
}

pub async fn summarize_child(state: &Agent, child: &super::Conversation) -> SubagentSummary {
    let running = state.ai.running(&child.id);
    let msgs = super::messages(&state.db, &child.id)
        .await
        .unwrap_or_default();
    let live_blocks = state.ai.get(&child.id).map(|r| r.snapshot().blocks);

    let mut input_tokens = 0i64;
    let mut output_tokens = 0i64;
    let mut cache_read_tokens = 0i64;
    let mut estimated_cost = 0i64;
    let mut tool_count = 0usize;
    let mut active_tool: Option<String> = None;
    let mut finished_at: Option<i64> = None;

    for m in &msgs {
        if m.role == "assistant" {
            input_tokens += m.input_tokens;
            output_tokens += m.output_tokens;
            cache_read_tokens += m.cache_read_tokens;
            estimated_cost += m.estimated_cost;
            if let Some(f) = m.finished_at {
                finished_at = Some(f);
            }
            if let Some(arr) = m.content.as_array() {
                for b in arr {
                    if super::is_tool_block(b) {
                        tool_count += 1;
                        let st = b["status"].as_str().unwrap_or("");
                        if st == "running" || st == "pending" || st == "allowed" {
                            active_tool = b["name"].as_str().map(str::to_string);
                        }
                    }
                }
            }
        }
    }

    if let Some(ref blocks) = live_blocks {
        let mut live_tools = 0usize;
        let mut live_active: Option<String> = None;
        for b in blocks {
            if super::is_tool_block(b) {
                live_tools += 1;
                let st = b["status"].as_str().unwrap_or("");
                if st == "running" || st == "pending" || st == "allowed" {
                    live_active = b["name"].as_str().map(str::to_string);
                }
            }
        }
        if live_tools > tool_count {
            tool_count = live_tools;
        }
        if live_active.is_some() {
            active_tool = live_active;
        }
    }

    let last_assistant = msgs.iter().rev().find(|m| m.role == "assistant");
    let (status, error, full_output, reasoning_text) = if running {
        let text = live_blocks
            .as_ref()
            .map(|b| super::text_of(&Value::Array(b.clone())))
            .unwrap_or_default();
        let reasoning = live_blocks
            .as_ref()
            .map(|b| extract_reasoning(b))
            .unwrap_or_default();
        ("running".to_string(), String::new(), text, reasoning)
    } else if let Some(msg) = last_assistant {
        let reasoning = msg
            .content
            .as_array()
            .map(|b| extract_reasoning(b))
            .unwrap_or_default();
        (msg.status.clone(), msg.error.clone(), msg.text(), reasoning)
    } else {
        (
            "idle".to_string(),
            String::new(),
            String::new(),
            String::new(),
        )
    };

    let linked_agent = match child.agent_id.as_deref() {
        Some(aid) => super::agent(&state.db, aid).await.ok().flatten(),
        None => None,
    };
    let agent_name = linked_agent
        .as_ref()
        .map(|a| a.name.clone())
        .unwrap_or_default();
    let kind = if child.subagent_kind == "main" || child.promoted_agent_id.is_some() {
        "main".to_string()
    } else {
        "temporary".to_string()
    };
    let system_prompt = if !child.subagent_prompt.trim().is_empty() {
        child.subagent_prompt.clone()
    } else {
        linked_agent
            .as_ref()
            .map(|a| a.system_prompt.clone())
            .unwrap_or_default()
    };

    let end_ts = if running {
        now_ms()
    } else {
        finished_at.unwrap_or(child.updated_at)
    };
    let elapsed_ms = end_ts.saturating_sub(child.created_at).max(0);

    let artifacts =
        extract_artifacts_from_messages(&child.id, &child.title, &child.subagent_name, &msgs);
    let preview = compact_preview(&full_output, 360);
    let reasoning_preview = compact_preview(&reasoning_text, 220);

    SubagentSummary {
        id: child.id.clone(),
        parent_id: child.parent_id.clone().unwrap_or_default(),
        name: if child.subagent_name.is_empty() {
            child.title.clone()
        } else {
            child.subagent_name.clone()
        },
        task: child.subagent_task.clone(),
        kind,
        agent_id: child.agent_id.clone(),
        agent_name,
        system_prompt,
        promoted_agent_id: child.promoted_agent_id.clone(),
        status: status.clone(),
        running,
        waiting: status == "waiting" && !running,
        model: child.model.clone(),
        depth: child.subagent_depth,
        created_at: child.created_at,
        updated_at: child.updated_at,
        elapsed_ms,
        message_count: msgs.len() as i64,
        artifact_count: artifacts.len(),
        tool_count,
        active_tool,
        input_tokens,
        output_tokens,
        cache_read_tokens,
        estimated_cost,
        output_preview: preview,
        reasoning_preview,
        full_output,
        error,
        artifacts,
    }
}

pub async fn list_for_parent(
    state: &Agent,
    parent_id: &str,
) -> Result<Vec<SubagentSummary>, String> {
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

/// The enabled agent `query` names (turned off: never started, for anyone).
async fn find_main_agent(pool: &SqlitePool, query: &str) -> Result<Option<super::Agent>, String> {
    let q = query.trim();
    if q.is_empty() {
        return Ok(None);
    }
    let all: Vec<super::Agent> = super::agents(pool)
        .await
        .map_err(|e| e.to_string())?
        .into_iter()
        .filter(|a| a.enabled)
        .collect();
    Ok(super::library::find_agent(&all, q).cloned())
}

async fn effective_parent_model(
    pool: &SqlitePool,
    parent: &super::Conversation,
) -> (Option<String>, String) {
    let mut provider_id = parent.provider_id.clone().filter(|s| !s.trim().is_empty());
    let mut model = parent.model.trim().to_string();
    if (provider_id.is_none() || model.is_empty()) && parent.agent_id.is_some() {
        if let Ok(Some(agent)) = super::agent(pool, parent.agent_id.as_deref().unwrap_or("")).await
        {
            if provider_id.is_none() {
                provider_id = agent.provider_id.filter(|s| !s.trim().is_empty());
            }
            if model.is_empty() {
                model = agent.model.trim().to_string();
            }
        }
    }
    (provider_id, model)
}

#[allow(clippy::too_many_arguments)]
pub async fn spawn(
    state: &Agent,
    owner: &AuthUser,
    parent_id: &str,
    name: Option<String>,
    task: String,
    context: Option<String>,
    mode: Option<String>,
    agent_id_override: Option<String>,
    system_prompt: Option<String>,
    model_override: Option<String>,
    background: bool,
    timeout_secs: u32,
) -> Result<SubagentSummary, String> {
    let task = task.trim().to_string();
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

    let existing = list_for_parent(state, parent_id).await?;
    let active_count = existing.iter().filter(|s| s.running).count();
    if active_count >= MAX_ACTIVE_PER_PARENT {
        return Err(format!(
            "subagent limit reached ({MAX_ACTIVE_PER_PARENT} active in this chat); wait for one with wait_agents or stop one with stop_agent"
        ));
    }

    // The spawning member's own (a group's chat keeps each member's).
    let mut allowed_set: HashSet<String> = parent.allowed_for(owner.id).iter().cloned().collect();
    for tool in SUBAGENT_AUTO_TOOLS {
        allowed_set.insert((*tool).to_string());
    }
    let mut allowed_tools: Vec<String> = allowed_set.into_iter().collect();
    allowed_tools.sort();

    let (parent_provider_id, parent_model) = effective_parent_model(&state.db, &parent).await;
    let chat_model = parent_model.clone();

    let explicit_mode = mode
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_lowercase);
    let agent_ref = agent_id_override
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let name_clean = name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    let want_main = matches!(explicit_mode.as_deref(), Some("main" | "agent"))
        || (explicit_mode.is_none() && agent_ref.is_some());

    let resolved_main: Option<super::Agent> = if want_main {
        let lookup = agent_ref.or(name_clean.as_deref()).unwrap_or("");
        match find_main_agent(&state.db, lookup).await? {
            Some(a) => Some(a),
            None => {
                let avail: Vec<String> =
                    super::library::spawnable(super::agents(&state.db).await.unwrap_or_default())
                        .into_iter()
                        .map(|a| a.name)
                        .collect();
                let hint = if avail.is_empty() {
                    "Use mode: \"temporary\" instead, or make one with manage_agent.".to_string()
                } else {
                    format!("The agents are: {}.", avail.join(", "))
                };
                return Err(format!("There is no agent {lookup:?}. {hint}"));
            }
        }
    } else {
        None
    };

    let (
        subagent_kind,
        child_agent_id,
        child_provider_id,
        child_model,
        final_name,
        subagent_prompt,
    ) = if let Some(main_agent) = resolved_main {
        let provider = main_agent
            .provider_id
            .clone()
            .filter(|s| !s.trim().is_empty())
            .or(parent_provider_id);
        let model = model_override
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .or_else(|| {
                let m = main_agent.model.trim();
                if m.is_empty() {
                    None
                } else {
                    Some(m.to_string())
                }
            })
            .unwrap_or(parent_model);
        let display_name = name_clean.unwrap_or_else(|| main_agent.name.clone());
        (
            "main".to_string(),
            Some(main_agent.id),
            provider,
            model,
            display_name,
            String::new(),
        )
    } else {
        let display_name =
            name_clean.ok_or_else(|| "give the temporary subagent a short name".to_string())?;
        let model = model_override
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or(parent_model);
        let custom_prompt = system_prompt
            .as_deref()
            .map(str::trim)
            .unwrap_or("")
            .to_string();
        if custom_prompt.len() > super::MAX_PROMPT {
            return Err(format!(
                "system_prompt is limited to {} KiB",
                super::MAX_PROMPT / 1024
            ));
        }
        (
            "temporary".to_string(),
            None,
            parent_provider_id,
            model,
            display_name,
            custom_prompt,
        )
    };

    // A tier ("auto", "fast", "strong", "inherit") or a model name becomes a
    // provider and model the account may use: the top models may be on
    // another provider than the chat's. Unreadable limits: the chat's own.
    let limits = super::effective_limits(state, owner).await.ok();
    let usable: Vec<super::Provider> = super::providers(&state.db)
        .await
        .unwrap_or_default()
        .into_iter()
        .filter(|p| {
            p.enabled && p.usable_by(owner.id) && limits.as_ref().is_some_and(|l| l.allows(&p.id))
        })
        .collect();
    let (child_provider_id, child_model) = super::recommend::resolve_subagent_target(
        &state.db,
        &usable,
        child_provider_id.as_deref(),
        &child_model,
        &chat_model,
    )
    .await;

    let child_id = Uuid::new_v4().to_string();
    let now = now_ms();
    // A group's subagent keeps them as its spawning member's.
    let (allowed_json, member_json) = if parent.group_id.is_some() {
        let mut member = std::collections::BTreeMap::new();
        member.insert(owner.id, allowed_tools);
        (
            "[]".to_string(),
            serde_json::to_string(&member).unwrap_or_else(|_| "{}".into()),
        )
    } else {
        (
            serde_json::to_string(&allowed_tools).unwrap_or_else(|_| "[]".into()),
            "{}".to_string(),
        )
    };

    sqlx::query(
        "INSERT INTO ai_conversations (
            id, user_id, agent_id, provider_id, model, title, allowed_tools, member_tools, effort,
            workspace_id, parent_id, subagent_name, subagent_task, subagent_depth,
            subagent_kind, subagent_prompt, group_id, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&child_id)
    .bind(owner.id)
    .bind(&child_agent_id)
    .bind(&child_provider_id)
    .bind(&child_model)
    .bind(&final_name)
    .bind(&allowed_json)
    .bind(&member_json)
    .bind(parent.effort.map_or("", super::Effort::as_str))
    .bind(&parent.workspace_id)
    .bind(parent_id)
    .bind(&final_name)
    .bind(&task)
    .bind(parent.subagent_depth + 1)
    .bind(&subagent_kind)
    .bind(&subagent_prompt)
    .bind(parent.group_id)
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
        let results = wait_for(
            state,
            parent_id,
            Some(vec![child_id.clone()]),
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

#[allow(clippy::too_many_arguments)]
pub async fn promote_to_main(
    state: &Agent,
    owner: &AuthUser,
    parent_id: &str,
    subagent_id: &str,
    name_override: Option<String>,
    description_override: Option<String>,
    system_prompt_override: Option<String>,
    provider_id_override: Option<String>,
    model_override: Option<String>,
    // `admin` (an administrator's Save in the window) or `ai` (RAST AI's
    // manage_agent, or anyone else's Save).
    made_by: &str,
) -> Result<(super::Agent, SubagentSummary), String> {
    let child = super::conversation(&state.db, subagent_id)
        .await
        .map_err(|e| e.to_string())?
        .ok_or_else(|| format!("no subagent {subagent_id:?}"))?;
    if child.parent_id.as_deref() != Some(parent_id) {
        return Err(format!(
            "subagent {subagent_id:?} does not belong to this conversation"
        ));
    }

    let name = name_override
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| {
            if !child.subagent_name.trim().is_empty() {
                child.subagent_name.trim().to_string()
            } else {
                child.title.trim().to_string()
            }
        });
    if name.is_empty() {
        return Err("give the Main Agent a name".into());
    }
    if made_by != "admin" && super::library::builtin_name(&name) {
        return Err(super::library::BUILTIN_NAME_TAKEN.into());
    }
    if name.len() > super::MAX_NAME {
        return Err(format!("name is too long (max {} chars)", super::MAX_NAME));
    }

    let description = description_override
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| compact_preview(&child.subagent_task, 180));
    if description.len() > super::MAX_DESCRIPTION {
        return Err("description is too long".into());
    }

    let system_prompt = system_prompt_override
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| {
            if !child.subagent_prompt.trim().is_empty() {
                child.subagent_prompt.trim().to_string()
            } else if !child.subagent_task.trim().is_empty() {
                format!(
                    "You are {name}, a specialist AI agent.\n\nFocus area and working style:\n{}",
                    child.subagent_task.trim()
                )
            } else {
                format!("You are {name}, a focused specialist AI agent.")
            }
        });
    if system_prompt.len() > super::MAX_PROMPT {
        return Err(format!(
            "system prompt is limited to {} KiB",
            super::MAX_PROMPT / 1024
        ));
    }

    let provider_id = provider_id_override
        .filter(|s| !s.trim().is_empty())
        .or_else(|| child.provider_id.clone().filter(|s| !s.trim().is_empty()));
    if let Some(ref pid) = provider_id {
        if super::provider(&state.db, pid)
            .await
            .map_err(|e| e.to_string())?
            .is_none()
        {
            return Err("that provider no longer exists".into());
        }
    }
    let model = model_override
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| child.model.trim().to_string());

    let new_agent_id = super::new_id();
    let now = now_ms();

    let mut tx = state.db.begin().await.map_err(|e| e.to_string())?;
    sqlx::query(
        "INSERT INTO ai_agents (id, name, description, system_prompt, provider_id, model, skills, tools,
                                temperature, max_output_tokens, enabled, made_by, created_by,
                                created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, '[]', NULL, NULL, NULL, 1, ?, ?, ?, ?)",
    )
    .bind(&new_agent_id)
    .bind(&name)
    .bind(&description)
    .bind(&system_prompt)
    .bind(&provider_id)
    .bind(&model)
    .bind(if made_by == "admin" { "admin" } else { "ai" })
    .bind((made_by != "admin").then_some(owner.id))
    .bind(now)
    .bind(now)
    .execute(&mut *tx)
    .await
    .map_err(|e| format!("could not save Main Agent: {e}"))?;

    sqlx::query(
        "UPDATE ai_conversations
         SET promoted_agent_id = ?, agent_id = ?, subagent_kind = 'main', subagent_prompt = ?, updated_at = ?
         WHERE id = ?",
    )
    .bind(&new_agent_id)
    .bind(&new_agent_id)
    .bind(&system_prompt)
    .bind(now)
    .bind(&child.id)
    .execute(&mut *tx)
    .await
    .map_err(|e| format!("could not link subagent to Main Agent: {e}"))?;
    tx.commit().await.map_err(|e| e.to_string())?;

    let saved_agent = super::agent(&state.db, &new_agent_id)
        .await
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "saved Main Agent disappeared".to_string())?;
    let updated_child = super::conversation(&state.db, &child.id)
        .await
        .map_err(|e| e.to_string())?
        .unwrap_or(child);
    let summary = summarize_child(state, &updated_child).await;

    state.host.publish("ai.config", json!({ "what": "agents" }));
    publish_subagent(state, owner.id, &summary);

    Ok((saved_agent, summary))
}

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
        return Err(format!(
            "subagent {subagent_id:?} does not belong to this conversation"
        ));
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
        return Err(format!(
            "subagent {subagent_id:?} does not belong to this conversation"
        ));
    }
    state.ai.stop(subagent_id);
    tokio::time::sleep(Duration::from_millis(80)).await;
    let updated = super::conversation(&state.db, subagent_id)
        .await
        .map_err(|e| e.to_string())?
        .unwrap_or(child);
    let summary = summarize_child(state, &updated).await;
    publish_subagent(state, owner_id, &summary);
    Ok(summary)
}

pub async fn wait_for(
    state: &Agent,
    parent_id: &str,
    ids: Option<Vec<String>>,
    mode: &str,
    timeout_secs: u32,
) -> Result<Vec<SubagentSummary>, String> {
    let wait_any = mode.eq_ignore_ascii_case("any");
    let deadline =
        tokio::time::Instant::now() + Duration::from_secs(u64::from(timeout_secs.min(300)));
    let notifier = state.subagents.notifier(parent_id);

    loop {
        let all = list_for_parent(state, parent_id).await?;
        let target: Vec<SubagentSummary> = match &ids {
            Some(wanted) if !wanted.is_empty() => all
                .into_iter()
                .filter(|s| {
                    wanted
                        .iter()
                        .any(|w| w == &s.id || w.eq_ignore_ascii_case(&s.name))
                })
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

    let job = super::api::ai::build_subagent_job(state, owner, &child, prepared, reply_id)
        .await
        .map_err(|e| e.public_message())?;

    reservation.start(state.clone(), job);
    Ok(())
}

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
            "INSERT INTO ai_conversations (id, user_id, title, parent_id, subagent_name, subagent_task, subagent_depth, subagent_kind, created_at, updated_at)
             VALUES ('sub-1', 1, 'UI Builder', 'parent-1', 'UI Builder', 'Build dashboard', 1, 'temporary', 110, 110)",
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
    fn a_finished_subagent_says_so() {
        let mgr = Subagents::new();
        let news = mgr.notify_finished("p1", "s1", "Researcher", "done", "Found 3 APIs");
        assert_eq!(
            news,
            "Subagent \"Researcher\" (s1) finished (done): Found 3 APIs"
        );
        let news = mgr.notify_finished("p1", "s2", "Worker", "error", "");
        assert_eq!(
            news,
            "Subagent \"Worker\" (s2) finished with status: error."
        );
    }
}
