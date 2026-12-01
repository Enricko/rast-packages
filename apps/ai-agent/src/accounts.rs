//! One provider, several accounts (RAST AI settings → Providers).
//!
//! An account is a provider row whose `pool_id` names its provider; the
//! provider row is its own first account. The account that answers goes by
//! the provider's [`Rotation`]: **fill first** uses the first account that
//! can answer and moves on when it reaches a limit; **round robin** takes
//! the accounts in turn for each request, a reply's steps too (`sticky`
//! requests each, as 9router does), so they run down together.
//! An account can answer a model while it is not resting and none of its
//! limit windows covering the model is used up. When an answer says it
//! reached a usage limit, the window for that model is marked used up until
//! the reset the provider gave (Antigravity's Claude pool still answers while
//! its Gemini pool is spent); other limits rest the whole account (without a
//! reset: [`REST_WITHOUT_RESET_MS`]). The reply goes on with the next account
//! ([`super::run`]). A check of an account's limits replaces what a refusal
//! said, since the provider's own figures are the newer word.

use std::{
    collections::HashMap,
    sync::{LazyLock, Mutex},
};

use serde::{Deserialize, Serialize};
use sqlx::SqlitePool;

use super::{
    provider::limits::{Limit, Quota, Window, RATE_LIMITED, USAGE_LIMIT},
    provider_from_row, Provider,
};
use crate::{
    db::now_ms,
    error::{AppError, AppResult},
    secrets::Secrets,
};

/// How long an account rests after a limit the provider gave no reset for.
pub const REST_WITHOUT_RESET_MS: i64 = 60_000;
/// Requests in a row on one account, at most (round robin).
pub const MAX_STICKY: u32 = 100;
/// Accounts per provider, at most.
pub const MAX_ACCOUNTS: usize = 50;
/// The turn order for every provider (Settings → round robin for all
/// accounts); new providers start with it.
const SETTING_ROTATION: &str = "ai.rotation";

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    /// The first account that can answer; the next when it reaches a limit.
    #[default]
    Fill,
    /// The accounts in turn.
    Round,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Rotation {
    #[serde(default)]
    pub mode: Mode,
    /// Requests in a row on one account before the next takes its turn.
    #[serde(default = "one")]
    pub sticky: u32,
}

impl Default for Rotation {
    fn default() -> Self {
        Self {
            mode: Mode::Fill,
            sticky: 1,
        }
    }
}

fn one() -> u32 {
    1
}

impl Rotation {
    pub fn valid(&self) -> bool {
        (1..=MAX_STICKY).contains(&self.sticky)
    }

    pub fn to_json(self) -> String {
        serde_json::to_string(&self).unwrap_or_else(|_| "{}".into())
    }
}

/// The turn order new providers start with (and every provider had when it
/// was last set for all).
pub async fn default_rotation(pool: &SqlitePool) -> Rotation {
    crate::db::get_setting(pool, SETTING_ROTATION)
        .await
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_default()
}

/// Set the turn order of every provider, and of the ones added later.
pub async fn set_rotation_for_all(pool: &SqlitePool, rotation: Rotation) -> AppResult<()> {
    crate::db::set_setting(pool, SETTING_ROTATION, &rotation.to_json()).await?;
    sqlx::query("UPDATE ai_providers SET rotation = ? WHERE pool_id IS NULL")
        .bind(rotation.to_json())
        .execute(pool)
        .await?;
    Ok(())
}

/// Set one provider's turn order.
pub async fn set_rotation(
    pool: &SqlitePool,
    provider_id: &str,
    rotation: Rotation,
) -> AppResult<()> {
    sqlx::query("UPDATE ai_providers SET rotation = ? WHERE id = ? AND pool_id IS NULL")
        .bind(rotation.to_json())
        .bind(provider_id)
        .execute(pool)
        .await?;
    Ok(())
}

/// The provider's accounts: the provider first, then the others in order.
pub async fn of(pool: &SqlitePool, provider: &Provider) -> AppResult<Vec<Provider>> {
    let first = provider.pool_id.as_deref().unwrap_or(&provider.id);
    let rows = sqlx::query(
        "SELECT * FROM ai_providers WHERE id = ? OR pool_id = ?
         ORDER BY pool_id IS NOT NULL, position, created_at, id",
    )
    .bind(first)
    .bind(first)
    .fetch_all(pool)
    .await?;
    Ok(rows.iter().filter_map(provider_from_row).collect())
}

