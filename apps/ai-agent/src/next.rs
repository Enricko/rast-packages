//! What to ask next: once a reply is done, the same model (same provider
//! account) is asked, in a short request of its own, for three follow-up
//! prompts the person might send, and the reply gets them as a `next`
//! block (`{"type": "next", "items": [...]}`), which the chat shows as
//! buttons under the last answer. Like a chat's title ([`super::naming`]),
//! the request counts in the owner's usage and its estimate joins the
//! reply's; when it fails, the reply simply has none. Administrators turn
//! it off in Settings ([`enabled`]).

use std::sync::{atomic::AtomicBool, Arc};

use serde_json::{json, Value};
use sqlx::SqlitePool;

use super::host::Agent;
use super::provider::{self, ChatRequest, Delta, Turn, UserTurn};
use super::run::ReplyJob;
use super::Effort;

/// What goes into the request, at most, from the message and the answer
/// (the answer's end: what it finished with).
const ASKED_CHARS: usize = 1500;
const ANSWERED_CHARS: usize = 2500;
/// Suggestions kept, and the longest one.
const MAX_ITEMS: usize = 3;
const ITEM_CHARS: usize = 120;
/// The answer is cut off past this.
const ENOUGH_CHARS: usize = 1200;
/// "0": off; anything else or unset: on.
const SETTING: &str = "chat.suggestNext";

const SYSTEM: &str = "You suggest what the person could send next in this chat. Reply with only a \
JSON array of 3 short prompts (each under 80 characters), written as the person would type them, \
in the language of their message: a natural next step of the work, a check or an improvement, and \
one more idea. If the assistant asked them something, the first prompt answers it. No numbering \
and nothing else around the array.";

pub async fn enabled(pool: &SqlitePool) -> bool {
    crate::db::get_setting(pool, SETTING)
        .await
        .is_none_or(|value| value != "0")
}

pub async fn set_enabled(pool: &SqlitePool, on: bool) -> crate::error::AppResult<()> {
    crate::db::set_setting(pool, SETTING, if on { "1" } else { "0" }).await
}

fn head(text: &str, chars: usize) -> String {
    text.chars().take(chars).collect()
}

fn tail(text: &str, chars: usize) -> String {
    let count = text.chars().count();
    text.chars().skip(count.saturating_sub(chars)).collect()
}

/// Ask for suggestions in the background, for the reply `job` finished
/// with `blocks` (see the module docs).
pub fn start(state: &Agent, job: &ReplyJob, history: &[Turn], blocks: &[Value]) {
    let asked = history
        .iter()
        .rev()
        .find_map(|turn| match turn {
            Turn::User(user) => Some(head(user.text.trim(), ASKED_CHARS)),
            _ => None,
        })
        .unwrap_or_default();
    let answered = tail(
        super::text_of(&Value::Array(blocks.to_vec())).trim(),
        ANSWERED_CHARS,
    );
    if answered.trim().is_empty() {
        return;
    }
    let request = ChatRequest {
        kind: job.request.kind,
        base_url: job.request.base_url.clone(),
        api_key: job.request.api_key.clone(),
        model: job.model.clone(),
        system: SYSTEM.to_string(),
        messages: vec![Turn::User(UserTurn {
            text: format!(
                "The person wrote:\n{asked}\n\nThe assistant answered (its end):\n{answered}\n\nThree prompts they could send next, as a JSON array:"
            ),
            files: Vec::new(),
        })],
        tools: Vec::new(),
        temperature: None,
        max_output_tokens: None,
        effort: Some(Effort::Low),
        session: job.conversation_id.clone(),
        account: job.request.account.clone(),
    };
    let state = state.clone();
    let owner_id = job.owner.id;
    let conversation_id = job.conversation_id.clone();
    let message_id = job.message_id;
    let (provider_id, account_id, model) = (
        job.provider_id.clone(),
        job.account_id.clone(),
        job.model.clone(),
    );
    tokio::spawn(async move {
        if !enabled(&state.db).await {
            return;
        }
        let prompt_chars =
            request.system.len() + request.messages.iter().map(Turn::chars).sum::<usize>();
        let asked = tokio::task::spawn_blocking(move || ask(&request)).await;
        let (text, usage) = match asked {
            Ok(Ok(answer)) => answer,
            Ok(Err(error)) => {
                tracing::info!(conversation = %conversation_id, error = %error, "the model could not suggest what to ask next");
                return;
            }
            Err(error) => {
                tracing::info!(conversation = %conversation_id, error = %error, "suggesting what to ask next stopped unexpectedly");
                return;
            }
        };
        let usage = if usage.is_empty() && !text.is_empty() {
            provider::Usage {
                input: (prompt_chars / 4) as i64,
                output: (text.len() / 4).max(1) as i64,
                ..Default::default()
            }
        } else {
            usage
        };
        match super::record_usage(
            &state.db,
            owner_id,
            &provider_id,
            &account_id,
            &model,
            &usage,
        )
        .await
        {
            Ok(estimate) if estimate > 0 => {
                let added = sqlx::query(
                    "UPDATE ai_messages SET estimated_cost = estimated_cost + ? WHERE id = ?",
                )
                .bind(estimate)
                .bind(message_id)
                .execute(&state.db)
                .await;
                if let Err(e) = added {
                    tracing::warn!(error = %e, "could not store an AI reply's estimate");
                }
            }
            Ok(_) => {}
            Err(e) => tracing::warn!(error = %e, "could not record AI usage"),
        }
        let items = parse(&text);
        if items.is_empty() {
            return;
        }
        // Only on a reply that is still done (it was not retried meanwhile).
        let block = json!({"type": "next", "items": items});
        let added = sqlx::query(
            "UPDATE ai_messages SET content = json_insert(content, '$[#]', json(?))
             WHERE id = ? AND status = 'done' AND json_valid(content)",
        )
        .bind(block.to_string())
        .bind(message_id)
        .execute(&state.db)
        .await;
        match added {
            Ok(done) if done.rows_affected() == 1 => {}
            Ok(_) => return,
            Err(e) => {
                tracing::warn!(error = %e, "could not store what to ask next");
                return;
            }
        }
        if let Ok(Some(message)) = super::message(&state.db, message_id).await {
            crate::api::ai::publish_whole(&state, owner_id, &message, false);
        }
    });
}

