//! Conversation compaction (`/compact`): summarizes earlier turns so a long
//! chat fits cleanly back into the model's context window without losing
//! goals, decisions, file paths, or pending steps.

use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};

use super::provider::{self, ChatRequest, Delta, Turn, UserTurn};
use super::{Effort, Message};

/// Maximum characters of summarized output we keep from the compaction pass.
const MAX_SUMMARY_CHARS: usize = 16_000;
/// Maximum characters of prior transcript passed to the summarizer.
const MAX_TRANSCRIPT_CHARS: usize = 180_000;

const SYSTEM: &str = "You compact an AI assistant conversation so future turns can continue \
seamlessly with a smaller context window. Write a concise, high-signal handoff summary in \
Markdown with these sections:\n\
## Goal & Requirements\n\
## Key Decisions & Constraints\n\
## Files, Paths & Commands Touched\n\
## Current State & Next Steps\n\
Preserve exact file paths, URLs, error messages, identifiers, and user preferences. Omit \
filler, raw tool logs, and redundant back-and-forth. Do not invent facts that were not in the \
conversation.";

pub struct CompactResult {
    pub summary: String,
    pub count: usize,
    pub before_chars: usize,
    pub after_chars: usize,
    pub usage: provider::Usage,
}

/// Format earlier messages (and any prior compacted summary) into a bounded
/// transcript for summarization. Returns `(transcript, message_count, raw_chars)`.
pub fn transcript(
    messages: &[Message],
    prior_up_to: i64,
    prior_summary: &str,
) -> (String, usize, usize) {
    let mut parts: Vec<String> = Vec::new();
    let mut count = 0usize;
    if prior_up_to > 0 && !prior_summary.trim().is_empty() {
        parts.push(format!(
            "[Earlier compacted summary]\n{}",
            prior_summary.trim()
        ));
    }
    for msg in messages {
        if msg.id <= prior_up_to {
            continue;
        }
        if matches!(msg.status.as_str(), "streaming" | "waiting") {
            continue;
        }
        // Skip previous compact divider messages.
        if msg.content.as_array().is_some_and(|blocks| {
            !blocks.is_empty()
                && blocks
                    .iter()
                    .all(|b| b.get("type").and_then(|v| v.as_str()) == Some("compact"))
        }) {
            continue;
        }
        let body = render_message(msg);
        if body.is_empty() {
            continue;
        }
        count += 1;
        let who = if msg.role == "user" {
            "User"
        } else {
            "Assistant"
        };
        parts.push(format!("### {who}\n{body}"));
    }
    let joined = parts.join("\n\n");
    let raw_chars = joined.chars().count();
    let clipped = if raw_chars > MAX_TRANSCRIPT_CHARS {
        let keep_tail = MAX_TRANSCRIPT_CHARS.saturating_sub(2_000);
        let head: String = joined.chars().take(1_800).collect();
        let tail: String = joined
            .chars()
            .skip(raw_chars.saturating_sub(keep_tail))
            .collect();
        format!("{head}\n\n[… earlier middle turns omitted for length …]\n\n{tail}")
    } else {
        joined
    };
    (clipped, count, raw_chars)
}

fn render_message(msg: &Message) -> String {
    let mut lines: Vec<String> = Vec::new();
    let blocks = msg.content.as_array().map(Vec::as_slice).unwrap_or(&[]);
    for block in blocks {
        let kind = block.get("type").and_then(|v| v.as_str()).unwrap_or("");
        match kind {
            "text" => {
                if let Some(t) = block.get("text").and_then(|v| v.as_str()) {
                    let trimmed = t.trim();
                    if !trimmed.is_empty() {
                        lines.push(trimmed.to_string());
                    }
                }
            }
            "file" => {
                let name = block.get("name").and_then(|v| v.as_str()).unwrap_or("file");
                let path = block.get("path").and_then(|v| v.as_str());
                match path {
                    Some(p) if !p.is_empty() => {
                        lines.push(format!("[Attached file: {name} ({p})]"))
                    }
                    _ => lines.push(format!("[Attached file: {name}]")),
                }
            }
            "tool" => {
                let name = block.get("name").and_then(|v| v.as_str()).unwrap_or("tool");
                let status = block.get("status").and_then(|v| v.as_str()).unwrap_or("");
                let input = block
                    .get("input")
                    .map(|v| clip(&v.to_string(), 240))
                    .unwrap_or_default();
                let mut note = format!("[Tool {name} ({status}): {input}]");
                if let Some(err) = block.get("error").and_then(|v| v.as_str()) {
                    if !err.trim().is_empty() {
                        note.push_str(&format!(" error={}", clip(err.trim(), 200)));
                    }
                } else if let Some(out) = block.get("output").and_then(|v| v.as_str()) {
                    if !out.trim().is_empty() {
                        note.push_str(&format!(" -> {}", clip(out.trim(), 320)));
                    }
                }
                lines.push(note);
            }
            _ => {}
        }
    }
    lines.join("\n")
}

