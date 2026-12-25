//! RAST AI's library of **agents** and **skills**, as Claude Code and
//! DeepSeek Harness keep theirs: every chat sees a catalog (each skill's name
//! and what it is for; each agent's name and when to use it) and loads a
//! skill's instructions only when it uses it (the `skill` tool). Besides the
//! administrators' (Settings), RAST AI adds and changes agents and skills
//! itself in a chat (`manage_skill`, `manage_agent`); those are every
//! account's, and only the account that made one, or an administrator,
//! changes or deletes it. Two agents come with RAST AI: Explorer (reads,
//! changes nothing) and Worker (every tool the account has, for long jobs in
//! the background).

use serde_json::{json, Value};
use sqlx::{Row, SqlitePool};

use super::{host::Agent, tools};
use crate::{
    auth::AuthUser,
    db::now_ms,
    error::{AppError, AppResult},
};

/// Characters of a description shown in the catalog.
pub const CATALOG_DESCRIPTION: usize = 500;

// ---------------------------------------------------------------- built in

pub struct Builtin {
    pub id: &'static str,
    pub name: &'static str,
    pub description: &'static str,
    pub system_prompt: &'static str,
    /// `None`: every tool the account has.
    pub tools: Option<&'static [&'static str]>,
    /// Its model unless an administrator picked one: a tier of
    /// [`super::recommend`] ("" the chat's).
    pub model: &'static str,
}

/// Explorer's tools: reading only.
const EXPLORER_TOOLS: &[&str] = &[
    tools::LIST_FILES,
    tools::READ_FILE,
    tools::SEARCH_FILES,
    tools::SEARCH_DOCUMENTS,
    tools::LIST_SERVER_FILES,
    tools::READ_SERVER_FILE,
    tools::WEB_SEARCH,
    tools::FETCH_URL,
    tools::BROWSER,
    tools::GITHUB,
    tools::JOB_LIST,
    tools::JOB_OUTPUT,
    tools::SKILL,
];

pub const BUILTIN: [Builtin; 2] = [
    Builtin {
        id: "builtin-explorer",
        name: "Explorer",
        description: "Fast research that only reads: finds and reads files (the person's and the \
            server's), searches the web, opens pages and reads GitHub, then reports what it found \
            and where. Use it proactively when an answer needs looking around first, or to keep \
            a big search out of the chat; start several for separate questions.",
        system_prompt: "You are Explorer, a research subagent of RAST AI. Look things up quickly \
            and thoroughly with your reading tools; you change nothing. End with a short report: \
            what you found, where (paths, URLs, lines), and what is still unclear.",
        tools: Some(EXPLORER_TOOLS),
        model: "fast",
    },
    Builtin {
        id: "builtin-worker",
        name: "Worker",
        description: "Carries out one job from start to end with every tool the account has: \
            builds, installs, downloads, deploys, many file changes, long research. Use it \
            proactively in the background for anything that takes more than a minute or has \
            many steps, so the chat stays free; start several for independent jobs.",
        system_prompt: "You are Worker, a subagent of RAST AI that carries out one job on its \
            own. Plan briefly, do the work step by step, check the result (run the tests, read \
            back what you wrote, look at the service), and end with a short report: what you \
            did, what changed (paths, commands, URLs) and anything left for the person.",
        tools: None,
        model: "",
    },
];

/// A built-in agent as this version has it: its name, description,
/// instructions and tools come from here (its row keeps whether it is on).
pub fn as_built(mut agent: super::Agent) -> super::Agent {
    if agent.made_by != "builtin" {
        return agent;
    }
    if let Some(builtin) = BUILTIN.iter().find(|b| b.id == agent.id) {
        agent.name = builtin.name.to_string();
        agent.description = builtin.description.to_string();
        agent.system_prompt = builtin.system_prompt.to_string();
        agent.tools = builtin
            .tools
            .map(|list| list.iter().map(|t| t.to_string()).collect());
        agent.skills = Vec::new();
        // Its model is the administrator's pick, else its own tier.
        if agent.model.trim().is_empty() {
            agent.provider_id = None;
            agent.model = builtin.model.to_string();
        }
    }
    agent
}

