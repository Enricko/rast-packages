//! RAST AI API (`/api/ai/*`, app `agent`; see [`crate::ai`]).
//!
//! People who may open the app chat in their own conversations
//! (`/api/ai/options`, `/api/ai/conversations…`, `/api/ai/usage`).
//! Administrators also set up providers, agents, skills and limits, and read
//! every account's conversations (each read of someone else's conversation
//! is audited). Tool calls wait for the conversation's owner:
//! `POST /api/ai/conversations/{id}/tools/{callId}`.

use axum::{
    body::Body,
    extract::{DefaultBodyLimit, Path, Query, State},
    http::{header, HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post, put},
    Json, Router,
};
use futures::StreamExt;
use serde::Deserialize;
use serde_json::{json, Value};
use sqlx::Row;

use crate::{
    ai::{
        self,
        host::Agent,
        provider,
        run::{ReplyJob, Tally},
        tools, Kind, LimitRule,
    },
    audit::AuditLog,
    auth::{AdminUser, AuthUser, ClientIp},
    db::now_ms,
    error::{AppError, AppResult},
};

pub fn routes() -> Router<Agent> {
    Router::new()
        .route("/api/ai/options", get(options))
        .route("/api/ai/chat-defaults", put(set_chat_defaults))
        .route("/api/ai/whats-new", post(whats_new_seen))
        .route("/api/ai/usage", get(my_usage))
        .route("/api/ai/quota", get(my_quota))
        .route(
            "/api/ai/conversations",
            get(list_conversations).post(create_conversation),
        )
        .route(
            "/api/ai/conversations/{id}",
            get(get_conversation)
                .patch(update_conversation)
                .delete(delete_conversation),
        )
        .route(
            "/api/ai/workspaces",
            get(list_workspaces).post(create_workspace),
        )
        .route(
            "/api/ai/workspaces/{id}",
            axum::routing::patch(update_workspace).delete(delete_workspace),
        )
        .route(
            "/api/ai/workspaces/{id}/documents",
            get(workspace_documents),
        )
        .route("/api/ai/conversations/{id}/messages", post(send_message))
        .route("/api/ai/files", post(upload_file))
        .route("/api/ai/files/{id}", get(get_file).delete(delete_file))
        .route("/api/ai/view", get(view_url))
        .route("/api/ai/view/page", get(view_page))
        .route("/api/ai/view/html", get(view_html))
        .route("/api/ai/view/convert", post(convert_document))
        .route("/api/ai/view/converted/{id}", get(converted_document))
        .route("/api/ai/conversations/{id}/stop", post(stop_reply))
        .route(
            "/api/ai/conversations/{id}/compact",
            post(compact_conversation),
        )
        .route("/api/ai/live/{id}/{app}", get(live_stream))
        .route("/api/ai/live/{id}/{app}/input", post(live_input))
        .route("/api/ai/conversations/{id}/retry", post(retry_now))
        .route("/api/ai/conversations/{id}/continue", post(continue_reply))
        .route(
            "/api/ai/conversations/{id}/artifacts/{call_id}",
            get(get_artifact),
        )
        .route("/api/ai/artifacts", get(list_artifacts))
        .route("/api/ai/conversations/{id}/jobs", get(list_jobs))
        .route(
            "/api/ai/conversations/{id}/jobs/{job_id}/stop",
            post(stop_job),
        )
        .route(
            "/api/ai/conversations/{id}/subagents",
            get(list_subagents).post(spawn_subagent),
        )
        .route(
            "/api/ai/conversations/{id}/subagents/{sub_id}/stop",
            post(stop_subagent),
        )
        .route(
            "/api/ai/conversations/{id}/subagents/{sub_id}/message",
            post(message_subagent),
        )
        .route(
            "/api/ai/conversations/{id}/subagents/{sub_id}/promote",
            post(promote_subagent),
        )
        .route(
            "/api/ai/conversations/{id}/tools/{call_id}",
            post(decide_tool),
        )
        // A picture of an app's window comes as base64.
        .route(
            "/api/ai/conversations/{id}/tools/{call_id}/answer",
            post(answer_tool).layer(DefaultBodyLimit::max(32 * 1024 * 1024)),
        )
        .route("/api/ai/search", get(get_search).put(put_search))
        .route("/api/ai/search/test", post(test_search))
        .route("/api/ai/server-access", put(put_server_access))
        .route("/api/ai/file-limit", put(put_file_limit))
        .route("/api/ai/suggest-next", put(put_suggest_next))
        .route("/api/ai/top-recommendations", put(put_top_recommendations))
        .route(
            "/api/ai/memory",
            get(get_memory).post(add_memory).delete(forget_memory),
        )
        .route("/api/ai/memory/settings", put(put_memory_settings))
        .route("/api/ai/spaces", get(list_spaces))
        .route(
            "/api/ai/memory/{id}",
            put(update_memory).delete(delete_memory),
        )
        .route("/api/ai/github", get(get_github).delete(disconnect_github))
        .route("/api/ai/github/client-id", put(put_github_client_id))
        .route("/api/ai/github/connect", post(connect_github))
        .route("/api/ai/github/connect/poll", post(poll_github))
        .route("/api/ai/github/connect/cancel", post(cancel_github))
        .route("/api/ai/admin/overview", get(admin_overview))
        .route("/api/ai/admin/conversations", get(admin_conversations))
        .route("/api/ai/admin/usage", get(admin_usage_all))
        .route("/api/ai/admin/usage/{user_id}", get(admin_usage))
        .route("/api/ai/providers", post(create_provider))
        .route("/api/ai/providers/models", post(probe_models))
        .route("/api/ai/providers/sign-in", post(start_sign_in))
        .route("/api/ai/providers/sign-in/finish", post(finish_sign_in))
        .route("/api/ai/providers/sign-in/poll", post(poll_sign_in))
        .route(
            "/api/ai/providers/import/claude-code",
            post(import_claude_code),
        )
        .route("/api/ai/providers/{id}/sign-out", post(sign_out_provider))
        .route("/api/ai/providers/{id}/prices", put(put_model_price))
        .route("/api/ai/prices", get(get_prices))
        .route("/api/ai/prices/refresh", post(refresh_prices))
        .route(
            "/api/ai/providers/{id}",
            put(update_provider).delete(delete_provider),
        )
        .route("/api/ai/providers/{id}/accounts", post(add_account))
        .route(
            "/api/ai/providers/{id}/accounts/{account_id}",
            put(update_account).delete(delete_account),
        )
        .route(
            "/api/ai/providers/{id}/accounts/{account_id}/limits",
            put(put_account_limits),
        )
        .route("/api/ai/admin/quota", get(admin_quota))
        .route("/api/ai/admin/quota/refresh", post(refresh_quota))
        .route("/api/ai/admin/rotation", put(put_rotation_for_all))
        .route("/api/ai/providers/{id}/rotation", put(put_rotation))
        .route("/api/ai/agents", post(create_agent))
        .route(
            "/api/ai/agents/{id}",
            put(update_agent).delete(delete_agent),
        )
        .route("/api/ai/library", get(library))
        .route("/api/ai/skills", post(create_skill))
        .route(
            "/api/ai/skills/{id}",
            put(update_skill).delete(delete_skill),
        )
        .route(
            "/api/ai/limits/{subject}",
            put(put_limit).delete(delete_limit),
        )
}

// ------------------------------------------------------------- helpers

fn required(value: &str, what: &str, max: usize) -> AppResult<String> {
    let value = value.trim();
    if value.is_empty() {
        return Err(AppError::bad_request(format!("{what} is required")));
    }
    bounded(value, what, max)
}

fn bounded(value: &str, what: &str, max: usize) -> AppResult<String> {
    if value.chars().count() > max {
        return Err(AppError::bad_request(format!(
            "{what} is longer than {max} characters"
        )));
    }
    Ok(value.to_string())
}

fn models_list(models: &[String]) -> AppResult<Vec<String>> {
    if models.len() > ai::MAX_MODELS {
        return Err(AppError::bad_request(format!(
            "at most {} models per provider",
            ai::MAX_MODELS
        )));
    }
    let mut out: Vec<String> = Vec::new();
    for model in models {
        let model = model.trim();
        if model.is_empty() {
            continue;
        }
        if model.len() > ai::MAX_MODEL_NAME || model.chars().any(char::is_control) {
            return Err(AppError::bad_request(format!(
                "{model:?} is not a model name"
            )));
        }
        if !out.iter().any(|m| m == model) {
            out.push(model.to_string());
        }
    }
    Ok(out)
}

/// Tell the app's open pages that the setup changed.
fn config_changed(state: &Agent, what: &str) {
    state.host.publish("ai.config", json!({ "what": what }));
}

async fn audit_admin(
    state: &Agent,
    admin: &AuthUser,
    ip: &ClientIp,
    action: &str,
    kind: &str,
    id: &str,
    name: &str,
) {
    state
        .host
        .audit(
            AuditLog::new(action)
                .actor(admin)
                .object(kind, id)
                .path(name)
                .success()
                .ip(ip.as_string()),
        )
        .await;
}

/// The conversation, if `user` has it (theirs, or one of their group's
/// space; administrators: any, read-only).
async fn owned(
    state: &Agent,
    user: &AuthUser,
    id: &str,
    write: bool,
) -> AppResult<ai::Conversation> {
    let conversation = ai::conversation(&state.db, id)
        .await?
        .ok_or(AppError::NotFound("conversation not found"))?;
    if member_of(state, user, &conversation).await {
        return Ok(conversation);
    }
    if user.is_admin() && !write {
        return Ok(conversation);
    }
    if user.is_admin() {
        return Err(AppError::Forbidden(
            "administrators can read other accounts' conversations but not write in them",
        ));
    }
    Err(AppError::NotFound("conversation not found"))
}

/// Whether the chat is `user`'s to write in: their own, or one of the space
/// of a group they are in (its events then go to the group's members).
async fn member_of(state: &Agent, user: &AuthUser, conversation: &ai::Conversation) -> bool {
    match conversation.group_id {
        None => conversation.user_id == user.id,
        Some(group) => {
            let member = ai::spaces::get(state, user.id, group).await.is_some();
            if member {
                ai::spaces::tune(state, conversation).await;
            }
            member
        }
    }
}

/// The space a new chat goes in (`groupId`), when `user` is in that group.
async fn space_for(
    state: &Agent,
    user: &AuthUser,
    group_id: Option<i64>,
) -> AppResult<Option<ai::spaces::Space>> {
    match group_id {
        None => Ok(None),
        Some(group) => ai::spaces::get(state, user.id, group)
            .await
            .map(Some)
            .ok_or(AppError::NotFound("group space not found")),
    }
}

/// Provider and model a conversation uses, checked against the account's
/// limits: its own choice, else its agent's.
struct Resolved {
    provider: ai::Provider,
    model: String,
    agent: Option<ai::Agent>,
}

async fn resolve(
    state: &Agent,
    user: &AuthUser,
    agent_id: Option<&str>,
    provider_id: Option<&str>,
    model: &str,
) -> AppResult<Resolved> {
    let agent = match agent_id {
        Some(id) => {
            let agent = ai::agent(&state.db, id)
                .await?
                .ok_or_else(|| AppError::bad_request("that agent no longer exists"))?;
            if !agent.enabled && !user.is_admin() {
                return Err(AppError::bad_request("that agent is turned off"));
            }
            Some(agent)
        }
        None => None,
    };
    let provider_id = provider_id
        .map(str::to_string)
        .or_else(|| agent.as_ref().and_then(|a| a.provider_id.clone()))
        .ok_or_else(|| AppError::bad_request("pick a model first"))?;
    let model = if model.trim().is_empty() {
        agent.as_ref().map(|a| a.model.clone()).unwrap_or_default()
    } else {
        model.trim().to_string()
    };
    if model.is_empty() {
        return Err(AppError::bad_request("pick a model first"));
    }
    let mut provider = ai::provider(&state.db, &provider_id)
        .await?
        .ok_or_else(|| AppError::bad_request("that provider no longer exists"))?;
    // One of a provider's other accounts: its provider.
    if let Some(first) = provider.pool_id.clone() {
        provider = ai::provider(&state.db, &first)
            .await?
            .ok_or_else(|| AppError::bad_request("that provider no longer exists"))?;
    }
    // An agent's tier ("fast", "strong") is one of the provider's models.
    let first_model = provider.models.first().cloned().unwrap_or_default();
    let model = ai::recommend::resolve(&state.db, &provider, &model, &first_model).await;
    if model.is_empty() {
        return Err(AppError::bad_request("pick a model first"));
    }
    if !provider.enabled {
        return Err(AppError::bad_request(format!(
            "{} is turned off",
            provider.name
        )));
    }
    if !provider.usable_by(user.id) {
        return Err(AppError::Forbidden(
            "only the account that signed in to this plan may use it",
        ));
    }
    if !user.is_admin() {
        let limits = ai::effective_limits(state, user).await?;
        if !limits.allows(&provider.id) {
            return Err(AppError::Forbidden(
                "your account may not use this provider",
            ));
        }
        let agents_model = agent.as_ref().is_some_and(|a| {
            a.provider_id.as_deref() == Some(provider.id.as_str()) && a.model == model
        });
        if !agents_model && !provider.models.contains(&model) {
            return Err(AppError::bad_request(
                "that model is not offered; pick another one",
            ));
        }
    }
    Ok(Resolved {
        provider,
        model,
        agent,
    })
}

// --------------------------------------------------------------- people

/// Providers as the chat lists them, each with the models that fit "fast"
/// and "strong" work (see [`ai::recommend`]).
async fn with_recommended(state: &Agent, providers: &[ai::Provider]) -> Vec<Value> {
    let mut picks = ai::recommend::for_providers(&state.db, providers).await;
    providers
        .iter()
        .map(|p| {
            let mut json = p.public_json();
            json["recommended"] = picks.remove(&p.id).unwrap_or(Value::Null);
            json
        })
        .collect()
}

/// GET /api/ai/options — what the account can chat with, and its allowance.
async fn options(State(state): State<Agent>, user: AuthUser) -> AppResult<Json<Value>> {
    let limits = ai::effective_limits(&state, &user).await?;
    let providers: Vec<ai::Provider> = ai::providers(&state.db)
        .await?
        .into_iter()
        .filter(|p| p.enabled && limits.allows(&p.id) && p.usable_by(user.id))
        .collect();
    let agents: Vec<Value> = ai::agents(&state.db)
        .await?
        .into_iter()
        .filter(|a| a.enabled && !a.builtin())
        .filter(|a| {
            a.provider_id
                .as_deref()
                .is_none_or(|id| providers.iter().any(|p| p.id == id))
        })
        .map(|a| a.public_json())
        .collect();
    let configured: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM ai_providers")
        .fetch_one(&state.db)
        .await?;
    let seen = crate::db::get_setting(&state.db, &whats_new_key(user.id)).await;
    Ok(Json(json!({
        "isAdmin": user.is_admin(),
        "chatDefaults": chat_defaults(&state, user.id).await,
        "version": ai::app::VERSION,
        "whatsNewSeen": seen,
        "configured": configured > 0,
        "providers": with_recommended(&state, &providers).await,
        "topRecommendations": ai::recommend::usable_top_recommendations(&state.db, &providers)
            .await
            .into_iter()
            .map(|usable| usable.item)
            .collect::<Vec<_>>(),
        "agents": agents,
        "allowance": ai::allowance(&state.db, user.id, &limits).await?,
        "fileLimit": ai::files::max_upload(&state.db).await,
        "commands": ai::commands::list(&state.db).await,
    })))
}

fn chat_defaults_key(user_id: i64) -> String {
    format!("ai.chat-defaults.{user_id}")
}

/// What an account's new chats start with: the effort and the tools that
/// run without asking it last picked (`{"effort": "", "allowedTools": []}`
/// until it picks).
async fn chat_defaults(state: &Agent, user_id: i64) -> Value {
    let kept = crate::db::get_setting(&state.db, &chat_defaults_key(user_id))
        .await
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        .unwrap_or_else(|| json!({}));
    // Kept values that no longer pass (a tool renamed, an effort removed)
    // fall back to the defaults.
    let effort = kept["effort"]
        .as_str()
        .filter(|e| ai::Effort::parse(e).is_ok())
        .unwrap_or("");
    let tools: Vec<String> = kept["allowedTools"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .filter(|name| tools::may_skip_asking(name))
        .map(str::to_string)
        .collect();
    json!({"effort": effort, "allowedTools": tools})
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ChatDefaults {
    effort: Option<String>,
    allowed_tools: Option<Vec<String>>,
}

/// PUT /api/ai/chat-defaults — the effort and permissions this account's
/// new chats start with (the ones it picked last, on any device).
async fn set_chat_defaults(
    State(state): State<Agent>,
    user: AuthUser,
    Json(body): Json<ChatDefaults>,
) -> AppResult<Json<Value>> {
    let mut next = chat_defaults(&state, user.id).await;
    if let Some(effort) = &body.effort {
        let effort = ai::Effort::parse(effort).map_err(AppError::bad_request)?;
        next["effort"] = json!(effort.map_or("", ai::Effort::as_str));
    }
    if let Some(list) = &body.allowed_tools {
        next["allowedTools"] = json!(allowed_tool_list(list)?);
    }
    crate::db::set_setting(&state.db, &chat_defaults_key(user.id), &next.to_string()).await?;
    Ok(Json(json!({ "chatDefaults": next })))
}

fn whats_new_key(user_id: i64) -> String {
    format!("ai.whats-new.{user_id}")
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct WhatsNewSeen {
    version: String,
}

/// POST /api/ai/whats-new — this account read what is new in `version`
/// (the window shows it once per version).
async fn whats_new_seen(
    State(state): State<Agent>,
    user: AuthUser,
    Json(body): Json<WhatsNewSeen>,
) -> AppResult<Json<Value>> {
    let version = body.version.trim();
    if version.is_empty()
        || version.len() > 32
        || !version
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-')
    {
        return Err(AppError::bad_request("version is like 1.3.0"));
    }
    crate::db::set_setting(&state.db, &whats_new_key(user.id), version).await?;
    Ok(Json(json!({ "whatsNewSeen": version })))
}

/// GET /api/ai/usage
async fn my_usage(State(state): State<Agent>, user: AuthUser) -> AppResult<Json<Value>> {
    let limits = ai::effective_limits(&state, &user).await?;
    Ok(Json(json!({
        "limits": limits,
        "allowance": ai::allowance(&state.db, user.id, &limits).await?,
    })))
}

#[derive(Debug, Deserialize)]
struct ListQuery {
    q: Option<String>,
    limit: Option<i64>,
    /// Only the chats with a message in this many days, and the pinned
    /// ones (the answer counts the rest: `older`); a search finds them all.
    #[serde(rename = "recentDays")]
    recent_days: Option<i64>,
    /// Older chats a page at a time: those last changed before this time
    /// (ms), newest first, not pinned (the answer says when `more` wait).
    before: Option<i64>,
    #[serde(rename = "userId")]
    user_id: Option<i64>,
    /// A group's space (none: the account's own chats).
    #[serde(rename = "groupId")]
    group_id: Option<i64>,
}

/// The chats an account keeps in view: those of the last week (older ones
/// are a search, or a page of older chats, away).
const RECENT_DAYS_MAX: i64 = 365;

/// GET /api/ai/conversations — the account's own, newest first.
/// Searches both titles and message contents when `q` is given; returns
/// top-level conversations with live subagent/background job summaries.
/// `recentDays` keeps the list to the chats of those days and the pinned
/// ones (`since`: from when, ms; `older`: how many more there are),
/// `before` pages through the older ones (`more`: another page waits).
async fn list_conversations(
    State(state): State<Agent>,
    user: AuthUser,
    Query(query): Query<ListQuery>,
) -> AppResult<Json<Value>> {
    let recent_days = query.recent_days.map(|days| days.clamp(1, RECENT_DAYS_MAX));
    let limit = query
        .limit
        .unwrap_or(if recent_days.is_some() { 500 } else { 200 })
        .clamp(1, 500);
    // The account's own chats, or a space of one of its groups.
    let group = space_for(&state, &user, query.group_id)
        .await?
        .map_or(0, |space| space.group_id);
    let q_trimmed = query.q.as_deref().unwrap_or("").trim();
    let pattern = format!("%{q_trimmed}%");
    // `recentDays`: from when the list holds every chat, and how many older ones wait.
    let mut older: Option<(i64, i64)> = None;
    let mut more: Option<bool> = None;
    let rows = if q_trimmed.is_empty() && query.before.is_some() {
        let before = query.before.unwrap_or(0);
        let mut rows = sqlx::query(
            "SELECT c.*, (SELECT status FROM ai_messages m WHERE m.conversation_id = c.id
                          ORDER BY m.id DESC LIMIT 1) AS last_status
             FROM ai_conversations c
             WHERE (CASE WHEN ? > 0 THEN c.group_id = ? ELSE c.user_id = ? AND c.group_id IS NULL END) AND c.parent_id IS NULL
               AND c.pinned_at IS NULL AND c.updated_at < ?
             ORDER BY c.updated_at DESC LIMIT ?",
        )
        .bind(group)
        .bind(group)
        .bind(user.id)
        .bind(before)
        .bind(limit + 1)
        .fetch_all(&state.db)
        .await?;
        more = Some(rows.len() as i64 > limit);
        rows.truncate(limit as usize);
        rows
    } else if let (true, Some(days)) = (q_trimmed.is_empty(), recent_days) {
        let since = chrono::Utc::now().timestamp_millis() - days * 24 * 60 * 60 * 1000;
        let count: i64 = sqlx::query_scalar(
                "SELECT COUNT(*) FROM ai_conversations c
                 WHERE (CASE WHEN ? > 0 THEN c.group_id = ? ELSE c.user_id = ? AND c.group_id IS NULL END) AND c.parent_id IS NULL
                   AND c.pinned_at IS NULL AND c.updated_at < ?",
            )
            .bind(group)
            .bind(group)
            .bind(user.id)
            .bind(since)
            .fetch_one(&state.db)
            .await?;
        older = Some((since, count));
        sqlx::query(
            "SELECT c.*, (SELECT status FROM ai_messages m WHERE m.conversation_id = c.id
                          ORDER BY m.id DESC LIMIT 1) AS last_status
             FROM ai_conversations c
             WHERE (CASE WHEN ? > 0 THEN c.group_id = ? ELSE c.user_id = ? AND c.group_id IS NULL END) AND c.parent_id IS NULL
               AND (c.updated_at >= ? OR c.pinned_at IS NOT NULL)
             ORDER BY c.pinned_at IS NULL, c.updated_at DESC LIMIT ?",
        )
        .bind(group)
        .bind(group)
        .bind(user.id)
        .bind(since)
        .bind(limit)
        .fetch_all(&state.db)
        .await?
    } else if q_trimmed.is_empty() {
        sqlx::query(
            "SELECT c.*, (SELECT status FROM ai_messages m WHERE m.conversation_id = c.id
                          ORDER BY m.id DESC LIMIT 1) AS last_status
             FROM ai_conversations c
             WHERE (CASE WHEN ? > 0 THEN c.group_id = ? ELSE c.user_id = ? AND c.group_id IS NULL END) AND c.parent_id IS NULL
             ORDER BY c.pinned_at IS NULL, c.updated_at DESC LIMIT ?",
        )
        .bind(group)
        .bind(group)
        .bind(user.id)
        .bind(limit)
        .fetch_all(&state.db)
        .await?
    } else {
        sqlx::query(
            "SELECT c.*, (SELECT status FROM ai_messages m WHERE m.conversation_id = c.id
                          ORDER BY m.id DESC LIMIT 1) AS last_status
             FROM ai_conversations c
             WHERE (CASE WHEN ? > 0 THEN c.group_id = ? ELSE c.user_id = ? AND c.group_id IS NULL END) AND c.parent_id IS NULL
               AND (
                 c.title LIKE ?
                 OR EXISTS (
                   SELECT 1 FROM ai_messages m
                   WHERE m.conversation_id = c.id AND m.content LIKE ?
                 )
                 OR EXISTS (
                   SELECT 1 FROM ai_conversations ch
                   WHERE ch.parent_id = c.id
                     AND (ch.subagent_name LIKE ? OR ch.subagent_task LIKE ?)
                 )
               )
             ORDER BY c.pinned_at IS NULL, c.updated_at DESC LIMIT ?",
        )
        .bind(group)
        .bind(group)
        .bind(user.id)
        .bind(&pattern)
        .bind(&pattern)
        .bind(&pattern)
        .bind(&pattern)
        .bind(limit)
        .fetch_all(&state.db)
        .await?
    };

    // The listed chats' direct subagents, to nest their summaries in one pass.
    let listed: Vec<String> = rows.iter().map(|row| row.get::<String, _>("id")).collect();
    let child_rows = sqlx::query(
        "SELECT c.*, (SELECT status FROM ai_messages m WHERE m.conversation_id = c.id
                      ORDER BY m.id DESC LIMIT 1) AS last_status
         FROM ai_conversations c
         WHERE (CASE WHEN ? > 0 THEN c.group_id = ? ELSE c.user_id = ? AND c.group_id IS NULL END)
           AND c.parent_id IN (SELECT value FROM json_each(?))
         ORDER BY c.created_at ASC",
    )
    .bind(group)
    .bind(group)
    .bind(user.id)
    .bind(serde_json::to_string(&listed).unwrap_or_else(|_| "[]".into()))
    .fetch_all(&state.db)
    .await?;

    let mut children_by_parent: std::collections::HashMap<String, Vec<ai::Conversation>> =
        std::collections::HashMap::new();
    for row in &child_rows {
        let child = ai::conversation_from_row(row);
        if let Some(pid) = child.parent_id.clone() {
            children_by_parent.entry(pid).or_default().push(child);
        }
    }

    let mut items = Vec::with_capacity(rows.len());
    for row in &rows {
        let c = ai::conversation_from_row(row);
        let running = state.ai.running(&c.id);
        let mut v = c.json(None, running);
        let subs = children_by_parent
            .get(&c.id)
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        let mut active_subagents = 0usize;
        let mut sub_items = Vec::with_capacity(subs.len());
        for sub in subs {
            let sub_running = state.ai.running(&sub.id);
            if sub_running {
                active_subagents += 1;
            }
            sub_items.push(json!({
                "id": sub.id,
                "name": if sub.subagent_name.is_empty() { &sub.title } else { &sub.subagent_name },
                "task": sub.subagent_task,
                "kind": if sub.subagent_kind == "main" || sub.promoted_agent_id.is_some() { "main" } else { "temporary" },
                "running": sub_running,
                "waiting": sub.waiting && !sub_running,
                "updatedAt": sub.updated_at,
            }));
        }
        let active_jobs = state.jobs.active_count(&c.id);
        v["subagentCount"] = json!(subs.len());
        v["activeSubagents"] = json!(active_subagents);
        v["activeJobs"] = json!(active_jobs);
        v["subagents"] = json!(sub_items);
        items.push(v);
    }
    let mut answer = json!({ "items": items });
    if let Some((since, count)) = older {
        answer["since"] = json!(since);
        answer["older"] = json!(count);
    }
    if let Some(more) = more {
        answer["more"] = json!(more);
    }
    Ok(Json(answer))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct NewConversation {
    agent_id: Option<String>,
    provider_id: Option<String>,
    #[serde(default)]
    model: String,
    /// How hard the model thinks (`""`: the provider's default).
    #[serde(default)]
    effort: String,
    /// Tools that run without asking from the start.
    #[serde(default)]
    allowed_tools: Vec<String>,
    /// The workspace it focuses on.
    workspace_id: Option<String>,
    /// A space of one of the account's groups (see [`ai::spaces`]): the
    /// chat is every member's and works in the group's folder.
    group_id: Option<i64>,
    /// Start in server-enforced read-only Plan mode.
    #[serde(default)]
    plan_mode: bool,
}

