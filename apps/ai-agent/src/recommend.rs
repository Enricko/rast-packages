//! Which model suits a kind of work, as Claude Code gives its Explore agent
//! Haiku and the hardest jobs Opus. An agent's model, or `spawn_agent`'s,
//! may name a tier instead of a model: `fast` for lookups and small steps,
//! `strong` for the hardest work, `inherit` for the chat's own model. A
//! tier resolves among the models the chat's provider offers (the same
//! account and plan the chat already uses), leaving out models whose limits
//! are spent on every account that could answer. Administrators may also
//! keep top models across providers, each with what it is good at: a chat's
//! instructions list them for `spawn_agent`, and `auto` takes one with
//! quota left at random.

use std::collections::HashMap;

use serde_json::{json, Value};
use sqlx::SqlitePool;

use super::provider::limits::Quota;
use super::Provider;

/// A kind of work an agent's model may name.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Tier {
    /// A top model with quota left, at random (with none: any model of the
    /// provider with quota left).
    Auto,
    /// The chat's own model.
    Inherit,
    /// Quick and cheap: lookups, reading, small steps.
    Fast,
    /// The most capable: hard reasoning, big changes.
    Strong,
}

impl Tier {
    /// A tier named by an agent's model field ("auto", "fast", "strong",
    /// "inherit"; Claude Code's "haiku" and "opus" mean the same here).
    pub fn parse(text: &str) -> Option<Tier> {
        match text.trim().to_ascii_lowercase().as_str() {
            "auto" => Some(Tier::Auto),
            "inherit" | "same" => Some(Tier::Inherit),
            "fast" | "haiku" => Some(Tier::Fast),
            "strong" | "opus" => Some(Tier::Strong),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Tier::Auto => "auto",
            Tier::Inherit => "inherit",
            Tier::Fast => "fast",
            Tier::Strong => "strong",
        }
    }
}

/// Where the administrators' top models are kept (settings).
pub const TOP_RECOMMENDATIONS_KEY: &str = "ai.top-recommendations";
pub const MAX_TOP_RECOMMENDATIONS: usize = 32;
/// The longest note on a top model.
const MAX_NOTE: usize = 160;

/// A model the administrators recommend for subagents, on any provider,
/// with what it is good at: the chat's instructions list them, the model
/// picks one by the work, and `auto` picks one with quota left at random.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TopRecommendation {
    pub provider_id: String,
    pub model: String,
    #[serde(default)]
    pub note: String,
}

/// The top models as kept, in the administrators' order.
pub async fn top_recommendations(pool: &SqlitePool) -> Vec<TopRecommendation> {
    let Some(raw) = crate::db::get_setting(pool, TOP_RECOMMENDATIONS_KEY).await else {
        return Vec::new();
    };
    serde_json::from_str::<Vec<TopRecommendation>>(&raw).unwrap_or_default()
}

/// Keep the top models: each names a provider and one of its models (a
/// repeat is dropped, a note trimmed to [`MAX_NOTE`] characters).
pub async fn set_top_recommendations(
    pool: &SqlitePool,
    items: Vec<TopRecommendation>,
) -> Result<Vec<TopRecommendation>, String> {
    if items.len() > MAX_TOP_RECOMMENDATIONS {
        return Err(format!(
            "there are at most {MAX_TOP_RECOMMENDATIONS} top models"
        ));
    }
    let providers = super::providers(pool).await.map_err(|e| e.to_string())?;
    let mut kept: Vec<TopRecommendation> = Vec::with_capacity(items.len());
    for item in items {
        let provider_id = item.provider_id.trim().to_string();
        let model = item.model.trim().to_string();
        if provider_id.is_empty() || model.is_empty() {
            return Err("each top model needs a provider and a model".into());
        }
        let Some(provider) = providers.iter().find(|p| p.id == provider_id) else {
            return Err("pick a provider RAST AI has".into());
        };
        if !offers(provider, &model) {
            return Err(format!("{} offers no model {model:?}", provider.name));
        }
        if kept
            .iter()
            .any(|k| k.provider_id == provider_id && k.model == model)
        {
            continue;
        }
        kept.push(TopRecommendation {
            provider_id,
            model,
            note: item.note.trim().chars().take(MAX_NOTE).collect(),
        });
    }
    let raw = serde_json::to_string(&kept).map_err(|e| e.to_string())?;
    crate::db::set_setting(pool, TOP_RECOMMENDATIONS_KEY, &raw)
        .await
        .map_err(|e| e.to_string())?;
    Ok(kept)
}