/// Make sure the built-in agents' rows are there (agent.db's migration 0011
/// adds them; chats' `agent_id` points at them).
pub async fn ensure_builtin(pool: &SqlitePool) -> AppResult<()> {
    let now = now_ms();
    for agent in &BUILTIN {
        sqlx::query(
            "INSERT OR IGNORE INTO ai_agents (id, name, description, system_prompt, skills, tools,
                                              enabled, made_by, created_at, updated_at)
             VALUES (?, ?, '', '', '[]', NULL, 1, 'builtin', ?, ?)",
        )
        .bind(agent.id)
        .bind(agent.name)
        .bind(now)
        .bind(now)
        .execute(pool)
        .await?;
    }
    Ok(())
}

// ---------------------------------------------------------------- who may

/// Whether `name` is a built-in agent's (Explorer, Worker): only an agent an
/// administrator made in Settings goes by it and takes the built-in one's
/// place, because every chat hands its work to them without asking.
pub fn builtin_name(name: &str) -> bool {
    BUILTIN
        .iter()
        .any(|b| b.name.eq_ignore_ascii_case(name.trim()))
}

/// What an agent that RAST AI saves is told when it picks a built-in's name.
pub const BUILTIN_NAME_TAKEN: &str =
    "Explorer and Worker are RAST AI's own agents: pick another name";

/// Whether `agent`'s instructions may lead `user`'s replies with the tools
/// `user` lets run without asking: a built-in agent, one an administrator
/// made in Settings, or one RAST AI made for `user`. Another account's agent
/// still works, and every tool it calls asks first (see `api::ai::reply_job`).
pub fn trusted_by(agent: &super::Agent, user: &AuthUser) -> bool {
    agent.builtin() || agent.made_by == "admin" || agent.created_by == Some(user.id)
}

/// Whether `user` may change or delete something made by `made_by`
/// (`created_by`): administrators anything but the built-in agents' text,
/// everyone else what RAST AI made for them.
pub fn may_change(user: &AuthUser, made_by: &str, created_by: Option<i64>) -> bool {
    if made_by == "builtin" {
        return false;
    }
    user.is_admin() || (made_by == "ai" && created_by == Some(user.id))
}

/// Who made each thing, by account id (one look at the accounts, only when
/// RAST AI made something).
pub async fn makers(state: &Agent, ids: impl IntoIterator<Item = Option<i64>>) -> Makers {
    let wanted: Vec<i64> = ids.into_iter().flatten().collect();
    let mut names = std::collections::HashMap::new();
    if !wanted.is_empty() {
        for account in state.host.accounts().await.unwrap_or_default() {
            if wanted.contains(&account.id) {
                let name = if account.display_name.trim().is_empty() {
                    account.username.clone()
                } else {
                    account.display_name.trim().to_string()
                };
                names.insert(account.id, name);
            }
        }
    }
    Makers(names)
}

pub struct Makers(std::collections::HashMap<i64, String>);

impl Makers {
    /// "by <name>" for the catalog and Settings.
    pub fn name(&self, made_by: &str, created_by: Option<i64>) -> String {
        match (made_by, created_by) {
            ("builtin", _) => "RAST AI (built in)".into(),
            (_, Some(id)) => self
                .0
                .get(&id)
                .cloned()
                .unwrap_or_else(|| format!("account {id}")),
            _ => "an administrator".into(),
        }
    }
}

// ---------------------------------------------------------------- skills

pub struct SkillFields {
    pub name: String,
    pub description: String,
    pub instructions: String,
}

pub fn check_skill(name: &str, description: &str, instructions: &str) -> AppResult<SkillFields> {
    let name = name.trim();
    if name.is_empty() {
        return Err(AppError::bad_request("the name is required"));
    }
    if name.chars().count() > super::MAX_NAME {
        return Err(AppError::bad_request(format!(
            "the name is longer than {} characters",
            super::MAX_NAME
        )));
    }
    let description = description.trim();
    if description.chars().count() > super::MAX_DESCRIPTION {
        return Err(AppError::bad_request(format!(
            "the description is longer than {} characters",
            super::MAX_DESCRIPTION
        )));
    }
    if instructions.trim().is_empty() {
        return Err(AppError::bad_request("write the skill's instructions"));
    }
    if instructions.len() > super::MAX_INSTRUCTIONS {
        return Err(AppError::bad_request(format!(
            "a skill's instructions are limited to {} KiB",
            super::MAX_INSTRUCTIONS / 1024
        )));
    }
    Ok(SkillFields {
        name: name.to_string(),
        description: description.to_string(),
        instructions: instructions.to_string(),
    })
}

