//! Google Cloud Code `v1internal`: the wire the Antigravity IDE and the
//! Gemini CLI speak. A Gemini-shaped request travels in an envelope
//! (`{project, requestId, model, userAgent, request, …}`) and every server
//! event is a Gemini response wrapped once more: `{"response": {…}}`.
//!
//! The two clients share this module and differ only in the envelope's
//! identity (`userAgent`, `requestType`, how ids look) and the headers they
//! add (`plans::antigravity` and `plans::gemini_cli`); the contents, tools,
//! thinking budgets, usage and stream parsing are the same Gemini dialect,
//! checked against the 2026-11-27 references:
//! `dsh-plugin-subscriptions/src/translate/antigravity*.ts` and
//! `9router/open-sse/{translators,executors}`.
//!
//! Why the shapes are the way they are, where the references disagree or
//! Google is fussy:
//! * Gemini `contents` alternate `user`/`model`; tool results are `user`
//!   parts holding a `functionResponse` whose `response` must be a JSON
//!   object (a bare array or scalar is rejected as a protobuf `Struct`).
//! * Gemini 3 and 4 validate the replay of a `functionCall` with a
//!   `thoughtSignature`. RAST stores no signatures, so the first call of a
//!   turn carries Google's documented placeholder instead
//!   (`skip_thought_signature_validator`), as the plugin does.
//! * Tools take `parametersJsonSchema` for Gemini models and the older
//!   `parameters` subset for the Claude- and GPT-OSS-backed ones the
//!   Antigravity host serves; local `$ref`/`anyOf` are resolved because the
//!   host does not.
//! * Thinking is asked for with a model-family budget (the plugin's
//!   `antigravity-thinking.ts`), not the generic effort fields.
//! * Antigravity's official client omits `requestType` on chat traffic, and
//!   Google answers a request that names `"agent"` with a detail-free 429
//!   `RESOURCE_EXHAUSTED` even when quota is left (9router's executor note;
//!   verified against the live host on 2026-11-27). Only the IDE's envelope
//!   has these fields — the Gemini CLI's envelope is just identity + request.

use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{json, Map, Value};

use super::{
    agent, error_text, read_limited, refusal, ChatRequest, Delta, ToolCall, ToolResult, ToolSpec,
    Turn, Usage, Wire, LIST_TIMEOUT,
};
use crate::ai::{Kind, MAX_MODELS, MAX_MODEL_NAME};

/// Antigravity's current client identity: the official `agy` CLI 1.5.5 on
/// consumer auth (the fingerprint the actively maintained clients present,
/// e.g. pi-antigravity). The backend gates its model catalog and some
/// endpoints on it, so it must track the CLI rather than the older Hub build.
pub(crate) const ANTIGRAVITY_USER_AGENT: &str = "antigravity/cli/1.5.5 (aidev_client; os_type=linux; arch=amd64; cl=982146307; auth_method=consumer)";

/// The identity the real Antigravity client opens every request's system
/// prompt with (pi-antigravity builds its requests the same way).
pub(crate) const ANTIGRAVITY_IDENTITY: &str = "You are Antigravity, a powerful agentic AI coding assistant designed by Google DeepMind. You are pair programming with a user to solve coding tasks. Be concise, practical, and tool-aware.";

/// The `loadCodeAssist`/`onboardUser` metadata as the current Antigravity
/// client sends it: only the IDE type, in the enum's name form. The plugin
/// and 9router's older flows sent the numeric platform/plugin enums; the
/// current CLI leaves them for Google to infer.
pub(crate) fn antigravity_metadata() -> Value {
    json!({ "ideType": "ANTIGRAVITY" })
}

/// The Gemini CLI version its user agent carries (9router registry: 0.34.0).
pub(crate) const GEMINI_CLI_VERSION: &str = "0.34.0";
/// The `X-Goog-Api-Client` the Gemini CLI's node SDK sends.
pub(crate) const GEMINI_CLI_API_CLIENT: &str = "google-genai-sdk/1.41.0 gl-node/v22.19.0";
/// The onboarding calls' identity for the Gemini CLI (9router's `gemini.js`).
pub(crate) const ONBOARDING_USER_AGENT: &str = "google-api-nodejs-client/9.15.1";
pub(crate) const ONBOARDING_API_CLIENT: &str = "google-cloud-sdk vscode_cloudshelleditor/0.1";

/// Cloud Code's `ClientMetadata.ideType` for the Antigravity IDE.
const IDE_ANTIGRAVITY: u8 = 9;
/// Cloud Code's `ClientMetadata.pluginType` for a Gemini plugin.
const PLUGIN_GEMINI: u8 = 2;

/// The placeholder Google documents for a `functionCall` whose thought
/// signature RAST never saw (Gemini 3+ refuses an unsigned replay).
const THOUGHT_SIGNATURE_PLACEHOLDER: &str = "skip_thought_signature_validator";

/// Which Cloud Code client a request presents as.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Client {
    /// The Antigravity IDE.
    Antigravity,
    /// The Gemini CLI (the same Cloud Code host, its own client identity).
    GeminiCli,
}

impl Client {
    pub(crate) fn of(kind: Kind) -> Client {
        if kind == Kind::GeminiCli {
            Client::GeminiCli
        } else {
            Client::Antigravity
        }
    }
}

/// Cloud Code's platform enum, as the clients send it (the IDE uses the
/// binary's `ClientMetadata.Platform` values). The server's own platform is
/// reported; an unknown one is `UNSPECIFIED`.
pub(crate) fn platform_enum() -> u8 {
    match (std::env::consts::OS, std::env::consts::ARCH) {
        ("macos", "x86_64") => 1,
        ("macos", "aarch64") => 2,
        ("linux", "x86_64") => 3,
        ("linux", "aarch64") => 4,
        ("windows", "x86_64") => 5,
        _ => 0,
    }
}

/// The numeric client metadata the Gemini CLI sends to `loadCodeAssist` and
/// `onboardUser` (Antigravity has its own minimal
/// [`antigravity_metadata`]).
pub(crate) fn metadata() -> Value {
    json!({
        "ideType": IDE_ANTIGRAVITY,
        "platform": platform_enum(),
        "pluginType": PLUGIN_GEMINI,
    })
}

/// The Gemini CLI's user agent: `GeminiCLI/<version>/<model> (<os>; <arch>;
/// terminal)`, as the CLI and 9router spell it.
pub(crate) fn gemini_cli_user_agent(model: &str) -> String {
    let model = if model.trim().is_empty() {
        "unknown"
    } else {
        model.trim()
    };
    format!(
        "GeminiCLI/{GEMINI_CLI_VERSION}/{model} ({}; {}; terminal)",
        node_os(),
        node_arch()
    )
}

fn node_os() -> &'static str {
    match std::env::consts::OS {
        "macos" => "darwin",
        "windows" => "win32",
        other => other,
    }
}

fn node_arch() -> &'static str {
    match std::env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        "x86" => "x86",
        other => other,
    }
}

/// The body of a streamed Cloud Code generation over `wire`.
pub(crate) fn body(req: &ChatRequest, wire: Wire, turns: &[Turn]) -> Value {
    let client = Client::of(req.kind);
    let mut request = json!({ "contents": contents(turns, &req.model) });
    if !req.system.trim().is_empty() {
        request["systemInstruction"] = json!({"parts": [{"text": req.system}]});
    }
    if !req.tools.is_empty() {
        request["tools"] = json!([{"functionDeclarations": declarations(&req.tools, &req.model)}]);
        request["toolConfig"] = json!({"functionCallingConfig": {"mode": "VALIDATED"}});
    }
    let generation = generation_config(req, wire);
    if generation
        .as_object()
        .is_some_and(|fields| !fields.is_empty())
    {
        request["generationConfig"] = generation;
    }
    if !req.session.is_empty() {
        request["sessionId"] = json!(req.session);
    }
    match client {
        Client::Antigravity => json!({
            "project": req.account,
            "requestId": antigravity_request_id(turns.len()),
            "model": req.model,
            "userAgent": "antigravity",
            // No `requestType`: the official Antigravity client omits it on
            // the chat path, and Google buckets a request that names "agent"
            // with a detail-free 429 RESOURCE_EXHAUSTED even with quota.
            "request": request,
        }),
        Client::GeminiCli => json!({
            "project": req.account,
            "requestId": format!("agent-{}", uuid::Uuid::new_v4()),
            "model": req.model,
            "userAgent": "gemini-cli",
            "request": request,
        }),
    }
}

/// Antigravity's request id: `agent/<conversation>/<millis>/<trajectory>/<step>`
/// (the 9router executor recognises that shape and keeps a caller's id).
fn antigravity_request_id(contents: usize) -> String {
    let millis = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|since| since.as_millis())
        .unwrap_or(0);
    let step = contents.max(1) * 2 - 1;
    format!(
        "agent/{}/{millis}/{}/{step}",
        uuid::Uuid::new_v4(),
        uuid::Uuid::new_v4()
    )
}