/// Whether `provider` offers `model` (a provider without a list takes any).
fn offers(provider: &Provider, model: &str) -> bool {
    provider.models.is_empty() || provider.models.iter().any(|m| m == model)
}

/// A top model an account may use now, with its provider's name and whether
/// its limits are spent on every account that could answer.
#[derive(Debug, Clone)]
pub struct Usable {
    pub item: TopRecommendation,
    pub provider_name: String,
    pub spent: bool,
}

/// The top models on `providers` (those the account may use) that their
/// provider still offers.
pub async fn usable_top_recommendations(pool: &SqlitePool, providers: &[Provider]) -> Vec<Usable> {
    let stored = top_recommendations(pool).await;
    let now = crate::db::now_ms();
    let mut accounts: HashMap<String, Vec<Provider>> = HashMap::new();
    let mut out = Vec::new();
    for item in stored {
        let Some(provider) = providers.iter().find(|p| p.id == item.provider_id) else {
            continue;
        };
        if !offers(provider, &item.model) {
            continue;
        }
        if !accounts.contains_key(&provider.id) {
            let of = super::accounts::of(pool, provider)
                .await
                .unwrap_or_default();
            accounts.insert(provider.id.clone(), of);
        }
        let spent = spent(&accounts[&provider.id], &item.model, now);
        out.push(Usable {
            item,
            provider_name: provider.name.clone(),
            spent,
        });
    }
    out
}

/// The top models with quota left, for a chat's instructions:
/// `` - `model` (Provider): note `` per line ("" when there are none).
pub async fn top_recommendations_catalog(pool: &SqlitePool, providers: &[Provider]) -> String {
    let lines: Vec<String> = usable_top_recommendations(pool, providers)
        .await
        .into_iter()
        .filter(|u| !u.spent)
        .map(|u| {
            if u.item.note.is_empty() {
                format!("- `{}` ({})", u.item.model, u.provider_name)
            } else {
                format!(
                    "- `{}` ({}): {}",
                    u.item.model, u.provider_name, u.item.note
                )
            }
        })
        .collect();
    lines.join("\n")
}

/// One of `items` at random (fresh UUID v4 bytes as the dice).
fn pick_random<T>(items: &[T]) -> Option<&T> {
    if items.is_empty() {
        return None;
    }
    let bytes = uuid::Uuid::new_v4().into_bytes();
    let roll = u64::from_le_bytes(bytes[..8].try_into().unwrap_or_default());
    items.get((roll % items.len() as u64) as usize)
}

/// Whether a model name is for other work than a chat (images, speech, …).
fn other_work(model: &str) -> bool {
    words(model)
        .iter()
        .any(|w| OTHER_WORK.iter().any(|o| w.starts_with(o)))
}

/// `provider`'s chat models whose limits are not spent.
async fn ready_models(pool: &SqlitePool, provider: &Provider, now: i64) -> Vec<String> {
    let accounts = super::accounts::of(pool, provider)
        .await
        .unwrap_or_default();
    provider
        .models
        .iter()
        .filter(|m| !other_work(m) && !spent(&accounts, m, now))
        .cloned()
        .collect()
}