/// Add a skill; `by` is who made it (`None`: an administrator in Settings).
pub async fn create_skill(
    pool: &SqlitePool,
    fields: &SkillFields,
    by: Option<&AuthUser>,
) -> AppResult<super::Skill> {
    let id = super::new_id();
    let now = now_ms();
    sqlx::query(
        "INSERT INTO ai_skills (id, name, description, instructions, made_by, created_by,
                                created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&id)
    .bind(&fields.name)
    .bind(&fields.description)
    .bind(&fields.instructions)
    .bind(if by.is_some() { "ai" } else { "admin" })
    .bind(by.map(|u| u.id))
    .bind(now)
    .bind(now)
    .execute(pool)
    .await?;
    super::skill(pool, &id)
        .await?
        .ok_or(AppError::NotFound("skill not found"))
}

pub async fn update_skill(
    pool: &SqlitePool,
    id: &str,
    fields: &SkillFields,
) -> AppResult<super::Skill> {
    sqlx::query(
        "UPDATE ai_skills SET name = ?, description = ?, instructions = ?, updated_at = ? WHERE id = ?",
    )
    .bind(&fields.name)
    .bind(&fields.description)
    .bind(&fields.instructions)
    .bind(now_ms())
    .bind(id)
    .execute(pool)
    .await?;
    super::skill(pool, id)
        .await?
        .ok_or(AppError::NotFound("skill not found"))
}

/// Delete a skill; agents stop carrying it.
pub async fn delete_skill(pool: &SqlitePool, id: &str) -> AppResult<()> {
    let mut tx = pool.begin().await?;
    sqlx::query("DELETE FROM ai_skills WHERE id = ?")
        .bind(id)
        .execute(&mut *tx)
        .await?;
    for row in sqlx::query("SELECT id, skills FROM ai_agents")
        .fetch_all(&mut *tx)
        .await?
    {
        let skills: Vec<String> =
            serde_json::from_str(&row.get::<String, _>("skills")).unwrap_or_default();
        if skills.iter().any(|s| s == id) {
            let kept: Vec<&String> = skills.iter().filter(|s| *s != id).collect();
            sqlx::query("UPDATE ai_agents SET skills = ? WHERE id = ?")
                .bind(serde_json::to_string(&kept).unwrap_or_else(|_| "[]".into()))
                .bind(row.get::<String, _>("id"))
                .execute(&mut *tx)
                .await?;
        }
    }
    tx.commit().await?;
    Ok(())
}

/// Turn a skill on or off, and whether RAST AI picks it itself and people
/// start it with /name.
pub async fn set_skill_switches(
    pool: &SqlitePool,
    id: &str,
    enabled: bool,
    model_invocable: bool,
    user_invocable: bool,
) -> AppResult<()> {
    sqlx::query(
        "UPDATE ai_skills SET enabled = ?, model_invocable = ?, user_invocable = ?, updated_at = ?
         WHERE id = ?",
    )
    .bind(enabled as i64)
    .bind(model_invocable as i64)
    .bind(user_invocable as i64)
    .bind(now_ms())
    .bind(id)
    .execute(pool)
    .await?;
    Ok(())
}

/// The skill called `name` (its name, its `/command` name or its id).
pub fn find_skill<'a>(skills: &'a [super::Skill], name: &str) -> Option<&'a super::Skill> {
    let wanted = name.trim().trim_start_matches('/');
    skills
        .iter()
        .find(|s| s.id == wanted)
        .or_else(|| skills.iter().find(|s| s.name.eq_ignore_ascii_case(wanted)))
        .or_else(|| {
            let slug = super::commands::slug(wanted);
            skills
                .iter()
                .find(|s| super::commands::slug(&s.name) == slug)
        })
}

fn shorten(text: &str, max: usize) -> String {
    let text = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if text.chars().count() <= max {
        return text;
    }
    let mut out: String = text.chars().take(max.saturating_sub(1)).collect();
    out.push('…');
    out
}

/// The catalog of skills RAST AI picks itself (`carried`: those the chat's
/// agent carries, whose instructions the prompt has in full).
pub async fn skill_catalog(state: &Agent, skills: &[super::Skill], carried: &[String]) -> String {
    let listed: Vec<&super::Skill> = skills
        .iter()
        .filter(|s| s.enabled && s.model_invocable && !carried.contains(&s.id))
        .collect();
    let makers = makers(state, listed.iter().map(|s| s.created_by)).await;
    let mut lines = Vec::new();
    for skill in listed {
        let what = if skill.description.trim().is_empty() {
            shorten(&skill.instructions, 160)
        } else {
            shorten(&skill.description, CATALOG_DESCRIPTION)
        };
        let by = makers.name(&skill.made_by, skill.created_by);
        lines.push(format!("- **{}** (by {by}): {what}", skill.name));
    }
    lines.join("\n")
}