/// Whether an account may answer now (not set aside, signed in or keyed,
/// not resting).
pub fn ready(account: &Provider, now: i64) -> bool {
    usable(account) && account.resting_until.is_none_or(|until| until <= now)
}

/// Whether `account` can answer `model` now: [`ready`], and no limit window
/// covering the model is used up.
pub fn ready_for(account: &Provider, model: &str, now: i64) -> bool {
    ready(account, now) && !full_for(&account.quota, model, now)
}

/// Whether a limit window covering `model` is used up until it resets.
pub fn full_for(quota: &Quota, model: &str, now: i64) -> bool {
    full_until(quota, model, now).is_some()
}

/// Until when a used-up window covering `model` lasts (the latest; a
/// window without a reset time: `i64::MAX`).
fn full_until(quota: &Quota, model: &str, now: i64) -> Option<i64> {
    quota
        .windows
        .iter()
        .filter(|w| covers(w, model))
        .filter(|w| {
            w.used_percent.is_some_and(|p| p >= 100.0)
                || matches!((w.used, w.limit), (Some(used), Some(limit)) if limit > 0 && used >= limit)
        })
        .map(|w| w.resets_at.unwrap_or(i64::MAX))
        .filter(|&at| at > now)
        .max()
}

fn covers(window: &Window, model: &str) -> bool {
    window.models.is_empty() || window.models.iter().any(|m| m == model)
}

/// When `account` can answer `model` again (`now` when it can).
fn back_at(account: &Provider, model: &str, now: i64) -> i64 {
    let rest = account.resting_until.filter(|&t| t > now).unwrap_or(now);
    full_until(&account.quota, model, now).map_or(rest, |full| full.max(rest))
}

fn usable(account: &Provider) -> bool {
    !account.paused && account.has_credentials()
}

/// Whose turn it is per provider (round robin): the last account and how
/// many replies in a row it took.
static TURNS: LazyLock<Mutex<HashMap<String, (String, u32)>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// The account for the next request on `model`, among the accounts not in
/// `skip`. With `or_resting`, when none can answer the model the one back
/// soonest tries anyway (its provider then says how long the limit lasts).
pub fn choose(
    provider: &Provider,
    accounts: &[Provider],
    model: &str,
    now: i64,
    skip: &[String],
    or_resting: bool,
) -> Option<Provider> {
    let open: Vec<&Provider> = accounts.iter().filter(|a| !skip.contains(&a.id)).collect();
    let ready: Vec<&Provider> = open
        .iter()
        .copied()
        .filter(|a| ready_for(a, model, now))
        .collect();
    if ready.is_empty() {
        if !or_resting {
            return None;
        }
        return open
            .into_iter()
            .filter(|a| usable(a))
            .min_by_key(|a| back_at(a, model, now))
            .cloned();
    }
    let chosen = match provider.rotation.mode {
        Mode::Fill => ready[0],
        Mode::Round => {
            let sticky = provider.rotation.sticky.clamp(1, MAX_STICKY);
            let mut turns = TURNS.lock().unwrap_or_else(|e| e.into_inner());
            let next = match turns.get(&provider.id) {
                Some((last, uses)) => match ready.iter().position(|a| &a.id == last) {
                    Some(i) if *uses < sticky => (i, uses + 1),
                    Some(i) => ((i + 1) % ready.len(), 1),
                    // The last one cannot answer now: the next after it.
                    None => {
                        let at = accounts.iter().position(|a| &a.id == last).unwrap_or(0);
                        let i = ready
                            .iter()
                            .position(|a| {
                                accounts.iter().position(|b| b.id == a.id).unwrap_or(0) > at
                            })
                            .unwrap_or(0);
                        (i, 1)
                    }
                },
                None => (0, 1),
            };
            turns.insert(provider.id.clone(), (ready[next.0].id.clone(), next.1));
            ready[next.0]
        }
    };
    Some(chosen.clone())
}

/// An account ready to answer, with its key or a fresh sign-in token.
pub struct Picked {
    pub account: Provider,
    pub api_key: Option<String>,
    /// The signed-in account id some plans send with each request.
    pub account_ref: String,
}

