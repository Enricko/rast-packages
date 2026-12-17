//! RAST DB Studio: a database workbench for PostgreSQL, MySQL / MariaDB and
//! SQLite, run by RAST as an app server for administrators.

mod admin;
mod api;
mod backup;
mod engine;
mod host;
mod import;
mod meta;
mod model;
mod pool;
mod sql;
mod tunnel;

use std::{
    env, fs,
    os::unix::fs::PermissionsExt as _,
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

    match rt.block_on(serve()) {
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