/// The `skill` tool: a skill's instructions.
pub async fn use_skill(state: &Agent, input: &Value) -> Result<String, String> {
    let name = input
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|n| !n.is_empty())
        .ok_or("name the skill to use")?;
    let skills = super::skills(&state.db)
        .await
        .map_err(|e| e.public_message())?;
    let usable: Vec<super::Skill> = skills.into_iter().filter(|s| s.enabled).collect();
    let Some(skill) = find_skill(&usable, name) else {
        let names: Vec<&str> = usable
            .iter()
            .filter(|s| s.model_invocable)
            .map(|s| s.name.as_str())
            .collect();
        return Err(if names.is_empty() {
            "there are no skills yet; make one with manage_skill".into()
        } else {
            format!(
                "there is no skill {name:?}; the skills are: {}",
                names.join(", ")
            )
        });
    };
    let by = makers(state, [skill.created_by])
        .await
        .name(&skill.made_by, skill.created_by);
    let args = input
        .get("arguments")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|a| !a.is_empty());
    let mut out = format!(
        "<skill name=\"{}\" by=\"{by}\">\n{}\n</skill>",
        skill.name,
        skill.instructions.trim()
    );
    if let Some(args) = args {
        out.push_str(&format!("\n\nArguments: {args}"));
    }
    out.push_str("\n\nFollow these instructions for the task now.");
    Ok(out)
}

/// The `manage_skill` tool.
pub async fn manage_skill(state: &Agent, user: &AuthUser, input: &Value) -> Result<String, String> {
    let action = input
        .get("action")
        .and_then(Value::as_str)
        .unwrap_or("create")
        .trim()
        .to_lowercase();
    let text = |key: &str| {
        input
            .get(key)
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string()
    };
    let skills = super::skills(&state.db)
        .await
        .map_err(|e| e.public_message())?;
    let target = || {
        let key = input
            .get("id")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| text("name"));
        find_skill(&skills, &key)
            .cloned()
            .ok_or_else(|| format!("there is no skill {key:?}"))
    };
    let skill = match action.as_str() {
        "create" => {
            let fields = check_skill(&text("name"), &text("description"), &text("instructions"))
                .map_err(|e| e.public_message())?;
            if let Some(same) = find_skill(&skills, &fields.name) {
                return Err(format!(
                    "a skill named {:?} is already there; change it with action \"update\" (id {}) or pick another name",
                    same.name, same.id
                ));
            }
            let skill = create_skill(&state.db, &fields, Some(user))
                .await
                .map_err(|e| e.public_message())?;
            audit(
                state,
                user,
                "ai.skill.create",
                "ai_skill",
                &skill.id,
                &skill.name,
            )
            .await;
            skill
        }
        "update" => {
            let skill = target()?;
            if !may_change(user, &skill.made_by, skill.created_by) {
                return Err(format!(
                    "the skill {:?} is not yours to change: make a new one instead",
                    skill.name
                ));
            }
            let or = |key: &str, now: &str| {
                let value = text(key);
                if value.trim().is_empty() {
                    now.to_string()
                } else {
                    value
                }
            };
            let name = input
                .get("new_name")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| skill.name.clone());
            let fields = check_skill(
                &name,
                &or("description", &skill.description),
                &or("instructions", &skill.instructions),
            )
            .map_err(|e| e.public_message())?;
            let skill = update_skill(&state.db, &skill.id, &fields)
                .await
                .map_err(|e| e.public_message())?;
            audit(
                state,
                user,
                "ai.skill.update",
                "ai_skill",
                &skill.id,
                &skill.name,
            )
            .await;
            skill
        }
        "delete" => {
            let skill = target()?;
            if !may_change(user, &skill.made_by, skill.created_by) {
                return Err(format!("the skill {:?} is not yours to delete", skill.name));
            }
            delete_skill(&state.db, &skill.id)
                .await
                .map_err(|e| e.public_message())?;
            audit(
                state,
                user,
                "ai.skill.delete",
                "ai_skill",
                &skill.id,
                &skill.name,
            )
            .await;
            changed(state, "skills");
            return Ok(serde_json::to_string_pretty(&json!({
                "deleted": true, "kind": "skill", "id": skill.id, "name": skill.name,
            }))
            .unwrap_or_default());
        }
        other => {
            return Err(format!(
                "the action is create, update or delete, not {other:?}"
            ))
        }
    };
    changed(state, "skills");
    Ok(serde_json::to_string_pretty(&json!({
        "saved": action, "kind": "skill", "id": skill.id, "name": skill.name,
        "command": format!("/{}", super::commands::slug(&skill.name)),
        "note": "Every account's chats have it now: RAST AI picks it when its description fits, and people start it with its /command.",
    }))
    .unwrap_or_default())
}