/// Tools that may run without asking, without repeats.
fn allowed_tool_list(list: &[String]) -> AppResult<Vec<String>> {
    let mut allowed: Vec<String> = Vec::new();
    for name in list {
        if !tools::may_skip_asking(name) {
            return Err(AppError::bad_request(format!(
                "{name:?} cannot run without asking"
            )));
        }
        if !allowed.contains(name) {
            allowed.push(name.clone());
        }
    }
    Ok(allowed)
}

/// POST /api/ai/conversations
async fn create_conversation(
    State(state): State<Agent>,
    user: AuthUser,
    Json(body): Json<NewConversation>,
) -> AppResult<Json<Value>> {
    let effort = ai::Effort::parse(&body.effort).map_err(AppError::bad_request)?;
    let allowed_tools = allowed_tool_list(&body.allowed_tools)?;
    let space = space_for(&state, &user, body.group_id).await?;
    let workspace_id = match body.workspace_id.as_deref() {
        // A group's chat works in the group's folder.
        _ if space.is_some() => None,
        None | Some("") => None,
        Some(id) => Some(own_workspace(&state, &user, id).await?.id),
    };
    let resolved = resolve(
        &state,
        &user,
        body.agent_id.as_deref(),
        body.provider_id.as_deref(),
        &body.model,
    )
    .await?;
    let now = now_ms();
    let mut conversation = ai::Conversation {
        id: ai::new_id(),
        user_id: user.id,
        agent_id: resolved.agent.as_ref().map(|a| a.id.clone()),
        provider_id: Some(resolved.provider.id.clone()),
        model: resolved.model.clone(),
        title: String::new(),
        allowed_tools: Vec::new(),
        member_tools: Default::default(),
        effort,
        waiting: false,
        pinned_at: None,
        workspace_id,
        parent_id: None,
        subagent_name: String::new(),
        subagent_task: String::new(),
        subagent_depth: 0,
        subagent_kind: "temporary".to_string(),
        subagent_prompt: String::new(),
        promoted_agent_id: None,
        group_id: space.as_ref().map(|space| space.group_id),
        plan_mode: body.plan_mode,
        compacted_summary: String::new(),
        compacted_up_to: 0,
        created_at: now,
        updated_at: now,
    };
    // In a group's chat they are the starting member's own.
    conversation.set_allowed_for(user.id, allowed_tools);
    sqlx::query(
        "INSERT INTO ai_conversations (id, user_id, agent_id, provider_id, model, title, allowed_tools,
                                       member_tools, effort, workspace_id, group_id, plan_mode, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&conversation.id)
    .bind(user.id)
    .bind(&conversation.agent_id)
    .bind(&conversation.provider_id)
    .bind(&conversation.model)
    .bind(serde_json::to_string(&conversation.allowed_tools).unwrap_or_else(|_| "[]".into()))
    .bind(conversation.member_tools_json())
    .bind(conversation.effort.map_or("", ai::Effort::as_str))
    .bind(&conversation.workspace_id)
    .bind(conversation.group_id)
    .bind(i64::from(conversation.plan_mode))
    .bind(now)
    .bind(now)
    .execute(&state.db)
    .await?;
    ai::spaces::tune(&state, &conversation).await;
    let value = conversation.json(None, false);
    state.host.publish_user_and_admin(
        "ai.conversation",
        user.id,
        json!({ "conversation": conversation.json(Some(&user.username), false) }),
    );
    Ok(Json(json!({ "conversation": value })))
}

/// GET /api/ai/conversations/{id} — with its messages; a reply being
/// written comes with what it has so far (`seq`: deltas already in it).
async fn get_conversation(
    State(state): State<Agent>,
    user: AuthUser,
    ip: ClientIp,
    Path(id): Path<String>,
) -> AppResult<Json<Value>> {
    let conversation = owned(&state, &user, &id, false).await?;
    let mine = member_of(&state, &user, &conversation).await;
    let mut owner: Option<String> = None;
    if !mine {
        let name = state
            .host
            .account(conversation.user_id)
            .await?
            .map(|a| a.username);
        state
            .host
            .audit(
                AuditLog::new("ai.conversation.view")
                    .actor(&user)
                    .object("ai_conversation", &conversation.id)
                    .path(format!(
                        "{} — {}",
                        name.as_deref().unwrap_or("?"),
                        conversation.title
                    ))
                    .success()
                    .ip(ip.as_string()),
            )
            .await;
        owner = name;
    }
    let active = state.ai.get(&conversation.id);
    let mut messages: Vec<Value> = ai::messages(&state.db, &conversation.id)
        .await?
        .iter()
        .map(ai::Message::json)
        .collect();
    let mut seq = 0u64;
    if let Some(run) = &active {
        let snapshot = run.snapshot();
        seq = snapshot.seq;
        let message_id = run.message_id();
        for message in &mut messages {
            if message["id"] == message_id && message["status"] == "streaming" {
                message["content"] = Value::Array(snapshot.blocks.clone());
                if let Some(retry) = &snapshot.retry {
                    message["retry"] = retry.json(crate::db::now_ms());
                }
            }
        }
    }
    let subagents = ai::subagents::list_for_parent(&state, &conversation.id)
        .await
        .unwrap_or_default();
    let jobs: Vec<Value> = state
        .jobs
        .list(&conversation.id)
        .into_iter()
        .map(|j| j.json(true))
        .collect();
    let parent_title = match conversation.parent_id.as_deref() {
        Some(pid) => ai::conversation(&state.db, pid)
            .await
            .ok()
            .flatten()
            .map(|p| p.title),
        None => None,
    };
    let subagent_artifacts: Vec<Value> = subagents
        .iter()
        .flat_map(|s| s.artifacts.iter().cloned())
        .collect();
    let subagent_json: Vec<Value> = subagents.iter().map(|s| s.json()).collect();
    // A group chat: its space and who is in it (names for its messages).
    let (space_json, members_json) = match conversation.group_id {
        Some(group) => {
            let space = ai::spaces::get(&state, user.id, group).await;
            let members: Vec<Value> = ai::spaces::members(&state, group)
                .await
                .iter()
                .map(|m| json!({"id": m.id, "username": m.username, "displayName": m.display_name}))
                .collect();
            (space.map(|s| s.json()), Some(members))
        }
        None => (None, None),
    };

    Ok(Json(json!({
        "conversation": conversation.json(owner.as_deref(), active.is_some()),
        "messages": messages,
        "seq": seq,
        "readOnly": !mine,
        "space": space_json,
        "members": members_json,
        "parentTitle": parent_title,
        "subagents": subagent_json,
        "jobs": jobs,
        "subagentArtifacts": subagent_artifacts,
    })))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ConversationPatch {
    title: Option<String>,
    /// Switch agent (`""`: none) and/or model.
    agent_id: Option<String>,
    provider_id: Option<String>,
    model: Option<String>,
    /// Tools that run without asking in this chat (`[]`: ask for every call).
    allowed_tools: Option<Vec<String>>,
    /// How hard the model thinks (`""`: the provider's default).
    effort: Option<String>,
    /// Keep it at the top of the list (pinning alone leaves its place in
    /// time as it is).
    pinned: Option<bool>,
    /// Focus on a workspace (`""`: none).
    workspace_id: Option<String>,
    /// Toggle server-enforced read-only Plan mode.
    plan_mode: Option<bool>,
}

/// PATCH /api/ai/conversations/{id}
async fn update_conversation(
    State(state): State<Agent>,
    user: AuthUser,
    Path(id): Path<String>,
    Json(body): Json<ConversationPatch>,
) -> AppResult<Json<Value>> {
    let mut conversation = owned(&state, &user, &id, true).await?;
    if let Some(title) = &body.title {
        conversation.title = bounded(title.trim(), "the title", 200)?;
    }
    if let Some(list) = &body.allowed_tools {
        // In a group's chat: the member's own, for the replies to them.
        conversation.set_allowed_for(user.id, allowed_tool_list(list)?);
    }
    if let Some(effort) = &body.effort {
        conversation.effort = ai::Effort::parse(effort).map_err(AppError::bad_request)?;
    }
    if body.agent_id.is_some() || body.provider_id.is_some() || body.model.is_some() {
        let agent_id = match body.agent_id.as_deref() {
            Some("") => None,
            Some(id) => Some(id.to_string()),
            None => conversation.agent_id.clone(),
        };
        // A new agent brings its own model unless one is given.
        let agent_changed = body.agent_id.is_some() && agent_id != conversation.agent_id;
        let provider_id = body.provider_id.clone().or_else(|| {
            if agent_changed {
                None
            } else {
                conversation.provider_id.clone()
            }
        });
        let model = body.model.clone().unwrap_or_else(|| {
            if agent_changed {
                String::new()
            } else {
                conversation.model.clone()
            }
        });
        let resolved = resolve(
            &state,
            &user,
            agent_id.as_deref(),
            provider_id.as_deref(),
            &model,
        )
        .await?;
        conversation.agent_id = resolved.agent.map(|a| a.id);
        conversation.provider_id = Some(resolved.provider.id);
        conversation.model = resolved.model;
    }
    if let Some(workspace) = body.workspace_id.as_deref() {
        if conversation.group_id.is_some() && !workspace.is_empty() {
            return Err(AppError::bad_request(
                "a group's chat works in the group's folder",
            ));
        }
        conversation.workspace_id = match workspace {
            "" => None,
            id => Some(own_workspace(&state, &user, id).await?.id),
        };
    }
    if let Some(plan_mode) = body.plan_mode {
        conversation.plan_mode = plan_mode;
    }
    if let Some(pinned) = body.pinned {
        conversation.pinned_at = if pinned {
            conversation.pinned_at.or(Some(now_ms()))
        } else {
            None
        };
    }
    let only_pinned = body.pinned.is_some()
        && body.title.is_none()
        && body.agent_id.is_none()
        && body.provider_id.is_none()
        && body.model.is_none()
        && body.allowed_tools.is_none()
        && body.effort.is_none()
        && body.workspace_id.is_none()
        && body.plan_mode.is_none();
    if !only_pinned {
        conversation.updated_at = now_ms();
    }
    sqlx::query(
        "UPDATE ai_conversations SET title = ?, agent_id = ?, provider_id = ?, model = ?, allowed_tools = ?,
         member_tools = ?, effort = ?, pinned_at = ?, workspace_id = ?, plan_mode = ?, updated_at = ? WHERE id = ?",
    )
    .bind(&conversation.title)
    .bind(&conversation.agent_id)
    .bind(&conversation.provider_id)
    .bind(&conversation.model)
    .bind(serde_json::to_string(&conversation.allowed_tools).unwrap_or_else(|_| "[]".into()))
    .bind(conversation.member_tools_json())
    .bind(conversation.effort.map_or("", ai::Effort::as_str))
    .bind(conversation.pinned_at)
    .bind(&conversation.workspace_id)
    .bind(i64::from(conversation.plan_mode))
    .bind(conversation.updated_at)
    .bind(&conversation.id)
    .execute(&state.db)
    .await?;
    let running = state.ai.running(&conversation.id);
    state.host.publish_user_and_admin(
        "ai.conversation",
        user.id,
        json!({ "conversation": conversation.json(Some(&user.username), running) }),
    );
    Ok(Json(
        json!({ "conversation": conversation.json(None, running) }),
    ))
}

// ------------------------------------------------------------- workspaces

/// A workspace of the account's own (another's is not found).
async fn own_workspace(
    state: &Agent,
    user: &AuthUser,
    id: &str,
) -> AppResult<ai::workspace::Workspace> {
    ai::workspace::get(&state.db, id)
        .await?
        .filter(|w| w.user_id == user.id)
        .ok_or(AppError::NotFound("workspace not found"))
}

/// GET /api/ai/workspaces — the account's own, by name.
async fn list_workspaces(State(state): State<Agent>, user: AuthUser) -> AppResult<Json<Value>> {
    let items: Vec<Value> = ai::workspace::list(&state.db, user.id)
        .await?
        .iter()
        .map(ai::workspace::Workspace::json)
        .collect();
    Ok(Json(json!({ "items": items })))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct WorkspaceBody {
    name: Option<String>,
    /// `files` (default) or `server` (administrators).
    place: Option<String>,
    path: Option<String>,
}

/// Check a workspace's folder: one of the account's RAST files it may
/// open, or (administrators) a folder on the server.
async fn checked_folder(
    state: &Agent,
    user: &AuthUser,
    place: ai::workspace::Place,
    path: &str,
) -> AppResult<String> {
    let path = ai::workspace::normalize(path).map_err(AppError::bad_request)?;
    match place {
        ai::workspace::Place::Files => {
            state.host.files_list(user, &path).await.map_err(|e| {
                AppError::bad_request(format!("{path} cannot be the workspace: {e}"))
            })?;
        }
        ai::workspace::Place::Server => {
            if !user.is_admin() {
                return Err(AppError::Forbidden(
                    "only administrators work in folders on the server",
                ));
            }
            let test = format!("test -d {}", ai::workspace::shell_quote(&path));
            let found = match state.host.terminal_run(user, &test, 10).await {
                Ok(output) => output.exit_code == Some(0),
                // Without the terminal helper: what the app's account sees.
                Err(_) => std::path::Path::new(&path).is_dir(),
            };
            if !found {
                return Err(AppError::bad_request(format!(
                    "{path} is not a folder on the server"
                )));
            }
        }
    }
    Ok(path)
}

fn workspace_name(name: Option<&str>, path: &str) -> AppResult<String> {
    let name = name.map(str::trim).unwrap_or("");
    let name = if name.is_empty() {
        path.rsplit('/').find(|p| !p.is_empty()).unwrap_or("Home")
    } else {
        name
    };
    bounded(name, "the name", ai::workspace::MAX_NAME)
}

fn workspaces_changed(state: &Agent, user_id: i64) {
    state
        .host
        .publish_user("ai.workspaces", user_id, json!({ "changed": true }));
}

/// POST /api/ai/workspaces `{name?, place?, path}`
async fn create_workspace(
    State(state): State<Agent>,
    user: AuthUser,
    Json(body): Json<WorkspaceBody>,
) -> AppResult<Json<Value>> {
    let place = ai::workspace::Place::parse(body.place.as_deref().unwrap_or(""))
        .map_err(AppError::bad_request)?;
    let path = checked_folder(&state, &user, place, body.path.as_deref().unwrap_or("")).await?;
    let name = workspace_name(body.name.as_deref(), &path)?;
    let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM ai_workspaces WHERE user_id = ?")
        .bind(user.id)
        .fetch_one(&state.db)
        .await?;
    if count >= ai::workspace::MAX_WORKSPACES {
        return Err(AppError::bad_request(format!(
            "an account keeps at most {} workspaces",
            ai::workspace::MAX_WORKSPACES
        )));
    }
    let now = now_ms();
    let workspace = ai::workspace::Workspace {
        id: ai::new_id(),
        user_id: user.id,
        name,
        place,
        path,
        created_at: now,
        updated_at: now,
    };
    sqlx::query(
        "INSERT INTO ai_workspaces (id, user_id, name, place, path, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&workspace.id)
    .bind(user.id)
    .bind(&workspace.name)
    .bind(workspace.place.as_str())
    .bind(&workspace.path)
    .bind(now)
    .bind(now)
    .execute(&state.db)
    .await?;
    workspaces_changed(&state, user.id);
    if workspace.place == ai::workspace::Place::Files {
        // Its documents are ready by the first question.
        let (state, path) = (state.clone(), workspace.path.clone());
        tokio::spawn(async move {
            if let Err(error) = ai::documents::overview(&state, &user, &path, true).await {
                tracing::debug!(%error, "a new workspace's documents were not read yet");
            }
        });
    }
    Ok(Json(json!({ "workspace": workspace.json() })))
}

/// PATCH /api/ai/workspaces/{id} `{name?, path?}`
async fn update_workspace(
    State(state): State<Agent>,
    user: AuthUser,
    Path(id): Path<String>,
    Json(body): Json<WorkspaceBody>,
) -> AppResult<Json<Value>> {
    let mut workspace = own_workspace(&state, &user, &id).await?;
    let before = workspace.path.clone();
    if let Some(place) = body.place.as_deref() {
        workspace.place = ai::workspace::Place::parse(place).map_err(AppError::bad_request)?;
    }
    if body.path.is_some() || body.place.is_some() {
        let path = body.path.clone().unwrap_or_else(|| workspace.path.clone());
        workspace.path = checked_folder(&state, &user, workspace.place, &path).await?;
    }
    if body.name.is_some() {
        workspace.name = workspace_name(body.name.as_deref(), &workspace.path)?;
    }
    workspace.updated_at = now_ms();
    sqlx::query(
        "UPDATE ai_workspaces SET name = ?, place = ?, path = ?, updated_at = ? WHERE id = ?",
    )
    .bind(&workspace.name)
    .bind(workspace.place.as_str())
    .bind(&workspace.path)
    .bind(workspace.updated_at)
    .bind(&workspace.id)
    .execute(&state.db)
    .await?;
    ai::documents::forget(&state.db, user.id, &before).await?;
    workspaces_changed(&state, user.id);
    Ok(Json(json!({ "workspace": workspace.json() })))
}

#[derive(Debug, Deserialize)]
struct DocumentsQuery {
    #[serde(default)]
    read: bool,
}

/// GET /api/ai/workspaces/{id}/documents: how many of its documents can be
/// searched, are still to be read (`?read=true`: that starts), or have a
/// problem.
async fn workspace_documents(
    State(state): State<Agent>,
    user: AuthUser,
    Path(id): Path<String>,
    Query(query): Query<DocumentsQuery>,
) -> AppResult<Json<Value>> {
    let workspace = own_workspace(&state, &user, &id).await?;
    if workspace.place != ai::workspace::Place::Files {
        return Err(AppError::bad_request(
            "documents are searched in workspaces of your files",
        ));
    }
    ai::documents::overview(&state, &user, &workspace.path, query.read)
        .await
        .map(Json)
        .map_err(AppError::bad_request)
}

/// DELETE /api/ai/workspaces/{id} — its chats stay, outside any workspace;
/// the folder is untouched.
async fn delete_workspace(
    State(state): State<Agent>,
    user: AuthUser,
    Path(id): Path<String>,
) -> AppResult<Json<Value>> {
    let workspace = own_workspace(&state, &user, &id).await?;
    sqlx::query("UPDATE ai_conversations SET workspace_id = NULL WHERE workspace_id = ?")
        .bind(&workspace.id)
        .execute(&state.db)
        .await?;
    sqlx::query("DELETE FROM ai_workspaces WHERE id = ?")
        .bind(&workspace.id)
        .execute(&state.db)
        .await?;
    ai::documents::forget(&state.db, user.id, &workspace.path).await?;
    workspaces_changed(&state, user.id);
    Ok(Json(json!({ "deleted": workspace.id })))
}

/// DELETE /api/ai/conversations/{id} (what it used stays counted).
async fn delete_conversation(
    State(state): State<Agent>,
    user: AuthUser,
    Path(id): Path<String>,
) -> AppResult<Json<Value>> {
    let conversation = owned(&state, &user, &id, true).await?;
    if conversation.group_id.is_some() && conversation.user_id != user.id && !user.is_admin() {
        return Err(AppError::Forbidden(
            "a group's chat is deleted by whoever started it, or an administrator",
        ));
    }
    state.ai.stop(&conversation.id);
    state.jobs.remove_conversation(&conversation.id);
    if let Ok(subs) = ai::subagents::list_for_parent(&state, &conversation.id).await {
        for sub in subs {
            state.ai.stop(&sub.id);
            state.jobs.remove_conversation(&sub.id);
            ai::browser::close(&sub.id);
            ai::app_window::close(&sub.id);
        }
    }
    ai::browser::close(&conversation.id);
    ai::app_window::close(&conversation.id);
    ai::files::remove_for_conversation(&state.db, state.data_dir(), &conversation.id).await?;
    sqlx::query("DELETE FROM ai_conversations WHERE id = ?")
        .bind(&conversation.id)
        .execute(&state.db)
        .await?;
    state.host.publish_user_and_admin(
        "ai.conversation",
        user.id,
        json!({ "conversation": {"id": conversation.id, "userId": user.id}, "deleted": true }),
    );
    Ok(Json(json!({ "deleted": true })))
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct NewMessage {
    text: String,
    /// Files added with `POST /api/ai/files`, in the order shown.
    #[serde(default)]
    files: Vec<String>,
    /// Files in the person's RAST files (uploaded there by the window:
    /// any kind, up to the largest file the settings allow).
    #[serde(default)]
    paths: Vec<String>,
}

#[derive(Debug, Deserialize)]
struct UploadQuery {
    name: Option<String>,
}

/// POST /api/ai/files?name= — a file for the next message (raw body): an
/// image, a PDF or a text file, up to 10 MiB.
async fn upload_file(
    State(state): State<Agent>,
    user: AuthUser,
    Query(query): Query<UploadQuery>,
    headers: HeaderMap,
    body: Body,
) -> AppResult<Response> {
    let declared = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    let too_large = || AppError::PayloadTooLarge("files are limited to 10 MiB each");
    let length = headers
        .get(header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse::<u64>().ok());
    if length.is_some_and(|l| l > ai::files::MAX_FILE_BYTES) {
        return Err(too_large());
    }
    // Bounded read: at most the limit and one chunk is ever held.
    let mut data: Vec<u8> = Vec::with_capacity(length.unwrap_or(0) as usize);
    let mut stream = body.into_data_stream();
    while let Some(frame) = stream.next().await {
        let bytes =
            frame.map_err(|e| AppError::bad_request(format!("upload stream failed: {e}")))?;
        if data.len() as u64 + bytes.len() as u64 > ai::files::MAX_FILE_BYTES {
            return Err(too_large());
        }
        data.extend_from_slice(&bytes);
    }
    if length.is_some_and(|l| l != data.len() as u64) {
        return Err(AppError::bad_request(
            "upload ended before the whole file arrived",
        ));
    }
    let file = ai::files::store(
        &state.db,
        state.data_dir(),
        user.id,
        query.name.as_deref(),
        &declared,
        &data,
    )
    .await?;
    Ok((StatusCode::CREATED, Json(file.json())).into_response())
}

/// What an html or svg artifact may do in its frame: run its own scripts
/// and those of a few public CDNs, in an opaque origin (`sandbox` without
/// `allow-same-origin`, also when opened in a tab of its own), so it reaches
/// neither the session nor RAST's API; no other network.
const ARTIFACT_CSP: &str = "sandbox allow-scripts allow-forms allow-modals allow-popups allow-downloads; \
default-src 'none'; \
script-src 'unsafe-inline' 'unsafe-eval' blob: https://cdnjs.cloudflare.com https://cdn.jsdelivr.net https://unpkg.com https://esm.sh; \
style-src 'unsafe-inline' https://cdnjs.cloudflare.com https://cdn.jsdelivr.net https://unpkg.com https://fonts.googleapis.com; \
font-src data: https://fonts.gstatic.com https://cdnjs.cloudflare.com https://cdn.jsdelivr.net; \
img-src data: blob: https:; media-src data: blob: https:; worker-src blob:; \
connect-src https://cdnjs.cloudflare.com https://cdn.jsdelivr.net https://unpkg.com https://esm.sh; \
frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'";

/// The page an html or svg artifact shows as.
fn artifact_page(kind: &str, content: &str) -> Option<String> {
    match kind {
        "html" => {
            let start = content.trim_start().get(..15).unwrap_or("").to_ascii_lowercase();
            Some(if start.starts_with("<!doctype") || start.starts_with("<html") {
                content.to_string()
            } else {
                format!("<!doctype html>\n<meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n{content}")
            })
        }
        "svg" => Some(format!(
            "<!doctype html>\n<meta charset=\"utf-8\">\n<style>html,body{{margin:0;height:100%}}body{{display:grid;place-items:center;background:#fff}}body>svg{{max-width:100%;max-height:100vh;height:auto}}</style>\n{content}"
        )),
        _ => None,
    }
}

/// GET /api/ai/conversations/{id}/artifacts/{callId} — an html or svg
/// artifact as a page, for whoever may read the chat, sandboxed by
/// [`ARTIFACT_CSP`] and framed only by RAST itself. A version never changes.
async fn get_artifact(
    State(state): State<Agent>,
    user: AuthUser,
    Path((id, call_id)): Path<(String, String)>,
) -> AppResult<Response> {
    let conversation = owned(&state, &user, &id, false).await?;
    let messages = ai::messages(&state.db, &conversation.id).await?;
    let block = messages
        .iter()
        .rev()
        .filter_map(|m| m.content.as_array())
        .flatten()
        .find(|b| {
            ai::is_tool_block(b)
                && b["name"] == tools::ARTIFACT
                && b["id"] == call_id.as_str()
                && b["status"] == "done"
        })
        .ok_or(AppError::NotFound("artifact not found"))?;
    let artifact = tools::check_artifact(&block["input"])
        .map_err(|_| AppError::NotFound("artifact not found"))?;
    let page = artifact_page(&artifact.kind, &artifact.content)
        .ok_or(AppError::NotFound("this artifact shows in the app"))?;
    let mut response = page.into_response();
    let h = response.headers_mut();
    h.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/html; charset=utf-8"),
    );
    h.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static(ARTIFACT_CSP),
    );
    h.insert(
        header::X_FRAME_OPTIONS,
        HeaderValue::from_static("SAMEORIGIN"),
    );
    h.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, no-cache"),
    );
    Ok(response)
}

/// GET /api/ai/files/{id} — the file, for its owner (and administrators,
/// who may read every chat). Images show; other files download, as text.
/// A file never changes, so its id is its ETag; every use still checks the
/// session (`no-cache`), so another account on the same browser gets none.
async fn get_file(
    State(state): State<Agent>,
    user: AuthUser,
    Path(id): Path<String>,
    request_headers: HeaderMap,
) -> AppResult<Response> {
    let file = ai::files::get(&state.db, &id)
        .await?
        .ok_or(AppError::NotFound("file not found"))?;
    // Theirs, or a file of a chat they may read (a group chat's members).
    let readable = file.user_id == user.id
        || user.is_admin()
        || match file.conversation_id.as_deref() {
            Some(chat) => owned(&state, &user, chat, false).await.is_ok(),
            None => false,
        };
    if !readable {
        return Err(AppError::NotFound("file not found"));
    }
    let etag = format!("\"{}\"", file.id);
    let private = |response: &mut Response| {
        let h = response.headers_mut();
        h.insert(
            header::CACHE_CONTROL,
            HeaderValue::from_static("private, no-cache"),
        );
        if let Ok(value) = HeaderValue::from_str(&etag) {
            h.insert(header::ETAG, value);
        }
    };
    let unchanged = request_headers
        .get(header::IF_NONE_MATCH)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.split(',').any(|tag| tag.trim() == etag));
    if unchanged {
        let mut response = StatusCode::NOT_MODIFIED.into_response();
        private(&mut response);
        return Ok(response);
    }
    let bytes = tokio::fs::read(ai::files::path_of(state.data_dir(), file.user_id, &file.id))
        .await
        .map_err(|_| AppError::NotFound("file not found"))?;
    let (mime, disposition) = match file.kind.as_str() {
        "image" => (file.mime.as_str(), "inline"),
        // Inline: the viewer beside the chat shows it (sandboxed below).
        "pdf" => ("application/pdf", "inline"),
        _ => ("text/plain; charset=utf-8", "attachment"),
    };
    let ascii: String = file
        .name
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || ".-_ ".contains(c) {
                c
            } else {
                '_'
            }
        })
        .collect();
    let encoded: String = file
        .name
        .bytes()
        .map(|b| {
            if b.is_ascii_alphanumeric() || b".-_".contains(&b) {
                (b as char).to_string()
            } else {
                format!("%{b:02X}")
            }
        })
        .collect();
    let mut response = bytes.into_response();
    let h = response.headers_mut();
    h.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_str(mime).map_err(|_| AppError::internal("bad type"))?,
    );
    if let Ok(value) = HeaderValue::from_str(&format!(
        "{disposition}; filename=\"{ascii}\"; filename*=UTF-8''{encoded}"
    )) {
        h.insert(header::CONTENT_DISPOSITION, value);
    }
    h.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    h.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static("default-src 'none'; sandbox"),
    );
    private(&mut response);
    Ok(response)
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct ViewQuery {
    url: String,
    /// `media` (default), `text` or `document`.
    #[serde(rename = "as")]
    wanted: Option<String>,
}