/// The account a request on `provider` for `model` uses, with its
/// credentials, leaving out the accounts in `skip` (those that reached a
/// limit in this reply). An account whose sign-in cannot be refreshed is
/// passed over. Without `or_resting`, only accounts that can answer the
/// model now (to go on after a limit, or round robin's next turn).
pub async fn pick(
    pool: &SqlitePool,
    secrets: &Secrets,
    provider: &Provider,
    model: &str,
    skip: &[String],
    or_resting: bool,
) -> AppResult<Option<Picked>> {
    let mut accounts = of(pool, provider).await?;
    // A plan's accounts are its owner's.
    if provider.kind.signs_in() {
        accounts.retain(|a| a.pool_id.is_none() || a.owner_id == provider.owner_id);
    }
    let mut passed: Vec<String> = skip.to_vec();
    let mut failed: Option<AppError> = None;
    loop {
        let Some(account) = choose(provider, &accounts, model, now_ms(), &passed, or_resting)
        else {
            if let Some(error) = failed {
                return Err(error);
            }
            if or_resting && passed.is_empty() {
                return Err(none_usable(provider, &accounts));
            }
            return Ok(None);
        };
        passed.push(account.id.clone());
        let credentials = if account.kind.signs_in() {
            super::signed_in_token(pool, secrets, &account)
                .await
                .map(|(token, account_ref)| (Some(token), account_ref))
        } else {
            account.api_key(secrets).map(|key| (key, String::new()))
        };
        match credentials {
            Ok((api_key, account_ref)) => {
                return Ok(Some(Picked {
                    account,
                    api_key,
                    account_ref,
                }))
            }
            Err(error) => {
                tracing::warn!(provider = %provider.name, account = %account.id, error = %error.public_message(), "AI account skipped");
                failed.get_or_insert(error);
            }
        }
    }
}

fn none_usable(provider: &Provider, accounts: &[Provider]) -> AppError {
    if accounts.iter().all(|a| a.paused) {
        return AppError::bad_request(format!(
            "every account of {} is set aside; an administrator turns one on in RAST AI settings",
            provider.name
        ));
    }
    if provider.kind.signs_in() {
        AppError::bad_request(format!(
            "{} is not signed in; sign in again under RAST AI settings → Providers",
            provider.name
        ))
    } else {
        AppError::bad_request(format!(
            "{} has no API key yet; an administrator adds it in RAST AI settings",
            provider.name
        ))
    }
}

/// When the next of `accounts` can answer `model` again (ms), for messages.
pub fn back_soonest(accounts: &[Provider], model: &str, now: i64) -> Option<i64> {
    accounts
        .iter()
        .filter(|a| usable(a))
        .map(|a| back_at(a, model, now))
        .filter(|&t| t > now)
        .min()
}

/// The account reached `limit` answering `model`. A usage limit with a
/// reset goes on the account's window for the model whose reset is nearest
/// it, marked used up until then, so its other models still answer and the
/// next check of its limits says what is left; any other limit (or an
/// account without such a window) rests the whole account. Until when.
pub async fn reached(pool: &SqlitePool, id: &str, model: &str, limit: &Limit, now: i64) -> i64 {
    if let Some(until) = limit
        .until
        .filter(|&t| t > now && limit.reason == USAGE_LIMIT)
    {
        let mut quota: Quota =
            sqlx::query_scalar::<_, String>("SELECT quota FROM ai_providers WHERE id = ?")
                .bind(id)
                .fetch_optional(pool)
                .await
                .ok()
                .flatten()
                .and_then(|text| serde_json::from_str(&text).ok())
                .unwrap_or_default();
        let nearest = quota
            .windows
            .iter_mut()
            .filter(|w| covers(w, model))
            .min_by_key(|w| w.resets_at.map_or(i64::MAX, |at| (at - until).abs()));
        if let Some(window) = nearest {
            window.used_percent = Some(100.0);
            if let Some(total) = window.limit {
                window.used = Some(total);
            }
            window.resets_at = Some(until);
            store_quota(pool, id, &quota).await;
            note_seen(pool, id, until, now).await;
            return until;
        }
    }
    rest(pool, id, limit, now).await
}

/// After a check of the account's limits: a rest a refusal gave ends, as
/// the provider's figures now say what is used up (a limit RAST keeps, or
/// an account out of credits, stays).
pub async fn checked(pool: &SqlitePool, id: &str) {
    let woken = sqlx::query(
        "UPDATE ai_providers SET resting_until = NULL, resting_reason = ''
         WHERE id = ? AND resting_until IS NOT NULL AND resting_reason IN (?, ?)",
    )
    .bind(id)
    .bind(USAGE_LIMIT)
    .bind(RATE_LIMITED)
    .execute(pool)
    .await;
    match woken {
        Ok(done) if done.rows_affected() > 0 => {
            tracing::info!(account = %id, "an AI account's rest ended with a check of its limits");
        }
        Ok(_) => {}
        Err(e) => tracing::warn!(error = %e, "could not end an AI account's rest"),
    }
}