/// The Gemini generation config: the request's limits, the sampling Google
/// still takes, and the model's thinking budget.
fn generation_config(req: &ChatRequest, wire: Wire) -> Value {
    let mut config = Map::new();
    if let Some(max) = req.max_output_tokens {
        // The Antigravity host rejects more than 64k output tokens per stream
        // (9router's cap); the Gemini CLI has no such published limit.
        let max = if req.kind == Kind::Antigravity {
            max.clamp(1, 64_000)
        } else {
            max.max(1)
        };
        config.insert("maxOutputTokens".into(), json!(max));
    }
    // Gemini 4 dropped the sampling parameters: forwarding them fails.
    if let Some(temperature) = req.temperature.filter(|_| !is_gemini_4(&req.model)) {
        config.insert("temperature".into(), json!(temperature));
    }
    if let Some(effort) = wire.effort {
        if let Some(thinking) = thinking_config(&req.model, effort) {
            config.insert("thinkingConfig".into(), thinking);
        }
    }
    Value::Object(config)
}

fn is_gemini_4(model: &str) -> bool {
    model.trim().starts_with("gemini-4")
}

/// The thinking budget a model family takes (the plugin's
/// `antigravity-thinking.ts`): Claude- and GPT-OSS-backed models fix a budget,
/// Gemini 3.x/4 tier it by effort, and an unknown model is left at Google's
/// default rather than guessing a level it rejects.
fn thinking_config(model: &str, effort: crate::ai::Effort) -> Option<Value> {
    let model = model.trim();
    let level = effort.as_str();
    let budget = if model.starts_with("claude-") {
        1024
    } else if model.starts_with("gpt-oss-") {
        8192
    } else if model.starts_with("gemini-3.1-pro") || model == "gemini-pro-agent" {
        if level == "high" || level == "max" {
            10001
        } else {
            1001
        }
    } else if model.starts_with("gemini-3.5-flash") || model == "gemini-3-flash-agent" {
        match level {
            "high" | "max" => 10_000,
            "medium" => 4000,
            _ => 1000,
        }
    } else if model.starts_with("gemini-") {
        match level {
            // -1 lets the model decide how long to think (its "dynamic" budget).
            "high" | "max" => -1,
            "medium" => 4000,
            _ => 1000,
        }
    } else {
        return None;
    };
    Some(json!({"includeThoughts": true, "thinkingBudget": budget}))
}

// ------------------------------------------------------------- contents

fn contents(turns: &[Turn], model: &str) -> Vec<Value> {
    let mut out: Vec<Value> = Vec::with_capacity(turns.len());
    let signed = wants_thought_signature(model);
    for turn in turns {
        match turn {
            Turn::User(user) => {
                let mut parts = text_parts(&user.text);
                parts.extend(
                    user.ready_files().map(
                        |file| json!({"inlineData": {"mimeType": file.mime, "data": file.data}}),
                    ),
                );
                push_content(&mut out, "user", parts);
            }
            Turn::Assistant { text, calls, .. } => {
                let mut parts = Vec::with_capacity(calls.len() + 1);
                if !text.trim().is_empty() {
                    parts.push(json!({"text": text}));
                }
                for (index, call) in calls.iter().enumerate() {
                    let mut part = json!({
                        "functionCall": {
                            "id": call.id,
                            "name": call.name,
                            "args": call_arguments(&call.input),
                        }
                    });
                    // Gemini 3/4 check the first replayed call of a turn.
                    if signed && index == 0 {
                        part["thoughtSignature"] = json!(THOUGHT_SIGNATURE_PLACEHOLDER);
                    }
                    parts.push(part);
                }
                push_content(&mut out, "model", parts);
            }
            Turn::Results(results) => {
                let parts = results
                    .iter()
                    .map(|result| {
                        json!({"functionResponse": {
                            "id": result.id,
                            "name": result.name,
                            "response": tool_response(result),
                        }})
                    })
                    .collect();
                push_content(&mut out, "user", parts);
            }
        }
    }
    if out.is_empty() {
        // Gemini needs at least one content, and the first one is the person's.
        out.push(json!({"role": "user", "parts": [{"text": "."}]}));
    }
    out
}

/// Join a turn's parts into the content with the same role (Gemini takes one
/// content per role; RAST's history may have two user turns in a row).
fn push_content(out: &mut Vec<Value>, role: &str, parts: Vec<Value>) {
    if parts.is_empty() {
        return;
    }
    if let Some(last) = out.last_mut() {
        if last["role"] == role {
            if let Some(existing) = last["parts"].as_array_mut() {
                existing.extend(parts);
                return;
            }
        }
    }
    out.push(json!({"role": role, "parts": parts}));
}

fn text_parts(text: &str) -> Vec<Value> {
    if text.trim().is_empty() {
        Vec::new()
    } else {
        vec![json!({"text": text})]
    }
}

/// A replayed call's arguments: Gemini's `args` is a protobuf `Struct`, so
/// only a JSON object survives (the generic layer keeps invalid arguments as
/// a string; those replay empty).
fn call_arguments(input: &Value) -> Value {
    if input.is_object() {
        input.clone()
    } else {
        json!({})
    }
}

/// The `functionResponse.response` value: a JSON object as the tool returned
/// it, anything else wrapped under `output` (a bare array or scalar is
/// rejected). Errors carry `isError`, as the other Cloud Code clients send.
fn tool_response(result: &ToolResult) -> Value {
    let output = serde_json::from_str::<Value>(&result.output)
        .unwrap_or_else(|_| Value::String(result.output.clone()));
    let mut response = match output {
        Value::Object(object) => object,
        other => {
            let mut object = Map::new();
            object.insert("output".into(), other);
            object
        }
    };
    if result.is_error {
        response.insert("isError".into(), json!(true));
    }
    Value::Object(response)
}

/// Gemini 3 and 4 refuse an unsigned replayed function call.
fn wants_thought_signature(model: &str) -> bool {
    let model = model.trim();
    model.starts_with("gemini-3") || model.starts_with("gemini-4")
}

// ---------------------------------------------------------------- tools

/// A tool's `functionDeclarations` entry: the JSON Schema for Gemini models,
/// the older reduced `parameters` for the Claude/GPT-OSS ones.
fn declarations(tools: &[ToolSpec], model: &str) -> Vec<Value> {
    let legacy = model.starts_with("claude-") || model.starts_with("gpt-oss-");
    tools
        .iter()
        .map(|tool| {
            let mut declaration = json!({
                "name": tool.name,
                "description": tool.description,
            });
            let parameters = tool_parameters(&tool.parameters, legacy);
            let field = if legacy {
                "parameters"
            } else {
                "parametersJsonSchema"
            };
            declaration[field] = parameters;
            declaration
        })
        .collect()
}

/// One tool's parameter schema for the host: local references resolved
/// (Google's JSON-schema parser does not fetch `$defs`), the root forced to
/// an object, and for the legacy subset only the keywords it knows.
fn tool_parameters(schema: &Value, legacy: bool) -> Value {
    let mut resolved = resolve_refs(schema, schema, &mut Vec::new());
    if !resolved.is_object() {
        return json!({"type": "object", "properties": {}});
    }
    let object = resolved.as_object_mut().expect("checked above");
    if !object.contains_key("type") {
        object.insert("type".into(), json!("object"));
    }
    if legacy {
        legacy_schema(&resolved)
    } else {
        resolved
    }
}

/// Resolve local `$ref`s (`#/…`) against the schema itself and drop the
/// definition containers, which the host rejects. A reference that cannot be
/// resolved (remote, a cycle) is dropped rather than failing the request.
fn resolve_refs(value: &Value, root: &Value, seen: &mut Vec<String>) -> Value {
    match value {
        Value::Array(items) => Value::Array(
            items
                .iter()
                .map(|item| resolve_refs(item, root, seen))
                .collect(),
        ),
        Value::Object(fields) => {
            if let Some(reference) = fields.get("$ref").and_then(Value::as_str) {
                if let Some(mut target) = follow_ref(reference, root, seen) {
                    if let Some(object) = target.as_object_mut() {
                        for (key, item) in fields {
                            if key != "$ref" {
                                object.insert(key.clone(), resolve_refs(item, root, seen));
                            }
                        }
                    }
                    return target;
                }
            }
            let mut out = Map::new();
            for (key, item) in fields {
                if matches!(
                    key.as_str(),
                    "$schema" | "$id" | "$defs" | "definitions" | "$ref"
                ) {
                    continue;
                }
                out.insert(key.clone(), resolve_refs(item, root, seen));
            }
            Value::Object(out)
        }
        other => other.clone(),
    }
}

fn follow_ref(reference: &str, root: &Value, seen: &mut Vec<String>) -> Option<Value> {
    let path = reference.strip_prefix("#/")?;
    if seen.iter().any(|known| known == reference) {
        return None;
    }
    let mut target = root;
    for segment in path.split('/') {
        let key = segment.replace("~1", "/").replace("~0", "~");
        target = target.get(key.as_str())?;
    }
    seen.push(reference.to_string());
    let resolved = resolve_refs(target, root, seen);
    seen.pop();
    Some(resolved)
}