/// Where a subagent runs: `(provider id, model)` for the `wanted` model of
/// `spawn_agent` or the agent, among `usable` (the providers the account may
/// use); `provider_id` is the one it would run on (the agent's, else the
/// chat's), `fallback` the chat's model.
/// - `auto`: a top model with quota left at random; with none, a model of
///   `provider_id` (else of any usable provider) with quota left at random.
/// - `fast`, `strong`, `inherit`: among `provider_id`'s models ([`resolve_id`]).
/// - a model name: `provider_id`'s when it offers it, else the top model of
///   that name, else any usable provider's (one with quota left first);
///   `"<provider id>|<model>"` names both.
pub async fn resolve_subagent_target(
    pool: &SqlitePool,
    usable: &[Provider],
    provider_id: Option<&str>,
    wanted: &str,
    fallback: &str,
) -> (Option<String>, String) {
    let wanted = wanted.trim();
    let own = || provider_id.map(str::to_string);
    if wanted.is_empty() {
        return (own(), fallback.to_string());
    }
    match Tier::parse(wanted) {
        Some(Tier::Auto) => {
            let tops = usable_top_recommendations(pool, usable).await;
            let ready: Vec<&TopRecommendation> =
                tops.iter().filter(|u| !u.spent).map(|u| &u.item).collect();
            if let Some(top) = pick_random(&ready) {
                return (Some(top.provider_id.clone()), top.model.clone());
            }
            let now = crate::db::now_ms();
            let preferred: Vec<&Provider> =
                match provider_id.and_then(|id| usable.iter().find(|p| p.id == id)) {
                    Some(provider) => vec![provider],
                    None => usable.iter().collect(),
                };
            let mut candidates: Vec<(String, String)> = Vec::new();
            for provider in preferred {
                for model in ready_models(pool, provider, now).await {
                    candidates.push((provider.id.clone(), model));
                }
            }
            return match pick_random(&candidates) {
                Some((id, model)) => (Some(id.clone()), model.clone()),
                None => (own(), fallback.to_string()),
            };
        }
        Some(_) => return (own(), resolve_id(pool, provider_id, wanted, fallback).await),
        None => {}
    }
    if let Some((id, model)) = wanted.split_once('|') {
        let (id, model) = (id.trim(), model.trim());
        if let Some(provider) = usable.iter().find(|p| p.id == id) {
            if !model.is_empty() && offers(provider, model) {
                return (Some(provider.id.clone()), model.to_string());
            }
        }
    }
    let named = |provider: &Provider| {
        provider
            .models
            .iter()
            .find(|m| m.eq_ignore_ascii_case(wanted))
            .cloned()
    };
    if let Some(provider) = provider_id.and_then(|id| usable.iter().find(|p| p.id == id)) {
        if let Some(model) = named(provider) {
            return (Some(provider.id.clone()), model);
        }
    }
    let tops = usable_top_recommendations(pool, usable).await;
    let top = tops
        .iter()
        .filter(|u| u.item.model.eq_ignore_ascii_case(wanted))
        .min_by_key(|u| u.spent);
    if let Some(top) = top {
        return (Some(top.item.provider_id.clone()), top.item.model.clone());
    }
    let now = crate::db::now_ms();
    let mut first: Option<(String, String)> = None;
    for provider in usable {
        let Some(model) = named(provider) else {
            continue;
        };
        let accounts = super::accounts::of(pool, provider)
            .await
            .unwrap_or_default();
        if !spent(&accounts, &model, now) {
            return (Some(provider.id.clone()), model);
        }
        first.get_or_insert((provider.id.clone(), model));
    }
    match first {
        Some((id, model)) => (Some(id), model),
        // A name no provider lists: the provider it would run on tries it.
        None => (own(), wanted.to_string()),
    }
}

/// Words in model names that mark them quick (and how strongly).
const FAST_WORDS: [(&str, i32); 13] = [
    ("haiku", 7),
    ("flash", 6),
    ("nano", 4),
    ("mini", 5),
    ("lite", 4),
    ("small", 3),
    ("fast", 3),
    ("instant", 3),
    ("turbo", 2),
    ("air", 2),
    ("chat", 1),
    ("low", 1),
    ("8b", 1),
];

/// Words that mark the most capable models.
const STRONG_WORDS: [(&str, i32); 12] = [
    ("opus", 8),
    ("ultra", 6),
    ("pro", 5),
    ("reasoner", 4),
    ("sonnet", 4),
    ("xhigh", 4),
    ("max", 3),
    ("thinking", 3),
    ("high", 2),
    ("large", 2),
    ("plus", 1),
    ("codex", 1),
];

