//! RAST Browser's stream program.
//!
//! RAST runs it in a session's stream unit (`docs/BROWSER-DESIGN.md` §18.7,
//! §18.9): its own user, no capabilities, no network listener, the session's
//! settings at `/run/session/session.json`, Xvfb's socket and cookie in
//! `/run/session/x11`, PulseAudio's pipe in `/run/session/audio`, and its own
//! folder `/run/session/stream`, where RAST waits for `stream.sock`.
//!
//! It captures the X screen (MIT-SHM, XDamage), encodes it with the lease's
//! H.264 encoder, sends access units over the socket (`PROTOCOL.md`), runs
//! the window's input through XTest and relays pointer shapes. The socket
//! takes one client at a time; a new one replaces the old.
//!
//! Environment overrides, for manual runs only: `RAST_BROWSER_STREAM_SOCKET`
//! (the socket), `RAST_BROWSER_STREAM_SESSION` (session.json),
//! `RAST_BROWSER_STREAM_X11` (the folder with `X0` and `Xauthority`) and
//! `RAST_BROWSER_STREAM_AUDIO` (the FIFO). The peer checks stay the same: a
//! manual run puts its own uids in its session.json.

mod audio;
mod client;
mod clipboard;
mod config;
mod encoder;
mod flow;
mod frame;
mod input;
mod keys;
mod plugins;
mod rtc;
mod sps;
mod stats;
mod xconn;

use std::io;
use std::os::fd::AsRawFd as _;
use std::os::unix::fs::PermissionsExt as _;
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

const SOCKET: &str = "/run/session/stream/stream.sock";
const SESSION: &str = "/run/session/session.json";
const X11: &str = "/run/session/x11";
const AUDIO: &str = "/run/session/audio/pcm";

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

fn env_path(name: &str, default: &str) -> PathBuf {
    std::env::var_os(name).map_or_else(|| PathBuf::from(default), PathBuf::from)
}

fn fail(message: &str) -> ! {
    eprintln!("rast-browser-stream: {message}");
    std::process::exit(1);
}

/// Waits for the listener to be readable (a connection) for up to `ms`.
fn wait_readable(listener: &UnixListener, ms: i32) {
    let mut poll = libc::pollfd {
        fd: listener.as_raw_fd(),
        events: libc::POLLIN,
        revents: 0,
    };
    // SAFETY: one valid pollfd; an interrupt (a signal) just returns early.
    unsafe { libc::poll(&mut poll, 1, ms) };
}

/// The running client: a handle that ends it and its thread.
struct Running {
    closer: UnixStream,
    thread: std::thread::JoinHandle<()>,
}

impl Running {
    fn end(self) {
        let _ = self.closer.shutdown(std::net::Shutdown::Both);
        let _ = self.thread.join();
    }
}