/// The policy of what the viewer opens: no scripts and nothing else loaded,
/// also when opened as a page (as RAST's File Station previews).
const VIEW_CSP: &str = "sandbox; default-src 'none'; img-src 'self' data: blob:; \
media-src 'self'; style-src 'unsafe-inline'; object-src 'none'; base-uri 'none'; \
form-action 'none'; frame-ancestors 'self'";

/// GET /api/ai/view?url= — an image, video or PDF on the public web, for
/// the viewer beside the chat (see [`ai::view`]); a `Range` is passed on.
async fn view_url(
    _user: AuthUser,
    Query(query): Query<ViewQuery>,
    request_headers: HeaderMap,
) -> AppResult<Response> {
    if query.url.len() > 4096 {
        return Err(AppError::bad_request("the address is too long"));
    }
    let wanted = ai::view::Wanted::parse(query.wanted.as_deref()).map_err(AppError::bad_request)?;
    let range = request_headers
        .get(header::RANGE)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let media =
        tokio::task::spawn_blocking(move || ai::view::open(&query.url, range.as_deref(), wanted))
            .await
            .map_err(|e| AppError::internal(format!("the viewer stopped: {e}")))?
            .map_err(AppError::bad_request)?;
    let (tx, rx) = tokio::sync::mpsc::channel::<Result<axum::body::Bytes, std::io::Error>>(4);
    let mut body = media.body;
    tokio::task::spawn_blocking(move || {
        use std::io::Read;
        let mut buf = vec![0u8; 64 * 1024];
        loop {
            match body.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    // The page went away: stop reading the site.
                    if tx
                        .blocking_send(Ok(axum::body::Bytes::copy_from_slice(&buf[..n])))
                        .is_err()
                    {
                        break;
                    }
                }
                Err(e) => {
                    let _ = tx.blocking_send(Err(e));
                    break;
                }
            }
        }
    });
    let mut response = Response::new(Body::from_stream(
        tokio_stream::wrappers::ReceiverStream::new(rx),
    ));
    *response.status_mut() = if media.status == 206 {
        StatusCode::PARTIAL_CONTENT
    } else {
        StatusCode::OK
    };
    let h = response.headers_mut();
    let mut set = |name: header::HeaderName, value: &str| {
        if let Ok(value) = HeaderValue::from_str(value) {
            h.insert(name, value);
        }
    };
    // Text shows as text, whatever the site called it; a document is bytes
    // for the converter.
    let (content_type, disposition) = match wanted {
        ai::view::Wanted::Media => (media.content_type.as_str(), "inline"),
        ai::view::Wanted::Text => ("text/plain; charset=utf-8", "inline"),
        ai::view::Wanted::Document => ("application/octet-stream", "attachment"),
    };
    set(header::CONTENT_TYPE, content_type);
    if let Some(length) = media.length {
        set(header::CONTENT_LENGTH, &length.to_string());
    }
    if let Some(range) = &media.content_range {
        set(header::CONTENT_RANGE, range);
    }
    if media.accepts_ranges {
        set(header::ACCEPT_RANGES, "bytes");
    }
    set(header::CACHE_CONTROL, "private, max-age=300");
    set(header::CONTENT_DISPOSITION, disposition);
    set(header::X_CONTENT_TYPE_OPTIONS, "nosniff");
    set(header::REFERRER_POLICY, "no-referrer");
    set(header::CONTENT_SECURITY_POLICY, VIEW_CSP);
    Ok(response)
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct PageQuery {
    url: String,
}

/// GET /api/ai/view/page?url= — what a web page is, for its tab: title,
/// description, picture, icon, and whether the site lets it be framed.
async fn view_page(_user: AuthUser, Query(query): Query<PageQuery>) -> AppResult<Json<Value>> {
    if query.url.len() > 4096 {
        return Err(AppError::bad_request("the address is too long"));
    }
    let info = tokio::task::spawn_blocking(move || ai::view::page_info(&query.url))
        .await
        .map_err(|e| AppError::internal(format!("the viewer stopped: {e}")))?
        .map_err(AppError::bad_request)?;
    Ok(Json(serde_json::to_value(info).unwrap_or(Value::Null)))
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct PathQuery {
    path: String,
}

/// The most of an HTML file shown as a page.
const HTML_PREVIEW_BYTES: u64 = 2 * 1024 * 1024;

/// GET /api/ai/view/html?path= — an HTML file in the person's files, with
/// their own access, as a page under the artifacts' policy (scripts run in
/// an opaque origin: no session, no RAST API, no network but a few CDNs).
async fn view_html(
    State(state): State<Agent>,
    user: AuthUser,
    Query(query): Query<PathQuery>,
) -> AppResult<Response> {
    let lower = query.path.to_ascii_lowercase();
    if !(lower.ends_with(".html") || lower.ends_with(".htm")) {
        return Err(AppError::bad_request("only .html files show as pages"));
    }
    let preview = state
        .host
        .files_read(&user, &query.path, HTML_PREVIEW_BYTES)
        .await
        .map_err(AppError::bad_request)?;
    let mut response = Response::new(Body::from(preview.content));
    let h = response.headers_mut();
    h.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/html; charset=utf-8"),
    );
    h.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static(ARTIFACT_CSP),
    );
    h.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    h.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    h.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, no-cache"),
    );
    h.insert(
        header::X_FRAME_OPTIONS,
        HeaderValue::from_static("SAMEORIGIN"),
    );
    Ok(response)
}

/// POST /api/ai/view/convert?name= — a document (raw body, up to 64 MiB)
/// turned into a PDF → `{id}` (see [`ai::convert`]).
async fn convert_document(
    State(state): State<Agent>,
    user: AuthUser,
    Query(query): Query<UploadQuery>,
    headers: HeaderMap,
    body: Body,
) -> AppResult<Json<Value>> {
    let name = query.name.unwrap_or_default();
    let too_large = || AppError::PayloadTooLarge("documents are shown up to 64 MiB");
    let length = headers
        .get(header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse::<u64>().ok());
    if length.is_some_and(|l| l > ai::convert::MAX_DOCUMENT_BYTES) {
        return Err(too_large());
    }
    let mut data: Vec<u8> =
        Vec::with_capacity(length.unwrap_or(0).min(ai::convert::MAX_DOCUMENT_BYTES) as usize);
    let mut stream = body.into_data_stream();
    while let Some(frame) = stream.next().await {
        let bytes =
            frame.map_err(|e| AppError::bad_request(format!("upload stream failed: {e}")))?;
        if data.len() as u64 + bytes.len() as u64 > ai::convert::MAX_DOCUMENT_BYTES {
            return Err(too_large());
        }
        data.extend_from_slice(&bytes);
    }
    let id = ai::convert::to_pdf(&state, &user, &name, data)
        .await
        .map_err(AppError::bad_request)?;
    Ok(Json(json!({ "id": id })))
}

/// GET /api/ai/view/converted/{id} — a converted document's pages, for the
/// account that converted it.
async fn converted_document(
    State(state): State<Agent>,
    user: AuthUser,
    Path(id): Path<String>,
) -> AppResult<Response> {
    let path = ai::convert::converted_path(state.data_dir(), user.id, &id)
        .ok_or(AppError::NotFound("document not found"))?;
    let bytes = tokio::fs::read(&path)
        .await
        .map_err(|_| AppError::NotFound("document not found"))?;
    let mut response = Response::new(Body::from(bytes));
    let h = response.headers_mut();
    h.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/pdf"),
    );
    h.insert(
        header::CONTENT_DISPOSITION,
        HeaderValue::from_static("inline"),
    );
    h.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static(VIEW_CSP),
    );
    h.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    h.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, max-age=3600"),
    );
    Ok(response)
}

/// DELETE /api/ai/files/{id} — take a file out of the message box (only
/// before it is sent).
async fn delete_file(
    State(state): State<Agent>,
    user: AuthUser,
    Path(id): Path<String>,
) -> AppResult<Json<Value>> {
    if !ai::files::remove_unsent(&state.db, state.data_dir(), user.id, &id).await? {
        return Err(AppError::NotFound("file not found"));
    }
    Ok(Json(json!({ "deleted": true })))
}

/// What a run is checked against before it starts.
struct Prepared {
    resolved: Resolved,
    api_key: Option<String>,
    /// The signed-in account (ChatGPT's account id), "" none.
    account: String,
    /// The provider's account that answers first.
    account_id: String,
    limits: ai::Effective,
}

/// Check that `user` may go on in the conversation now: its agent and
/// model, the allowance, the provider's key.
async fn prepare(
    state: &Agent,
    user: &AuthUser,
    conversation: &ai::Conversation,
) -> AppResult<Prepared> {
    let resolved = resolve(
        state,
        user,
        conversation.agent_id.as_deref(),
        conversation.provider_id.as_deref(),
        &conversation.model,
    )
    .await?;
    let limits = ai::effective_limits(state, user).await?;
    ai::check_allowance(&state.db, user.id, &limits).await?;
    // The account that answers (the provider's turn order; see ai::accounts).
    let picked = ai::accounts::pick(
        &state.db,
        &state.secrets,
        &resolved.provider,
        &resolved.model,
        &[],
        true,
    )
    .await?
    .ok_or_else(|| {
        AppError::bad_request(format!(
            "{} has no account that can answer; an administrator checks it in RAST AI settings",
            resolved.provider.name
        ))
    })?;
    let (api_key, account, account_id) = (picked.api_key, picked.account_ref, picked.account.id);
    if api_key.is_none() && resolved.provider.kind.needs_key() {
        return Err(AppError::bad_request(format!(
            "{} has no API key yet; an administrator adds it in RAST AI settings",
            resolved.provider.name
        )));
    }
    Ok(Prepared {
        resolved,
        api_key,
        account,
        account_id,
        limits,
    })
}

/// The run for reply `message_id` (its history: the messages before it).
async fn reply_job(
    state: &Agent,
    user: &AuthUser,
    conversation: &ai::Conversation,
    prepared: Prepared,
    message_id: i64,
    blocks: Vec<Value>,
    tokens: Tally,
) -> AppResult<ReplyJob> {
    let Prepared {
        resolved,
        api_key,
        account,
        account_id,
        limits,
    } = prepared;
    let earlier: Vec<ai::Message> = ai::messages(&state.db, &conversation.id)
        .await?
        .into_iter()
        .filter(|m| m.id < message_id)
        .collect();
    // The skills the chat's agent carries, in full; the others as a catalog
    // RAST AI loads from (the skill tool).
    let all_skills = ai::skills(&state.db).await?;
    let carried_ids: Vec<String> = resolved
        .agent
        .as_ref()
        .map(|agent| agent.skills.clone())
        .unwrap_or_default();
    let skills: Vec<ai::Skill> = carried_ids
        .iter()
        .filter_map(|id| {
            all_skills
                .iter()
                .find(|s| &s.id == id && s.enabled)
                .cloned()
        })
        .collect();
    let workspace = match conversation.workspace_id.as_deref() {
        Some(id) => ai::workspace::get(&state.db, id)
            .await?
            .filter(|w| w.user_id == conversation.user_id),
        None => None,
    };
    // A group's chat works in the group's folder, and its events go to
    // the group's members.
    let space = match conversation.group_id {
        Some(group) => ai::spaces::get(state, user.id, group).await,
        None => None,
    };
    ai::spaces::tune(state, conversation).await;
    let scope = match &space {
        Some(space) => Some(space.scope()),
        None => workspace.as_ref().map(ai::workspace::Workspace::scope),
    };
    let mut available = tools::available(state, user)
        .await
        .restrict(resolved.agent.as_ref().and_then(|a| a.tools.as_deref()))
        .in_workspace(scope);
    // Subagents read the memory; the chat that started them keeps it.
    if conversation.parent_id.is_some() {
        available.names.retain(|name| *name != tools::MEMORY);
    }
    // Server-enforced read-only Plan mode: strip all mutating/execution tools.
    if conversation.plan_mode {
        available = available.in_plan_mode();
    }
    available.pictures = ai::context::sees_images(&resolved.model);
    let today = chrono::Local::now().format("%A, %-d %B %Y").to_string();
    let catalog = ai::Catalog {
        skills: if available.has(tools::SKILL) {
            ai::library::skill_catalog(state, &all_skills, &carried_ids).await
        } else {
            String::new()
        },
        agents: if available.has(tools::SPAWN_AGENT) {
            ai::library::agent_catalog(state).await
        } else {
            String::new()
        },
        models: if available.has(tools::SPAWN_AGENT) {
            let usable: Vec<ai::Provider> = ai::providers(&state.db)
                .await
                .unwrap_or_default()
                .into_iter()
                .filter(|p| p.enabled && limits.allows(&p.id) && p.usable_by(user.id))
                .collect();
            ai::recommend::top_recommendations_catalog(&state.db, &usable).await
        } else {
            String::new()
        },
    };
    let mut system = ai::system_prompt(
        resolved.agent.as_ref(),
        &skills,
        &catalog,
        user,
        &today,
        &available,
    );
    if conversation.plan_mode {
        system.push_str(
            "\n\n# Plan mode (read-only)\n\
             Plan mode is active. File writes, shell commands, browser automation, app mutations, \
             GitHub write operations, and subagent spawning are disabled by the server until the \
             user exits Plan mode. Explore files and context using your read-only tools, clarify \
             ambiguities with the ask tool if needed, and present a clear, structured, actionable \
             implementation plan for approval.",
        );
    }
    if let Some(scope) = &available.workspace {
        system.push_str(&ai::workspace::context(state, user, scope, &available).await);
    }
    system.push_str(
        &ai::github::context(
            &state.db,
            user.id,
            available.has(tools::GITHUB),
            available.shell == Some(tools::Shell::Root) && state.host.passes_env(),
        )
        .await,
    );
    // A group's chat: the group's memory, and who is talking.
    let key = ai::spaces::memory_key(conversation.group_id, user.id);
    let memory = ai::memory::prefs(&state.db, key).await;
    let remembered = match &space {
        Some(space) => format!("the {} group", space.name),
        None => ai::memory::person(user).to_string(),
    };
    if let Some(space) = &space {
        system.push_str(&format!(
            "\n\n# Group chat\nThis chat is shared by the members of the {} group: each of them reads it and writes in it, and their messages come one after another. The message you answer now is from {}; your tools act as them. Files of the group are in {}.",
            space.name,
            ai::memory::person(user),
            space.folder
        ));
    }
    system.push_str(
        &ai::memory::context(
            &state.db,
            key,
            &remembered,
            memory,
            available.has(tools::MEMORY),
            available.has(tools::SEARCH_CHATS),
        )
        .await,
    );
    // What runs without asking is the asking member's own choice (in a
    // group's chat, theirs alone). A subagent runs as freely as the chats
    // above it do now (their choice may have changed since it was spawned).
    // When another account's agent leads this reply, or a chat above it,
    // nothing does: every tool it calls asks first. Only an account's own
    // chat keeps the agent its owner picked for it.
    let mut allowed_tools = conversation.allowed_for(user.id).to_vec();
    let mut led_by_other = resolved.agent.as_ref().is_some_and(|agent| {
        !ai::library::trusted_by(agent, user)
            && (conversation.parent_id.is_some() || conversation.group_id.is_some())
    });
    let mut above = conversation.parent_id.clone();
    for _ in 0..=ai::subagents::MAX_DEPTH {
        let Some(id) = above.take() else { break };
        let Some(parent) = ai::conversation(&state.db, &id).await? else {
            break;
        };
        for tool in parent.allowed_for(user.id) {
            if !allowed_tools.contains(tool) {
                allowed_tools.push(tool.clone());
            }
        }
        if parent.parent_id.is_some() || parent.group_id.is_some() {
            if let Some(id) = parent.agent_id.as_deref() {
                if let Some(agent) = ai::agent(&state.db, id).await? {
                    led_by_other |= !ai::library::trusted_by(&agent, user);
                }
            }
        }
        above = parent.parent_id;
    }
    if led_by_other {
        allowed_tools.clear();
    }
    let mut messages = ai::history_compacted(
        &earlier,
        conversation.compacted_up_to,
        &conversation.compacted_summary,
    );
    let owners = ai::files::owners(&state.db, &conversation.id).await;
    ai::files::load(
        state.data_dir(),
        &owners,
        conversation.user_id,
        &mut messages,
    )
    .await;
    let request = provider::ChatRequest {
        kind: resolved.provider.kind,
        base_url: resolved.provider.effective_base_url(),
        api_key,
        model: resolved.model.clone(),
        system,
        messages,
        tools: available.specs(),
        temperature: resolved.agent.as_ref().and_then(|a| a.temperature),
        max_output_tokens: resolved.agent.as_ref().and_then(|a| a.max_output_tokens),
        effort: conversation.effort,
        session: conversation.id.clone(),
        account,
    };
    Ok(ReplyJob {
        owner: user.clone(),
        conversation_id: conversation.id.clone(),
        parent_id: conversation.parent_id.clone(),
        message_id,
        provider_id: resolved.provider.id.clone(),
        account_id,
        tried: Vec::new(),
        model: resolved.model,
        request,
        tools: available,
        allowed_tools,
        led_by_other,
        blocks,
        limits,
        tokens,
        naming: None,
    })
}

pub(crate) struct PreparedSubagent {
    inner: Prepared,
    pub provider_id: String,
    pub model: String,
}

pub(crate) async fn prepare_for_subagent(
    state: &Agent,
    user: &AuthUser,
    conversation: &ai::Conversation,
) -> AppResult<PreparedSubagent> {
    let inner = prepare(state, user, conversation).await?;
    let provider_id = inner.resolved.provider.id.clone();
    let model = inner.resolved.model.clone();
    Ok(PreparedSubagent {
        inner,
        provider_id,
        model,
    })
}

pub(crate) async fn build_subagent_job(
    state: &Agent,
    user: &AuthUser,
    conversation: &ai::Conversation,
    prepared: PreparedSubagent,
    message_id: i64,
) -> AppResult<ReplyJob> {
    let mut job = reply_job(
        state,
        user,
        conversation,
        prepared.inner,
        message_id,
        Vec::new(),
        Tally::default(),
    )
    .await?;
    let role_name = if conversation.subagent_name.is_empty() {
        "Subagent"
    } else {
        conversation.subagent_name.as_str()
    };
    if !conversation.subagent_prompt.trim().is_empty() && conversation.agent_id.is_none() {
        job.request.system.push_str(&format!(
            "\n\n# Specialist Instructions ({role_name})\n{}",
            conversation.subagent_prompt.trim()
        ));
    }
    job.request.system.push_str(&format!(
        "\n\n# Subagent Role: {role_name}\nYou are a parallel worker subagent spawned by a parent RAST AI to complete a focused task independently. Be concise, thorough, and produce clear findings, file edits, or artifacts (using the `artifact` tool when appropriate) so the parent agent and user can use your work immediately."
    ));
    Ok(job)
}

#[derive(Debug, Deserialize)]
struct ArtifactsQuery {
    q: Option<String>,
    kind: Option<String>,
    limit: Option<usize>,
}

/// GET /api/ai/artifacts — browse all artifacts across the user's chat & subagent history.
async fn list_artifacts(
    State(state): State<Agent>,
    user: AuthUser,
    Query(query): Query<ArtifactsQuery>,
) -> AppResult<Json<Value>> {
    let limit = query.limit.unwrap_or(150).clamp(1, 500);
    let items = ai::subagents::list_all_artifacts(
        &state.db,
        user.id,
        query.q.as_deref(),
        query.kind.as_deref(),
        limit,
    )
    .await
    .map_err(AppError::internal)?;
    Ok(Json(json!({ "items": items })))
}

/// GET /api/ai/conversations/{id}/jobs — list background processes for this chat.
async fn list_jobs(
    State(state): State<Agent>,
    user: AuthUser,
    Path(id): Path<String>,
) -> AppResult<Json<Value>> {
    let conversation = owned(&state, &user, &id, false).await?;
    let items: Vec<Value> = state
        .jobs
        .list(&conversation.id)
        .into_iter()
        .map(|j| j.json(true))
        .collect();
    Ok(Json(json!({ "items": items })))
}

/// POST /api/ai/conversations/{id}/jobs/{job_id}/stop — kill a background process.
async fn stop_job(
    State(state): State<Agent>,
    user: AuthUser,
    Path((id, job_id)): Path<(String, String)>,
) -> AppResult<Json<Value>> {
    let conversation = owned(&state, &user, &id, true).await?;
    let snap = state
        .jobs
        .kill(&state, &conversation.id, &job_id)
        .map_err(AppError::bad_request)?;
    Ok(Json(json!({ "job": snap.json(true) })))
}

/// GET /api/ai/conversations/{id}/subagents — list subagents spawned by this chat.
async fn list_subagents(
    State(state): State<Agent>,
    user: AuthUser,
    Path(id): Path<String>,
) -> AppResult<Json<Value>> {
    let conversation = owned(&state, &user, &id, false).await?;
    let items: Vec<Value> = ai::subagents::list_for_parent(&state, &conversation.id)
        .await
        .map_err(AppError::internal)?
        .into_iter()
        .map(|s| s.json())
        .collect();
    Ok(Json(json!({ "items": items })))
}

