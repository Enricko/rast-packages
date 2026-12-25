//! RAST DB Studio: a database workbench for PostgreSQL, MySQL / MariaDB and
//! SQLite. RAST runs it two ways:
//!
//! * as the package's app server (no arguments; `RAST_APP_SOCKET`,
//!   `RAST_APP_DATA`, its token and the host API from RAST), for
//!   administrators: this server's databases and others they connect to;
//! * `rast-db serve <socket>`, for one account, in a container of the
//!   account's (RAST 0.14.2 and later): its own databases. It runs as the
//!   account, keeps its connections in `~/.local/share/rast-db` and answers
//!   on `<socket>`, which RAST alone reaches.

mod admin;
mod api;
mod backup;
mod definitions;
mod engine;
mod host;
mod import;
mod meta;
mod model;
mod my_postgres;
mod pool;
mod restore;
mod sql;
mod tunnel;

use std::{
    env, fs,
    os::unix::fs::{DirBuilderExt as _, PermissionsExt as _},
    path::{Path, PathBuf},
    process::ExitCode,
};

use tokio::net::UnixListener;

fn main() -> ExitCode {
    if env::args().nth(1).as_deref() == Some("--version") {
        println!("rast-db {}", env!("CARGO_PKG_VERSION"));
        return ExitCode::SUCCESS;
    }

    let rt = match tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
    {
        Ok(rt) => rt,
        Err(err) => {
            eprintln!("cannot start runtime: {err}");
            return ExitCode::FAILURE;
        }
    };

    let mut args = env::args().skip(1);
    let run = match args.next().as_deref() {
        Some("serve") => match args.next() {
            Some(socket) => rt.block_on(serve_account(PathBuf::from(socket))),
            None => Err("usage: rast-db serve <socket>".into()),
        },
        _ => rt.block_on(serve()),
    };
    match run {
        Ok(()) => ExitCode::SUCCESS,
        Err(msg) => {
            eprintln!("rast-db: {msg}");
            ExitCode::FAILURE
        }
    }
}

async fn serve() -> Result<(), String> {
    let socket = PathBuf::from(
        env::var("RAST_APP_SOCKET")
            .map_err(|_| "RAST_APP_SOCKET is not set; start this program from RAST")?,
    );
    let data = PathBuf::from(
        env::var("RAST_APP_DATA")
            .map_err(|_| "RAST_APP_DATA is not set; start this program from RAST")?,
    );
    let token = read_token()?;

    if let Some(parent) = socket.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("cannot create socket dir: {e}"))?;
    }
    if socket.exists() {
        let _ = fs::remove_file(&socket);
    }

    let listener = UnixListener::bind(&socket)
        .map_err(|e| format!("cannot bind {}: {e}", socket.display()))?;
    let _ = fs::set_permissions(&socket, fs::Permissions::from_mode(0o660));

    let host_socket = env::var("RAST_HOST_SOCKET")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .map(PathBuf::from);
    let host_client = host::HostClient::new(host_socket, token.clone());
    let state = api::AppState::new(data.clone(), token, host_client);
    let keys = state.clone();
    pool::init(
        data,
        Box::new(move |id: &str, key: &str| keys.learn_host_key(id, key)),
    );
    let router = api::router(state);

    eprintln!(
        "rast-db {} listening on {}",
        env!("CARGO_PKG_VERSION"),
        socket.display()
    );

    axum::serve(listener, router)
        .with_graceful_shutdown(shutdown_signal())
        .await
        .map_err(|e| format!("server error: {e}"))?;

    let _ = fs::remove_file(&socket);
    Ok(())
}

/// For one account: RAST starts it in the account's container, with `HOME`
/// and `USER` set.
async fn serve_account(socket: PathBuf) -> Result<(), String> {
    let home = PathBuf::from(env::var("HOME").map_err(|_| "HOME is not set")?);
    let name = env::var("RAST_USER")
        .or_else(|_| env::var("USER"))
        .unwrap_or_default();
    let data = home.join(".local/share/rast-db");
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&data)
        .map_err(|e| format!("cannot make {}: {e}", data.display()))?;
    let _ = fs::set_permissions(&data, fs::Permissions::from_mode(0o700));
    model::set_home(home.clone());

    if socket.exists() {
        let _ = fs::remove_file(&socket);
    }
    // Only RAST reaches it: the socket is the account's, 0600, in a folder
    // RAST made for this container.
    let listener = UnixListener::bind(&socket)
        .map_err(|e| format!("cannot bind {}: {e}", socket.display()))?;
    fs::set_permissions(&socket, fs::Permissions::from_mode(0o600))
        .map_err(|e| format!("cannot protect {}: {e}", socket.display()))?;

    let own_home = home.clone();
    let host_client = host::HostClient::for_account(home, name);
    let state = api::AppState::new(data.clone(), String::new(), host_client);
    let keys = state.clone();
    pool::init(
        data,
        Box::new(move |id: &str, key: &str| keys.learn_host_key(id, key)),
    );
    let router = api::router(state);
    eprintln!(
        "rast-db {} for one account, listening on {}",
        env!("CARGO_PKG_VERSION"),
        socket.display()
    );
    // RAST gives the container five seconds. An open window's live events
    // hold the server for longer, so PostgreSQL goes first.
    let last = async move {
        shutdown_signal().await;
        my_postgres::stop(&own_home, std::time::Duration::from_secs(4)).await;
    };
    axum::serve(listener, router)
        .with_graceful_shutdown(last)
        .await
        .map_err(|e| format!("server error: {e}"))?;
    let _ = fs::remove_file(&socket);
    Ok(())
}

fn read_token() -> Result<String, String> {
    if let Ok(dir) = env::var("CREDENTIALS_DIRECTORY") {
        let path = Path::new(&dir).join("rast-app-token");
        if let Ok(raw) = fs::read_to_string(&path) {
            let trimmed = raw.trim().to_string();
            if !trimmed.is_empty() {
                return Ok(trimmed);
            }
        }
    }
    if let Ok(raw) = env::var("RAST_APP_TOKEN") {
        let trimmed = raw.trim().to_string();
        if !trimmed.is_empty() {
            return Ok(trimmed);
        }
    }
    Err("no RAST app token found (CREDENTIALS_DIRECTORY/rast-app-token or RAST_APP_TOKEN)".into())
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let term = async {
        if let Ok(mut sig) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            sig.recv().await;
        }
    };
    #[cfg(not(unix))]
    let term = std::future::pending::<()>();
    tokio::select! {
        _ = ctrl_c => {}
        _ = term => {}
    }
}
