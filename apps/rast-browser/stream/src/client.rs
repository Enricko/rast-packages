//! One server connection on `stream.sock`: the message loop, the capture
//! thread (frames in, access units out) and the X event thread (damage and
//! cursor shapes).
//!
//! Threads and locks: the reader thread (this call) handles messages and
//! input; the capture thread grabs frames when something changed and the
//! window has room; GStreamer's thread hands access units to `Shared::on_au`
//! which writes them; the events thread turns X damage and cursor changes
//! into flags and `cursor` messages. `writer` is locked before `core`, never
//! the other way round.

use crate::audio::Tap;
use crate::config::{self, Config, Element, SessionFile};
use crate::encoder::{self, Encoder};
use crate::flow::{Flow, TICK};
use crate::frame::{self, Framer};
use crate::input;
use crate::sps;
use crate::stats::Stats;
use crate::xconn::{self, Capture, CursorShape, EventSink, XInput, XSock};
use base64::Engine as _;
use serde_json::{Value, json};
use std::collections::HashSet;
use std::io::{Read as _, Write as _};
use std::net::Shutdown;
use std::os::unix::net::UnixStream;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, Weak};
use std::time::Duration;

pub const VERSION: &str = env!("CARGO_PKG_VERSION");

/// How long a write to the server may block before the connection is given up.
const WRITE_TIMEOUT: Duration = Duration::from_secs(10);

/// Each connection's id for the audio tap.
static NEXT_ID: AtomicU64 = AtomicU64::new(1);

/// What the whole process shares.
pub struct Env {
    pub session: SessionFile,
    pub x11_dir: PathBuf,
    pub input: Mutex<XInput>,
    pub screen: (u16, u16),
    /// Where the session's sound goes: the viewing connection.
    pub audio: Arc<Tap>,
}

/// CLOCK_MONOTONIC in milliseconds: the `serverMs` of frames.
pub fn mono_ms() -> f64 {
    let mut ts = libc::timespec {
        tv_sec: 0,
        tv_nsec: 0,
    };
    // SAFETY: `ts` is valid for the call.
    unsafe { libc::clock_gettime(libc::CLOCK_MONOTONIC, &mut ts) };
    ts.tv_sec as f64 * 1000.0 + ts.tv_nsec as f64 / 1e6
}

fn secs() -> f64 {
    mono_ms() / 1000.0
}