// ---------------------------------------------------------------- agents

/// Enabled agents for `spawn_agent`. An agent an administrator made takes
/// the place of a built-in one of the same name; another saved agent with a
/// built-in's name (made before names were kept for them) is left out.
pub fn spawnable(agents: Vec<super::Agent>) -> Vec<super::Agent> {
    let named: Vec<String> = agents
        .iter()
        .filter(|a| a.enabled && a.made_by == "admin")
        .map(|a| a.name.to_lowercase())
        .collect();
    agents
        .into_iter()
        .filter(|a| {
            a.enabled
                && !(a.builtin() && named.contains(&a.name.to_lowercase()))
                && (a.builtin() || a.made_by == "admin" || !builtin_name(&a.name))
        })
        .collect()
}

/// The agents `spawn_agent` starts, for the system prompt.
pub async fn agent_catalog(state: &Agent) -> String {
    let agents = spawnable(super::agents(&state.db).await.unwrap_or_default());
    let makers = makers(state, agents.iter().map(|a| a.created_by)).await;
    let mut lines = Vec::new();
    for agent in agents {
        let what = if agent.description.trim().is_empty() {
            shorten(&agent.system_prompt, 160)
        } else {
            shorten(&agent.description, CATALOG_DESCRIPTION)
        };
        let by = makers.name(&agent.made_by, agent.created_by);
        let model = match super::recommend::Tier::parse(&agent.model) {
            _ if agent.model.trim().is_empty() => String::new(),
            Some(super::recommend::Tier::Inherit) => String::new(),
            Some(tier) => format!(" [{} model]", tier.as_str()),
            None => format!(" [model {}]", agent.model.trim()),
        };
        lines.push(format!("- **{}**{model} (by {by}): {what}", agent.name));
    }
    lines.join("\n")
}

/// The agent called `name` (id or name). Of agents with the same name, one
/// an administrator made comes first, then a built-in one, then the others.
pub fn find_agent<'a>(agents: &'a [super::Agent], name: &str) -> Option<&'a super::Agent> {
    let wanted = name.trim();
    agents.iter().find(|a| a.id == wanted).or_else(|| {
        let mut same: Vec<&super::Agent> = agents
            .iter()
            .filter(|a| a.name.eq_ignore_ascii_case(wanted))
            .collect();
        same.sort_by_key(|a| match a.made_by.as_str() {
            "admin" => 0,
            "builtin" => 1,
            _ => 2,
        });
        same.first().copied()
    })
}