/// Rest an account after a limit; returns until when.
pub async fn rest(pool: &SqlitePool, id: &str, limit: &Limit, now: i64) -> i64 {
    let until = limit
        .until
        .filter(|&t| t > now)
        .unwrap_or(now + REST_WITHOUT_RESET_MS);
    let stored =
        sqlx::query("UPDATE ai_providers SET resting_until = ?, resting_reason = ? WHERE id = ?")
            .bind(until)
            .bind(&limit.reason)
            .bind(id)
            .execute(pool)
            .await;
    if let Err(e) = stored {
        tracing::warn!(error = %e, "could not mark an AI account as resting");
    }
    if limit.until.is_some() {
        note_seen(pool, id, until, now).await;
    }
    until
}

/// Let a resting account answer again now.
pub async fn wake(pool: &SqlitePool, id: &str) -> AppResult<()> {
    sqlx::query("UPDATE ai_providers SET resting_until = NULL, resting_reason = '' WHERE id = ?")
        .bind(id)
        .execute(pool)
        .await?;
    Ok(())
}

/// Keep the limits an answer reported for the account.
/// What a reply reported, over what the account last said: the windows the
/// reply named take their new values, the others (a plan's per-model or
/// image limits, read from its usage page) stay until the next check.
pub async fn merge_quota(pool: &SqlitePool, id: &str, quota: &Quota) {
    if quota.is_empty() {
        return;
    }
    let kept: Quota =
        sqlx::query_scalar::<_, String>("SELECT quota FROM ai_providers WHERE id = ?")
            .bind(id)
            .fetch_optional(pool)
            .await
            .ok()
            .flatten()
            .and_then(|text| serde_json::from_str(&text).ok())
            .unwrap_or_default();
    store_quota(pool, id, &merged(kept, quota)).await;
}

/// A reply's windows over the kept ones: same-named windows take the new
/// figures, the rest stay until their reset time passes (a window that
/// started again would show old use).
fn merged(kept: Quota, reported: &Quota) -> Quota {
    let mut windows = reported.windows.clone();
    for window in kept.windows {
        let over = window.resets_at.is_some_and(|at| at <= reported.checked_at);
        if !over
            && !windows
                .iter()
                .any(|w| w.name.eq_ignore_ascii_case(&window.name))
        {
            windows.push(window);
        }
    }
    Quota {
        windows,
        checked_at: reported.checked_at,
    }
}

pub async fn store_quota(pool: &SqlitePool, id: &str, quota: &Quota) {
    if quota.is_empty() {
        return;
    }
    let text = serde_json::to_string(quota).unwrap_or_else(|_| "{}".into());
    let stored = sqlx::query("UPDATE ai_providers SET quota = ? WHERE id = ?")
        .bind(text)
        .bind(id)
        .execute(pool)
        .await;
    if let Err(e) = stored {
        tracing::warn!(error = %e, "could not store an AI account's limits");
    }
}

/// Keep the models a plan offers now as the account's list (Antigravity's
/// model menu, read with its limits): a list kept from the sign-in would
/// still name models the plan has since retired, which then answer "not
/// found". Whether the list changed.
pub async fn store_offered_models(pool: &SqlitePool, id: &str, models: &[String]) -> bool {
    if models.is_empty() {
        return false;
    }
    let kept: Option<String> = sqlx::query_scalar("SELECT models FROM ai_providers WHERE id = ?")
        .bind(id)
        .fetch_optional(pool)
        .await
        .ok()
        .flatten();
    let Some(kept) = kept else {
        return false;
    };
    if serde_json::from_str::<Vec<String>>(&kept).is_ok_and(|kept| kept == models) {
        return false;
    }
    let text = serde_json::to_string(models).unwrap_or_else(|_| "[]".into());
    let stored = sqlx::query("UPDATE ai_providers SET models = ?, updated_at = ? WHERE id = ?")
        .bind(text)
        .bind(now_ms())
        .bind(id)
        .execute(pool)
        .await;
    match stored {
        Ok(done) => done.rows_affected() > 0,
        Err(e) => {
            tracing::warn!(error = %e, "could not store an AI account's models");
            false
        }
    }
}

// ------------------------------------------------- limits RAST keeps

