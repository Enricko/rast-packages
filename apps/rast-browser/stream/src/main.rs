//! RAST Browser's stream program, placeholder version.
//!
//! RAST runs it in a session's stream unit (`docs/BROWSER-DESIGN.md` §18.9):
//! a stream user in the server's own network namespace, with the session's
//! settings at `/run/session/session.json` and its own folder at
//! `/run/session/stream`, where RAST waits (10 s) for `stream.sock`.
//!
//! This version only keeps the unit alive: it creates `stream.sock` (reachable
//! by the package's group, the folder's group), logs one line, and waits for
//! SIGTERM. It accepts connections and closes them at once.
//!
//! TODO(task 17): capture, encoding, W frames, XTest input, cursor shapes,
//! clipboard and audio. Task 17 replaces this file; the socket's path, mode
//! and the SIGTERM handling stay.

use std::io;
use std::os::unix::fs::PermissionsExt as _;
use std::os::unix::net::UnixListener;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

const VERSION: &str = env!("CARGO_PKG_VERSION");
/// Where the unit binds the stream folder.
const SOCKET: &str = "/run/session/stream/stream.sock";

static TERMINATE: AtomicBool = AtomicBool::new(false);

extern "C" fn on_signal(_: libc::c_int) {
    TERMINATE.store(true, Ordering::SeqCst);
}

/// Binds the socket: any stale file goes first, and the mode lets the
/// folder's group (the package's) connect.
fn bind(path: &Path) -> io::Result<UnixListener> {
    let _ = std::fs::remove_file(path);
    let listener = UnixListener::bind(path)?;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o660))?;
    listener.set_nonblocking(true)?;
    Ok(listener)
}

/// One pass: closes every connection waiting.
fn drain(listener: &UnixListener) {
    while let Ok((connection, _)) = listener.accept() {
        drop(connection);
    }
}

fn main() {
    if std::env::args().nth(1).as_deref() == Some("--version") {
        println!("rast-browser-stream {VERSION} (placeholder)");
        return;
    }
    // The program's memory holds what X shows later: closed to debuggers.
    // SAFETY: plain prctl and signal calls with valid arguments.
    unsafe {
        libc::prctl(libc::PR_SET_DUMPABLE, 0, 0, 0, 0);
        let handler = on_signal as extern "C" fn(libc::c_int) as libc::sighandler_t;
        libc::signal(libc::SIGTERM, handler);
        libc::signal(libc::SIGINT, handler);
    }
    let path = PathBuf::from(
        std::env::var_os("RAST_BROWSER_STREAM_SOCKET").unwrap_or_else(|| SOCKET.into()),
    );
    let listener = match bind(&path) {
        Ok(listener) => listener,
        Err(error) => {
            eprintln!(
                "rast-browser-stream: the stream socket is unavailable ({})",
                error.kind()
            );
            std::process::exit(1);
        }
    };
    eprintln!("rast-browser-stream {VERSION}: placeholder running, waiting for SIGTERM");
    while !TERMINATE.load(Ordering::SeqCst) {
        drain(&listener);
        std::thread::sleep(Duration::from_millis(100));
    }
    let _ = std::fs::remove_file(&path);
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::net::UnixStream;

    #[test]
    fn the_socket_is_there_for_the_packages_group_and_replaces_a_stale_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("stream.sock");
        std::fs::write(&path, "stale").unwrap();
        let listener = bind(&path).unwrap();
        let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o660);
        let client = UnixStream::connect(&path).unwrap();
        std::thread::sleep(Duration::from_millis(20));
        drain(&listener);
        drop(client);
    }
}