fn clip(text: &str, max_chars: usize) -> String {
    let mut out: String = text.chars().take(max_chars).collect();
    if text.chars().count() > max_chars {
        out.push('…');
    }
    out
}

/// Ask the resolved model/account to summarize `transcript_text`.
pub fn summarize(
    base: &ChatRequest,
    transcript_text: &str,
    focus: Option<&str>,
    count: usize,
    before_chars: usize,
) -> Result<CompactResult, String> {
    let focus_line = focus
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| format!("\n\nSpecial focus requested by the user: {s}"))
        .unwrap_or_default();
    let user_prompt = format!(
        "Compact the following conversation transcript into a clear handoff summary.{focus_line}\n\n---\n{transcript_text}"
    );
    let request = ChatRequest {
        kind: base.kind,
        base_url: base.base_url.clone(),
        api_key: base.api_key.clone(),
        model: base.model.clone(),
        system: SYSTEM.to_string(),
        messages: vec![Turn::User(UserTurn {
            text: user_prompt,
            files: Vec::new(),
        })],
        tools: Vec::new(),
        temperature: None,
        max_output_tokens: None,
        effort: Some(Effort::Low),
        session: base.session.clone(),
        account: base.account.clone(),
    };
    let prompt_chars =
        request.system.len() + request.messages.iter().map(Turn::chars).sum::<usize>();
    let cancel = Arc::new(AtomicBool::new(false));
    let mut text = String::new();
    let outcome = provider::stream_chat(&request, &cancel, &mut |delta| {
        if let Delta::Text(chunk) = delta {
            text.push_str(&chunk);
            if text.chars().count() >= MAX_SUMMARY_CHARS {
                cancel.store(true, Ordering::Relaxed);
            }
        }
    })
    .map_err(|e| e.message)?;
    let summary = clip(text.trim(), MAX_SUMMARY_CHARS);
    if summary.is_empty() {
        return Err("the model returned an empty compaction summary".into());
    }
    let after_chars = summary.chars().count();
    let usage = if outcome.usage.is_empty() {
        provider::Usage {
            input: (prompt_chars / 4) as i64,
            output: (after_chars / 4).max(1) as i64,
            ..Default::default()
        }
    } else {
        outcome.usage
    };
    Ok(CompactResult {
        summary,
        count,
        before_chars,
        after_chars,
        usage,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn msg(id: i64, role: &str, text: &str) -> Message {
        Message {
            id,
            conversation_id: "c1".into(),
            role: role.into(),
            content: json!([{ "type": "text", "text": text }]),
            provider_id: None,
            model: String::new(),
            input_tokens: 0,
            output_tokens: 0,
            cache_read_tokens: 0,
            context_tokens: 0,
            writing_ms: 0,
            estimated_cost: 0,
            status: "done".into(),
            error: String::new(),
            created_at: 0,
            finished_at: Some(0),
            user_id: None,
        }
    }

    #[test]
    fn transcript_skips_prior_compacted_and_compact_markers() {
        let mut marker = msg(3, "assistant", "");
        marker.content = json!([{ "type": "compact", "summary": "old", "count": 2 }]);
        let msgs = vec![
            msg(1, "user", "First question"),
            msg(2, "assistant", "First answer"),
            marker,
            msg(4, "user", "Second question"),
            msg(5, "assistant", "Second answer"),
        ];
        let (text, count, _) = transcript(&msgs, 3, "Earlier summary text");
        assert_eq!(count, 2);
        assert!(text.contains("Earlier summary text"));
        assert!(!text.contains("First question"));
        assert!(text.contains("Second question"));
        assert!(text.contains("Second answer"));
    }
}
