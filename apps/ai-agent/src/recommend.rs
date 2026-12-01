//! Which model suits a kind of work, as Claude Code gives its Explore agent
//! Haiku and the hardest jobs Opus. An agent's model, or `spawn_agent`'s,
//! may name a tier instead of a model: `fast` for lookups and small steps,
//! `strong` for the hardest work, `inherit` for the chat's own model. A
//! tier resolves among the models the chat's provider offers (the same
//! account and plan the chat already uses), leaving out models whose limits
//! are spent on every account that could answer.

use std::collections::HashMap;

use serde_json::{json, Value};
use sqlx::SqlitePool;

use super::provider::limits::Quota;
use super::Provider;

/// A kind of work an agent's model may name.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Tier {
    /// The chat's own model.
    Inherit,
    /// Quick and cheap: lookups, reading, small steps.
    Fast,
    /// The most capable: hard reasoning, big changes.
    Strong,
}

impl Tier {
    /// A tier named by an agent's model field ("fast", "strong", "inherit";
    /// Claude Code's "haiku" and "opus" mean the same here).
    pub fn parse(text: &str) -> Option<Tier> {
        match text.trim().to_ascii_lowercase().as_str() {
            "inherit" | "same" => Some(Tier::Inherit),
            "fast" | "haiku" => Some(Tier::Fast),
            "strong" | "opus" => Some(Tier::Strong),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Tier::Inherit => "inherit",
            Tier::Fast => "fast",
            Tier::Strong => "strong",
        }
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
        Tier::Inherit => 0,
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

    #[test]
    fn versions_read_from_names() {
        assert_eq!(version("gemini-3.1-pro-high"), 3.1);
        assert_eq!(version("claude-sonnet-4-6"), 4.6);
        assert_eq!(version("claude-3-5-haiku-20241022"), 3.5);
        assert_eq!(version("gpt-4o-mini"), 4.0);
        assert_eq!(version("gpt-oss-120b-medium"), 0.0);
        assert_eq!(version("openai/gpt-5.1"), 5.1);
        assert_eq!(Tier::parse(" Haiku "), Some(Tier::Fast));
        assert_eq!(Tier::parse("opus"), Some(Tier::Strong));
        assert_eq!(Tier::parse("gemini-3-flash"), None);
    }
}