/// Models that do something else than chat (pictures, speech, search
/// vectors): never recommended.
const OTHER_WORK: [&str; 14] = [
    "image",
    "imagen",
    "embed",
    "embedding",
    "tts",
    "audio",
    "whisper",
    "moderation",
    "rerank",
    "transcribe",
    "realtime",
    "dall",
    "veo",
    "guard",
];

fn words(model: &str) -> Vec<String> {
    let name = model
        .rsplit('/')
        .next()
        .unwrap_or(model)
        .to_ascii_lowercase();
    name.split(['-', '_', ':', ' ', '@'])
        .filter(|w| !w.is_empty())
        .map(str::to_string)
        .collect()
}

fn weights<'a>(words: &'a [String], table: &'a [(&str, i32)]) -> impl Iterator<Item = i32> + 'a {
    words.iter().map(|w| {
        table
            .iter()
            .find(|(word, _)| w == word)
            .map_or(0, |(_, n)| *n)
    })
}

/// How well `model` fits `tier` (above 0: it fits).
pub fn score(model: &str, tier: Tier) -> i32 {
    let words = words(model);
    if words
        .iter()
        .any(|w| OTHER_WORK.iter().any(|o| w.starts_with(o)))
    {
        return 0;
    }
    // Fast: its fastest word only, so "flash-lite" is not twice as fast as
    // the newer "flash" (Claude Code's Explore runs on Haiku, quick and still
    // able); strong: every word counts ("opus-…-thinking").
    let fast = weights(&words, &FAST_WORDS).max().unwrap_or(0);
    let strong: i32 = weights(&words, &STRONG_WORDS).sum();
    match tier {
        Tier::Auto | Tier::Inherit => 0,
        Tier::Fast if fast > 0 => fast * 2 - strong,
        Tier::Strong if strong > 0 => strong * 2 - fast * 2,
        _ => 0,
    }
}

/// The model's version as a number ("gemini-3.1-pro" 3.1,
/// "claude-sonnet-4-6" 4.6, "gpt-4o-mini" 4), for choosing the newer of two
/// that fit alike; sizes ("120b") and dates are not versions.
pub fn version(model: &str) -> f64 {
    let words = words(model);
    let number = |w: &str| -> Option<f64> {
        let start = w.find(|c: char| c.is_ascii_digit())?;
        let digits: String = w[start..]
            .chars()
            .take_while(|c| c.is_ascii_digit() || *c == '.')
            .collect();
        let rest = &w[start + digits.len()..];
        if rest == "b" || rest == "m" || rest == "k" {
            return None;
        }
        let n: f64 = digits.trim_end_matches('.').parse().ok()?;
        (n < 100.0).then_some(n)
    };
    for (i, w) in words.iter().enumerate() {
        let Some(major) = number(w) else { continue };
        let whole = !w.contains('.');
        let minor = words
            .get(i + 1)
            .filter(|next| next.len() == 1 && next.chars().all(|c| c.is_ascii_digit()))
            .and_then(|next| next.parse::<f64>().ok());
        return match minor {
            Some(minor) if whole => major + minor / 10.0,
            _ => major,
        };
    }
    0.0
}

/// The model of `models` that fits `tier` best, leaving out spent ones.
pub fn pick(models: &[String], tier: Tier, spent: impl Fn(&str) -> bool) -> Option<String> {
    models
        .iter()
        .map(|m| (m, score(m, tier)))
        .filter(|(m, s)| *s > 0 && !spent(m))
        .max_by(|(a, sa), (b, sb)| {
            sa.cmp(sb)
                .then(version(a).total_cmp(&version(b)))
                .then(b.len().cmp(&a.len()))
        })
        .map(|(m, _)| m.clone())
}