/// The reduced schema the Claude/GPT-OSS bridges take: type, description,
/// properties, required, items and enum only; `allOf` merged, `anyOf`/`oneOf`
/// widened so no alternative is made uncallable.
fn legacy_schema(value: &Value) -> Value {
    let Some(fields) = value.as_object() else {
        return value.clone();
    };
    let mut schema = Map::new();
    if let Some(members) = fields.get("allOf").and_then(Value::as_array) {
        // An intersection holds every member's constraints at once.
        for member in members {
            absorb(&mut schema, member);
        }
    }
    for keyword in ["anyOf", "oneOf"] {
        let Some(variants) = fields.get(keyword).and_then(Value::as_array) else {
            continue;
        };
        let variants: Vec<Value> = variants
            .iter()
            .filter(|variant| variant.get("type") != Some(&json!("null")))
            .cloned()
            .collect();
        if variants.len() == 1 {
            absorb(&mut schema, &variants[0]);
        } else if !variants.is_empty() {
            absorb(&mut schema, &widen(&variants));
        }
    }
    for (key, value) in fields {
        match key.as_str() {
            "type" => match value.as_array() {
                Some(types) => {
                    let types: Vec<&Value> = types
                        .iter()
                        .filter(|kind| *kind != &json!("null"))
                        .collect();
                    if types.len() == 1 {
                        schema.insert("type".into(), types[0].clone());
                    } else if !types.is_empty()
                        && types
                            .iter()
                            .all(|kind| matches!(kind.as_str(), Some("integer" | "number")))
                    {
                        schema.insert("type".into(), json!("number"));
                    }
                }
                None => {
                    schema.insert("type".into(), value.clone());
                }
            },
            "properties" => {
                if let Some(properties) = value.as_object() {
                    let kept: Map<String, Value> = properties
                        .iter()
                        .map(|(name, property)| (name.clone(), legacy_schema(property)))
                        .collect();
                    schema.insert("properties".into(), Value::Object(kept));
                }
            }
            "items" => {
                schema.insert("items".into(), legacy_schema(value));
            }
            "description" | "required" => {
                schema.insert(key.clone(), value.clone());
            }
            "enum"
                if value
                    .as_array()
                    .is_some_and(|choices| choices.iter().all(Value::is_string)) =>
            {
                schema.insert(key.clone(), value.clone());
            }
            _ => {}
        }
    }
    Value::Object(schema)
}

/// Fold schema alternatives into one shape never narrower than any of them:
/// an object keeps every property and only the fields all require, an array
/// widens its items, scalars of one type keep it.
fn widen(variants: &[Value]) -> Value {
    let members: Vec<&Map<String, Value>> = variants.iter().filter_map(Value::as_object).collect();
    if members.is_empty() || members.len() != variants.len() {
        return json!({});
    }
    let types: Vec<Option<&str>> = members
        .iter()
        .map(|member| member.get("type").and_then(Value::as_str))
        .collect();
    if types.iter().any(Option::is_none) {
        return json!({});
    }
    let kinds: Vec<&str> = types.into_iter().flatten().collect();
    let unique: Vec<&str> = {
        let mut known: Vec<&str> = Vec::new();
        for kind in kinds {
            if !known.contains(&kind) {
                known.push(kind);
            }
        }
        known
    };
    let kind = if unique.len() == 1 {
        unique[0]
    } else if unique
        .iter()
        .all(|kind| matches!(*kind, "integer" | "number"))
    {
        "number"
    } else {
        return json!({});
    };
    if kind == "object" {
        let mut properties = Map::new();
        for member in &members {
            let Some(fields) = member.get("properties").and_then(Value::as_object) else {
                continue;
            };
            for (name, property) in fields {
                match properties.get(name) {
                    Some(known) if known == property => {}
                    Some(known) => {
                        let merged = widen(&[known.clone(), property.clone()]);
                        properties.insert(name.clone(), merged);
                    }
                    None => {
                        properties.insert(name.clone(), property.clone());
                    }
                }
            }
        }
        let required = shared_required(&members);
        let mut object = Map::new();
        object.insert("type".into(), json!(kind));
        if !properties.is_empty() {
            object.insert("properties".into(), Value::Object(properties));
        }
        if !required.is_empty() {
            object.insert("required".into(), json!(required));
        }
        return Value::Object(object);
    }
    if kind == "array" {
        let items: Vec<Value> = members
            .iter()
            .map(|member| member.get("items").cloned().unwrap_or_else(|| json!({})))
            .collect();
        return json!({"type": "array", "items": widen(&items)});
    }
    let choices: Vec<Option<Vec<Value>>> = members
        .iter()
        .map(|member| string_choices(member))
        .collect();
    if choices.iter().all(Option::is_some) {
        let mut known: Vec<Value> = Vec::new();
        for choice in choices.into_iter().flatten() {
            for value in choice {
                if !known.contains(&value) {
                    known.push(value);
                }
            }
        }
        return json!({"type": kind, "enum": known});
    }
    json!({ "type": kind })
}

