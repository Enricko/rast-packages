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
use crate::clipboard::{self, Clipboard};
use crate::config::{self, Config, Element, SessionFile};
use crate::encoder::{self, Encoder};
use crate::flow::{Flow, RateCtl, TICK};
use crate::frame::{self, Framer};
use crate::input;
use crate::rtc::{self, Rtc};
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
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, Weak};
use std::time::Duration;

pub const VERSION: &str = env!("CARGO_PKG_VERSION");

/// How long a write to the server may block before the connection is given up.
const WRITE_TIMEOUT: Duration = Duration::from_secs(10);

/// Each connection's id for the audio tap.
static NEXT_ID: AtomicU64 = AtomicU64::new(1);
/// Input failures logged per connection.
const INPUT_ERRORS_LOGGED: u32 = 3;
/// R's first bitrate (kbit/s), under the config's highest: direct paths
/// have room.
const R_START_KBPS: u32 = 8000;
/// The least time between key frames the window asks for over R (as the
/// server's gap for W).
const KEY_GAP_SECS: f64 = 0.5;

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
    /// The window takes the picture, sound and input over WebRTC (R).
    r: bool,
    /// R's bitrate, moved by the window's receiver reports.
    r_rate: Option<RateCtl>,
    /// A bitrate for the capture thread to set on the encoder.
    r_kbps: Option<u32>,
    /// The last receiver report: round trip (ms) and the fraction lost.
    r_report: (Option<f64>, Option<f64>),
    /// When R's last key frame request was taken.
    r_key_at: Option<f64>,
    /// Pongs on the `input` channel, at most every 0.1 s.
    r_pongs: rtc::PongGate,
}

struct Shared {
    id: u64,
    env: Arc<Env>,
    /// R's pipeline while the window has one. Taken out of the lock before
    /// any call into it, and never dropped from one of its callbacks.
    rtc: Mutex<Option<Arc<Rtc>>>,
    /// R's outbox for the window (pongs), set and cleared with `rtc`. The
    /// channel's callbacks use this, never `rtc`: an `Arc<Rtc>` held there
    /// could be the last one, and dropping R on webrtcbin's thread hangs.
    rtc_out: Mutex<Option<std::sync::mpsc::SyncSender<String>>>,
    input_errors: AtomicU32,
    /// This connection's clipboard once its X connection is up.
    clipboard: Mutex<Option<Arc<Clipboard>>>,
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
        // R: straight into WebRTC, without the window's acks.
        let r = {
            let core = lock(&self.core);
            if core.closed || core.paused || core.generation != generation {
                return;
            }
            core.r
        };
        if r && let Some(rtc) = lock(&self.rtc).clone() {
            let len = data.len();
            rtc.push_video(data, key);
            lock(&self.core).stats.encoded(mono_ms(), Some((len, key)));
            return;
        }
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
        let r = {
            let core = lock(&self.core);
            if core.closed || core.paused {
                return;
            }
            core.r
        };
        if r && let Some(rtc) = lock(&self.rtc).clone() {
            rtc.push_audio(packet);
            return;
        }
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

    /// An input event from the server or the window's `input` channel.
    fn on_input(&self, value: &Value) {
        let Some(event) = input::parse(value) else {
            return;
        };
        let now = mono_ms();
        if event.shows() {
            lock(&self.core).stats.input(now);
        }
        let result = lock(&self.env.input).handle(&event, now);
        if let Err(e) = result
            && self.input_errors.fetch_add(1, Ordering::Relaxed) < INPUT_ERRORS_LOGGED
        {
            log(&format!("input failed: {e}"));
        }
    }

    /// Picture and sound go back to the WebSocket (W), with a key frame.
    fn back_to_w(&self) {
        let mut core = lock(&self.core);
        if core.r {
            core.r = false;
            if let Some(flow) = core.flow.as_mut() {
                flow.restart();
            }
            core.want_key = true;
            core.dirty = true;
            self.wake.notify_all();
        }
    }

    /// Ends R: the pipeline is dropped here, outside every lock.
    fn stop_rtc(&self) {
        self.back_to_w();
        lock(&self.rtc_out).take();
        let rtc = lock(&self.rtc).take();
        drop(rtc);
    }