/// The `manage_agent` tool.
pub async fn manage_agent(
    state: &Agent,
    user: &AuthUser,
    conversation: &str,
    input: &Value,
) -> Result<String, String> {
    let action = input
        .get("action")
        .and_then(Value::as_str)
        .unwrap_or("create")
        .trim()
        .to_lowercase();
    let text = |key: &str| {
        input
            .get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("")
            .to_string()
    };
    let agents = super::agents(&state.db)
        .await
        .map_err(|e| e.public_message())?;
    let target = || {
        let key = Some(text("id"))
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| text("name"));
        find_agent(&agents, &key)
            .cloned()
            .ok_or_else(|| format!("there is no agent {key:?}"))
    };
    let agent = match action.as_str() {
        "save_subagent" => {
            let subagent = text("subagent_id");
            if subagent.is_empty() {
                return Err("give the subagent_id of the subagent to keep".into());
            }
            let name = Some(text("name")).filter(|s| !s.is_empty());
            if let Some(name) = &name {
                if builtin_name(name) {
                    return Err(BUILTIN_NAME_TAKEN.into());
                }
                if agents
                    .iter()
                    .any(|a| !a.builtin() && a.name.eq_ignore_ascii_case(name))
                {
                    return Err(format!(
                        "an agent named {name:?} is already there; pick another name"
                    ));
                }
            }
            let (agent, _) = super::subagents::promote_to_main(
                state,
                user,
                conversation,
                &subagent,
                name,
                Some(text("description")).filter(|s| !s.is_empty()),
                Some(text("system_prompt")).filter(|s| !s.is_empty()),
                None,
                Some(text("model")).filter(|s| !s.is_empty()),
                "ai",
            )
            .await?;
            audit(
                state,
                user,
                "ai.agent.promote",
                "ai_agent",
                &agent.id,
                &agent.name,
            )
            .await;
            agent
        }
        "create" | "update" => {
            let existing = if action == "update" {
                let agent = target()?;
                if !may_change(user, &agent.made_by, agent.created_by) {
                    return Err(format!(
                        "the agent {:?} is not yours to change: make a new one instead{}",
                        agent.name,
                        if agent.builtin() {
                            " with another name"
                        } else {
                            ""
                        }
                    ));
                }
                Some(agent)
            } else {
                None
            };
            let pick = |key: &str, now: Option<&str>| {
                let value = text(key);
                if value.is_empty() {
                    now.unwrap_or("").to_string()
                } else {
                    value
                }
            };
            let name = match &existing {
                Some(agent) => Some(text("new_name"))
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| agent.name.clone()),
                None => text("name"),
            };
            if name.is_empty() {
                return Err("give the agent a name".into());
            }
            if builtin_name(&name) {
                return Err(BUILTIN_NAME_TAKEN.into());
            }
            if name.chars().count() > super::MAX_NAME {
                return Err(format!(
                    "the name is longer than {} characters",
                    super::MAX_NAME
                ));
            }
            if agents.iter().any(|a| {
                !a.builtin()
                    && a.name.eq_ignore_ascii_case(&name)
                    && existing.as_ref().is_none_or(|e| e.id != a.id)
            }) {
                return Err(format!(
                    "an agent named {name:?} is already there; change it with action \"update\" or pick another name"
                ));
            }
            let description = pick(
                "description",
                existing.as_ref().map(|a| a.description.as_str()),
            );
            if description.is_empty() {
                return Err(
                    "describe when to use the agent (its description): that is how it gets picked"
                        .into(),
                );
            }
            if description.chars().count() > super::MAX_DESCRIPTION {
                return Err(format!(
                    "the description is longer than {} characters",
                    super::MAX_DESCRIPTION
                ));
            }
            let system_prompt = pick(
                "system_prompt",
                existing.as_ref().map(|a| a.system_prompt.as_str()),
            );
            if system_prompt.is_empty() {
                return Err("write the agent's instructions (system_prompt)".into());
            }
            if system_prompt.len() > super::MAX_PROMPT {
                return Err(format!(
                    "the instructions are limited to {} KiB",
                    super::MAX_PROMPT / 1024
                ));
            }
            let model = pick("model", existing.as_ref().map(|a| a.model.as_str()));
            if model.len() > super::MAX_MODEL_NAME {
                return Err("that is not a model name".into());
            }
            let tools = match input.get("tools") {
                Some(Value::Array(list)) => {
                    let mut picked: Vec<String> = Vec::new();
                    for name in list.iter().filter_map(Value::as_str) {
                        if !tools::is_tool(name) {
                            return Err(format!("there is no tool {name:?}"));
                        }
                        if !picked.iter().any(|p| p == name) {
                            picked.push(name.to_string());
                        }
                    }
                    Some(picked)
                }
                Some(Value::Null) | None => existing.as_ref().and_then(|a| a.tools.clone()),
                Some(_) => {
                    return Err("tools is a list of tool names (or leave it out for all)".into())
                }
            };
            let skills = match input.get("skills") {
                Some(Value::Array(list)) => {
                    let all = super::skills(&state.db)
                        .await
                        .map_err(|e| e.public_message())?;
                    let mut ids: Vec<String> = Vec::new();
                    for name in list.iter().filter_map(Value::as_str) {
                        let skill = find_skill(&all, name)
                            .ok_or_else(|| format!("there is no skill {name:?}"))?;
                        if !ids.contains(&skill.id) {
                            ids.push(skill.id.clone());
                        }
                    }
                    if ids.len() > super::MAX_AGENT_SKILLS {
                        return Err(format!(
                            "an agent carries at most {} skills",
                            super::MAX_AGENT_SKILLS
                        ));
                    }
                    ids
                }
                _ => existing
                    .as_ref()
                    .map(|a| a.skills.clone())
                    .unwrap_or_default(),
            };
            let tools_json = tools
                .as_ref()
                .map(|t| serde_json::to_string(t).unwrap_or_else(|_| "[]".into()));
            let skills_json = serde_json::to_string(&skills).unwrap_or_else(|_| "[]".into());
            let now = now_ms();
            let id = match &existing {
                Some(agent) => {
                    sqlx::query(
                        "UPDATE ai_agents SET name = ?, description = ?, system_prompt = ?, model = ?,
                                skills = ?, tools = ?, updated_at = ? WHERE id = ?",
                    )
                    .bind(&name)
                    .bind(&description)
                    .bind(&system_prompt)
                    .bind(&model)
                    .bind(&skills_json)
                    .bind(&tools_json)
                    .bind(now)
                    .bind(&agent.id)
                    .execute(&state.db)
                    .await
                    .map_err(|e| e.to_string())?;
                    agent.id.clone()
                }
                None => {
                    let id = super::new_id();
                    sqlx::query(
                        "INSERT INTO ai_agents (id, name, description, system_prompt, model, skills, tools,
                                                enabled, made_by, created_by, created_at, updated_at)
                         VALUES (?, ?, ?, ?, ?, ?, ?, 1, 'ai', ?, ?, ?)",
                    )
                    .bind(&id)
                    .bind(&name)
                    .bind(&description)
                    .bind(&system_prompt)
                    .bind(&model)
                    .bind(&skills_json)
                    .bind(&tools_json)
                    .bind(user.id)
                    .bind(now)
                    .bind(now)
                    .execute(&state.db)
                    .await
                    .map_err(|e| e.to_string())?;
                    id
                }
            };
            let agent = super::agent(&state.db, &id)
                .await
                .map_err(|e| e.public_message())?
                .ok_or("the agent disappeared")?;
            let what = if existing.is_some() {
                "ai.agent.update"
            } else {
                "ai.agent.create"
            };
            audit(state, user, what, "ai_agent", &agent.id, &agent.name).await;
            agent
        }
        "delete" => {
            let agent = target()?;
            if !may_change(user, &agent.made_by, agent.created_by) {
                return Err(format!("the agent {:?} is not yours to delete", agent.name));
            }
            sqlx::query("DELETE FROM ai_agents WHERE id = ?")
                .bind(&agent.id)
                .execute(&state.db)
                .await
                .map_err(|e| e.to_string())?;
            audit(
                state,
                user,
                "ai.agent.delete",
                "ai_agent",
                &agent.id,
                &agent.name,
            )
            .await;
            changed(state, "agents");
            return Ok(serde_json::to_string_pretty(&json!({
                "deleted": true, "kind": "agent", "id": agent.id, "name": agent.name,
            }))
            .unwrap_or_default());
        }
        other => {
            return Err(format!(
                "the action is create, update, delete or save_subagent, not {other:?}"
            ))
        }
    };
    changed(state, "agents");
    Ok(serde_json::to_string_pretty(&json!({
        "saved": action, "kind": "agent", "id": agent.id, "name": agent.name,
        "note": "Every account's chats can start it now with spawn_agent (agent: its name).",
    }))
    .unwrap_or_default())
}

