//! News for a chat from its background work: a subagent or a background
//! process that ended. It waits in agent.db (so a restart keeps it) until a
//! reply of the chat reads it: the reply writing now reads it at its next
//! step; a chat that is idle when news comes goes on by itself, as Claude
//! Code's main agent wakes up when a background agent is done. The person
//! then reads RAST AI's summary of the results without asking for it.

use serde_json::{json, Value};
use sqlx::Row;

use super::host::Agent;
use crate::db::now_ms;

pub const SUBAGENT: &str = "subagent";
pub const JOB: &str = "job";
/// Most replies a chat starts by itself in an hour.
pub const MAX_PER_HOUR: i64 = 20;
/// The tag the news is wrapped in for the model.
pub const TAG: &str = "background-update";

/// Keep news for the chat `conversation_id`; `user_id` is the account whose
/// work it was (the reply that goes on runs as it).
pub async fn add(state: &Agent, conversation_id: &str, kind: &str, text: &str, user_id: i64) {
    let stored = sqlx::query(
        "INSERT INTO ai_notices (conversation_id, kind, text, user_id, created_at)
         VALUES (?, ?, ?, ?, ?)",
    )
    .bind(conversation_id)
    .bind(kind)
    .bind(text)
    .bind(user_id)
    .bind(now_ms())
    .execute(&state.db)
    .await;
    if let Err(e) = stored {
        tracing::warn!(error = %e, "could not keep a chat's background news");
    }
}

/// The chat's news, read now (each once).
pub async fn take(state: &Agent, conversation_id: &str) -> Vec<String> {
    match sqlx::query(
        "UPDATE ai_notices SET delivered_at = ?
         WHERE conversation_id = ? AND delivered_at IS NULL
         RETURNING id, text",
    )
    .bind(now_ms())
    .bind(conversation_id)
    .fetch_all(&state.db)
    .await
    {
        Ok(rows) => {
            let mut news: Vec<(i64, String)> = rows
                .iter()
                .map(|row| (row.get("id"), row.get("text")))
                .collect();
            news.sort_by_key(|(id, _)| *id);
            news.into_iter().map(|(_, text)| text).collect()
        }
        Err(e) => {
            tracing::warn!(error = %e, "could not read a chat's background news");
            Vec::new()
        }
    }
}

/// The account whose news waits for the chat (the newest), if any waits.
pub async fn waiting_for(state: &Agent, conversation_id: &str) -> Option<i64> {
    sqlx::query_scalar(
        "SELECT user_id FROM ai_notices WHERE conversation_id = ? AND delivered_at IS NULL
         ORDER BY id DESC LIMIT 1",
    )
    .bind(conversation_id)
    .fetch_optional(&state.db)
    .await
    .ok()
    .flatten()
}

/// The message a chat goes on with: the news, for the model to report.
pub fn message(news: &[String]) -> Value {
    let lines: Vec<String> = news.iter().map(|n| format!("- {}", n.trim())).collect();
    json!([{
        "type": "text",
        "text": format!("<{TAG}>\n{}\n</{TAG}>", lines.join("\n")),
        "notice": true,
    }])
}

/// Whether a stored user message is news RAST AI went on with by itself.
pub fn is_notice(content: &Value) -> bool {
    content
        .as_array()
        .and_then(|blocks| blocks.first())
        .is_some_and(|b| b["notice"] == true)
}

/// News came, or a reply of the chat ended: an idle chat with news whose
/// last reply was done goes on with it (see
/// [`super::api::ai::go_on_with_news`]).
pub fn kick(state: &Agent, conversation_id: &str) {
    let state = state.clone();
    let id = conversation_id.to_string();
    tokio::spawn(async move {
        if waiting_for(&state, &id).await.is_none() {
            return;
        }
        match super::api::ai::go_on_with_news(&state, &id).await {
            Ok(true) => {
                tracing::info!(conversation = %id, "a chat went on with its background news")
            }
            Ok(false) => {}
            Err(error) => {
                tracing::info!(conversation = %id, %error, "a chat could not go on with its background news")
            }
        }
    });
}

/// At start: chats with news waiting go on (their work ended while RAST AI
/// was away, or before it could start the reply).
pub async fn recover(state: &Agent) {
    let ids: Vec<String> = sqlx::query_scalar(
        "SELECT DISTINCT conversation_id FROM ai_notices WHERE delivered_at IS NULL",
    )
    .fetch_all(&state.db)
    .await
    .unwrap_or_default();
    for id in ids {
        kick(state, &id);
    }
}

/// How many replies the chat started by itself in the last hour.
pub async fn recent(state: &Agent, conversation_id: &str) -> i64 {
    sqlx::query_scalar(
        "SELECT COUNT(*) FROM ai_messages
         WHERE conversation_id = ? AND role = 'user' AND created_at > ?
           AND json_extract(content, '$[0].notice') = 1",
    )
    .bind(conversation_id)
    .bind(now_ms() - 3_600_000)
    .fetch_one(&state.db)
    .await
    .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn news_is_wrapped_for_the_model_and_marked_for_the_page() {
        let content = message(&[
            "Subagent \"Worker\" finished (done): built".into(),
            " job ".into(),
        ]);
        assert!(is_notice(&content));
        assert_eq!(
            content[0]["text"],
            "<background-update>\n- Subagent \"Worker\" finished (done): built\n- job\n</background-update>"
        );
        assert!(!is_notice(&json!([{"type": "text", "text": "hi"}])));
    }
}