fn shared_required(members: &[&Map<String, Value>]) -> Vec<String> {
    let Some(first) = members.first() else {
        return Vec::new();
    };
    let first: Vec<String> = first
        .get("required")
        .and_then(Value::as_array)
        .map(|names| {
            names
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();
    first
        .into_iter()
        .filter(|name| {
            members.iter().all(|member| {
                member
                    .get("required")
                    .and_then(Value::as_array)
                    .is_some_and(|names| names.iter().any(|known| known == name))
            })
        })
        .collect()
}

fn string_choices(member: &Map<String, Value>) -> Option<Vec<Value>> {
    if let Some(constant) = member.get("const") {
        return constant.as_str().map(|value| vec![json!(value)]);
    }
    let choices = member.get("enum")?.as_array()?;
    if choices.iter().all(Value::is_string) {
        Some(choices.clone())
    } else {
        None
    }
}

fn absorb(schema: &mut Map<String, Value>, extra: &Value) {
    let Some(fields) = extra.as_object() else {
        return;
    };
    for (key, value) in fields {
        match key.as_str() {
            "properties" => {
                let properties = schema.entry("properties").or_insert_with(|| json!({}));
                if let (Some(into), Some(from)) = (properties.as_object_mut(), value.as_object()) {
                    for (name, property) in from {
                        into.insert(name.clone(), property.clone());
                    }
                }
            }
            "required" => {
                let required = schema.entry("required").or_insert_with(|| json!([]));
                if let (Some(into), Some(from)) = (required.as_array_mut(), value.as_array()) {
                    for name in from {
                        if !into.contains(name) {
                            into.push(name.clone());
                        }
                    }
                }
            }
            _ => {
                schema.insert(key.clone(), value.clone());
            }
        }
    }
}

// --------------------------------------------------------------- catalog

/// `fetchAvailableModels`: Cloud Code's model catalog for a signed-in
/// account, `{models: {"<id>": {…}}}` (or an array of `{id|model|name}`).
/// `identity` is the client's headers (the host fingerprints the caller).
pub(crate) fn fetch_available_models(
    base_url: &str,
    token: &str,
    account: &str,
    identity: &[(&'static str, String)],
) -> Result<Vec<String>, String> {
    parse_available_models(&available_models_body(base_url, token, account, identity)?)
}

/// What the account has left, from the same catalog: each model's
/// `quotaInfo` (see [`parse_quota_windows`]).
pub(crate) fn fetch_quota(
    base_url: &str,
    token: &str,
    account: &str,
    identity: &[(&'static str, String)],
    now_ms: i64,
) -> Result<Vec<super::limits::Window>, String> {
    let body = available_models_body(base_url, token, account, identity)?;
    Ok(parse_quota_windows(&body, now_ms))
}

pub(crate) fn available_models_body(
    base_url: &str,
    token: &str,
    account: &str,
    identity: &[(&'static str, String)],
) -> Result<String, String> {
    internal_post(
        base_url,
        "fetchAvailableModels",
        "the model list",
        token,
        account,
        identity,
    )
}

/// What an Antigravity account has left per pool and window, from the
/// IDE's own quota summary (`v1internal:retrieveUserQuotaSummary`, as
/// 9router reads it): "Gemini (5h)", "Gemini (Weekly)", "Claude & GPT (5h)", …
pub(crate) fn fetch_quota_summary(
    base_url: &str,
    token: &str,
    account: &str,
    identity: &[(&'static str, String)],
    now_ms: i64,
) -> Result<Vec<super::limits::Window>, String> {
    let body = internal_post(
        base_url,
        "retrieveUserQuotaSummary",
        "the quota summary",
        token,
        account,
        identity,
    )?;
    Ok(parse_quota_summary(&body, now_ms))
}

/// `POST {base}/v1internal:{method} {project}` with the bearer and the
/// client's identity headers; the answer's text.
fn internal_post(
    base_url: &str,
    method: &str,
    what: &str,
    token: &str,
    account: &str,
    identity: &[(&'static str, String)],
) -> Result<String, String> {
    let base = base_url.trim().trim_end_matches('/');
    if base.is_empty() {
        return Err("Google's Cloud Code has no address; set its base URL".into());
    }
    let url = format!("{base}/v1internal:{method}");
    let body = if account.is_empty() {
        json!({})
    } else {
        json!({"project": account})
    }
    .to_string();
    let mut request = agent(LIST_TIMEOUT)
        .post(&url)
        .header("Authorization", format!("Bearer {token}"))
        .header("Content-Type", "application/json")
        .header("Accept", "application/json");
    for (name, value) in identity {
        request = request.header(*name, value.clone());
    }
    let response = request
        .send(body.as_bytes())
        .map_err(|e| format!("cannot reach Google's Cloud Code: {e}"))?;
    let status = response.status().as_u16();
    let text = read_limited(response.into_body(), 4 * 1024 * 1024);
    if !(200..300).contains(&status) {
        // Google's own words (e.g. a 403 naming the client it expects).
        let said = refusal(status, &text);
        let said = said.split_once("): ").map(|(_, said)| said).unwrap_or("");
        return Err(if said.is_empty() {
            format!("Google's Cloud Code refused {what} (HTTP {status})")
        } else {
            format!("Google's Cloud Code refused {what} (HTTP {status}): {said}")
        });
    }
    Ok(text)
}

/// The pool a quota summary group names (Gemini, Claude & GPT, Gemini
/// Argon), in the order the cards show them, and the catalog family whose
/// models draw from it.
fn summary_family(name: &str) -> Option<(usize, &'static str, usize)> {
    let lower = name.to_ascii_lowercase();
    if lower.contains("argon") {
        Some((2, "Gemini Argon", 2))
    } else if lower.contains("gemini") {
        Some((0, "Gemini", 1))
    } else if lower.contains("claude") || lower.contains("gpt") {
        Some((1, "Claude & GPT", 0))
    } else {
        None
    }
}

/// `{groups: [{displayName, buckets: [{window: "5h"|"weekly"|…, bucketId,
/// displayName, remainingFraction, resetTime, disabled}]}]}` (or under
/// `quotaSummary`): one window per pool and period, the 5-hour ones first.
/// A disabled 5-hour bucket (the week ran out) counts as used up; a
/// disabled weekly one is left out.
pub(crate) fn parse_quota_summary(body: &str, now_ms: i64) -> Vec<super::limits::Window> {
    let Ok(value) = serde_json::from_str::<Value>(body) else {
        return Vec::new();
    };
    let groups = value
        .get("groups")
        .or_else(|| value.pointer("/quotaSummary/groups"))
        .and_then(Value::as_array);
    // (weekly, family order) → window
    let mut found: Vec<(bool, usize, super::limits::Window)> = Vec::new();
    for group in groups.into_iter().flatten() {
        let name = group["displayName"].as_str().unwrap_or_default();
        let Some((order, family, _)) = summary_family(name) else {
            continue;
        };
        for bucket in group["buckets"].as_array().into_iter().flatten() {
            let period = bucket["window"]
                .as_str()
                .unwrap_or_default()
                .to_ascii_lowercase();
            let text = format!(
                "{} {}",
                bucket["bucketId"].as_str().unwrap_or_default(),
                bucket["displayName"].as_str().unwrap_or_default()
            )
            .to_ascii_lowercase();
            let weekly = period == "weekly" || text.contains("weekly");
            let session = period == "5h"
                || period == "daily"
                || text.contains("five hour")
                || text.contains("5h")
                || text.contains("daily");
            if !weekly && !session {
                continue;
            }
            let disabled = bucket["disabled"] == true;
            if disabled && weekly {
                continue;
            }
            let left = if disabled {
                0.0
            } else {
                match bucket["remainingFraction"].as_f64() {
                    Some(f) => f.clamp(0.0, 1.0),
                    None => continue,
                }
            };
            if found.iter().any(|(w, o, _)| *w == weekly && *o == order) {
                continue;
            }
            found.push((
                weekly,
                order,
                super::limits::Window {
                    name: format!("{family} ({})", if weekly { "Weekly" } else { "5h" }),
                    used_percent: Some(((1.0 - left) * 1000.0).round() / 10.0),
                    resets_at: super::limits::reset_at(&bucket["resetTime"], now_ms),
                    ..Default::default()
                },
            ));
        }
    }
    found.sort_by_key(|(weekly, order, _)| (*weekly, *order));
    found.into_iter().map(|(_, _, w)| w).collect()
}

/// The quota summary's windows with what the model list adds: each pool's
/// models (those of the app's model menu, so a chat shows the windows of its
/// model), the image models' own limits between the 5-hour and weekly ones,
/// and a 5-hour window marked used up when every model of its pool is (the
/// summary can lag).
pub(crate) fn with_catalog(
    mut summary: Vec<super::limits::Window>,
    catalog: Option<&str>,
    now_ms: i64,
) -> Vec<super::limits::Window> {
    let catalog = catalog.and_then(|body| serde_json::from_str::<Value>(body).ok());
    let menu = catalog.as_ref().and_then(menu_models);
    let models = catalog
        .as_ref()
        .and_then(|v| v.get("models").and_then(Value::as_object).cloned())
        .unwrap_or_default();
    let mut images = Vec::new();
    for window in &mut summary {
        let Some((_, _, catalog_family)) = summary_family(&window.name) else {
            continue;
        };
        let mut pool: Vec<(String, f64, Option<i64>)> = Vec::new();
        for (id, model) in &models {
            if !usable_model(id) || hidden(model) || quota_family(id).0 != catalog_family {
                continue;
            }
            if menu.as_ref().is_some_and(|menu| !menu.contains(id)) {
                continue;
            }
            // Argon has its own pool; Gemini's leaves it out.
            if catalog_family == 1 && id.to_ascii_lowercase().contains("argon") {
                continue;
            }
            let info = &model["quotaInfo"];
            let left = info["remainingFraction"]
                .as_f64()
                .or_else(|| info.get("resetTime").map(|_| 0.0))
                .unwrap_or(1.0);
            pool.push((
                id.clone(),
                left,
                super::limits::reset_at(&info["resetTime"], now_ms),
            ));
        }
        pool.sort_by(|a, b| a.0.cmp(&b.0));
        let session = window.name.ends_with("(5h)");
        if session
            && !pool.is_empty()
            && pool.iter().all(|(_, left, _)| *left <= 0.0)
            && window.used_percent.is_some_and(|u| u < 100.0)
        {
            window.used_percent = Some(100.0);
            if let Some(latest) = pool.iter().filter_map(|(_, _, at)| *at).max() {
                window.resets_at = Some(latest);
            }
        }
        window.models = pool.into_iter().map(|(id, _, _)| id).collect();
    }
    for (id, model) in &models {
        if !id.to_ascii_lowercase().contains("image") || hidden(model) {
            continue;
        }
        let info = &model["quotaInfo"];
        let Some(left) = info["remainingFraction"]
            .as_f64()
            .or_else(|| info.get("resetTime").map(|_| 0.0))
        else {
            continue;
        };
        let name = model["displayName"]
            .as_str()
            .map(str::trim)
            .filter(|n| !n.is_empty())
            .unwrap_or(id)
            .to_string();
        images.push(super::limits::Window {
            name,
            used_percent: Some(((1.0 - left.clamp(0.0, 1.0)) * 1000.0).round() / 10.0),
            resets_at: super::limits::reset_at(&info["resetTime"], now_ms),
            models: vec![id.clone()],
            ..Default::default()
        });
    }
    images.sort_by(|a, b| a.name.cmp(&b.name));
    let at = summary
        .iter()
        .position(|w| !w.name.ends_with("(5h)"))
        .unwrap_or(summary.len());
    summary.splice(at..at, images);
    summary
}

/// The limits in a catalog: each model's `quotaInfo {remainingFraction,
/// resetTime}` (a used-up model keeps only `resetTime`), one window per
/// family of models that share a pool (Claude and GPT, Gemini, Gemini
/// Argon, the rest); a family whose models stand apart gets a window per
/// group, named after its first model. Each window lists its models.
pub(crate) fn parse_quota_windows(body: &str, now_ms: i64) -> Vec<super::limits::Window> {
    let Ok(value) = serde_json::from_str::<Value>(body) else {
        return Vec::new();
    };
    let Some(models) = value.get("models").and_then(Value::as_object) else {
        return Vec::new();
    };
    let menu = menu_models(&value);
    // (family order, family label) → groups of (left, reset) → models.
    struct Group {
        left: f64,
        resets_at: Option<i64>,
        label: String,
        models: Vec<String>,
    }
    let mut families: Vec<(usize, &'static str, Vec<Group>)> = Vec::new();
    for (id, model) in models {
        if !usable_model(id) || hidden(model) {
            continue;
        }
        if menu.as_ref().is_some_and(|menu| !menu.contains(id)) {
            continue;
        }
        let Some(info) = model.get("quotaInfo").filter(|q| q.is_object()) else {
            continue;
        };
        let resets_at = info
            .get("resetTime")
            .and_then(Value::as_str)
            .and_then(|t| chrono::DateTime::parse_from_rfc3339(t.trim()).ok())
            .map(|t| t.timestamp_millis())
            .filter(|at| *at > now_ms);
        let left = match info.get("remainingFraction").and_then(Value::as_f64) {
            Some(f) => f.clamp(0.0, 1.0),
            // Used up: Google leaves the share out and keeps the reset.
            None if info.get("resetTime").is_some() => 0.0,
            None => continue,
        };
        let (order, family) = quota_family(id);
        let label = model
            .get("displayName")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|n| !n.is_empty())
            .unwrap_or(id)
            .to_string();
        let at = match families.iter().position(|(o, _, _)| *o == order) {
            Some(at) => at,
            None => {
                families.push((order, family, Vec::new()));
                families.len() - 1
            }
        };
        let groups = &mut families[at].2;
        // Models in one pool report the same share and reset (to the minute).
        let same = |g: &Group| {
            (g.left - left).abs() < 0.0005
                && g.resets_at.map(|t| t / 60_000) == resets_at.map(|t| t / 60_000)
        };
        match groups.iter_mut().find(|g| same(g)) {
            Some(group) => group.models.push(id.clone()),
            None => groups.push(Group {
                left,
                resets_at,
                label,
                models: vec![id.clone()],
            }),
        }
    }
    families.sort_by_key(|(order, _, _)| *order);
    let mut out = Vec::new();
    for (_, family, mut groups) in families {
        let alone = groups.len() == 1;
        groups.sort_by(|a, b| a.left.total_cmp(&b.left));
        for group in groups {
            let mut models = group.models;
            models.sort();
            out.push(super::limits::Window {
                name: if alone {
                    family.to_string()
                } else {
                    format!("{family}: {}", group.label)
                },
                used_percent: Some(((1.0 - group.left) * 1000.0).round() / 10.0),
                resets_at: group.resets_at,
                models,
                ..Default::default()
            });
        }
    }
    out
}

/// The pool a Cloud Code model draws from, as Antigravity shares them.
fn quota_family(id: &str) -> (usize, &'static str) {
    let lower = id.to_ascii_lowercase();
    if lower.starts_with("claude") || lower.starts_with("gpt") {
        (0, "Claude and GPT")
    } else if lower.starts_with("gemini") && lower.contains("argon") {
        (2, "Gemini Argon")
    } else if lower.starts_with("gemini") {
        (1, "Gemini")
    } else {
        (3, "Other models")
    }
}

/// The models the Antigravity app's own model menu offers: the catalog's
/// `agentModelSorts` ("Recommended": Gemini 4 Neon, Carbon, Hydrogen, Claude
/// Opus and Sonnet 5.5 at each thinking level), in the menu's order. The rest
/// of the catalog serves the IDE's other work (tab completion, commit
/// messages, web search) or is gone from the menu. Left out: an entry the
/// account's plan does not get (`…-disabled`) and one the catalog hides or
/// does not list. `None`: the catalog has no menu.
fn menu_models(value: &Value) -> Option<Vec<String>> {
    let sorts = value.get("agentModelSorts")?.as_array()?;
    let listed = value.get("models").and_then(Value::as_object);
    let mut out = Vec::new();
    for sort in sorts {
        for group in sort["groups"].as_array().into_iter().flatten() {
            let ids = group["modelIds"].as_array().into_iter().flatten();
            for id in ids.filter_map(Value::as_str) {
                if !usable_model(id) {
                    continue;
                }
                if let Some(listed) = listed {
                    if !listed.get(id).is_some_and(|model| !hidden(model)) {
                        continue;
                    }
                }
                push_unique(&mut out, id);
            }
        }
    }
    out.truncate(MAX_MODELS);
    (!out.is_empty()).then_some(out)
}

/// [`menu_models`] of a catalog answer.
pub(crate) fn menu_models_of(body: &str) -> Option<Vec<String>> {
    menu_models(&serde_json::from_str::<Value>(body).ok()?)
}

/// The catalog's usable model ids: the app's model menu when the catalog has
/// one ([`menu_models`]); otherwise every entry but internal, disabled,
/// image and test routes, duplicates dropped, in the order the host lists
/// them.
pub(crate) fn parse_available_models(body: &str) -> Result<Vec<String>, String> {
    let value: Value = serde_json::from_str(body)
        .map_err(|_| "Google's Cloud Code sent a model list RAST cannot read".to_string())?;
    let models = value
        .get("models")
        .ok_or("Google's Cloud Code sent no model list")?;
    if let Some(menu) = menu_models(&value) {
        return Ok(menu);
    }
    let mut out: Vec<String> = Vec::new();
    match models {
        Value::Object(entries) => {
            for (id, model) in entries {
                if !usable_model(id) || hidden(model) {
                    continue;
                }
                push_unique(&mut out, id);
            }
        }
        Value::Array(entries) => {
            for entry in entries {
                let Some(id) = entry
                    .get("id")
                    .or_else(|| entry.get("model"))
                    .or_else(|| entry.get("name"))
                    .and_then(Value::as_str)
                else {
                    continue;
                };
                if !usable_model(id) || hidden(entry) {
                    continue;
                }
                push_unique(&mut out, id);
            }
        }
        _ => return Err("Google's Cloud Code sent no model list".into()),
    }
    out.truncate(MAX_MODELS);
    Ok(out)
}

/// Whether the catalog hides this entry (`isInternal`, `disabled`,
/// `selectable: false`).
fn hidden(model: &Value) -> bool {
    model.get("isInternal").and_then(Value::as_bool) == Some(true)
        || model.get("disabled").and_then(Value::as_bool) == Some(true)
        || model.get("selectable").and_then(Value::as_bool) == Some(false)
}

/// Whether a catalog key names a model rather than a tab, test, image or
/// voice route (the same exclusions the references apply).
fn usable_model(id: &str) -> bool {
    let id = id.trim();
    if id.is_empty() || id.len() > MAX_MODEL_NAME {
        return false;
    }
    let lower = id.to_ascii_lowercase();
    !(lower.starts_with("tab_")
        || lower
            .strip_prefix("chat_")
            .is_some_and(|rest| rest.chars().all(|c| c.is_ascii_digit()))
        || lower.ends_with("-disabled")
        || lower.contains("-image")
        || lower.contains("-tts")
        || lower.contains("imagen")
        || lower.contains("embed"))
}

fn push_unique(out: &mut Vec<String>, id: &str) {
    let id = id.trim();
    if !out.iter().any(|known| known == id) {
        out.push(id.to_string());
    }
}

// --------------------------------------------------------------- events

/// Where an event's payload is: Cloud Code wraps every one in `{"response":
/// …}`, but some errors and raw answers arrive unwrapped.
fn response_of(event: &Value) -> &Value {
    match event.get("response") {
        Some(response) if response.is_object() => response,
        _ => event,
    }
}

/// Cloud Code's event stream: one `data:` payload at a time, keeping what
/// the events report across lines (usage, done, the calls the reply asked
/// for).
#[derive(Debug, Default)]
pub struct Parser {
    /// Tokens the provider reported.
    pub usage: Usage,
    /// The reply is done (`response.candidates[0].finishReason`).
    pub done: bool,
    /// Calls the reply asked for, in order.
    calls: Vec<ToolCall>,
}

impl Parser {
    /// One `data:` payload (already parsed as JSON).
    pub(crate) fn line(&mut self, event: &Value) -> Result<Vec<Delta>, String> {
        let response = response_of(event);
        if let Some(error) = response.get("error").filter(|error| !error.is_null()) {
            return Err(error_text(error));
        }
        if let Some(reason) = response
            .pointer("/promptFeedback/blockReason")
            .and_then(Value::as_str)
        {
            return Err(format!("Google blocked the request ({reason})"));
        }
        if let Some(metadata) = response
            .get("usageMetadata")
            .filter(|usage| usage.is_object())
        {
            self.usage = usage_of(metadata);
        }
        let mut out = Vec::new();
        let candidate = response.pointer("/candidates/0");
        if let Some(parts) = candidate
            .and_then(|candidate| candidate.pointer("/content/parts"))
            .and_then(Value::as_array)
        {
            for part in parts {
                self.part(part, &mut out);
            }
        }
        if let Some(reason) = candidate
            .and_then(|candidate| candidate.get("finishReason"))
            .and_then(Value::as_str)
        {
            self.done = true;
            if matches!(
                reason,
                "SAFETY" | "RECITATION" | "BLOCKLIST" | "PROHIBITED_CONTENT" | "SPII"
            ) {
                return Err(format!("Google blocked the reply ({reason})"));
            }
        }
        Ok(out)
    }

    /// One content part: answer text, a thought (reasoning), or a complete
    /// function call. Images the model may return are not part of RAST's
    /// reply model and are left out.
    fn part(&mut self, part: &Value, out: &mut Vec<Delta>) {
        let thought = part.get("thought").and_then(Value::as_bool) == Some(true);
        if let Some(text) = part
            .get("text")
            .and_then(Value::as_str)
            .filter(|text| !text.is_empty())
        {
            out.push(if thought {
                Delta::Reasoning(text.to_string())
            } else {
                Delta::Text(text.to_string())
            });
        }
        if let Some(call) = part.get("functionCall").filter(|call| call.is_object()) {
            let name = call
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let input = match call.get("args") {
                None | Some(Value::Null) => json!({}),
                Some(Value::Object(_)) => call["args"].clone(),
                Some(Value::String(text)) => serde_json::from_str(text)
                    .ok()
                    .filter(Value::is_object)
                    .unwrap_or_else(|| json!({})),
                Some(_) => json!({}),
            };
            self.calls.push(ToolCall {
                id: call
                    .get("id")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
                name,
                input,
            });
        }
    }

    /// The calls the reply asked for, in order (ids made up where the
    /// provider sent none or repeated one).
    pub fn take_calls(&mut self) -> Vec<ToolCall> {
        let mut used: Vec<String> = Vec::new();
        std::mem::take(&mut self.calls)
            .into_iter()
            .enumerate()
            .map(|(index, mut call)| {
                if call.id.is_empty() || used.contains(&call.id) {
                    let mut id = format!("call_{index}");
                    while used.contains(&id) {
                        id.push('_');
                    }
                    call.id = id;
                }
                used.push(call.id.clone());
                call
            })
            .collect()
    }
}

/// Gemini's usage metadata: `promptTokenCount` is all input (cached included,
/// as RAST counts it); `candidatesTokenCount` the reply's tokens;
/// `thoughtsTokenCount` is already part of the candidates count.
fn usage_of(metadata: &Value) -> Usage {
    let part = |key: &str| {
        metadata
            .get(key)
            .and_then(Value::as_i64)
            .unwrap_or(0)
            .max(0)
    };
    Usage {
        input: part("promptTokenCount"),
        output: part("candidatesTokenCount"),
        cache_read: part("cachedContentTokenCount"),
        cache_write: 0,
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use crate::ai::{Effort, Protocol};

    fn request(kind: Kind, model: &str) -> ChatRequest {
        ChatRequest {
            kind,
            base_url: "https://cloudcode-pa.googleapis.com".into(),
            api_key: None,
            model: model.into(),
            system: "be brief".into(),
            messages: vec![Turn::User("hi".into())],
            tools: Vec::new(),
            temperature: Some(0.2),
            max_output_tokens: Some(8192),
            effort: None,
            session: "conv-1".into(),
            account: "project-1".into(),
        }
    }

    fn wire(kind: Kind, effort: Option<Effort>) -> Wire {
        Wire {
            protocol: Protocol::CloudCode,
            effort,
            ..Wire::of(kind)
        }
    }

    fn call(id: &str, name: &str, input: Value) -> ToolCall {
        ToolCall {
            id: id.into(),
            name: name.into(),
            input,
        }
    }

    fn user(text: &str) -> Turn {
        Turn::User(text.into())
    }

    #[test]
    fn images_and_pdfs_go_as_inline_data() {
        let turns = vec![Turn::User(crate::ai::provider::UserTurn {
            text: "What is this?".into(),
            files: vec![crate::ai::provider::Attachment {
                id: "f".into(),
                name: "cat.png".into(),
                mime: "image/png".into(),
                size: 3,
                is_text: false,
                data: "QUJD".into(),
            }],
        })];
        let req = request(Kind::GeminiCli, "gemini-3.1-pro");
        let envelope = body(&req, wire(Kind::GeminiCli, None), &turns);
        assert_eq!(
            envelope["request"]["contents"][0]["parts"],
            json!([
                {"text": "What is this?"},
                {"inlineData": {"mimeType": "image/png", "data": "QUJD"}},
            ])
        );
    }

    /// The envelope the Antigravity IDE's client sends: the Cloud Code
    /// project, the IDE identity, a request id in the shape the host expects
    /// and the Gemini request inside.
    #[test]
    fn the_antigravity_envelope_is_the_ides() {
        let req = request(Kind::Antigravity, "gemini-3-pro-preview");
        let envelope = body(
            &req,
            wire(Kind::Antigravity, Some(Effort::High)),
            &[user("hi")],
        );
        assert_eq!(envelope["project"], "project-1");
        assert_eq!(envelope["model"], "gemini-3-pro-preview");
        assert_eq!(envelope["userAgent"], "antigravity");
        assert!(envelope.get("requestType").is_none(), "{envelope}");
        let request_id = envelope["requestId"].as_str().expect("a request id");
        let pieces: Vec<&str> = request_id.split('/').collect();
        assert_eq!(pieces.len(), 5, "{request_id}");
        assert_eq!(pieces[0], "agent");
        assert!(
            pieces[2].chars().all(|c| c.is_ascii_digit()),
            "{request_id}"
        );
        assert_eq!(pieces[4], "1", "one content is one step");
        let inner = &envelope["request"];
        assert_eq!(
            inner["contents"],
            json!([{"role": "user", "parts": [{"text": "hi"}]}])
        );
        assert_eq!(
            inner["systemInstruction"],
            json!({"parts": [{"text": "be brief"}]})
        );
        assert_eq!(inner["sessionId"], "conv-1");
        assert_eq!(inner["generationConfig"]["maxOutputTokens"], 8192);
        assert_eq!(inner["generationConfig"]["temperature"], 0.2);
        // gemini-3.x budgets: high asks for the model's own dynamic budget.
        assert_eq!(
            inner["generationConfig"]["thinkingConfig"],
            json!({"includeThoughts": true, "thinkingBudget": -1})
        );
    }

    /// The Gemini CLI's envelope names its own client and has none of the
    /// IDE's fields; the output-token cap applies only to Antigravity.
    #[test]
    fn the_gemini_cli_envelope_is_its_own() {
        let mut req = request(Kind::GeminiCli, "gemini-2.5-pro");
        req.max_output_tokens = Some(200_000);
        let envelope = body(&req, wire(Kind::GeminiCli, None), &[user("hi")]);
        assert_eq!(envelope["userAgent"], "gemini-cli");
        assert_eq!(envelope["project"], "project-1");
        assert_eq!(envelope["model"], "gemini-2.5-pro");
        assert!(envelope.get("requestType").is_none());
        let request_id = envelope["requestId"].as_str().expect("a request id");
        assert!(request_id.starts_with("agent-"), "{request_id}");
        assert_eq!(
            envelope.pointer("/request/generationConfig/maxOutputTokens"),
            Some(&json!(200_000))
        );
        assert_eq!(
            envelope.pointer("/request/generationConfig/temperature"),
            Some(&json!(0.2))
        );
        assert!(envelope
            .pointer("/request/generationConfig/thinkingConfig")
            .is_none());
        // Antigravity caps what the IDE's host takes (9router's 64000).
        let mut capped = request(Kind::Antigravity, "gemini-3-pro-preview");
        capped.max_output_tokens = Some(200_000);
        let envelope = body(&capped, wire(Kind::Antigravity, None), &[user("hi")]);
        assert_eq!(
            envelope.pointer("/request/generationConfig/maxOutputTokens"),
            Some(&json!(64_000))
        );
    }

    /// Tool history: calls with their ids and arguments, results as a JSON
    /// object under `functionResponse`, and the placeholder signature Gemini 3
    /// and 4 demand on the first replayed call.
    #[test]
    fn tool_history_is_gemini_shaped() {
        let turns = vec![
            user("what is it?"),
            Turn::Assistant {
                reasoning: "think".into(),
                text: "looking".into(),
                calls: vec![
                    call("c1", "read_file", json!({"path": "/a"})),
                    call("c2", "run", json!({"cmd": "ls"})),
                ],
            },
            Turn::Results(vec![
                ToolResult {
                    id: "c1".into(),
                    name: "read_file".into(),
                    output: r#"{"content":"hello"}"#.into(),
                    is_error: false,
                },
                ToolResult {
                    id: "c2".into(),
                    name: "run".into(),
                    output: "boom".into(),
                    is_error: true,
                },
            ]),
        ];
        let req = request(Kind::Antigravity, "gemini-3.1-pro-high");
        let envelope = body(&req, wire(Kind::Antigravity, None), &turns);
        let contents = envelope["request"]["contents"].as_array().unwrap();
        assert_eq!(contents.len(), 3, "user, model, user");
        assert_eq!(contents[0]["role"], "user");
        assert_eq!(contents[1]["role"], "model");
        assert_eq!(contents[1]["parts"][0], json!({"text": "looking"}));
        assert_eq!(
            contents[1]["parts"][1]["functionCall"],
            json!({"id": "c1", "name": "read_file", "args": {"path": "/a"}})
        );
        assert_eq!(
            contents[1]["parts"][1]["thoughtSignature"],
            "skip_thought_signature_validator"
        );
        // Only the first call of the turn needs the signature.
        assert!(contents[1]["parts"][2].get("thoughtSignature").is_none());
        assert_eq!(contents[2]["role"], "user");
        assert_eq!(
            contents[2]["parts"][0]["functionResponse"],
            json!({
                "id": "c1",
                "name": "read_file",
                "response": {"content": "hello"},
            })
        );
        // Invalid JSON and errors are wrapped, and marked.
        assert_eq!(
            contents[2]["parts"][1]["functionResponse"],
            json!({
                "id": "c2",
                "name": "run",
                "response": {"output": "boom", "isError": true},
            })
        );
        // A Gemini 2.5 model replays without a signature.
        let req = request(Kind::Antigravity, "gemini-2.5-pro");
        let envelope = body(&req, wire(Kind::Antigravity, None), &turns[..2]);
        assert!(envelope
            .pointer("/request/contents/1/parts/1/thoughtSignature")
            .is_none());
    }

    /// Gemini models get JSON Schema; the Claude/GPT-OSS ones take the older
    /// reduced `parameters` subset, with local references resolved.
    #[test]
    fn tool_schemas_follow_the_model_family() {
        let schema = json!({
            "$schema": "https://json-schema.org/draft/2020-12/schema",
            "type": "object",
            "properties": {
                "path": {"$ref": "#/$defs/path"},
                "mode": {"anyOf": [{"type": "string", "enum": ["read", "write"]}, {"type": "null"}]},
                "limit": {"type": ["integer", "number"]},
                "meta": {"type": "object", "additionalProperties": true},
            },
            "required": ["path"],
            "$defs": {"path": {"type": "string", "description": "a path"}},
        });
        let mut req = request(Kind::Antigravity, "gemini-3-pro-preview");
        req.tools = vec![ToolSpec {
            name: "read_file".into(),
            description: "read it".into(),
            parameters: schema,
        }];
        let envelope = body(&req, wire(Kind::Antigravity, None), &[]);
        let declaration = &envelope["request"]["tools"][0]["functionDeclarations"][0];
        assert_eq!(declaration["name"], "read_file");
        assert_eq!(declaration["description"], "read it");
        let parameters = &declaration["parametersJsonSchema"];
        assert_eq!(parameters["type"], "object");
        assert_eq!(parameters["properties"]["path"]["type"], "string");
        assert_eq!(parameters["properties"]["path"]["description"], "a path");
        assert!(parameters.get("$defs").is_none());
        // anyOf is valid JSON Schema and stays as it is.
        assert!(parameters["properties"]["mode"]["anyOf"].is_array());
        assert_eq!(
            envelope.pointer("/request/toolConfig/functionCallingConfig/mode"),
            Some(&json!("VALIDATED"))
        );
        // The Claude-backed models take the reduced subset under `parameters`.
        req.model = "claude-sonnet-4-5".into();
        let envelope = body(&req, wire(Kind::Antigravity, None), &[]);
        let declaration = &envelope["request"]["tools"][0]["functionDeclarations"][0];
        assert!(declaration.get("parametersJsonSchema").is_none());
        let parameters = &declaration["parameters"];
        assert_eq!(parameters["type"], "object");
        assert_eq!(parameters["properties"]["path"]["type"], "string");
        assert_eq!(parameters["properties"]["path"]["description"], "a path");
        // One alternative left (the null branch dropped): its shape is used.
        assert_eq!(
            parameters["properties"]["mode"],
            json!({"type": "string", "enum": ["read", "write"]})
        );
        // An integer/number union widens to number; unknown keywords go.
        assert_eq!(parameters["properties"]["limit"]["type"], "number");
        assert_eq!(parameters["properties"]["meta"], json!({"type": "object"}));
        assert_eq!(parameters["required"], json!(["path"]));
    }

    /// The thinking budgets per model family (the plugin's mapping), and none
    /// for a model RAST does not know.
    #[test]
    fn thinking_budgets_follow_the_model_family() {
        let budget = |model: &str, effort: Effort| thinking_config(model, effort);
        assert_eq!(
            budget("claude-sonnet-4-5", Effort::Low),
            Some(json!({"includeThoughts": true, "thinkingBudget": 1024}))
        );
        assert_eq!(
            budget("gpt-oss-120b", Effort::Medium),
            Some(json!({"includeThoughts": true, "thinkingBudget": 8192}))
        );
        assert_eq!(
            budget("gemini-3.1-pro", Effort::High),
            Some(json!({"includeThoughts": true, "thinkingBudget": 10001}))
        );
        assert_eq!(
            budget("gemini-pro-agent", Effort::Low),
            Some(json!({"includeThoughts": true, "thinkingBudget": 1001}))
        );
        assert_eq!(
            budget("gemini-3.5-flash", Effort::Medium),
            Some(json!({"includeThoughts": true, "thinkingBudget": 4000}))
        );
        assert_eq!(
            budget("gemini-2.5-pro", Effort::High),
            Some(json!({"includeThoughts": true, "thinkingBudget": -1}))
        );
        assert_eq!(
            budget("gemini-4-hydrogen-high", Effort::Low),
            Some(json!({"includeThoughts": true, "thinkingBudget": 1000}))
        );
        assert_eq!(budget("mystery-model", Effort::High), None);
    }

    /// The stream: text, thoughts, complete calls, usage and the finish
    /// reason, one wrapped event at a time.
    #[test]
    fn the_event_stream_is_read() {
        let mut parser = Parser::default();
        let mut deltas = Vec::new();
        deltas.extend(
            parser
                .line(&json!({"response": {"candidates": [{"content": {"parts": [
                    {"text": "Hel", "thought": false},
                    {"text": "thinking", "thought": true},
                ]}}]}}))
                .unwrap(),
        );
        deltas.extend(
            parser
                .line(&json!({"response": {"candidates": [{"content": {"parts": [
                    {"text": "lo"},
                    {"functionCall": {"id": "c1", "name": "get_time", "args": {"zone": "UTC"}}},
                    {"functionCall": {"name": "no_id", "args": {}}},
                ]}}], "usageMetadata": {
                    "promptTokenCount": 12,
                    "candidatesTokenCount": 5,
                    "thoughtsTokenCount": 3,
                    "cachedContentTokenCount": 8,
                    "totalTokenCount": 20,
                }}}))
                .unwrap(),
        );
        assert_eq!(
            deltas,
            vec![
                Delta::Text("Hel".into()),
                Delta::Reasoning("thinking".into()),
                Delta::Text("lo".into()),
            ]
        );
        assert_eq!(
            parser.usage,
            Usage {
                input: 12,
                output: 5,
                cache_read: 8,
                cache_write: 0,
            }
        );
        assert!(!parser.done);
        let calls = parser.take_calls();
        assert_eq!(calls.len(), 2);
        assert_eq!(calls[0], call("c1", "get_time", json!({"zone": "UTC"})));
        assert_eq!(calls[1].name, "no_id");
        assert!(!calls[1].id.is_empty(), "an id is made up");
        // The last event finishes the reply; unwrapped payloads are read too.
        let rest = parser
            .line(&json!({"candidates": [{"content": {"parts": []}, "finishReason": "STOP"}]}))
            .unwrap();
        assert!(rest.is_empty());
        assert!(parser.done);
        assert!(parser.take_calls().is_empty(), "calls are taken once");
    }

    /// A provider error inside the envelope, and a reply the safety filter
    /// blocked, are reported as errors rather than empty replies.
    #[test]
    fn errors_and_blocks_are_reported() {
        let mut parser = Parser::default();
        assert_eq!(
            parser
                .line(&json!({"response": {"error": {"code": 429, "message": "quota used up"}}}))
                .unwrap_err(),
            "quota used up"
        );
        assert_eq!(
            parser
                .line(&json!({"candidates": [{"content": {"parts": []}, "finishReason": "SAFETY"}], "usageMetadata": {"promptTokenCount": 1}}))
                .unwrap_err(),
            "Google blocked the reply (SAFETY)"
        );
        assert!(parser.done);
        assert_eq!(
            parser
                .line(&json!({"response": {"promptFeedback": {"blockReason": "SAFETY"}}}))
                .unwrap_err(),
            "Google blocked the request (SAFETY)"
        );
    }

    /// The catalog: the host's `models` map, with internal/disabled/tab/image
    /// routes and duplicates left out; the array form and bad bodies too.
    #[test]
    fn the_model_catalog_is_read() {
        let fixture = r#"{
            "models": {
                "gemini-3-pro-high": {"displayName": "Gemini 3 Pro (High)"},
                "claude-sonnet-4-5": {"displayName": "Claude Sonnet 4.5"},
                "internal-model": {"displayName": "x", "isInternal": true},
                "retired-model": {"displayName": "x", "disabled": true},
                "gemini-3-flash-image": {"displayName": "image"},
                "tab_completion": {"displayName": "tab"},
                "chat_1234": {"displayName": "chat"},
                "gemini-3-flash": {"displayName": "Gemini 3 Flash"},
                "hidden": {"displayName": "x", "selectable": false}
            }
        }"#;
        // serde_json keeps object keys sorted (no preserve_order feature), so
        // the catalog comes out alphabetically; the order is not meaningful.
        assert_eq!(
            parse_available_models(fixture).unwrap(),
            vec!["claude-sonnet-4-5", "gemini-3-flash", "gemini-3-pro-high"]
        );
        let array = r#"{"models": [
            {"id": "gemini-3-pro-preview"},
            {"model": "gemini-2.5-pro"},
            {"name": "gemini-2.5-flash"},
            {"id": "gemini-2.5-pro"},
            {"id": "gemini-2.5-flash-image"}
        ]}"#;
        assert_eq!(
            parse_available_models(array).unwrap(),
            vec!["gemini-3-pro-preview", "gemini-2.5-pro", "gemini-2.5-flash"]
        );
        assert!(parse_available_models("not json").is_err());
        assert!(parse_available_models(r#"{"data": []}"#).is_err());
        assert_eq!(
            parse_available_models(r#"{"models": {}}"#).unwrap(),
            Vec::<String>::new()
        );
    }

    /// A catalog with the app's model menu (`agentModelSorts`, as Antigravity
    /// sent it on 2026-12-01) lists the menu's models in its order: the
    /// IDE's background models, models gone from the menu and those the
    /// account's plan does not get (`-disabled`) are left out, and the quota
    /// windows name only the menu's models.
    #[test]
    fn the_app_model_menu_is_the_list() {
        let soon = "2026-12-01T11:10:41Z";
        let catalog = json!({
            "models": {
                "gemini-4-neon-high": {"displayName": "Gemini 4 Neon (High)", "quotaInfo": {"remainingFraction": 0.95, "resetTime": soon}},
                "gemini-4-neon-low": {"displayName": "Gemini 4 Neon (Low)", "quotaInfo": {"remainingFraction": 0.95, "resetTime": soon}},
                "gemini-4-hydrogen-low": {"displayName": "Gemini 4 Hydrogen (Low)", "quotaInfo": {"remainingFraction": 0.95, "resetTime": soon}},
                "claude-opus-5-5-high": {"displayName": "Claude Opus 5.5 (High)", "quotaInfo": {"remainingFraction": 1}},
                "gemini-3.5-flash-lite": {"displayName": "Gemini 3.5 Flash Lite", "quotaInfo": {"remainingFraction": 0.95, "resetTime": soon}},
                "gemini-2.5-flash": {"displayName": "Gemini 3.5 Flash Lite", "quotaInfo": {"remainingFraction": 0.95, "resetTime": soon}},
                "gemini-4-hydrogen-sonar": {"quotaInfo": {"remainingFraction": 0.95, "resetTime": soon}},
                "tab_flash_lite_preview": {"quotaInfo": {"remainingFraction": 1}},
                "gemini-3.1-flash-image": {"displayName": "Gemini 3.1 Flash Image", "quotaInfo": {"remainingFraction": 0.95, "resetTime": soon}}
            },
            "defaultAgentModelId": "gemini-4-neon-high",
            "agentModelSorts": [{"displayName": "Recommended", "groups": [{"modelIds": [
                "gemini-4-neon-high", "gemini-4-neon-low", "gemini-4-carbon-disabled",
                "gemini-4-hydrogen-low", "claude-opus-5-5-high", "claude-sonnet-5-5-disabled",
                "gemini-4-neon-high", "gemini-4-argon-high"
            ]}]}],
            "commandModelIds": ["gemini-3-flash"],
            "mqueryModelIds": ["gemini-3.5-flash-lite"]
        })
        .to_string();
        let menu = [
            "gemini-4-neon-high",
            "gemini-4-neon-low",
            "gemini-4-hydrogen-low",
            "claude-opus-5-5-high",
        ];
        assert_eq!(parse_available_models(&catalog).unwrap(), menu);
        assert_eq!(menu_models_of(&catalog).unwrap(), menu);
        assert_eq!(
            menu_models_of(r#"{"models": {"gemini-3-flash": {}}}"#),
            None
        );
        assert_eq!(menu_models_of("not json"), None);

        let now = chrono::DateTime::parse_from_rfc3339("2026-12-01T06:30:00Z")
            .unwrap()
            .timestamp_millis();
        let summary = json!({"groups": [
            {"displayName": "Gemini Models", "buckets": [
                {"bucketId": "gemini-5h", "window": "5h", "remainingFraction": 0.95, "resetTime": soon}
            ]},
            {"displayName": "Claude and GPT models", "buckets": [
                {"bucketId": "3p-5h", "window": "5h", "remainingFraction": 1}
            ]}
        ]})
        .to_string();
        let merged = with_catalog(parse_quota_summary(&summary, now), Some(&catalog), now);
        assert_eq!(
            merged[0].models,
            [
                "gemini-4-hydrogen-low",
                "gemini-4-neon-high",
                "gemini-4-neon-low"
            ]
        );
        assert_eq!(merged[1].models, ["claude-opus-5-5-high"]);
        assert_eq!(merged[2].models, ["gemini-3.1-flash-image"]);
        let windows = parse_quota_windows(&catalog, now);
        let named: Vec<&String> = windows.iter().flat_map(|w| &w.models).collect();
        assert_eq!(named.len(), 4);
        assert!(!named
            .iter()
            .any(|m| m.contains("lite") || m.contains("sonar")));
    }

    /// The client identities are the constants the references pin (the Gemini
    /// CLI user agent names the model and the host's platform).
    #[test]
    fn client_identities_are_the_references() {
        assert!(ANTIGRAVITY_USER_AGENT.starts_with("antigravity/cli/1.5.5 (aidev_client; "));
        assert!(ANTIGRAVITY_USER_AGENT.ends_with("auth_method=consumer)"));
        assert_eq!(antigravity_metadata()["ideType"], "ANTIGRAVITY");
        let user_agent = gemini_cli_user_agent("gemini-3-pro-preview");
        assert!(
            user_agent.starts_with("GeminiCLI/0.34.0/gemini-3-pro-preview ("),
            "{user_agent}"
        );
        assert!(user_agent.ends_with("; terminal)"), "{user_agent}");
        assert!(user_agent.contains(node_os()), "{user_agent}");
        assert!(gemini_cli_user_agent("").contains("/unknown ("));
        assert_eq!(metadata()["ideType"], 9);
        assert_eq!(metadata()["pluginType"], 2);
        assert!(platform_enum() <= 5);
        assert_eq!(Client::of(Kind::Antigravity), Client::Antigravity);
        assert_eq!(Client::of(Kind::GeminiCli), Client::GeminiCli);
    }

    /// Each model's `quotaInfo` becomes a window per pool: Claude and GPT
    /// share one, Gemini models that stand apart get one each, a used-up
    /// model (no share, only a reset) counts as 0% left.
    #[test]
    fn the_catalog_says_what_each_pool_has_left() {
        let now = 1_800_000_000_000_i64;
        let soon = "2027-01-15T10:00:00Z";
        let later = "2027-01-20T10:00:00Z";
        let body = json!({"models": {
            "claude-sonnet-5-5-high": {"displayName": "Claude Sonnet 5.5", "quotaInfo": {"remainingFraction": 0.6, "resetTime": soon}},
            "gpt-oss-120b-medium": {"quotaInfo": {"remainingFraction": 0.6, "resetTime": soon}},
            "gemini-3-flash": {"displayName": "Gemini 3 Flash", "quotaInfo": {"remainingFraction": 1, "resetTime": later}},
            "gemini-4-neon-high": {"displayName": "Gemini 4 Neon", "quotaInfo": {"resetTime": soon}},
            "gemini-4-argon-low": {"quotaInfo": {"remainingFraction": 0.25}},
            "chat_12345": {"quotaInfo": {"remainingFraction": 0.1}},
            "gemini-2.5-flash-lite": {"displayName": "Lite"}
        }})
        .to_string();
        let windows = parse_quota_windows(&body, now);
        let names: Vec<&str> = windows.iter().map(|w| w.name.as_str()).collect();
        assert_eq!(
            names,
            [
                "Claude and GPT",
                "Gemini: Gemini 4 Neon",
                "Gemini: Gemini 3 Flash",
                "Gemini Argon"
            ]
        );
        assert_eq!(windows[0].used_percent, Some(40.0));
        assert_eq!(
            windows[0].models,
            ["claude-sonnet-5-5-high", "gpt-oss-120b-medium"]
        );
        assert!(windows[0].resets_at.is_some_and(|at| at > now));
        assert_eq!(windows[1].used_percent, Some(100.0));
        assert_eq!(windows[2].used_percent, Some(0.0));
        assert_eq!(windows[3].used_percent, Some(75.0));
        assert_eq!(windows[3].resets_at, None);
        assert!(parse_quota_windows("{}", now).is_empty());
        assert!(parse_quota_windows("not json", now).is_empty());
    }

    /// The quota summary gives each pool's 5-hour and weekly windows (5-hour
    /// first, Gemini before Claude & GPT); a disabled 5-hour bucket is used
    /// up, a disabled weekly one is left out. The model list adds each
    /// pool's models and the image models' own limit between them.
    #[test]
    fn the_quota_summary_names_each_pool_and_window() {
        let now = 1_800_000_000_000_i64;
        let soon = "2027-01-15T10:00:00Z";
        let summary = json!({"quotaSummary": {"groups": [
            {"displayName": "Claude and GPT models", "buckets": [
                {"window": "5h", "remainingFraction": 1, "resetTime": soon},
                {"window": "weekly", "remainingFraction": 0.5, "resetTime": soon}
            ]},
            {"displayName": "Gemini models", "buckets": [
                {"bucketId": "gemini-weekly", "remainingFraction": 0.022, "resetTime": soon},
                {"bucketId": "gemini-5h", "disabled": true, "resetTime": soon}
            ]},
            {"displayName": "Gemini 4 Argon", "buckets": [
                {"window": "weekly", "disabled": true, "remainingFraction": 1}
            ]},
            {"displayName": "Tab completions", "buckets": [{"window": "5h", "remainingFraction": 1}]}
        ]}})
        .to_string();
        let windows = parse_quota_summary(&summary, now);
        let names: Vec<&str> = windows.iter().map(|w| w.name.as_str()).collect();
        assert_eq!(
            names,
            [
                "Gemini (5h)",
                "Claude & GPT (5h)",
                "Gemini (Weekly)",
                "Claude & GPT (Weekly)"
            ]
        );
        assert_eq!(windows[0].used_percent, Some(100.0));
        assert_eq!(windows[1].used_percent, Some(0.0));
        assert_eq!(windows[2].used_percent, Some(97.8));
        assert_eq!(windows[3].used_percent, Some(50.0));
        assert!(windows[3].resets_at.is_some());
        assert!(parse_quota_summary("{}", now).is_empty());

        let catalog = json!({"models": {
            "gemini-3.1-pro-high": {"quotaInfo": {"remainingFraction": 0.0, "resetTime": soon}},
            "gemini-4-argon-low": {"quotaInfo": {"remainingFraction": 0.9}},
            "claude-sonnet-4-6": {"quotaInfo": {"remainingFraction": 0.0, "resetTime": soon}},
            "gpt-oss-120b-medium": {"quotaInfo": {"remainingFraction": 0.4}},
            "gemini-3.1-flash-image": {"displayName": "Gemini 3.1 Flash Image", "quotaInfo": {"remainingFraction": 0.02, "resetTime": soon}}
        }})
        .to_string();
        let merged = with_catalog(windows, Some(&catalog), now);
        let names: Vec<&str> = merged.iter().map(|w| w.name.as_str()).collect();
        assert_eq!(
            names,
            [
                "Gemini (5h)",
                "Claude & GPT (5h)",
                "Gemini 3.1 Flash Image",
                "Gemini (Weekly)",
                "Claude & GPT (Weekly)"
            ]
        );
        assert_eq!(merged[0].models, ["gemini-3.1-pro-high"]);
        assert_eq!(
            merged[1].models,
            ["claude-sonnet-4-6", "gpt-oss-120b-medium"]
        );
        // One Claude model still has some left: the 5-hour window stands.
        assert_eq!(merged[1].used_percent, Some(0.0));
        assert_eq!(merged[2].used_percent, Some(98.0));
        assert_eq!(merged[2].models, ["gemini-3.1-flash-image"]);
        // Without the model list, the summary alone.
        assert_eq!(
            with_catalog(parse_quota_summary(&summary, now), None, now).len(),
            4
        );
    }
}