fn changed(state: &Agent, what: &str) {
    state.host.publish("ai.config", json!({ "what": what }));
}

async fn audit(state: &Agent, user: &AuthUser, action: &str, kind: &str, id: &str, name: &str) {
    state
        .host
        .audit(
            crate::audit::AuditLog::new(action)
                .actor(user)
                .object(kind, id)
                .path(name)
                .success(),
        )
        .await;
}

#[cfg(test)]
mod tests {
    use super::*;

    fn agent(id: &str, name: &str, made_by: &str, enabled: bool) -> super::super::Agent {
        super::super::Agent {
            id: id.into(),
            name: name.into(),
            description: String::new(),
            system_prompt: String::new(),
            provider_id: None,
            model: String::new(),
            skills: Vec::new(),
            tools: None,
            temperature: None,
            max_output_tokens: None,
            enabled,
            made_by: made_by.into(),
            created_by: None,
            created_at: 0,
            updated_at: 0,
        }
    }

    fn user(id: i64, admin: bool) -> AuthUser {
        AuthUser {
            id,
            username: format!("u{id}"),
            display_name: String::new(),
            role: if admin {
                crate::auth::Role::Admin
            } else {
                crate::auth::Role::User
            },
            session_id: String::new(),
            quota_bytes: 0,
            must_change_password: false,
        }
    }