/// POST /api/ai/conversations/{id}/subagents/{sub_id}/stop — stop a running subagent.
async fn stop_subagent(
    State(state): State<Agent>,
    user: AuthUser,
    Path((id, sub_id)): Path<(String, String)>,
) -> AppResult<Json<Value>> {
    let conversation = owned(&state, &user, &id, true).await?;
    let summary = ai::subagents::stop(&state, user.id, &conversation.id, &sub_id)
        .await
        .map_err(AppError::bad_request)?;
    Ok(Json(json!({ "subagent": summary.json() })))
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct SubagentMessageBody {
    message: String,
}

/// POST /api/ai/conversations/{id}/subagents/{sub_id}/message — send a follow-up prompt to a subagent.
async fn message_subagent(
    State(state): State<Agent>,
    user: AuthUser,
    Path((id, sub_id)): Path<(String, String)>,
    Json(body): Json<SubagentMessageBody>,
) -> AppResult<Json<Value>> {
    let conversation = owned(&state, &user, &id, true).await?;
    let summary = ai::subagents::send_followup(
        &state,
        &user,
        &conversation.id,
        &sub_id,
        body.message,
        true,
        180,
    )
    .await
    .map_err(AppError::bad_request)?;
    Ok(Json(json!({ "subagent": summary.json() })))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SpawnSubagentBody {
    mode: Option<String>,
    agent_id: Option<String>,
    name: Option<String>,
    task: String,
    system_prompt: Option<String>,
    context: Option<String>,
    model: Option<String>,
}

/// POST /api/ai/conversations/{id}/subagents — manually spawn a Main or Temporary subagent in this chat.
async fn spawn_subagent(
    State(state): State<Agent>,
    user: AuthUser,
    Path(id): Path<String>,
    Json(body): Json<SpawnSubagentBody>,
) -> AppResult<Json<Value>> {
    let mut conversation = owned(&state, &user, &id, true).await?;
    let summary = ai::subagents::spawn(
        &state,
        &user,
        &conversation.id,
        body.name,
        body.task,
        body.context,
        body.mode,
        body.agent_id,
        body.system_prompt,
        body.model,
        true,
        180,
    )
    .await
    .map_err(AppError::bad_request)?;
    // A new chat started with a subagent (from the Agents menu, before any
    // message) is named after its task.
    if conversation.title.is_empty() {
        let now = now_ms();
        let title = ai::title_from(&summary.task);
        let named = sqlx::query(
            "UPDATE ai_conversations SET title = ?, updated_at = ? WHERE id = ? AND title = ''",
        )
        .bind(&title)
        .bind(now)
        .bind(&conversation.id)
        .execute(&state.db)
        .await;
        match named {
            Ok(done) if done.rows_affected() == 1 => {
                conversation.title = title;
                conversation.updated_at = now;
                let running = state.ai.running(&conversation.id);
                state.host.publish_user_and_admin(
                    "ai.conversation",
                    user.id,
                    json!({ "conversation": conversation.json(Some(&user.username), running) }),
                );
            }
            Ok(_) => {}
            Err(e) => tracing::warn!(error = %e, "could not name a chat after its subagent"),
        }
    }
    Ok(Json(json!({ "subagent": summary.json() })))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PromoteSubagentBody {
    name: Option<String>,
    description: Option<String>,
    system_prompt: Option<String>,
    provider_id: Option<String>,
    model: Option<String>,
}

/// POST /api/ai/conversations/{id}/subagents/{sub_id}/promote — keep a
/// temporary subagent as an agent every account's chats can start (an
/// administrator's is theirs to change; anyone else's, its maker's too).
async fn promote_subagent(
    State(state): State<Agent>,
    user: AuthUser,
    ip: ClientIp,
    Path((id, sub_id)): Path<(String, String)>,
    Json(body): Json<PromoteSubagentBody>,
) -> AppResult<Json<Value>> {
    let conversation = owned(&state, &user, &id, true).await?;
    let (agent, summary) = ai::subagents::promote_to_main(
        &state,
        &user,
        &conversation.id,
        &sub_id,
        body.name,
        body.description,
        body.system_prompt,
        body.provider_id,
        body.model,
        if user.is_admin() { "admin" } else { "ai" },
    )
    .await
    .map_err(AppError::bad_request)?;
    audit_admin(
        &state,
        &user,
        &ip,
        "ai.agent.promote",
        "ai_agent",
        &agent.id,
        &agent.name,
    )
    .await;
    Ok(Json(json!({
        "agent": agent,
        "subagent": summary.json(),
    })))
}

async fn last_message(state: &Agent, conversation_id: &str) -> AppResult<Option<ai::Message>> {
    let row =
        sqlx::query("SELECT * FROM ai_messages WHERE conversation_id = ? ORDER BY id DESC LIMIT 1")
            .bind(conversation_id)
            .fetch_optional(&state.db)
            .await?;
    Ok(row.as_ref().map(ai::message_from_row))
}

/// Tell pages about a message: a long one by its last step only (what a
/// decision about its calls changes).
fn publish_message(state: &Agent, owner_id: i64, message: &ai::Message, running: bool) {
    let live = ai::live_message(message.json(), ai::last_step_start(&message.content));
    state.host.publish_user_and_admin(
        "ai.message",
        owner_id,
        json!({"conversationId": message.conversation_id, "message": live, "running": running, "seq": 0}),
    );
}

/// End a reply that waits for tool answers (stopped, its calls not run).
/// Call with `decide` held. Returns whether one waited.
async fn end_waiting(state: &Agent, conversation: &ai::Conversation) -> AppResult<bool> {
    let Some(mut message) = last_message(state, &conversation.id).await? else {
        return Ok(false);
    };
    if message.status != "waiting" {
        return Ok(false);
    }
    if let Some(blocks) = message.content.as_array_mut() {
        for block in blocks.iter_mut().filter(|b| ai::is_tool_block(b)) {
            if matches!(block["status"].as_str(), Some("pending" | "allowed")) {
                block["status"] = json!("skipped");
            }
        }
    }
    let now = now_ms();
    sqlx::query(
        "UPDATE ai_messages SET content = ?, status = 'stopped', finished_at = ? WHERE id = ?",
    )
    .bind(message.content.to_string())
    .bind(now)
    .bind(message.id)
    .execute(&state.db)
    .await?;
    message.status = "stopped".into();
    message.finished_at = Some(now);
    publish_message(state, conversation.user_id, &message, false);
    Ok(true)
}

/// POST /api/ai/conversations/{id}/messages — the reply is written in the
/// background (`ai.delta`, then `ai.message`). A reply waiting for tool
/// answers ends first (its calls are not run).
async fn send_message(
    State(state): State<Agent>,
    user: AuthUser,
    Path(id): Path<String>,
    Json(body): Json<NewMessage>,
) -> AppResult<Json<Value>> {
    let _deciding = state.ai.decide.lock().await;
    let mut conversation = owned(&state, &user, &id, true).await?;
    let text = body.text.trim_end().to_string();
    if text.trim().is_empty() && body.files.is_empty() && body.paths.is_empty() {
        return Err(AppError::bad_request("write a message first"));
    }
    if body.files.len() + body.paths.len() > ai::files::MAX_FILES_PER_MESSAGE {
        return Err(AppError::bad_request(format!(
            "a message takes up to {} files",
            ai::files::MAX_FILES_PER_MESSAGE
        )));
    }
    let largest = ai::files::max_upload(&state.db).await;
    let mut rast_files = Vec::with_capacity(body.paths.len());
    for path in &body.paths {
        rast_files.push(ai::files::from_rast(&state.host, &user, path, largest).await?);
    }
    if text.len() > ai::MAX_MESSAGE {
        return Err(AppError::bad_request(format!(
            "messages are limited to {} KiB",
            ai::MAX_MESSAGE / 1024
        )));
    }
    let prepared = prepare(&state, &user, &conversation).await?;
    let reservation = state
        .ai
        .reserve(&conversation.id)
        .ok_or_else(|| AppError::conflict("a reply is still being written; stop it or wait"))?;
    end_waiting(&state, &conversation).await?;
    let (provider_id, model) = (
        prepared.resolved.provider.id.clone(),
        prepared.resolved.model.clone(),
    );

    let files = ai::files::attach(&state.db, user.id, &conversation.id, &body.files).await?;
    let now = now_ms();
    let mut blocks: Vec<Value> = ai::commands::block_for(&state.db, &text)
        .await
        .into_iter()
        .collect();
    blocks.extend(files.iter().map(ai::files::StoredFile::block));
    blocks.extend(rast_files.iter().cloned());
    blocks.push(json!({ "type": "text", "text": text }));
    let user_content = Value::Array(blocks);
    let user_id: i64 = sqlx::query_scalar(
        "INSERT INTO ai_messages (conversation_id, role, content, status, created_at, finished_at, user_id)
         VALUES (?, 'user', ?, 'done', ?, ?, ?) RETURNING id",
    )
    .bind(&conversation.id)
    .bind(user_content.to_string())
    .bind(now)
    .bind(now)
    .bind(user.id)
    .fetch_one(&state.db)
    .await?;
    let reply_id: i64 = sqlx::query_scalar(
        "INSERT INTO ai_messages (conversation_id, role, content, provider_id, model, status, created_at)
         VALUES (?, 'assistant', '[]', ?, ?, 'streaming', ?) RETURNING id",
    )
    .bind(&conversation.id)
    .bind(&provider_id)
    .bind(&model)
    .bind(now)
    .fetch_one(&state.db)
    .await?;
    let first = conversation.title.is_empty();
    if first {
        let first_file = files.first().map(|file| file.name.clone()).or_else(|| {
            rast_files
                .first()
                .and_then(|b| b["name"].as_str())
                .map(str::to_string)
        });
        conversation.title = match first_file {
            Some(name) if text.trim().is_empty() => ai::title_from(&name),
            _ => ai::title_from(&text),
        };
    }
    conversation.updated_at = now;
    sqlx::query("UPDATE ai_conversations SET title = ?, updated_at = ? WHERE id = ?")
        .bind(&conversation.title)
        .bind(now)
        .bind(&conversation.id)
        .execute(&state.db)
        .await?;

    conversation.waiting = false;
    let job = reply_job(
        &state,
        &user,
        &conversation,
        prepared,
        reply_id,
        Vec::new(),
        Tally::default(),
    )
    .await?;
    // The model's first answer names the chat (unless the owner renames it first).
    let job = ReplyJob {
        naming: first.then(|| conversation.title.clone()),
        ..job
    };
    reservation.start(state.clone(), job);

    let sent = ai::message(&state.db, user_id).await?.map(|m| m.json());
    let reply = ai::message(&state.db, reply_id).await?.map(|m| m.json());
    let conversation_json = conversation.json(None, true);
    for message in [&sent, &reply].into_iter().flatten() {
        state.host.publish_user_and_admin(
            "ai.message",
            user.id,
            json!({"conversationId": conversation.id, "message": message, "running": true}),
        );
    }
    state.host.publish_user_and_admin(
        "ai.conversation",
        user.id,
        json!({ "conversation": conversation.json(Some(&user.username), true) }),
    );
    Ok(Json(json!({
        "conversation": conversation_json,
        "message": sent,
        "reply": reply,
    })))
}

/// The chat goes on by itself with its background news (see
/// [`ai::notices`]): when no reply runs, its last reply was done (not
/// stopped, failed or waiting for the person) and it went on fewer than
/// [`ai::notices::MAX_PER_HOUR`] times in the last hour. It runs as the
/// account whose work the news is about. Whether a reply started.
pub(crate) async fn go_on_with_news(state: &Agent, conversation_id: &str) -> Result<bool, String> {
    let _deciding = state.ai.decide.lock().await;
    if state.ai.running(conversation_id) {
        return Ok(false);
    }
    let Some(mut conversation) = ai::conversation(&state.db, conversation_id)
        .await
        .map_err(|e| e.public_message())?
    else {
        return Ok(false);
    };
    let last = last_message(state, conversation_id)
        .await
        .map_err(|e| e.public_message())?;
    // Its last reply done, or a new chat whose first work was a subagent.
    if !last
        .as_ref()
        .is_none_or(|m| m.role == "assistant" && m.status == "done")
    {
        return Ok(false);
    }
    if ai::notices::recent(state, conversation_id).await >= ai::notices::MAX_PER_HOUR {
        return Err(
            "it went on by itself often in the last hour; the news waits for the next message"
                .into(),
        );
    }
    let Some(user_id) = ai::notices::waiting_for(state, conversation_id).await else {
        return Ok(false);
    };
    let account = match state.host.account(user_id).await {
        Ok(Some(account)) if account.active => account,
        _ => return Err("the account whose work it was is gone or turned off".into()),
    };
    let user = AuthUser {
        id: account.id,
        username: account.username,
        display_name: account.display_name,
        role: crate::auth::Role::parse(&account.role).unwrap_or(crate::auth::Role::User),
        session_id: String::new(),
        quota_bytes: 0,
        must_change_password: false,
    };
    let prepared = prepare(state, &user, &conversation)
        .await
        .map_err(|e| e.public_message())?;
    let Some(reservation) = state.ai.reserve(conversation_id) else {
        return Ok(false);
    };
    let news = ai::notices::take(state, conversation_id).await;
    if news.is_empty() {
        return Ok(false);
    }
    let (provider_id, model) = (
        prepared.resolved.provider.id.clone(),
        prepared.resolved.model.clone(),
    );
    let now = now_ms();
    let sent_id: i64 = sqlx::query_scalar(
        "INSERT INTO ai_messages (conversation_id, role, content, status, created_at, finished_at, user_id)
         VALUES (?, 'user', ?, 'done', ?, ?, ?) RETURNING id",
    )
    .bind(conversation_id)
    .bind(ai::notices::message(&news).to_string())
    .bind(now)
    .bind(now)
    .bind(user.id)
    .fetch_one(&state.db)
    .await
    .map_err(|e| e.to_string())?;
    let reply_id: i64 = sqlx::query_scalar(
        "INSERT INTO ai_messages (conversation_id, role, content, provider_id, model, status, created_at)
         VALUES (?, 'assistant', '[]', ?, ?, 'streaming', ?) RETURNING id",
    )
    .bind(conversation_id)
    .bind(&provider_id)
    .bind(&model)
    .bind(now)
    .fetch_one(&state.db)
    .await
    .map_err(|e| e.to_string())?;
    sqlx::query("UPDATE ai_conversations SET updated_at = ? WHERE id = ?")
        .bind(now)
        .bind(conversation_id)
        .execute(&state.db)
        .await
        .map_err(|e| e.to_string())?;
    conversation.updated_at = now;
    conversation.waiting = false;
    let job = reply_job(
        state,
        &user,
        &conversation,
        prepared,
        reply_id,
        Vec::new(),
        Tally::default(),
    )
    .await
    .map_err(|e| e.public_message())?;
    reservation.start(state.clone(), job);
    for id in [sent_id, reply_id] {
        if let Ok(Some(message)) = ai::message(&state.db, id).await {
            state.host.publish_user_and_admin(
                "ai.message",
                conversation.user_id,
                json!({"conversationId": conversation.id, "message": message.json(), "running": true}),
            );
        }
    }
    state.host.publish_user_and_admin(
        "ai.conversation",
        conversation.user_id,
        json!({ "conversation": conversation.json(None, true) }),
    );
    Ok(true)
}

/// POST /api/ai/conversations/{id}/stop — also ends a reply waiting for
/// tool answers.
async fn stop_reply(
    State(state): State<Agent>,
    user: AuthUser,
    Path(id): Path<String>,
) -> AppResult<Json<Value>> {
    let _deciding = state.ai.decide.lock().await;
    let mut conversation = owned(&state, &user, &id, true).await?;
    if state.ai.stop(&conversation.id) {
        return Ok(Json(json!({ "stopped": true })));
    }
    let ended = end_waiting(&state, &conversation).await?;
    if ended {
        conversation.waiting = false;
        state.host.publish_user_and_admin(
            "ai.conversation",
            user.id,
            json!({ "conversation": conversation.json(Some(&user.username), false) }),
        );
    }
    Ok(Json(json!({ "stopped": ended })))
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CompactBody {
    #[serde(default)]
    instructions: String,
}

/// POST /api/ai/conversations/{id}/compact — summarize earlier turns into a
/// compact checkpoint so long conversations free up context window space.
async fn compact_conversation(
    State(state): State<Agent>,
    user: AuthUser,
    Path(id): Path<String>,
    body: Option<Json<CompactBody>>,
) -> AppResult<Json<Value>> {
    let instructions = body
        .map(|Json(b)| b.instructions)
        .unwrap_or_default()
        .trim()
        .to_string();
    if instructions.chars().count() > 2_000 {
        return Err(AppError::bad_request(
            "compaction instructions are limited to 2000 characters",
        ));
    }
    let mut conversation = owned(&state, &user, &id, true).await?;
    let prepared = prepare(&state, &user, &conversation).await?;
    let _reservation = state
        .ai
        .reserve(&conversation.id)
        .ok_or_else(|| AppError::conflict("a reply is still being written; stop it or wait"))?;
    let messages = ai::messages(&state.db, &conversation.id).await?;
    let (transcript_text, count, before_chars) = ai::compact::transcript(
        &messages,
        conversation.compacted_up_to,
        &conversation.compacted_summary,
    );
    if count < 2 {
        return Err(AppError::bad_request(
            "need at least two messages since the last compaction to compact",
        ));
    }
    let base_request = provider::ChatRequest {
        kind: prepared.resolved.provider.kind,
        base_url: prepared.resolved.provider.effective_base_url(),
        api_key: prepared.api_key,
        model: prepared.resolved.model.clone(),
        system: String::new(),
        messages: Vec::new(),
        tools: Vec::new(),
        temperature: None,
        max_output_tokens: None,
        effort: Some(ai::Effort::Low),
        session: conversation.id.clone(),
        account: prepared.account,
    };
    let focus_opt = (!instructions.is_empty()).then_some(instructions.clone());
    let compacted = tokio::task::spawn_blocking(move || {
        ai::compact::summarize(
            &base_request,
            &transcript_text,
            focus_opt.as_deref(),
            count,
            before_chars,
        )
    })
    .await
    .map_err(|e| AppError::internal(format!("compaction task failed: {e}")))?
    .map_err(|e| AppError::bad_request(format!("could not compact conversation: {e}")))?;

    let estimate = ai::record_usage(
        &state.db,
        user.id,
        &prepared.resolved.provider.id,
        &prepared.account_id,
        &prepared.resolved.model,
        &compacted.usage,
    )
    .await
    .unwrap_or(0);

    let now = now_ms();
    let content = json!([{
        "type": "compact",
        "summary": compacted.summary,
        "count": compacted.count,
        "beforeChars": compacted.before_chars,
        "afterChars": compacted.after_chars,
        "focus": instructions,
    }]);
    let marker_id: i64 = sqlx::query_scalar(
        "INSERT INTO ai_messages (
            conversation_id, role, content, provider_id, model,
            input_tokens, output_tokens, cache_read_tokens, context_tokens,
            writing_ms, estimated_cost, status, created_at, finished_at
         ) VALUES (?, 'assistant', ?, ?, ?, ?, ?, ?, ?, 0, ?, 'done', ?, ?) RETURNING id",
    )
    .bind(&conversation.id)
    .bind(content.to_string())
    .bind(&prepared.resolved.provider.id)
    .bind(&prepared.resolved.model)
    .bind(compacted.usage.input)
    .bind(compacted.usage.output)
    .bind(compacted.usage.cache_read)
    .bind((compacted.after_chars / 4) as i64)
    .bind(estimate)
    .bind(now)
    .bind(now)
    .fetch_one(&state.db)
    .await?;

    conversation.compacted_summary = compacted.summary.clone();
    conversation.compacted_up_to = marker_id;
    conversation.updated_at = now;
    sqlx::query(
        "UPDATE ai_conversations
         SET compacted_summary = ?, compacted_up_to = ?, updated_at = ?
         WHERE id = ?",
    )
    .bind(&conversation.compacted_summary)
    .bind(conversation.compacted_up_to)
    .bind(now)
    .bind(&conversation.id)
    .execute(&state.db)
    .await?;

    let marker = ai::message(&state.db, marker_id).await?.map(|m| m.json());
    let conv_json = conversation.json(None, false);
    if let Some(ref msg) = marker {
        state.host.publish_user_and_admin(
            "ai.message",
            user.id,
            json!({ "conversationId": conversation.id, "message": msg, "running": false }),
        );
    }
    state.host.publish_user_and_admin(
        "ai.conversation",
        user.id,
        json!({ "conversation": conversation.json(Some(&user.username), false) }),
    );
    Ok(Json(json!({
        "conversation": conv_json,
        "message": marker,
        "summary": compacted.summary,
        "count": compacted.count,
        "beforeChars": compacted.before_chars,
        "afterChars": compacted.after_chars,
    })))
}

/// GET /api/ai/live/{id}/{app} — the chat's window of the app on the
/// server as it happens (`text/event-stream`, see [`crate::live`]).
async fn live_stream(
    State(state): State<Agent>,
    user: AuthUser,
    Path((id, app)): Path<(String, String)>,
) -> AppResult<axum::response::Response> {
    if !crate::live::plain(&id) || !crate::live::plain(&app) {
        return Err(AppError::NotFound("not found"));
    }
    let conversation = owned(&state, &user, &id, false).await?;
    Ok(crate::live::stream((conversation.id, app)).into_response())
}

/// POST /api/ai/live/{id}/{app}/input — what the person did in the live
/// window (`{events: [...]}`: clicks, keys, wheel turns, pastes), sent to
/// the chat's window of the app on the server: they edit in it too. Only
/// the account the window works for; RAST AI's next step waits until they
/// pause and hears that they worked in it.
async fn live_input(
    State(state): State<Agent>,
    user: AuthUser,
    Path((id, app)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> AppResult<Json<Value>> {
    if !crate::live::plain(&id) || !crate::live::plain(&app) {
        return Err(AppError::NotFound("not found"));
    }
    let conversation = owned(&state, &user, &id, true).await?;
    let events = body["events"]
        .as_array()
        .ok_or_else(|| AppError::bad_request("give events"))?;
    use crate::app_window::PersonInputError;
    match crate::app_window::person_input(&user, &conversation.id, &app, events).await {
        Ok(done) => Ok(Json(json!({"done": done}))),
        Err(PersonInputError::Closed) => Err(AppError::NotFound(
            "the app's window on the server has closed",
        )),
        Err(PersonInputError::NotYours) => Err(AppError::Forbidden(
            "this window works for the account whose message started it",
        )),
        Err(PersonInputError::Bad(error)) => Err(AppError::bad_request(error)),
    }
}

/// POST /api/ai/conversations/{id}/retry — a reply waiting to try a step
/// again (after a timeout or a busy provider) tries it now.
async fn retry_now(
    State(state): State<Agent>,
    user: AuthUser,
    Path(id): Path<String>,
) -> AppResult<Json<Value>> {
    let conversation = owned(&state, &user, &id, true).await?;
    Ok(Json(
        json!({ "retrying": state.ai.retry_now(&conversation.id) }),
    ))
}

/// POST /api/ai/conversations/{id}/continue — the chat's last reply, which
/// failed or was stopped, goes on with the model the chat has now. What it
/// did stays (see [`crate::run::finished_steps`]).
async fn continue_reply(
    State(state): State<Agent>,
    user: AuthUser,
    Path(id): Path<String>,
) -> AppResult<Json<Value>> {
    let _deciding = state.ai.decide.lock().await;
    let mut conversation = owned(&state, &user, &id, true).await?;
    if state.ai.running(&conversation.id) {
        return Err(AppError::conflict("a reply is still being written"));
    }
    let mut message = last_message(&state, &conversation.id)
        .await?
        .filter(|m| m.role == "assistant" && matches!(m.status.as_str(), "error" | "stopped"))
        .ok_or_else(|| AppError::conflict("the last reply is complete; send a message to go on"))?;
    // In a group's chat a reply runs as the member who asked for it.
    if ai::asker(&state.db, &conversation).await != user.id {
        return Err(AppError::Forbidden(
            "the member who asked for this reply goes on with it",
        ));
    }
    let prepared = prepare(&state, &user, &conversation).await?;
    let reservation = state
        .ai
        .reserve(&conversation.id)
        .ok_or_else(|| AppError::conflict("a reply is still being written"))?;
    let blocks =
        crate::run::finished_steps(message.content.as_array().cloned().unwrap_or_default());
    let now = now_ms();
    message.content = Value::Array(blocks.clone());
    message.provider_id = Some(prepared.resolved.provider.id.clone());
    message.model = prepared.resolved.model.clone();
    message.status = "streaming".into();
    message.error.clear();
    // The time it lay still is not time it worked.
    message.created_at += now - message.finished_at.unwrap_or(now).min(now);
    message.finished_at = None;
    conversation.waiting = false;
    conversation.updated_at = now;
    let job = reply_job(
        &state,
        &user,
        &conversation,
        prepared,
        message.id,
        blocks,
        Tally::of(&message),
    )
    .await?;
    sqlx::query(
        "UPDATE ai_messages SET content = ?, provider_id = ?, model = ?, status = 'streaming',
         error = '', created_at = ?, finished_at = NULL WHERE id = ?",
    )
    .bind(message.content.to_string())
    .bind(&message.provider_id)
    .bind(&message.model)
    .bind(message.created_at)
    .bind(message.id)
    .execute(&state.db)
    .await?;
    publish_whole(&state, user.id, &message, true);
    reservation.start(state.clone(), job);
    state.host.publish_user_and_admin(
        "ai.conversation",
        user.id,
        json!({ "conversation": conversation.json(Some(&user.username), true) }),
    );
    Ok(Json(
        json!({ "message": message.json(), "conversation": conversation.json(None, true) }),
    ))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ToolDecision {
    /// `allow` or `deny`; for questions (`ask`), `answer` or `deny`
    /// (skipped).
    decision: String,
    /// With `allow`: let this tool run without asking for the rest of the
    /// chat (not the shell).
    #[serde(default)]
    always: bool,
    /// With `answer`: one per question, text or a list of texts.
    #[serde(default)]
    answers: Vec<Value>,
}

#[derive(Deserialize)]
struct PageAnswer {
    ok: bool,
    #[serde(default)]
    result: Value,
    #[serde(default)]
    error: String,
}

/// POST /api/ai/conversations/{id}/tools/{callId}/answer — the owner's page
/// ran a `use_app` call in the app's window: `{ok, result}` or
/// `{ok: false, error}` (see [`ai::use_app`]).
async fn answer_tool(
    State(state): State<Agent>,
    user: AuthUser,
    Path((id, call_id)): Path<(String, String)>,
    Json(body): Json<PageAnswer>,
) -> AppResult<Json<Value>> {
    let conversation = owned(&state, &user, &id, true).await?;
    let answer = ai::use_app::answer_of(body.ok, body.result, &body.error);
    if !state
        .ai
        .pages
        .answer(&conversation.id, &call_id, user.id, answer)
    {
        return Err(AppError::conflict("no call waits for that answer"));
    }
    Ok(Json(json!({ "taken": true })))
}

/// POST /api/ai/conversations/{id}/tools/{callId} — the owner's answer to a
/// tool request. Once every call of the reply is answered it goes on.
async fn decide_tool(
    State(state): State<Agent>,
    user: AuthUser,
    Path((id, call_id)): Path<(String, String)>,
    Json(body): Json<ToolDecision>,
) -> AppResult<Json<Value>> {
    if !matches!(body.decision.as_str(), "allow" | "deny" | "answer") {
        return Err(AppError::bad_request(
            "the decision is allow, deny or answer",
        ));
    }
    let allow = body.decision == "allow";
    let _deciding = state.ai.decide.lock().await;
    let mut conversation = owned(&state, &user, &id, true).await?;
    if state.ai.running(&conversation.id) {
        return Err(AppError::conflict("a reply is still being written"));
    }
    let mut message = last_message(&state, &conversation.id)
        .await?
        .filter(|m| m.role == "assistant" && m.status == "waiting")
        .ok_or_else(|| AppError::conflict("this chat is not waiting for an answer"))?;
    // In a group's chat the reply runs as the member who asked: theirs to answer.
    if ai::asker(&state.db, &conversation).await != user.id {
        return Err(AppError::Forbidden(
            "the member who asked for this reply answers its requests",
        ));
    }
    let mut blocks: Vec<Value> = message.content.as_array().cloned().unwrap_or_default();
    let at = blocks
        .iter()
        .position(|b| {
            ai::is_tool_block(b) && b["id"] == call_id.as_str() && b["status"] == "pending"
        })
        .ok_or_else(|| AppError::conflict("that request was already answered"))?;
    let name = blocks[at]["name"].as_str().unwrap_or("").to_string();
    // "Always" goes in the asking member's own list (see allowed_for).
    let mut allowed_tools = conversation.allowed_for(user.id).to_vec();
    if name == tools::ASK {
        // Questions: their answers (or that they were skipped) are the result.
        let output = match body.decision.as_str() {
            "answer" => ai::ask::answered(&blocks[at]["input"], &body.answers)
                .map_err(AppError::bad_request)?,
            "deny" => ai::ask::SKIPPED.to_string(),
            _ => return Err(AppError::bad_request("answer the questions or skip them")),
        };
        blocks[at]["status"] = json!("done");
        blocks[at]["output"] = json!(output);
        if body.decision == "answer" {
            blocks[at]["answers"] = json!(body.answers);
        } else {
            blocks[at]["skipped"] = json!(true);
        }
    } else if body.decision == "answer" {
        return Err(AppError::bad_request("the decision is allow or deny"));
    } else if allow {
        blocks[at]["status"] = json!("allowed");
        if body.always && tools::may_skip_asking(&name) {
            for block in blocks.iter_mut().filter(|b| ai::is_tool_block(b)) {
                if block["name"] == name.as_str() && block["status"] == "pending" {
                    block["status"] = json!("allowed");
                }
            }
            if !allowed_tools.contains(&name) {
                allowed_tools.push(name.clone());
            }
        }
    } else {
        blocks[at]["status"] = json!("denied");
    }
    let save_allowed = |conversation: &mut ai::Conversation| {
        let changed = conversation.allowed_for(user.id) != allowed_tools.as_slice();
        conversation.set_allowed_for(user.id, allowed_tools.clone());
        changed
    };
    let answered = !blocks.iter().any(|b| b["status"] == "pending");
    if !answered {
        let changed = save_allowed(&mut conversation);
        message.content = Value::Array(blocks);
        sqlx::query("UPDATE ai_messages SET content = ? WHERE id = ?")
            .bind(message.content.to_string())
            .bind(message.id)
            .execute(&state.db)
            .await?;
        if changed {
            store_allowed_tools(&state, &conversation).await?;
        }
        publish_message(&state, user.id, &message, false);
        return Ok(Json(
            json!({ "message": message.json(), "conversation": conversation.json(None, false) }),
        ));
    }
    // Every call answered: the reply goes on (checked as a new message).
    let prepared = prepare(&state, &user, &conversation).await?;
    let reservation = state
        .ai
        .reserve(&conversation.id)
        .ok_or_else(|| AppError::conflict("a reply is still being written"))?;
    let changed = save_allowed(&mut conversation);
    if changed {
        store_allowed_tools(&state, &conversation).await?;
    }
    message.content = Value::Array(blocks.clone());
    message.status = "streaming".into();
    sqlx::query("UPDATE ai_messages SET content = ?, status = 'streaming' WHERE id = ?")
        .bind(message.content.to_string())
        .bind(message.id)
        .execute(&state.db)
        .await?;
    conversation.waiting = false;
    let job = reply_job(
        &state,
        &user,
        &conversation,
        prepared,
        message.id,
        blocks,
        Tally::of(&message),
    )
    .await?;
    // Before the run publishes anything of its own.
    publish_message(&state, user.id, &message, true);
    reservation.start(state.clone(), job);
    state.host.publish_user_and_admin(
        "ai.conversation",
        user.id,
        json!({ "conversation": conversation.json(Some(&user.username), true) }),
    );
    Ok(Json(
        json!({ "message": message.json(), "conversation": conversation.json(None, true) }),
    ))
}

/// Go on with reply `message_id` after RAST AI started again (RAST
/// restarted while it was written, see [`crate::run::recover`]): as an
/// answered tool request does, from its stored `blocks`.
pub(crate) async fn resume(
    state: &Agent,
    user: &AuthUser,
    reservation: crate::run::Reservation,
    conversation_id: &str,
    message_id: i64,
    blocks: Vec<Value>,
) -> AppResult<()> {
    let _deciding = state.ai.decide.lock().await;
    let mut conversation = ai::conversation(&state.db, conversation_id)
        .await?
        .ok_or(AppError::NotFound("conversation not found"))?;
    let mut message = ai::message(&state.db, message_id)
        .await?
        .filter(|m| m.status == "streaming")
        .ok_or_else(|| AppError::conflict("the reply ended meanwhile"))?;
    let prepared = prepare(state, user, &conversation).await?;
    message.content = Value::Array(blocks.clone());
    sqlx::query("UPDATE ai_messages SET content = ? WHERE id = ?")
        .bind(message.content.to_string())
        .bind(message.id)
        .execute(&state.db)
        .await?;
    conversation.waiting = false;
    let job = reply_job(
        state,
        user,
        &conversation,
        prepared,
        message.id,
        blocks,
        Tally::of(&message),
    )
    .await?;
    // Pages heard nothing of it since RAST restarted: the whole reply.
    publish_whole(state, user.id, &message, true);
    reservation.start(state.clone(), job);
    state.host.publish_user_and_admin(
        "ai.conversation",
        user.id,
        json!({ "conversation": conversation.json(Some(&user.username), true) }),
    );
    Ok(())
}

/// Tell the owner's pages how an interrupted reply stands now (waiting,
/// stopped or ended, see [`crate::run::recover`]).
pub(crate) async fn told_again(
    state: &Agent,
    user: &AuthUser,
    conversation_id: &str,
    message_id: i64,
) {
    if let Ok(Some(message)) = ai::message(&state.db, message_id).await {
        publish_whole(state, user.id, &message, false);
    }
    if let Ok(Some(conversation)) = ai::conversation(&state.db, conversation_id).await {
        state.host.publish_user_and_admin(
            "ai.conversation",
            user.id,
            json!({ "conversation": conversation.json(Some(&user.username), false) }),
        );
    }
}

/// Tell pages about a message with all its blocks.
pub(crate) fn publish_whole(state: &Agent, owner_id: i64, message: &ai::Message, running: bool) {
    let live = ai::live_message(message.json(), 0);
    state.host.publish_user_and_admin(
        "ai.message",
        owner_id,
        json!({"conversationId": message.conversation_id, "message": live, "running": running, "seq": 0}),
    );
}

async fn store_allowed_tools(state: &Agent, conversation: &ai::Conversation) -> AppResult<()> {
    sqlx::query("UPDATE ai_conversations SET allowed_tools = ?, member_tools = ? WHERE id = ?")
        .bind(serde_json::to_string(&conversation.allowed_tools).unwrap_or_else(|_| "[]".into()))
        .bind(conversation.member_tools_json())
        .bind(&conversation.id)
        .execute(&state.db)
        .await?;
    Ok(())
}

// -------------------------------------------------------- administrators

/// GET /api/ai/admin/overview — the whole setup, for the settings page.
async fn admin_overview(State(state): State<Agent>, admin: AdminUser) -> AppResult<Json<Value>> {
    let _ = admin;
    let all = ai::providers(&state.db).await?;
    let mut picks = ai::recommend::for_providers(&state.db, &all).await;
    let mut providers: Vec<Value> = Vec::new();
    for p in &all {
        let mut json = provider_json(&state, p).await?;
        json["recommended"] = picks.remove(&p.id).unwrap_or(Value::Null);
        providers.push(json);
    }
    let kinds: Vec<Value> = ai::KINDS
        .iter()
        .map(|k| {
            let plan = ai::signin::Plan::of_kind(k.kind);
            json!({
                "id": k.id,
                "label": k.label,
                "defaultBaseUrl": k.base_url,
                "needsKey": k.needs_key,
                "group": k.group,
                "keyUrl": k.key_url,
                "about": k.about,
                "signsIn": plan.is_some(),
                "signInFlow": plan.map(flow_name).unwrap_or(""),
                "site": plan.map(|p| p.site()).unwrap_or(""),
                "callbackHint": plan.map(|p| p.callback_hint()).unwrap_or(""),
                "risk": plan.map(|p| p.risk_note()).unwrap_or(""),
            })
        })
        .collect();
    let users: Vec<Value> = state
        .host
        .accounts()
        .await?
        .iter()
        .map(|a| {
            json!({
                "id": a.id,
                "username": a.username,
                "displayName": a.display_name,
                "isAdmin": a.is_admin(),
                "active": a.active,
            })
        })
        .collect();
    let groups: Vec<Value> = state
        .host
        .groups()
        .await?
        .iter()
        .map(|g| json!({"id": g.id, "name": g.name}))
        .collect();
    let usage: Vec<Value> = ai::used_by_account(&state.db, &ai::periods())
        .await?
        .into_iter()
        .map(|(user_id, used, last_at)| {
            json!({
                "userId": user_id,
                "today": used.tokens[0],
                "week": used.tokens[1],
                "month": used.tokens[2],
                "costToday": ai::micros_to_usd(used.cost[0]),
                "costWeek": ai::micros_to_usd(used.cost[1]),
                "costMonth": ai::micros_to_usd(used.cost[2]),
                "estimateToday": ai::micros_to_usd(used.estimate[0]),
                "estimateWeek": ai::micros_to_usd(used.estimate[1]),
                "estimateMonth": ai::micros_to_usd(used.estimate[2]),
                "lastAt": last_at,
            })
        })
        .collect();
    Ok(Json(json!({
        "kinds": kinds,
        "rotation": ai::accounts::default_rotation(&state.db).await,
        "providers": providers,
        "topRecommendations": ai::recommend::top_recommendations(&state.db).await,
        "agents": ai::agents(&state.db).await?,
        "skills": ai::skills(&state.db).await?,
        "limits": ai::limit_rules(&state.db).await?,
        "users": users,
        "groups": groups,
        "usage": usage,
        "tools": tools::ALL.iter().map(|name| json!({"name": name, "label": tools::label(name)})).collect::<Vec<_>>(),
        "search": tools::search_config(&state.db).await.public_json(&state.secrets),
        "serverAccess": tools::server_access(&state.db).await,
        "fileLimit": ai::files::max_upload(&state.db).await,
        "suggestNext": ai::next::enabled(&state.db).await,
        "browser": {"chrome": ai::browser::chrome().is_some()},
    })))
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct UsageQuery {
    days: Option<u32>,
}

/// GET /api/ai/admin/usage?days=30 — everyone's use together: per day and
/// per model, with totals and what it is worth at API prices.
async fn admin_usage_all(
    State(state): State<Agent>,
    admin: AdminUser,
    Query(query): Query<UsageQuery>,
) -> AppResult<Json<Value>> {
    let _ = admin;
    let days = query.days.unwrap_or(30).clamp(1, 366);
    Ok(Json(ai::usage_history(&state.db, None, days).await?))
}

/// GET /api/ai/admin/usage/{userId}?days=30 — one account's use: its
/// allowance now, a total per day and per model.
async fn admin_usage(
    State(state): State<Agent>,
    admin: AdminUser,
    Path(user_id): Path<i64>,
    Query(query): Query<UsageQuery>,
) -> AppResult<Json<Value>> {
    let _ = admin;
    let account = state
        .host
        .account(user_id)
        .await?
        .ok_or(AppError::NotFound("no such account"))?;
    let is_admin = account.is_admin();
    let limits = ai::effective_limits_for(&state.db, user_id, is_admin, &account.groups).await?;
    let days = query.days.unwrap_or(30).clamp(1, 366);
    let mut history = ai::usage_history(&state.db, Some(user_id), days).await?;
    history["user"] = json!({
        "id": user_id,
        "username": account.username,
        "displayName": account.display_name,
        "isAdmin": is_admin,
    });
    history["allowance"] = ai::allowance(&state.db, user_id, &limits).await?;
    history["providers"] = json!(limits.providers);
    Ok(Json(history))
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct ServerAccess {
    enabled: bool,
}

/// PUT /api/ai/server-access — whether accounts that are not
/// administrators may read the server and run read-only commands there.
async fn put_server_access(
    State(state): State<Agent>,
    admin: AdminUser,
    ip: ClientIp,
    Json(body): Json<ServerAccess>,
) -> AppResult<Json<Value>> {
    tools::set_server_access(&state.db, body.enabled).await?;
    audit_admin(
        &state,
        &admin.0,
        &ip,
        "ai.server_access.update",
        "ai_settings",
        "serverAccess",
        if body.enabled { "on" } else { "off" },
    )
    .await;
    config_changed(&state, "serverAccess");
    Ok(Json(json!({ "serverAccess": body.enabled })))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct FileLimit {
    max_bytes: u64,
}

/// PUT /api/ai/file-limit — the largest file a message takes (it goes to
/// the person's RAST files; RAST's own upload limit applies too).
async fn put_file_limit(
    State(state): State<Agent>,
    admin: AdminUser,
    ip: ClientIp,
    Json(body): Json<FileLimit>,
) -> AppResult<Json<Value>> {
    ai::files::set_max_upload(&state.db, body.max_bytes).await?;
    audit_admin(
        &state,
        &admin.0,
        &ip,
        "ai.file_limit.update",
        "ai_settings",
        "fileLimit",
        &body.max_bytes.to_string(),
    )
    .await;
    config_changed(&state, "fileLimit");
    Ok(Json(json!({ "fileLimit": body.max_bytes })))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TopRecommendationsBody {
    items: Vec<ai::recommend::TopRecommendation>,
}

/// PUT /api/ai/top-recommendations `{items: [{providerId, model, note}]}` —
/// the top models for subagents, across providers (see
/// [`ai::recommend::TopRecommendation`]).
async fn put_top_recommendations(
    State(state): State<Agent>,
    admin: AdminUser,
    ip: ClientIp,
    Json(body): Json<TopRecommendationsBody>,
) -> AppResult<Json<Value>> {
    let saved = ai::recommend::set_top_recommendations(&state.db, body.items)
        .await
        .map_err(AppError::bad_request)?;
    audit_admin(
        &state,
        &admin.0,
        &ip,
        "ai.top_recommendations.update",
        "ai_settings",
        "topRecommendations",
        &format!("{} models", saved.len()),
    )
    .await;
    config_changed(&state, "topRecommendations");
    Ok(Json(json!({ "topRecommendations": saved })))
}

/// What the agent remembers about an account, and its choices for it.
async fn memory_view(state: &Agent, user_id: i64) -> AppResult<Value> {
    let items = ai::memory::list(&state.db, user_id).await?;
    let prefs = ai::memory::prefs(&state.db, user_id).await;
    Ok(json!({
        "remember": prefs.remember,
        "searchChats": prefs.search_chats,
        "usedChars": ai::memory::used(&items),
        "maxChars": ai::memory::MAX_CHARS,
        "maxItemChars": ai::memory::MAX_ITEM_CHARS,
        "items": items,
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MemoryScope {
    /// A group's memory (one of the account's group spaces).
    group_id: Option<i64>,
}

/// Whose memory a request is about: the account's, or one of its groups'.
async fn memory_key_for(state: &Agent, user: &AuthUser, scope: &MemoryScope) -> AppResult<i64> {
    let space = space_for(state, user, scope.group_id).await?;
    Ok(ai::spaces::memory_key(space.map(|s| s.group_id), user.id))
}

/// GET /api/ai/spaces — the spaces of the account's groups (see
/// [`ai::spaces`]).
async fn list_spaces(State(state): State<Agent>, user: AuthUser) -> Json<Value> {
    let spaces: Vec<Value> = ai::spaces::of(&state, user.id)
        .await
        .iter()
        .map(ai::spaces::Space::json)
        .collect();
    Json(json!({ "spaces": spaces }))
}

/// GET /api/ai/memory?groupId= — the account's own memory (see
/// [`ai::memory`]), or one of its groups'.
async fn get_memory(
    State(state): State<Agent>,
    user: AuthUser,
    Query(scope): Query<MemoryScope>,
) -> AppResult<Json<Value>> {
    let key = memory_key_for(&state, &user, &scope).await?;
    Ok(Json(memory_view(&state, key).await?))
}

#[derive(Deserialize)]
struct MemoryBody {
    kind: Option<String>,
    content: String,
}

fn memory_kind(raw: Option<&str>) -> AppResult<Option<ai::memory::Kind>> {
    match raw.map(str::trim).filter(|r| !r.is_empty()) {
        None => Ok(None),
        Some(raw) => ai::memory::Kind::parse(raw)
            .map(Some)
            .ok_or_else(|| AppError::bad_request("kind is \"about\" or \"note\"")),
    }
}

/// POST /api/ai/memory — the account adds a memory itself.
async fn add_memory(
    State(state): State<Agent>,
    user: AuthUser,
    Query(scope): Query<MemoryScope>,
    Json(body): Json<MemoryBody>,
) -> AppResult<Json<Value>> {
    let key = memory_key_for(&state, &user, &scope).await?;
    let kind = memory_kind(body.kind.as_deref())?.unwrap_or(ai::memory::Kind::Note);
    let memory = ai::memory::add(&state.db, key, kind, &body.content, None).await?;
    Ok(Json(json!({ "memory": memory })))
}

/// PUT /api/ai/memory/{id} — rewrite one of the account's memories.
async fn update_memory(
    State(state): State<Agent>,
    user: AuthUser,
    Path(id): Path<i64>,
    Query(scope): Query<MemoryScope>,
    Json(body): Json<MemoryBody>,
) -> AppResult<Json<Value>> {
    let key = memory_key_for(&state, &user, &scope).await?;
    let kind = memory_kind(body.kind.as_deref())?;
    let memory = ai::memory::replace(&state.db, key, id, &body.content, kind).await?;
    Ok(Json(json!({ "memory": memory })))
}

/// DELETE /api/ai/memory/{id} — forget one memory.
async fn delete_memory(
    State(state): State<Agent>,
    user: AuthUser,
    Path(id): Path<i64>,
    Query(scope): Query<MemoryScope>,
) -> AppResult<Json<Value>> {
    let key = memory_key_for(&state, &user, &scope).await?;
    ai::memory::remove(&state.db, key, id).await?;
    Ok(Json(json!({ "ok": true })))
}

/// DELETE /api/ai/memory — forget every memory of the account.
async fn forget_memory(
    State(state): State<Agent>,
    user: AuthUser,
    Query(scope): Query<MemoryScope>,
) -> AppResult<Json<Value>> {
    let key = memory_key_for(&state, &user, &scope).await?;
    let forgotten = ai::memory::forget_all(&state.db, key).await?;
    Ok(Json(json!({ "forgotten": forgotten })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MemorySettings {
    remember: Option<bool>,
    search_chats: Option<bool>,
}

/// PUT /api/ai/memory/settings — whether the agent remembers between the
/// account's chats, and looks up its earlier chats.
async fn put_memory_settings(
    State(state): State<Agent>,
    user: AuthUser,
    Query(scope): Query<MemoryScope>,
    Json(body): Json<MemorySettings>,
) -> AppResult<Json<Value>> {
    let key = memory_key_for(&state, &user, &scope).await?;
    let prefs = ai::memory::set_prefs(&state.db, key, body.remember, body.search_chats).await?;
    Ok(Json(json!(prefs)))
}

/// What the GitHub page shows an account: whether sign-in is set up (and
/// for administrators its Client ID), who they are on GitHub, and whether
/// their commands get the sign-in too.
async fn github_view(state: &Agent, user: &AuthUser) -> Value {
    let client_id = ai::github::client_id(&state.db).await;
    json!({
        "configured": client_id.is_some(),
        "clientId": if user.is_admin() { client_id } else { None },
        "scopes": ai::github::SCOPES,
        "connection": ai::github::connection(&state.db, user.id).await,
        "commands": user.is_admin() && state.host.passes_env(),
    })
}

/// GET /api/ai/github — the account's GitHub connection.
async fn get_github(State(state): State<Agent>, user: AuthUser) -> Json<Value> {
    Json(github_view(&state, &user).await)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GithubClientId {
    client_id: String,
}

/// PUT /api/ai/github/client-id — the GitHub OAuth App every account signs
/// in with ("" turns GitHub sign-in off; connected accounts stay).
async fn put_github_client_id(
    State(state): State<Agent>,
    admin: AdminUser,
    ip: ClientIp,
    Json(body): Json<GithubClientId>,
) -> AppResult<Json<Value>> {
    ai::github::set_client_id(&state.db, &body.client_id).await?;
    audit_admin(
        &state,
        &admin.0,
        &ip,
        "ai.github.client_id.update",
        "ai_settings",
        "githubClientId",
        body.client_id.trim(),
    )
    .await;
    Ok(Json(github_view(&state, &admin.0).await))
}

/// POST /api/ai/github/connect — a code to type on github.com.
async fn connect_github(State(state): State<Agent>, user: AuthUser) -> AppResult<Json<Value>> {
    let client_id = ai::github::client_id(&state.db).await.ok_or_else(|| {
        AppError::bad_request(
            "GitHub sign-in is not set up yet: an administrator enters the OAuth App's Client ID in RAST AI Settings → GitHub",
        )
    })?;
    ai::github::load_bases(&state.db).await;
    let user_id = user.id;
    let started = tokio::task::spawn_blocking(move || ai::github::start(user_id, &client_id))
        .await
        .map_err(|e| AppError::internal(format!("GitHub sign-in failed: {e}")))?
        .map_err(AppError::bad_request)?;
    Ok(Json(json!(started)))
}

#[derive(Deserialize)]
struct GithubPoll {
    state: String,
}

/// POST /api/ai/github/connect/poll — whether the code was approved; once
/// it is, the account's GitHub sign-in is kept.
async fn poll_github(
    State(state): State<Agent>,
    user: AuthUser,
    ip: ClientIp,
    Json(body): Json<GithubPoll>,
) -> AppResult<Json<Value>> {
    ai::github::load_bases(&state.db).await;
    let user_id = user.id;
    let polled = tokio::task::spawn_blocking(
        move || -> Result<Option<(String, ai::github::Profile)>, String> {
            match ai::github::poll(user_id, &body.state)? {
                ai::github::Polled::Waiting => Ok(None),
                ai::github::Polled::Token(token) => {
                    let profile = ai::github::profile(&token)?;
                    Ok(Some((token, profile)))
                }
            }
        },
    )
    .await
    .map_err(|e| AppError::internal(format!("GitHub sign-in failed: {e}")))?
    .map_err(AppError::bad_request)?;
    let Some((token, profile)) = polled else {
        return Ok(Json(json!({"status": "waiting"})));
    };
    ai::github::save(
        &state.db,
        &state.secrets,
        user.id,
        &token,
        &profile,
        now_ms(),
    )
    .await?;
    audit_admin(
        &state,
        &user,
        &ip,
        "ai.github.connect",
        "ai_github",
        &user.id.to_string(),
        &profile.login,
    )
    .await;
    Ok(Json(
        json!({"status": "connected", "github": github_view(&state, &user).await}),
    ))
}

/// POST /api/ai/github/connect/cancel — stop waiting for a code.
async fn cancel_github(user: AuthUser, Json(body): Json<GithubPoll>) -> Json<Value> {
    ai::github::cancel(user.id, &body.state);
    Json(json!({"cancelled": true}))
}

/// DELETE /api/ai/github — forget the account's GitHub sign-in (the token
/// stays valid on GitHub until the person revokes it there).
async fn disconnect_github(
    State(state): State<Agent>,
    user: AuthUser,
    ip: ClientIp,
) -> AppResult<Json<Value>> {
    let login = ai::github::connection(&state.db, user.id)
        .await
        .map(|c| c.login)
        .unwrap_or_default();
    if ai::github::disconnect(&state.db, user.id).await? {
        audit_admin(
            &state,
            &user,
            &ip,
            "ai.github.disconnect",
            "ai_github",
            &user.id.to_string(),
            &login,
        )
        .await;
    }
    Ok(Json(github_view(&state, &user).await))
}

/// PUT /api/ai/suggest-next — whether finished replies suggest what to
/// ask next (a short request of their own, see [`ai::next`]).
async fn put_suggest_next(
    State(state): State<Agent>,
    admin: AdminUser,
    ip: ClientIp,
    Json(body): Json<ServerAccess>,
) -> AppResult<Json<Value>> {
    ai::next::set_enabled(&state.db, body.enabled).await?;
    audit_admin(
        &state,
        &admin.0,
        &ip,
        "ai.suggest_next.update",
        "ai_settings",
        "suggestNext",
        if body.enabled { "on" } else { "off" },
    )
    .await;
    config_changed(&state, "suggestNext");
    Ok(Json(json!({ "suggestNext": body.enabled })))
}

const SEARCH_KINDS: [&str; 4] = ["", "brave", "tavily", "searxng"];

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SearchBody {
    /// `brave`, `tavily`, `searxng`, or `""` for none.
    kind: String,
    #[serde(default)]
    url: String,
    /// New key (absent or empty: keep the current one).
    api_key: Option<String>,
    #[serde(default)]
    remove_key: bool,
}

/// GET /api/ai/search — the web search service agents use.
async fn get_search(State(state): State<Agent>, admin: AdminUser) -> AppResult<Json<Value>> {
    let _ = admin;
    Ok(Json(
        json!({ "search": tools::search_config(&state.db).await.public_json(&state.secrets) }),
    ))
}

/// PUT /api/ai/search
async fn put_search(
    State(state): State<Agent>,
    admin: AdminUser,
    ip: ClientIp,
    Json(body): Json<SearchBody>,
) -> AppResult<Json<Value>> {
    if !SEARCH_KINDS.contains(&body.kind.as_str()) {
        return Err(AppError::bad_request("pick Brave, Tavily or SearXNG"));
    }
    let current = tools::search_config(&state.db).await;
    let mut config = tools::SearchConfig {
        kind: body.kind.clone(),
        url: String::new(),
        key: if body.kind == current.kind {
            current.key
        } else {
            String::new()
        },
    };
    match body.kind.as_str() {
        "" => config.key.clear(),
        "searxng" => {
            let url = body.url.trim().trim_end_matches('/').to_string();
            if !ai::valid_base_url(&url) {
                return Err(AppError::bad_request(
                    "enter the SearXNG address, like http://127.0.0.1:8888",
                ));
            }
            config.url = url;
            config.key.clear();
        }
        _ => {
            if let Some(key) = body
                .api_key
                .as_deref()
                .map(str::trim)
                .filter(|k| !k.is_empty())
            {
                if key.len() > 500 {
                    return Err(AppError::bad_request("that is not an API key"));
                }
                config.key = ai::seal_key(&state.secrets, key)?;
            } else if body.remove_key {
                config.key.clear();
            }
            if config.key.is_empty() {
                return Err(AppError::bad_request("enter the service's API key"));
            }
        }
    }
    tools::save_search_config(&state.db, &config).await?;
    audit_admin(
        &state,
        &admin.0,
        &ip,
        "ai.search.update",
        "ai_search",
        "search",
        if config.kind.is_empty() {
            "none"
        } else {
            &config.kind
        },
    )
    .await;
    config_changed(&state, "search");
    Ok(Json(
        json!({ "search": config.public_json(&state.secrets) }),
    ))
}

/// POST /api/ai/search/test — one search with the saved service.
async fn test_search(State(state): State<Agent>, admin: AdminUser) -> AppResult<Json<Value>> {
    let _ = admin;
    let config = tools::search_config(&state.db).await;
    if !config.is_configured() {
        return Err(AppError::bad_request("connect a search service first"));
    }
    let key = config.key(&state.secrets);
    let hits = tokio::task::spawn_blocking(move || {
        tools::web_search(&config, key.as_deref(), "RAST self-hosted server")
    })
    .await
    .map_err(|e| AppError::Unavailable(e.to_string()))?
    .map_err(AppError::bad_request)?;
    Ok(Json(json!({
        "results": hits.len(),
        "first": hits.first().map(|h| json!({"title": h.title, "url": h.url})),
    })))
}

/// GET /api/ai/admin/conversations — every account's, newest first.
async fn admin_conversations(
    State(state): State<Agent>,
    admin: AdminUser,
    Query(query): Query<ListQuery>,
) -> AppResult<Json<Value>> {
    let _ = admin;
    let limit = query.limit.unwrap_or(200).clamp(1, 500);
    let text = query.q.as_deref().unwrap_or("").trim().to_lowercase();
    let pattern = format!("%{text}%");
    // Accounts RAST knows (a removed account's chats stay out), and those
    // whose name matches the search.
    let accounts = state.host.accounts().await?;
    let names: std::collections::HashMap<i64, String> = accounts
        .iter()
        .map(|a| (a.id, a.username.clone()))
        .collect();
    let known: Vec<i64> = accounts.iter().map(|a| a.id).collect();
    let matching: Vec<i64> = accounts
        .iter()
        .filter(|a| a.username.to_lowercase().contains(&text))
        .map(|a| a.id)
        .collect();
    let rows = sqlx::query(
        "SELECT c.*,
                (SELECT COUNT(*) FROM ai_messages m WHERE m.conversation_id = c.id) AS message_count,
                (SELECT status FROM ai_messages m WHERE m.conversation_id = c.id
                 ORDER BY m.id DESC LIMIT 1) AS last_status
         FROM ai_conversations c
         WHERE c.user_id IN (SELECT value FROM json_each(?))
           AND (? IS NULL OR c.user_id = ?)
           AND (c.title LIKE ? OR c.user_id IN (SELECT value FROM json_each(?)))
         ORDER BY c.updated_at DESC LIMIT ?",
    )
    .bind(json!(known).to_string())
    .bind(query.user_id)
    .bind(query.user_id)
    .bind(&pattern)
    .bind(json!(matching).to_string())
    .bind(limit)
    .fetch_all(&state.db)
    .await?;
    let items: Vec<Value> = rows
        .iter()
        .map(|row| {
            let conversation = ai::conversation_from_row(row);
            let owner = names.get(&conversation.user_id).map(String::as_str);
            let mut value = conversation.json(owner, state.ai.running(&conversation.id));
            value["messageCount"] = json!(row.get::<i64, _>("message_count"));
            value
        })
        .collect();
    Ok(Json(json!({ "items": items })))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ProviderBody {
    kind: Option<String>,
    name: String,
    #[serde(default)]
    base_url: String,
    /// New key (absent or empty: keep the current one).
    api_key: Option<String>,
    #[serde(default)]
    remove_key: bool,
    #[serde(default)]
    models: Vec<String>,
    /// Prices an administrator set, per model (absent: keep the current ones).
    prices: Option<provider::Prices>,
    /// What the provider's model list gave when its models were loaded
    /// (absent: keep the current ones).
    list_prices: Option<provider::Prices>,
    #[serde(default = "yes")]
    enabled: bool,
    /// How the accounts take turns (absent: keep it).
    rotation: Option<ai::accounts::Rotation>,
}

fn yes() -> bool {
    true
}

fn price_error() -> AppError {
    AppError::bad_request(format!(
        "prices are in USD per million tokens, from 0 to {}",
        ai::MAX_PRICE
    ))
}

/// Prices for the provider's models only, each within reason.
fn checked_prices(prices: &provider::Prices, models: &[String]) -> AppResult<provider::Prices> {
    let mut out = provider::Prices::new();
    for (model, price) in prices {
        if !models.contains(model) {
            continue;
        }
        if !price.valid() {
            return Err(price_error());
        }
        out.insert(model.clone(), price.clone());
    }
    Ok(out)
}

/// A model list's prices (every model it lists, not only those offered),
/// each within reason.
fn checked_list_prices(prices: &provider::Prices) -> AppResult<provider::Prices> {
    if prices.len() > 4 * ai::MAX_MODELS {
        return Err(AppError::bad_request("too many prices"));
    }
    if prices.iter().any(|(model, price)| {
        model.is_empty() || model.len() > ai::MAX_MODEL_NAME || !price.valid()
    }) {
        return Err(price_error());
    }
    Ok(prices.clone())
}

fn checked_base_url(raw: &str) -> AppResult<String> {
    let url = raw.trim().trim_end_matches('/').to_string();
    if !url.is_empty() && !ai::valid_base_url(&url) {
        return Err(AppError::bad_request(
            "the base URL must start with https:// or http://",
        ));
    }
    Ok(url)
}

fn checked_key(raw: Option<&str>) -> AppResult<Option<String>> {
    match raw.map(str::trim).filter(|k| !k.is_empty()) {
        Some(key) if key.len() > 4096 || key.chars().any(|c| c.is_control() || c == ' ') => {
            Err(AppError::bad_request("that does not look like an API key"))
        }
        other => Ok(other.map(str::to_string)),
    }
}

/// POST /api/ai/providers
async fn create_provider(
    State(state): State<Agent>,
    admin: AdminUser,
    ip: ClientIp,
    Json(body): Json<ProviderBody>,
) -> AppResult<Json<Value>> {
    let kind = body
        .kind
        .as_deref()
        .and_then(Kind::parse)
        .ok_or_else(|| AppError::bad_request("pick the kind of provider"))?;
    if kind.signs_in() {
        return Err(AppError::bad_request(format!(
            "{} is added by signing in, not with a key",
            kind.label()
        )));
    }
    let name = required(&body.name, "the name", ai::MAX_NAME)?;
    let base_url = checked_base_url(&body.base_url)?;
    if base_url.is_empty() && kind.default_base_url().is_empty() {
        return Err(AppError::bad_request(
            "a custom provider needs its base URL",
        ));
    }
    let key = checked_key(body.api_key.as_deref())?;
    let models = models_list(&body.models)?;
    let prices = checked_prices(&body.prices.clone().unwrap_or_default(), &models)?;
    let list_prices = body
        .list_prices
        .as_ref()
        .map(checked_list_prices)
        .transpose()?;
    let id = ai::new_id();
    let now = now_ms();
    sqlx::query(
        "INSERT INTO ai_providers (id, kind, name, base_url, api_key, models, prices, list_prices,
             prices_checked_at, enabled, created_at, updated_at, rotation)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&id)
    .bind(kind.as_str())
    .bind(&name)
    .bind(&base_url)
    .bind(ai::seal_key(&state.secrets, key.as_deref().unwrap_or(""))?)
    .bind(serde_json::to_string(&models).unwrap_or_else(|_| "[]".into()))
    .bind(serde_json::to_string(&prices).unwrap_or_else(|_| "{}".into()))
    .bind(
        serde_json::to_string(&list_prices.clone().unwrap_or_default())
            .unwrap_or_else(|_| "{}".into()),
    )
    .bind(list_prices.as_ref().map(|_| now))
    .bind(body.enabled as i64)
    .bind(now)
    .bind(now)
    .bind(ai::accounts::default_rotation(&state.db).await.to_json())
    .execute(&state.db)
    .await?;
    audit_admin(
        &state,
        &admin.0,
        &ip,
        "ai.provider.create",
        "ai_provider",
        &id,
        &name,
    )
    .await;
    config_changed(&state, "providers");
    let provider = ai::provider(&state.db, &id)
        .await?
        .ok_or_else(|| AppError::internal("the provider was not saved"))?;
    Ok(Json(
        json!({ "provider": provider_json(&state, &provider).await? }),
    ))
}

/// PUT /api/ai/providers/{id}
async fn update_provider(
    State(state): State<Agent>,
    admin: AdminUser,
    ip: ClientIp,
    Path(id): Path<String>,
    Json(body): Json<ProviderBody>,
) -> AppResult<Json<Value>> {
    let existing = ai::provider(&state.db, &id)
        .await?
        .ok_or(AppError::NotFound("provider not found"))?;
    if existing.pool_id.is_some() {
        return Err(AppError::bad_request(
            "that is an account of another provider; change it under the provider's accounts",
        ));
    }
    let rotation = match body.rotation {
        Some(rotation) if !rotation.valid() => {
            return Err(AppError::bad_request(format!(
                "replies in a row per account go from 1 to {}",
                ai::accounts::MAX_STICKY
            )))
        }
        Some(rotation) => rotation,
        None => existing.rotation,
    };
    if body
        .kind
        .as_deref()
        .is_some_and(|k| k != existing.kind.as_str())
    {
        return Err(AppError::bad_request(
            "a provider's kind cannot change; add a new one",
        ));
    }
    let name = required(&body.name, "the name", ai::MAX_NAME)?;
    let base_url = checked_base_url(&body.base_url)?;
    if base_url.is_empty() && existing.kind.default_base_url().is_empty() {
        return Err(AppError::bad_request(
            "a custom provider needs its base URL",
        ));
    }
    if existing.kind.signs_in()
        && (!base_url.is_empty() || body.api_key.as_deref().is_some_and(|k| !k.is_empty()))
    {
        return Err(AppError::bad_request(format!(
            "{} keeps its own address and signs in instead of using a key",
            existing.kind.label()
        )));
    }
    let models = models_list(&body.models)?;
    let prices = checked_prices(body.prices.as_ref().unwrap_or(&existing.prices), &models)?;
    let list_prices = body
        .list_prices
        .as_ref()
        .map(checked_list_prices)
        .transpose()?;
    let key = checked_key(body.api_key.as_deref())?;
    let sealed = match (&key, body.remove_key) {
        (Some(key), _) => ai::seal_key(&state.secrets, key)?,
        (None, true) => String::new(),
        (None, false) => existing.sealed_key().to_string(),
    };
    let now = now_ms();
    sqlx::query(
        "UPDATE ai_providers SET name = ?, base_url = ?, models = ?, prices = ?, enabled = ?, api_key = ?,
             list_prices = COALESCE(?, list_prices),
             prices_checked_at = CASE WHEN ? IS NULL THEN prices_checked_at ELSE ? END,
             rotation = ?, updated_at = ? WHERE id = ?",
    )
    .bind(&name)
    .bind(&base_url)
    .bind(serde_json::to_string(&models).unwrap_or_else(|_| "[]".into()))
    .bind(serde_json::to_string(&prices).unwrap_or_else(|_| "{}".into()))
    .bind(body.enabled as i64)
    .bind(&sealed)
    .bind(list_prices.as_ref().map(|p| serde_json::to_string(p).unwrap_or_else(|_| "{}".into())))
    .bind(list_prices.as_ref().map(|_| now))
    .bind(now)
    .bind(serde_json::to_string(&rotation).unwrap_or_else(|_| "{}".into()))
    .bind(now)
    .bind(&id)
    .execute(&state.db)
    .await?;
    audit_admin(
        &state,
        &admin.0,
        &ip,
        "ai.provider.update",
        "ai_provider",
        &id,
        &name,
    )
    .await;
    config_changed(&state, "providers");
    let provider = ai::provider(&state.db, &id)
        .await?
        .ok_or(AppError::NotFound("provider not found"))?;
    Ok(Json(
        json!({ "provider": provider_json(&state, &provider).await? }),
    ))
}

/// DELETE /api/ai/providers/{id} (agents and conversations using it keep
/// their messages and need another model). Its accounts go with it.
async fn delete_provider(
    State(state): State<Agent>,
    admin: AdminUser,
    ip: ClientIp,
    Path(id): Path<String>,
) -> AppResult<Json<Value>> {
    let existing = ai::provider(&state.db, &id)
        .await?
        .ok_or(AppError::NotFound("provider not found"))?;
    sqlx::query("DELETE FROM ai_providers WHERE id = ? OR pool_id = ?")
        .bind(&id)
        .bind(&id)
        .execute(&state.db)
        .await?;
    audit_admin(
        &state,
        &admin.0,
        &ip,
        "ai.provider.delete",
        "ai_provider",
        &id,
        &existing.name,
    )
    .await;
    config_changed(&state, "providers");
    Ok(Json(json!({ "deleted": true })))
}

/// GET /api/ai/prices — every provider's models with their prices and
/// where each comes from, and the built-in list.
async fn get_prices(State(state): State<Agent>, admin: AdminUser) -> AppResult<Json<Value>> {
    let _ = admin;
    Ok(Json(ai::prices::listing(&ai::providers(&state.db).await?)))
}

/// POST /api/ai/prices/refresh — ask every provider in use (not local)
/// for its list prices now.
async fn refresh_prices(
    State(state): State<Agent>,
    admin: AdminUser,
    ip: ClientIp,
) -> AppResult<Json<Value>> {
    let mut results = Vec::new();
    for p in ai::providers(&state.db)
        .await?
        .iter()
        .filter(|p| ai::prices_refreshable(p))
    {
        results.push(
            match ai::refresh_list_prices(&state.db, &state.secrets, p).await {
                Ok(priced) => json!({ "id": p.id, "name": p.name, "priced": priced }),
                Err(error) => json!({ "id": p.id, "name": p.name, "error": error }),
            },
        );
    }
    audit_admin(
        &state,
        &admin.0,
        &ip,
        "ai.prices.refresh",
        "ai_prices",
        "",
        "",
    )
    .await;
    config_changed(&state, "providers");
    let mut listing = ai::prices::listing(&ai::providers(&state.db).await?);
    listing["results"] = json!(results);
    Ok(Json(listing))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ModelPriceBody {
    model: String,
    /// null: use the provider's list or the built-in price again.
    price: Option<provider::Price>,
}

/// PUT /api/ai/providers/{id}/prices — set one model's price on a provider.
async fn put_model_price(
    State(state): State<Agent>,
    admin: AdminUser,
    ip: ClientIp,
    Path(id): Path<String>,
    Json(body): Json<ModelPriceBody>,
) -> AppResult<Json<Value>> {
    let existing = ai::provider(&state.db, &id)
        .await?
        .ok_or(AppError::NotFound("provider not found"))?;
    if !existing.models.contains(&body.model) {
        return Err(AppError::bad_request(
            "the provider does not offer that model",
        ));
    }
    let mut prices = existing.prices.clone();
    match body.price {
        Some(price) if !price.valid() => return Err(price_error()),
        Some(price) => {
            prices.insert(body.model.clone(), price);
        }
        None => {
            prices.remove(&body.model);
        }
    }
    sqlx::query("UPDATE ai_providers SET prices = ?, updated_at = ? WHERE id = ?")
        .bind(serde_json::to_string(&prices).unwrap_or_else(|_| "{}".into()))
        .bind(now_ms())
        .bind(&id)
        .execute(&state.db)
        .await?;
    audit_admin(
        &state,
        &admin.0,
        &ip,
        "ai.provider.price",
        "ai_provider",
        &id,
        &format!("{}: {}", existing.name, body.model),
    )
    .await;
    config_changed(&state, "providers");
    Ok(Json(ai::prices::listing(&ai::providers(&state.db).await?)))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ProbeBody {
    provider_id: Option<String>,
    kind: Option<String>,
    base_url: Option<String>,
    api_key: Option<String>,
}

/// POST /api/ai/providers/models — test a provider (saved or being added)
/// and list its models.
async fn probe_models(
    State(state): State<Agent>,
    admin: AdminUser,
    Json(body): Json<ProbeBody>,
) -> AppResult<Json<Value>> {
    let _ = admin;
    let saved = match body.provider_id.as_deref() {
        Some(id) => Some(
            ai::provider(&state.db, id)
                .await?
                .ok_or(AppError::NotFound("provider not found"))?,
        ),
        None => None,
    };
    let kind = match (&saved, body.kind.as_deref()) {
        (Some(p), _) => p.kind,
        (None, Some(kind)) => {
            Kind::parse(kind).ok_or_else(|| AppError::bad_request("unknown provider kind"))?
        }
        (None, None) => return Err(AppError::bad_request("pick the kind of provider")),
    };
    if kind.signs_in() {
        let saved = saved.ok_or_else(|| AppError::bad_request("sign in first"))?;
        let (token, account) = ai::signed_in_token(&state.db, &state.secrets, &saved).await?;
        let base_url = saved.effective_base_url();
        let list = tokio::task::spawn_blocking(move || {
            provider::list_plan_models(kind, &base_url, &token, &account)
        })
        .await
        .map_err(|e| AppError::internal(format!("model list failed: {e}")))?
        .map_err(AppError::bad_request)?;
        // "built-in": the plan's own catalog could not be used; `note` says why.
        return Ok(Json(json!({
            "models": list.models,
            "prices": {},
            "source": if list.fallback_reason.is_some() { "built-in" } else { "live" },
            "note": list.fallback_reason,
        })));
    }
    let base_url = match body.base_url.as_deref().map(checked_base_url).transpose()? {
        Some(url) if !url.is_empty() => url,
        _ => match &saved {
            Some(p) => p.effective_base_url(),
            None => kind.default_base_url().to_string(),
        },
    };
    let key = match checked_key(body.api_key.as_deref())? {
        Some(key) => Some(key),
        None => match &saved {
            Some(p) => p.api_key(&state.secrets)?,
            None => None,
        },
    };
    let list =
        tokio::task::spawn_blocking(move || provider::list_models(kind, &base_url, key.as_deref()))
            .await
            .map_err(|e| AppError::internal(format!("model list failed: {e}")))?
            .map_err(AppError::bad_request)?;
    Ok(Json(
        json!({ "models": list.models, "prices": list.prices }),
    ))
}

// ------------------------------------------------------------- plan sign-in

/// What the settings page shows about a plan while signing in.
fn sign_in_meta(plan: ai::signin::Plan) -> Value {
    json!({
        "label": plan.label(),
        "site": plan.site(),
        "callbackHint": plan.callback_hint(),
        "risk": plan.risk_note(),
    })
}

fn flow_name(plan: ai::signin::Plan) -> &'static str {
    match plan.flow() {
        ai::signin::Flow::Browser => "browser",
        ai::signin::Flow::Device => "device",
    }
}

/// Store a finished sign-in: tokens sealed, the provider owned by the account
/// that signed in, with the models the plan offers (when they can be read).
/// Shared by every plan flow (browser paste, device poll, Claude Code import).
#[allow(clippy::too_many_arguments)] // where it goes: again, or into a provider
async fn store_signed_in(
    state: &Agent,
    user: &AuthUser,
    ip: &ClientIp,
    plan: ai::signin::Plan,
    provider_id: Option<&str>,
    add_to: Option<&str>,
    name: &str,
    credentials: ai::signin::Credentials,
) -> AppResult<(ai::Provider, Option<Vec<String>>)> {
    let kind = plan.kind();
    // Adding an account the provider already has signs that one in again.
    let mut provider_id = provider_id.map(str::to_string);
    if let (None, Some(first_id)) = (&provider_id, add_to) {
        if let Some(first) = ai::provider(&state.db, first_id).await? {
            for account in ai::accounts::of(&state.db, &first).await? {
                let same = account
                    .credentials(&state.secrets)
                    .ok()
                    .flatten()
                    .is_some_and(|c| !c.email.is_empty() && c.email == credentials.email);
                if same {
                    provider_id = Some(account.id.clone());
                    break;
                }
            }
        }
    }
    let provider_id = provider_id.as_deref();
    // The models the plan offers (the sign-in stands even when this fails).
    let offered = {
        let (base_url, token, account) = (
            kind.default_base_url().to_string(),
            credentials.access_token.clone(),
            credentials.account_id.clone(),
        );
        tokio::task::spawn_blocking(move || {
            provider::list_plan_models(kind, &base_url, &token, &account)
        })
        .await
        .ok()
        .and_then(Result::ok)
        .map(|list| list.models)
        .filter(|models| !models.is_empty())
    };
    let sealed = ai::seal_credentials(&state.secrets, &credentials)?;
    let now = now_ms();
    let id = match provider_id {
        Some(id) => {
            let existing = ai::provider(&state.db, id)
                .await?
                .ok_or(AppError::NotFound("provider not found"))?;
            if existing.kind != kind {
                return Err(AppError::bad_request("that provider is of another kind"));
            }
            // Signing in again re-reads the plan's catalog: the models the
            // account can use may have changed, and an older sign-in could
            // have stored only the built-in fallback list.
            let models = offered.clone().unwrap_or_else(|| existing.models.clone());
            sqlx::query(
                "UPDATE ai_providers SET sign_in = ?, owner_id = ?, models = ?, updated_at = ? WHERE id = ?",
            )
            .bind(&sealed)
            .bind(user.id)
            .bind(serde_json::to_string(&models).unwrap_or_else(|_| "[]".into()))
            .bind(now)
            .bind(id)
            .execute(&state.db)
            .await?;
            id.to_string()
        }
        None => {
            let id = ai::new_id();
            let position = match add_to {
                Some(first) => next_position(state, first).await?,
                None => 0,
            };
            sqlx::query(
                "INSERT INTO ai_providers (id, kind, name, base_url, api_key, models, prices, list_prices,
                     enabled, created_at, updated_at, owner_id, sign_in, pool_id, position, rotation)
                 VALUES (?, ?, ?, '', '', ?, '{}', '{}', 1, ?, ?, ?, ?, ?, ?, ?)",
            )
            .bind(&id)
            .bind(kind.as_str())
            .bind(name)
            .bind(
                serde_json::to_string(&offered.clone().unwrap_or_default())
                    .unwrap_or_else(|_| "[]".into()),
            )
            .bind(now)
            .bind(now)
            .bind(user.id)
            .bind(&sealed)
            .bind(add_to)
            .bind(position)
            .bind(ai::accounts::default_rotation(&state.db).await.to_json())
            .execute(&state.db)
            .await?;
            id
        }
    };
    audit_admin(
        state,
        user,
        ip,
        "ai.provider.sign_in",
        "ai_provider",
        &id,
        name,
    )
    .await;
    config_changed(state, "providers");
    let provider = ai::provider(&state.db, &id)
        .await?
        .ok_or(AppError::NotFound("provider not found"))?;
    Ok((provider, offered))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SignInStart {
    kind: String,
    /// Sign in again to this provider (else a new one is added).
    provider_id: Option<String>,
    /// Add the account to this provider (one provider, several accounts).
    add_to: Option<String>,
    #[serde(default)]
    name: String,
}

/// Sign-ins started to add an account to a provider: sign-in state →
/// (provider id, when started).
type AddTo = std::collections::HashMap<String, (String, i64)>;
static ADD_TO: std::sync::LazyLock<std::sync::Mutex<AddTo>> =
    std::sync::LazyLock::new(Default::default);

fn remember_add_to(state: &str, provider_id: &str) {
    let now = now_ms();
    let mut map = ADD_TO.lock().unwrap_or_else(|e| e.into_inner());
    map.retain(|_, (_, at)| now - *at < 60 * 60 * 1000);
    map.insert(state.to_string(), (provider_id.to_string(), now));
}

fn take_add_to(state: &str) -> Option<String> {
    ADD_TO
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(state)
        .map(|(id, _)| id)
}

/// POST /api/ai/providers/sign-in — start signing in to a plan: a page to
/// open (browser flows) or a code to enter (device flows); see
/// [`ai::signin`].
async fn start_sign_in(
    State(state): State<Agent>,
    admin: AdminUser,
    Json(body): Json<SignInStart>,
) -> AppResult<Json<Value>> {
    let kind = Kind::parse(&body.kind)
        .filter(|k| k.signs_in())
        .ok_or_else(|| AppError::bad_request("that provider does not sign in"))?;
    let plan = kind
        .plan()
        .ok_or_else(|| AppError::bad_request("that provider does not sign in"))?;
    for id in body.provider_id.iter().chain(body.add_to.iter()) {
        let existing = ai::provider(&state.db, id)
            .await?
            .ok_or(AppError::NotFound("provider not found"))?;
        if existing.kind != kind {
            return Err(AppError::bad_request("that provider is of another kind"));
        }
    }
    if let Some(id) = &body.add_to {
        let first = ai::provider(&state.db, id)
            .await?
            .ok_or(AppError::NotFound("provider not found"))?;
        if first.pool_id.is_some() {
            return Err(AppError::bad_request("add accounts to the provider itself"));
        }
        // A plan is one person's: its accounts are its owner's.
        if first.owner_id.is_some_and(|owner| owner != admin.0.id) {
            return Err(AppError::bad_request(
                "only the person who signed in to this provider adds accounts to it",
            ));
        }
        if ai::accounts::of(&state.db, &first).await?.len() >= ai::accounts::MAX_ACCOUNTS {
            return Err(AppError::bad_request(format!(
                "a provider has at most {} accounts",
                ai::accounts::MAX_ACCOUNTS
            )));
        }
    }
    let name = if body.name.trim().is_empty() {
        kind.label().to_string()
    } else {
        required(&body.name, "the name", ai::MAX_NAME)?
    };
    let (user_id, provider_id) = (admin.0.id, body.provider_id.clone());
    let started = tokio::task::spawn_blocking(move || {
        ai::signin::start(plan, user_id, provider_id, name, now_ms())
    })
    .await
    .map_err(|e| AppError::internal(format!("sign-in failed: {e}")))?
    .map_err(AppError::bad_request)?;
    let mut out = match started {
        ai::signin::Started::Browser {
            url,
            state,
            redirect_uri,
        } => json!({
            "flow": "browser",
            "url": url,
            "state": state,
            "redirectUri": redirect_uri,
        }),
        ai::signin::Started::Device {
            state,
            user_code,
            verification_uri,
            interval,
            expires_in,
        } => json!({
            "flow": "device",
            "state": state,
            "userCode": user_code,
            "verificationUri": verification_uri,
            "interval": interval,
            "expiresIn": expires_in,
        }),
    };
    if let (Value::Object(fields), Value::Object(meta)) = (&mut out, sign_in_meta(plan)) {
        fields.extend(meta);
    }
    if let (Some(add_to), Some(sign_in_state)) = (&body.add_to, out["state"].as_str()) {
        remember_add_to(sign_in_state, add_to);
    }
    Ok(Json(out))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SignInFinish {
    /// The address the browser ended on after allowing it.
    callback: String,
    /// A new provider's name (absent: the one given when it started).
    #[serde(default)]
    name: Option<String>,
}

/// POST /api/ai/providers/sign-in/finish — the pasted address: trade its
/// code for tokens, then add the provider (or sign it in again) for the
/// account that signed in, with the models its plan offers.
async fn finish_sign_in(
    State(state): State<Agent>,
    admin: AdminUser,
    ip: ClientIp,
    Json(body): Json<SignInFinish>,
) -> AppResult<Json<Value>> {
    if body.callback.len() > 8192 {
        return Err(AppError::bad_request("that address is too long"));
    }
    let callback = ai::signin::parse_callback(&body.callback).map_err(AppError::bad_request)?;
    let mut pending =
        ai::signin::take_pending(&callback.state, admin.0.id).map_err(AppError::bad_request)?;
    let add_to = take_add_to(&callback.state);
    if let Some(name) = body.name.as_ref().filter(|n| !n.trim().is_empty()) {
        pending.name = required(name, "the name", ai::MAX_NAME)?;
    }
    let now = now_ms();
    let code = callback.code.clone();
    let exchange = pending.clone();
    let credentials =
        tokio::task::spawn_blocking(move || ai::signin::finish(&exchange, &code, now))
            .await
            .map_err(|e| AppError::internal(format!("sign-in failed: {e}")))?
            .map_err(AppError::bad_request)?;
    let (provider, offered) = store_signed_in(
        &state,
        &admin.0,
        &ip,
        pending.plan,
        pending.provider_id.as_deref(),
        add_to.as_deref(),
        &pending.name,
        credentials,
    )
    .await?;
    Ok(Json(json!({
        "provider": provider_json(&state, &provider).await?,
        "offered": offered,
    })))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SignInPoll {
    state: String,
}

/// POST /api/ai/providers/sign-in/poll — one device flow's state: waiting,
/// or the provider it added. The page polls this every few seconds.
async fn poll_sign_in(
    State(state): State<Agent>,
    admin: AdminUser,
    ip: ClientIp,
    Json(body): Json<SignInPoll>,
) -> AppResult<Json<Value>> {
    let state_id = body.state;
    let sign_in_state = state_id.clone();
    let user_id = admin.0.id;
    let polled =
        tokio::task::spawn_blocking(move || ai::signin::poll(&state_id, user_id, now_ms()))
            .await
            .map_err(|e| AppError::internal(format!("sign-in failed: {e}")))?
            .map_err(AppError::bad_request)?;
    match polled {
        ai::signin::Poll::Waiting => Ok(Json(json!({"status": "waiting"}))),
        ai::signin::Poll::Failed(message) => Err(AppError::bad_request(message)),
        ai::signin::Poll::Done(signed_in) => {
            let add_to = take_add_to(&sign_in_state);
            let (provider, offered) = store_signed_in(
                &state,
                &admin.0,
                &ip,
                signed_in.plan,
                signed_in.provider_id.as_deref(),
                add_to.as_deref(),
                &signed_in.name,
                signed_in.credentials,
            )
            .await?;
            Ok(Json(json!({
                "status": "done",
                "provider": provider_json(&state, &provider).await?,
                "offered": offered,
            })))
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ClaudeImport {
    /// Sign in again to this provider (else a new one is added).
    provider_id: Option<String>,
    #[serde(default)]
    name: String,
}

/// POST /api/ai/providers/import/claude-code — use the Claude Code login
/// already on the server instead of a browser round trip.
async fn import_claude_code(
    State(state): State<Agent>,
    admin: AdminUser,
    ip: ClientIp,
    Json(body): Json<ClaudeImport>,
) -> AppResult<Json<Value>> {
    let kind = Kind::Claude;
    if let Some(id) = &body.provider_id {
        let existing = ai::provider(&state.db, id)
            .await?
            .ok_or(AppError::NotFound("provider not found"))?;
        if existing.kind != kind {
            return Err(AppError::bad_request("that provider is of another kind"));
        }
    }
    let name = if body.name.trim().is_empty() {
        kind.label().to_string()
    } else {
        required(&body.name, "the name", ai::MAX_NAME)?
    };
    let now = now_ms();
    let credentials = tokio::task::spawn_blocking(move || ai::signin::import_claude_code(now))
        .await
        .map_err(|e| AppError::internal(format!("import failed: {e}")))?
        .map_err(AppError::bad_request)?;
    let (provider, offered) = store_signed_in(
        &state,
        &admin.0,
        &ip,
        ai::signin::Plan::Claude,
        body.provider_id.as_deref(),
        None,
        &name,
        credentials,
    )
    .await?;
    Ok(Json(json!({
        "provider": provider_json(&state, &provider).await?,
        "offered": offered,
    })))
}

/// POST /api/ai/providers/{id}/sign-out — forget a plan's tokens: the
/// provider stays (and its models), but nobody can chat with it until
/// someone signs in again.
async fn sign_out_provider(
    State(state): State<Agent>,
    admin: AdminUser,
    ip: ClientIp,
    Path(id): Path<String>,
) -> AppResult<Json<Value>> {
    let existing = ai::provider(&state.db, &id)
        .await?
        .ok_or(AppError::NotFound("provider not found"))?;
    if !existing.kind.signs_in() {
        return Err(AppError::bad_request("that provider does not sign in"));
    }
    // A provider with other accounts stays its owner's: they still answer.
    let keeps_owner =
        existing.pool_id.is_some() || ai::accounts::of(&state.db, &existing).await?.len() > 1;
    sqlx::query(
        "UPDATE ai_providers SET sign_in = '', owner_id = CASE WHEN ? THEN owner_id END, updated_at = ?
         WHERE id = ?",
    )
    .bind(keeps_owner)
    .bind(now_ms())
    .bind(&id)
    .execute(&state.db)
    .await?;
    audit_admin(
        &state,
        &admin.0,
        &ip,
        "ai.provider.sign_out",
        "ai_provider",
        &id,
        &existing.name,
    )
    .await;
    config_changed(&state, "providers");
    let provider = ai::provider(&state.db, &id)
        .await?
        .ok_or(AppError::NotFound("provider not found"))?;
    Ok(Json(
        json!({"provider": provider_json(&state, &provider).await?}),
    ))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AgentBody {
    name: String,
    #[serde(default)]
    description: String,
    #[serde(default)]
    system_prompt: String,
    provider_id: Option<String>,
    #[serde(default)]
    model: String,
    #[serde(default)]
    skills: Vec<String>,
    /// Tools it may use (absent or `null`: all).
    #[serde(default)]
    tools: Option<Vec<String>>,
    temperature: Option<f64>,
    max_output_tokens: Option<i64>,
    #[serde(default = "yes")]
    enabled: bool,
}

struct CheckedAgent {
    name: String,
    description: String,
    system_prompt: String,
    provider_id: Option<String>,
    model: String,
    skills: Vec<String>,
    tools: Option<String>,
}

async fn check_agent(state: &Agent, body: &AgentBody) -> AppResult<CheckedAgent> {
    let name = required(&body.name, "the name", ai::MAX_NAME)?;
    let description = bounded(
        body.description.trim(),
        "the description",
        ai::MAX_DESCRIPTION,
    )?;
    if body.system_prompt.len() > ai::MAX_PROMPT {
        return Err(AppError::bad_request(format!(
            "the personality is limited to {} KiB",
            ai::MAX_PROMPT / 1024
        )));
    }
    let provider_id = body.provider_id.clone().filter(|id| !id.is_empty());
    if let Some(id) = &provider_id {
        if ai::provider(&state.db, id).await?.is_none() {
            return Err(AppError::bad_request("that provider no longer exists"));
        }
    }
    let model = body.model.trim().to_string();
    if model.len() > ai::MAX_MODEL_NAME {
        return Err(AppError::bad_request("that is not a model name"));
    }
    if body.skills.len() > ai::MAX_AGENT_SKILLS {
        return Err(AppError::bad_request(format!(
            "an agent carries at most {} skills",
            ai::MAX_AGENT_SKILLS
        )));
    }
    let known = ai::skills(&state.db).await?;
    let mut skills: Vec<String> = Vec::new();
    for id in &body.skills {
        if !known.iter().any(|s| &s.id == id) {
            return Err(AppError::bad_request(
                "one of those skills no longer exists",
            ));
        }
        if !skills.contains(id) {
            skills.push(id.clone());
        }
    }
    if let Some(t) = body.temperature {
        if !(0.0..=2.0).contains(&t) {
            return Err(AppError::bad_request("temperature is between 0 and 2"));
        }
    }
    if let Some(max) = body.max_output_tokens {
        if !(1..=1_000_000).contains(&max) {
            return Err(AppError::bad_request(
                "the answer length is between 1 and 1,000,000 tokens",
            ));
        }
    }
    let tools = match &body.tools {
        None => None,
        Some(list) => {
            let mut picked: Vec<&str> = Vec::new();
            for name in list {
                if !tools::is_tool(name) {
                    return Err(AppError::bad_request(format!("there is no tool {name:?}")));
                }
                if !picked.contains(&name.as_str()) {
                    picked.push(name);
                }
            }
            Some(serde_json::to_string(&picked).unwrap_or_else(|_| "[]".into()))
        }
    };
    Ok(CheckedAgent {
        name,
        description,
        system_prompt: body.system_prompt.clone(),
        provider_id,
        model,
        skills,
        tools,
    })
}

/// POST /api/ai/agents
async fn create_agent(
    State(state): State<Agent>,
    admin: AdminUser,
    ip: ClientIp,
    Json(body): Json<AgentBody>,
) -> AppResult<Json<Value>> {
    let agent = check_agent(&state, &body).await?;
    let id = ai::new_id();
    let now = now_ms();
    sqlx::query(
        "INSERT INTO ai_agents (id, name, description, system_prompt, provider_id, model, skills, tools,
                                temperature, max_output_tokens, enabled, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&id)
    .bind(&agent.name)
    .bind(&agent.description)
    .bind(&agent.system_prompt)
    .bind(&agent.provider_id)
    .bind(&agent.model)
    .bind(serde_json::to_string(&agent.skills).unwrap_or_else(|_| "[]".into()))
    .bind(&agent.tools)
    .bind(body.temperature)
    .bind(body.max_output_tokens)
    .bind(body.enabled as i64)
    .bind(now)
    .bind(now)
    .execute(&state.db)
    .await?;
    audit_admin(
        &state,
        &admin.0,
        &ip,
        "ai.agent.create",
        "ai_agent",
        &id,
        &agent.name,
    )
    .await;
    config_changed(&state, "agents");
    Ok(Json(json!({ "agent": ai::agent(&state.db, &id).await? })))
}

/// PUT /api/ai/agents/{id} — administrators: any (a built-in one: on or
/// off only); others: those RAST AI made for them.
async fn update_agent(
    State(state): State<Agent>,
    user: AuthUser,
    ip: ClientIp,
    Path(id): Path<String>,
    Json(body): Json<AgentBody>,
) -> AppResult<Json<Value>> {
    let existing = ai::agent(&state.db, &id)
        .await?
        .ok_or(AppError::NotFound("agent not found"))?;
    if existing.builtin() && user.is_admin() {
        // Its text is RAST AI's: only on/off and its model are the
        // administrator's ("" back to its own tier).
        let provider_id = body.provider_id.clone().filter(|id| !id.is_empty());
        if let Some(pid) = &provider_id {
            if ai::provider(&state.db, pid).await?.is_none() {
                return Err(AppError::bad_request("that provider no longer exists"));
            }
        }
        let model = body.model.trim().to_string();
        if model.len() > ai::MAX_MODEL_NAME {
            return Err(AppError::bad_request("that is not a model name"));
        }
        sqlx::query(
            "UPDATE ai_agents SET enabled = ?, provider_id = ?, model = ?, updated_at = ? WHERE id = ?",
        )
        .bind(body.enabled as i64)
        .bind(&provider_id)
        .bind(&model)
        .bind(now_ms())
        .bind(&id)
        .execute(&state.db)
        .await?;
        audit_admin(
            &state,
            &user,
            &ip,
            "ai.agent.update",
            "ai_agent",
            &id,
            &existing.name,
        )
        .await;
        config_changed(&state, "agents");
        return Ok(Json(json!({ "agent": ai::agent(&state.db, &id).await? })));
    }
    if !ai::library::may_change(&user, &existing.made_by, existing.created_by) {
        return Err(AppError::Forbidden(
            "the account that made it, or an administrator, changes it",
        ));
    }
    let agent = check_agent(&state, &body).await?;
    // A built-in agent's name is for agents administrators make in Settings.
    if existing.made_by != "admin" && ai::library::builtin_name(&agent.name) {
        return Err(AppError::bad_request(ai::library::BUILTIN_NAME_TAKEN));
    }
    sqlx::query(
        "UPDATE ai_agents SET name = ?, description = ?, system_prompt = ?, provider_id = ?, model = ?,
                skills = ?, tools = ?, temperature = ?, max_output_tokens = ?, enabled = ?, updated_at = ?
         WHERE id = ?",
    )
    .bind(&agent.name)
    .bind(&agent.description)
    .bind(&agent.system_prompt)
    .bind(&agent.provider_id)
    .bind(&agent.model)
    .bind(serde_json::to_string(&agent.skills).unwrap_or_else(|_| "[]".into()))
    .bind(&agent.tools)
    .bind(body.temperature)
    .bind(body.max_output_tokens)
    .bind(body.enabled as i64)
    .bind(now_ms())
    .bind(&id)
    .execute(&state.db)
    .await?;
    audit_admin(
        &state,
        &user,
        &ip,
        "ai.agent.update",
        "ai_agent",
        &id,
        &agent.name,
    )
    .await;
    config_changed(&state, "agents");
    Ok(Json(json!({ "agent": ai::agent(&state.db, &id).await? })))
}

/// DELETE /api/ai/agents/{id}
async fn delete_agent(
    State(state): State<Agent>,
    user: AuthUser,
    ip: ClientIp,
    Path(id): Path<String>,
) -> AppResult<Json<Value>> {
    let existing = ai::agent(&state.db, &id)
        .await?
        .ok_or(AppError::NotFound("agent not found"))?;
    if existing.builtin() {
        return Err(AppError::bad_request(
            "a built-in agent stays: turn it off instead",
        ));
    }
    if !ai::library::may_change(&user, &existing.made_by, existing.created_by) {
        return Err(AppError::Forbidden(
            "the account that made it, or an administrator, deletes it",
        ));
    }
    sqlx::query("DELETE FROM ai_agents WHERE id = ?")
        .bind(&id)
        .execute(&state.db)
        .await?;
    audit_admin(
        &state,
        &user,
        &ip,
        "ai.agent.delete",
        "ai_agent",
        &id,
        &existing.name,
    )
    .await;
    config_changed(&state, "agents");
    Ok(Json(json!({ "deleted": true })))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SkillBody {
    name: String,
    #[serde(default)]
    description: String,
    #[serde(default)]
    instructions: String,
    /// Absent: as it is (a new skill: on).
    enabled: Option<bool>,
    model_invocable: Option<bool>,
    user_invocable: Option<bool>,
}

/// POST /api/ai/skills (administrators; RAST AI adds them in chats).
async fn create_skill(
    State(state): State<Agent>,
    admin: AdminUser,
    ip: ClientIp,
    Json(body): Json<SkillBody>,
) -> AppResult<Json<Value>> {
    let fields = ai::library::check_skill(&body.name, &body.description, &body.instructions)?;
    let skill = ai::library::create_skill(&state.db, &fields, None).await?;
    ai::library::set_skill_switches(
        &state.db,
        &skill.id,
        body.enabled.unwrap_or(true),
        body.model_invocable.unwrap_or(true),
        body.user_invocable.unwrap_or(true),
    )
    .await?;
    audit_admin(
        &state,
        &admin.0,
        &ip,
        "ai.skill.create",
        "ai_skill",
        &skill.id,
        &skill.name,
    )
    .await;
    config_changed(&state, "skills");
    Ok(Json(
        json!({ "id": skill.id, "skill": ai::skill(&state.db, &skill.id).await? }),
    ))
}

/// The skill `id`, if `user` may change it (administrators: any; others:
/// those RAST AI made for them).
async fn changeable_skill(state: &Agent, user: &AuthUser, id: &str) -> AppResult<ai::Skill> {
    let skill = ai::skill(&state.db, id)
        .await?
        .ok_or(AppError::NotFound("skill not found"))?;
    if !ai::library::may_change(user, &skill.made_by, skill.created_by) {
        return Err(AppError::Forbidden(
            "the account that made it, or an administrator, changes it",
        ));
    }
    Ok(skill)
}

/// PUT /api/ai/skills/{id}
async fn update_skill(
    State(state): State<Agent>,
    user: AuthUser,
    ip: ClientIp,
    Path(id): Path<String>,
    Json(body): Json<SkillBody>,
) -> AppResult<Json<Value>> {
    let skill = changeable_skill(&state, &user, &id).await?;
    let fields = ai::library::check_skill(&body.name, &body.description, &body.instructions)?;
    ai::library::update_skill(&state.db, &id, &fields).await?;
    ai::library::set_skill_switches(
        &state.db,
        &id,
        body.enabled.unwrap_or(skill.enabled),
        body.model_invocable.unwrap_or(skill.model_invocable),
        body.user_invocable.unwrap_or(skill.user_invocable),
    )
    .await?;
    audit_admin(
        &state,
        &user,
        &ip,
        "ai.skill.update",
        "ai_skill",
        &id,
        &fields.name,
    )
    .await;
    config_changed(&state, "skills");
    Ok(Json(json!({ "skill": ai::skill(&state.db, &id).await? })))
}

/// DELETE /api/ai/skills/{id} (agents stop carrying it).
async fn delete_skill(
    State(state): State<Agent>,
    user: AuthUser,
    ip: ClientIp,
    Path(id): Path<String>,
) -> AppResult<Json<Value>> {
    let skill = changeable_skill(&state, &user, &id).await?;
    ai::library::delete_skill(&state.db, &id).await?;
    audit_admin(
        &state,
        &user,
        &ip,
        "ai.skill.delete",
        "ai_skill",
        &id,
        &skill.name,
    )
    .await;
    config_changed(&state, "skills");
    Ok(Json(json!({ "deleted": true })))
}

/// GET /api/ai/library — every account's agents and skills, who made each
/// and which the account may change (Settings for everyone; administrators
/// also read them in the overview).
async fn library(State(state): State<Agent>, user: AuthUser) -> AppResult<Json<Value>> {
    let agents = ai::agents(&state.db).await?;
    let skills = ai::skills(&state.db).await?;
    let makers = ai::library::makers(
        &state,
        agents
            .iter()
            .map(|a| a.created_by)
            .chain(skills.iter().map(|s| s.created_by)),
    )
    .await;
    let agents: Vec<Value> = agents
        .iter()
        .filter(|a| a.enabled || user.is_admin())
        .map(|a| {
            let mine = ai::library::may_change(&user, &a.made_by, a.created_by);
            let mut item = if mine || a.made_by != "admin" || user.is_admin() {
                serde_json::to_value(a).unwrap_or_default()
            } else {
                a.public_json()
            };
            item["madeBy"] = json!(a.made_by);
            item["enabled"] = json!(a.enabled);
            item["maker"] = json!(makers.name(&a.made_by, a.created_by));
            item["mine"] = json!(mine);
            item
        })
        .collect();
    let skills: Vec<Value> = skills
        .iter()
        .filter(|s| s.enabled || user.is_admin())
        .map(|s| {
            let mut item = serde_json::to_value(s).unwrap_or_default();
            item["maker"] = json!(makers.name(&s.made_by, s.created_by));
            item["mine"] = json!(ai::library::may_change(&user, &s.made_by, s.created_by));
            item
        })
        .collect();
    Ok(Json(json!({
        "agents": agents,
        "skills": skills,
        "tools": tools::ALL.iter().map(|name| json!({"name": name, "label": tools::label(name)})).collect::<Vec<_>>(),
    })))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct LimitBody {
    providers: Option<Vec<String>>,
    daily_tokens: Option<i64>,
    weekly_tokens: Option<i64>,
    monthly_tokens: Option<i64>,
    /// Spending limits in USD.
    daily_cost: Option<f64>,
    weekly_cost: Option<f64>,
    monthly_cost: Option<f64>,
}

async fn subject_name(state: &Agent, subject: &str) -> AppResult<String> {
    if !ai::valid_subject(subject) {
        return Err(AppError::bad_request(
            "limits are for 'default', 'user:<id>' or 'group:<id>'",
        ));
    }
    if subject == "default" {
        return Ok("everyone".into());
    }
    let (is_user, id) = match subject.split_once(':') {
        Some(("user", id)) => (true, id),
        Some((_, id)) => (false, id),
        None => return Err(AppError::bad_request("bad subject")),
    };
    let id: i64 = id.parse().map_err(|_| AppError::bad_request("bad id"))?;
    let name: Option<String> = if is_user {
        state.host.account(id).await?.map(|a| a.username)
    } else {
        state
            .host
            .groups()
            .await?
            .into_iter()
            .find(|g| g.id == id)
            .map(|g| g.name)
    };
    name.ok_or(AppError::NotFound("no such account or group"))
}

/// PUT /api/ai/limits/{subject}
async fn put_limit(
    State(state): State<Agent>,
    admin: AdminUser,
    ip: ClientIp,
    Path(subject): Path<String>,
    Json(body): Json<LimitBody>,
) -> AppResult<Json<Value>> {
    let name = subject_name(&state, &subject).await?;
    if let Some(list) = &body.providers {
        let known = ai::providers(&state.db).await?;
        if list.iter().any(|id| !known.iter().any(|p| &p.id == id)) {
            return Err(AppError::bad_request(
                "one of those providers no longer exists",
            ));
        }
    }
    for value in [body.daily_tokens, body.weekly_tokens, body.monthly_tokens]
        .into_iter()
        .flatten()
    {
        if value < 0 {
            return Err(AppError::bad_request("allowances cannot be negative"));
        }
    }
    for value in [body.daily_cost, body.weekly_cost, body.monthly_cost]
        .into_iter()
        .flatten()
    {
        if !value.is_finite() || !(0.0..=1_000_000.0).contains(&value) {
            return Err(AppError::bad_request(
                "spending limits are in USD, from 0 to 1 000 000",
            ));
        }
    }
    // Whole micro-dollars, as they are stored.
    let usd = |v: Option<f64>| v.map(|v| ai::micros_to_usd(ai::usd_to_micros(v)));
    let rule = LimitRule {
        subject: subject.clone(),
        providers: body.providers.clone(),
        caps: ai::Caps {
            daily_tokens: body.daily_tokens,
            weekly_tokens: body.weekly_tokens,
            monthly_tokens: body.monthly_tokens,
            daily_cost: usd(body.daily_cost),
            weekly_cost: usd(body.weekly_cost),
            monthly_cost: usd(body.monthly_cost),
        },
    };
    ai::save_limit_rule(&state.db, &rule).await?;
    audit_admin(
        &state,
        &admin.0,
        &ip,
        "ai.limit.update",
        "ai_limit",
        &subject,
        &name,
    )
    .await;
    config_changed(&state, "limits");
    Ok(Json(json!({ "limit": rule })))
}

/// DELETE /api/ai/limits/{subject}
async fn delete_limit(
    State(state): State<Agent>,
    admin: AdminUser,
    ip: ClientIp,
    Path(subject): Path<String>,
) -> AppResult<Json<Value>> {
    if !ai::valid_subject(&subject) {
        return Err(AppError::bad_request(
            "limits are for 'default', 'user:<id>' or 'group:<id>'",
        ));
    }
    let name = subject_name(&state, &subject)
        .await
        .unwrap_or_else(|_| subject.clone());
    sqlx::query("DELETE FROM ai_limits WHERE subject = ?")
        .bind(&subject)
        .execute(&state.db)
        .await?;
    audit_admin(
        &state,
        &admin.0,
        &ip,
        "ai.limit.delete",
        "ai_limit",
        &subject,
        &name,
    )
    .await;
    config_changed(&state, "limits");
    Ok(Json(json!({ "deleted": true })))
}

// ------------------------------------------------------------- accounts

/// A provider for the settings page, with its accounts (the provider first).
async fn provider_json(state: &Agent, provider: &ai::Provider) -> AppResult<Value> {
    let now = now_ms();
    // An account: its provider.
    let first = match &provider.pool_id {
        Some(id) => ai::provider(&state.db, id).await?,
        None => None,
    };
    let provider = first.as_ref().unwrap_or(provider);
    let mut json = provider.admin_json(&state.secrets);
    json["accounts"] = ai::accounts::of(&state.db, provider)
        .await?
        .iter()
        .map(|a| a.account_json(&state.secrets, now))
        .collect();
    Ok(json)
}

/// The provider an account route names (a provider, not one of its accounts).
async fn first_account(state: &Agent, id: &str) -> AppResult<ai::Provider> {
    let provider = ai::provider(&state.db, id)
        .await?
        .ok_or(AppError::NotFound("provider not found"))?;
    if provider.pool_id.is_some() {
        return Err(AppError::bad_request("add accounts to the provider itself"));
    }
    Ok(provider)
}

async fn next_position(state: &Agent, first_id: &str) -> AppResult<i64> {
    let max: Option<i64> =
        sqlx::query_scalar("SELECT MAX(position) FROM ai_providers WHERE pool_id = ?")
            .bind(first_id)
            .fetch_one(&state.db)
            .await?;
    Ok(max.unwrap_or(0) + 1)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct NewAccount {
    api_key: String,
}

/// POST /api/ai/providers/{id}/accounts — another API key for the provider
/// (plans add accounts by signing in with `addTo`).
async fn add_account(
    State(state): State<Agent>,
    admin: AdminUser,
    ip: ClientIp,
    Path(id): Path<String>,
    Json(body): Json<NewAccount>,
) -> AppResult<Json<Value>> {
    let first = first_account(&state, &id).await?;
    if first.kind.signs_in() {
        return Err(AppError::bad_request(format!(
            "{} accounts are added by signing in",
            first.kind.label()
        )));
    }
    let accounts = ai::accounts::of(&state.db, &first).await?;
    if accounts.len() >= ai::accounts::MAX_ACCOUNTS {
        return Err(AppError::bad_request(format!(
            "a provider has at most {} accounts",
            ai::accounts::MAX_ACCOUNTS
        )));
    }
    let key = checked_key(Some(&body.api_key))?
        .ok_or_else(|| AppError::bad_request("paste the account's API key"))?;
    let sealed = ai::seal_key(&state.secrets, &key)?;
    let account_id = ai::new_id();
    let now = now_ms();
    sqlx::query(
        "INSERT INTO ai_providers (id, kind, name, base_url, api_key, models, prices, list_prices,
             enabled, created_at, updated_at, pool_id, position)
         VALUES (?, ?, ?, '', ?, '[]', '{}', '{}', 1, ?, ?, ?, ?)",
    )
    .bind(&account_id)
    .bind(first.kind.as_str())
    .bind(&first.name)
    .bind(&sealed)
    .bind(now)
    .bind(now)
    .bind(&first.id)
    .bind(next_position(&state, &first.id).await?)
    .execute(&state.db)
    .await?;
    audit_admin(
        &state,
        &admin.0,
        &ip,
        "ai.provider.account_add",
        "ai_provider",
        &account_id,
        &first.name,
    )
    .await;
    config_changed(&state, "providers");
    Ok(Json(
        json!({ "provider": provider_json(&state, &first).await? }),
    ))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AccountChange {
    /// Set the account aside, or take it back.
    paused: Option<bool>,
    /// Let a resting account answer again now.
    #[serde(default)]
    wake: bool,
    /// "up" or "down" in the turn order.
    #[serde(rename = "move")]
    move_to: Option<String>,
}

/// Swap two accounts' credentials and state (the rows keep their ids, so
/// the provider stays the provider).
async fn swap_accounts(state: &Agent, a: &ai::Provider, b: &ai::Provider) -> AppResult<()> {
    let pick = |p: &ai::Provider| {
        (
            p.sealed_key().to_string(),
            p.sealed_sign_in().to_string(),
            p.owner_id,
            p.paused as i64,
            p.resting_until,
            p.resting_reason.clone(),
            serde_json::to_string(&p.quota).unwrap_or_else(|_| "{}".into()),
        )
    };
    let (va, vb) = (pick(a), pick(b));
    let mut tx = state.db.begin().await?;
    for (id, v) in [(&a.id, vb), (&b.id, va)] {
        sqlx::query(
            "UPDATE ai_providers SET api_key = ?, sign_in = ?, owner_id = ?, paused = ?,
                 resting_until = ?, resting_reason = ?, quota = ? WHERE id = ?",
        )
        .bind(v.0)
        .bind(v.1)
        .bind(v.2)
        .bind(v.3)
        .bind(v.4)
        .bind(v.5)
        .bind(v.6)
        .bind(id)
        .execute(&mut *tx)
        .await?;
    }
    sqlx::query(
        "UPDATE ai_usage SET account_id = CASE account_id WHEN ?1 THEN ?2 ELSE ?1 END
         WHERE account_id IN (?1, ?2)",
    )
    .bind(&a.id)
    .bind(&b.id)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    ai::accounts::swap_kept_limits(&state.db, &a.id, &b.id).await
}

/// PUT /api/ai/providers/{id}/accounts/{account_id} — set an account aside
/// or take it back, let it answer again now, or move it in the order.
async fn update_account(
    State(state): State<Agent>,
    admin: AdminUser,
    ip: ClientIp,
    Path((id, account_id)): Path<(String, String)>,
    Json(body): Json<AccountChange>,
) -> AppResult<Json<Value>> {
    let first = first_account(&state, &id).await?;
    let accounts = ai::accounts::of(&state.db, &first).await?;
    let at = accounts
        .iter()
        .position(|a| a.id == account_id)
        .ok_or(AppError::NotFound("account not found"))?;
    if let Some(paused) = body.paused {
        sqlx::query("UPDATE ai_providers SET paused = ? WHERE id = ?")
            .bind(paused as i64)
            .bind(&account_id)
            .execute(&state.db)
            .await?;
    }
    if body.wake {
        ai::accounts::wake(&state.db, &account_id).await?;
    }
    if let Some(direction) = body.move_to.as_deref() {
        let other = match direction {
            "up" if at > 0 => at - 1,
            "down" if at + 1 < accounts.len() => at + 1,
            "up" | "down" => at,
            _ => return Err(AppError::bad_request("move is \"up\" or \"down\"")),
        };
        if other != at {
            let (a, b) = (&accounts[at.min(other)], &accounts[at.max(other)]);
            if a.pool_id.is_none() {
                // The provider row stays first: its credentials move instead.
                swap_accounts(&state, a, b).await?;
            } else {
                let mut tx = state.db.begin().await?;
                for (row, position) in [(a, b.position), (b, a.position)] {
                    sqlx::query("UPDATE ai_providers SET position = ? WHERE id = ?")
                        .bind(position)
                        .bind(&row.id)
                        .execute(&mut *tx)
                        .await?;
                }
                tx.commit().await?;
                // Equal positions (older rows): number them in order first.
                if a.position == b.position {
                    let mut tx = state.db.begin().await?;
                    for (i, row) in accounts.iter().enumerate().skip(1) {
                        let i = i as i64;
                        let position = if row.id == a.id {
                            i + 1
                        } else if row.id == b.id {
                            i - 1
                        } else {
                            i
                        };
                        sqlx::query("UPDATE ai_providers SET position = ? WHERE id = ?")
                            .bind(position)
                            .bind(&row.id)
                            .execute(&mut *tx)
                            .await?;
                    }
                    tx.commit().await?;
                }
            }
        }
    }
    audit_admin(
        &state,
        &admin.0,
        &ip,
        "ai.provider.account_update",
        "ai_provider",
        &account_id,
        &first.name,
    )
    .await;
    config_changed(&state, "providers");
    Ok(Json(
        json!({ "provider": provider_json(&state, &first).await? }),
    ))
}

/// DELETE /api/ai/providers/{id}/accounts/{account_id} — remove one account
/// (the provider's own: the next account's credentials take its place).
async fn delete_account(
    State(state): State<Agent>,
    admin: AdminUser,
    ip: ClientIp,
    Path((id, account_id)): Path<(String, String)>,
) -> AppResult<Json<Value>> {
    let first = first_account(&state, &id).await?;
    let accounts = ai::accounts::of(&state.db, &first).await?;
    let account = accounts
        .iter()
        .find(|a| a.id == account_id)
        .ok_or(AppError::NotFound("account not found"))?;
    let removed = if account.pool_id.is_none() {
        let Some(next) = accounts.get(1) else {
            return Err(AppError::bad_request(
                "this is the provider's only account; delete the provider instead",
            ));
        };
        swap_accounts(&state, account, next).await?;
        next.id.clone()
    } else {
        account.id.clone()
    };
    sqlx::query("DELETE FROM ai_providers WHERE id = ? AND pool_id IS NOT NULL")
        .bind(&removed)
        .execute(&state.db)
        .await?;
    ai::accounts::forget_kept_limits(&state.db, &removed).await;
    audit_admin(
        &state,
        &admin.0,
        &ip,
        "ai.provider.account_delete",
        "ai_provider",
        &account_id,
        &first.name,
    )
    .await;
    config_changed(&state, "providers");
    Ok(Json(
        json!({ "provider": provider_json(&state, &first).await? }),
    ))
}

/// Tokens an administrator can set as an account's limit, at most.
const MAX_KEPT_LIMIT: i64 = 1_000_000_000_000;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AccountLimits {
    /// Tokens per 5 hours (`null`: none).
    hours5: Option<i64>,
    /// Tokens per week (`null`: none).
    week: Option<i64>,
}

/// PUT /api/ai/providers/{id}/accounts/{account_id}/limits — the tokens per
/// 5 hours and per week RAST lets the account use (it rests at a limit and
/// the next account answers); `null` clears one.
async fn put_account_limits(
    State(state): State<Agent>,
    admin: AdminUser,
    ip: ClientIp,
    Path((id, account_id)): Path<(String, String)>,
    Json(body): Json<AccountLimits>,
) -> AppResult<Json<Value>> {
    let first = first_account(&state, &id).await?;
    let accounts = ai::accounts::of(&state.db, &first).await?;
    if !accounts.iter().any(|a| a.id == account_id) {
        return Err(AppError::NotFound("account not found"));
    }
    for limit in [body.hours5, body.week].into_iter().flatten() {
        if !(1..=MAX_KEPT_LIMIT).contains(&limit) {
            return Err(AppError::bad_request(format!(
                "a limit goes from 1 to {MAX_KEPT_LIMIT} tokens"
            )));
        }
    }
    ai::accounts::set_kept_limits(&state.db, &account_id, body.hours5, body.week).await?;
    // A lower limit can already be reached.
    ai::accounts::keep_limits(&state.db, &account_id, now_ms()).await;
    audit_admin(
        &state,
        &admin.0,
        &ip,
        "ai.provider.account_limits",
        "ai_provider",
        &account_id,
        &first.name,
    )
    .await;
    config_changed(&state, "providers");
    let kept = ai::accounts::kept_limits(&state.db)
        .await
        .get(&account_id)
        .copied()
        .unwrap_or_default();
    Ok(Json(json!({ "limits": kept })))
}

/// GET /api/ai/admin/quota — every account's limits as its provider last
/// reported them, its rest, and what RAST counted for it (model calls and
/// tokens in the last 5 hours, 24 hours and 7 days, and per model).
async fn admin_quota(State(state): State<Agent>, admin: AdminUser) -> AppResult<Json<Value>> {
    let _ = admin;
    Ok(Json(quota_overview(&state, &Default::default()).await?))
}

/// GET /api/ai/quota — the limits of the providers this account may chat
/// with, for the bar under the message box: per account its plan, the
/// windows the provider last reported (5 hours, weekly, …), what RAST
/// counted and the limits it keeps. Who signed in (or the key's name) shows
/// to administrators and to a plan's owner; paused accounts are left out.
async fn my_quota(State(state): State<Agent>, user: AuthUser) -> AppResult<Json<Value>> {
    let limits = ai::effective_limits(&state, &user).await?;
    let usable: Vec<ai::Provider> = ai::providers(&state.db)
        .await?
        .into_iter()
        .filter(|p| p.enabled && limits.allows(&p.id) && p.usable_by(user.id))
        .collect();
    check_stale_quotas(&state, &usable).await;
    let overview = quota_overview(&state, &Default::default()).await?;
    let mut providers = Vec::new();
    for listed in overview["providers"].as_array().into_iter().flatten() {
        let Some(provider) = usable.iter().find(|p| listed["id"] == p.id.as_str()) else {
            continue;
        };
        let shows_who = user.is_admin() || provider.owner_id == Some(user.id);
        let accounts: Vec<Value> = listed["accounts"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|a| a["paused"] != true)
            .map(|a| {
                json!({
                    "id": a["id"],
                    "label": if shows_who { a["label"].clone() } else { json!("") },
                    "plan": a.pointer("/signedIn/plan").cloned().unwrap_or(json!("")),
                    "first": a["first"],
                    "ready": a["ready"],
                    "resting": a["resting"],
                    "quota": a["quota"],
                    "counted": {"hours5": a["counted"]["hours5"], "day": a["counted"]["day"], "week": a["counted"]["week"]},
                    "limits": a["limits"],
                })
            })
            .collect();
        providers.push(json!({
            "id": provider.id,
            "name": provider.name,
            "kind": provider.kind.as_str(),
            "kindLabel": provider.kind.label(),
            "signsIn": provider.kind.signs_in(),
            "rotation": listed["rotation"],
            "accounts": accounts,
        }));
    }
    Ok(Json(
        json!({ "now": overview["now"], "providers": providers }),
    ))
}

/// Whether RAST can ask the account's provider for its limits on demand
/// (ChatGPT's Codex, Antigravity and Gemini CLI plans, OpenRouter keys).
fn can_check(account: &ai::Provider) -> bool {
    provider::plans::reports_quota(account.kind) || provider::credits::reports(account.kind)
}

/// When each account was last asked for its limits (asked at most once a
/// minute, however many windows ask).
static ASKED: std::sync::LazyLock<std::sync::Mutex<std::collections::HashMap<String, i64>>> =
    std::sync::LazyLock::new(Default::default);

/// Ask the account's provider what it has left now and keep the answer.
async fn check_quota(state: &Agent, account: &ai::Provider) -> Result<(), String> {
    if let Ok(mut asked) = ASKED.lock() {
        asked.insert(account.id.clone(), now_ms());
    }
    let base = account.effective_base_url();
    let kind = account.kind;
    let result = if kind.signs_in() {
        let (token, account_ref) = ai::signed_in_token(&state.db, &state.secrets, account)
            .await
            .map_err(|e| e.public_message())?;
        tokio::task::spawn_blocking(move || {
            provider::plans::quota(kind, &base, &token, &account_ref, now_ms())
        })
        .await
        .map_err(|e| e.to_string())?
    } else {
        let key = account
            .api_key(&state.secrets)
            .map_err(|e| e.public_message())?
            .unwrap_or_default();
        tokio::task::spawn_blocking(move || {
            provider::credits::key_quota(kind, &base, &key).map(|r| {
                r.map(|windows| provider::plans::PlanQuota {
                    windows,
                    ..Default::default()
                })
            })
        })
        .await
        .map_err(|e| e.to_string())?
    };
    let answer = result.ok_or("this provider does not say what is left")??;
    let quota = provider::limits::Quota {
        windows: answer.windows,
        checked_at: now_ms(),
    };
    if !quota.is_empty() {
        ai::accounts::store_quota(&state.db, &account.id, &quota).await;
        ai::accounts::checked(&state.db, &account.id).await;
    }
    // Antigravity's model menu changes without notice: the account's list
    // follows it, so a chat never asks for a model Google has retired.
    if let Some(models) = answer.models {
        if ai::accounts::store_offered_models(&state.db, &account.id, &models).await {
            tracing::info!(account = %account.id, models = models.len(), "an AI account's models follow its plan's menu");
            config_changed(state, "providers");
        }
    }
    Ok(())
}

/// Before a reply gives up because every account of its provider reached a
/// limit: ask again for the limits of its other accounts that say on demand
/// (each at most once a minute), as a refusal's reset can outlast the real
/// one. Whether any answered.
pub(crate) async fn recheck_accounts(state: &Agent, provider_id: &str, skip: &[String]) -> bool {
    let Ok(Some(provider)) = ai::provider(&state.db, provider_id).await else {
        return false;
    };
    let Ok(accounts) = ai::accounts::of(&state.db, &provider).await else {
        return false;
    };
    let now = now_ms();
    let mut answered = false;
    for account in accounts {
        let others_plan = provider.kind.signs_in()
            && account.pool_id.is_some()
            && account.owner_id != provider.owner_id;
        if skip.contains(&account.id)
            || others_plan
            || account.paused
            || !can_check(&account)
            || !account.has_credentials()
        {
            continue;
        }
        let recently = ASKED
            .lock()
            .ok()
            .and_then(|asked| asked.get(&account.id).copied())
            .is_some_and(|at| now - at < 60_000);
        if recently {
            continue;
        }
        match tokio::time::timeout(
            std::time::Duration::from_secs(20),
            check_quota(state, &account),
        )
        .await
        {
            Ok(Ok(())) => answered = true,
            Ok(Err(error)) => {
                tracing::info!(account = %account.id, %error, "an AI account's limits could not be checked");
            }
            Err(_) => {
                tracing::info!(account = %account.id, "an AI account's limits took too long to check")
            }
        }
    }
    answered
}

/// For the bar under the message box: ask again for the limits of the
/// accounts that say on demand and were last told over two minutes ago
/// (each at most once a minute). Waits a few seconds; a slower answer is
/// kept for the next look.
async fn check_stale_quotas(state: &Agent, providers: &[ai::Provider]) {
    let now = now_ms();
    let mut checks = Vec::new();
    for provider in providers {
        let Ok(accounts) = ai::accounts::of(&state.db, provider).await else {
            continue;
        };
        for account in accounts {
            if account.paused || !can_check(&account) || !account.has_credentials() {
                continue;
            }
            // Claude's usage page refuses callers that ask often.
            let fresh_for = if account.kind == Kind::Claude {
                300_000
            } else {
                120_000
            };
            if now - account.quota.checked_at < fresh_for {
                continue;
            }
            let recently = ASKED
                .lock()
                .ok()
                .and_then(|asked| asked.get(&account.id).copied())
                .is_some_and(|at| now - at < 60_000);
            if recently {
                continue;
            }
            let state = state.clone();
            checks.push(tokio::spawn(async move {
                if let Err(error) = check_quota(&state, &account).await {
                    tracing::debug!(account = %account.id, error = %error, "could not ask for an account's limits");
                }
            }));
        }
    }
    if checks.is_empty() {
        return;
    }
    let _ = tokio::time::timeout(
        std::time::Duration::from_secs(5),
        futures::future::join_all(checks),
    )
    .await;
}

async fn quota_overview(
    state: &Agent,
    checks: &std::collections::HashMap<String, String>,
) -> AppResult<Value> {
    let now = now_ms();
    let (h5, d1, d7) = (now - 5 * 3_600_000, now - 86_400_000, now - 7 * 86_400_000);
    let rows = sqlx::query(
        "SELECT account_id, model,
             SUM(created_at >= ?1), SUM(CASE WHEN created_at >= ?1 THEN input_tokens + output_tokens ELSE 0 END),
             SUM(created_at >= ?2), SUM(CASE WHEN created_at >= ?2 THEN input_tokens + output_tokens ELSE 0 END),
             COUNT(*), SUM(input_tokens + output_tokens),
             MIN(CASE WHEN created_at >= ?1 THEN created_at END), MIN(created_at)
         FROM ai_usage WHERE created_at >= ?3 AND account_id IS NOT NULL
         GROUP BY account_id, model",
    )
    .bind(h5)
    .bind(d1)
    .bind(d7)
    .fetch_all(&state.db)
    .await?;
    // Per account: totals per window, and per model.
    #[derive(Default)]
    struct Counts {
        totals: [i64; 6],
        models: Vec<(String, [i64; 6])>,
        /// The oldest reply in the 5 hours and in the 7 days (0: none).
        oldest: [i64; 2],
    }
    let mut counted: std::collections::HashMap<String, Counts> = std::collections::HashMap::new();
    for row in &rows {
        let account: String = row.get(0);
        let model: String = row.get(1);
        let mut values = [0i64; 6];
        for (i, value) in values.iter_mut().enumerate() {
            *value = row.try_get::<i64, _>(i + 2).unwrap_or(0);
        }
        let entry = counted.entry(account).or_default();
        for (total, value) in entry.totals.iter_mut().zip(values) {
            *total += value;
        }
        for (i, oldest) in entry.oldest.iter_mut().enumerate() {
            if let Ok(Some(at)) = row.try_get::<Option<i64>, _>(i + 8) {
                if *oldest == 0 || at < *oldest {
                    *oldest = at;
                }
            }
        }
        entry.models.push((model, values));
    }
    let kept = ai::accounts::kept_limits(&state.db).await;
    let window = |v: &[i64; 6], at: usize| json!({"calls": v[at], "tokens": v[at + 1]});
    let mut providers = Vec::new();
    for provider in ai::providers(&state.db).await? {
        let accounts: Vec<Value> = ai::accounts::of(&state.db, &provider)
            .await?
            .iter()
            .map(|a| {
                let mut json = a.account_json(&state.secrets, now);
                let counts = counted.get(&a.id);
                let totals = counts.map(|c| c.totals).unwrap_or_default();
                json["counted"] = json!({
                    "hours5": window(&totals, 0),
                    "day": window(&totals, 2),
                    "week": window(&totals, 4),
                });
                let oldest = counts.map(|c| c.oldest).unwrap_or_default();
                for (key, at, length) in [
                    ("hours5", oldest[0], ai::accounts::HOURS5_MS),
                    ("week", oldest[1], ai::accounts::WEEK_MS),
                ] {
                    if at > 0 {
                        // The oldest reply in the window leaves it then.
                        json["counted"][key]["leavesAt"] = json!(at + length);
                    }
                }
                json["limits"] = json!(kept.get(&a.id).copied().unwrap_or_default());
                let mut models: Vec<&(String, [i64; 6])> = counts
                    .map(|c| c.models.iter().collect())
                    .unwrap_or_default();
                models.sort_by(|x, y| y.1[5].cmp(&x.1[5]).then_with(|| x.0.cmp(&y.0)));
                json["models"] = models
                    .iter()
                    .take(8)
                    .map(|(model, v)| {
                        json!({"model": model, "hours5": window(v, 0), "week": window(v, 4)})
                    })
                    .collect();
                json["canCheck"] = json!(can_check(a) && a.has_credentials());
                if let Some(error) = checks.get(&a.id) {
                    json["checkError"] = json!(error);
                }
                json
            })
            .collect();
        providers.push(json!({
            "id": provider.id,
            "name": provider.name,
            "kind": provider.kind.as_str(),
            "kindLabel": provider.kind.label(),
            "signsIn": provider.kind.signs_in(),
            "enabled": provider.enabled,
            "rotation": provider.rotation,
            "accounts": accounts,
        }));
    }
    Ok(json!({
        "providers": providers,
        "rotation": ai::accounts::default_rotation(&state.db).await,
        "now": now,
    }))
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct QuotaRefresh {
    /// One account (absent: every account RAST can ask, unless asked in the
    /// last minute).
    account_id: Option<String>,
}

/// POST /api/ai/admin/quota/refresh — ask the providers that say on demand
/// (ChatGPT's Codex, Antigravity and Gemini CLI plans, OpenRouter keys) for
/// their accounts' limits now; returns the
/// quota page with any account whose provider could not be asked.
async fn refresh_quota(
    State(state): State<Agent>,
    admin: AdminUser,
    body: Option<Json<QuotaRefresh>>,
) -> AppResult<Json<Value>> {
    let _ = admin;
    let only = body.and_then(|Json(b)| b.account_id);
    let now = now_ms();
    let mut checks = std::collections::HashMap::new();
    for provider in ai::providers(&state.db).await? {
        for account in ai::accounts::of(&state.db, &provider).await? {
            let asked = only.as_deref().is_some_and(|id| id == account.id);
            if only.is_some() && !asked {
                continue;
            }
            if !can_check(&account) || !account.has_credentials() {
                continue;
            }
            // Every minute at most, unless this account was asked for.
            if !asked && now - account.quota.checked_at < 60_000 {
                continue;
            }
            if let Err(error) = check_quota(&state, &account).await {
                checks.insert(account.id.clone(), error);
            }
        }
    }
    Ok(Json(quota_overview(&state, &checks).await?))
}

/// PUT /api/ai/admin/rotation — round robin (or fill first) for every
/// provider's accounts, and for providers added later.
async fn put_rotation_for_all(
    State(state): State<Agent>,
    admin: AdminUser,
    ip: ClientIp,
    Json(rotation): Json<ai::accounts::Rotation>,
) -> AppResult<Json<Value>> {
    if !rotation.valid() {
        return Err(AppError::bad_request(format!(
            "replies in a row per account go from 1 to {}",
            ai::accounts::MAX_STICKY
        )));
    }
    ai::accounts::set_rotation_for_all(&state.db, rotation).await?;
    audit_admin(
        &state,
        &admin.0,
        &ip,
        "ai.provider.rotation_all",
        "ai_settings",
        "rotation",
        &rotation.to_json(),
    )
    .await;
    config_changed(&state, "providers");
    Ok(Json(json!({ "rotation": rotation })))
}

/// PUT /api/ai/providers/{id}/rotation — how one provider's accounts take
/// turns.
async fn put_rotation(
    State(state): State<Agent>,
    admin: AdminUser,
    ip: ClientIp,
    Path(id): Path<String>,
    Json(rotation): Json<ai::accounts::Rotation>,
) -> AppResult<Json<Value>> {
    let provider = first_account(&state, &id).await?;
    if !rotation.valid() {
        return Err(AppError::bad_request(format!(
            "replies in a row per account go from 1 to {}",
            ai::accounts::MAX_STICKY
        )));
    }
    ai::accounts::set_rotation(&state.db, &provider.id, rotation).await?;
    audit_admin(
        &state,
        &admin.0,
        &ip,
        "ai.provider.rotation",
        "ai_provider",
        &provider.id,
        &provider.name,
    )
    .await;
    config_changed(&state, "providers");
    let provider = ai::provider(&state.db, &id)
        .await?
        .ok_or(AppError::NotFound("provider not found"))?;
    Ok(Json(
        json!({ "provider": provider_json(&state, &provider).await? }),
    ))
}