/// The 5-hour window, in ms.
pub const HOURS5_MS: i64 = 5 * 3_600_000;
/// The weekly window, in ms.
pub const WEEK_MS: i64 = 7 * 86_400_000;
/// Token limits per account that RAST keeps itself, as JSON
/// `{account id: KeptLimits}` (settings, so both databases keep it without
/// a schema change).
const SETTING_KEPT: &str = "ai.account-limits";
/// A provider's rest at least this long counts as one of its plan limits
/// (shorter ones are rate limits per minute).
const SEEN_AFTER_MS: i64 = 15 * 60_000;
/// One writer of [`SETTING_KEPT`] at a time.
static KEPT_LOCK: LazyLock<tokio::sync::Mutex<()>> = LazyLock::new(|| tokio::sync::Mutex::new(()));

/// An account's tokens per 5 hours and per week: the limits an
/// administrator set (RAST rests the account when it reaches one), and what
/// RAST had counted when the provider last said the account was out.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeptLimits {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hours5: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub week: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seen_hours5: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seen_week: Option<i64>,
}

impl KeptLimits {
    fn is_empty(&self) -> bool {
        *self == Self::default()
    }
}

/// Every account's kept limits.
pub async fn kept_limits(pool: &SqlitePool) -> HashMap<String, KeptLimits> {
    crate::db::get_setting(pool, SETTING_KEPT)
        .await
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_default()
}

/// Change one account's kept limits.
async fn change_kept(
    pool: &SqlitePool,
    id: &str,
    change: impl FnOnce(&mut KeptLimits),
) -> AppResult<()> {
    let _one = KEPT_LOCK.lock().await;
    let mut all = kept_limits(pool).await;
    let entry = all.entry(id.to_string()).or_default();
    change(entry);
    if entry.is_empty() {
        all.remove(id);
    }
    let text = serde_json::to_string(&all).unwrap_or_else(|_| "{}".into());
    crate::db::set_setting(pool, SETTING_KEPT, &text).await
}

/// Set (or clear, with `None`) the limits RAST keeps for an account.
pub async fn set_kept_limits(
    pool: &SqlitePool,
    id: &str,
    hours5: Option<i64>,
    week: Option<i64>,
) -> AppResult<()> {
    change_kept(pool, id, |kept| {
        kept.hours5 = hours5.filter(|&t| t > 0);
        kept.week = week.filter(|&t| t > 0);
    })
    .await
}

/// Two accounts traded credentials (and their use): their limits go along.
pub async fn swap_kept_limits(pool: &SqlitePool, a: &str, b: &str) -> AppResult<()> {
    let _one = KEPT_LOCK.lock().await;
    let mut all = kept_limits(pool).await;
    let (ka, kb) = (all.remove(a), all.remove(b));
    if let Some(k) = kb {
        all.insert(a.to_string(), k);
    }
    if let Some(k) = ka {
        all.insert(b.to_string(), k);
    }
    let text = serde_json::to_string(&all).unwrap_or_else(|_| "{}".into());
    crate::db::set_setting(pool, SETTING_KEPT, &text).await
}

/// Forget a removed account's limits.
pub async fn forget_kept_limits(pool: &SqlitePool, id: &str) {
    if let Err(e) = change_kept(pool, id, |kept| *kept = KeptLimits::default()).await {
        tracing::warn!(error = %e, "could not forget an AI account's limits");
    }
}

/// Tokens of each reply on the account since `since`, oldest first.
async fn used_since(pool: &SqlitePool, id: &str, since: i64) -> Vec<(i64, i64)> {
    sqlx::query_as::<_, (i64, i64)>(
        "SELECT created_at, input_tokens + output_tokens FROM ai_usage
         WHERE account_id = ? AND created_at >= ? ORDER BY created_at",
    )
    .bind(id)
    .bind(since)
    .fetch_all(pool)
    .await
    .unwrap_or_default()
}

/// When the use in a rolling window drops below `limit` again: as the
/// oldest replies leave it. `None` while it is below.
pub fn frees_at(used: &[(i64, i64)], limit: i64, window: i64) -> Option<i64> {
    let mut total: i64 = used.iter().map(|u| u.1).sum();
    if limit <= 0 || total < limit {
        return None;
    }
    for (at, tokens) in used {
        total -= tokens;
        if total < limit {
            return Some(at + window);
        }
    }
    used.last().map(|u| u.0 + window)
}