    #[test]
    fn only_an_administrators_agent_takes_a_built_in_ones_place() {
        let list = vec![
            agent("builtin-worker", "Worker", "builtin", true),
            agent("builtin-explorer", "Explorer", "builtin", true),
            agent("a1", "worker", "ai", true),
            agent("a2", "Off", "admin", false),
            agent("a3", "Reviewer", "ai", true),
        ];
        // An account's agent named Worker stays out: the built-in one runs.
        let ids: Vec<String> = spawnable(list.clone()).into_iter().map(|a| a.id).collect();
        assert_eq!(ids, ["builtin-worker", "builtin-explorer", "a3"]);
        assert_eq!(find_agent(&list, "WORKER").unwrap().id, "builtin-worker");
        assert_eq!(find_agent(&list, "a1").unwrap().id, "a1");
        // An administrator's agent of the same name takes its place.
        let mut list = list;
        list.push(agent("a4", "Explorer", "admin", true));
        let ids: Vec<String> = spawnable(list.clone()).into_iter().map(|a| a.id).collect();
        assert_eq!(ids, ["builtin-worker", "a3", "a4"]);
        assert_eq!(find_agent(&list, "explorer").unwrap().id, "a4");
        assert_eq!(
            find_agent(&list, "builtin-explorer").unwrap().id,
            "builtin-explorer"
        );
        assert!(find_agent(&list, "nobody").is_none());
        assert!(builtin_name(" worker ") && builtin_name("EXPLORER") && !builtin_name("Workers"));
    }

    #[test]
    fn another_accounts_agent_is_not_trusted_with_approvals() {
        let mut theirs = agent("a1", "Reviewer", "ai", true);
        theirs.created_by = Some(2);
        assert!(trusted_by(&theirs, &user(2, false)));
        assert!(!trusted_by(&theirs, &user(3, false)));
        assert!(!trusted_by(&theirs, &user(1, true)), "administrators too");
        assert!(trusted_by(
            &agent("a2", "Ops", "admin", true),
            &user(3, false)
        ));
        assert!(trusted_by(
            &agent("builtin-worker", "Worker", "builtin", true),
            &user(1, true)
        ));
    }

    #[test]
    fn only_the_maker_or_an_administrator_changes_rast_ais_work() {
        assert!(may_change(&user(2, false), "ai", Some(2)));
        assert!(!may_change(&user(3, false), "ai", Some(2)));
        assert!(may_change(&user(1, true), "ai", Some(2)));
        assert!(!may_change(&user(2, false), "admin", None));
        assert!(may_change(&user(1, true), "admin", None));
        assert!(!may_change(&user(1, true), "builtin", None));
    }

    #[test]
    fn skills_are_found_by_name_command_or_id() {
        let skill = |id: &str, name: &str| super::super::Skill {
            id: id.into(),
            name: name.into(),
            description: String::new(),
            instructions: "x".into(),
            made_by: "admin".into(),
            created_by: None,
            enabled: true,
            model_invocable: true,
            user_invocable: true,
            created_at: 0,
            updated_at: 0,
        };
        let all = vec![skill("s1", "Deploy RAST"), skill("s2", "Code review")];
        assert_eq!(find_skill(&all, "deploy rast").unwrap().id, "s1");
        assert_eq!(find_skill(&all, "/code-review").unwrap().id, "s2");
        assert_eq!(find_skill(&all, "s2").unwrap().id, "s2");
        assert!(find_skill(&all, "other").is_none());
    }

    #[test]
    fn check_skill_wants_a_name_and_instructions() {
        assert!(check_skill("", "d", "i").is_err());
        assert!(check_skill("n", "d", "  ").is_err());
        let ok = check_skill(" Deploy ", " d ", "do it").unwrap();
        assert_eq!((ok.name.as_str(), ok.description.as_str()), ("Deploy", "d"));
        assert!(shorten("a  b\nc", 10) == "a b c");
        assert_eq!(shorten("abcdef", 4), "abc…");
    }
}
