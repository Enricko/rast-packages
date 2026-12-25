//! Commands a message may start with: `/plan Build a profile site`.
//!
//! Typing `/` in the chat box lists them (`GET /api/ai/options`,
//! `commands`): RAST AI's own, then the skills administrators wrote (each
//! under its name in lowercase with dashes). A message that starts with one
//! carries it as a `command` block with its instructions, and the model
//! reads them with that message ([`crate::files::user_turn`]). `/new` is the
//! window's own: it starts a new chat and is never sent.

use serde::Serialize;
use serde_json::{json, Value};
use sqlx::SqlitePool;

#[derive(Debug, Clone, Serialize)]
pub struct Command {
    pub name: String,
    pub description: String,
    /// An icon of RAST's set.
    pub icon: &'static str,
    /// `action` (the window's own), `builtin` or `skill`.
    pub kind: &'static str,
    #[serde(skip)]
    pub instructions: String,
}

/// RAST AI's own commands: name, what it does, icon, instructions.
const BUILT_IN: [(&str, &str, &str, &str); 8] = [
    ("new", "Start a new chat", "compose", ""),
    (
        "compact",
        "Summarize earlier messages to free context",
        "layers",
        "",
    ),
    (
        "goal",
        "Keep working until the goal is completely done",
        "clock",
        "Treat this message as a goal. Work on it step by step and check each result, without stopping to \
         report progress, until it is completely done or you need the person's answer (ask with the ask \
         tool then). At the end, say what was done and how you checked it.",
    ),
    (
        "plan",
        "Plan carefully before doing the task",
        "list",
        "Plan before doing anything: look at what is there first, ask with the ask tool about the choices \
         that are still open, then write a short numbered plan. Carry it out step by step and check each \
         step before the next.",
    ),
    (
        "interview",
        "Ask me questions to agree on a plan first",
        "users",
        "Interview the person before doing any work: ask with the ask tool, a few questions at a time, \
         about the goal, what must be true when it is done, constraints and open choices, until the plan \
         is clear. Then sum the plan up in a few lines and ask whether to start.",
    ),
    (
        "browser",
        "Use the browser for this",
        "browser",
        "Use the browser tool for this: open the pages, click and type as a person would, and read what \
         they show, rather than only searching or fetching pages.",
    ),
    (
        "remember",
        "Save what matters from this chat to memory",
        "memory",
        "Look back over this chat and save to memory, with the memory tool, what will help in later \
         chats: who the person is and how they like to work, their projects, setup, decisions and \
         corrections. Replace memories that changed instead of adding duplicates, then list in a few \
         words what you saved.",
    ),
    (
        "search",
        "Search the web first",
        "search",
        "Search the web first for current information on this, read the best pages, and name the pages \
         you used.",
    ),
];

/// A skill's name as a command: lowercase, words joined by dashes.
pub fn slug(name: &str) -> String {
    let mut out = String::new();
    for c in name.trim().chars() {
        if c.is_alphanumeric() {
            out.extend(c.to_lowercase());
        } else if !out.ends_with('-') && !out.is_empty() {
            out.push('-');
        }
    }
    out.trim_end_matches('-').to_string()
}

/// Every command, RAST AI's own first; a skill named like one of them
/// takes its place.
pub async fn list(pool: &SqlitePool) -> Vec<Command> {
    let skills: Vec<Command> = crate::skills(pool)
        .await
        .unwrap_or_default()
        .into_iter()
        .filter(|skill| skill.enabled && skill.user_invocable)
        .filter_map(|skill| {
            let name = slug(&skill.name);
            (!name.is_empty() && name != "new" && name != "compact").then(|| Command {
                name,
                description: if skill.description.trim().is_empty() {
                    skill.name.clone()
                } else {
                    skill.description.trim().to_string()
                },
                icon: "sparkle",
                kind: "skill",
                instructions: skill.instructions.trim().to_string(),
            })
        })
        .collect();
    let mut out: Vec<Command> = BUILT_IN
        .iter()
        .filter(|(name, ..)| !skills.iter().any(|s| s.name == *name))
        .map(|(name, description, icon, instructions)| Command {
            name: (*name).to_string(),
            description: (*description).to_string(),
            icon,
            kind: if instructions.is_empty() {
                "action"
            } else {
                "builtin"
            },
            instructions: (*instructions).to_string(),
        })
        .collect();
    let mut seen: Vec<String> = Vec::new();
    for skill in skills {
        if !seen.contains(&skill.name) {
            seen.push(skill.name.clone());
            out.push(skill);
        }
    }
    out
}

/// The command `text` starts with (`/name` then a space or the end).
pub fn named(text: &str) -> Option<String> {
    let rest = text.trim_start().strip_prefix('/')?;
    let name: String = rest.chars().take_while(|c| !c.is_whitespace()).collect();
    (!name.is_empty()).then(|| name.to_lowercase())
}

/// The block for the command a message starts with, if it names one that
/// carries instructions.
pub async fn block_for(pool: &SqlitePool, text: &str) -> Option<Value> {
    let name = named(text)?;
    let command = list(pool)
        .await
        .into_iter()
        .find(|c| c.name == name && !c.instructions.is_empty())?;
    Some(json!({
        "type": "command",
        "name": command.name,
        "kind": command.kind,
        "instructions": command.instructions,
    }))
}

/// How the model reads a command block with the message.
pub fn note(block: &Value) -> Option<String> {
    let name = block.get("name")?.as_str()?;
    let instructions = block.get("instructions")?.as_str()?.trim();
    (!instructions.is_empty()).then(|| {
        format!("[The person started this message with /{name}. Follow these instructions for it: {instructions}]")
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn commands_are_named_by_their_first_word() {
        assert_eq!(named("/plan Build a site").as_deref(), Some("plan"));
        assert_eq!(named("  /Plan").as_deref(), Some("plan"));
        assert_eq!(named("/ plan"), None);
        assert_eq!(named("plan /x"), None);
        assert_eq!(slug("Code review (strict)"), "code-review-strict");
        assert_eq!(slug("  Résumé writer "), "résumé-writer");
        let block = json!({"type": "command", "name": "plan", "instructions": "Plan first."});
        assert_eq!(
            note(&block).unwrap(),
            "[The person started this message with /plan. Follow these instructions for it: Plan first.]"
        );
    }
}
