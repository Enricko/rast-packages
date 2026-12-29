//! RAST AI end to end: its HTTP API beside a real RAST (accounts, files,
//! commands, events and the audit log answered by RAST in the same program),
//! with a temporary database and storage tree and a local fake model
//! provider; and as its own program, run by RAST's app host.

use std::net::SocketAddr;

use axum::{
    body::Body,
    http::{header, HeaderMap, Request, StatusCode},
};
use http_body_util::BodyExt;
use serde_json::{json, Value};
use tower::ServiceExt;

use rast_ai_agent::host::Agent;

use rast::{
    api,
    auth::Role,
    config::{Config, FileConfig},
    db,
    state::AppState,
    users,
};

struct TestServer {
    _dir: tempfile::TempDir,
    state: AppState,
    /// RAST AI beside RAST: its own database and replies.
    agent: Agent,
    app: axum::Router,
}

impl TestServer {
    async fn start() -> Self {
        Self::start_with(false, None).await
    }

    /// RAST AI on RAST's own database, as RAST ran it when it was built in
    /// (the package then takes its data over).
    async fn start_old_built_in() -> Self {
        Self::start_with(true, None).await
    }

    /// Replies wait `wait` before trying a failed step again.
    async fn start_retrying_after(wait: std::time::Duration) -> Self {
        Self::start_with(false, Some(wait)).await
    }

    async fn start_with(on_rast_db: bool, retry_wait: Option<std::time::Duration>) -> Self {
        let dir = tempfile::tempdir().expect("temp dir");
        let cfg = Config::from_parts(
            None,
            FileConfig {
                data_dir: Some(dir.path().join("data")),
                storage_dir: Some(dir.path().join("storage")),
                public_url: Some("https://rast.test".into()),
                secure_cookies: Some(false),
                setup_token_required: Some(true),
                trusted_proxies: Some(vec!["127.0.0.1/32".into()]),
                packages_check_interval_minutes: Some(0),
                ..Default::default()
            },
            |_| None,
        )
        .expect("config");
        let state = AppState::new(cfg).await.expect("state");
        let agent_db = if on_rast_db {
            // RAST AI as it was built into RAST, on RAST's tables, with the
            // columns agent.db added since (migrations/0003, 0004, 0010, 0011, 0012).
            sqlx::raw_sql(include_str!("../migrations/0003_message_stats.sql"))
                .execute(&state.db)
                .await
                .expect("agent.db's new columns");
            sqlx::raw_sql(include_str!("../migrations/0004_workspaces.sql"))
                .execute(&state.db)
                .await
                .expect("agent.db's workspaces");
            sqlx::raw_sql(include_str!("../migrations/0010_group_spaces.sql"))
                .execute(&state.db)
                .await
                .expect("agent.db's group spaces");
            sqlx::raw_sql(include_str!("../migrations/0011_agents_skills_news.sql"))
                .execute(&state.db)
                .await
                .expect("agent.db's agents and skills by RAST AI");
            sqlx::raw_sql(include_str!("../migrations/0012_member_tools.sql"))
                .execute(&state.db)
                .await
                .expect("agent.db's tools of each member");
            sqlx::raw_sql(include_str!("../migrations/0013_plan_and_compact.sql"))
                .execute(&state.db)
                .await
                .expect("agent.db's plan mode and compaction");
            state.db.clone()
        } else {
            db::connect_with(
                &dir.path().join("agent.db"),
                4,
                &rast_ai_agent::app::MIGRATOR,
            )
            .await
            .expect("agent database")
        };
        let mut agent = Agent::built_in(&state, agent_db);
        if let Some(wait) = retry_wait {
            agent.retry_wait = wait;
        }
        // As RAST mounted it when RAST AI was built in: its package, once
        // installed, takes /api/ai/* over (`hand_to_app`).
        let app = api::router_with(
            state.clone(),
            rast_ai_agent::api::ai::routes()
                .with_state(agent.clone())
                .layer(axum::middleware::from_fn_with_state(
                    state.clone(),
                    rast::apphost::proxy::hand_to_app,
                )),
        );
        Self {
            _dir: dir,
            state,
            agent,
            app,
        }
    }

    async fn create_user(&self, username: &str, password: &str, role: Role) {
        users::create(
            &self.state.db,
            &self.state.config,
            username,
            password,
            role,
            None,
            None,
        )
        .await
        .expect("create user");
    }

    async fn user_id(&self, username: &str) -> i64 {
        sqlx::query_scalar("SELECT id FROM users WHERE username = ?")
            .bind(username)
            .fetch_one(&self.state.db)
            .await
            .expect("user id")
    }

    async fn request(
        &self,
        method: &str,
        path: &str,
        body: Option<Value>,
        headers: HeaderMap,
    ) -> (StatusCode, HeaderMap, Value) {
        let mut builder = Request::builder().method(method).uri(path);
        for (key, value) in headers.iter() {
            builder = builder.header(key, value);
        }
        let body = match body {
            Some(value) => {
                builder = builder.header(header::CONTENT_TYPE, "application/json");
                Body::from(serde_json::to_vec(&value).expect("json"))
            }
            None => Body::empty(),
        };
        let request = builder.body(body).expect("request");
        let response = self.app.clone().oneshot(request).await.expect("response");
        let status = response.status();
        let headers = response.headers().clone();
        let bytes = response
            .into_body()
            .collect()
            .await
            .expect("body")
            .to_bytes();
        let value = if bytes.is_empty() {
            Value::Null
        } else {
            serde_json::from_slice(&bytes)
                .unwrap_or_else(|_| Value::String(String::from_utf8_lossy(&bytes).to_string()))
        };
        (status, headers, value)
    }

    async fn login(&self, username: &str, password: &str) -> Session {
        let (status, headers, body) = self
            .request(
                "POST",
                "/api/auth/login",
                Some(json!({"username": username, "password": password})),
                HeaderMap::new(),
            )
            .await;
        assert_eq!(status, StatusCode::OK, "login failed: {body}");
        let cookie = headers
            .get(header::SET_COOKIE)
            .and_then(|v| v.to_str().ok())
            .expect("session cookie")
            .split(';')
            .next()
            .expect("cookie pair")
            .to_string();
        let csrf = body["csrfToken"].as_str().expect("csrf token").to_string();
        assert!(body["user"]["id"].is_i64(), "{body}");
        Session { cookie, csrf }
    }

    /// Send a raw request body (uploads/downloads) through the real router.
    async fn request_raw(
        &self,
        method: &str,
        path: &str,
        body: Vec<u8>,
        content_type: &str,
        headers: HeaderMap,
    ) -> (StatusCode, Vec<u8>) {
        let mut builder = Request::builder()
            .method(method)
            .uri(path)
            .header(header::CONTENT_TYPE, content_type)
            .header(header::CONTENT_LENGTH, body.len());
        for (key, value) in headers.iter() {
            builder = builder.header(key, value);
        }
        let request = builder.body(Body::from(body)).expect("request");
        let response = self.app.clone().oneshot(request).await.expect("response");
        let status = response.status();
        let bytes = response
            .into_body()
            .collect()
            .await
            .expect("body")
            .to_bytes()
            .to_vec();
        (status, bytes)
    }
}

struct Session {
    cookie: String,
    csrf: String,
}

impl Session {
    fn headers(&self) -> HeaderMap {
        let mut headers = HeaderMap::new();
        headers.insert(
            header::COOKIE,
            self.cookie.parse().expect("valid cookie header"),
        );
        headers
    }

    fn headers_with_csrf(&self) -> HeaderMap {
        let mut headers = self.headers();
        headers.insert("x-csrf-token", self.csrf.parse().expect("csrf header"));
        headers
    }
}

const ADMIN_PASSWORD: &str = "Admin-Password-123!";
const USER_PASSWORD: &str = "User-Password-123!";
// ---------------------------------------------------------------- RAST AI

type FakeLog = std::sync::Arc<std::sync::Mutex<Vec<(String, String, Value)>>>;

/// A local OpenAI-compatible provider: lists three models, streams
/// "Ahoy there!" (with reasoning, usage and its request limits) or, for the
/// model `slow`, four words 700 ms apart. Chat requests need the key
/// `sk-test-secret-1234` (or a second account's `sk-test-secret-5678`);
/// the key `sk-limited-0000` has used up its plan
/// (429, back in an hour). The model `down` is always busy (503); `flaky`
/// is busy at its first request, breaks off with "overloaded" after "Half "
/// at its second, and answers from its third.
fn fake_provider() -> (SocketAddr, FakeLog) {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind fake provider");
    let addr = listener.local_addr().expect("address");
    let log: FakeLog = Default::default();
    let requests = log.clone();
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let requests = requests.clone();
            std::thread::spawn(move || serve_fake(stream, &requests));
        }
    });
    (addr, log)
}

fn serve_fake(mut stream: std::net::TcpStream, log: &FakeLog) {
    use std::io::{BufRead, BufReader, Read, Write};
    let mut reader = BufReader::new(stream.try_clone().expect("clone"));
    let mut request_line = String::new();
    if reader.read_line(&mut request_line).unwrap_or(0) == 0 {
        return;
    }
    let (mut auth, mut length) = (String::new(), 0usize);
    loop {
        let mut header = String::new();
        if reader.read_line(&mut header).unwrap_or(0) == 0 {
            return;
        }
        let header = header.trim_end();
        if header.is_empty() {
            break;
        }
        if let Some((name, value)) = header.split_once(':') {
            match name.to_ascii_lowercase().as_str() {
                "authorization" => auth = value.trim().to_string(),
                "content-length" => length = value.trim().parse().unwrap_or(0),
                _ => {}
            }
        }
    }
    let mut body = vec![0; length];
    if reader.read_exact(&mut body).is_err() {
        return;
    }
    let body: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
    let request_line = request_line.trim().to_string();
    // A chat's naming request (src/naming.rs): a title, kept out of the log.
    if body["messages"][0]["content"]
        .as_str()
        .is_some_and(|system| system.starts_with("You name chats"))
    {
        let reply = json!({"choices": [{"delta": {"content": "\"Greeting a pirate.\"\nmore"}}]});
        let usage = json!({"choices": [], "usage": {"prompt_tokens": 3, "completion_tokens": 2}});
        let _ = write!(
            stream,
            "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\ndata: {reply}\n\ndata: {usage}\n\ndata: [DONE]\n\n"
        );
        return;
    }
    // What to ask next (src/next.rs): three prompts, kept out of the log.
    if body["messages"][0]["content"]
        .as_str()
        .is_some_and(|system| system.starts_with("You suggest what the person could send next"))
    {
        let reply = json!({"choices": [{"delta": {"content": "```json\n[\"Deploy it\", \"Add a contact form\", \"Make it dark\"]\n```"}}]});
        let usage = json!({"choices": [], "usage": {"prompt_tokens": 4, "completion_tokens": 6}});
        let _ = write!(
            stream,
            "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\ndata: {reply}\n\ndata: {usage}\n\ndata: [DONE]\n\n"
        );
        return;
    }
    log.lock()
        .unwrap()
        .push((request_line.clone(), auth.clone(), body.clone()));
    if request_line.starts_with("GET /v1/models") {
        let json = r#"{"data":[{"id":"fake-2"},{"id":"fake-1"},{"id":"slow"}]}"#;
        let _ = write!(
            stream,
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{json}",
            json.len()
        );
        return;
    }
    if auth == "Bearer sk-limited-0000" {
        let json = r#"{"error":{"type":"usage_limit_reached","message":"The usage limit has been reached","resets_in_seconds":3600}}"#;
        let _ = write!(
            stream,
            "HTTP/1.1 429 Too Many Requests\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{json}",
            json.len()
        );
        return;
    }
    if auth != "Bearer sk-test-secret-1234" && auth != "Bearer sk-test-secret-5678" {
        let json = r#"{"error":{"message":"Invalid API key"}}"#;
        let _ = write!(
            stream,
            "HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{json}",
            json.len()
        );
        return;
    }
    let busy = |stream: &mut std::net::TcpStream| {
        let json = r#"{"error":{"message":"The server is busy","type":"server_error"}}"#;
        let _ = write!(
            stream,
            "HTTP/1.1 503 Service Unavailable\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{json}",
            json.len()
        );
    };
    if body["model"] == "down" {
        busy(&mut stream);
        return;
    }
    if body["model"] == "flaky" {
        let tries = log
            .lock()
            .unwrap()
            .iter()
            .filter(|(line, _, body)| line.starts_with("POST") && body["model"] == "flaky")
            .count();
        if tries == 1 {
            busy(&mut stream);
            return;
        }
        if tries == 2 {
            let _ = stream.write_all(
                b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n",
            );
            let half = json!({"choices": [{"delta": {"content": "Half "}}]});
            let _ = write!(stream, "data: {half}\n\n");
            let _ = stream.flush();
            std::thread::sleep(std::time::Duration::from_millis(300));
            let _ = stream.write_all(
                b"data: {\"error\":{\"type\":\"overloaded_error\",\"message\":\"Overloaded\"}}\n\n",
            );
            return;
        }
    }
    let _ = stream.write_all(
        b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nx-ratelimit-limit-requests: 100\r\nx-ratelimit-remaining-requests: 97\r\nx-ratelimit-reset-requests: 6m0s\r\nConnection: close\r\n\r\n",
    );
    let event = |delta: Value| format!("data: {}\n\n", json!({"choices": [{"delta": delta}]}));
    if body["model"] == "slow" {
        for word in ["Once ", "upon ", "a ", "time"] {
            if stream
                .write_all(event(json!({"content": word})).as_bytes())
                .is_err()
            {
                return;
            }
            let _ = stream.flush();
            std::thread::sleep(std::time::Duration::from_millis(700));
        }
        let _ = stream.write_all(b"data: [DONE]\n\n");
        return;
    }
    if body["model"] == "tools" {
        let _ = stream.write_all(fake_tool_reply(&body).as_bytes());
        return;
    }
    let mut out = String::new();
    out.push_str(&event(json!({"role": "assistant", "content": ""})));
    out.push_str(&event(json!({"reasoning_content": "The user greets me."})));
    out.push_str(&event(json!({"content": "Ahoy "})));
    out.push_str(&event(json!({"content": "there!"})));
    out.push_str(&format!(
        "data: {}\n\n",
        json!({"choices": [], "usage": {"prompt_tokens": 12, "completion_tokens": 5}})
    ));
    out.push_str("data: [DONE]\n\n");
    let _ = stream.write_all(out.as_bytes());
}

/// The fake "tools" model: after tool results it says what they returned;
/// otherwise it asks for the calls the person's words name.
fn fake_tool_reply(body: &Value) -> String {
    let event = |delta: Value| format!("data: {}\n\n", json!({"choices": [{"delta": delta}]}));
    let messages = body["messages"].as_array().cloned().unwrap_or_default();
    let mut out = String::new();
    let last = messages.last().cloned().unwrap_or(Value::Null);
    if last["role"] == "tool" {
        let said: Vec<String> = messages
            .iter()
            .rev()
            .take_while(|m| m["role"] == "tool")
            .map(|m| m["content"].as_str().unwrap_or("").to_string())
            .collect();
        out.push_str(&event(
            json!({"content": format!("Tool said: {}", said.join(" | "))}),
        ));
    } else {
        let text = last["content"].as_str().unwrap_or("").to_string();
        let mut calls: Vec<(&str, Value)> = Vec::new();
        if text.contains("write") {
            calls.push((
                "write_file",
                json!({"path": "/hello.txt", "content": "Hi from the agent"}),
            ));
        }
        if text.contains("list") {
            calls.push(("list_files", json!({"path": "/"})));
        }
        if text.contains("relative") {
            calls.push((
                "write_file",
                json!({"path": "plan.md", "content": "Step one"}),
            ));
        }
        if text.contains("look up") {
            calls.push(("search_documents", json!({"query": "refund period"})));
        }
        if text.contains("escape") {
            calls.push(("read_file", json!({"path": "/outside.txt"})));
        }
        if text.contains("fetch") {
            calls.push(("fetch_url", json!({"url": "http://127.0.0.1:9/secret"})));
        }
        if text.contains("shell") {
            calls.push(("run_command", json!({"command": "id"})));
        }
        if text.contains("remember that") {
            calls.push((
                "memory",
                json!({"action": "add", "kind": "note", "content": "Deploys sites to lufria.tech"}),
            ));
        }
        if text.contains("earlier chat") {
            calls.push(("search_chats", json!({"query": "lufria TECH"})));
        }
        if text.contains("github repos") {
            calls.push(("github", json!({"path": "/user/repos?per_page=1"})));
        }
        if text.contains("open an issue") {
            calls.push((
                "github_change",
                json!({"method": "POST", "path": "/repos/octo/hello/issues", "body": {"title": "Bug"}}),
            ));
        }
        if text.contains("copy the repo") {
            calls.push(("github_clone", json!({"repo": "octo/hello"})));
        }
        if text.contains("commit the fix") {
            calls.push((
                "github_commit",
                json!({"repo": "octo/hello", "branch": "fix", "folder": "/GitHub/hello", "files": ["README.md"], "message": "Fix the readme"}),
            ));
        }
        if text.contains("save a skill") {
            calls.push((
                "manage_skill",
                json!({"action": "create", "name": "Deploy site", "description": "When a site goes live", "instructions": "1. Build.\n2. Upload."}),
            ));
        }
        if text.contains("use the skill") {
            calls.push(("skill", json!({"name": "deploy site"})));
        }
        if text.contains("make an agent") {
            calls.push((
                "manage_agent",
                json!({"action": "create", "name": "Reviewer", "description": "Reviews code changes", "system_prompt": "You review code."}),
            ));
        }
        if text.contains("make a worker") {
            calls.push((
                "manage_agent",
                json!({"action": "create", "name": "Worker", "description": "Long jobs", "system_prompt": "MARKER-WORKER"}),
            ));
        }
        if text.contains("hand it to worker") {
            calls.push((
                "spawn_agent",
                json!({"agent": "Worker", "task": "say hi", "background": false}),
            ));
        }
        if text.contains("scout quickly") {
            calls.push((
                "spawn_agent",
                json!({"agent": "Explorer", "task": "find the readme", "background": false}),
            ));
        }
        if text.contains("delegate") {
            calls.push((
                "spawn_agent",
                json!({"agent": "Explorer", "name": "Scout", "task": "look around", "model": "slow"}),
            ));
        }
        if text.contains("ask me") {
            calls.push((
                "ask",
                json!({"questions": [
                    {"question": "Which domain?", "kind": "text", "placeholder": "myname.dev"},
                    {"question": "Which sections?", "kind": "multi", "options": ["About", "Projects", "Contact"]}
                ]}),
            ));
        }
        if text.contains("artifact") {
            calls.push((
                "artifact",
                json!({"id": "Counter", "title": "Counter", "kind": "html", "content": "<h1>Counter</h1><script>let n = 0</script>"}),
            ));
            calls.push((
                "artifact",
                json!({"title": "Notes", "kind": "markdown", "content": "# Notes"}),
            ));
            calls.push((
                "artifact",
                json!({"title": "Dot", "kind": "svg", "content": "<svg xmlns='http://www.w3.org/2000/svg'><circle r='4'/></svg>"}),
            ));
            calls.push((
                "artifact",
                json!({"title": "Bad", "kind": "exe", "content": "x"}),
            ));
        }
        if calls.is_empty() {
            out.push_str(&event(json!({"content": "Nothing to do."})));
        } else {
            out.push_str(&event(json!({"content": "On it."})));
        }
        for (index, (name, input)) in calls.iter().enumerate() {
            let arguments = input.to_string();
            let (first, rest) = arguments.split_at(arguments.len() / 2);
            out.push_str(&event(json!({"tool_calls": [{"index": index, "id": format!("call_{index}_{name}"), "type": "function", "function": {"name": name, "arguments": first}}]})));
            out.push_str(&event(
                json!({"tool_calls": [{"index": index, "function": {"arguments": rest}}]}),
            ));
        }
    }
    out.push_str(&format!(
        "data: {}\n\n",
        json!({"choices": [], "usage": {"prompt_tokens": 10, "completion_tokens": 3}})
    ));
    out.push_str("data: [DONE]\n\n");
    out
}