/// After a reply on the account: rest it when what RAST counted reaches a
/// limit an administrator set, until enough of that use leaves the window.
pub async fn keep_limits(pool: &SqlitePool, id: &str, now: i64) {
    let Some(kept) = kept_limits(pool).await.get(id).copied() else {
        return;
    };
    for (limit, window, words) in [
        (kept.hours5, HOURS5_MS, "5-hour"),
        (kept.week, WEEK_MS, "weekly"),
    ] {
        let Some(limit) = limit else { continue };
        let used = used_since(pool, id, now - window).await;
        let Some(until) = frees_at(&used, limit, window).filter(|&t| t > now) else {
            continue;
        };
        // A longer rest the provider gave stays.
        let stored = sqlx::query(
            "UPDATE ai_providers SET resting_until = ?, resting_reason = ?
             WHERE id = ? AND (resting_until IS NULL OR resting_until < ?)",
        )
        .bind(until)
        .bind(format!("Reached the {words} limit set in RAST"))
        .bind(id)
        .bind(until)
        .execute(pool)
        .await;
        if let Err(e) = stored {
            tracing::warn!(error = %e, "could not rest an AI account at its limit");
        }
    }
}

/// The provider said the account is out until `until`: keep what RAST had
/// counted in that window, so the quota page can show about where the
/// limit is.
async fn note_seen(pool: &SqlitePool, id: &str, until: i64, now: i64) {
    let rest = until - now;
    if rest < SEEN_AFTER_MS {
        return;
    }
    let five_hours = rest <= HOURS5_MS + 10 * 60_000;
    let window = if five_hours { HOURS5_MS } else { WEEK_MS };
    let used: i64 = used_since(pool, id, now - window)
        .await
        .iter()
        .map(|u| u.1)
        .sum();
    if used <= 0 {
        return;
    }
    let noted = change_kept(pool, id, |kept| {
        if five_hours {
            kept.seen_hours5 = Some(used);
        } else {
            kept.seen_week = Some(used);
        }
    })
    .await;
    if let Err(e) = noted {
        tracing::warn!(error = %e, "could not note an AI account's limit");
    }
}