fn log(line: &str) {
    eprintln!("rast-browser-stream: {line}");
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

struct Core {
    closed: bool,
    /// No viewer: nothing is captured or sent. Starts true.
    paused: bool,
    config: Option<Config>,
    flow: Option<Flow>,
    /// The screen changed since the last grab.
    dirty: bool,
    /// The next frame must come out as a key frame.
    want_key: bool,
    /// Which encoder's access units count (it grows with each new pipeline).
    generation: u64,
    encoder_error: Option<String>,
    /// The next audio frame's `seq`.
    audio_seq: u32,
    stats: Stats,
}

struct Shared {
    id: u64,
    env: Arc<Env>,
    writer: Mutex<UnixStream>,
    core: Mutex<Core>,
    wake: Condvar,
    /// Handles that end the connection and the X connections of this client.
    closers: Mutex<Vec<UnixStream>>,
}

impl Shared {
    fn send_json(&self, value: &Value) {
        let Some(bytes) = frame::encode(frame::KIND_JSON, value.to_string().as_bytes()) else {
            return;
        };
        let failed = lock(&self.writer).write_all(&bytes).is_err();
        if failed {
            self.close();
        }
    }

    fn send_error(&self, code: &str, message: &str) {
        log(&format!("{code}: {message}"));
        self.send_json(&json!({"type": "error", "code": code, "message": message}));
    }

    /// Ends the connection: every thread of this client stops.
    fn close(&self) {
        self.env.audio.clear(self.id);
        lock(&self.core).closed = true;
        self.wake.notify_all();
        for closer in lock(&self.closers).iter() {
            let _ = closer.shutdown(Shutdown::Both);
        }
    }

    fn add_closer(&self, closer: UnixStream) {
        // Pushed before the check: either `close` sees it or this sees `closed`.
        let handle = closer.try_clone();
        lock(&self.closers).push(closer);
        if lock(&self.core).closed
            && let Ok(handle) = handle
        {
            let _ = handle.shutdown(Shutdown::Both);
        }
    }

    /// An access unit came out of the encoder (GStreamer's thread).
    fn on_au(&self, generation: u64, data: Vec<u8>, key: bool) {
        let data = if key {
            sps::fix_access_unit(data)
        } else {
            data
        };
        let mut writer = lock(&self.writer);
        let (seq, ms) = {
            let mut core = lock(&self.core);
            if core.closed || core.paused || core.generation != generation {
                return;
            }
            let Some(flow) = core.flow.as_mut() else {
                return;
            };
            let now = secs();
            match flow.admit(now, key) {
                crate::flow::Admit::Drop { ask_key } => {
                    if ask_key {
                        core.want_key = true;
                        self.wake.notify_all();
                    }
                    core.stats.encoded(mono_ms(), None);
                    return;
                }
                crate::flow::Admit::Send => {}
            }
            let seq = flow.sent(now, data.len());
            let ms = mono_ms();
            core.stats.encoded(ms, Some((data.len(), key)));
            (seq, ms)
        };
        let Some(message) = frame::video_message(key, seq, ms, &data) else {
            return;
        };
        if writer.write_all(&message).is_err() {
            drop(writer);
            self.close();
        }
    }

    /// An Opus packet from the audio thread's encoder.
    fn on_audio(&self, packet: &[u8]) {
        let mut writer = lock(&self.writer);
        let seq = {
            let mut core = lock(&self.core);
            if core.closed || core.paused {
                return;
            }
            let seq = core.audio_seq;
            core.audio_seq = seq.wrapping_add(1);
            seq
        };
        let Some(message) = frame::audio_message(seq, mono_ms(), packet) else {
            return;
        };
        if writer.write_all(&message).is_err() {
            drop(writer);
            self.close();
        }
    }

    /// The sound goes to this connection (its window is the viewer).
    fn listen(self: &Arc<Self>) {
        let weak: Weak<Self> = Arc::downgrade(self);
        self.env.audio.set(
            self.id,
            Arc::new(move |packet: &[u8]| {
                if let Some(shared) = weak.upgrade() {
                    shared.on_audio(packet);
                }
            }),
        );
    }

    fn on_encoder_error(&self, generation: u64, text: String) {
        let mut core = lock(&self.core);
        if core.generation == generation && core.encoder_error.is_none() {
            core.encoder_error = Some(text);
            self.wake.notify_all();
        }
    }
}

// ------------------------------------------------------------ events thread

struct Sink {
    shared: Arc<Shared>,
    seen: HashSet<u32>,
}

impl EventSink for Sink {
    fn damage(&mut self) {
        lock(&self.shared.core).dirty = true;
        self.shared.wake.notify_all();
    }

    fn cursor(&mut self, shape: CursorShape) {
        let message = if self.seen.contains(&shape.serial) {
            json!({"type": "cursor", "serial": shape.serial})
        } else {
            if self.seen.len() >= 4096 {
                self.seen.clear();
            }
            self.seen.insert(shape.serial);
            json!({
                "type": "cursor",
                "serial": shape.serial,
                "width": shape.width,
                "height": shape.height,
                "xhot": shape.xhot,
                "yhot": shape.yhot,
                "rgba": base64::engine::general_purpose::STANDARD.encode(&shape.rgba),
            })
        };
        self.shared.send_json(&message);
    }
}

fn events_thread(shared: Arc<Shared>) {
    let sock = match XSock::connect(&shared.env.x11_dir, shared.env.session.browser_uid) {
        Ok(sock) => sock,
        Err(e) => {
            shared.send_error(
                "capture",
                &format!("the screen watcher could not connect: {e}"),
            );
            return;
        }
    };
    if let Ok(closer) = sock.closer() {
        shared.add_closer(closer);
    }
    let mut sink = Sink {
        shared: shared.clone(),
        seen: HashSet::new(),
    };
    if let Err(e) = xconn::watch(&sock, &mut sink)
        && !lock(&shared.core).closed
    {
        shared.send_error("capture", &format!("the screen watcher stopped: {e}"));
    }
}

// ------------------------------------------------------------ capture thread

fn start_encoder(
    shared: &Arc<Shared>,
    element: Element,
    size: (u16, u16),
    cfg: &Config,
    kbps: u32,
) -> Result<Encoder, String> {
    let generation = {
        let mut core = lock(&shared.core);
        core.generation += 1;
        core.generation
    };
    let (a, b) = (shared.clone(), shared.clone());
    Encoder::start(
        element,
        u32::from(size.0),
        u32::from(size.1),
        cfg.fps,
        kbps,
        move |data, key| a.on_au(generation, data, key),
        move |text| b.on_encoder_error(generation, text),
    )
}

/// The configured element, or x264enc when it cannot start (the error goes
/// to the server either way). `None` when even x264enc fails.
fn bring_up(
    shared: &Arc<Shared>,
    from: Element,
    size: (u16, u16),
    cfg: &Config,
    kbps: u32,
) -> Option<Encoder> {
    let mut element = from;
    loop {
        match start_encoder(shared, element, size, cfg, kbps) {
            Ok(encoder) => return Some(encoder),
            Err(message) if element != Element::X264enc => {
                shared.send_error("encoder", &format!("{message}; using x264enc"));
                element = Element::X264enc;
            }
            Err(message) => {
                shared.send_error("encoder", &message);
                return None;
            }
        }
    }
}

fn capture_thread(shared: Arc<Shared>, cfg: Config) {
    if let Err(e) = encoder::init() {
        shared.send_error("encoder", &e);
        return;
    }
    let sock = match XSock::connect(&shared.env.x11_dir, shared.env.session.browser_uid) {
        Ok(sock) => sock,
        Err(e) => {
            shared.send_error("capture", &format!("the capture could not connect: {e}"));
            return;
        }
    };
    if let Ok(closer) = sock.closer() {
        shared.add_closer(closer);
    }
    let mut capture = match Capture::new(sock) {
        Ok(capture) => capture,
        Err(e) => {
            shared.send_error("capture", &format!("the capture could not start: {e}"));
            return;
        }
    };
    let size = capture.size();
    if size != shared.env.screen {
        shared.send_error("capture", "the screen changed size");
        return;
    }
    let kbps = lock(&shared.core)
        .flow
        .as_ref()
        .map_or(cfg.kbps, Flow::kbps);
    let mut enc = bring_up(&shared, cfg.element, size, &cfg, kbps);
    if enc.is_none() {
        return;
    }
    let interval = 1.0 / f64::from(cfg.fps);
    let mut next_frame = 0.0;
    let mut next_tick = secs() + TICK;
    let mut core = lock(&shared.core);
    loop {
        if core.closed {
            break;
        }
        if let Some(text) = core.encoder_error.take() {
            drop(core);
            shared.send_error("encoder", &text);
            let kbps = lock(&shared.core)
                .flow
                .as_ref()
                .map_or(cfg.kbps, Flow::kbps);
            let from = enc.as_ref().map_or(Element::X264enc, Encoder::element);
            if let Some(old) = enc.take() {
                old.stop();
            }
            // A failed software encoder is not tried again.
            enc = if from == Element::X264enc {
                None
            } else {
                bring_up(&shared, Element::X264enc, size, &cfg, kbps)
            };
            core = lock(&shared.core);
            if let Some(flow) = core.flow.as_mut() {
                flow.restart();
            }
            core.want_key = true;
            core.dirty = true;
            continue;
        }
        let now = secs();
        if now >= next_tick {
            next_tick = now + TICK;
            if !core.paused {
                let tick = core.flow.as_mut().map(|flow| flow.tick(now));
                let line = core.flow.as_ref().map(|f| (f.kbps(), f.counters()));
                let line = line.and_then(|(kbps, counters)| core.stats.line(now, kbps, counters));
                if let Some(line) = line {
                    // Written without the lock: a slow journal holds up
                    // nothing else.
                    drop(core);
                    log(&format!(
                        "{line}, {}",
                        enc.as_ref().map_or("no encoder", |e| e.element().name())
                    ));
                    core = lock(&shared.core);
                    if core.closed || core.paused {
                        continue;
                    }
                }
                if let (Some(tick), Some(enc)) = (tick, enc.as_ref()) {
                    if let Some(kbps) = tick.kbps {
                        enc.set_bitrate(kbps);
                    }
                    if tick.reset {
                        core.want_key = true;
                    }
                }
            }
        }
        let wants = core.dirty || core.want_key;
        let active = enc.is_some() && !core.paused;
        if active && wants && now >= next_frame {
            let key = core.want_key;
            let held = !key && core.flow.as_ref().is_some_and(Flow::holding);
            let crowded = enc
                .as_ref()
                .is_some_and(|e| e.backlog() > 2 * e.frame_len());
            if held {
                // The window is full: this frame is not taken, the change
                // stays marked and goes out when the window opens.
                if let Some(flow) = core.flow.as_mut() {
                    flow.note_held();
                }
                next_frame = now + interval;
            } else if crowded {
                next_frame = now + 0.005;
            } else {
                core.dirty = false;
                core.want_key = false;
                drop(core);
                let mut failed = false;
                if let Some(encoder) = enc.as_mut() {
                    if key {
                        encoder.force_key();
                    }
                    let started = mono_ms();
                    match capture.grab() {
                        Ok(pixels) => {
                            let grabbed = mono_ms();
                            lock(&shared.core).stats.pushed(grabbed, grabbed - started);
                            if let Err(e) = encoder.push(pixels) {
                                let generation = lock(&shared.core).generation;
                                shared.on_encoder_error(generation, e);
                            }
                        }
                        Err(e) => {
                            shared.send_error("capture", &format!("a grab failed: {e}"));
                            failed = true;
                        }
                    }
                }
                next_frame = secs() + interval;
                core = lock(&shared.core);
                if failed {
                    break;
                }
                continue;
            }
        }
        let mut wait = if core.paused { 1.0 } else { next_tick - now };
        if active && wants {
            wait = wait.min((next_frame - now).max(0.001));
        }
        let wait = Duration::from_secs_f64(wait.clamp(0.001, 1.0));
        core = shared
            .wake
            .wait_timeout(core, wait)
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .0;
    }
    drop(core);
    if let Some(encoder) = enc {
        encoder.stop();
    }
}

// ------------------------------------------------------------ messages

fn on_config(
    shared: &Arc<Shared>,
    value: &Value,
    capture: &mut Option<std::thread::JoinHandle<()>>,
) {
    let cfg = match config::parse_config(value) {
        Ok(cfg) => cfg,
        Err(message) => {
            shared.send_error("bad_config", &message);
            return;
        }
    };
    {
        let mut core = lock(&shared.core);
        if core.config.is_some() {
            drop(core);
            shared.send_error("config_twice", "config arrives once per connection");
            return;
        }
        core.config = Some(cfg);
        core.flow = Some(Flow::new(cfg.fps, cfg.kbps, cfg.max_kbps, secs()));
        core.want_key = !core.paused;
        core.dirty = !core.paused;
    }
    let shared = shared.clone();
    *capture = std::thread::Builder::new()
        .name("capture".into())
        .spawn(move || capture_thread(shared, cfg))
        .ok();
}

fn on_message(
    shared: &Arc<Shared>,
    value: &Value,
    capture: &mut Option<std::thread::JoinHandle<()>>,
    input_errors: &mut u32,
) {
    match value.get("type").and_then(Value::as_str) {
        Some("config") => on_config(shared, value, capture),
        Some("resume") => {
            {
                let mut core = lock(&shared.core);
                core.paused = false;
                if let Some(flow) = core.flow.as_mut() {
                    flow.restart();
                }
                core.want_key = true;
                core.dirty = true;
                shared.wake.notify_all();
            }
            shared.listen();
        }
        Some("pause") => {
            shared.env.audio.clear(shared.id);
            lock(&shared.core).paused = true;
            shared.wake.notify_all();
        }
        Some("ack") => {
            let seq = value
                .get("seq")
                .and_then(Value::as_u64)
                .and_then(|s| u32::try_from(s).ok());
            let queued = value.get("queued").and_then(Value::as_u64).unwrap_or(0);
            if let Some(seq) = seq {
                let mut core = lock(&shared.core);
                if let Some(flow) = core.flow.as_mut() {
                    let delay =
                        flow.ack(secs(), seq, usize::try_from(queued).unwrap_or(usize::MAX));
                    if let Some(delay) = delay {
                        core.stats.acked(delay);
                    }
                    shared.wake.notify_all();
                }
            }
        }
        Some("keyframe") => {
            lock(&shared.core).want_key = true;
            shared.wake.notify_all();
        }
        Some("input") => {
            if let Some(event) = input::parse(value) {
                let now = mono_ms();
                if event.shows() {
                    lock(&shared.core).stats.input(now);
                }
                let result = lock(&shared.env.input).handle(&event, now);
                if let Err(e) = result
                    && *input_errors < 3
                {
                    *input_errors += 1;
                    log(&format!("input failed: {e}"));
                }
            }
        }
        _ => {}
    }
}

/// Serves one connection until it ends. The caller checked its peer.
pub fn serve(env: Arc<Env>, stream: UnixStream) {
    let Ok(writer) = stream.try_clone() else {
        return;
    };
    let _ = writer.set_write_timeout(Some(WRITE_TIMEOUT));
    let Ok(closer) = stream.try_clone() else {
        return;
    };
    let shared = Arc::new(Shared {
        id: NEXT_ID.fetch_add(1, Ordering::Relaxed),
        env: env.clone(),
        writer: Mutex::new(writer),
        core: Mutex::new(Core {
            closed: false,
            paused: true,
            config: None,
            flow: None,
            dirty: false,
            want_key: false,
            generation: 0,
            encoder_error: None,
            audio_seq: 0,
            stats: Stats::new(secs()),
        }),
        wake: Condvar::new(),
        closers: Mutex::new(vec![closer]),
    });
    if let Err(e) = lock(&env.input).release_all() {
        log(&format!("input reset failed: {e}"));
    }
    shared.send_json(&json!({"type": "hello", "version": VERSION, "width": env.screen.0, "height": env.screen.1}));
    let events = {
        let shared = shared.clone();
        std::thread::Builder::new()
            .name("x-events".into())
            .spawn(move || events_thread(shared))
            .ok()
    };
    let mut capture = None;
    let mut input_errors = 0;
    let mut framer = Framer::new();
    let mut reader = stream;
    let mut buf = vec![0u8; 64 * 1024];
    'read: loop {
        match reader.read(&mut buf) {
            Ok(0) | Err(_) => break,
            Ok(n) => framer.push(&buf[..n]),
        }
        loop {
            match framer.next() {
                Ok(Some((frame::KIND_JSON, payload))) => {
                    if let Ok(value) = serde_json::from_slice::<Value>(&payload) {
                        on_message(&shared, &value, &mut capture, &mut input_errors);
                    }
                }
                Ok(Some(_)) => {}
                Ok(None) => break,
                Err(e) => {
                    log(&format!("the connection ends: {e}"));
                    break 'read;
                }
            }
        }
    }
    shared.close();
    for handle in [events, capture].into_iter().flatten() {
        let _ = handle.join();
    }
    // Keys and buttons the window held are let go.
    if let Err(e) = lock(&env.input).release_all() {
        log(&format!("input reset failed: {e}"));
    }
}