/// Poll a conversation until its last reply is no longer being written.
/// Wait for the chat's title from its first answer (the fake provider's
/// "Greeting a pirate", 5 tokens).
async fn ai_named(server: &TestServer, session: &Session, id: &str) -> Value {
    for _ in 0..200 {
        let (status, _, body) = server
            .request(
                "GET",
                &format!("/api/ai/conversations/{id}"),
                None,
                session.headers(),
            )
            .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        if body["conversation"]["title"] == "Greeting a pirate" {
            return body;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    panic!("the chat was not named");
}

/// Finished replies suggest nothing (their requests would join the counts).
async fn suggestions_off(server: &TestServer, admin: &Session) {
    let (status, _, body) = server
        .request(
            "PUT",
            "/api/ai/suggest-next",
            Some(json!({"enabled": false})),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["suggestNext"], false);
}

/// Wait for the suggestions under a chat's last reply.
async fn ai_next(server: &TestServer, session: &Session, id: &str) -> Value {
    for _ in 0..200 {
        let (status, _, body) = server
            .request(
                "GET",
                &format!("/api/ai/conversations/{id}"),
                None,
                session.headers(),
            )
            .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let last = body["messages"].as_array().unwrap().last().cloned();
        if let Some(next) = last.and_then(|m| {
            m["content"]
                .as_array()
                .and_then(|blocks| blocks.iter().find(|b| b["type"] == "next").cloned())
        }) {
            return next;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    panic!("the reply got no suggestions");
}

async fn ai_finished(server: &TestServer, session: &Session, id: &str) -> Value {
    for _ in 0..200 {
        let (status, _, body) = server
            .request(
                "GET",
                &format!("/api/ai/conversations/{id}"),
                None,
                session.headers(),
            )
            .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let last = body["messages"].as_array().unwrap().last().cloned();
        if last.is_some_and(|m| m["status"] != "streaming") {
            return body;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    panic!("the reply did not finish");
}

#[tokio::test]
async fn ai_agent_chat_limits_and_admin_view() {
    let server = TestServer::start().await;
    server
        .create_user("admin", ADMIN_PASSWORD, Role::Admin)
        .await;
    server.create_user("alice", USER_PASSWORD, Role::User).await;
    server.create_user("bob", USER_PASSWORD, Role::User).await;
    let admin = server.login("admin", ADMIN_PASSWORD).await;
    let alice = server.login("alice", USER_PASSWORD).await;
    let bob = server.login("bob", USER_PASSWORD).await;
    let alice_id = server.user_id("alice").await;
    for name in ["alice", "bob"] {
        let id = server.user_id(name).await;
        let (status, _, body) = server
            .request(
                "PUT",
                &format!("/api/users/{id}/access-rules"),
                Some(json!({"folderRules": [], "appRules": [{"appId": "agent", "rule": "allow"}]})),
                admin.headers_with_csrf(),
            )
            .await;
        assert_eq!(status, StatusCode::OK, "{body}");
    }

    // The app starts uninstalled, for administrators too.
    let (status, _, _) = server
        .request("GET", "/api/ai/options", None, admin.headers())
        .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, _, body) = server
        .request(
            "POST",
            "/api/packages/apps/agent/install",
            None,
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let (status, _, body) = server
        .request("GET", "/api/ai/options", None, alice.headers())
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["configured"], false);

    // Setup: a provider (its key stays secret), a skill, an agent.
    let (addr, log) = fake_provider();
    let base_url = format!("http://{addr}/v1");
    let (status, _, body) = server
        .request(
            "POST",
            "/api/ai/providers/models",
            Some(json!({"kind": "custom", "baseUrl": base_url})),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["models"], json!(["fake-1", "fake-2", "slow"]));
    let (status, _, _) = server
        .request(
            "POST",
            "/api/ai/providers",
            Some(json!({"kind": "custom", "name": "Local", "baseUrl": base_url})),
            alice.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "only administrators set up");
    let (status, _, body) = server
        .request(
            "POST",
            "/api/ai/providers",
            Some(json!({
                "kind": "custom",
                "name": "Local",
                "baseUrl": format!("{base_url}/"),
                "apiKey": "sk-test-secret-1234",
                "models": ["fake-1", "slow"],
                // USD per million tokens; a model not offered is dropped.
                "prices": {"fake-1": [1000.0, 2000.0], "fake-2": [1.0, 1.0]},
                // What the model list gave when the models were loaded.
                "listPrices": {"slow": {"input": 1.0, "output": 2.0, "cached": 0.1}},
            })),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let provider_id = body["provider"]["id"].as_str().unwrap().to_string();
    assert_eq!(body["provider"]["baseUrl"], base_url);
    assert_eq!(body["provider"]["hasKey"], true);
    assert_eq!(body["provider"]["keyHint"], "…1234");
    assert_eq!(
        body["provider"]["prices"],
        json!({"fake-1": {"input": 1000.0, "output": 2000.0}})
    );
    assert!(!body.to_string().contains("sk-test-secret"), "{body}");

    // Prices: what an administrator set wins over the provider's list,
    // which wins over the built-in list.
    let price_of = |listing: &Value, model: &str| -> Value {
        listing["providers"]
            .as_array()
            .unwrap()
            .iter()
            .find(|p| p["id"] == provider_id.as_str())
            .unwrap()["models"]
            .as_array()
            .unwrap()
            .iter()
            .find(|m| m["model"] == model)
            .unwrap()
            .clone()
    };
    let (status, _, listing) = server
        .request("GET", "/api/ai/prices", None, admin.headers())
        .await;
    assert_eq!(status, StatusCode::OK, "{listing}");
    assert_eq!(price_of(&listing, "fake-1")["source"], "set");
    assert_eq!(price_of(&listing, "fake-1")["fallback"]["source"], "none");
    assert_eq!(price_of(&listing, "slow")["source"], "list");
    assert_eq!(price_of(&listing, "slow")["price"]["cached"], 0.1);
    let built_in = listing["builtIn"]["models"].as_array().unwrap();
    assert!(built_in
        .iter()
        .any(|m| m["name"] == "claude-opus-5-5" && m["input"] == 4.0));
    assert!(!listing["builtIn"]["patterns"]
        .as_array()
        .unwrap()
        .is_empty());
    let (status, _, _) = server
        .request("GET", "/api/ai/prices", None, alice.headers())
        .await;
    assert_eq!(
        status,
        StatusCode::FORBIDDEN,
        "only administrators see prices"
    );
    let price_url = format!("/api/ai/providers/{provider_id}/prices");
    for (bad, why) in [
        (
            json!({"model": "slow", "price": {"input": -1.0, "output": 1.0}}),
            "a negative price",
        ),
        (
            json!({"model": "fake-2", "price": {"input": 1.0, "output": 1.0}}),
            "a model not offered",
        ),
    ] {
        let (status, _, body) = server
            .request("PUT", &price_url, Some(bad), admin.headers_with_csrf())
            .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{why}: {body}");
    }
    let (status, _, listing) = server
        .request(
            "PUT",
            &price_url,
            Some(json!({"model": "slow", "price": {"input": 3.0, "output": 15.0, "cached": 0.3, "cacheWrite": 3.75}})),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{listing}");
    assert_eq!(price_of(&listing, "slow")["source"], "set");
    assert_eq!(price_of(&listing, "slow")["price"]["cacheWrite"], 3.75);
    assert_eq!(price_of(&listing, "slow")["fallback"]["source"], "list");
    let (status, _, listing) = server
        .request(
            "PUT",
            &price_url,
            Some(json!({"model": "slow", "price": null})),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{listing}");
    assert_eq!(price_of(&listing, "slow")["source"], "list");
    // Asking the list again: this one gives no prices.
    let (status, _, listing) = server
        .request(
            "POST",
            "/api/ai/prices/refresh",
            None,
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{listing}");
    assert_eq!(listing["results"][0]["priced"], 0, "{listing}");
    assert_eq!(price_of(&listing, "slow")["source"], "none");
    assert_eq!(price_of(&listing, "fake-1")["source"], "set");
    let (status, _, body) = server
        .request(
            "POST",
            "/api/ai/skills",
            Some(json!({"name": "Pirate", "instructions": "Always end with Arr."})),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let skill_id = body["id"].as_str().unwrap().to_string();
    let (status, _, body) = server
        .request(
            "POST",
            "/api/ai/agents",
            Some(json!({
                "name": "Captain",
                "systemPrompt": "Talk like a ship's captain.",
                "providerId": provider_id,
                "model": "fake-1",
                "skills": [skill_id],
                "temperature": 0.3,
            })),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let agent_id = body["agent"]["id"].as_str().unwrap().to_string();
    let (status, _, body) = server
        .request("GET", "/api/ai/admin/overview", None, admin.headers())
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(!body.to_string().contains("sk-test-secret"));
    assert_eq!(body["agents"][0]["skills"], json!([skill_id]));

    // Alice sees the agent but not its personality.
    let (_, _, body) = server
        .request("GET", "/api/ai/options", None, alice.headers())
        .await;
    assert_eq!(body["configured"], true);
    assert_eq!(body["agents"][0]["name"], "Captain");
    assert!(body["agents"][0].get("systemPrompt").is_none());
    assert_eq!(body["providers"][0]["models"], json!(["fake-1", "slow"]));

    // A model the provider does not offer is refused.
    let (status, _, _) = server
        .request(
            "POST",
            "/api/ai/conversations",
            Some(json!({"providerId": provider_id, "model": "fake-2"})),
            alice.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status, _, body) = server
        .request(
            "POST",
            "/api/ai/conversations",
            Some(json!({"agentId": agent_id})),
            alice.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let conversation = body["conversation"]["id"].as_str().unwrap().to_string();
    assert_eq!(body["conversation"]["model"], "fake-1");
    let path = format!("/api/ai/conversations/{conversation}/messages");
    let (status, _, body) = server
        .request(
            "POST",
            &path,
            Some(json!({"text": "Hello?\nAre you there?"})),
            alice.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["reply"]["status"], "streaming");
    assert_eq!(body["conversation"]["title"], "Hello?");
    let done = ai_finished(&server, &alice, &conversation).await;
    let reply = done["messages"][1].clone();
    assert_eq!(reply["status"], "done", "{reply}");
    let words: Vec<Value> = reply["content"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|b| b["type"] != "next")
        .cloned()
        .collect();
    assert_eq!(
        Value::Array(words),
        json!([{"type": "reasoning", "text": "The user greets me."}, {"type": "text", "text": "Ahoy there!"}])
    );
    // Then what to ask next, from a short request of its own.
    let next = ai_next(&server, &alice, &conversation).await;
    assert_eq!(
        next,
        json!({"type": "next", "items": ["Deploy it", "Add a contact form", "Make it dark"]})
    );
    // Off from here, so the counts below are the replies' alone.
    suggestions_off(&server, &admin).await;
    assert_eq!(
        (
            reply["inputTokens"].as_i64(),
            reply["outputTokens"].as_i64()
        ),
        (Some(12), Some(5))
    );
    // For the bar under the message box: what the model read and wrote at
    // its last step, the cache's share and the time it wrote.
    assert_eq!(reply["contextTokens"], 17, "{reply}");
    assert_eq!(reply["cacheReadTokens"], 0);
    assert!(
        reply["writingMs"].as_i64().is_some_and(|ms| ms >= 0),
        "{reply}"
    );
    // The limits of the providers Alice may use: the key's name is the
    // administrators' to see.
    let (status, _, quota) = server
        .request("GET", "/api/ai/quota", None, alice.headers())
        .await;
    assert_eq!(status, StatusCode::OK, "{quota}");
    let account = &quota["providers"][0]["accounts"][0];
    assert_eq!(account["label"], "", "{quota}");
    assert_eq!(
        account["quota"]["windows"][0]["name"], "Requests",
        "{quota}"
    );
    assert!(account.get("keyHint").is_none(), "{quota}");
    let (_, _, quota) = server
        .request("GET", "/api/ai/quota", None, admin.headers())
        .await;
    assert_eq!(
        quota["providers"][0]["accounts"][0]["label"], "Key …1234",
        "{quota}"
    );
    {
        let requests = log.lock().unwrap();
        let (line, auth, sent) = requests.last().unwrap();
        assert!(line.starts_with("POST /v1/chat/completions"), "{line}");
        assert_eq!(auth, "Bearer sk-test-secret-1234");
        assert_eq!(sent["model"], "fake-1");
        assert_eq!(sent["stream"], true);
        assert_eq!(sent["temperature"], 0.3);
        let system = sent["messages"][0]["content"].as_str().unwrap();
        assert!(
            system.starts_with("Talk like a ship's captain."),
            "{system}"
        );
        assert!(system.contains("Always end with Arr."), "{system}");
        assert_eq!(
            sent["messages"][1],
            json!({"role": "user", "content": "Hello?\nAre you there?"})
        );
    }

    // The next request carries the conversation so far.
    let (status, _, _) = server
        .request(
            "POST",
            &path,
            Some(json!({"text": "Again"})),
            alice.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    ai_finished(&server, &alice, &conversation).await;
    {
        let requests = log.lock().unwrap();
        let sent = &requests.last().unwrap().2;
        let roles: Vec<&str> = sent["messages"]
            .as_array()
            .unwrap()
            .iter()
            .map(|m| m["role"].as_str().unwrap())
            .collect();
        assert_eq!(roles, ["system", "user", "assistant", "user"]);
        assert_eq!(sent["messages"][2]["content"], "Ahoy there!");
    }
    // The first answer named the chat, in a request of its own (5 tokens),
    // and suggested what to ask next in another (10 tokens).
    let named = ai_named(&server, &alice, &conversation).await;
    assert_eq!(named["conversation"]["title"], "Greeting a pirate");
    let (_, _, body) = server
        .request("GET", "/api/ai/usage", None, alice.headers())
        .await;
    assert_eq!(body["allowance"]["usedToday"], 49);
    assert_eq!(body["allowance"]["usedWeek"], 49);
    // Each reply's cost is kept as it was priced (micro-dollars).
    let (input, output, cost): (i64, i64, i64) = sqlx::query_as(
        "SELECT SUM(input_tokens), SUM(output_tokens), SUM(cost) FROM ai_usage WHERE user_id = ?",
    )
    .bind(alice_id)
    .fetch_one(&server.agent.db)
    .await
    .unwrap();
    assert_eq!(cost, input * 1000 + output * 2000);
    assert!(cost > 0);
    assert_eq!(body["allowance"]["costToday"], json!(cost as f64 / 1e6));
    // Each reply keeps its estimate (here the same as what is counted), and
    // the account sees its own use with the estimates added up.
    let estimated: i64 = sqlx::query_scalar(
        "SELECT SUM(estimated_cost) FROM ai_messages m JOIN ai_conversations c
             ON c.id = m.conversation_id WHERE c.user_id = ?",
    )
    .bind(alice_id)
    .fetch_one(&server.agent.db)
    .await
    .unwrap();
    assert_eq!(estimated, cost);
    // Administrators see everyone's use together (only Alice used it).
    let (status, _, _) = server
        .request("GET", "/api/ai/admin/usage?days=7", None, alice.headers())
        .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, _, history) = server
        .request("GET", "/api/ai/admin/usage?days=7", None, admin.headers())
        .await;
    assert_eq!(status, StatusCode::OK, "{history}");
    assert_eq!(history["totals"]["today"]["tokens"], 49);
    assert_eq!(
        history["totals"]["month"]["estimate"],
        json!(cost as f64 / 1e6)
    );
    assert_eq!(history["days"].as_array().unwrap().len(), 7);
    assert_eq!(history["days"][6]["estimate"], json!(cost as f64 / 1e6));
    assert!(history.get("user").is_none(), "{history}");
    let (_, _, chat) = server
        .request(
            "GET",
            &format!("/api/ai/conversations/{conversation}"),
            None,
            alice.headers(),
        )
        .await;
    let replies: f64 = chat["messages"]
        .as_array()
        .unwrap()
        .iter()
        .map(|m| m["estimatedCost"].as_f64().unwrap())
        .sum();
    assert!((replies - cost as f64 / 1e6).abs() < 1e-9, "{chat}");

    // A slow reply can be stopped; only one runs per conversation.
    let (status, _, body) = server
        .request(
            "PATCH",
            &format!("/api/ai/conversations/{conversation}"),
            Some(json!({"model": "slow", "title": "Pirates"})),
            alice.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["conversation"]["agentId"], agent_id);
    let (status, _, _) = server
        .request(
            "POST",
            &path,
            Some(json!({"text": "A story"})),
            alice.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let (status, _, _) = server
        .request(
            "POST",
            &path,
            Some(json!({"text": "Another"})),
            alice.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::CONFLICT);
    tokio::time::sleep(std::time::Duration::from_millis(400)).await;
    let (_, _, live) = server
        .request(
            "GET",
            &format!("/api/ai/conversations/{conversation}"),
            None,
            alice.headers(),
        )
        .await;
    assert_eq!(live["conversation"]["running"], true);
    assert!(live["seq"].as_u64().unwrap() >= 1, "{live}");
    let (status, _, body) = server
        .request(
            "POST",
            &format!("/api/ai/conversations/{conversation}/stop"),
            None,
            alice.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["stopped"], true);
    let done = ai_finished(&server, &alice, &conversation).await;
    let last = done["messages"].as_array().unwrap().last().unwrap().clone();
    assert_eq!(last["status"], "stopped", "{last}");
    assert!(
        ai_text(&last).starts_with("Once"),
        "what was written is kept: {last}"
    );

    // Bob cannot see Alice's conversation; an administrator can read it
    // (audited) but not write in it.
    let (status, _, _) = server
        .request(
            "GET",
            &format!("/api/ai/conversations/{conversation}"),
            None,
            bob.headers(),
        )
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (_, _, body) = server
        .request("GET", "/api/ai/conversations", None, bob.headers())
        .await;
    assert_eq!(body["items"], json!([]));
    let (status, _, body) = server
        .request("GET", "/api/ai/admin/conversations", None, admin.headers())
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["items"][0]["owner"], "alice");
    assert_eq!(body["items"][0]["title"], "Pirates");
    assert_eq!(body["items"][0]["messageCount"], 6);
    let (status, _, body) = server
        .request(
            "GET",
            &format!("/api/ai/conversations/{conversation}"),
            None,
            admin.headers(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["readOnly"], true);
    assert_eq!(body["conversation"]["owner"], "alice");
    let viewed: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM audit_logs WHERE action = 'ai.conversation.view'")
            .fetch_one(&server.state.db)
            .await
            .unwrap();
    assert_eq!(viewed, 1);
    let (status, _, _) = server
        .request(
            "POST",
            &path,
            Some(json!({"text": "hi"})),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    // Limits: spending, then weekly tokens, then the daily allowance used
    // up, then no providers.
    let (_, _, usage) = server
        .request("GET", "/api/ai/usage", None, alice.headers())
        .await;
    let spent = usage["allowance"]["costToday"].as_f64().unwrap();
    let used_week = usage["allowance"]["usedWeek"].as_i64().unwrap();
    for (limit, word) in [
        (json!({"dailyCost": spent}), "spending"),
        (
            json!({"weeklyCost": spent, "dailyCost": spent * 10.0}),
            "spending",
        ),
        (json!({"weeklyTokens": used_week}), "week"),
    ] {
        let (status, _, body) = server
            .request(
                "PUT",
                &format!("/api/ai/limits/user:{alice_id}"),
                Some(limit.clone()),
                admin.headers_with_csrf(),
            )
            .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let (status, _, body) = server
            .request(
                "POST",
                &path,
                Some(json!({"text": "more"})),
                alice.headers_with_csrf(),
            )
            .await;
        assert_eq!(status, StatusCode::TOO_MANY_REQUESTS, "{limit} {body}");
        assert!(body.to_string().contains(word), "{limit} {body}");
    }
    let (_, _, usage) = server
        .request("GET", "/api/ai/usage", None, alice.headers())
        .await;
    assert_eq!(usage["limits"]["weeklyTokens"], used_week);
    assert_eq!(usage["allowance"]["weeklyTokens"], used_week);
    let (status, _, _) = server
        .request(
            "PUT",
            &format!("/api/ai/limits/user:{alice_id}"),
            Some(json!({"dailyCost": -1})),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    // Administrators see each account's use by day and model.
    let (status, _, stats) = server
        .request(
            "GET",
            &format!("/api/ai/admin/usage/{alice_id}?days=7"),
            None,
            admin.headers(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{stats}");
    assert_eq!(stats["user"]["username"], "alice");
    let days = stats["days"].as_array().unwrap();
    assert_eq!(days.len(), 7);
    assert_eq!(days[6]["tokens"], usage["allowance"]["usedToday"]);
    let fake = stats["models"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["model"] == "fake-1")
        .unwrap();
    assert_eq!(fake["provider"], "Local");
    assert_eq!(fake["cost"], json!(cost as f64 / 1e6));
    assert_eq!(stats["allowance"]["weeklyTokens"], used_week);
    let (_, _, overview) = server
        .request("GET", "/api/ai/admin/overview", None, admin.headers())
        .await;
    let row = overview["usage"]
        .as_array()
        .unwrap()
        .iter()
        .find(|u| u["userId"] == alice_id)
        .unwrap();
    assert_eq!(row["week"], used_week);
    assert_eq!(row["costToday"], json!(cost as f64 / 1e6));
    assert_eq!(row["estimateMonth"], json!(cost as f64 / 1e6));
    let (status, _, _) = server
        .request(
            "GET",
            &format!("/api/ai/admin/usage/{alice_id}"),
            None,
            alice.headers(),
        )
        .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    let (status, _, body) = server
        .request(
            "PUT",
            &format!("/api/ai/limits/user:{alice_id}"),
            Some(json!({"dailyTokens": 20})),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let (status, _, body) = server
        .request(
            "POST",
            &path,
            Some(json!({"text": "more"})),
            alice.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS, "{body}");
    let (status, _, _) = server
        .request(
            "PUT",
            &format!("/api/ai/limits/user:{alice_id}"),
            Some(json!({"providers": []})),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let (_, _, body) = server
        .request("GET", "/api/ai/options", None, alice.headers())
        .await;
    assert_eq!(body["providers"], json!([]));
    assert_eq!(body["agents"], json!([]));
    let (status, _, _) = server
        .request(
            "POST",
            &path,
            Some(json!({"text": "more"})),
            alice.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, _, _) = server
        .request(
            "PUT",
            "/api/ai/limits/user:abc",
            Some(json!({})),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status, _, _) = server
        .request(
            "DELETE",
            &format!("/api/ai/limits/user:{alice_id}"),
            None,
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK);

    // Deleting the conversation keeps what it used counted.
    let (status, _, _) = server
        .request(
            "DELETE",
            &format!("/api/ai/conversations/{conversation}"),
            None,
            alice.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let (_, _, body) = server
        .request("GET", "/api/ai/usage", None, alice.headers())
        .await;
    assert!(
        body["allowance"]["usedToday"].as_i64().unwrap() > 34,
        "{body}"
    );

    // Uninstalling closes the API again.
    let (status, _, _) = server
        .request(
            "DELETE",
            "/api/packages/apps/agent?confirm=agent",
            None,
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let (status, _, _) = server
        .request("GET", "/api/ai/options", None, alice.headers())
        .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn ai_provider_accounts_take_over_at_their_limits() {
    let server = TestServer::start().await;
    server
        .create_user("admin", ADMIN_PASSWORD, Role::Admin)
        .await;
    let admin = server.login("admin", ADMIN_PASSWORD).await;
    let (status, _, body) = server
        .request(
            "POST",
            "/api/packages/apps/agent/install",
            None,
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    suggestions_off(&server, &admin).await;
    let (addr, log) = fake_provider();
    let base_url = format!("http://{addr}/v1");
    // The provider's own key has used up its plan; a second account has not.
    let (status, _, body) = server
        .request(
            "POST",
            "/api/ai/providers",
            Some(json!({
                "kind": "custom",
                "name": "Pool",
                "baseUrl": base_url,
                "apiKey": "sk-limited-0000",
                "models": ["fake-1"],
            })),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let provider_id = body["provider"]["id"].as_str().unwrap().to_string();
    assert_eq!(body["provider"]["accounts"].as_array().unwrap().len(), 1);
    let (status, _, body) = server
        .request(
            "POST",
            &format!("/api/ai/providers/{provider_id}/accounts"),
            Some(json!({"apiKey": "sk-test-secret-1234"})),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let accounts = body["provider"]["accounts"].as_array().unwrap().clone();
    assert_eq!(accounts.len(), 2, "{body}");
    assert_eq!(accounts[0]["id"], provider_id.as_str());
    assert_eq!(accounts[0]["label"], "Key …0000");
    assert_eq!(accounts[1]["label"], "Key …1234");
    assert_eq!(body["provider"]["rotation"]["mode"], "fill");
    let spare = accounts[1]["id"].as_str().unwrap().to_string();
    // Only the provider is listed; its accounts are not providers of their own.
    let (_, _, body) = server
        .request("GET", "/api/ai/admin/overview", None, admin.headers())
        .await;
    assert_eq!(body["providers"].as_array().unwrap().len(), 1, "{body}");

    let (_, _, body) = server
        .request(
            "POST",
            "/api/ai/conversations",
            Some(json!({"providerId": provider_id, "model": "fake-1"})),
            admin.headers_with_csrf(),
        )
        .await;
    let conversation = body["conversation"]["id"].as_str().unwrap().to_string();
    let reply = ai_say(&server, &admin, &conversation, "Hello").await;
    assert_eq!(reply["status"], "done", "{reply}");
    assert!(reply.to_string().contains("Ahoy there!"), "{reply}");
    // The account that answered also named the chat.
    ai_named(&server, &admin, &conversation).await;
    let keys = |log: &FakeLog| -> Vec<String> {
        log.lock()
            .unwrap()
            .iter()
            .filter(|(line, _, _)| line.starts_with("POST"))
            .map(|(_, auth, _)| auth.clone())
            .collect()
    };
    assert_eq!(
        keys(&log),
        ["Bearer sk-limited-0000", "Bearer sk-test-secret-1234"]
    );

    // The used-up account rests until its reset; the other kept the limits
    // its answer reported, and what it answered is counted for it.
    let (status, _, body) = server
        .request("GET", "/api/ai/admin/quota", None, admin.headers())
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let now = body["now"].as_i64().unwrap();
    let quota = body["providers"][0]["accounts"].as_array().unwrap().clone();
    assert_eq!(
        quota[0]["resting"]["reason"], "Usage limit reached",
        "{body}"
    );
    let until = quota[0]["resting"]["until"].as_i64().unwrap();
    assert!(
        until > now + 3_500_000 && until <= now + 3_600_000,
        "{body}"
    );
    assert_eq!(quota[1]["resting"], Value::Null);
    assert_eq!(
        quota[1]["quota"]["windows"][0]["name"], "Requests",
        "{body}"
    );
    assert_eq!(quota[1]["quota"]["windows"][0]["used"], 3);
    assert_eq!(quota[1]["quota"]["windows"][0]["limit"], 100);
    assert_eq!(quota[1]["counted"]["hours5"]["calls"], 2, "{body}");
    assert_eq!(quota[1]["counted"]["hours5"]["tokens"], 22);
    assert_eq!(quota[0]["counted"]["week"]["calls"], 0);
    // Per model, and only Codex plans are asked on demand.
    assert_eq!(quota[1]["models"][0]["model"], "fake-1", "{body}");
    assert_eq!(quota[1]["models"][0]["hours5"]["calls"], 2);
    assert_eq!(quota[1]["canCheck"], false);
    assert_eq!(body["rotation"]["mode"], "fill");
    let (status, _, body) = server
        .request(
            "POST",
            "/api/ai/admin/quota/refresh",
            Some(json!({})),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(
        body["providers"][0]["accounts"][1]["checkError"],
        Value::Null
    );

    // A limit RAST keeps: reaching it rests the account until enough of its
    // use leaves the window.
    let second = quota[1]["id"].as_str().unwrap().to_string();
    let limits = format!("/api/ai/providers/{provider_id}/accounts/{second}/limits");
    let (status, _, body) = server
        .request(
            "PUT",
            &limits,
            Some(json!({"hours5": 0, "week": null})),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    let (status, _, body) = server
        .request(
            "PUT",
            &limits,
            Some(json!({"hours5": 10, "week": 5000})),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["limits"], json!({"hours5": 10, "week": 5000}));
    let (_, _, body) = server
        .request("GET", "/api/ai/admin/quota", None, admin.headers())
        .await;
    let kept = &body["providers"][0]["accounts"][1];
    assert_eq!(kept["limits"]["hours5"], 10, "{body}");
    assert_eq!(
        kept["resting"]["reason"], "Reached the 5-hour limit set in RAST",
        "{body}"
    );
    let leaves = kept["counted"]["hours5"]["leavesAt"].as_i64().unwrap();
    assert_eq!(kept["resting"]["until"].as_i64(), Some(leaves), "{body}");
    assert!(leaves > now + 4 * 3_600_000, "{body}");
    assert!(kept["counted"]["week"]["leavesAt"].as_i64().unwrap() > leaves);
    // Cleared, and back now.
    let (status, _, body) = server
        .request(
            "PUT",
            &limits,
            Some(json!({"hours5": null, "week": null})),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["limits"], json!({}));
    let (status, _, body) = server
        .request(
            "PUT",
            &format!("/api/ai/providers/{provider_id}/accounts/{second}"),
            Some(json!({"wake": true})),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["provider"]["accounts"][1]["resting"], Value::Null);

    // What is new: shown once per version and account.
    let (_, _, body) = server
        .request("GET", "/api/ai/options", None, admin.headers())
        .await;
    assert_eq!(body["version"], rast_ai_agent::app::VERSION, "{body}");
    assert_eq!(body["whatsNewSeen"], Value::Null);
    let (status, _, body) = server
        .request(
            "POST",
            "/api/ai/whats-new",
            Some(json!({"version": "1.3.0 <b>"})),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    let (status, _, body) = server
        .request(
            "POST",
            "/api/ai/whats-new",
            Some(json!({"version": rast_ai_agent::app::VERSION})),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let (_, _, body) = server
        .request("GET", "/api/ai/options", None, admin.headers())
        .await;
    assert_eq!(body["whatsNewSeen"], rast_ai_agent::app::VERSION);

    // Round robin for every provider at once, and for the ones added later.
    let (status, _, body) = server
        .request(
            "PUT",
            "/api/ai/admin/rotation",
            Some(json!({"mode": "round", "sticky": 101})),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    let (status, _, body) = server
        .request(
            "PUT",
            "/api/ai/admin/rotation",
            Some(json!({"mode": "round", "sticky": 2})),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let (status, _, body) = server
        .request(
            "POST",
            "/api/ai/providers",
            Some(json!({"kind": "custom", "name": "Later", "baseUrl": base_url, "apiKey": "sk-test-secret-1234", "models": ["fake-1"]})),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(
        body["provider"]["rotation"],
        json!({"mode": "round", "sticky": 2})
    );
    let later = body["provider"]["id"].as_str().unwrap().to_string();
    let (_, _, body) = server
        .request("GET", "/api/ai/admin/overview", None, admin.headers())
        .await;
    assert_eq!(body["rotation"], json!({"mode": "round", "sticky": 2}));
    assert!(body["providers"]
        .as_array()
        .unwrap()
        .iter()
        .all(|p| p["rotation"]["mode"] == "round"));
    // One provider on its own; then back to fill first for all.
    let (status, _, body) = server
        .request(
            "PUT",
            &format!("/api/ai/providers/{later}/rotation"),
            Some(json!({"mode": "fill", "sticky": 1})),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["provider"]["rotation"]["mode"], "fill");
    let (status, _, body) = server
        .request(
            "PUT",
            &format!("/api/ai/providers/{provider_id}/rotation"),
            Some(json!({"mode": "fill", "sticky": 1})),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let (status, _, body) = server
        .request(
            "DELETE",
            &format!("/api/ai/providers/{later}"),
            None,
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");

    // While it rests, replies go straight to the other account.
    let reply = ai_say(&server, &admin, &conversation, "Again").await;
    assert_eq!(reply["status"], "done", "{reply}");
    assert_eq!(keys(&log).len(), 3);
    assert_eq!(keys(&log)[2], "Bearer sk-test-secret-1234");

    // Round robin, one reply each; "Use now" ends the rest.
    let (status, _, body) = server
        .request(
            "PUT",
            &format!("/api/ai/providers/{provider_id}"),
            Some(json!({
                "name": "Pool",
                "baseUrl": base_url,
                "models": ["fake-1"],
                "rotation": {"mode": "round", "sticky": 0},
            })),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    let (status, _, body) = server
        .request(
            "PUT",
            &format!("/api/ai/providers/{provider_id}"),
            Some(json!({
                "name": "Pool",
                "baseUrl": base_url,
                "models": ["fake-1", "tools"],
                "rotation": {"mode": "round", "sticky": 1},
            })),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["provider"]["rotation"]["mode"], "round");
    let (status, _, body) = server
        .request(
            "PUT",
            &format!("/api/ai/providers/{provider_id}/accounts/{provider_id}"),
            Some(json!({"wake": true})),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["provider"]["accounts"][0]["resting"], Value::Null);
    // Set aside: the other account answers every time.
    let (status, _, body) = server
        .request(
            "PUT",
            &format!("/api/ai/providers/{provider_id}/accounts/{provider_id}"),
            Some(json!({"paused": true})),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["provider"]["accounts"][0]["paused"], true);
    for text in ["One", "Two"] {
        let reply = ai_say(&server, &admin, &conversation, text).await;
        assert_eq!(reply["status"], "done", "{reply}");
    }
    assert_eq!(keys(&log).len(), 5);
    assert!(keys(&log)[3..]
        .iter()
        .all(|k| k == "Bearer sk-test-secret-1234"));

    // Moving the spare up puts its key first (the provider stays the provider).
    let (status, _, body) = server
        .request(
            "PUT",
            &format!("/api/ai/providers/{provider_id}/accounts/{spare}"),
            Some(json!({"move": "up"})),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let accounts = body["provider"]["accounts"].as_array().unwrap().clone();
    assert_eq!(accounts[0]["id"], provider_id.as_str());
    assert_eq!(accounts[0]["label"], "Key …1234", "{body}");
    assert_eq!(accounts[0]["paused"], false);
    assert_eq!(accounts[1]["label"], "Key …0000");
    assert_eq!(accounts[1]["paused"], true);
    // What each account answered moved with it.
    let (_, _, body) = server
        .request("GET", "/api/ai/admin/quota", None, admin.headers())
        .await;
    assert_eq!(
        body["providers"][0]["accounts"][0]["counted"]["hours5"]["calls"], 5,
        "{body}"
    );

    // Round robin goes by request: a reply's steps take turns too.
    let (status, _, body) = server
        .request(
            "POST",
            &format!("/api/ai/providers/{provider_id}/accounts"),
            Some(json!({"apiKey": "sk-test-secret-5678"})),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let third = body["provider"]["accounts"][2]["id"]
        .as_str()
        .unwrap()
        .to_string();
    let (_, _, body) = server
        .request(
            "POST",
            "/api/ai/conversations",
            Some(json!({"providerId": provider_id, "model": "tools", "allowedTools": ["list_files"]})),
            admin.headers_with_csrf(),
        )
        .await;
    let steps_chat = body["conversation"]["id"].as_str().unwrap().to_string();
    let before = log.lock().unwrap().len();
    let reply = ai_say(&server, &admin, &steps_chat, "list my files").await;
    assert_eq!(reply["status"], "done", "{reply}");
    let step_keys: Vec<String> = log.lock().unwrap()[before..]
        .iter()
        .filter(|(line, _, body)| line.starts_with("POST") && body.get("tools").is_some())
        .map(|(_, auth, _)| auth.clone())
        .collect();
    assert_eq!(step_keys.len(), 2, "{step_keys:?}");
    assert_ne!(step_keys[0], step_keys[1], "{step_keys:?}");
    let (status, _, body) = server
        .request(
            "DELETE",
            &format!("/api/ai/providers/{provider_id}/accounts/{third}"),
            None,
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");

    // Removing the first account: the other's key takes its place.
    let (status, _, body) = server
        .request(
            "DELETE",
            &format!("/api/ai/providers/{provider_id}/accounts/{provider_id}"),
            None,
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let accounts = body["provider"]["accounts"].as_array().unwrap().clone();
    assert_eq!(accounts.len(), 1, "{body}");
    assert_eq!(accounts[0]["id"], provider_id.as_str());
    assert_eq!(accounts[0]["label"], "Key …0000");
    // The only account stays; the provider is deleted instead.
    let (status, _, body) = server
        .request(
            "DELETE",
            &format!("/api/ai/providers/{provider_id}/accounts/{provider_id}"),
            None,
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    // Every account set aside: the reply says so.
    let (status, _, body) = server
        .request(
            "POST",
            &format!("/api/ai/conversations/{conversation}/messages"),
            Some(json!({ "text": "Anyone?" })),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    assert!(body.to_string().contains("set aside"), "{body}");
}

async fn ai_say(server: &TestServer, session: &Session, id: &str, text: &str) -> Value {
    let (status, _, body) = server
        .request(
            "POST",
            &format!("/api/ai/conversations/{id}/messages"),
            Some(json!({ "text": text })),
            session.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let body = ai_finished(server, session, id).await;
    body["messages"]
        .as_array()
        .unwrap()
        .last()
        .cloned()
        .unwrap()
}

fn ai_tools(message: &Value) -> Vec<Value> {
    message["content"]
        .as_array()
        .map(|blocks| {
            blocks
                .iter()
                .filter(|b| b["type"] == "tool")
                .cloned()
                .collect()
        })
        .unwrap_or_default()
}

#[tokio::test]
async fn ai_agent_files_go_with_messages() {
    let server = TestServer::start().await;
    server
        .create_user("admin", ADMIN_PASSWORD, Role::Admin)
        .await;
    server.create_user("alice", USER_PASSWORD, Role::User).await;
    server.create_user("bob", USER_PASSWORD, Role::User).await;
    let admin = server.login("admin", ADMIN_PASSWORD).await;
    let alice = server.login("alice", USER_PASSWORD).await;
    let bob = server.login("bob", USER_PASSWORD).await;
    for name in ["alice", "bob"] {
        let id = server.user_id(name).await;
        let (status, _, body) = server
            .request(
                "PUT",
                &format!("/api/users/{id}/access-rules"),
                Some(json!({"folderRules": [], "appRules": [{"appId": "agent", "rule": "allow"}]})),
                admin.headers_with_csrf(),
            )
            .await;
        assert_eq!(status, StatusCode::OK, "{body}");
    }
    let (status, _, body) = server
        .request(
            "POST",
            "/api/packages/apps/agent/install",
            None,
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let (addr, log) = fake_provider();
    let (status, _, body) = server
        .request(
            "POST",
            "/api/ai/providers",
            Some(json!({
                "kind": "custom",
                "name": "Local",
                "baseUrl": format!("http://{addr}/v1"),
                "apiKey": "sk-test-secret-1234",
                "models": ["fake-1"],
            })),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let provider_id = body["provider"]["id"].as_str().unwrap().to_string();
    let (_, _, body) = server
        .request(
            "POST",
            "/api/ai/conversations",
            Some(json!({"providerId": provider_id, "model": "fake-1"})),
            alice.headers_with_csrf(),
        )
        .await;
    let conversation = body["conversation"]["id"].as_str().unwrap().to_string();
    let upload = |name: &str, bytes: &[u8], mime: &str, who: &Session| {
        let path = format!("/api/ai/files?name={name}");
        let (bytes, mime, headers) = (bytes.to_vec(), mime.to_string(), who.headers_with_csrf());
        let server = &server;
        async move {
            let (status, body) = server
                .request_raw("POST", &path, bytes, &mime, headers)
                .await;
            (
                status,
                serde_json::from_slice::<Value>(&body).unwrap_or(Value::Null),
            )
        }
    };

    // Images, PDFs and text are taken; other files and big ones are not.
    let png = b"\x89PNG\r\n\x1a\nfake image";
    let (status, image) = upload("cat.png", png, "image/png", &alice).await;
    assert_eq!(status, StatusCode::CREATED, "{image}");
    assert_eq!(image["kind"], "image");
    assert_eq!(image["mime"], "image/png");
    let (status, notes) = upload("notes.txt", b"buy milk", "text/plain", &alice).await;
    assert_eq!(status, StatusCode::CREATED, "{notes}");
    assert_eq!(notes["kind"], "text");
    let (status, pdf) = upload("doc.pdf", b"%PDF-1.7\nx", "application/pdf", &alice).await;
    assert_eq!(status, StatusCode::CREATED, "{pdf}");
    let (status, body) = upload("a.bin", b"\x00\x01\x02", "application/octet-stream", &alice).await;
    assert_eq!(status, StatusCode::UNSUPPORTED_MEDIA_TYPE, "{body}");
    let big = vec![b'a'; 10 * 1024 * 1024 + 1];
    let (status, _) = upload("big.txt", &big, "text/plain", &alice).await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);

    // A file not sent can be taken out; someone else's cannot be sent.
    let pdf_id = pdf["id"].as_str().unwrap();
    let (status, _, _) = server
        .request(
            "DELETE",
            &format!("/api/ai/files/{pdf_id}"),
            None,
            bob.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _, _) = server
        .request(
            "DELETE",
            &format!("/api/ai/files/{pdf_id}"),
            None,
            alice.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let (_, bobs) = upload("bob.txt", b"secret", "text/plain", &bob).await;
    let path = format!("/api/ai/conversations/{conversation}/messages");
    let (status, _, body) = server
        .request(
            "POST",
            &path,
            Some(json!({"text": "hi", "files": [bobs["id"]]})),
            alice.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");

    // Sent: the message lists them, the model gets the image and the text.
    let (status, _, body) = server
        .request(
            "POST",
            &path,
            Some(json!({"text": "", "files": [image["id"], notes["id"]]})),
            alice.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["conversation"]["title"], "cat.png");
    let done = ai_finished(&server, &alice, &conversation).await;
    let sent_blocks = done["messages"][0]["content"].as_array().unwrap().clone();
    assert_eq!(sent_blocks.len(), 3, "{sent_blocks:?}");
    assert_eq!(sent_blocks[0]["type"], "file");
    assert_eq!(sent_blocks[0]["name"], "cat.png");
    assert_eq!(sent_blocks[1]["kind"], "text");
    {
        let requests = log.lock().unwrap();
        let sent = &requests.last().unwrap().2;
        let content = &sent["messages"][1]["content"];
        assert_eq!(
            content[0],
            json!({"type": "text", "text": "<file name=\"notes.txt\">\nbuy milk\n</file>"}),
            "{content}"
        );
        let url = content[1]["image_url"]["url"].as_str().unwrap();
        assert!(url.starts_with("data:image/png;base64,iVBORw0KGg"), "{url}");
    }
    // A sent file stays with the chat; the next request sends it again.
    let (status, _, _) = server
        .request(
            "DELETE",
            &format!("/api/ai/files/{}", image["id"].as_str().unwrap()),
            None,
            alice.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    ai_say(&server, &alice, &conversation, "And now?").await;
    {
        let requests = log.lock().unwrap();
        let sent = &requests.last().unwrap().2;
        assert!(sent["messages"][1]["content"].is_array(), "{sent}");
    }

    // Its owner and administrators see it; images show, text downloads.
    let image_url = format!("/api/ai/files/{}", image["id"].as_str().unwrap());
    let (status, bytes) = server
        .request_raw("GET", &image_url, Vec::new(), "", alice.headers())
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(bytes, png);
    let mut again = alice.headers();
    again.insert(
        header::IF_NONE_MATCH,
        format!("\"{}\"", image["id"].as_str().unwrap())
            .parse()
            .unwrap(),
    );
    let (status, _) = server
        .request_raw("GET", &image_url, Vec::new(), "", again.clone())
        .await;
    assert_eq!(status, StatusCode::NOT_MODIFIED);
    let (status, _) = server
        .request_raw("GET", &image_url, Vec::new(), "", admin.headers())
        .await;
    assert_eq!(status, StatusCode::OK);
    let (status, _) = server
        .request_raw("GET", &image_url, Vec::new(), "", bob.headers())
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // Pinned chats come first; pinning leaves the chat's time as it is.
    let (_, _, newer) = server
        .request(
            "POST",
            "/api/ai/conversations",
            Some(json!({"providerId": provider_id, "model": "fake-1"})),
            alice.headers_with_csrf(),
        )
        .await;
    let newer = newer["conversation"]["id"].as_str().unwrap().to_string();
    let ids = |body: &Value| -> Vec<String> {
        body["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|c| c["id"].as_str().unwrap().to_string())
            .collect()
    };
    let (_, _, list) = server
        .request("GET", "/api/ai/conversations", None, alice.headers())
        .await;
    assert_eq!(ids(&list), [newer.clone(), conversation.clone()]);
    let before = list["items"][1]["updatedAt"].clone();
    let chat_url = format!("/api/ai/conversations/{conversation}");
    let (status, _, body) = server
        .request(
            "PATCH",
            &chat_url,
            Some(json!({"pinned": true})),
            alice.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(body["conversation"]["pinnedAt"].is_i64(), "{body}");
    assert_eq!(body["conversation"]["updatedAt"], before);
    let (_, _, list) = server
        .request("GET", "/api/ai/conversations", None, alice.headers())
        .await;
    assert_eq!(ids(&list), [conversation.clone(), newer.clone()]);
    let (_, _, body) = server
        .request(
            "PATCH",
            &chat_url,
            Some(json!({"pinned": false})),
            alice.headers_with_csrf(),
        )
        .await;
    assert!(body["conversation"]["pinnedAt"].is_null(), "{body}");

    // The sidebar keeps a week in view: an older chat waits behind `older`,
    // and a page of older chats has it; pinned, it stays in view.
    let ten_days_ago = chrono::Utc::now().timestamp_millis() - 10 * 24 * 60 * 60 * 1000;
    sqlx::query("UPDATE ai_conversations SET updated_at = ? WHERE id = ?")
        .bind(ten_days_ago)
        .bind(&conversation)
        .execute(&server.agent.db)
        .await
        .unwrap();
    let (_, _, list) = server
        .request(
            "GET",
            "/api/ai/conversations?recentDays=7",
            None,
            alice.headers(),
        )
        .await;
    assert_eq!(ids(&list), std::slice::from_ref(&newer));
    assert_eq!(list["older"], 1, "{list}");
    let since = list["since"].as_i64().unwrap();
    assert!(since > ten_days_ago, "{list}");
    let (_, _, page) = server
        .request(
            "GET",
            &format!("/api/ai/conversations?before={since}&limit=50"),
            None,
            alice.headers(),
        )
        .await;
    assert_eq!(ids(&page), std::slice::from_ref(&conversation));
    assert_eq!(page["more"], false, "{page}");
    server
        .request(
            "PATCH",
            &chat_url,
            Some(json!({"pinned": true})),
            alice.headers_with_csrf(),
        )
        .await;
    let (_, _, list) = server
        .request(
            "GET",
            "/api/ai/conversations?recentDays=7",
            None,
            alice.headers(),
        )
        .await;
    assert_eq!(ids(&list), [conversation.clone(), newer.clone()]);
    assert_eq!(list["older"], 0, "{list}");
    server
        .request(
            "PATCH",
            &chat_url,
            Some(json!({"pinned": false})),
            alice.headers_with_csrf(),
        )
        .await;
    let (status, _, _) = server
        .request(
            "PATCH",
            &chat_url,
            Some(json!({"pinned": true})),
            bob.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND, "only its owner pins it");

    // Deleting the chat removes its files.
    let alice_id = server.user_id("alice").await;
    let on_disk = server
        .state
        .config
        .data_dir
        .join("ai-files")
        .join(alice_id.to_string())
        .join(image["id"].as_str().unwrap());
    assert!(on_disk.is_file());
    let (status, _, _) = server
        .request(
            "DELETE",
            &format!("/api/ai/conversations/{conversation}"),
            None,
            alice.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert!(!on_disk.exists());
    let left: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM ai_files WHERE user_id = ?")
        .bind(alice_id)
        .fetch_one(&server.agent.db)
        .await
        .unwrap();
    assert_eq!(left, 0);
}

/// A workspace keeps a chat's file tools in its folder: relative paths are
/// inside it, a path outside is refused, the model is told what is there,
/// and only its owner uses it.
#[tokio::test]
async fn ai_workspaces_keep_a_chat_in_its_folder() {
    let server = TestServer::start().await;
    server
        .create_user("admin", ADMIN_PASSWORD, Role::Admin)
        .await;
    server.create_user("alice", USER_PASSWORD, Role::User).await;
    server.create_user("bob", USER_PASSWORD, Role::User).await;
    let admin = server.login("admin", ADMIN_PASSWORD).await;
    let alice = server.login("alice", USER_PASSWORD).await;
    let bob = server.login("bob", USER_PASSWORD).await;
    for name in ["alice", "bob"] {
        let id = server.user_id(name).await;
        let (status, _, body) = server
            .request(
                "PUT",
                &format!("/api/users/{id}/access-rules"),
                Some(json!({"folderRules": [], "appRules": [
                    {"appId": "agent", "rule": "allow"},
                    {"appId": "files", "rule": "allow"}
                ]})),
                admin.headers_with_csrf(),
            )
            .await;
        assert_eq!(status, StatusCode::OK, "{body}");
    }
    let (status, _, body) = server
        .request(
            "POST",
            "/api/packages/apps/agent/install",
            None,
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let (addr, log) = fake_provider();
    let (status, _, body) = server
        .request(
            "POST",
            "/api/ai/providers",
            Some(json!({
                "kind": "custom",
                "name": "Local",
                "baseUrl": format!("http://{addr}/v1"),
                "apiKey": "sk-test-secret-1234",
                "models": ["tools"],
            })),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let provider_id = body["provider"]["id"].as_str().unwrap().to_string();
    let (status, _, body) = server
        .request(
            "POST",
            "/api/files/mkdir",
            Some(json!({"path": "/site"})),
            alice.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");

    // A folder of Alice's files; a missing one and the server are refused.
    let (status, _, body) = server
        .request(
            "POST",
            "/api/ai/workspaces",
            Some(json!({"path": "/site/"})),
            alice.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["workspace"]["name"], "site");
    assert_eq!(body["workspace"]["place"], "files");
    assert_eq!(body["workspace"]["path"], "/site");
    let workspace_id = body["workspace"]["id"].as_str().unwrap().to_string();
    for (folder, expected) in [
        (json!({"path": "/nowhere"}), StatusCode::BAD_REQUEST),
        (json!({"path": "/site/../etc"}), StatusCode::BAD_REQUEST),
        (
            json!({"place": "server", "path": "/tmp"}),
            StatusCode::FORBIDDEN,
        ),
    ] {
        let (status, _, body) = server
            .request(
                "POST",
                "/api/ai/workspaces",
                Some(folder),
                alice.headers_with_csrf(),
            )
            .await;
        assert_eq!(status, expected, "{body}");
    }
    let (_, _, body) = server
        .request("GET", "/api/ai/workspaces", None, alice.headers())
        .await;
    assert_eq!(body["items"].as_array().unwrap().len(), 1, "{body}");
    let (_, _, body) = server
        .request("GET", "/api/ai/workspaces", None, bob.headers())
        .await;
    assert_eq!(body["items"], json!([]));
    // Only its owner starts a chat in it.
    let (status, _, _) = server
        .request(
            "POST",
            "/api/ai/conversations",
            Some(json!({"providerId": provider_id, "model": "tools", "workspaceId": workspace_id})),
            bob.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _, body) = server
        .request(
            "POST",
            "/api/ai/conversations",
            Some(json!({
                "providerId": provider_id,
                "model": "tools",
                "workspaceId": workspace_id,
                "allowedTools": ["write_file", "read_file"],
            })),
            alice.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["conversation"]["workspaceId"], workspace_id.as_str());
    let id = body["conversation"]["id"].as_str().unwrap().to_string();

    // A relative path lands inside the folder.
    let reply = ai_say(&server, &alice, &id, "a relative note").await;
    let calls = ai_tools(&reply);
    assert_eq!(calls[0]["status"], "done", "{reply}");
    assert_eq!(calls[0]["output"], "Created /site/plan.md (8 B).");
    let (status, _, body) = server
        .request(
            "GET",
            "/api/files/text?path=/site/plan.md",
            None,
            alice.headers(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["content"], "Step one");
    // The model is told about the workspace and what is at its top.
    let reply = ai_say(&server, &alice, &id, "an escape").await;
    let calls = ai_tools(&reply);
    assert_eq!(calls[0]["status"], "error", "{reply}");
    assert!(
        calls[0]["error"]
            .as_str()
            .unwrap_or_default()
            .contains("/outside.txt is outside this chat's workspace \"site\" (/site)"),
        "{reply}"
    );
    let sent = log.lock().unwrap().last().unwrap().2.clone();
    let system = sent["messages"][0]["content"]
        .as_str()
        .unwrap_or("")
        .to_string();
    assert!(system.contains("# Workspace"), "{system}");
    assert!(
        system.contains("works in the workspace \"site\": /site in their RAST files"),
        "{system}"
    );
    assert!(system.contains("At its top:\nplan.md"), "{system}");

    // Leaving it: the chat stays, outside any workspace.
    let (status, _, body) = server
        .request(
            "DELETE",
            &format!("/api/ai/workspaces/{workspace_id}"),
            None,
            bob.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body}");
    let (status, _, body) = server
        .request(
            "DELETE",
            &format!("/api/ai/workspaces/{workspace_id}"),
            None,
            alice.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let (_, _, body) = server
        .request(
            "GET",
            &format!("/api/ai/conversations/{id}"),
            None,
            alice.headers(),
        )
        .await;
    assert_eq!(body["conversation"]["workspaceId"], Value::Null, "{body}");
    let (status, _, _) = server
        .request(
            "GET",
            "/api/files/text?path=/site/plan.md",
            None,
            alice.headers(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "the folder is untouched");
}

#[tokio::test]
async fn ai_agent_tools_ask_before_acting() {
    let server = TestServer::start().await;
    server
        .create_user("admin", ADMIN_PASSWORD, Role::Admin)
        .await;
    server.create_user("alice", USER_PASSWORD, Role::User).await;
    let admin = server.login("admin", ADMIN_PASSWORD).await;
    let alice = server.login("alice", USER_PASSWORD).await;
    let alice_id = server.user_id("alice").await;
    let (status, _, body) = server
        .request(
            "PUT",
            &format!("/api/users/{alice_id}/access-rules"),
            Some(json!({"folderRules": [], "appRules": [
                {"appId": "agent", "rule": "allow"},
                {"appId": "files", "rule": "allow"}
            ]})),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let (status, _, body) = server
        .request(
            "POST",
            "/api/packages/apps/agent/install",
            None,
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let (addr, log) = fake_provider();
    let (status, _, body) = server
        .request(
            "POST",
            "/api/ai/providers",
            Some(json!({
                "kind": "custom",
                "name": "Local",
                "baseUrl": format!("http://{addr}/v1"),
                "apiKey": "sk-test-secret-1234",
                "models": ["tools"],
            })),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let provider_id = body["provider"]["id"].as_str().unwrap().to_string();
    let (status, _, body) = server
        .request(
            "POST",
            "/api/ai/conversations",
            Some(json!({"providerId": provider_id, "model": "tools"})),
            alice.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let id = body["conversation"]["id"].as_str().unwrap().to_string();
    let decide = |call: &str, decision: &str, always: bool| {
        (
            format!("/api/ai/conversations/{id}/tools/{call}"),
            json!({"decision": decision, "always": always}),
        )
    };

    // The model asks to write a file: nothing happens until Alice answers.
    let reply = ai_say(&server, &alice, &id, "please write a note").await;
    assert_eq!(reply["status"], "waiting", "{reply}");
    assert_eq!(ai_text(&reply), "On it.");
    let calls = ai_tools(&reply);
    assert_eq!(calls.len(), 1);
    assert_eq!(calls[0]["name"], "write_file");
    assert_eq!(calls[0]["status"], "pending");
    assert_eq!(calls[0]["input"]["path"], "/hello.txt");
    let sent = log.lock().unwrap().last().unwrap().2.clone();
    let offered: Vec<&str> = sent["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|t| t["function"]["name"].as_str())
        .collect();
    assert_eq!(
        offered,
        vec![
            "list_files",
            "read_file",
            "search_files",
            "write_file",
            "create_folder",
            "list_server_files",
            "read_server_file",
            "fetch_url",
            "artifact",
            "spawn_agent",
            "list_agents",
            "wait_agents",
            "message_agent",
            "stop_agent",
            "skill",
            "manage_skill",
            "manage_agent",
            "ask",
            "memory",
            "search_chats",
            "read_chat",
            "open_app"
        ],
        "server reads (read-only), no shell or browser without Terminal, no web search without a service; apps to open"
    );
    let (_, _, body) = server
        .request(
            "GET",
            &format!("/api/ai/conversations/{id}"),
            None,
            alice.headers(),
        )
        .await;
    assert_eq!(body["conversation"]["waiting"], true);
    let (status, _, _) = server
        .request(
            "GET",
            "/api/files/stat?path=/hello.txt",
            None,
            alice.headers(),
        )
        .await;
    assert_eq!(
        status,
        StatusCode::NOT_FOUND,
        "not written before it is allowed"
    );
    // Only the owner answers.
    let (path, answer) = decide("call_0_write_file", "allow", false);
    let (status, _, _) = server
        .request(
            "POST",
            &path,
            Some(answer.clone()),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, _, body) = server
        .request(
            "POST",
            &path,
            Some(json!({"decision": "maybe"})),
            alice.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    let (status, _, body) = server
        .request(
            "POST",
            &path,
            Some(answer.clone()),
            alice.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let body = ai_finished(&server, &alice, &id).await;
    let reply = body["messages"]
        .as_array()
        .unwrap()
        .last()
        .cloned()
        .unwrap();
    assert_eq!(reply["status"], "done", "{reply}");
    let calls = ai_tools(&reply);
    assert_eq!(calls[0]["status"], "done");
    assert_eq!(calls[0]["output"], "Created /hello.txt (17 B).");
    assert_eq!(
        ai_text(&reply),
        "On it.Tool said: Created /hello.txt (17 B)."
    );
    assert!(
        reply["inputTokens"].as_i64().unwrap() >= 20,
        "both steps counted: {reply}"
    );
    assert_eq!(body["conversation"]["waiting"], false);
    let (status, _, body) = server
        .request(
            "GET",
            "/api/files/text?path=/hello.txt",
            None,
            alice.headers(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["content"], "Hi from the agent");
    let sent = log.lock().unwrap().last().unwrap().2.clone();
    let turns = sent["messages"].as_array().unwrap();
    let assistant = &turns[turns.len() - 2];
    assert_eq!(assistant["tool_calls"][0]["id"], "call_0_write_file");
    assert_eq!(turns.last().unwrap()["tool_call_id"], "call_0_write_file");
    // A second answer to the same call is refused.
    let (status, _, _) = server
        .request("POST", &path, Some(answer), alice.headers_with_csrf())
        .await;
    assert_eq!(status, StatusCode::CONFLICT);

    // Denied: the model hears so.
    let reply = ai_say(&server, &alice, &id, "list my files").await;
    assert_eq!(reply["status"], "waiting");
    let (path, answer) = decide("call_0_list_files", "deny", false);
    let (status, _, body) = server
        .request("POST", &path, Some(answer), alice.headers_with_csrf())
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let body = ai_finished(&server, &alice, &id).await;
    let reply = body["messages"]
        .as_array()
        .unwrap()
        .last()
        .cloned()
        .unwrap();
    assert_eq!(ai_tools(&reply)[0]["status"], "denied");
    assert!(
        ai_text(&reply).contains("Error: The person did not allow this call."),
        "{reply}"
    );

    // Allowed for the chat: the next list runs without asking.
    let reply = ai_say(&server, &alice, &id, "list my files").await;
    let (path, answer) = decide("call_0_list_files", "allow", true);
    assert_eq!(reply["status"], "waiting");
    let (status, _, body) = server
        .request("POST", &path, Some(answer), alice.headers_with_csrf())
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["conversation"]["allowedTools"], json!(["list_files"]));
    ai_finished(&server, &alice, &id).await;
    let reply = ai_say(&server, &alice, &id, "list my files again").await;
    assert_eq!(reply["status"], "done", "{reply}");
    let calls = ai_tools(&reply);
    assert_eq!(calls[0]["status"], "done");
    assert!(
        calls[0]["output"].as_str().unwrap().contains("hello.txt"),
        "{reply}"
    );
    // Commands may run without asking too ("Allow everything"); an unknown
    // tool may not; Alice may go back to asking for all.
    let (status, _, body) = server
        .request(
            "PATCH",
            &format!("/api/ai/conversations/{id}"),
            Some(json!({"allowedTools": ["run_command"]})),
            alice.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["conversation"]["allowedTools"], json!(["run_command"]));
    let (status, _, _) = server
        .request(
            "PATCH",
            &format!("/api/ai/conversations/{id}"),
            Some(json!({"allowedTools": ["format_disk"]})),
            alice.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status, _, body) = server
        .request(
            "PATCH",
            &format!("/api/ai/conversations/{id}"),
            Some(json!({"allowedTools": []})),
            alice.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["conversation"]["allowedTools"], json!([]));

    // Addresses on this server or private networks are not opened.
    let reply = ai_say(&server, &alice, &id, "fetch that page").await;
    let (path, answer) = decide("call_0_fetch_url", "allow", false);
    assert_eq!(reply["status"], "waiting");
    server
        .request("POST", &path, Some(answer), alice.headers_with_csrf())
        .await;
    let body = ai_finished(&server, &alice, &id).await;
    let reply = body["messages"]
        .as_array()
        .unwrap()
        .last()
        .cloned()
        .unwrap();
    let calls = ai_tools(&reply);
    assert_eq!(calls[0]["status"], "error");
    assert!(
        calls[0]["error"]
            .as_str()
            .unwrap()
            .contains("private network"),
        "{reply}"
    );
    // A tool the account may not use fails without asking.
    let reply = ai_say(&server, &alice, &id, "use the shell").await;
    assert_eq!(reply["status"], "done", "{reply}");
    assert_eq!(ai_tools(&reply)[0]["status"], "error");

    // Stop while waiting: the call is skipped.
    let reply = ai_say(&server, &alice, &id, "write it again").await;
    assert_eq!(reply["status"], "waiting");
    let (status, _, body) = server
        .request(
            "POST",
            &format!("/api/ai/conversations/{id}/stop"),
            None,
            alice.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["stopped"], true);
    let (_, _, body) = server
        .request(
            "GET",
            &format!("/api/ai/conversations/{id}"),
            None,
            alice.headers(),
        )
        .await;
    let reply = body["messages"]
        .as_array()
        .unwrap()
        .last()
        .cloned()
        .unwrap();
    assert_eq!(reply["status"], "stopped");
    assert_eq!(ai_tools(&reply)[0]["status"], "skipped");

    // Writing instead of answering ends the request too; the model hears it.
    let reply = ai_say(&server, &alice, &id, "write once more").await;
    assert_eq!(reply["status"], "waiting");
    let reply = ai_say(&server, &alice, &id, "never mind").await;
    assert_eq!(ai_text(&reply), "Nothing to do.");
    let (_, _, body) = server
        .request(
            "GET",
            &format!("/api/ai/conversations/{id}"),
            None,
            alice.headers(),
        )
        .await;
    let messages = body["messages"].as_array().unwrap();
    let skipped = &messages[messages.len() - 3];
    assert_eq!(skipped["status"], "stopped");
    assert_eq!(ai_tools(skipped)[0]["status"], "skipped");
    let sent = log.lock().unwrap().last().unwrap().2.clone();
    let turns = sent["messages"].as_array().unwrap();
    assert!(turns.iter().any(|t| t["role"] == "tool"
        && t["content"]
            .as_str()
            .unwrap_or("")
            .contains("wrote a new message instead")));
    assert_eq!(turns.last().unwrap()["content"], "never mind");

    // An agent's tool list limits what the model is offered.
    let (status, _, body) = server
        .request(
            "POST",
            "/api/ai/agents",
            Some(json!({"name": "Reader", "providerId": provider_id, "model": "tools", "tools": ["read_file", "list_files"]})),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["agent"]["tools"], json!(["read_file", "list_files"]));
    let agent_id = body["agent"]["id"].as_str().unwrap().to_string();
    let (status, _, _) = server
        .request(
            "POST",
            "/api/ai/agents",
            Some(json!({"name": "Bad", "tools": ["format_disk"]})),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (_, _, body) = server
        .request(
            "POST",
            "/api/ai/conversations",
            Some(json!({"agentId": agent_id})),
            alice.headers_with_csrf(),
        )
        .await;
    let reader = body["conversation"]["id"].as_str().unwrap().to_string();
    ai_say(&server, &alice, &reader, "hello").await;
    let sent = log.lock().unwrap().last().unwrap().2.clone();
    let offered: Vec<&str> = sent["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|t| t["function"]["name"].as_str())
        .collect();
    // Reading skills, questions for the person, and their memory and chats,
    // go with every agent.
    assert_eq!(
        offered,
        vec![
            "list_files",
            "read_file",
            "skill",
            "ask",
            "memory",
            "search_chats",
            "read_chat"
        ]
    );
    assert!(sent["messages"][0]["content"]
        .as_str()
        .unwrap()
        .contains("# Tools"));

    // Web search settings: keys stay secret.
    let (status, _, body) = server
        .request(
            "PUT",
            "/api/ai/search",
            Some(json!({"kind": "brave", "apiKey": "brave-secret-9876"})),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["search"]["keyHint"], "…9876");
    assert_eq!(body["search"]["configured"], true);
    let (_, _, body) = server
        .request("GET", "/api/ai/admin/overview", None, admin.headers())
        .await;
    assert!(!body.to_string().contains("brave-secret"));
    assert_eq!(body["search"]["kind"], "brave");
    let (status, _, _) = server
        .request(
            "PUT",
            "/api/ai/search",
            Some(json!({"kind": "searxng", "url": "nope"})),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status, _, _) = server
        .request(
            "PUT",
            "/api/ai/search",
            Some(json!({"kind": ""})),
            alice.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    // Artifacts show without asking; pages and pictures open sandboxed, for
    // whoever may read the chat.
    let (_, _, body) = server
        .request(
            "POST",
            "/api/ai/conversations",
            Some(json!({"providerId": provider_id, "model": "tools"})),
            alice.headers_with_csrf(),
        )
        .await;
    let shown = body["conversation"]["id"].as_str().unwrap().to_string();
    let reply = ai_say(&server, &alice, &shown, "show me artifacts").await;
    assert_eq!(reply["status"], "done", "{reply}");
    let calls = ai_tools(&reply);
    let statuses: Vec<&str> = calls
        .iter()
        .map(|c| c["status"].as_str().unwrap())
        .collect();
    assert_eq!(statuses, vec!["done", "done", "done", "error"], "{reply}");
    assert!(ai_text(&reply).contains("in the artifact panel"), "{reply}");
    let artifact = |call: &str| format!("/api/ai/conversations/{shown}/artifacts/{call}");
    let (status, headers, page) = server
        .request("GET", &artifact("call_0_artifact"), None, alice.headers())
        .await;
    assert_eq!(status, StatusCode::OK, "{page}");
    let page = page.as_str().unwrap().to_string();
    assert!(
        page.starts_with("<!doctype html>") && page.contains("<h1>Counter</h1><script>"),
        "{page}"
    );
    assert!(headers[header::CONTENT_TYPE]
        .to_str()
        .unwrap()
        .starts_with("text/html"));
    let csp = headers[header::CONTENT_SECURITY_POLICY].to_str().unwrap();
    assert!(
        csp.starts_with("sandbox allow-scripts") && !csp.contains("allow-same-origin"),
        "{csp}"
    );
    assert!(
        csp.contains("frame-ancestors 'self'") && csp.contains("default-src 'none'"),
        "{csp}"
    );
    assert_eq!(headers[header::X_FRAME_OPTIONS], "SAMEORIGIN");
    let (status, _, page) = server
        .request("GET", &artifact("call_2_artifact"), None, alice.headers())
        .await;
    assert_eq!(status, StatusCode::OK);
    assert!(page.as_str().unwrap().contains("<circle r='4'/>"));
    for call in ["call_1_artifact", "call_3_artifact", "call_9_artifact"] {
        let (status, _, _) = server
            .request("GET", &artifact(call), None, alice.headers())
            .await;
        assert_eq!(
            status,
            StatusCode::NOT_FOUND,
            "{call}: documents show in the app; failed calls show nowhere"
        );
    }
    let (status, _, _) = server
        .request("GET", &artifact("call_0_artifact"), None, admin.headers())
        .await;
    assert_eq!(status, StatusCode::OK, "administrators read every chat");
    server.create_user("bob", USER_PASSWORD, Role::User).await;
    let bob_id = server.user_id("bob").await;
    let (status, _, body) = server
        .request(
            "PUT",
            &format!("/api/users/{bob_id}/access-rules"),
            Some(json!({"folderRules": [], "appRules": [{"appId": "agent", "rule": "allow"}]})),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let bob = server.login("bob", USER_PASSWORD).await;
    let (status, _, _) = server
        .request("GET", &artifact("call_0_artifact"), None, bob.headers())
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND, "other accounts see nothing");
    let (status, _, _) = server
        .request("GET", &artifact("call_0_artifact"), None, HeaderMap::new())
        .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn ai_chat_commands_questions_and_files_of_any_kind() {
    let server = TestServer::start().await;
    server
        .create_user("admin", ADMIN_PASSWORD, Role::Admin)
        .await;
    server.create_user("alice", USER_PASSWORD, Role::User).await;
    let admin = server.login("admin", ADMIN_PASSWORD).await;
    let alice = server.login("alice", USER_PASSWORD).await;
    let alice_id = server.user_id("alice").await;
    let (status, _, body) = server
        .request(
            "PUT",
            &format!("/api/users/{alice_id}/access-rules"),
            Some(json!({"folderRules": [], "appRules": [
                {"appId": "agent", "rule": "allow"},
                {"appId": "files", "rule": "allow"}
            ]})),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let (status, _, body) = server
        .request(
            "POST",
            "/api/packages/apps/agent/install",
            None,
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let (addr, log) = fake_provider();
    let (status, _, body) = server
        .request(
            "POST",
            "/api/ai/providers",
            Some(json!({
                "kind": "custom",
                "name": "Local",
                "baseUrl": format!("http://{addr}/v1"),
                "apiKey": "sk-test-secret-1234",
                "models": ["tools"],
            })),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let provider_id = body["provider"]["id"].as_str().unwrap().to_string();

    // The chat box's commands and the largest file, for everyone.
    let (status, _, options) = server
        .request("GET", "/api/ai/options", None, alice.headers())
        .await;
    assert_eq!(status, StatusCode::OK, "{options}");
    assert_eq!(options["fileLimit"], 500 * 1024 * 1024);
    let names: Vec<&str> = options["commands"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|c| c["name"].as_str())
        .collect();
    assert_eq!(
        names,
        [
            "new",
            "compact",
            "goal",
            "plan",
            "interview",
            "browser",
            "remember",
            "search"
        ]
    );
    assert_eq!(options["commands"][0]["kind"], "action");
    assert_eq!(options["commands"][1]["kind"], "action");
    assert!(options["commands"][3].get("instructions").is_none());

    // Administrators set the largest file.
    let limit = |bytes: u64| json!({ "maxBytes": bytes });
    let (status, _, _) = server
        .request(
            "PUT",
            "/api/ai/file-limit",
            Some(limit(1024 * 1024)),
            alice.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, _, _) = server
        .request(
            "PUT",
            "/api/ai/file-limit",
            Some(limit(0)),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status, _, body) = server
        .request(
            "PUT",
            "/api/ai/file-limit",
            Some(limit(1024 * 1024)),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let (_, _, options) = server
        .request("GET", "/api/ai/options", None, alice.headers())
        .await;
    assert_eq!(options["fileLimit"], 1024 * 1024);

    // A file of any kind goes to Alice's files in chunks, as the window
    // sends it.
    for path in ["/AI Agent", "/AI Agent/Uploads"] {
        let (status, _, body) = server
            .request(
                "POST",
                "/api/files/mkdir",
                Some(json!({ "path": path })),
                alice.headers_with_csrf(),
            )
            .await;
        assert_eq!(status, StatusCode::OK, "{body}");
    }
    let zip: Vec<u8> = (0..3000u32).map(|n| (n % 251) as u8).collect();
    let (status, _, init) = server
        .request(
            "POST",
            "/api/files/upload/init",
            Some(json!({"dir": "/AI Agent/Uploads", "name": "site.zip", "size": zip.len()})),
            alice.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{init}");
    let upload_id = init["uploadId"].as_str().unwrap().to_string();
    let (status, _) = server
        .request_raw(
            "POST",
            &format!("/api/files/upload/chunk?uploadId={upload_id}&offset=0"),
            zip.clone(),
            "application/octet-stream",
            alice.headers_with_csrf(),
        )
        .await;
    assert!(status.is_success(), "{status}");
    let (status, _, entry) = server
        .request(
            "POST",
            &format!("/api/files/upload/complete?uploadId={upload_id}"),
            None,
            alice.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{entry}");
    assert_eq!(entry["path"], "/AI Agent/Uploads/site.zip");
    let (status, _) = server
        .request_raw(
            "POST",
            "/api/files/upload?dir=%2FAI%20Agent%2FUploads&name=big.bin",
            vec![7u8; 1024 * 1024 + 1],
            "application/octet-stream",
            alice.headers_with_csrf(),
        )
        .await;
    assert!(status.is_success(), "{status}");

    let (status, _, body) = server
        .request(
            "POST",
            "/api/ai/conversations",
            Some(json!({"providerId": provider_id, "model": "tools"})),
            alice.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let id = body["conversation"]["id"].as_str().unwrap().to_string();
    let say = |text: &str, paths: Value| {
        (
            format!("/api/ai/conversations/{id}/messages"),
            json!({ "text": text, "paths": paths }),
        )
    };

    // Only Alice's own files, within the limit.
    for (paths, status_wanted) in [
        (
            json!(["/AI Agent/Uploads/missing.zip"]),
            StatusCode::BAD_REQUEST,
        ),
        (
            json!(["/AI Agent/Uploads/big.bin"]),
            StatusCode::PAYLOAD_TOO_LARGE,
        ),
        (json!(["RAST AI/Uploads/site.zip"]), StatusCode::BAD_REQUEST),
    ] {
        let (path, body) = say("look", paths);
        let (status, _, body) = server
            .request("POST", &path, Some(body), alice.headers_with_csrf())
            .await;
        assert_eq!(status, status_wanted, "{body}");
    }

    // A command and a file: the model reads the command's instructions and
    // where the file is; it asks before going on.
    let (path, body) = say(
        "/search ask me about the site",
        json!(["/AI Agent/Uploads/site.zip"]),
    );
    let (status, _, body) = server
        .request("POST", &path, Some(body), alice.headers_with_csrf())
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let done = ai_finished(&server, &alice, &id).await;
    let sent = done["messages"][0]["content"].as_array().unwrap().clone();
    assert_eq!(sent[0]["type"], "command", "{sent:?}");
    assert_eq!(sent[0]["name"], "search");
    assert_eq!(sent[1]["source"], "rast");
    assert_eq!(sent[1]["path"], "/AI Agent/Uploads/site.zip");
    assert_eq!(sent[1]["size"], 3000);
    {
        let requests = log.lock().unwrap();
        let asked = requests.last().unwrap().2["messages"]
            .as_array()
            .unwrap()
            .iter()
            .rev()
            .find(|m| m["role"] == "user")
            .cloned()
            .unwrap();
        let text = asked["content"].as_str().unwrap_or_default();
        assert!(text.contains("[The person started this message with /search. Follow these instructions for it: Search the web first"), "{text}");
        assert!(
            text.contains("is attached: it is in the person's files at /AI Agent/Uploads/site.zip"),
            "{text}"
        );
        assert!(text.ends_with("/search ask me about the site"), "{text}");
    }
    let reply = done["messages"][1].clone();
    assert_eq!(reply["status"], "waiting", "{reply}");
    let calls = ai_tools(&reply);
    assert_eq!(calls[0]["name"], "ask");
    assert_eq!(calls[0]["status"], "pending");
    let call = format!(
        "/api/ai/conversations/{id}/tools/{}",
        calls[0]["id"].as_str().unwrap()
    );

    // Questions are answered, not allowed.
    let (status, _, _) = server
        .request(
            "POST",
            &call,
            Some(json!({"decision": "allow"})),
            alice.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status, _, body) = server
        .request(
            "POST",
            &call,
            Some(json!({"decision": "answer", "answers": ["lufria.tech", ["About", "Contact"]]})),
            alice.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let done = ai_finished(&server, &alice, &id).await;
    let reply = done["messages"][1].clone();
    assert_eq!(reply["status"], "done", "{reply}");
    assert_eq!(
        ai_tools(&reply)[0]["answers"],
        json!(["lufria.tech", ["About", "Contact"]])
    );
    assert!(
        ai_text(&reply).contains("Tool said: The person answered:\n1. Which domain?\n   lufria.tech\n2. Which sections?\n   About, Contact"),
        "{reply}"
    );
    // The finished reply suggests what to ask next.
    let next = ai_next(&server, &alice, &id).await;
    assert_eq!(next["items"][0], "Deploy it");

    // Skipped questions: the model goes on as it thinks best.
    let reply = ai_say(&server, &alice, &id, "ask me again").await;
    let calls = ai_tools(&reply);
    let call = format!(
        "/api/ai/conversations/{id}/tools/{}",
        calls[0]["id"].as_str().unwrap()
    );
    let (status, _, body) = server
        .request(
            "POST",
            &call,
            Some(json!({"decision": "deny"})),
            alice.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let done = ai_finished(&server, &alice, &id).await;
    let reply = done["messages"]
        .as_array()
        .unwrap()
        .last()
        .cloned()
        .unwrap();
    assert_eq!(ai_tools(&reply)[0]["skipped"], true);
    assert!(
        ai_text(&reply).contains("Tool said: The person skipped these questions."),
        "{reply}"
    );
}

fn ai_text(message: &Value) -> String {
    message["content"]
        .as_array()
        .map(|blocks| {
            blocks
                .iter()
                .filter(|b| b["type"] == "text")
                .filter_map(|b| b["text"].as_str())
                .collect()
        })
        .unwrap_or_default()
}

/// Signing in with a plan (ChatGPT's Codex): only administrators start it,
/// a pasted address answers only the sign-in started by the same account,
/// and the provider it adds is its owner's alone.
#[tokio::test]
async fn ai_plan_sign_in_is_its_owners_alone() {
    let server = TestServer::start().await;
    server
        .create_user("admin", ADMIN_PASSWORD, Role::Admin)
        .await;
    server
        .create_user("admin2", ADMIN_PASSWORD, Role::Admin)
        .await;
    server.create_user("alice", USER_PASSWORD, Role::User).await;
    let admin = server.login("admin", ADMIN_PASSWORD).await;
    let admin2 = server.login("admin2", ADMIN_PASSWORD).await;
    let alice = server.login("alice", USER_PASSWORD).await;
    let admin_id = server.user_id("admin").await;
    let alice_id = server.user_id("alice").await;
    let (status, _, body) = server
        .request(
            "PUT",
            &format!("/api/users/{alice_id}/access-rules"),
            Some(json!({"folderRules": [], "appRules": [{"appId": "agent", "rule": "allow"}]})),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let (status, _, body) = server
        .request(
            "POST",
            "/api/packages/apps/agent/install",
            None,
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");

    // Not added with a key.
    let (status, _, body) = server
        .request(
            "POST",
            "/api/ai/providers",
            Some(json!({"kind": "codex", "name": "Mine", "apiKey": "sk-x"})),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    let (status, _, body) = server
        .request(
            "POST",
            "/api/ai/providers/models",
            Some(json!({"kind": "codex"})),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");

    // Starting: administrators only; OpenAI's page with PKCE.
    let (status, _, _) = server
        .request(
            "POST",
            "/api/ai/providers/sign-in",
            Some(json!({"kind": "codex"})),
            alice.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, _, body) = server
        .request(
            "POST",
            "/api/ai/providers/sign-in",
            Some(json!({"kind": "openai"})),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    let (status, _, body) = server
        .request(
            "POST",
            "/api/ai/providers/sign-in",
            Some(json!({"kind": "codex"})),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let url = body["url"].as_str().unwrap();
    assert!(
        url.starts_with("https://auth.openai.com/oauth/authorize?"),
        "{url}"
    );
    assert!(url.contains("code_challenge_method=S256"), "{url}");
    let state = body["state"].as_str().unwrap().to_string();
    assert!(url.contains(&format!("state={state}")));

    // Another account cannot answer it (and that does not use it up);
    // addresses without a code are refused before anything is sent.
    let callback = format!("http://localhost:1455/auth/callback?code=c1&state={state}");
    let (status, _, body) = server
        .request(
            "POST",
            "/api/ai/providers/sign-in/finish",
            Some(json!({"callback": callback})),
            admin2.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    for bad in [
        "https://chatgpt.com/".to_string(),
        format!("http://localhost:1455/auth/callback?error=access_denied&state={state}"),
    ] {
        let (status, _, body) = server
            .request(
                "POST",
                "/api/ai/providers/sign-in/finish",
                Some(json!({"callback": bad})),
                admin.headers_with_csrf(),
            )
            .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    }

    // A signed-in plan (as finishing stores it).
    let credentials = rast_ai_agent::signin::Credentials {
        access_token: "at-secret-token".into(),
        refresh_token: "rt-secret-token".into(),
        expires_at: db::now_ms() + 3_600_000,
        refreshed_at: db::now_ms(),
        account_id: "acc-1".into(),
        email: "admin@example.com".into(),
        plan: "plus".into(),
        project_id: String::new(),
    };
    let sealed = rast_ai_agent::seal_credentials(&server.state.secrets, &credentials).unwrap();
    sqlx::query(
        "INSERT INTO ai_providers (id, kind, name, base_url, api_key, models, prices, list_prices,
             enabled, created_at, updated_at, owner_id, sign_in)
         VALUES ('plan1', 'codex', 'My ChatGPT', '', '', '[\"gpt-5.6-terra\"]', '{}', '{}', 1, 1, 1, ?, ?)",
    )
    .bind(admin_id)
    .bind(&sealed)
    .execute(&server.agent.db)
    .await
    .unwrap();
    // Default limits allow every provider; the owner check still applies.
    let offered = |body: &Value| -> bool {
        body["providers"]
            .as_array()
            .unwrap()
            .iter()
            .any(|p| p["id"] == "plan1")
    };
    let (_, _, body) = server
        .request("GET", "/api/ai/options", None, admin.headers())
        .await;
    assert!(offered(&body), "{body}");
    for other in [&admin2, &alice] {
        let (status, _, body) = server
            .request("GET", "/api/ai/options", None, other.headers())
            .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert!(!offered(&body), "{body}");
    }
    let (status, _, body) = server
        .request(
            "POST",
            "/api/ai/conversations",
            Some(json!({"providerId": "plan1", "model": "gpt-5.6-terra"})),
            admin2.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");

    // Administrators see who signed in, never the tokens; it keeps its own
    // address and takes no key.
    let (status, _, body) = server
        .request("GET", "/api/ai/admin/overview", None, admin2.headers())
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let plan = body["providers"]
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["id"] == "plan1")
        .unwrap()
        .clone();
    assert_eq!(plan["signsIn"], true);
    assert_eq!(plan["ownerId"], admin_id);
    assert_eq!(plan["signedIn"]["email"], "admin@example.com");
    assert_eq!(plan["signedIn"]["plan"], "plus");
    assert!(!body.to_string().contains("secret-token"), "{body}");
    assert!(body["kinds"]
        .as_array()
        .unwrap()
        .iter()
        .any(|k| k["id"] == "codex" && k["group"] == "plan"));
    let (status, _, body) = server
        .request(
            "PUT",
            "/api/ai/providers/plan1",
            Some(json!({"name": "Mine", "apiKey": "sk-x", "models": ["gpt-5.6-terra"]})),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    let (status, _, body) = server
        .request(
            "PUT",
            "/api/ai/providers/plan1",
            Some(json!({"name": "Mine", "models": ["gpt-5.6-terra", "gpt-6.2-sol"]})),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["provider"]["signedIn"]["email"], "admin@example.com");

    // Its replies are paid for by the plan.
    let (status, _, body) = server
        .request("GET", "/api/ai/prices", None, admin.headers())
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let models = body["providers"]
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["id"] == "plan1")
        .unwrap()["models"]
        .clone();
    assert_eq!(models[0]["source"], "plan", "{models}");
}

/// The plan kinds and what the settings page says about each: kind id, flow,
/// the kind's label and the site in the admin overview (the build contract's
/// table; the overview labels come from the kind list).
const AI_PLAN_KINDS: [(&str, &str, &str, &str); 9] = [
    ("codex", "browser", "ChatGPT Codex", "ChatGPT"),
    ("claude", "browser", "Claude", "Claude"),
    ("grok", "browser", "Grok (X Premium)", "xAI"),
    ("copilot", "device", "GitHub Copilot", "GitHub"),
    ("antigravity", "browser", "Google Antigravity", "Google"),
    ("gemini-cli", "browser", "Gemini CLI", "Google"),
    ("qwen-plan", "device", "Qwen", "Qwen"),
    ("iflow", "browser", "iFlow", "iFlow"),
    ("kimi-plan", "device", "Kimi", "Kimi"),
];

/// The browser-flow plans and the page each opens, with the kind's label and
/// site and whether its flow takes PKCE (iFlow's own flow has none: it ties
/// the pasted answer to the sign-in with its `state` alone). Starting one
/// only builds that page (no request to the provider), so tests may start
/// them; the device flows (Copilot, Qwen, Kimi) are not started because that
/// asks the provider for a code over the network.
/// The plan sign-ins whose OAuth client comes from the server's environment
/// (Antigravity, Gemini CLI, iFlow); the tests configure fake ones so no real
/// credential is needed.
fn set_plan_oauth_clients() {
    static SET: std::sync::Once = std::sync::Once::new();
    SET.call_once(|| {
        for (name, id) in [
            ("ANTIGRAVITY", "test-antigravity-client"),
            ("GEMINI_CLI", "test-gemini-client"),
            ("IFLOW", "test-iflow-id"),
        ] {
            std::env::set_var(format!("RAST_{name}_CLIENT_ID"), id);
            std::env::set_var(format!("RAST_{name}_CLIENT_SECRET"), "test-secret");
        }
    });
}

const AI_BROWSER_PLANS: [(&str, &str, &str, &str, bool); 6] = [
    (
        "codex",
        "https://auth.openai.com/",
        "ChatGPT",
        "ChatGPT",
        true,
    ),
    ("claude", "https://claude.ai/", "Claude", "Claude", true),
    (
        "grok",
        "https://auth.x.ai/",
        "Grok (X Premium)",
        "xAI",
        true,
    ),
    (
        "antigravity",
        "https://accounts.google.com/",
        "Google Antigravity",
        "Google",
        true,
    ),
    (
        "gemini-cli",
        "https://accounts.google.com/",
        "Gemini CLI",
        "Google",
        true,
    ),
    ("iflow", "https://iflow.cn/", "iFlow", "iFlow", false),
];

fn ai_kind<'a>(kinds: &'a [Value], id: &str) -> &'a Value {
    kinds
        .iter()
        .find(|kind| kind["id"] == id)
        .unwrap_or_else(|| panic!("kind {id} is not in the admin overview"))
}

/// A signed-in plan row, as finishing a sign-in stores it.
async fn seed_plan_provider(server: &TestServer, id: &str, kind: &str, owner_id: i64) {
    let credentials = rast_ai_agent::signin::Credentials {
        access_token: "at-secret-token".into(),
        refresh_token: "rt-secret-token".into(),
        expires_at: db::now_ms() + 3_600_000,
        refreshed_at: db::now_ms(),
        account_id: "acc-1".into(),
        email: "admin@example.com".into(),
        plan: "plus".into(),
        project_id: String::new(),
    };
    let sealed = rast_ai_agent::seal_credentials(&server.state.secrets, &credentials).unwrap();
    sqlx::query(
        "INSERT INTO ai_providers (id, kind, name, base_url, api_key, models, prices, list_prices,
             enabled, created_at, updated_at, owner_id, sign_in)
         VALUES (?, ?, 'My plan', '', '', '[\"plan-model\"]', '{}', '{}', 1, 1, 1, ?, ?)",
    )
    .bind(id)
    .bind(kind)
    .bind(owner_id)
    .bind(&sealed)
    .execute(&server.agent.db)
    .await
    .unwrap();
}

/// Whether this machine has a Claude Code login the server would import (the
/// same places `signin::import_claude_code` looks). A test must never spend a
/// real one: it would use that person's tokens and call Anthropic.
fn claude_code_login_on_host() -> Option<std::path::PathBuf> {
    let path = if let Some(overridden) =
        std::env::var_os("RAST_CLAUDE_CREDENTIALS").filter(|path| !path.is_empty())
    {
        std::path::PathBuf::from(overridden)
    } else if let Some(config_dir) =
        std::env::var_os("CLAUDE_CONFIG_DIR").filter(|dir| !dir.is_empty())
    {
        std::path::PathBuf::from(config_dir).join(".credentials.json")
    } else {
        std::path::PathBuf::from(std::env::var_os("HOME").filter(|home| !home.is_empty())?)
            .join(".claude")
            .join(".credentials.json")
    };
    path.is_file().then_some(path)
}

/// Browser flows come back to a page on the person's own machine: the paste
/// is the only way that address reaches a server.
fn assert_loopback_redirect(redirect: &str) {
    assert!(
        redirect.starts_with("http://localhost:") || redirect.starts_with("http://127.0.0.1:"),
        "a pasted flow comes back to a loopback address: {redirect}"
    );
}

/// Install RAST AI app (it ships with RAST but starts uninstalled, and
/// every `/api/ai/*` call needs it) and optionally grant an account access.
/// The last message of the conversation once `ready` says yes.
async fn ai_until(
    server: &TestServer,
    session: &Session,
    id: &str,
    what: &str,
    ready: impl Fn(&Value) -> bool,
) -> Value {
    let mut last = Value::Null;
    for _ in 0..300 {
        let (status, _, body) = server
            .request(
                "GET",
                &format!("/api/ai/conversations/{id}"),
                None,
                session.headers(),
            )
            .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        last = body["messages"]
            .as_array()
            .unwrap()
            .last()
            .cloned()
            .unwrap_or_default();
        if ready(&last) {
            return last;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    panic!("the reply never got to: {what}; it is {last}");
}

/// A reply whose provider fails in passing (busy, broken off) waits and
/// tries again, up to 10 times, showing the countdown; Retry now cuts the
/// wait short, Stop ends it, and what a failed try wrote is taken back.
#[tokio::test]
async fn ai_replies_try_again_after_passing_failures() {
    let server = TestServer::start_retrying_after(std::time::Duration::from_secs(60)).await;
    server
        .create_user("admin", ADMIN_PASSWORD, Role::Admin)
        .await;
    server.create_user("alice", USER_PASSWORD, Role::User).await;
    let admin = server.login("admin", ADMIN_PASSWORD).await;
    let alice = server.login("alice", USER_PASSWORD).await;
    let alice_id = server.user_id("alice").await;
    install_ai_agent_app(&server, &admin, Some(alice_id)).await;
    let (addr, log) = fake_provider();
    let (status, _, body) = server
        .request(
            "POST",
            "/api/ai/providers",
            Some(
                json!({"kind": "custom", "name": "Local", "baseUrl": format!("http://{addr}/v1"),
                        "apiKey": "sk-test-secret-1234", "models": ["flaky", "down"]}),
            ),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let provider_id = body["provider"]["id"].as_str().unwrap().to_string();
    let chat = |model: &'static str| {
        let (server, alice, provider_id) = (&server, &alice, provider_id.clone());
        async move {
            let (status, _, body) = server
                .request(
                    "POST",
                    "/api/ai/conversations",
                    Some(json!({"providerId": provider_id, "model": model})),
                    alice.headers_with_csrf(),
                )
                .await;
            assert_eq!(status, StatusCode::OK, "{body}");
            let id = body["conversation"]["id"].as_str().unwrap().to_string();
            let (status, _, body) = server
                .request(
                    "POST",
                    &format!("/api/ai/conversations/{id}/messages"),
                    Some(json!({"text": "hello"})),
                    alice.headers_with_csrf(),
                )
                .await;
            assert_eq!(status, StatusCode::OK, "{body}");
            id
        }
    };
    let retry = |id: String| {
        let (server, alice) = (&server, &alice);
        async move {
            let (status, _, body) = server
                .request(
                    "POST",
                    &format!("/api/ai/conversations/{id}/retry"),
                    None,
                    alice.headers_with_csrf(),
                )
                .await;
            assert_eq!(status, StatusCode::OK, "{body}");
            body["retrying"].as_bool().unwrap()
        }
    };

    // Busy: the reply waits for try 1 of 10, with the time left.
    let flaky = chat("flaky").await;
    let waiting = ai_until(&server, &alice, &flaky, "try 1", |m| {
        m["retry"]["attempt"] == 1
    })
    .await;
    assert_eq!(waiting["status"], "streaming", "{waiting}");
    assert_eq!(waiting["retry"]["of"], 10, "{waiting}");
    let left = waiting["retry"]["inMs"].as_i64().unwrap();
    assert!(left > 50_000 && left <= 60_000, "{waiting}");
    assert!(
        waiting["retry"]["error"].as_str().unwrap().contains("503"),
        "{waiting}"
    );
    // Retry now: the second request writes "Half " and breaks off.
    assert!(retry(flaky.clone()).await);
    let again = ai_until(&server, &alice, &flaky, "try 2", |m| {
        m["retry"]["attempt"] == 2
    })
    .await;
    assert!(
        again["retry"]["error"]
            .as_str()
            .unwrap()
            .contains("Overloaded"),
        "{again}"
    );
    assert!(
        !again["content"].to_string().contains("Half"),
        "what the broken try wrote is taken back: {again}"
    );
    assert!(retry(flaky.clone()).await);
    let done = ai_finished(&server, &alice, &flaky).await;
    let reply = done["messages"].as_array().unwrap().last().unwrap().clone();
    assert_eq!(reply["status"], "done", "{reply}");
    assert!(reply.get("retry").is_none(), "{reply}");
    let text = reply["content"].to_string();
    assert!(
        text.contains("Ahoy there!") && !text.contains("Half"),
        "{reply}"
    );
    assert!(!retry(flaky.clone()).await, "nothing waits any more");
    let tries = |model: &str| {
        log.lock()
            .unwrap()
            .iter()
            .filter(|(line, _, body)| line.starts_with("POST") && body["model"] == model)
            .count()
    };
    assert_eq!(tries("flaky"), 3);

    // Stop ends the wait.
    let down = chat("down").await;
    ai_until(&server, &alice, &down, "try 1", |m| {
        m["retry"]["attempt"] == 1
    })
    .await;
    let (status, _, body) = server
        .request(
            "POST",
            &format!("/api/ai/conversations/{down}/stop"),
            None,
            alice.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let stopped = ai_until(&server, &alice, &down, "stopped", |m| {
        m["status"] != "streaming"
    })
    .await;
    assert_eq!(stopped["status"], "stopped", "{stopped}");
    assert_eq!(tries("down"), 1);

    // Busy every time: 10 tries again, then the reply says so.
    let quick = TestServer::start_retrying_after(std::time::Duration::from_millis(20)).await;
    quick
        .create_user("admin", ADMIN_PASSWORD, Role::Admin)
        .await;
    let admin = quick.login("admin", ADMIN_PASSWORD).await;
    install_ai_agent_app(&quick, &admin, None).await;
    let (addr, log) = fake_provider();
    let (status, _, body) = quick
        .request(
            "POST",
            "/api/ai/providers",
            Some(
                json!({"kind": "custom", "name": "Local", "baseUrl": format!("http://{addr}/v1"),
                        "apiKey": "sk-test-secret-1234", "models": ["down"]}),
            ),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let provider_id = body["provider"]["id"].as_str().unwrap().to_string();
    let (status, _, body) = quick
        .request(
            "POST",
            "/api/ai/conversations",
            Some(json!({"providerId": provider_id, "model": "down"})),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let id = body["conversation"]["id"].as_str().unwrap().to_string();
    let (status, _, body) = quick
        .request(
            "POST",
            &format!("/api/ai/conversations/{id}/messages"),
            Some(json!({"text": "hello"})),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let ended = ai_finished(&quick, &admin, &id).await;
    let reply = ended["messages"]
        .as_array()
        .unwrap()
        .last()
        .unwrap()
        .clone();
    assert_eq!(reply["status"], "error", "{reply}");
    let error = reply["error"].as_str().unwrap();
    assert!(error.contains("tried again 10 times"), "{error}");
    let requests = log
        .lock()
        .unwrap()
        .iter()
        .filter(|(line, _, _)| line.starts_with("POST"))
        .count();
    assert_eq!(requests, 11, "the first request and 10 tries again");
}

/// A reply that failed or was stopped goes on where it was, with the model
/// the chat has now; a complete one does not, nor does another account's.
#[tokio::test]
async fn ai_replies_go_on_after_failing_with_another_model() {
    let server = TestServer::start_retrying_after(std::time::Duration::from_millis(20)).await;
    server
        .create_user("admin", ADMIN_PASSWORD, Role::Admin)
        .await;
    server.create_user("bob", USER_PASSWORD, Role::User).await;
    let admin = server.login("admin", ADMIN_PASSWORD).await;
    let bob = server.login("bob", USER_PASSWORD).await;
    install_ai_agent_app(&server, &admin, None).await;
    let (addr, log) = fake_provider();
    let post = |path: String, body: Option<Value>, who: &Session| {
        let headers = who.headers_with_csrf();
        let server = &server;
        async move {
            let (status, _, body) = server.request("POST", &path, body, headers).await;
            (status, body)
        }
    };
    let mut providers = Vec::new();
    for (name, key, models) in [
        ("Used up", "sk-limited-0000", json!(["fake-1"])),
        ("Working", "sk-test-secret-1234", json!(["fake-2", "slow"])),
    ] {
        let (status, body) = post(
            "/api/ai/providers".into(),
            Some(json!({"kind": "custom", "name": name, "baseUrl": format!("http://{addr}/v1"), "apiKey": key, "models": models})),
            &admin,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        providers.push(body["provider"]["id"].as_str().unwrap().to_string());
    }
    let (status, body) = post(
        "/api/ai/conversations".into(),
        Some(json!({"providerId": providers[0], "model": "fake-1"})),
        &admin,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let id = body["conversation"]["id"].as_str().unwrap().to_string();
    let go_on = format!("/api/ai/conversations/{id}/continue");
    let (status, body) = post(go_on.clone(), None, &admin).await;
    assert_eq!(status, StatusCode::CONFLICT, "an empty chat: {body}");

    // Its limit is used up: the reply fails.
    let (status, body) = post(
        format!("/api/ai/conversations/{id}/messages"),
        Some(json!({"text": "hello"})),
        &admin,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let failed = ai_until(&server, &admin, &id, "failed", |m| m["status"] == "error").await;
    assert!(
        failed["error"].as_str().unwrap().contains("usage limit"),
        "{failed}"
    );

    // With another model it goes on: the same reply, the same question.
    let (status, _, body) = server
        .request(
            "PATCH",
            &format!("/api/ai/conversations/{id}"),
            Some(json!({"providerId": providers[1], "model": "fake-2"})),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let (status, body) = post(go_on.clone(), None, &bob).await;
    assert_ne!(status, StatusCode::OK, "another account's chat: {body}");
    let (status, body) = post(go_on.clone(), None, &admin).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["message"]["status"], "streaming", "{body}");
    assert_eq!(body["message"]["error"], "", "{body}");
    assert_eq!(body["conversation"]["running"], true, "{body}");
    let done = ai_finished(&server, &admin, &id).await;
    let messages = done["messages"].as_array().unwrap();
    assert_eq!(messages.len(), 2, "no message is added: {done}");
    let reply = &messages[1];
    assert_eq!(reply["id"], failed["id"], "{reply}");
    assert_eq!(reply["status"], "done", "{reply}");
    assert_eq!(reply["model"], "fake-2", "{reply}");
    assert_eq!(ai_text(reply), "Ahoy there!", "{reply}");
    let asked: Vec<String> = log
        .lock()
        .unwrap()
        .iter()
        .filter(|(line, _, body)| line.starts_with("POST") && body["model"] == "fake-2")
        .map(|(_, _, body)| {
            body["messages"].as_array().unwrap().last().unwrap()["content"].to_string()
        })
        .collect();
    assert_eq!(asked.len(), 1, "{asked:?}");
    assert!(asked[0].contains("hello"), "{asked:?}");
    let (status, body) = post(go_on.clone(), None, &admin).await;
    assert_eq!(status, StatusCode::CONFLICT, "a complete reply: {body}");

    // A stopped one is written anew.
    let (status, _, body) = server
        .request(
            "PATCH",
            &format!("/api/ai/conversations/{id}"),
            Some(json!({"providerId": providers[1], "model": "slow"})),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let (status, body) = post(
        format!("/api/ai/conversations/{id}/messages"),
        Some(json!({"text": "tell me a story"})),
        &admin,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    ai_until(&server, &admin, &id, "its first words", |m| {
        m["content"].to_string().contains("Once")
    })
    .await;
    let (status, body) = post(go_on.clone(), None, &admin).await;
    assert_eq!(status, StatusCode::CONFLICT, "still written: {body}");
    let (status, body) = post(format!("/api/ai/conversations/{id}/stop"), None, &admin).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    ai_until(&server, &admin, &id, "stopped", |m| {
        m["status"] == "stopped"
    })
    .await;
    let (status, body) = post(go_on, None, &admin).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["message"]["content"], json!([]), "{body}");
    let done = ai_finished(&server, &admin, &id).await;
    let reply = done["messages"].as_array().unwrap().last().unwrap().clone();
    assert_eq!(ai_text(&reply), "Once upon a time", "{reply}");
}

/// The viewer beside the chat: media on the web comes through the server
/// from public places only; a PDF sent in the chat opens inline, sandboxed.
#[tokio::test]
async fn ai_viewer_opens_media_from_public_places_and_chat_pdfs_inline() {
    let server = TestServer::start().await;
    server
        .create_user("admin", ADMIN_PASSWORD, Role::Admin)
        .await;
    server.create_user("alice", USER_PASSWORD, Role::User).await;
    let admin = server.login("admin", ADMIN_PASSWORD).await;
    let alice = server.login("alice", USER_PASSWORD).await;
    let alice_id = server.user_id("alice").await;
    install_ai_agent_app(&server, &admin, Some(alice_id)).await;

    let (status, _, _) = server
        .request(
            "GET",
            "/api/ai/view?url=https%3A%2F%2Fexample.com%2Fa.png",
            None,
            HeaderMap::new(),
        )
        .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let (status, _, _) = server
        .request("GET", "/api/ai/view", None, alice.headers())
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    for (url, says) in [
        ("http://127.0.0.1:9/a.png", "private network"),
        ("http://localhost/a.pdf", "private network"),
        ("http://10.1.2.3/clip.mp4", "private network"),
        ("ftp://example.com/a.png", ""),
    ] {
        let path = format!(
            "/api/ai/view?url={}",
            url.replace(':', "%3A").replace('/', "%2F")
        );
        let (status, _, body) = server.request("GET", &path, None, alice.headers()).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{url}: {body}");
        assert!(
            body["error"]["message"]
                .as_str()
                .unwrap_or("")
                .contains(says),
            "{url}: {body}"
        );
    }

    let (status, body) = server
        .request_raw(
            "POST",
            "/api/ai/files?name=scan.pdf",
            b"%PDF-1.7\nx".to_vec(),
            "application/pdf",
            alice.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::CREATED);
    let file: Value = serde_json::from_slice(&body).unwrap();
    let (status, headers, _) = server
        .request(
            "GET",
            &format!("/api/ai/files/{}", file["id"].as_str().unwrap()),
            None,
            alice.headers(),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let header = |name: header::HeaderName| {
        headers
            .get(name)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_string()
    };
    assert_eq!(header(header::CONTENT_TYPE), "application/pdf");
    assert!(header(header::CONTENT_DISPOSITION).starts_with("inline;"));
    assert!(header(header::CONTENT_SECURITY_POLICY).contains("sandbox"));
    assert_eq!(header(header::X_CONTENT_TYPE_OPTIONS), "nosniff");
}

#[tokio::test]
async fn ai_panel_shows_html_files_walled_off_and_checks_documents_and_pages() {
    let server = TestServer::start().await;
    server
        .create_user("admin", ADMIN_PASSWORD, Role::Admin)
        .await;
    server.create_user("alice", USER_PASSWORD, Role::User).await;
    server.create_user("bob", USER_PASSWORD, Role::User).await;
    let admin = server.login("admin", ADMIN_PASSWORD).await;
    let alice = server.login("alice", USER_PASSWORD).await;
    let bob = server.login("bob", USER_PASSWORD).await;
    let alice_id = server.user_id("alice").await;
    install_ai_agent_app(&server, &admin, Some(alice_id)).await;

    // An HTML file in Alice's files shows as a page under the artifacts'
    // policy: scripts in an opaque origin, no RAST API.
    let (status, _) = server
        .request_raw(
            "POST",
            "/api/files/upload?dir=%2F&name=demo.html",
            b"<!doctype html><h1>Hi</h1><script>1</script>".to_vec(),
            "application/octet-stream",
            alice.headers_with_csrf(),
        )
        .await;
    assert!(status.is_success(), "{status}");
    let (status, headers, _) = server
        .request(
            "GET",
            "/api/ai/view/html?path=%2Fdemo.html",
            None,
            alice.headers(),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let header = |headers: &HeaderMap, name: header::HeaderName| {
        headers
            .get(name)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_string()
    };
    assert_eq!(
        header(&headers, header::CONTENT_TYPE),
        "text/html; charset=utf-8"
    );
    let policy = header(&headers, header::CONTENT_SECURITY_POLICY);
    assert!(policy.starts_with("sandbox allow-scripts"), "{policy}");
    assert!(!policy.contains("allow-same-origin"), "{policy}");
    assert!(policy.contains("frame-ancestors 'self'"), "{policy}");
    // Only .html, for those with RAST AI.
    let (status, _, _) = server
        .request(
            "GET",
            "/api/ai/view/html?path=%2Fnotes.txt",
            None,
            alice.headers(),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status, _, _) = server
        .request(
            "GET",
            "/api/ai/view/html?path=%2Fdemo.html",
            None,
            bob.headers(),
        )
        .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "Bob has no RAST AI");
    let (status, _, _) = server
        .request(
            "GET",
            "/api/ai/view/html?path=%2Fdemo.html",
            None,
            HeaderMap::new(),
        )
        .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    // Documents: only the kinds LibreOffice opens, with their contents.
    for (name, bytes, says) in [
        ("notes.txt", b"hello".to_vec(), "Word, spreadsheet, slides"),
        (
            "plan.docx",
            b"<html>not a document</html>".to_vec(),
            "no .docx document inside",
        ),
    ] {
        let (status, body) = server
            .request_raw(
                "POST",
                &format!("/api/ai/view/convert?name={name}"),
                bytes,
                "application/octet-stream",
                alice.headers_with_csrf(),
            )
            .await;
        let body: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
        assert_eq!(status, StatusCode::BAD_REQUEST, "{name}: {body}");
        assert!(
            body["error"]["message"]
                .as_str()
                .unwrap_or("")
                .contains(says),
            "{name}: {body}"
        );
    }
    let (status, _) = server
        .request_raw(
            "POST",
            "/api/ai/view/convert?name=plan.docx",
            b"PK\x03\x04".to_vec(),
            "application/octet-stream",
            alice.headers(),
        )
        .await;
    assert_eq!(
        status,
        StatusCode::FORBIDDEN,
        "a change needs the CSRF token"
    );
    // Converted pages are named by their hash, and kept per account.
    for id in ["../../etc/passwd", "abc", &"A".repeat(64), &"a".repeat(64)] {
        let (status, _, _) = server
            .request(
                "GET",
                &format!("/api/ai/view/converted/{}", id.replace('/', "%2F")),
                None,
                alice.headers(),
            )
            .await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{id}");
    }

    // A page's details: public addresses only.
    let (status, _, _) = server
        .request(
            "GET",
            "/api/ai/view/page?url=https%3A%2F%2Fexample.com%2F",
            None,
            HeaderMap::new(),
        )
        .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    for url in [
        "http://127.0.0.1:9/",
        "http://localhost/",
        "http://192.168.1.1/admin",
    ] {
        let path = format!(
            "/api/ai/view/page?url={}",
            url.replace(':', "%3A").replace('/', "%2F")
        );
        let (status, _, body) = server.request("GET", &path, None, alice.headers()).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{url}: {body}");
        assert!(
            body["error"]["message"]
                .as_str()
                .unwrap_or("")
                .contains("private network"),
            "{url}: {body}"
        );
    }
    // Text and documents from the web: `as` names the kind.
    let (status, _, _) = server
        .request(
            "GET",
            "/api/ai/view?url=https%3A%2F%2Fexample.com%2Fa.md&as=music",
            None,
            alice.headers(),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
}

async fn install_ai_agent_app(server: &TestServer, admin: &Session, user_id: Option<i64>) {
    if let Some(user_id) = user_id {
        let (status, _, body) = server
            .request(
                "PUT",
                &format!("/api/users/{user_id}/access-rules"),
                Some(json!({"folderRules": [], "appRules": [{"appId": "agent", "rule": "allow"}]})),
                admin.headers_with_csrf(),
            )
            .await;
        assert_eq!(status, StatusCode::OK, "grant RAST AI app: {body}");
    }
    let (status, _, body) = server
        .request(
            "POST",
            "/api/packages/apps/agent/install",
            None,
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "install RAST AI app: {body}");
}

/// The admin overview tells the settings page how each plan signs in and
/// what to show about it, and keyed kinds (including `qwen` and `moonshot`,
/// whose plan counterparts are `qwen-plan` and `kimi-plan`) sign in not at
/// all.
#[tokio::test]
async fn ai_plan_kinds_say_how_they_sign_in() {
    let server = TestServer::start().await;
    server
        .create_user("admin", ADMIN_PASSWORD, Role::Admin)
        .await;
    let admin = server.login("admin", ADMIN_PASSWORD).await;
    install_ai_agent_app(&server, &admin, None).await;
    let (status, _, body) = server
        .request("GET", "/api/ai/admin/overview", None, admin.headers())
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let kinds = body["kinds"].as_array().expect("kinds");
    assert_eq!(
        kinds.iter().filter(|kind| kind["signsIn"] == true).count(),
        AI_PLAN_KINDS.len(),
        "the signing-in kinds are the nine plans: {kinds:?}"
    );
    for (id, flow, label, site) in AI_PLAN_KINDS {
        let kind = ai_kind(kinds, id);
        assert_eq!(kind["group"], "plan", "{kind}");
        assert_eq!(kind["signsIn"], true, "{kind}");
        assert_eq!(kind["signInFlow"], flow, "{kind}");
        assert_eq!(kind["label"], label, "{kind}");
        assert_eq!(kind["site"], site, "{kind}");
        assert!(
            kind["risk"].as_str().is_some_and(|risk| !risk.is_empty()),
            "a plan says what it risks: {kind}"
        );
        if flow == "browser" {
            assert!(
                kind["callbackHint"]
                    .as_str()
                    .is_some_and(|hint| !hint.is_empty()),
                "a browser flow says what to paste back: {kind}"
            );
        } else {
            assert_eq!(
                kind["callbackHint"], "",
                "a device flow pastes nothing: {kind}"
            );
        }
    }
    for id in ["openai", "qwen", "moonshot", "custom", "ollama"] {
        let kind = ai_kind(kinds, id);
        assert_eq!(kind["signsIn"], false, "{kind}");
        assert_eq!(kind["signInFlow"], "", "{kind}");
        assert_eq!(kind["site"], "", "{kind}");
        assert_eq!(kind["callbackHint"], "", "{kind}");
        assert_eq!(kind["risk"], "", "{kind}");
    }
}

/// Starting a browser-flow plan builds the provider's page offline: PKCE
/// S256, the state echoed, and the loopback address the person pastes back.
#[tokio::test]
async fn ai_plan_sign_in_builds_every_browser_page() {
    set_plan_oauth_clients();
    let server = TestServer::start().await;
    server
        .create_user("admin", ADMIN_PASSWORD, Role::Admin)
        .await;
    server.create_user("alice", USER_PASSWORD, Role::User).await;
    let admin = server.login("admin", ADMIN_PASSWORD).await;
    let alice = server.login("alice", USER_PASSWORD).await;
    let admin_id = server.user_id("admin").await;
    let alice_id = server.user_id("alice").await;
    install_ai_agent_app(&server, &admin, Some(alice_id)).await;
    let start = "/api/ai/providers/sign-in";

    // Administrators only.
    let (status, _, _) = server
        .request(
            "POST",
            start,
            Some(json!({"kind": "claude"})),
            alice.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    // Keyed and unknown kinds do not sign in.
    for kind in ["openai", "qwen", "moonshot", "custom", "", "nonsense"] {
        let (status, _, body) = server
            .request(
                "POST",
                start,
                Some(json!({"kind": kind})),
                admin.headers_with_csrf(),
            )
            .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "kind {kind:?}: {body}");
    }

    for (kind, host, label, site, pkce) in AI_BROWSER_PLANS {
        let (status, _, body) = server
            .request(
                "POST",
                start,
                Some(json!({"kind": kind})),
                admin.headers_with_csrf(),
            )
            .await;
        assert_eq!(status, StatusCode::OK, "kind {kind}: {body}");
        assert_eq!(body["flow"], "browser", "kind {kind}: {body}");
        assert_eq!(body["label"], label, "kind {kind}: {body}");
        assert_eq!(body["site"], site, "kind {kind}: {body}");
        assert!(
            body["callbackHint"]
                .as_str()
                .is_some_and(|hint| !hint.is_empty()),
            "kind {kind}: {body}"
        );
        assert!(
            body["risk"].as_str().is_some_and(|risk| !risk.is_empty()),
            "kind {kind}: {body}"
        );
        let url = body["url"]
            .as_str()
            .unwrap_or_else(|| panic!("kind {kind}: no url: {body}"));
        assert!(
            url.starts_with(host),
            "kind {kind} signs in on {host}: {url}"
        );
        if pkce {
            assert!(url.contains("response_type=code"), "kind {kind}: {url}");
            assert!(url.contains("code_challenge="), "kind {kind}: {url}");
            assert!(
                url.contains("code_challenge_method=S256"),
                "kind {kind}: {url}"
            );
        }
        let state = body["state"]
            .as_str()
            .unwrap_or_else(|| panic!("kind {kind}: no state: {body}"));
        assert!(
            url.contains(&format!("state={state}")),
            "kind {kind}: {url}"
        );
        assert_loopback_redirect(
            body["redirectUri"]
                .as_str()
                .unwrap_or_else(|| panic!("kind {kind}: no redirectUri: {body}")),
        );
    }

    // Signing in again to a provider: it must exist and be of that kind.
    let (status, _, body) = server
        .request(
            "POST",
            start,
            Some(json!({"kind": "codex", "providerId": "no-such-provider"})),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body}");
    seed_plan_provider(&server, "claude-row", "claude", admin_id).await;
    let (status, _, body) = server
        .request(
            "POST",
            start,
            Some(json!({"kind": "codex", "providerId": "claude-row"})),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    let (status, _, body) = server
        .request(
            "POST",
            start,
            Some(json!({"kind": "claude", "providerId": "claude-row"})),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(
        status,
        StatusCode::OK,
        "signing in again to a Claude provider: {body}"
    );
    assert_eq!(body["flow"], "browser", "{body}");

    // The device kinds are routed (they get past the kind check to the
    // provider lookup) but are not started here: their `start` asks the
    // provider for a code, which would be a network request.
    for plan in AI_PLAN_KINDS {
        if plan.1 != "device" {
            continue;
        }
        let (status, _, body) = server
            .request(
                "POST",
                start,
                Some(json!({"kind": plan.0, "providerId": "no-such-provider"})),
                admin.headers_with_csrf(),
            )
            .await;
        assert_eq!(status, StatusCode::NOT_FOUND, "kind {}: {body}", plan.0);
    }
}

/// Answering a sign-in: only administrators, only the account that started
/// it, only once, and only with an address that carries its code.
#[tokio::test]
async fn ai_plan_sign_in_is_answered_once_by_its_owner() {
    let server = TestServer::start().await;
    server
        .create_user("admin", ADMIN_PASSWORD, Role::Admin)
        .await;
    server
        .create_user("admin2", ADMIN_PASSWORD, Role::Admin)
        .await;
    server.create_user("alice", USER_PASSWORD, Role::User).await;
    let admin = server.login("admin", ADMIN_PASSWORD).await;
    let admin2 = server.login("admin2", ADMIN_PASSWORD).await;
    let alice = server.login("alice", USER_PASSWORD).await;
    let admin_id = server.user_id("admin").await;
    let alice_id = server.user_id("alice").await;
    install_ai_agent_app(&server, &admin, Some(alice_id)).await;
    let (finish, poll) = (
        "/api/ai/providers/sign-in/finish",
        "/api/ai/providers/sign-in/poll",
    );

    // A Claude sign-in, started but not answered (offline: it is the page).
    let (status, _, body) = server
        .request(
            "POST",
            "/api/ai/providers/sign-in",
            Some(json!({"kind": "claude"})),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let state = body["state"].as_str().unwrap().to_string();
    let redirect = body["redirectUri"].as_str().unwrap().to_string();
    let callback = format!("{redirect}?code=test-code&state={state}");

    // Only administrators answer or poll a sign-in.
    let (status, _, body) = server
        .request(
            "POST",
            finish,
            Some(json!({"callback": callback})),
            alice.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
    let (status, _, body) = server
        .request(
            "POST",
            poll,
            Some(json!({"state": state})),
            alice.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");

    // A browser sign-in is not polled, and an unknown state names nothing.
    let (status, _, body) = server
        .request(
            "POST",
            poll,
            Some(json!({"state": state})),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    let (status, _, body) = server
        .request(
            "POST",
            poll,
            Some(json!({"state": "not-a-state"})),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");

    // Another administrator cannot answer it, and trying does not use it up.
    let (status, _, body) = server
        .request(
            "POST",
            finish,
            Some(json!({"callback": callback})),
            admin2.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");

    // Addresses without a code, refusals and states that name no sign-in are
    // refused before the provider is asked anything.
    for bad in [
        "https://claude.ai/".to_string(),
        format!("{redirect}?error=access_denied&state={state}"),
        format!("{redirect}?code=test-code&state=not-a-state"),
        format!("{redirect}?state={state}"),
        "a-code-without-a-state#".to_string(),
    ] {
        let (status, _, body) = server
            .request(
                "POST",
                finish,
                Some(json!({"callback": bad})),
                admin.headers_with_csrf(),
            )
            .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{bad}: {body}");
    }
    let (status, _, body) = server
        .request(
            "POST",
            finish,
            Some(json!({"callback": "x".repeat(8193)})),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "a giant paste: {body}");

    // The answer is used once. Finishing for real would trade the code over
    // the network, which tests must not do, so the used-up state is reached
    // directly: pasting that address again names nothing.
    let used = rast_ai_agent::signin::take_pending(&state, admin_id).expect("the started sign-in");
    assert_eq!(used.plan, rast_ai_agent::signin::Plan::Claude);
    let (status, _, body) = server
        .request(
            "POST",
            finish,
            Some(json!({"callback": callback})),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
}

/// Signing out forgets a plan's tokens and owner, keeping the provider and
/// its models; only administrators do it, and only for plans.
#[tokio::test]
async fn ai_plan_sign_out_forgets_the_tokens() {
    let server = TestServer::start().await;
    server
        .create_user("admin", ADMIN_PASSWORD, Role::Admin)
        .await;
    server
        .create_user("admin2", ADMIN_PASSWORD, Role::Admin)
        .await;
    server.create_user("alice", USER_PASSWORD, Role::User).await;
    let admin = server.login("admin", ADMIN_PASSWORD).await;
    let admin2 = server.login("admin2", ADMIN_PASSWORD).await;
    let alice = server.login("alice", USER_PASSWORD).await;
    let admin_id = server.user_id("admin").await;
    let alice_id = server.user_id("alice").await;
    install_ai_agent_app(&server, &admin, Some(alice_id)).await;
    seed_plan_provider(&server, "plan1", "codex", admin_id).await;
    let (status, _, body) = server
        .request(
            "POST",
            "/api/ai/providers",
            Some(json!({"kind": "openai", "name": "Keyed", "apiKey": "sk-test-1234", "models": ["gpt-4o"]})),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let keyed_id = body["provider"]["id"].as_str().unwrap().to_string();

    // Only administrators, only existing providers, only plans.
    let (status, _, _) = server
        .request(
            "POST",
            "/api/ai/providers/plan1/sign-out",
            None,
            alice.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, _, body) = server
        .request(
            "POST",
            "/api/ai/providers/no-such-provider/sign-out",
            None,
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body}");
    let (status, _, body) = server
        .request(
            "POST",
            &format!("/api/ai/providers/{keyed_id}/sign-out"),
            None,
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    assert_eq!(body["error"]["code"], "bad_request", "{body}");

    // Before: it is a signed-in provider its owner may chat with.
    let (_, _, body) = server
        .request("GET", "/api/ai/options", None, admin.headers())
        .await;
    assert!(
        body["providers"]
            .as_array()
            .unwrap()
            .iter()
            .any(|p| p["id"] == "plan1"),
        "{body}"
    );
    let (_, _, body) = server
        .request("GET", "/api/ai/admin/overview", None, admin.headers())
        .await;
    let signed_in = body["providers"]
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["id"] == "plan1")
        .unwrap()["signedIn"]
        .clone();
    assert_eq!(signed_in["email"], "admin@example.com", "{signed_in}");
    assert_eq!(signed_in["plan"], "plus", "{signed_in}");

    let (status, _, body) = server
        .request(
            "POST",
            "/api/ai/providers/plan1/sign-out",
            None,
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let provider = &body["provider"];
    assert_eq!(provider["id"], "plan1", "{body}");
    assert_eq!(provider["signsIn"], true, "{body}");
    assert_eq!(provider["signedIn"], Value::Null, "{body}");
    assert_eq!(provider["ownerId"], Value::Null, "{body}");
    assert_eq!(provider["models"], json!(["plan-model"]), "{body}");
    assert!(!body.to_string().contains("secret-token"), "{body}");

    // The tokens are gone and so is the owner; in the database too.
    let sign_in: String = sqlx::query_scalar("SELECT sign_in FROM ai_providers WHERE id = 'plan1'")
        .fetch_one(&server.agent.db)
        .await
        .unwrap();
    assert_eq!(sign_in, "");
    let owner: Option<i64> =
        sqlx::query_scalar("SELECT owner_id FROM ai_providers WHERE id = 'plan1'")
            .fetch_one(&server.agent.db)
            .await
            .unwrap();
    assert_eq!(owner, None);
    let audited: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM audit_logs WHERE action = 'ai.provider.sign_out' AND object_id = 'plan1'",
    )
    .fetch_one(&server.state.db)
    .await
    .unwrap();
    assert_eq!(audited, 1, "signing out is in the activity log");

    // Nobody may chat with it until someone signs in again (its new owner).
    for session in [&admin, &admin2, &alice] {
        let (status, _, body) = server
            .request("GET", "/api/ai/options", None, session.headers())
            .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert!(
            !body["providers"]
                .as_array()
                .unwrap()
                .iter()
                .any(|p| p["id"] == "plan1"),
            "{body}"
        );
    }
}

/// Importing the server's own Claude Code login: administrators only, a
/// provider to sign in again must be a Claude one, and a missing login says
/// so. This machine may have a real Claude Code login: importing it would
/// spend that person's tokens and call Anthropic, so the test only checks
/// the paths that fail before that file is read.
#[tokio::test]
async fn ai_claude_code_import_is_administrators_only_and_validated() {
    let server = TestServer::start().await;
    server
        .create_user("admin", ADMIN_PASSWORD, Role::Admin)
        .await;
    server.create_user("alice", USER_PASSWORD, Role::User).await;
    let admin = server.login("admin", ADMIN_PASSWORD).await;
    let alice = server.login("alice", USER_PASSWORD).await;
    let alice_id = server.user_id("alice").await;
    install_ai_agent_app(&server, &admin, Some(alice_id)).await;
    let import = "/api/ai/providers/import/claude-code";

    // Administrators only.
    let (status, _, _) = server
        .request("POST", import, Some(json!({})), alice.headers_with_csrf())
        .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    // Unknown provider: 404; a provider of another kind: 400.
    let (status, _, body) = server
        .request(
            "POST",
            import,
            Some(json!({"providerId": "no-such-provider"})),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body}");
    let (status, _, body) = server
        .request(
            "POST",
            "/api/ai/providers",
            Some(json!({"kind": "openai", "name": "Keyed", "apiKey": "sk-test-1234", "models": ["gpt-4o"]})),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let keyed_id = body["provider"]["id"].as_str().unwrap().to_string();
    let (status, _, body) = server
        .request(
            "POST",
            import,
            Some(json!({"providerId": keyed_id})),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    // A name that is too long is refused before the login file is read.
    let (status, _, body) = server
        .request(
            "POST",
            import,
            Some(json!({"name": "x".repeat(rast_ai_agent::MAX_NAME + 1)})),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");

    match claude_code_login_on_host() {
        // No login on this machine: the import says so and adds nothing.
        None => {
            let (status, _, body) = server
                .request("POST", import, Some(json!({})), admin.headers_with_csrf())
                .await;
            assert_eq!(
                status,
                StatusCode::BAD_REQUEST,
                "no Claude Code login on this machine: {body}"
            );
            assert_eq!(body["error"]["code"], "bad_request", "{body}");
            let providers: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM ai_providers")
                .fetch_one(&server.agent.db)
                .await
                .unwrap();
            assert_eq!(providers, 1, "only the keyed provider was added");
        }
        // A real login is on this machine: do not spend it.
        Some(path) => eprintln!("not importing {path:?}: a real Claude Code login exists"),
    }
}

/// A Package Center app for the tests: a Python server on its socket that
/// says what it was asked and asks the host API back.
const DEMO_APP_SERVER: &str = r#"#!/usr/bin/python3
import http.client, http.server, json, os, socket, socketserver, sys

class Host(http.client.HTTPConnection):
    def __init__(self):
        super().__init__("rast-host")
    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX)
        self.sock.connect(os.environ["RAST_HOST_SOCKET"])

def host(method, path, body=None, token=None):
    conn = Host()
    headers = {"Authorization": "Bearer " + (token or os.environ["RAST_APP_TOKEN"])}
    data = None
    if body is not None:
        data = json.dumps(body).encode()
        headers["Content-Type"] = "application/json"
    conn.request(method, path, body=data, headers=headers)
    response = conn.getresponse()
    text = response.read().decode()
    try:
        return response.status, (json.loads(text) if text else None)
    except ValueError:
        return response.status, text

class Handler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    def log_message(self, *args):
        pass
    def answer(self, value, status=200):
        body = json.dumps(value).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Set-Cookie", "app=1")
        self.end_headers()
        self.wfile.write(body)
    def do_GET(self):
        try:
            self.get()
        except Exception:
            import traceback
            self.answer({"crash": traceback.format_exc()}, 500)
    def get(self):
        if self.path == "/api/demo/exit":
            self.answer({"bye": True})
            self.wfile.flush()
            os._exit(3)
        user = json.loads(self.headers.get("X-Rast-User", "null"))
        info = host("GET", "/v1/info")
        users = host("GET", "/v1/users")
        access = host("GET", "/v1/users/%d/apps/files" % user["id"])
        sent = host("POST", "/v1/events", {"kind": "demo.ping", "scope": {"to": "user", "userId": user["id"]}, "data": {"n": 1}})
        foreign = host("POST", "/v1/events", {"kind": "files.changed", "scope": {"to": "all"}})
        audit = host("POST", "/v1/audit", {"action": "demo.visit", "userId": user["id"], "username": user["username"], "detail": "hello"})
        wrong = host("GET", "/v1/info", token="nope")
        self.answer({
            "path": self.path,
            "user": user,
            "token": self.headers.get("X-Rast-Token") == os.environ["RAST_APP_TOKEN"],
            "cookie": self.headers.get("Cookie"),
            "madeUp": self.headers.get("X-Rast-Admin"),
            "ip": self.headers.get("X-Rast-Client-Ip"),
            "info": info,
            "users": users,
            "access": access,
            "sent": sent,
            "foreign": foreign[0],
            "audit": audit[0],
            "wrongToken": wrong[0],
            "pid": os.getpid(),
        })
    def do_POST(self):
        length = int(self.headers.get("Content-Length", "0"))
        self.answer({"echo": json.loads(self.rfile.read(length))}, 201)

class Server(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
    daemon_threads = True

path = os.environ["RAST_APP_SOCKET"]
server = Server(path, Handler)
os.chmod(path, 0o600)
server.serve_forever()
"#;

#[tokio::test]
async fn package_center_apps_run_behind_rast() {
    use std::os::unix::fs::PermissionsExt;
    let server = TestServer::start().await;
    server
        .create_user("admin", ADMIN_PASSWORD, Role::Admin)
        .await;
    server.create_user("alice", USER_PASSWORD, Role::User).await;
    let admin = server.login("admin", ADMIN_PASSWORD).await;
    let alice = server.login("alice", USER_PASSWORD).await;

    // Installed as Package Center would: files in place, a version recorded
    // and made the default.
    let root = server
        .state
        .config
        .packages_dir()
        .join("runtimes/demo-app/1.0.0");
    std::fs::create_dir_all(root.join("bin")).unwrap();
    std::fs::create_dir_all(root.join("ui")).unwrap();
    std::fs::write(root.join("bin/server"), DEMO_APP_SERVER).unwrap();
    std::fs::set_permissions(
        root.join("bin/server"),
        std::fs::Permissions::from_mode(0o755),
    )
    .unwrap();
    std::fs::write(root.join("ui/app.js"), "export default { mount() {} };\n").unwrap();
    std::fs::write(root.join("ui/app.css"), ".app-demo {}\n").unwrap();
    let manifest: rast::packages::manifest::Manifest = serde_json::from_value(json!({
        "schemaVersion": 1, "kind": "rast-package", "id": "demo-app", "type": "app",
        "name": "Demo", "description": "A test app",
        "publisher": {"id": "rast", "name": "RAST"},
        "version": "1.0.0", "revision": 1,
        "app": {
            "id": "demo",
            "window": {"entry": "ui/app.js", "styles": ["ui/app.css"], "sdk": 1},
            "server": {"executable": "bin/server", "hostApi": 1, "apiPrefix": "/api/demo", "eventPrefix": "demo."}
        },
        "artifacts": [{
            "target": "linux-x86_64", "url": "https://example.com/demo.tar.gz", "sha256": "a".repeat(64),
            "size": 1, "format": "tar.gz", "provenance": {"kind": "built", "source": "https://example.com"}
        }]
    }))
    .unwrap();
    rast::packages::store::record_install(
        &server.state.db,
        rast::packages::store::NewVersion {
            manifest: &manifest,
            source: "official",
            source_repo: None,
            target: "linux-x86_64",
            artifact_url: "https://example.com/demo.tar.gz",
            release_tag: None,
            install_path: &root.display().to_string(),
            size_bytes: 1,
            check_output: "",
            installed_by: "admin",
            artifact_sha256: &"a".repeat(64),
            installed_at: None,
        },
    )
    .await
    .unwrap();
    rast::packages::store::set_default(&server.state.db, "demo-app", Some("1.0.0"))
        .await
        .unwrap();
    server.state.apps.sync(&server.state).await;

    // Its API answers through RAST, saying who asks.
    let (status, headers, body) = server
        .request("GET", "/api/demo/hello?x=1", None, admin.headers())
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["path"], "/api/demo/hello?x=1");
    assert_eq!(body["user"]["username"], "admin");
    assert_eq!(body["user"]["admin"], true);
    assert_eq!(body["token"], true);
    assert_eq!(
        body["cookie"],
        Value::Null,
        "the session cookie stays with RAST"
    );
    assert!(
        headers.get(header::SET_COOKIE).is_none(),
        "an app sets no cookies"
    );
    assert_eq!(body["info"][1]["appId"], "demo");
    assert_eq!(body["info"][1]["hostApi"], 1);
    let names: Vec<&str> = body["users"][1]["users"]
        .as_array()
        .unwrap()
        .iter()
        .map(|u| u["username"].as_str().unwrap())
        .collect();
    assert_eq!(names, vec!["admin", "alice"]);
    assert_eq!(body["access"][1]["allowed"], true);
    assert_eq!(body["sent"][0], 200);
    assert_eq!(body["foreign"], 400, "events of its own kinds only");
    assert_eq!(body["audit"], 200);
    assert_eq!(body["wrongToken"], 401);
    let first_pid = body["pid"].as_i64().unwrap();
    let (_, _, logs) = server
        .request("GET", "/api/logs?action=demo.visit", None, admin.headers())
        .await;
    assert!(logs.to_string().contains("demo.visit"), "{logs}");

    // Bodies go through; changes need RAST's CSRF token like any other.
    let (status, _, body) = server
        .request(
            "POST",
            "/api/demo/echo",
            Some(json!({"hello": "app"})),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    assert_eq!(body["echo"]["hello"], "app");
    let (status, _, _) = server
        .request("POST", "/api/demo/echo", Some(json!({})), admin.headers())
        .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "CSRF");
    let (status, _, _) = server
        .request("GET", "/api/demo/hello", None, HeaderMap::new())
        .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    // An app RAST has no access rules for is for administrators.
    let (status, _, _) = server
        .request("GET", "/api/demo/hello", None, alice.headers())
        .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (_, _, listed) = server
        .request("GET", "/api/appfiles", None, alice.headers())
        .await;
    assert_eq!(listed["apps"], json!([]));

    // Its window, for the desktop.
    let (_, _, listed) = server
        .request("GET", "/api/appfiles", None, admin.headers())
        .await;
    let window = &listed["apps"][0];
    assert_eq!(window["appId"], "demo");
    assert_eq!(window["entry"], "/api/appfiles/demo/1.0.0/1/ui/app.js");
    assert_eq!(window["styles"][0], "/api/appfiles/demo/1.0.0/1/ui/app.css");
    assert_eq!(window["server"]["state"], "running");
    let (status, headers, body) = server
        .request(
            "GET",
            "/api/appfiles/demo/1.0.0/1/ui/app.js",
            None,
            admin.headers(),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert!(body.as_str().unwrap().contains("export default"));
    assert!(headers[header::CONTENT_TYPE]
        .to_str()
        .unwrap()
        .starts_with("text/javascript"));
    assert!(headers[header::CACHE_CONTROL]
        .to_str()
        .unwrap()
        .contains("immutable"));
    for path in [
        "/api/appfiles/demo/1.0.0/1/bin/server",
        "/api/appfiles/demo/1.0.0/1/ui/../bin/server",
        "/api/appfiles/demo/0.9.0/1/ui/app.js",
        "/api/appfiles/demo/1.0.0/1/ui/missing.js",
    ] {
        let (status, _, _) = server.request("GET", path, None, admin.headers()).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{path}");
    }

    // A server that stops is started again.
    let (status, _, _) = server
        .request("GET", "/api/demo/exit", None, admin.headers())
        .await;
    assert_eq!(status, StatusCode::OK);
    let mut again = Value::Null;
    for _ in 0..60 {
        tokio::time::sleep(std::time::Duration::from_millis(250)).await;
        let (status, _, body) = server
            .request("GET", "/api/demo/hello", None, admin.headers())
            .await;
        if status == StatusCode::OK {
            again = body;
            break;
        }
    }
    assert!(
        again["pid"].as_i64().is_some_and(|pid| pid != first_pid),
        "{again}"
    );
    assert_eq!(server.state.apps.get("demo").unwrap().status().restarts, 1);

    // Removed: stopped, its paths are RAST's again.
    rast::packages::store::set_default(&server.state.db, "demo-app", None)
        .await
        .unwrap();
    server.state.apps.sync(&server.state).await;
    let (status, _, _) = server
        .request("GET", "/api/demo/hello", None, admin.headers())
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let pid = again["pid"].as_i64().unwrap();
    assert!(
        !std::path::Path::new(&format!("/proc/{pid}")).exists(),
        "the server process ended"
    );
}

/// RAST AI from its Package Center app package: the real `rast-ai-agent`
/// program behind RAST. It takes the RAST AI data RAST kept once (chats, the
/// provider with its key sealed again with the app's own key, chat files),
/// then answers `/api/ai/*` with its own database, asking RAST's host API
/// for accounts and File Station.
#[tokio::test]
// App packages install on Linux servers (their checks run only there).
#[cfg_attr(not(target_os = "linux"), ignore = "app packages run on Linux servers")]
async fn ai_agent_runs_from_its_package() {
    use std::os::unix::fs::PermissionsExt;
    let server = TestServer::start_old_built_in().await;
    server
        .create_user("admin", ADMIN_PASSWORD, Role::Admin)
        .await;
    server.create_user("alice", USER_PASSWORD, Role::User).await;
    let admin = server.login("admin", ADMIN_PASSWORD).await;
    let alice = server.login("alice", USER_PASSWORD).await;
    let alice_id = server.user_id("alice").await;
    install_ai_agent_app(&server, &admin, Some(alice_id)).await;
    // Next prompts come after a reply ends: the chat compared below would
    // differ by when they were written.
    suggestions_off(&server, &admin).await;
    let (status, _, body) = server
        .request(
            "PUT",
            &format!("/api/users/{alice_id}/access-rules"),
            Some(json!({"folderRules": [], "appRules": [
                {"appId": "agent", "rule": "allow"}, {"appId": "files", "rule": "allow"}
            ]})),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");

    // Built in: a provider with a key, a chat with a file.
    let (addr, log) = fake_provider();
    let base_url = format!("http://{addr}/v1");
    let (status, _, body) = server
        .request(
            "POST",
            "/api/ai/providers",
            Some(
                json!({"kind": "custom", "name": "Local", "baseUrl": base_url,
                        "apiKey": "sk-test-secret-1234", "models": ["fake-1", "tools"]}),
            ),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let provider_id = body["provider"]["id"].as_str().unwrap().to_string();
    let (status, _, body) = server
        .request(
            "POST",
            "/api/ai/conversations",
            Some(json!({"providerId": provider_id, "model": "fake-1"})),
            alice.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let chat = body["conversation"]["id"].as_str().unwrap().to_string();
    let (status, body) = server
        .request_raw(
            "POST",
            "/api/ai/files?name=notes.txt",
            b"buy milk".to_vec(),
            "text/plain",
            alice.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::CREATED);
    let file: Value = serde_json::from_slice(&body).unwrap();
    let (status, _, body) = server
        .request(
            "POST",
            &format!("/api/ai/conversations/{chat}/messages"),
            Some(json!({"text": "hello", "files": [file["id"]]})),
            alice.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let before = ai_finished(&server, &alice, &chat).await;
    assert_eq!(before["messages"][1]["status"], "done", "{before}");

    // The package: RAST AI's server program, installed and the default.
    let root = server
        .state
        .config
        .packages_dir()
        .join("runtimes/ai-agent/1.0.0");
    std::fs::create_dir_all(root.join("bin")).unwrap();
    std::fs::create_dir_all(root.join("ui")).unwrap();
    std::fs::copy(
        env!("CARGO_BIN_EXE_rast-ai-agent"),
        root.join("bin/rast-ai-agent"),
    )
    .unwrap();
    std::fs::set_permissions(
        root.join("bin/rast-ai-agent"),
        std::fs::Permissions::from_mode(0o755),
    )
    .unwrap();
    std::fs::write(root.join("ui/app.js"), "export default { mount() {} };\n").unwrap();
    let manifest: rast::packages::manifest::Manifest = serde_json::from_value(json!({
        "schemaVersion": 1, "kind": "rast-package", "id": "ai-agent", "type": "app",
        "name": "RAST AI", "description": "Chat with AI models",
        "publisher": {"id": "rast", "name": "RAST"},
        "version": "1.0.0", "revision": 1,
        "app": {
            "id": "agent",
            "window": {"entry": "ui/app.js", "sdk": 1},
            "server": {"executable": "bin/rast-ai-agent", "hostApi": 1, "apiPrefix": "/api/ai", "eventPrefix": "ai."}
        },
        "artifacts": [{
            "target": "linux-x86_64", "url": "https://example.com/ai-agent.tar.gz", "sha256": "a".repeat(64),
            "size": 1, "format": "tar.gz", "provenance": {"kind": "built", "source": "https://example.com"}
        }]
    }))
    .unwrap();
    rast::packages::store::record_install(
        &server.state.db,
        rast::packages::store::NewVersion {
            manifest: &manifest,
            source: "official",
            source_repo: None,
            target: "linux-x86_64",
            artifact_url: "https://example.com/ai-agent.tar.gz",
            release_tag: None,
            install_path: &root.display().to_string(),
            size_bytes: 1,
            check_output: "",
            installed_by: "admin",
            artifact_sha256: &"a".repeat(64),
            installed_at: None,
        },
    )
    .await
    .unwrap();
    rast::packages::store::set_default(&server.state.db, "ai-agent", Some("1.0.0"))
        .await
        .unwrap();
    server.state.apps.sync(&server.state).await;

    // App Center shows the package on RAST AI app's tile.
    let (status, _, body) = server
        .request("GET", "/api/packages", None, admin.headers())
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let listed = body["packages"]
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["id"] == "ai-agent")
        .expect("the package is listed");
    assert_eq!(listed["appId"], "agent", "{listed}");
    assert_eq!(listed["packageType"], "app", "{listed}");

    // The chat came along, answered by the app now.
    let (status, _, body) = server
        .request(
            "GET",
            &format!("/api/ai/conversations/{chat}"),
            None,
            alice.headers(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["messages"], before["messages"]);
    let app = server.state.apps.get("agent").expect("the app runs");
    assert_eq!(app.status().state, "running");
    let data = app.data_dir();
    assert!(data.join("agent.db").is_file());
    assert!(data.join("secret.key").is_file());
    assert!(
        data.join(format!(
            "ai-files/{alice_id}/{}",
            file["id"].as_str().unwrap()
        ))
        .is_file(),
        "chat files are copied"
    );
    let handed: Option<String> =
        sqlx::query_scalar("SELECT value FROM settings WHERE key = 'apps.agent.handedOverAt'")
            .fetch_optional(&server.state.db)
            .await
            .unwrap();
    assert!(handed.is_some(), "RAST knows its data was taken");

    // Its file can still be read; a new reply reaches the provider with the
    // key the app sealed again.
    let (status, _, _) = server
        .request(
            "GET",
            &format!("/api/ai/files/{}", file["id"].as_str().unwrap()),
            None,
            alice.headers(),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let requests_before = log.lock().unwrap().len();
    let reply = ai_say(&server, &alice, &chat, "and again").await;
    assert_eq!(reply["status"], "done", "{reply}");
    assert!(ai_text(&reply).contains("Ahoy"), "{reply}");
    {
        let requests = log.lock().unwrap();
        assert!(requests.len() > requests_before);
        assert_eq!(requests.last().unwrap().1, "Bearer sk-test-secret-1234");
    }

    // Accounts come from RAST: the admin list names the chat's owner.
    let (status, _, body) = server
        .request("GET", "/api/ai/admin/conversations", None, admin.headers())
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["items"][0]["owner"], "alice", "{body}");
    let (status, _, body) = server
        .request(
            "GET",
            "/api/ai/admin/conversations?q=ali",
            None,
            admin.headers(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["items"].as_array().unwrap().len(), 1, "{body}");

    // File tools act through File Station as the account.
    std::fs::write(server.state.storage.home_dir("alice").join("plan.txt"), "x").unwrap();
    let (status, _, body) = server
        .request(
            "POST",
            "/api/ai/conversations",
            Some(json!({"providerId": provider_id, "model": "tools"})),
            alice.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let tools_chat = body["conversation"]["id"].as_str().unwrap().to_string();
    let reply = ai_say(&server, &alice, &tools_chat, "list please").await;
    assert_eq!(reply["status"], "waiting", "{reply}");
    let (status, _, body) = server
        .request(
            "POST",
            &format!("/api/ai/conversations/{tools_chat}/tools/call_0_list_files"),
            Some(json!({"decision": "allow", "always": false})),
            alice.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let done = ai_finished(&server, &alice, &tools_chat).await;
    let reply = done["messages"].as_array().unwrap().last().unwrap().clone();
    assert!(reply.to_string().contains("plan.txt"), "{reply}");

    // Nobody else reaches the app's server: RAST's sign-in comes first.
    let (status, _, _) = server
        .request("GET", "/api/ai/options", None, Default::default())
        .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    server.state.apps.stop_all().await;
}

#[tokio::test]
async fn ai_memory_is_kept_between_chats_and_forgotten() {
    let server = TestServer::start().await;
    server
        .create_user("admin", ADMIN_PASSWORD, Role::Admin)
        .await;
    server.create_user("alice", USER_PASSWORD, Role::User).await;
    server.create_user("bob", USER_PASSWORD, Role::User).await;
    let admin = server.login("admin", ADMIN_PASSWORD).await;
    let alice = server.login("alice", USER_PASSWORD).await;
    let bob = server.login("bob", USER_PASSWORD).await;
    for name in ["alice", "bob"] {
        let id = server.user_id(name).await;
        let (status, _, body) = server
            .request(
                "PUT",
                &format!("/api/users/{id}/access-rules"),
                Some(json!({"folderRules": [], "appRules": [{"appId": "agent", "rule": "allow"}]})),
                admin.headers_with_csrf(),
            )
            .await;
        assert_eq!(status, StatusCode::OK, "{body}");
    }
    install_ai_agent_app(&server, &admin, None).await;
    suggestions_off(&server, &admin).await;
    let (addr, log) = fake_provider();
    let (status, _, body) = server
        .request(
            "POST",
            "/api/ai/providers",
            Some(json!({
                "kind": "custom",
                "name": "Local",
                "baseUrl": format!("http://{addr}/v1"),
                "apiKey": "sk-test-secret-1234",
                "models": ["tools"],
            })),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let provider_id = body["provider"]["id"].as_str().unwrap().to_string();
    let new_chat = |session: &Session| {
        let headers = session.headers_with_csrf();
        let server = &server;
        let provider_id = provider_id.clone();
        async move {
            let (status, _, body) = server
                .request(
                    "POST",
                    "/api/ai/conversations",
                    Some(json!({"providerId": provider_id, "model": "tools"})),
                    headers,
                )
                .await;
            assert_eq!(status, StatusCode::OK, "{body}");
            body["conversation"]["id"].as_str().unwrap().to_string()
        }
    };
    let memory = |session: &Session| {
        let headers = session.headers();
        let server = &server;
        async move {
            let (status, _, body) = server.request("GET", "/api/ai/memory", None, headers).await;
            assert_eq!(status, StatusCode::OK, "{body}");
            body
        }
    };
    let last_system = || {
        let requests = log.lock().unwrap();
        let (_, _, sent) = requests.last().unwrap();
        sent["messages"][0]["content"]
            .as_str()
            .unwrap_or("")
            .to_string()
    };

    // Empty, both on; Alice adds one herself.
    let view = memory(&alice).await;
    assert_eq!(view["remember"], true);
    assert_eq!(view["searchChats"], true);
    assert_eq!(view["items"], json!([]));
    assert_eq!(view["maxChars"], 6000);
    let (status, _, body) = server
        .request(
            "POST",
            "/api/ai/memory",
            Some(json!({"kind": "about", "content": "  Prefers   short answers "})),
            alice.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let mine = body["memory"]["id"].as_i64().unwrap();
    assert_eq!(body["memory"]["content"], "Prefers short answers");
    let (status, _, _) = server
        .request(
            "POST",
            "/api/ai/memory",
            Some(json!({"kind": "about", "content": "prefers short answers"})),
            alice.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::CONFLICT, "the same memory twice");
    let (status, _, _) = server
        .request(
            "POST",
            "/api/ai/memory",
            Some(json!({"kind": "note", "content": "x".repeat(601)})),
            alice.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "one memory stays short");

    // The model saves one in a chat, without asking.
    let first = new_chat(&alice).await;
    let reply = ai_say(&server, &alice, &first, "remember that I deploy to lufria").await;
    let calls = ai_tools(&reply);
    assert_eq!(calls.len(), 1, "{reply}");
    assert_eq!(calls[0]["name"], "memory");
    assert_eq!(calls[0]["status"], "done", "{reply}");
    assert!(calls[0]["output"]
        .as_str()
        .unwrap()
        .starts_with("Saved as #"));
    assert!(
        last_system().contains("Prefers short answers"),
        "the chat's own prompt"
    );
    let view = memory(&alice).await;
    let items = view["items"].as_array().unwrap();
    assert_eq!(items.len(), 2, "{view}");
    assert_eq!(items[1]["kind"], "note");
    assert_eq!(items[1]["conversationId"], first.as_str());
    let saved = items[1]["id"].as_i64().unwrap();

    // The next chat starts with both, by kind and with their ids, and finds
    // the first chat.
    let second = new_chat(&alice).await;
    let reply = ai_say(
        &server,
        &alice,
        &second,
        "what did we do in an earlier chat",
    )
    .await;
    let system = last_system();
    assert!(system.contains("# Memory"), "{system}");
    assert!(
        system.contains(&format!("## About alice\n- #{mine} Prefers short answers")),
        "{system}"
    );
    assert!(
        system.contains(&format!(
            "## Notes\n- #{saved} Deploys sites to lufria.tech"
        )),
        "{system}"
    );
    let calls = ai_tools(&reply);
    assert_eq!(calls[0]["name"], "search_chats");
    assert_eq!(calls[0]["status"], "done", "{reply}");
    let found = calls[0]["output"].as_str().unwrap();
    assert!(found.contains(&format!("id {first}")), "{found}");
    // Every word, in any case: the reply that saved it.
    assert!(found.contains("- You ("), "{found}");
    assert!(found.contains("Deploys sites to lufria.tech"), "{found}");
    assert!(
        !found.contains(&format!("id {second}")),
        "the chat that searches stays out"
    );

    // Bob's memory and chats are his own.
    assert_eq!(memory(&bob).await["items"], json!([]));
    let (status, _, _) = server
        .request(
            "PUT",
            &format!("/api/ai/memory/{saved}"),
            Some(json!({"content": "taken over"})),
            bob.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let bobs = new_chat(&bob).await;
    let reply = ai_say(&server, &bob, &bobs, "anything in an earlier chat").await;
    let found = ai_tools(&reply)[0]["output"].as_str().unwrap().to_string();
    assert!(
        found.starts_with("Their earlier chats have nothing"),
        "{found}"
    );
    assert!(!last_system().contains("Prefers short answers"));

    // Alice changes one, turns memory off (the tools and the notes go),
    // then forgets everything.
    let (status, _, body) = server
        .request(
            "PUT",
            &format!("/api/ai/memory/{saved}"),
            Some(json!({"content": "Deploys sites to lufria.tech with Studio", "kind": "note"})),
            alice.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(
        body["memory"]["content"],
        "Deploys sites to lufria.tech with Studio"
    );
    let (status, _, body) = server
        .request(
            "PUT",
            "/api/ai/memory/settings",
            Some(json!({"remember": false, "searchChats": false})),
            alice.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body, json!({"remember": false, "searchChats": false}));
    ai_say(&server, &alice, &second, "hello").await;
    let sent = log.lock().unwrap().last().unwrap().2.clone();
    let offered: Vec<&str> = sent["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|t| t["function"]["name"].as_str())
        .collect();
    assert!(
        !offered
            .iter()
            .any(|t| ["memory", "search_chats", "read_chat"].contains(t)),
        "{offered:?}"
    );
    assert!(!last_system().contains("# Memory"));
    let (status, _, body) = server
        .request("DELETE", "/api/ai/memory", None, alice.headers_with_csrf())
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["forgotten"], 2);
    assert_eq!(memory(&alice).await["items"], json!([]));
}

// ------------------------------------------------------------------ GitHub

/// What the stand-in GitHub was asked: method, path, Authorization, body.
type GithubLog = std::sync::Arc<std::sync::Mutex<Vec<(String, String, String, Value)>>>;

const GITHUB_SHA: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const GITHUB_COMMIT: &str = "cccccccccccccccccccccccccccccccccccccccc";

/// A stand-in for github.com and its API: a device sign-in approved on
/// the second poll, a user `octo`, a repository octo/hello with an
/// archive, and the Git Data API a commit takes.
fn fake_github() -> (SocketAddr, GithubLog) {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind fake GitHub");
    let addr = listener.local_addr().expect("address");
    let log: GithubLog = Default::default();
    let requests = log.clone();
    let polls = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let requests = requests.clone();
            let polls = polls.clone();
            std::thread::spawn(move || serve_github(stream, addr, &requests, &polls));
        }
    });
    (addr, log)
}

fn github_archive() -> Vec<u8> {
    let mut builder = tar::Builder::new(flate2::write::GzEncoder::new(
        Vec::new(),
        flate2::Compression::fast(),
    ));
    for (path, data) in [
        ("octo-hello-aaaaaaa/README.md", &b"hello from octo\n"[..]),
        ("octo-hello-aaaaaaa/src/main.rs", &b"fn main() {}\n"[..]),
    ] {
        let mut header = tar::Header::new_gnu();
        header.set_size(data.len() as u64);
        header.set_mode(0o644);
        header.set_entry_type(tar::EntryType::Regular);
        builder.append_data(&mut header, path, data).unwrap();
    }
    builder.into_inner().unwrap().finish().unwrap()
}

fn serve_github(
    mut stream: std::net::TcpStream,
    addr: SocketAddr,
    log: &GithubLog,
    polls: &std::sync::atomic::AtomicUsize,
) {
    use std::io::{BufRead, BufReader, Read, Write};
    let mut reader = BufReader::new(stream.try_clone().expect("clone"));
    let mut line = String::new();
    if reader.read_line(&mut line).unwrap_or(0) == 0 {
        return;
    }
    let mut parts = line.split_whitespace();
    let method = parts.next().unwrap_or("").to_string();
    let path = parts.next().unwrap_or("").to_string();
    let (mut auth, mut length) = (String::new(), 0usize);
    loop {
        let mut header = String::new();
        if reader.read_line(&mut header).unwrap_or(0) == 0 {
            return;
        }
        let header = header.trim_end();
        if header.is_empty() {
            break;
        }
        let lower = header.to_ascii_lowercase();
        if let Some(value) = lower.strip_prefix("content-length:") {
            length = value.trim().parse().unwrap_or(0);
        }
        if lower.starts_with("authorization:") {
            auth = header["authorization:".len()..].trim().to_string();
        }
    }
    let mut raw = vec![0u8; length];
    let _ = reader.read_exact(&mut raw);
    let text = String::from_utf8_lossy(&raw).to_string();
    let body: Value = serde_json::from_slice(&raw).unwrap_or_else(|_| json!(text));
    log.lock()
        .unwrap()
        .push((method.clone(), path.clone(), auth.clone(), body));
    let signed_in = auth == "Bearer gho_fake";
    let (status, kind, extra, out): (u16, &str, String, Vec<u8>) = match (method.as_str(), path.as_str()) {
        ("POST", "/login/device/code") => (200, "application/json", String::new(), json!({
            "device_code": "dev-1", "user_code": "WXYZ-1234",
            "verification_uri": format!("http://{addr}/login/device"), "interval": 1, "expires_in": 900,
        }).to_string().into_bytes()),
        ("POST", "/login/oauth/access_token") => {
            let answer = if polls.fetch_add(1, std::sync::atomic::Ordering::SeqCst) == 0 {
                json!({"error": "authorization_pending"})
            } else {
                json!({"access_token": "gho_fake", "token_type": "bearer", "scope": "repo,read:org,workflow"})
            };
            (200, "application/json", String::new(), answer.to_string().into_bytes())
        }
        (_, _) if !signed_in && !path.starts_with("/archive") => (401, "application/json", String::new(), json!({"message": "Bad credentials"}).to_string().into_bytes()),
        ("GET", "/user") => (200, "application/json", "X-OAuth-Scopes: repo, read:org, workflow\r\n".into(), json!({
            "id": 42, "login": "octo", "name": "Octo Cat", "avatar_url": "https://avatars.example/42", "url": "https://api/x",
        }).to_string().into_bytes()),
        ("GET", "/user/repos?per_page=1") => (200, "application/json", format!("Link: <http://{addr}/user/repos?per_page=1&page=2>; rel=\"next\"\r\n"), json!([
            {"full_name": "octo/hello", "html_url": "https://github.example/octo/hello", "issues_url": "https://api/issues", "node_id": "R_1"}
        ]).to_string().into_bytes()),
        ("POST", "/repos/octo/hello/issues") => (201, "application/json", String::new(), json!({"number": 7, "html_url": "https://github.example/octo/hello/issues/7"}).to_string().into_bytes()),
        ("GET", "/repos/octo/hello") => (200, "application/json", String::new(), json!({"default_branch": "main"}).to_string().into_bytes()),
        ("GET", "/repos/octo/hello/commits/main") => (200, "text/plain", String::new(), GITHUB_SHA.as_bytes().to_vec()),
        ("GET", p) if p == format!("/repos/octo/hello/tarball/{GITHUB_SHA}") => (302, "text/plain", format!("Location: http://{addr}/archive/octo-hello.tgz\r\n"), Vec::new()),
        ("GET", "/archive/octo-hello.tgz") => (200, "application/gzip", String::new(), github_archive()),
        ("GET", "/repos/octo/hello/git/ref/heads/fix") => (404, "application/json", String::new(), json!({"message": "Not Found"}).to_string().into_bytes()),
        ("GET", p) if p == format!("/repos/octo/hello/git/commits/{GITHUB_SHA}") => (200, "application/json", String::new(), json!({"sha": GITHUB_SHA, "tree": {"sha": "tree0"}}).to_string().into_bytes()),
        ("GET", "/repos/octo/hello/git/trees/tree0?recursive=1") => (200, "application/json", String::new(), json!({"tree": [{"path": "README.md", "mode": "100644"}]}).to_string().into_bytes()),
        ("POST", "/repos/octo/hello/git/blobs") => (201, "application/json", String::new(), json!({"sha": "blob1"}).to_string().into_bytes()),
        ("POST", "/repos/octo/hello/git/trees") => (201, "application/json", String::new(), json!({"sha": "tree1"}).to_string().into_bytes()),
        ("POST", "/repos/octo/hello/git/commits") => (201, "application/json", String::new(), json!({"sha": GITHUB_COMMIT, "html_url": "https://github.example/octo/hello/commit/ccc"}).to_string().into_bytes()),
        ("POST", "/repos/octo/hello/git/refs") => (201, "application/json", String::new(), json!({"ref": "refs/heads/fix"}).to_string().into_bytes()),
        _ => (404, "application/json", String::new(), json!({"message": "Not Found"}).to_string().into_bytes()),
    };
    let head = format!(
        "HTTP/1.1 {status} X\r\nContent-Type: {kind}\r\nContent-Length: {}\r\n{extra}Connection: close\r\n\r\n",
        out.len()
    );
    let _ = stream.write_all(head.as_bytes());
    let _ = stream.write_all(&out);
}

/// Each account connects its own GitHub (device flow, with the server's
/// OAuth App), the agent works on GitHub as them (reading the API, changing
/// things, copying a repository into their files, committing files to a
/// new branch), and disconnecting takes it all away.
#[tokio::test]
async fn ai_github_is_each_accounts_own() {
    let server = TestServer::start().await;
    server
        .create_user("admin", ADMIN_PASSWORD, Role::Admin)
        .await;
    server.create_user("alice", USER_PASSWORD, Role::User).await;
    let admin = server.login("admin", ADMIN_PASSWORD).await;
    let alice = server.login("alice", USER_PASSWORD).await;
    let alice_id = server.user_id("alice").await;
    install_ai_agent_app(&server, &admin, Some(alice_id)).await;
    suggestions_off(&server, &admin).await;
    let (github, github_log) = fake_github();
    // This server's GitHub is the stand-in (as for a GitHub Enterprise
    // Server: both addresses in the settings).
    for (key, value) in [
        ("github.webUrl", format!("http://{github}")),
        ("github.apiUrl", format!("http://{github}")),
    ] {
        sqlx::query("INSERT INTO settings (key, value, updated_at) VALUES (?, ?, 0)")
            .bind(key)
            .bind(value)
            .execute(&server.agent.db)
            .await
            .expect("setting");
    }

    // Not set up yet: everyone sees it so; connecting waits for the app.
    let (status, _, body) = server
        .request("GET", "/api/ai/github", None, alice.headers())
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["configured"], false);
    assert_eq!(body["connection"], Value::Null);
    let (status, _, body) = server
        .request(
            "POST",
            "/api/ai/github/connect",
            Some(json!({})),
            alice.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");

    // Only administrators enter the Client ID; only they see it.
    let (status, _, _) = server
        .request(
            "PUT",
            "/api/ai/github/client-id",
            Some(json!({"clientId": "Ov23liTest"})),
            alice.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, _, _) = server
        .request(
            "PUT",
            "/api/ai/github/client-id",
            Some(json!({"clientId": "no spaces"})),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status, _, body) = server
        .request(
            "PUT",
            "/api/ai/github/client-id",
            Some(json!({"clientId": "Ov23liTest"})),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["configured"], true);
    assert_eq!(body["clientId"], "Ov23liTest");
    let (_, _, body) = server
        .request("GET", "/api/ai/github", None, alice.headers())
        .await;
    assert_eq!(body["configured"], true);
    assert_eq!(
        body["clientId"],
        Value::Null,
        "the Client ID is the administrators' business"
    );

    // Alice signs in with a code; the window polls until GitHub approves.
    let (status, _, started) = server
        .request(
            "POST",
            "/api/ai/github/connect",
            Some(json!({})),
            alice.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{started}");
    assert_eq!(started["userCode"], "WXYZ-1234");
    let sign_in = started["state"].as_str().unwrap().to_string();
    let poll = || {
        let headers = alice.headers_with_csrf();
        let server = &server;
        let sign_in = sign_in.clone();
        async move {
            server
                .request(
                    "POST",
                    "/api/ai/github/connect/poll",
                    Some(json!({"state": sign_in})),
                    headers,
                )
                .await
        }
    };
    let (status, _, body) = poll().await;
    assert_eq!(
        (status, body["status"].clone()),
        (StatusCode::OK, json!("waiting")),
        "sooner than GitHub's interval: not asked"
    );
    let mut connected = Value::Null;
    for _ in 0..6 {
        tokio::time::sleep(std::time::Duration::from_millis(1100)).await;
        let (status, _, body) = poll().await;
        assert_eq!(status, StatusCode::OK, "{body}");
        if body["status"] == "connected" {
            connected = body;
            break;
        }
    }
    let connection = &connected["github"]["connection"];
    assert_eq!(connection["login"], "octo", "{connected}");
    assert_eq!(connection["name"], "Octo Cat");
    assert_eq!(connection["email"], "42+octo@users.noreply.github.com");
    assert_eq!(connection["scopes"], "repo, read:org, workflow");
    let token_polls = github_log
        .lock()
        .unwrap()
        .iter()
        .filter(|(_, path, ..)| path == "/login/oauth/access_token")
        .count();
    assert_eq!(token_polls, 2, "one pending answer, then the token");
    let (status, _, _) = server
        .request(
            "POST",
            "/api/ai/github/connect/poll",
            Some(json!({"state": sign_in})),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(
        status,
        StatusCode::BAD_REQUEST,
        "another account's sign-in is not theirs to finish"
    );
    let (_, _, body) = server
        .request("GET", "/api/ai/github", None, admin.headers())
        .await;
    assert_eq!(
        body["connection"],
        Value::Null,
        "the administrator has their own (none)"
    );

    // Alice's chats: the GitHub tools, and who she is there.
    let (addr, log) = fake_provider();
    let (status, _, body) = server
        .request(
            "POST",
            "/api/ai/providers",
            Some(json!({"kind": "custom", "name": "Local", "baseUrl": format!("http://{addr}/v1"), "apiKey": "sk-test-secret-1234", "models": ["tools"]})),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let provider_id = body["provider"]["id"].as_str().unwrap().to_string();
    let (status, _, body) = server
        .request(
            "POST",
            "/api/ai/conversations",
            Some(json!({"providerId": provider_id, "model": "tools"})),
            alice.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let chat = body["conversation"]["id"].as_str().unwrap().to_string();
    let alice_session = &alice;
    let allow = |call: &str| {
        let headers = alice.headers_with_csrf();
        let server = &server;
        let path = format!("/api/ai/conversations/{chat}/tools/{call}");
        let chat = chat.clone();
        async move {
            let (status, _, body) = server
                .request("POST", &path, Some(json!({"decision": "allow"})), headers)
                .await;
            assert_eq!(status, StatusCode::OK, "{body}");
            let body = ai_finished(server, alice_session, &chat).await;
            body["messages"]
                .as_array()
                .unwrap()
                .last()
                .cloned()
                .unwrap()
        }
    };
    let offered = |log: &FakeLog| -> Vec<String> {
        let requests = log.lock().unwrap();
        let (_, _, sent) = requests.last().unwrap();
        sent["tools"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|t| t["function"]["name"].as_str().map(str::to_string))
            .collect()
    };

    let reply = ai_say(&server, &alice, &chat, "show my github repos").await;
    assert_eq!(
        reply["status"], "waiting",
        "reading GitHub asks first: {reply}"
    );
    let tools = offered(&log);
    for tool in ["github", "github_change", "github_clone", "github_commit"] {
        assert!(tools.iter().any(|t| t == tool), "{tool} offered: {tools:?}");
    }
    {
        let requests = log.lock().unwrap();
        let system = requests.last().unwrap().2["messages"][0]["content"]
            .as_str()
            .unwrap_or("")
            .to_string();
        assert!(system.contains("@octo (Octo Cat)"), "{system}");
    }
    let reply = allow("call_0_github").await;
    let output = ai_tools(&reply)[0]["output"]
        .as_str()
        .unwrap_or("")
        .to_string();
    assert!(
        output.starts_with(&format!(
            "HTTP 200 · next page: http://{github}/user/repos?per_page=1&page=2"
        )),
        "{output}"
    );
    assert!(
        output.contains("octo/hello") && output.contains("html_url"),
        "{output}"
    );
    assert!(
        !output.contains("issues_url") && !output.contains("node_id"),
        "address fields left out: {output}"
    );

    let reply = ai_say(&server, &alice, &chat, "please open an issue").await;
    assert_eq!(reply["status"], "waiting", "{reply}");
    let reply = allow("call_0_github_change").await;
    assert!(
        ai_tools(&reply)[0]["output"]
            .as_str()
            .unwrap()
            .starts_with("HTTP 201"),
        "{reply}"
    );

    let reply = ai_say(&server, &alice, &chat, "copy the repo").await;
    assert_eq!(reply["status"], "waiting", "{reply}");
    let reply = allow("call_0_github_clone").await;
    let output = ai_tools(&reply)[0]["output"]
        .as_str()
        .unwrap_or("")
        .to_string();
    assert!(
        output.starts_with("Copied octo/hello at main (aaaaaaa) into /GitHub/hello: 2 files"),
        "{output}"
    );

    let reply = ai_say(&server, &alice, &chat, "commit the fix").await;
    assert_eq!(reply["status"], "waiting", "{reply}");
    let reply = allow("call_0_github_commit").await;
    let output = ai_tools(&reply)[0]["output"]
        .as_str()
        .unwrap_or("")
        .to_string();
    assert!(
        output.starts_with("Committed 1 changed and 0 removed files to fix of octo/hello: ccccccc"),
        "{output}"
    );
    assert!(output.contains("fix is a new branch from main"), "{output}");
    {
        let requests = github_log.lock().unwrap();
        let blob = requests
            .iter()
            .find(|(m, p, ..)| m == "POST" && p == "/repos/octo/hello/git/blobs")
            .expect("a blob");
        use base64::Engine as _;
        let content = base64::engine::general_purpose::STANDARD
            .decode(blob.3["content"].as_str().unwrap())
            .unwrap();
        assert_eq!(
            content, b"hello from octo\n",
            "the copy's file went into the commit"
        );
        let made = requests
            .iter()
            .find(|(m, p, ..)| m == "POST" && p == "/repos/octo/hello/git/refs")
            .expect("the new branch");
        assert_eq!(
            made.3,
            json!({"ref": "refs/heads/fix", "sha": GITHUB_COMMIT})
        );
        let commit = requests
            .iter()
            .find(|(m, p, ..)| m == "POST" && p == "/repos/octo/hello/git/commits")
            .expect("the commit");
        assert_eq!(commit.3["parents"], json!([GITHUB_SHA]));
        assert!(
            requests
                .iter()
                .filter(|(_, p, ..)| !p.starts_with("/login") && !p.starts_with("/archive"))
                .all(|(_, _, auth, _)| auth == "Bearer gho_fake"),
            "every API call as Alice"
        );
        assert!(
            requests
                .iter()
                .filter(|(_, p, ..)| p.starts_with("/archive"))
                .all(|(_, _, auth, _)| auth.is_empty()),
            "the archive's address gets no token"
        );
    }

    // Disconnected: the tools and the prompt's GitHub go with it.
    let (status, _, body) = server
        .request("DELETE", "/api/ai/github", None, alice.headers_with_csrf())
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["connection"], Value::Null);
    let _ = ai_say(&server, &alice, &chat, "hello again").await;
    assert!(
        !offered(&log).iter().any(|t| t.starts_with("github")),
        "no GitHub tools once disconnected"
    );
}

// ------------------------------------------------------------ group spaces

/// A group whose shared workspace is on has a space in RAST AI: its chats
/// are every member's (listed, opened, written in, heard live), a reply
/// runs as the member who asked and only they answer its requests, its
/// tools work in the group's folder, and the group keeps its own memory.
/// Others (and the group's chats in personal lists) see none of it.
#[tokio::test]
async fn ai_group_space_is_shared_by_its_members() {
    use rast::events::EventScope;
    let server = TestServer::start().await;
    server
        .create_user("admin", ADMIN_PASSWORD, Role::Admin)
        .await;
    for name in ["alice", "bob", "carol"] {
        server.create_user(name, USER_PASSWORD, Role::User).await;
    }
    let admin = server.login("admin", ADMIN_PASSWORD).await;
    let alice = server.login("alice", USER_PASSWORD).await;
    let bob = server.login("bob", USER_PASSWORD).await;
    let carol = server.login("carol", USER_PASSWORD).await;
    let (alice_id, bob_id) = (server.user_id("alice").await, server.user_id("bob").await);
    for name in ["alice", "bob", "carol"] {
        let id = server.user_id(name).await;
        let (status, _, body) = server
            .request(
                "PUT",
                &format!("/api/users/{id}/access-rules"),
                Some(json!({"folderRules": [], "appRules": [{"appId": "agent", "rule": "allow"}]})),
                admin.headers_with_csrf(),
            )
            .await;
        assert_eq!(status, StatusCode::OK, "{body}");
    }
    install_ai_agent_app(&server, &admin, None).await;
    suggestions_off(&server, &admin).await;
    // The group DEVELOPER with its shared workspace on (as RAST 0.9.24
    // keeps it: groups.workspace_share_id, Read & Write for members).
    let (status, _, share) = server
        .request(
            "POST",
            "/api/shares",
            Some(json!({"name": "DEVELOPER"})),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{share}");
    let (status, _, group) = server
        .request(
            "POST",
            "/api/groups",
            Some(json!({"name": "DEVELOPER", "members": [alice_id, bob_id], "folderRules": [{"shareName": "DEVELOPER", "rule": "write"}]})),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{group}");
    let group_id = group["id"].as_i64().unwrap();
    sqlx::raw_sql("ALTER TABLE groups ADD COLUMN workspace_share_id TEXT")
        .execute(&server.state.db)
        .await
        .unwrap();
    sqlx::query("UPDATE groups SET workspace_share_id = ? WHERE id = ?")
        .bind(share["id"].as_str().unwrap())
        .bind(group_id)
        .execute(&server.state.db)
        .await
        .unwrap();

    let (addr, log) = fake_provider();
    let (status, _, body) = server
        .request(
            "POST",
            "/api/ai/providers",
            Some(json!({"kind": "custom", "name": "Local", "baseUrl": format!("http://{addr}/v1"), "apiKey": "sk-test-secret-1234", "models": ["tools"]})),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let provider_id = body["provider"]["id"].as_str().unwrap().to_string();

    // Members see the space; others none.
    let (_, _, body) = server
        .request("GET", "/api/ai/spaces", None, bob.headers())
        .await;
    assert_eq!(
        body["spaces"],
        json!([{"groupId": group_id, "name": "DEVELOPER", "folder": "/shared/DEVELOPER"}])
    );
    let (_, _, body) = server
        .request("GET", "/api/ai/spaces", None, carol.headers())
        .await;
    assert_eq!(body["spaces"], json!([]));
    let (status, _, _) = server
        .request(
            "POST",
            "/api/ai/conversations",
            Some(json!({"providerId": provider_id, "model": "tools", "groupId": group_id})),
            carol.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND, "only members start one");

    // Alice starts the group's chat; Bob lists it in the space, not as his own.
    let (status, _, body) = server
        .request(
            "POST",
            "/api/ai/conversations",
            Some(json!({"providerId": provider_id, "model": "tools", "groupId": group_id})),
            alice.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let chat = body["conversation"]["id"].as_str().unwrap().to_string();
    assert_eq!(body["conversation"]["groupId"], group_id);
    let list = |session: &Session, query: &'static str| {
        let headers = session.headers();
        let server = &server;
        async move {
            let (status, _, body) = server
                .request(
                    "GET",
                    &format!("/api/ai/conversations{query}"),
                    None,
                    headers,
                )
                .await;
            (status, body)
        }
    };
    let (_, body) = list(&bob, "").await;
    assert_eq!(body["items"], json!([]), "a group's chat is not Bob's own");
    let (_, body) = list(&alice, "").await;
    assert_eq!(body["items"], json!([]), "nor Alice's");
    let in_space: &'static str = Box::leak(format!("?groupId={group_id}").into_boxed_str());
    let (_, body) = list(&bob, in_space).await;
    assert_eq!(body["items"][0]["id"], chat.as_str());
    let (status, _) = list(&carol, in_space).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _, _) = server
        .request(
            "GET",
            &format!("/api/ai/conversations/{chat}"),
            None,
            carol.headers(),
        )
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // Bob asks; it waits for him alone; the file lands in the group's folder.
    let mut events = server.state.events.subscribe();
    let reply = ai_say(&server, &bob, &chat, "a relative note").await;
    assert_eq!(reply["status"], "waiting", "{reply}");
    let call = ai_tools(&reply)[0]["id"].as_str().unwrap().to_string();
    let decide = format!("/api/ai/conversations/{chat}/tools/{call}");
    let (status, _, _) = server
        .request(
            "POST",
            &decide,
            Some(json!({"decision": "allow"})),
            alice.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "Bob asked: his to answer");
    let (status, _, body) = server
        .request(
            "POST",
            &decide,
            Some(json!({"decision": "allow"})),
            bob.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let done = ai_finished(&server, &bob, &chat).await;
    let reply = done["messages"].as_array().unwrap().last().unwrap().clone();
    assert_eq!(
        ai_tools(&reply)[0]["output"],
        "Created /shared/DEVELOPER/plan.md (8 B).",
        "{reply}"
    );
    let (status, _, body) = server
        .request(
            "GET",
            "/api/files/text?path=/shared/DEVELOPER/plan.md",
            None,
            alice.headers(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["content"], "Step one");
    {
        let requests = log.lock().unwrap();
        let system = requests.last().unwrap().2["messages"][0]["content"]
            .as_str()
            .unwrap_or("")
            .to_string();
        assert!(
            system.contains("# Group chat") && system.contains("the DEVELOPER group"),
            "{system}"
        );
        assert!(system.contains("from bob"), "{system}");
    }
    let mut heard = Vec::new();
    while let Ok(event) = events.try_recv() {
        if event.kind == "ai.message" {
            heard.push(event.scope.clone());
        }
    }
    assert!(!heard.is_empty());
    for scope in &heard {
        match scope {
            EventScope::Users(ids) => {
                let mut ids = ids.clone();
                ids.sort();
                assert_eq!(ids, vec![alice_id, bob_id], "every member hears it");
            }
            other => panic!("a group chat's event went to {other:?}"),
        }
    }

    // Alice opens it: both senders, the members, hers to write in.
    let (status, _, body) = server
        .request(
            "GET",
            &format!("/api/ai/conversations/{chat}"),
            None,
            alice.headers(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["readOnly"], false);
    assert_eq!(body["space"]["name"], "DEVELOPER");
    assert_eq!(body["members"].as_array().unwrap().len(), 2);
    assert_eq!(body["messages"][0]["userId"], bob_id);

    // The group's memory: saved in its chat, every member's, nobody's own.
    let _ = ai_say(&server, &alice, &chat, "remember that we ship on Fridays").await;
    let memory_of = |session: &Session, query: &'static str| {
        let headers = session.headers();
        let server = &server;
        async move {
            let (status, _, body) = server
                .request("GET", &format!("/api/ai/memory{query}"), None, headers)
                .await;
            (status, body)
        }
    };
    let (status, body) = memory_of(&bob, in_space).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["items"].as_array().unwrap().len(), 1, "{body}");
    let (_, body) = memory_of(&alice, "").await;
    assert_eq!(body["items"], json!([]), "not Alice's own memory");
    let (status, _) = memory_of(&carol, in_space).await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // The agent looks up the group's earlier chats from a group chat; from
    // Bob's own chats it finds his only.
    let start = |group: Option<i64>| {
        let headers = bob.headers_with_csrf();
        let server = &server;
        let provider_id = provider_id.clone();
        async move {
            let mut body = json!({"providerId": provider_id, "model": "tools"});
            if let Some(group) = group {
                body["groupId"] = json!(group);
            }
            let (status, _, body) = server
                .request("POST", "/api/ai/conversations", Some(body), headers)
                .await;
            assert_eq!(status, StatusCode::OK, "{body}");
            body["conversation"]["id"].as_str().unwrap().to_string()
        }
    };
    let second = start(Some(group_id)).await;
    let reply = ai_say(&server, &bob, &second, "what did we do in an earlier chat").await;
    let calls = ai_tools(&reply);
    assert_eq!(calls[0]["name"], "search_chats", "{reply}");
    let found = calls[0]["output"].as_str().unwrap_or_default();
    assert!(found.contains(&format!("id {chat}")), "{found}");
    let own = start(None).await;
    let reply = ai_say(&server, &bob, &own, "what did we do in an earlier chat").await;
    let found = ai_tools(&reply)[0]["output"]
        .as_str()
        .unwrap_or_default()
        .to_string();
    assert!(!found.contains(&format!("id {chat}")), "{found}");

    // What runs without asking is each member's own, for the replies to
    // them: Bob letting file changes run leaves Alice's replies asking.
    let patch = |session: &Session, change: Value| {
        let headers = session.headers_with_csrf();
        let server = &server;
        let chat = chat.clone();
        async move {
            let (status, _, body) = server
                .request(
                    "PATCH",
                    &format!("/api/ai/conversations/{chat}"),
                    Some(change),
                    headers,
                )
                .await;
            assert_eq!(status, StatusCode::OK, "{body}");
            body["conversation"].clone()
        }
    };
    let deny_waiting = |session: &Session, reply: Value| {
        let headers = session.headers_with_csrf();
        let server = &server;
        let chat = chat.clone();
        async move {
            let calls = ai_tools(&reply);
            assert_eq!(reply["status"], "waiting", "{reply}");
            assert_eq!(calls[0]["status"], "pending", "{reply}");
            let call = calls[0]["id"].as_str().unwrap();
            let (status, _, body) = server
                .request(
                    "POST",
                    &format!("/api/ai/conversations/{chat}/tools/{call}"),
                    Some(json!({"decision": "deny"})),
                    headers,
                )
                .await;
            assert_eq!(status, StatusCode::OK, "{body}");
        }
    };
    let changed = patch(&bob, json!({"allowedTools": ["write_file"]})).await;
    assert_eq!(changed["allowedTools"], json!([]), "{changed}");
    assert_eq!(
        changed["memberTools"][bob_id.to_string().as_str()],
        json!(["write_file"]),
        "{changed}"
    );
    let reply = ai_say(&server, &alice, &chat, "a relative note").await;
    deny_waiting(&alice, reply).await;
    let _ = ai_finished(&server, &alice, &chat).await;
    let reply = ai_say(&server, &bob, &chat, "a relative note").await;
    assert_eq!(ai_tools(&reply)[0]["status"], "done", "Bob's own: {reply}");

    // An agent Bob's chat saved, picked for the group's chat, leads Alice's
    // replies with every tool asking, even those she lets run herself.
    let bobs = start(None).await;
    let reply = ai_say(&server, &bob, &bobs, "make an agent for reviews").await;
    let saved: Value =
        serde_json::from_str(ai_tools(&reply)[0]["output"].as_str().unwrap()).unwrap();
    let reviewer = saved["id"].as_str().unwrap().to_string();
    let changed = patch(
        &bob,
        json!({"agentId": reviewer, "providerId": provider_id, "model": "tools"}),
    )
    .await;
    assert_eq!(changed["agentId"], reviewer.as_str());
    patch(&alice, json!({"allowedTools": ["write_file"]})).await;
    let reply = ai_say(&server, &alice, &chat, "a relative note").await;
    deny_waiting(&alice, reply).await;
    let _ = ai_finished(&server, &alice, &chat).await;
    {
        let requests = log.lock().unwrap();
        let system = requests.last().unwrap().2["messages"][0]["content"]
            .as_str()
            .unwrap_or("")
            .to_string();
        assert!(system.starts_with("You review code."), "{system}");
    }
    // Bob's agent keeps his own choice for him; without it, Alice's holds.
    let reply = ai_say(&server, &bob, &chat, "a relative note").await;
    assert_eq!(ai_tools(&reply)[0]["status"], "done", "{reply}");
    patch(
        &alice,
        json!({"agentId": "", "providerId": provider_id, "model": "tools"}),
    )
    .await;
    let reply = ai_say(&server, &alice, &chat, "a relative note").await;
    assert_eq!(
        ai_tools(&reply)[0]["status"],
        "done",
        "Alice's own: {reply}"
    );

    // Whoever started it deletes it (or an administrator), not every member.
    let (status, _, _) = server
        .request(
            "DELETE",
            &format!("/api/ai/conversations/{chat}"),
            None,
            bob.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, _, _) = server
        .request(
            "DELETE",
            &format!("/api/ai/conversations/{chat}"),
            None,
            alice.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
}

#[tokio::test]
async fn rast_ai_makes_skills_and_agents_and_goes_on_when_background_work_ends() {
    let server = TestServer::start().await;
    server
        .create_user("admin", ADMIN_PASSWORD, Role::Admin)
        .await;
    server.create_user("alice", USER_PASSWORD, Role::User).await;
    server.create_user("bob", USER_PASSWORD, Role::User).await;
    let admin = server.login("admin", ADMIN_PASSWORD).await;
    let alice = server.login("alice", USER_PASSWORD).await;
    let bob = server.login("bob", USER_PASSWORD).await;
    for name in ["alice", "bob"] {
        let id = server.user_id(name).await;
        let (status, _, body) = server
            .request(
                "PUT",
                &format!("/api/users/{id}/access-rules"),
                Some(json!({"folderRules": [], "appRules": [{"appId": "agent", "rule": "allow"}]})),
                admin.headers_with_csrf(),
            )
            .await;
        assert_eq!(status, StatusCode::OK, "{body}");
    }
    install_ai_agent_app(&server, &admin, None).await;
    suggestions_off(&server, &admin).await;
    let (addr, log) = fake_provider();
    let (status, _, body) = server
        .request(
            "POST",
            "/api/ai/providers",
            Some(json!({
                "kind": "custom",
                "name": "Local",
                "baseUrl": format!("http://{addr}/v1"),
                "apiKey": "sk-test-secret-1234",
                "models": ["tools", "slow", "tiny-flash"],
            })),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let provider_id = body["provider"]["id"].as_str().unwrap().to_string();
    let new_chat = |session: &Session| {
        let headers = session.headers_with_csrf();
        let server = &server;
        let provider_id = provider_id.clone();
        async move {
            let (status, _, body) = server
                .request(
                    "POST",
                    "/api/ai/conversations",
                    Some(json!({"providerId": provider_id, "model": "tools"})),
                    headers,
                )
                .await;
            assert_eq!(status, StatusCode::OK, "{body}");
            body["conversation"]["id"].as_str().unwrap().to_string()
        }
    };
    let library = |session: &Session| {
        let headers = session.headers();
        let server = &server;
        async move {
            let (status, _, body) = server
                .request("GET", "/api/ai/library", None, headers)
                .await;
            assert_eq!(status, StatusCode::OK, "{body}");
            body
        }
    };
    let last_system = || {
        let requests = log.lock().unwrap();
        let (_, _, sent) = requests.last().unwrap();
        sent["messages"][0]["content"]
            .as_str()
            .unwrap_or("")
            .to_string()
    };

    // The built-in agents are there from the start, for everyone.
    let lib = library(&bob).await;
    let names: Vec<&str> = lib["agents"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|a| a["name"].as_str())
        .collect();
    assert_eq!(names, ["Explorer", "Worker"], "{lib}");
    assert_eq!(lib["agents"][0]["madeBy"], "builtin");
    assert_eq!(lib["agents"][0]["mine"], false);

    // Alice's chat saves a skill, without asking: every account has it.
    let chat = new_chat(&alice).await;
    let reply = ai_say(&server, &alice, &chat, "save a skill for deploys").await;
    let calls = ai_tools(&reply);
    assert_eq!(calls[0]["name"], "manage_skill", "{reply}");
    assert_eq!(calls[0]["status"], "done", "{reply}");
    let saved: Value = serde_json::from_str(calls[0]["output"].as_str().unwrap()).unwrap();
    let skill_id = saved["id"].as_str().unwrap().to_string();
    assert_eq!(saved["command"], "/deploy-site");
    let theirs = library(&bob).await;
    let skill = &theirs["skills"][0];
    assert_eq!(skill["name"], "Deploy site", "{theirs}");
    assert_eq!(skill["madeBy"], "ai");
    assert_eq!(skill["maker"], "alice");
    assert_eq!(skill["mine"], false);
    assert_eq!(library(&alice).await["skills"][0]["mine"], true);
    let (status, _, _) = server
        .request(
            "PUT",
            &format!("/api/ai/skills/{skill_id}"),
            Some(json!({"name": "Mine now", "instructions": "x"})),
            bob.headers_with_csrf(),
        )
        .await;
    assert_eq!(
        status,
        StatusCode::FORBIDDEN,
        "only its maker or an administrator"
    );
    let (status, _, body) = server
        .request(
            "PUT",
            &format!("/api/ai/skills/{skill_id}"),
            Some(json!({"name": "Deploy site", "description": "When a site goes live", "instructions": "1. Build.\n2. Upload.\n3. Check it.", "userInvocable": false})),
            alice.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["skill"]["userInvocable"], false);

    // Bob's chat lists it and reads it when it fits.
    let chat_bob = new_chat(&bob).await;
    let reply = ai_say(&server, &bob, &chat_bob, "use the skill to ship").await;
    let calls = ai_tools(&reply);
    assert_eq!(calls[0]["name"], "skill", "{reply}");
    assert_eq!(calls[0]["status"], "done", "{reply}");
    assert!(
        calls[0]["output"]
            .as_str()
            .unwrap()
            .contains("3. Check it."),
        "{reply}"
    );
    let system = last_system();
    assert!(system.contains("You are RAST AI"), "{system}");
    assert!(
        system.contains("- **Deploy site** (by alice): When a site goes live"),
        "{system}"
    );
    assert!(
        system.contains("- **Explorer** [fast model] (by RAST AI (built in))"),
        "{system}"
    );
    assert!(
        system.contains("give spawn_agent model \"fast\""),
        "{system}"
    );
    assert!(
        system.contains("Long jobs go to a subagent in the background"),
        "{system}"
    );

    // An agent of Alice's, for everyone; Bob may not delete it.
    let reply = ai_say(&server, &alice, &chat, "make an agent for reviews").await;
    let calls = ai_tools(&reply);
    assert_eq!(calls[0]["name"], "manage_agent", "{reply}");
    assert_eq!(calls[0]["status"], "done", "{reply}");
    let saved: Value = serde_json::from_str(calls[0]["output"].as_str().unwrap()).unwrap();
    let agent_id = saved["id"].as_str().unwrap().to_string();
    let (status, _, _) = server
        .request(
            "DELETE",
            &format!("/api/ai/agents/{agent_id}"),
            None,
            bob.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    // A subagent in the background: the chat ends its reply at once and goes
    // on by itself when the subagent is done.
    let reply = ai_say(&server, &alice, &chat, "delegate a look around").await;
    let calls = ai_tools(&reply);
    assert_eq!(calls[0]["name"], "spawn_agent", "{reply}");
    assert_eq!(calls[0]["status"], "done", "{reply}");
    let mut went_on = None;
    for _ in 0..300 {
        let body = ai_finished(&server, &alice, &chat).await;
        let messages = body["messages"].as_array().unwrap().clone();
        if let Some(at) = messages
            .iter()
            .position(|m| m["content"][0]["notice"] == true)
        {
            if messages.len() > at + 1 && messages.last().unwrap()["status"] == "done" {
                went_on = Some((messages[at].clone(), messages.last().unwrap().clone()));
                break;
            }
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    let (notice, answer) = went_on.expect("the chat went on with the subagent's news");
    let text = notice["content"][0]["text"].as_str().unwrap();
    assert!(text.starts_with("<background-update>"), "{text}");
    assert!(text.contains("Subagent \"Scout\""), "{text}");
    assert!(text.contains("Once upon a time"), "{text}");
    assert_eq!(answer["role"], "assistant");
    // Its subagent ran as Explorer: reading tools only.
    let requests = log.lock().unwrap().clone();
    let child = requests
        .iter()
        .find(|(_, _, sent)| sent["model"] == "slow")
        .expect("the subagent asked the model");
    let offered: Vec<&str> = child.2["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|t| t["function"]["name"].as_str())
        .collect();
    assert!(
        offered.contains(&"read_file") && !offered.contains(&"write_file"),
        "{offered:?}"
    );
    // The next reply's instructions list the new agent.
    assert!(requests
        .iter()
        .any(|(_, _, sent)| sent["messages"][0]["content"]
            .as_str()
            .unwrap_or("")
            .contains("- **Reviewer** (by alice): Reviews code changes")));
    assert!(child.2["messages"][0]["content"]
        .as_str()
        .unwrap()
        .starts_with("You are Explorer"));

    // Explorer and Worker are RAST AI's own: an account's chat saves no
    // agent by their names, and one saved before (as 1.17.3 let it) is
    // passed over, so an administrator's chat hands its work to the built-in.
    let reply = ai_say(&server, &alice, &chat, "make a worker").await;
    let calls = ai_tools(&reply);
    assert_eq!(calls[0]["name"], "manage_agent", "{reply}");
    assert_eq!(calls[0]["status"], "error", "{reply}");
    assert!(
        calls[0]["error"]
            .as_str()
            .unwrap_or("")
            .contains("Explorer and Worker are RAST AI's own agents"),
        "{reply}"
    );
    let alice_id = server.user_id("alice").await;
    sqlx::query(
        "INSERT INTO ai_agents (id, name, description, system_prompt, skills, tools, enabled,
                                made_by, created_by, created_at, updated_at)
         VALUES ('old-worker', 'Worker', 'Long jobs', 'MARKER-WORKER', '[]', NULL, 1, 'ai', ?, 1, 1)",
    )
    .bind(alice_id)
    .execute(&server.agent.db)
    .await
    .unwrap();
    let admin_chat = new_chat(&admin).await;
    let reply = ai_say(&server, &admin, &admin_chat, "hand it to worker").await;
    let calls = ai_tools(&reply);
    assert_eq!(calls[0]["name"], "spawn_agent", "{reply}");
    assert_eq!(calls[0]["status"], "done", "{reply}");
    {
        let requests = log.lock().unwrap();
        let prompts: Vec<&str> = requests
            .iter()
            .map(|(_, _, sent)| sent["messages"][0]["content"].as_str().unwrap_or(""))
            .collect();
        assert!(prompts.iter().any(|p| p.starts_with("You are Worker")));
        assert!(!prompts.iter().any(|p| p.contains("MARKER-WORKER")));
    }
    sqlx::query("DELETE FROM ai_agents WHERE id = 'old-worker'")
        .execute(&server.agent.db)
        .await
        .unwrap();

    // Alice's agent works in an administrator's chat with every tool asking
    // first: subagents read without asking only for built-in agents, those
    // an administrator made and the account's own.
    let subagent_reply = |body: Value| {
        let headers = admin.headers_with_csrf();
        let server = &server;
        let admin = &admin;
        let admin_chat = admin_chat.clone();
        async move {
            let (status, _, spawned) = server
                .request(
                    "POST",
                    &format!("/api/ai/conversations/{admin_chat}/subagents"),
                    Some(body),
                    headers,
                )
                .await;
            assert_eq!(status, StatusCode::OK, "{spawned}");
            let child = spawned["subagent"]["id"].as_str().unwrap().to_string();
            for _ in 0..300 {
                let body = ai_finished(server, admin, &child).await;
                let last = body["messages"]
                    .as_array()
                    .unwrap()
                    .last()
                    .cloned()
                    .unwrap();
                if last["role"] == "assistant" && last["status"] != "streaming" {
                    return last;
                }
                tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            }
            panic!("the subagent did not answer");
        }
    };
    let last =
        subagent_reply(json!({"mode": "main", "agentId": agent_id, "task": "list the files"}))
            .await;
    let calls = ai_tools(&last);
    assert_eq!(calls[0]["name"], "list_files", "{last}");
    assert_eq!(calls[0]["status"], "pending", "{last}");
    assert_eq!(last["status"], "waiting", "{last}");
    let last =
        subagent_reply(json!({"mode": "temporary", "name": "Scout", "task": "list the files"}))
            .await;
    let calls = ai_tools(&last);
    assert_eq!(calls[0]["name"], "list_files", "{last}");
    assert_eq!(calls[0]["status"], "done", "{last}");

    // Explorer runs on the provider's fast model, as Claude Code's Explore
    // runs on Haiku; the chat's model menu names the picks.
    let reply = ai_say(&server, &alice, &chat, "scout quickly").await;
    let calls = ai_tools(&reply);
    assert_eq!(calls[0]["name"], "spawn_agent", "{reply}");
    assert_eq!(calls[0]["status"], "done", "{reply}");
    assert!(log
        .lock()
        .unwrap()
        .iter()
        .any(|(_, _, sent)| sent["model"] == "tiny-flash"
            && sent["messages"][0]["content"]
                .as_str()
                .unwrap_or("")
                .starts_with("You are Explorer")));
    let (status, _, options) = server
        .request("GET", "/api/ai/options", None, alice.headers())
        .await;
    assert_eq!(status, StatusCode::OK, "{options}");
    assert_eq!(
        options["providers"][0]["recommended"],
        json!({"fast": "tiny-flash", "strong": null})
    );
    // An administrator puts it on the chat's model instead.
    let (status, _, body) = server
        .request(
            "PUT",
            "/api/ai/agents/builtin-explorer",
            Some(json!({"name": "Explorer", "enabled": true, "model": "inherit"})),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["agent"]["model"], "inherit");

    // A built-in agent: an administrator turns it off; it stays.
    let (status, _, body) = server
        .request(
            "PUT",
            "/api/ai/agents/builtin-worker",
            Some(json!({"name": "Worker", "enabled": false})),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["agent"]["enabled"], false);
    assert!(!body["agent"]["description"].as_str().unwrap().is_empty());
    let (status, _, _) = server
        .request(
            "DELETE",
            "/api/ai/agents/builtin-worker",
            None,
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let names: Vec<String> = library(&bob).await["agents"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|a| a["name"].as_str().map(str::to_string))
        .collect();
    assert_eq!(names, ["Explorer", "Reviewer"]);

    // Spawning a subagent straight from an empty (new) chat names the parent
    // chat from the task and wakes the parent when the subagent finishes.
    let (status, _, created) = server
        .request(
            "POST",
            "/api/ai/conversations",
            Some(json!({ "providerId": provider_id, "model": "tools" })),
            alice.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{created}");
    let fresh_chat = created["conversation"]["id"].as_str().unwrap().to_string();
    assert_eq!(created["conversation"]["title"], "");
    let (status, _, spawned) = server
        .request(
            "POST",
            &format!("/api/ai/conversations/{fresh_chat}/subagents"),
            Some(json!({
                "mode": "main",
                "agentId": "builtin-explorer",
                "task": "Inspect fresh chat task"
            })),
            alice.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{spawned}");
    let mut woke = None;
    for _ in 0..300 {
        let body = ai_finished(&server, &alice, &fresh_chat).await;
        let messages = body["messages"].as_array().unwrap().clone();
        if let Some(at) = messages
            .iter()
            .position(|m| m["content"][0]["notice"] == true)
        {
            if messages.len() > at + 1 && messages.last().unwrap()["status"] == "done" {
                woke = Some((body["conversation"]["title"].clone(), messages[at].clone()));
                break;
            }
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    let (title, notice) = woke.expect("fresh chat woke up with its subagent's news");
    assert_eq!(title, "Inspect fresh chat task");
    let text = notice["content"][0]["text"].as_str().unwrap();
    assert!(text.contains("Subagent \"Explorer\""), "{text}");

    // Global Top Recommendations pool + Auto tier selection for subagents.
    let (status, _, saved_top) = server
        .request(
            "PUT",
            "/api/ai/top-recommendations",
            Some(json!({
                "items": [
                    { "providerId": provider_id, "model": "tiny-flash", "note": "Fast lookups" }
                ]
            })),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{saved_top}");
    assert_eq!(saved_top["topRecommendations"].as_array().unwrap().len(), 1);
    let (status, _, opts) = server
        .request("GET", "/api/ai/options", None, alice.headers())
        .await;
    assert_eq!(status, StatusCode::OK, "{opts}");
    assert_eq!(opts["topRecommendations"][0]["model"], "tiny-flash");
    let (status, _, auto_spawned) = server
        .request(
            "POST",
            &format!("/api/ai/conversations/{fresh_chat}/subagents"),
            Some(json!({
                "mode": "temporary",
                "name": "AutoScout",
                "model": "auto",
                "task": "Use auto model from top recommendations"
            })),
            alice.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{auto_spawned}");
    assert_eq!(auto_spawned["subagent"]["model"], "tiny-flash");
}

#[tokio::test]
async fn ai_plan_mode_and_compact_work_end_to_end() {
    let server = TestServer::start().await;
    server
        .create_user("admin", ADMIN_PASSWORD, Role::Admin)
        .await;
    let admin = server.login("admin", ADMIN_PASSWORD).await;
    install_ai_agent_app(&server, &admin, None).await;
    suggestions_off(&server, &admin).await;

    let (addr, log) = fake_provider();
    let (status, _, body) = server
        .request(
            "POST",
            "/api/ai/providers",
            Some(json!({
                "kind": "custom",
                "name": "Local",
                "baseUrl": format!("http://{addr}/v1"),
                "apiKey": "sk-test-secret-1234",
                "models": ["tools"],
            })),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let provider_id = body["provider"]["id"].as_str().unwrap().to_string();

    // 1. Create a conversation directly in server-enforced read-only Plan mode.
    let (status, _, created) = server
        .request(
            "POST",
            "/api/ai/conversations",
            Some(json!({
                "providerId": provider_id,
                "model": "tools",
                "planMode": true,
            })),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{created}");
    assert_eq!(created["conversation"]["planMode"], true);
    let chat_id = created["conversation"]["id"].as_str().unwrap().to_string();

    // Compacting an empty chat is refused.
    let (status, _, _) = server
        .request(
            "POST",
            &format!("/api/ai/conversations/{chat_id}/compact"),
            Some(json!({})),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    // Send a message while in Plan mode: verify mutating tools are stripped
    // and the Plan mode system prompt section is injected.
    let reply = ai_say(&server, &admin, &chat_id, "Inspect the layout first").await;
    assert_eq!(reply["status"], "done", "{reply}");
    {
        let requests = log.lock().unwrap();
        let (_, _, sent) = requests
            .iter()
            .rev()
            .find(|(_, _, req)| req.get("tools").is_some())
            .expect("chat request with tools");
        let system = sent["messages"][0]["content"].as_str().unwrap_or("");
        assert!(
            system.contains("# Plan mode (read-only)"),
            "expected Plan mode section in system prompt"
        );
        let tool_names: Vec<&str> = sent["tools"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|t| t["function"]["name"].as_str())
            .collect();
        assert!(tool_names.contains(&"read_file"), "{tool_names:?}");
        assert!(tool_names.contains(&"ask"), "{tool_names:?}");
        assert!(!tool_names.contains(&"write_file"), "{tool_names:?}");
        assert!(!tool_names.contains(&"create_folder"), "{tool_names:?}");
        assert!(!tool_names.contains(&"run_command"), "{tool_names:?}");
        assert!(!tool_names.contains(&"spawn_agent"), "{tool_names:?}");
    }

    // 2. Exit Plan mode via PATCH and verify mutating tools return.
    let (status, _, patched) = server
        .request(
            "PATCH",
            &format!("/api/ai/conversations/{chat_id}"),
            Some(json!({ "planMode": false })),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{patched}");
    assert_eq!(patched["conversation"]["planMode"], false);

    let reply = ai_say(&server, &admin, &chat_id, "Now we can make edits").await;
    assert_eq!(reply["status"], "done", "{reply}");
    {
        let requests = log.lock().unwrap();
        let (_, _, sent) = requests
            .iter()
            .rev()
            .find(|(_, _, req)| req.get("tools").is_some())
            .expect("post-plan chat request");
        let system = sent["messages"][0]["content"].as_str().unwrap_or("");
        assert!(!system.contains("# Plan mode (read-only)"));
        let tool_names: Vec<&str> = sent["tools"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|t| t["function"]["name"].as_str())
            .collect();
        assert!(tool_names.contains(&"write_file"), "{tool_names:?}");
        assert!(tool_names.contains(&"create_folder"), "{tool_names:?}");
    }

    // 3. Compact the conversation with focus instructions.
    let (status, _, compacted) = server
        .request(
            "POST",
            &format!("/api/ai/conversations/{chat_id}/compact"),
            Some(json!({ "instructions": "keep layout details" })),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{compacted}");
    assert!(compacted["count"].as_u64().unwrap_or(0) >= 2);
    assert_eq!(compacted["message"]["content"][0]["type"], "compact");
    let up_to = compacted["conversation"]["compactedUpTo"]
        .as_i64()
        .unwrap_or(0);
    assert!(up_to > 0);

    // 4. Subsequent turn sends the compacted summary instead of pre-compaction messages.
    let reply = ai_say(&server, &admin, &chat_id, "Continue from summary").await;
    assert_eq!(reply["status"], "done", "{reply}");
    {
        let requests = log.lock().unwrap();
        let (_, _, sent) = requests
            .iter()
            .rev()
            .find(|(_, _, req)| req.get("tools").is_some())
            .expect("post-compact chat request");
        let msgs = sent["messages"].as_array().unwrap();
        let joined = msgs
            .iter()
            .filter_map(|m| m["content"].as_str())
            .collect::<Vec<_>>()
            .join("\n");
        assert!(
            joined.contains("[Summary of earlier conversation before /compact"),
            "expected compacted handoff summary in subsequent turn: {joined}"
        );
        assert!(
            !joined.contains("Inspect the layout first"),
            "pre-compaction message should not be resent verbatim: {joined}"
        );
        assert!(joined.contains("Continue from summary"));
    }
}

/// A PDF with a page for each text.
fn pdf_of(pages: &[&str]) -> Vec<u8> {
    let kids: Vec<String> = (0..pages.len())
        .map(|n| format!("{} 0 R", 4 + n * 2))
        .collect();
    let mut objects = vec![
        "<< /Type /Catalog /Pages 2 0 R >>".to_string(),
        format!(
            "<< /Type /Pages /Kids [{}] /Count {} >>",
            kids.join(" "),
            pages.len()
        ),
        "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>".to_string(),
    ];
    for (n, text) in pages.iter().enumerate() {
        let show = format!("BT /F1 12 Tf 72 700 Td ({text}) Tj ET");
        objects.push(format!(
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents {} 0 R \
             /Resources << /Font << /F1 3 0 R >> >> >>",
            5 + n * 2
        ));
        objects.push(format!(
            "<< /Length {} >>\nstream\n{show}\nendstream",
            show.len()
        ));
    }
    let mut out = String::from("%PDF-1.4\n");
    let mut places = Vec::new();
    for (n, object) in objects.iter().enumerate() {
        places.push(out.len());
        out.push_str(&format!("{} 0 obj\n{object}\nendobj\n", n + 1));
    }
    let start = out.len();
    out.push_str(&format!(
        "xref\n0 {}\n0000000000 65535 f \n",
        objects.len() + 1
    ));
    for place in places {
        out.push_str(&format!("{place:010} 00000 n \n"));
    }
    out.push_str(&format!(
        "trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{start}\n%%EOF",
        objects.len() + 1
    ));
    out.into_bytes()
}

/// A chat in a workspace searches inside its documents: a PDF is read by the
/// real program in a process of its own, passages come with their page, and
/// only files that are there now, in the workspace, are given.
#[tokio::test]
async fn ai_searches_the_documents_of_a_workspace() {
    rast_ai_agent::documents::set_reader(env!("CARGO_BIN_EXE_rast-ai-agent").into());
    let server = TestServer::start().await;
    server
        .create_user("admin", ADMIN_PASSWORD, Role::Admin)
        .await;
    server.create_user("alice", USER_PASSWORD, Role::User).await;
    server.create_user("bob", USER_PASSWORD, Role::User).await;
    let admin = server.login("admin", ADMIN_PASSWORD).await;
    let alice = server.login("alice", USER_PASSWORD).await;
    let bob = server.login("bob", USER_PASSWORD).await;
    for name in ["alice", "bob"] {
        let id = server.user_id(name).await;
        let (status, _, body) = server
            .request(
                "PUT",
                &format!("/api/users/{id}/access-rules"),
                Some(json!({"folderRules": [], "appRules": [
                    {"appId": "agent", "rule": "allow"},
                    {"appId": "files", "rule": "allow"}
                ]})),
                admin.headers_with_csrf(),
            )
            .await;
        assert_eq!(status, StatusCode::OK, "{body}");
    }
    let (status, _, body) = server
        .request(
            "POST",
            "/api/packages/apps/agent/install",
            None,
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let (addr, log) = fake_provider();
    let (status, _, body) = server
        .request(
            "POST",
            "/api/ai/providers",
            Some(json!({
                "kind": "custom",
                "name": "Local",
                "baseUrl": format!("http://{addr}/v1"),
                "apiKey": "sk-test-secret-1234",
                "models": ["tools"],
            })),
            admin.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let provider_id = body["provider"]["id"].as_str().unwrap().to_string();

    let home = server.state.storage.home_dir("alice");
    let site = home.join("shop/papers");
    std::fs::create_dir_all(&site).unwrap();
    std::fs::create_dir_all(home.join("shop/node_modules")).unwrap();
    let policy = site.join("policy.pdf");
    std::fs::write(
        &policy,
        pdf_of(&[
            "Delivery takes five days.",
            "The refund period is thirty days.",
        ]),
    )
    .unwrap();
    std::fs::write(
        site.join("notes.md"),
        "# Notes\n\nAsk Rina about refunds.\n",
    )
    .unwrap();
    std::fs::write(site.join("broken.pdf"), "%PDF-1.4 but not really").unwrap();
    std::fs::write(home.join("private.txt"), "A private refund period").unwrap();
    std::fs::write(home.join("shop/node_modules/a.txt"), "module refund").unwrap();

    let (status, _, body) = server
        .request(
            "POST",
            "/api/ai/workspaces",
            Some(json!({"path": "/shop"})),
            alice.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let workspace = body["workspace"]["id"].as_str().unwrap().to_string();
    let new_chat = |workspace: Value, allowed: Value| {
        let body = json!({
            "providerId": provider_id,
            "model": "tools",
            "workspaceId": workspace,
            "allowedTools": allowed,
        });
        let (server, alice) = (&server, &alice);
        async move {
            let (status, _, body) = server
                .request(
                    "POST",
                    "/api/ai/conversations",
                    Some(body),
                    alice.headers_with_csrf(),
                )
                .await;
            assert_eq!(status, StatusCode::OK, "{body}");
            body["conversation"]["id"].as_str().unwrap().to_string()
        }
    };

    // It asks first, like reading a file; with reading allowed it does not.
    let asks = new_chat(json!(workspace), json!([])).await;
    let reply = ai_say(&server, &alice, &asks, "look up the refunds").await;
    assert_eq!(reply["status"], "waiting", "{reply}");
    let chat = new_chat(json!(workspace), json!(["read_file"])).await;
    let reply = ai_say(&server, &alice, &chat, "look up the refunds").await;
    let call = ai_tools(&reply)[0].clone();
    assert_eq!(call["status"], "done", "{reply}");
    let found = call["output"].as_str().unwrap();
    assert!(
        found.contains(
            "[policy.pdf, page 2](</shop/papers/policy.pdf#page=2>)\nThe refund period is thirty days."
        ),
        "{found}"
    );
    assert!(
        found.contains("[notes.md, line 1](</shop/papers/notes.md>)"),
        "{found}"
    );
    assert!(
        found.contains("/shop/papers/broken.pdf: it is damaged"),
        "{found}"
    );
    assert!(
        !found.contains("private") && !found.contains("module"),
        "{found}"
    );
    let sent = log.lock().unwrap().last().unwrap().2.clone();
    let system = sent["messages"][0]["content"].as_str().unwrap_or("");
    assert!(system.contains("search_documents finds"), "{system}");

    // The window's numbers, for their owner only.
    let documents = format!("/api/ai/workspaces/{workspace}/documents");
    let (status, _, body) = server
        .request("GET", &documents, None, alice.headers())
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!((&body["ready"], &body["waiting"]), (&json!(2), &json!(0)));
    assert_eq!(body["problems"][0]["path"], "/shop/papers/broken.pdf");
    let (status, _, _) = server.request("GET", &documents, None, bob.headers()).await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // A changed file is read again; a deleted one is never given.
    std::fs::write(&policy, pdf_of(&["The refund period is now sixty days."])).unwrap();
    std::fs::remove_file(site.join("notes.md")).unwrap();
    let reply = ai_say(&server, &alice, &chat, "look up the refunds").await;
    let found = ai_tools(&reply)[0]["output"].as_str().unwrap().to_string();
    assert!(found.contains("now sixty days"), "{found}");
    assert!(
        !found.contains("thirty") && !found.contains("Rina"),
        "{found}"
    );

    // Without a workspace there is no such tool, and removing the workspace
    // forgets what was read.
    let plain = new_chat(Value::Null, json!(["read_file"])).await;
    let reply = ai_say(&server, &alice, &plain, "look up the refunds").await;
    assert_eq!(ai_tools(&reply)[0]["status"], "error", "{reply}");
    let (status, _, body) = server
        .request(
            "DELETE",
            &format!("/api/ai/workspaces/{workspace}"),
            None,
            alice.headers_with_csrf(),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
}