/// "in 2 h 10 min", "in 40 s" — for messages.
pub fn in_words(ms: i64) -> String {
    let secs = (ms / 1000).max(1);
    if secs < 60 {
        format!("in {secs} s")
    } else if secs < 3600 {
        format!("in {} min", (secs + 59) / 60)
    } else if secs < 86_400 {
        let (h, m) = (secs / 3600, (secs % 3600) / 60);
        if m == 0 {
            format!("in {h} h")
        } else {
            format!("in {h} h {m} min")
        }
    } else {
        let (d, h) = (secs / 86_400, (secs % 86_400) / 3600);
        if h == 0 {
            format!("in {d} d")
        } else {
            format!("in {d} d {h} h")
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The plan's menu replaces a list kept from the sign-in (one naming a
    /// retired model); the same menu or an empty one changes nothing.
    #[tokio::test]
    async fn an_account_list_follows_the_plan_menu() {
        let dir = tempfile::tempdir().unwrap();
        let pool = crate::db::connect_with(&dir.path().join("agent.db"), 2, &crate::app::MIGRATOR)
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO ai_providers (id, kind, name, models, created_at, updated_at)
             VALUES ('ag-1', 'antigravity', 'Google Antigravity', '[\"gemini-3.8-flash-low\",\"gemini-4-neon-high\"]', 1, 1)",
        )
        .execute(&pool)
        .await
        .unwrap();
        let menu = vec![
            "gemini-4-neon-high".to_string(),
            "gemini-4-hydrogen-low".to_string(),
        ];
        assert!(store_offered_models(&pool, "ag-1", &menu).await);
        let kept: String = sqlx::query_scalar("SELECT models FROM ai_providers WHERE id = 'ag-1'")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(serde_json::from_str::<Vec<String>>(&kept).unwrap(), menu);
        assert!(!store_offered_models(&pool, "ag-1", &menu).await);
        assert!(!store_offered_models(&pool, "ag-1", &[]).await);
        assert!(!store_offered_models(&pool, "missing", &menu).await);
    }

    #[test]
    fn a_reply_updates_its_windows_and_keeps_the_others_until_they_reset() {
        let window =
            |name: &str, used: f64, resets_at: Option<i64>| crate::provider::limits::Window {
                name: name.into(),
                used_percent: Some(used),
                resets_at,
                ..Default::default()
            };
        let kept = Quota {
            windows: vec![
                window("5 hours", 10.0, Some(5_000)),
                window("Weekly", 40.0, Some(90_000)),
                window("Weekly (Opus)", 70.0, Some(1_500)),
            ],
            checked_at: 1_000,
        };
        let reported = Quota {
            windows: vec![window("5 HOURS", 25.0, Some(6_000))],
            checked_at: 2_000,
        };
        let next = merged(kept, &reported);
        let names: Vec<&str> = next.windows.iter().map(|w| w.name.as_str()).collect();
        assert_eq!(names, ["5 HOURS", "Weekly"]);
        assert_eq!(next.windows[0].used_percent, Some(25.0));
        assert_eq!(next.checked_at, 2_000);
    }

    #[test]
    fn a_kept_limit_frees_up_as_the_oldest_use_leaves() {
        let used = [(1_000, 400), (2_000, 300), (3_000, 300)];
        // Below the limit: nothing to wait for.
        assert_eq!(frees_at(&used, 1_001, 10_000), None);
        // At 1000 of 1000: back once the first 400 leaves (600 < 1000).
        assert_eq!(frees_at(&used, 1_000, 10_000), Some(11_000));
        // 1000 of 500: 600 after the first, 300 after the second.
        assert_eq!(frees_at(&used, 500, 10_000), Some(12_000));
        assert_eq!(frees_at(&used, 0, 10_000), None);
        assert_eq!(frees_at(&[], 10, 10_000), None);
    }

    fn account(id: &str, pool_id: Option<&str>) -> Provider {
        Provider {
            id: id.into(),
            kind: super::super::Kind::Custom,
            name: id.into(),
            base_url: "http://127.0.0.1:1/v1".into(),
            api_key: String::new(),
            models: vec![],
            prices: Default::default(),
            list_prices: Default::default(),
            prices_checked_at: None,
            enabled: true,
            created_at: 0,
            updated_at: 0,
            owner_id: None,
            sign_in: String::new(),
            pool_id: pool_id.map(str::to_string),
            position: 0,
            rotation: Rotation::default(),
            resting_until: None,
            resting_reason: String::new(),
            quota: Quota::default(),
            paused: false,
        }
    }

    fn ids(picks: impl Iterator<Item = Option<Provider>>) -> Vec<String> {
        picks.map(|p| p.map(|p| p.id).unwrap_or_default()).collect()
    }

    #[test]
    fn fill_first_moves_on_when_an_account_rests() {
        let provider = account("p", None);
        let mut accounts = vec![
            provider.clone(),
            account("b", Some("p")),
            account("c", Some("p")),
        ];
        assert_eq!(
            choose(&provider, &accounts, "m", 10, &[], false)
                .unwrap()
                .id,
            "p"
        );
        accounts[0].resting_until = Some(100);
        assert_eq!(
            choose(&provider, &accounts, "m", 10, &[], false)
                .unwrap()
                .id,
            "b"
        );
        // Back after its rest.
        assert_eq!(
            choose(&provider, &accounts, "m", 100, &[], false)
                .unwrap()
                .id,
            "p"
        );
        // Set aside, or already tried in this reply.
        accounts[1].paused = true;
        assert_eq!(
            choose(&provider, &accounts, "m", 10, &[], false)
                .unwrap()
                .id,
            "c"
        );
        assert!(choose(&provider, &accounts, "m", 10, &["c".into()], false).is_none());
        // Every account rests: the one back soonest tries anyway.
        accounts[2].resting_until = Some(50);
        assert!(choose(&provider, &accounts, "m", 10, &[], false).is_none());
        assert_eq!(
            choose(&provider, &accounts, "m", 10, &[], true).unwrap().id,
            "c"
        );
        assert_eq!(back_soonest(&accounts, "m", 10), Some(50));
    }

    #[test]
    fn round_robin_takes_turns_and_skips_resting_accounts() {
        let mut provider = account("rr", None);
        provider.rotation = Rotation {
            mode: Mode::Round,
            sticky: 1,
        };
        let mut accounts = vec![
            provider.clone(),
            account("rr-b", Some("rr")),
            account("rr-c", Some("rr")),
        ];
        let turns = ids((0..4).map(|_| choose(&provider, &accounts, "m", 10, &[], false)));
        assert_eq!(turns, ["rr", "rr-b", "rr-c", "rr"]);
        accounts[1].resting_until = Some(100);
        let turns = ids((0..3).map(|_| choose(&provider, &accounts, "m", 10, &[], false)));
        assert_eq!(turns, ["rr-c", "rr", "rr-c"]);

        let mut sticky = account("st", None);
        sticky.rotation = Rotation {
            mode: Mode::Round,
            sticky: 2,
        };
        let accounts = vec![sticky.clone(), account("st-b", Some("st"))];
        let turns = ids((0..5).map(|_| choose(&sticky, &accounts, "m", 10, &[], false)));
        assert_eq!(turns, ["st", "st", "st-b", "st-b", "st"]);
    }

    /// A used-up window leaves the account out for its models only, and the
    /// soonest back counts the window's reset.
    #[test]
    fn a_spent_model_pool_leaves_the_others_answering() {
        let provider = account("ag", None);
        let mut accounts = vec![provider.clone(), account("ag-b", Some("ag"))];
        accounts[0].quota = Quota {
            windows: vec![Window {
                name: "Gemini (5h)".into(),
                used_percent: Some(100.0),
                used: None,
                limit: None,
                resets_at: Some(500),
                models: vec!["gemini".into()],
            }],
            checked_at: 1,
        };
        let pick = |accounts: &[Provider], model: &str, now: i64| {
            choose(&provider, accounts, model, now, &[], false).map(|a| a.id)
        };
        assert_eq!(pick(&accounts, "gemini", 10).as_deref(), Some("ag-b"));
        assert_eq!(pick(&accounts, "claude", 10).as_deref(), Some("ag"));
        assert_eq!(pick(&accounts, "gemini", 500).as_deref(), Some("ag"));
        accounts[1].resting_until = Some(300);
        assert_eq!(pick(&accounts, "gemini", 10), None);
        assert_eq!(back_soonest(&accounts, "gemini", 10), Some(300));
        assert_eq!(
            choose(&provider, &accounts, "gemini", 10, &[], true).map(|a| a.id),
            Some("ag-b".into())
        );
    }

    /// A usage limit marks the model's window nearest its reset; a rate
    /// limit rests the account; a check of the limits ends a refusal's rest.
    #[tokio::test]
    async fn limits_go_on_the_model_window_and_checks_end_rests() {
        let dir = tempfile::tempdir().unwrap();
        let pool = crate::db::connect_with(&dir.path().join("agent.db"), 2, &crate::app::MIGRATOR)
            .await
            .unwrap();
        let quota = r#"{"windows":[
            {"name":"Gemini (5h)","usedPercent":40.0,"resetsAt":20000,"models":["gemini"]},
            {"name":"Gemini (Weekly)","usedPercent":10.0,"resetsAt":900000,"models":["gemini"]},
            {"name":"Claude (5h)","usedPercent":0.0,"models":["claude"]}],"checkedAt":1}"#;
        sqlx::query(
            "INSERT INTO ai_providers (id, kind, name, quota, sign_in, created_at, updated_at)
             VALUES ('a', 'antigravity', 'A', ?, 'sealed', 1, 1)",
        )
        .bind(quota)
        .execute(&pool)
        .await
        .unwrap();
        let usage = |until| Limit {
            until: Some(until),
            reason: USAGE_LIMIT.into(),
        };
        assert_eq!(
            reached(&pool, "a", "gemini", &usage(21_000), 1_000).await,
            21_000
        );
        let row = super::super::provider(&pool, "a").await.unwrap().unwrap();
        assert_eq!(row.resting_until, None);
        let five = &row.quota.windows[0];
        assert_eq!(
            (five.used_percent, five.resets_at),
            (Some(100.0), Some(21_000))
        );
        assert_eq!(row.quota.windows[1].used_percent, Some(10.0));
        assert!(!ready_for(&row, "gemini", 2_000));
        assert!(ready_for(&row, "claude", 2_000));

        // A model no window covers, or a rate limit: the account rests.
        reached(&pool, "a", "other", &usage(30_000), 1_000).await;
        let row = super::super::provider(&pool, "a").await.unwrap().unwrap();
        assert_eq!(row.resting_until, Some(30_000));
        checked(&pool, "a").await;
        let row = super::super::provider(&pool, "a").await.unwrap().unwrap();
        assert_eq!(row.resting_until, None);
        let rate = Limit {
            until: Some(5_000),
            reason: RATE_LIMITED.into(),
        };
        reached(&pool, "a", "gemini", &rate, 1_000).await;
        let row = super::super::provider(&pool, "a").await.unwrap().unwrap();
        assert_eq!(row.resting_reason, RATE_LIMITED);
        // A limit RAST keeps stays after a check.
        sqlx::query(
            "UPDATE ai_providers SET resting_reason = 'Reached the 5-hour limit set in RAST'",
        )
        .execute(&pool)
        .await
        .unwrap();
        checked(&pool, "a").await;
        let row = super::super::provider(&pool, "a").await.unwrap().unwrap();
        assert_eq!(row.resting_until, Some(5_000));
    }

    #[test]
    fn rests_read_as_words() {
        assert_eq!(in_words(40_000), "in 40 s");
        assert_eq!(in_words(600_000), "in 10 min");
        assert_eq!(in_words(7_800_000), "in 2 h 10 min");
        assert_eq!(in_words(2 * 86_400_000), "in 2 d");
    }
}