/// Stream the answer (stopped when it runs long).
fn ask(request: &ChatRequest) -> Result<(String, provider::Usage), String> {
    let cancel = Arc::new(AtomicBool::new(false));
    let mut text = String::new();
    let outcome = provider::stream_chat(request, &cancel, &mut |delta| {
        if let Delta::Text(t) = delta {
            text.push_str(&t);
            if text.len() > ENOUGH_CHARS {
                cancel.store(true, std::sync::atomic::Ordering::Relaxed);
            }
        }
    })
    .map_err(|e| e.message)?;
    Ok((text, outcome.usage))
}

/// The prompts in the model's answer: its JSON array (also inside a code
/// fence or after some words), or else its lines, without numbering.
pub fn parse(raw: &str) -> Vec<String> {
    let from_json = raw.find('[').and_then(|start| {
        let end = raw.rfind(']')?;
        (end > start)
            .then(|| serde_json::from_str::<Vec<Value>>(&raw[start..=end]).ok())
            .flatten()
    });
    let items: Vec<String> = match from_json {
        Some(list) => list
            .iter()
            .filter_map(|v| v.as_str().map(str::to_string))
            .collect(),
        None => raw
            .lines()
            .map(|line| {
                line.trim()
                    .trim_start_matches(|c: char| {
                        c.is_ascii_digit() || matches!(c, '.' | ')' | '-' | '*' | '•')
                    })
                    .trim()
                    .to_string()
            })
            .filter(|line| !line.is_empty() && !line.starts_with("```"))
            .collect(),
    };
    let mut out: Vec<String> = Vec::new();
    for item in items {
        let item = item
            .trim()
            .trim_matches(|c: char| matches!(c, '"' | '\'' | '`' | '“' | '”'))
            .trim()
            .to_string();
        if item.is_empty() || out.contains(&item) {
            continue;
        }
        let mut short: String = item.chars().take(ITEM_CHARS).collect();
        if item.chars().count() > ITEM_CHARS {
            short = format!("{}…", short.trim_end());
        }
        out.push(short);
        if out.len() == MAX_ITEMS {
            break;
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn suggestions_come_from_an_array_or_lines() {
        assert_eq!(
            parse("```json\n[\"Deploy it to lufria.tech\", \"Add a contact form\", \"Make it dark\"]\n```"),
            ["Deploy it to lufria.tech", "Add a contact form", "Make it dark"]
        );
        assert_eq!(
            parse("Here you go: [\"a\", \"a\", \"b\", \"c\", \"d\"]"),
            ["a", "b", "c"]
        );
        assert_eq!(
            parse("1. Tambahkan halaman kontak\n2) Deploy ke domain\n- \"Cek di HP\""),
            ["Tambahkan halaman kontak", "Deploy ke domain", "Cek di HP"]
        );
        assert!(parse("   ").is_empty());
        let long = parse(&format!("[\"{}\"]", "x".repeat(300)));
        assert_eq!(long[0].chars().count(), ITEM_CHARS + 1);
    }
}