    /// What R's pipeline tells (on its own threads: no call back into it).
    fn on_rtc(&self, event: rtc::Event) {
        match event {
            rtc::Event::Offer(sdp) => self.send_json(&json!({"type": "rtc.offer", "sdp": sdp})),
            rtc::Event::Candidate { mline, candidate } => self.send_json(
                &json!({"type": "rtc.candidate", "candidate": candidate, "sdpMLineIndex": mline}),
            ),
            rtc::Event::State(state) => {
                if matches!(state, "failed" | "closed") {
                    self.back_to_w();
                }
                self.send_json(&json!({"type": "rtc.state", "state": state}));
            }
            rtc::Event::ChannelOpen => {
                self.send_json(&json!({"type": "rtc.channel", "open": true}));
            }
            rtc::Event::ChannelClosed => {
                self.back_to_w();
                if let Err(e) = lock(&self.env.input).release_all() {
                    log(&format!("input reset failed: {e}"));
                }
                self.send_json(&json!({"type": "rtc.channel", "open": false}));
            }
            rtc::Event::PeerRefused => {
                // Someone other than the window finished DTLS: no input.
                log("rtc: the peer's certificate does not match the answer");
                self.back_to_w();
                self.send_json(&json!({"type": "rtc.state", "state": "failed"}));
            }
            rtc::Event::Input(value) => {
                // Only a checked peer's (rtc.rs), and only while R is in use.
                if !lock(&self.core).r {
                    return;
                }
                if value.get("type").and_then(Value::as_str) == Some("input") {
                    self.on_input(&value);
                } else if let Some(pong) = rtc::pong_for(&value) {
                    let allowed = lock(&self.core).r_pongs.allow(secs());
                    // Queued for the `rtc-send` thread (rtc.rs).
                    if allowed && let Some(out) = lock(&self.rtc_out).as_ref() {
                        let _ = out.try_send(pong);
                    }
                }
            }
            rtc::Event::KeyFrame => {
                let mut core = lock(&self.core);
                let now = secs();
                if core.r && core.r_key_at.is_none_or(|at| now - at >= KEY_GAP_SECS) {
                    core.r_key_at = Some(now);
                    core.want_key = true;
                    self.wake.notify_all();
                }
            }
            rtc::Event::Report { rtt_ms, lost } => {
                let mut core = lock(&self.core);
                core.r_report = (rtt_ms, lost);
                if !core.r {
                    return;
                }
                let max = core.config.map_or(R_START_KBPS, |c| c.max_kbps);
                let rate = core
                    .r_rate
                    .get_or_insert_with(|| RateCtl::new(R_START_KBPS.min(max), max));
                let lost = lost.unwrap_or(0.0);
                if rate.tick(secs(), lost > 0.03, lost < 0.01) {
                    core.r_kbps = Some(core.r_rate.as_ref().map_or(R_START_KBPS, RateCtl::kbps));
                }
            }
        }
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

/// The clipboard's X connection: answers for the window's text and passes
/// what the page copies to the window (`clipboard {text}`).
fn clipboard_thread(shared: Arc<Shared>) {
    let started =
        XSock::connect(&shared.env.x11_dir, shared.env.session.browser_uid).and_then(|sock| {
            let closer = sock.closer()?;
            Ok((Clipboard::new(sock)?, closer))
        });
    let clipboard = match started {
        Ok((clipboard, closer)) => {
            shared.add_closer(closer);
            Arc::new(clipboard)
        }
        Err(e) => {
            log(&format!("the clipboard is unavailable: {e}"));
            return;
        }
    };
    *lock(&shared.clipboard) = Some(clipboard.clone());
    let copied = shared.clone();
    let result = clipboard.watch(&mut |text| {
        copied.send_json(&json!({"type": "clipboard", "text": text}));
    });
    *lock(&shared.clipboard) = None;
    if let Err(e) = result
        && !lock(&shared.core).closed
    {
        log(&format!("the clipboard stopped: {e}"));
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
                let tick = if core.r {
                    None
                } else {
                    core.flow.as_mut().map(|flow| flow.tick(now))
                };
                if core.r
                    && let (Some(kbps), Some(enc)) = (core.r_kbps.take(), enc.as_ref())
                {
                    enc.set_bitrate(kbps);
                }
                let r_kbps = core
                    .r
                    .then(|| core.r_rate.as_ref().map(RateCtl::kbps))
                    .flatten();
                let line = core
                    .flow
                    .as_ref()
                    .map(|f| (r_kbps.unwrap_or_else(|| f.kbps()), f.counters()));
                let transport = if core.r {
                    let (rtt, lost) = core.r_report;
                    format!(
                        "R (rtt {} ms, lost {})",
                        rtt.map_or("-".to_string(), |r| format!("{r:.0}")),
                        lost.map_or("-".to_string(), |l| format!("{:.1}%", l * 100.0))
                    )
                } else {
                    "W".to_string()
                };
                let line = line.and_then(|(kbps, counters)| core.stats.line(now, kbps, counters));
                if let Some(line) = line {
                    // Written without the lock: a slow journal holds up
                    // nothing else.
                    drop(core);
                    log(&format!(
                        "{line}, {transport}, {}",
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
            let held = !key && !core.r && core.flow.as_ref().is_some_and(Flow::holding);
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
            shared.stop_rtc();
        }
        Some("rtc.start") => {
            shared.stop_rtc();
            let weak = Arc::downgrade(shared);
            let events: rtc::Events = Arc::new(move |event| {
                if let Some(shared) = weak.upgrade() {
                    shared.on_rtc(event);
                }
            });
            match Rtc::start(events) {
                Ok(started) => {
                    *lock(&shared.rtc_out) = started.outbox();
                    let old = lock(&shared.rtc).replace(Arc::new(started));
                    drop(old);
                }
                Err(e) => {
                    log(&format!("rtc: {e}"));
                    shared.send_json(&json!({"type": "rtc.state", "state": "failed"}));
                }
            }
        }
        Some("rtc.answer") => {
            let rtc = lock(&shared.rtc).clone();
            let sdp = value.get("sdp").and_then(Value::as_str);
            if let (Some(rtc), Some(sdp)) = (rtc, sdp)
                && let Err(e) = rtc.answer(sdp)
            {
                log(&format!("rtc: {e}"));
                shared.send_json(&json!({"type": "rtc.state", "state": "failed"}));
            }
        }
        Some("rtc.use") => {
            let on = value.get("on").and_then(Value::as_bool) == Some(true);
            let rtc = lock(&shared.rtc).clone();
            let trusted = rtc.is_some_and(|rtc| rtc.peer() == rtc::Verdict::Trusted);
            if on && !trusted {
                shared.back_to_w();
                shared.send_json(&json!({"type": "rtc.state", "state": "failed"}));
            } else if on {
                let mut core = lock(&shared.core);
                if !core.r {
                    core.r = true;
                    core.r_rate = None;
                    let max = core.config.map_or(R_START_KBPS, |c| c.max_kbps);
                    core.r_kbps = Some(R_START_KBPS.min(max));
                    core.want_key = true;
                    core.dirty = true;
                    shared.wake.notify_all();
                }
            } else {
                shared.back_to_w();
            }
        }
        Some("rtc.stop") => shared.stop_rtc(),
        Some("clipboard") => {
            // The device's text, for a paste when `paste` is set. Never logged.
            let Some(text) = value
                .get("text")
                .and_then(Value::as_str)
                .filter(|t| !t.is_empty() && t.len() <= clipboard::CAP)
            else {
                return;
            };
            let paste = value.get("paste").and_then(Value::as_bool) == Some(true);
            let Some(clipboard) = lock(&shared.clipboard).clone() else {
                return;
            };
            match clipboard.own(text) {
                Ok(()) if paste => {
                    if let Err(e) = lock(&shared.env.input).paste(mono_ms()) {
                        log(&format!("the paste keys failed: {e}"));
                    }
                }
                Ok(()) => {}
                Err(e) => log(&format!("the clipboard was not taken: {e}")),
            }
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
        Some("input") => shared.on_input(value),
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
        rtc: Mutex::new(None),
        rtc_out: Mutex::new(None),
        input_errors: AtomicU32::new(0),
        clipboard: Mutex::new(None),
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
            r: false,
            r_rate: None,
            r_kbps: None,
            r_report: (None, None),
            r_key_at: None,
            r_pongs: rtc::PongGate::default(),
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
    let clipboard = {
        let shared = shared.clone();
        std::thread::Builder::new()
            .name("clipboard".into())
            .spawn(move || clipboard_thread(shared))
            .ok()
    };
    let mut capture = None;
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
                        on_message(&shared, &value, &mut capture);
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
    shared.stop_rtc();
    for handle in [events, clipboard, capture].into_iter().flatten() {
        let _ = handle.join();
    }
    // Keys and buttons the window held are let go.
    if let Err(e) = lock(&env.input).release_all() {
        log(&format!("input reset failed: {e}"));
    }
}