/// Whether a reported window covering `model` is used up until it resets.
fn full_for(quota: &Quota, model: &str, now: i64) -> bool {
    quota.windows.iter().any(|w| {
        let covers = w.models.is_empty() || w.models.iter().any(|m| m == model);
        let used_up = w.used_percent.is_some_and(|p| p >= 100.0)
            || matches!((w.used, w.limit), (Some(used), Some(limit)) if limit > 0 && used >= limit);
        covers && used_up && w.resets_at.is_none_or(|at| at > now)
    })
}

/// Whether every account that could answer now has `model` used up (with
/// none ready, nothing counts as spent: the provider's own rest decides).
pub fn spent(accounts: &[Provider], model: &str, now: i64) -> bool {
    let ready: Vec<&Provider> = accounts
        .iter()
        .filter(|a| super::accounts::ready(a, now))
        .collect();
    !ready.is_empty() && ready.iter().all(|a| full_for(&a.quota, model, now))
}

/// The model `wanted` means on `provider`: a tier resolves among its models
/// (`inherit`, or none fitting: `fallback`); anything else is a model name.
pub async fn resolve(
    pool: &SqlitePool,
    provider: &Provider,
    wanted: &str,
    fallback: &str,
) -> String {
    let Some(tier) = Tier::parse(wanted) else {
        return wanted.trim().to_string();
    };
    if tier == Tier::Inherit {
        return fallback.to_string();
    }
    if tier == Tier::Auto {
        let ready = ready_models(pool, provider, crate::db::now_ms()).await;
        return pick_random(&ready)
            .cloned()
            .unwrap_or_else(|| fallback.to_string());
    }
    let accounts = super::accounts::of(pool, provider)
        .await
        .unwrap_or_default();
    let now = crate::db::now_ms();
    pick(&provider.models, tier, |m| spent(&accounts, m, now))
        .unwrap_or_else(|| fallback.to_string())
}

/// [`resolve`] for a provider by id (an account's id: its provider's).
pub async fn resolve_id(
    pool: &SqlitePool,
    provider_id: Option<&str>,
    wanted: &str,
    fallback: &str,
) -> String {
    if Tier::parse(wanted).is_none() {
        return wanted.trim().to_string();
    }
    let Some(id) = provider_id.filter(|id| !id.trim().is_empty()) else {
        return fallback.to_string();
    };
    let mut provider = match super::provider(pool, id).await {
        Ok(Some(provider)) => provider,
        _ => return fallback.to_string(),
    };
    if let Some(first) = provider.pool_id.clone() {
        match super::provider(pool, &first).await {
            Ok(Some(p)) => provider = p,
            _ => return fallback.to_string(),
        }
    }
    resolve(pool, &provider, wanted, fallback).await
}