fn main() {
    if std::env::args().nth(1).as_deref() == Some("--version") {
        println!(
            "rast-browser-stream {} (x11rb, GStreamer; W)",
            client::VERSION
        );
        return;
    }
    // Before any thread: the environment changes here.
    plugins::narrow(&std::env::temp_dir());
    // GStreamer, libnice and GLib print SDP and ICE candidates at debug
    // levels: they stay out of every log (§5).
    for var in [
        "GST_DEBUG",
        "GST_DEBUG_FILE",
        "GST_TRACERS",
        "GST_DEBUG_DUMP_DOT_DIR",
        "NICE_DEBUG",
        "G_MESSAGES_DEBUG",
        "G_DEBUG",
    ] {
        // SAFETY: first thing in `main`, while no other thread runs.
        unsafe { std::env::remove_var(var) };
    }
    // The program's memory holds what X shows: closed to debuggers.
    // SAFETY: plain prctl and signal calls with valid arguments.
    unsafe {
        libc::prctl(libc::PR_SET_DUMPABLE, 0, 0, 0, 0);
        let handler = on_signal as extern "C" fn(libc::c_int) as libc::sighandler_t;
        libc::signal(libc::SIGTERM, handler);
        libc::signal(libc::SIGINT, handler);
        libc::signal(libc::SIGPIPE, libc::SIG_IGN);
    }
    let socket = env_path("RAST_BROWSER_STREAM_SOCKET", SOCKET);
    let session = config::SessionFile::load(&env_path("RAST_BROWSER_STREAM_SESSION", SESSION))
        .unwrap_or_else(|e| fail(&e));
    let x11_dir = env_path("RAST_BROWSER_STREAM_X11", X11);

    // Xvfb may still be coming up: a few seconds of tries.
    let mut tries = 0;
    let input = loop {
        match xconn::XSock::connect(&x11_dir, session.browser_uid).and_then(xconn::XInput::new) {
            Ok(input) => break input,
            Err(e) if tries >= 50 || TERMINATE.load(Ordering::SeqCst) => {
                fail(&format!("X is unavailable: {e}"))
            }
            Err(_) => {
                tries += 1;
                std::thread::sleep(Duration::from_millis(100));
            }
        }
    };
    let screen = input.size();
    // The capture's buffers follow the screen: only the session's size.
    if (u32::from(screen.0), u32::from(screen.1)) != (session.width, session.height) {
        fail(&format!(
            "the screen is {}x{}, session.json says {}x{}",
            screen.0, screen.1, session.width, session.height
        ));
    }
    let package_uid = session.package_uid;
    let audio_on = session.audio;
    let tap = Arc::new(audio::Tap::default());
    let env = Arc::new(client::Env {
        session,
        x11_dir,
        input: Mutex::new(input),
        screen,
        audio: tap.clone(),
    });

    let listener = bind(&socket)
        .unwrap_or_else(|e| fail(&format!("the stream socket is unavailable ({})", e.kind())));
    // GStreamer builds its registry now, while Chrome starts, rather than
    // when the first window waits for a picture. A failure is told to the
    // client, which tries again.
    if let Err(e) = encoder::init() {
        eprintln!("rast-browser-stream: {e}");
    }
    let stop_audio = Arc::new(AtomicBool::new(false));
    let audio = audio_on.then(|| {
        audio::spawn(
            env_path("RAST_BROWSER_STREAM_AUDIO", AUDIO),
            stop_audio.clone(),
            tap,
        )
    });
    eprintln!(
        "rast-browser-stream {}: ready ({}x{})",
        client::VERSION,
        screen.0,
        screen.1
    );

    let mut running: Option<Running> = None;
    while !TERMINATE.load(Ordering::SeqCst) {
        wait_readable(&listener, 250);
        let Ok((stream, _)) = listener.accept() else {
            continue;
        };
        // Only the package's user: anyone else is closed out at once.
        match xconn::peer_uid(stream.as_raw_fd()) {
            Ok(uid) if uid == package_uid => {}
            _ => {
                eprintln!("rast-browser-stream: a connection from another user was refused");
                continue;
            }
        }
        let _ = stream.set_nonblocking(false);
        // A new client replaces the old one.
        if let Some(old) = running.take() {
            old.end();
        }
        let Ok(closer) = stream.try_clone() else {
            continue;
        };
        let env = env.clone();
        match std::thread::Builder::new()
            .name("client".into())
            .spawn(move || client::serve(env, stream))
        {
            Ok(thread) => running = Some(Running { closer, thread }),
            Err(_) => continue,
        }
    }
    if let Some(old) = running.take() {
        old.end();
    }
    stop_audio.store(true, Ordering::Relaxed);
    if let Some(handle) = audio {
        let _ = handle.join();
    }
    let _ = std::fs::remove_file(&socket);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_socket_is_there_for_the_packages_group_and_replaces_a_stale_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("stream.sock");
        std::fs::write(&path, "stale").unwrap();
        let listener = bind(&path).unwrap();
        let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o660);
        let client = UnixStream::connect(&path).unwrap();
        wait_readable(&listener, 500);
        let (accepted, _) = listener.accept().unwrap();
        // The peer of a connection to our own socket is this user.
        // SAFETY: getuid never fails.
        assert_eq!(xconn::peer_uid(accepted.as_raw_fd()).unwrap(), unsafe {
            libc::getuid()
        });
        drop(client);
    }
}