/// Each provider's picks, for the model menu and the agent editor:
/// `{providerId: {fast, strong}}` (null where nothing fits).
pub async fn for_providers(pool: &SqlitePool, providers: &[Provider]) -> HashMap<String, Value> {
    let now = crate::db::now_ms();
    let mut out = HashMap::new();
    for provider in providers {
        let accounts = super::accounts::of(pool, provider)
            .await
            .unwrap_or_default();
        let spent = |m: &str| spent(&accounts, m, now);
        out.insert(
            provider.id.clone(),
            json!({
                "fast": pick(&provider.models, Tier::Fast, spent),
                "strong": pick(&provider.models, Tier::Strong, spent),
            }),
        );
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::provider::limits::Window;

    fn list(names: &[&str]) -> Vec<String> {
        names.iter().map(|n| n.to_string()).collect()
    }

    #[test]
    fn tiers_pick_like_claude_code_does() {
        let antigravity = list(&[
            "gemini-3.1-pro-high",
            "gemini-3.1-pro-low",
            "gemini-3-flash",
            "gemini-3.1-flash-image",
            "claude-sonnet-4-6",
            "claude-opus-4-6-thinking",
            "gpt-oss-120b-medium",
        ]);
        let none = |_: &str| false;
        assert_eq!(
            pick(&antigravity, Tier::Fast, none).as_deref(),
            Some("gemini-3-flash")
        );
        assert_eq!(
            pick(&antigravity, Tier::Strong, none).as_deref(),
            Some("claude-opus-4-6-thinking")
        );
        assert_eq!(pick(&antigravity, Tier::Inherit, none), None);
        // A newer Antigravity list: the newest flash, at low effort, over
        // the older "flash-lite"; Opus at high effort.
        let newer = list(&[
            "claude-opus-5-5-high",
            "claude-opus-5-5-low",
            "claude-opus-5-5-medium",
            "claude-sonnet-5-5-high",
            "gemini-2.5-flash-lite",
            "gemini-2.5-flash-thinking",
            "gemini-3-flash",
            "gemini-3.5-flash-lite",
            "gemini-3.8-flash-high",
            "gemini-3.8-flash-low",
            "gemini-3.8-flash-medium",
            "gemini-4-hydrogen-xhigh",
            "gpt-oss-120b-medium",
        ]);
        assert_eq!(
            pick(&newer, Tier::Fast, none).as_deref(),
            Some("gemini-3.8-flash-low")
        );
        assert_eq!(
            pick(&newer, Tier::Strong, none).as_deref(),
            Some("claude-opus-5-5-high")
        );
        // Names that say nothing of speed: the chat's model stays.
        let codex = list(&["gpt-6.2-sol", "gpt-6.2-astra", "gpt-6-luna"]);
        assert_eq!(pick(&codex, Tier::Fast, none), None);
        assert_eq!(pick(&codex, Tier::Strong, none), None);

        let anthropic = list(&[
            "claude-haiku-4-5",
            "claude-sonnet-4-6",
            "claude-opus-4-6",
            "claude-opus-4-5",
        ]);
        assert_eq!(
            pick(&anthropic, Tier::Fast, none).as_deref(),
            Some("claude-haiku-4-5")
        );
        assert_eq!(
            pick(&anthropic, Tier::Strong, none).as_deref(),
            Some("claude-opus-4-6")
        );

        let openai = list(&["gpt-5", "gpt-5-mini", "gpt-5-nano", "gpt-4o-mini"]);
        assert_eq!(
            pick(&openai, Tier::Fast, none).as_deref(),
            Some("gpt-5-mini")
        );
        // Nothing says "strong": the chat's model stays.
        assert_eq!(pick(&openai, Tier::Strong, none), None);

        // "gemini" is not "mini"; "minimax" is not either.
        assert_eq!(score("gemini-3.1-pro-high", Tier::Fast), 0);
        assert_eq!(score("minimax-m2", Tier::Fast), 0);
        let deepseek = list(&["deepseek-chat", "deepseek-reasoner"]);
        assert_eq!(
            pick(&deepseek, Tier::Fast, none).as_deref(),
            Some("deepseek-chat")
        );
        assert_eq!(
            pick(&deepseek, Tier::Strong, none).as_deref(),
            Some("deepseek-reasoner")
        );
    }

    #[test]
    fn a_spent_model_is_passed_over() {
        let models = list(&[
            "gemini-3-flash",
            "gemini-2.5-flash",
            "claude-opus-4-6-thinking",
        ]);
        let spent_flash = |m: &str| m == "gemini-3-flash";
        assert_eq!(
            pick(&models, Tier::Fast, spent_flash).as_deref(),
            Some("gemini-2.5-flash")
        );

        let window = |used: f64, models: &[&str], resets_at: Option<i64>| Window {
            name: "Gemini (5h)".into(),
            used_percent: Some(used),
            resets_at,
            models: list(models),
            ..Default::default()
        };
        let quota = Quota {
            windows: vec![window(100.0, &["gemini-3-flash"], Some(5_000))],
            checked_at: 1_000,
        };
        assert!(full_for(&quota, "gemini-3-flash", 2_000));
        assert!(!full_for(&quota, "claude-opus-4-6-thinking", 2_000));
        // Once it resets it is free again.
        assert!(!full_for(&quota, "gemini-3-flash", 6_000));
        let all = Quota {
            windows: vec![window(100.0, &[], None)],
            checked_at: 1_000,
        };
        assert!(full_for(&all, "anything", 2_000));
    }

    /// Top models: kept only when their provider offers them; `auto` takes
    /// one with quota left, a model name stays on the agent's provider when
    /// that offers it and goes to the provider that does otherwise.
    #[tokio::test]
    async fn subagents_run_on_the_top_models() {
        let dir = tempfile::tempdir().unwrap();
        let pool = crate::db::connect_with(&dir.path().join("agent.db"), 2, &crate::app::MIGRATOR)
            .await
            .unwrap();
        for (id, models) in [
            ("home", r#"["shared","home-flash"]"#),
            ("top", r#"["shared","big"]"#),
        ] {
            sqlx::query(
                "INSERT INTO ai_providers (id, kind, name, models, created_at, updated_at)
                 VALUES (?, 'ollama', ?, ?, 1, 1)",
            )
            .bind(id)
            .bind(id)
            .bind(models)
            .execute(&pool)
            .await
            .unwrap();
        }
        let top = |provider: &str, model: &str| TopRecommendation {
            provider_id: provider.into(),
            model: model.into(),
            note: "  coding  ".into(),
        };
        assert!(set_top_recommendations(&pool, vec![top("top", "missing")])
            .await
            .is_err());
        let kept = set_top_recommendations(&pool, vec![top("top", "big"), top("top", "big")])
            .await
            .unwrap();
        assert_eq!(kept.len(), 1);
        assert_eq!(kept[0].note, "coding");

        let usable = crate::providers(&pool).await.unwrap();
        let target = |wanted: &'static str| {
            let (pool, usable) = (pool.clone(), usable.clone());
            async move {
                resolve_subagent_target(&pool, &usable, Some("home"), wanted, "chat-model").await
            }
        };
        let on = |id: &str, model: &str| (Some(id.to_string()), model.to_string());
        assert_eq!(target("auto").await, on("top", "big"));
        assert_eq!(target("shared").await, on("home", "shared"));
        assert_eq!(target("BIG").await, on("top", "big"));
        assert_eq!(target("top|shared").await, on("top", "shared"));
        assert_eq!(target("fast").await, on("home", "home-flash"));
        assert_eq!(target("").await, on("home", "chat-model"));
        assert_eq!(target("unlisted").await, on("home", "unlisted"));
        assert_eq!(
            top_recommendations_catalog(&pool, &usable).await,
            "- `big` (top): coding"
        );

        // The top model spent: auto takes a model of the chat's provider.
        let full =
            r#"{"windows":[{"name":"Weekly","usedPercent":100.0,"models":[]}],"checkedAt":1}"#;
        sqlx::query("UPDATE ai_providers SET quota = ? WHERE id = 'top'")
            .bind(full)
            .execute(&pool)
            .await
            .unwrap();
        let usable = crate::providers(&pool).await.unwrap();
        let (provider, model) =
            resolve_subagent_target(&pool, &usable, Some("home"), "auto", "chat-model").await;
        assert_eq!(provider.as_deref(), Some("home"));
        assert!(
            ["shared", "home-flash"].contains(&model.as_str()),
            "{model}"
        );
        assert_eq!(top_recommendations_catalog(&pool, &usable).await, "");
    }

    #[test]
    fn versions_read_from_names() {
        assert_eq!(version("gemini-3.1-pro-high"), 3.1);
        assert_eq!(version("claude-sonnet-4-6"), 4.6);
        assert_eq!(version("claude-3-5-haiku-20241022"), 3.5);
        assert_eq!(version("gpt-4o-mini"), 4.0);
        assert_eq!(version("gpt-oss-120b-medium"), 0.0);
        assert_eq!(version("openai/gpt-5.1"), 5.1);
        assert_eq!(Tier::parse("auto"), Some(Tier::Auto));
        assert_eq!(Tier::parse(" AUTO "), Some(Tier::Auto));
        assert_eq!(Tier::parse(" Haiku "), Some(Tier::Fast));
        assert_eq!(Tier::parse("opus"), Some(Tier::Strong));
        assert_eq!(Tier::parse("gemini-3-flash"), None);
    }
}
