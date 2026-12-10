//! The audio FIFO: PulseAudio's pipe sink writes s16le 48 kHz stereo into
//! `/run/session/audio/pcm`. The program reads it all the time, so
//! PulseAudio never blocks on a full pipe. While a window watches (the
//! [`Tap`] has a listener) the sound is cut into 20 ms frames and encoded to
//! Opus (`appsrc ! opusenc ! appsink`); each packet goes to the listener.
//! Without a listener, and in silence past [`HANGOVER`], the bytes are
//! dropped.

use gstreamer as gst;
use gstreamer::prelude::*;
use gstreamer_app as gst_app;
use std::os::fd::{AsRawFd as _, FromRawFd as _, OwnedFd};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

/// Samples per second and channels the pipe sink writes (s16le).
pub const RATE: u64 = 48_000;
pub const CHANNELS: usize = 2;
/// One Opus frame: 20 ms of s16le stereo.
pub const FRAME_BYTES: usize = (RATE as usize / 50) * CHANNELS * 2;
/// Frames of silence after a sound that still go to the encoder (500 ms):
/// Opus holds a little sound back, and the end of a sound must come out.
pub const HANGOVER: u32 = 25;
/// Opus bitrate (bit/s): music in stereo.
const BITRATE: u32 = 96_000;
/// Audio waiting in front of the encoder (bytes, 1 s); older goes first.
const BACKLOG: usize = FRAME_BYTES * 50;

/// How long the loop sleeps between tries when there is no pipe or no writer.
const RETRY: Duration = Duration::from_millis(250);

/// Opens `path` for reading without blocking; `None` unless it is a FIFO
/// (a link, a file or a device in its place is refused).
fn open_fifo(path: &Path) -> Option<OwnedFd> {
    let c =
        std::ffi::CString::new(std::os::unix::ffi::OsStrExt::as_bytes(path.as_os_str())).ok()?;
    // SAFETY: a plain open with a NUL-terminated path.
    let raw = unsafe {
        libc::open(
            c.as_ptr(),
            libc::O_RDONLY | libc::O_NONBLOCK | libc::O_NOFOLLOW | libc::O_CLOEXEC,
        )
    };
    if raw < 0 {
        return None;
    }
    // SAFETY: `raw` is a new descriptor nothing else owns.
    let fd = unsafe { OwnedFd::from_raw_fd(raw) };
    // SAFETY: `stat` is plain old data and `fd` is valid.
    let mut stat: libc::stat = unsafe { std::mem::zeroed() };
    // SAFETY: the pointer is to a live `stat`.
    if unsafe { libc::fstat(fd.as_raw_fd(), &mut stat) } != 0
        || stat.st_mode & libc::S_IFMT != libc::S_IFIFO
    {
        return None;
    }
    Some(fd)
}

/// Reads the FIFO until `stop` is set, giving every chunk to `sink`.
pub fn drain(path: &Path, stop: &AtomicBool, mut sink: impl FnMut(&[u8])) {
    let mut buf = vec![0u8; 64 * 1024];
    let mut fifo: Option<OwnedFd> = None;
    while !stop.load(Ordering::Relaxed) {
        let Some(fd) = fifo.as_ref() else {
            fifo = open_fifo(path);
            if fifo.is_none() {
                std::thread::sleep(RETRY);
            }
            continue;
        };
        let mut poll = libc::pollfd {
            fd: fd.as_raw_fd(),
            events: libc::POLLIN,
            revents: 0,
        };
        // SAFETY: one valid pollfd.
        let ready = unsafe { libc::poll(&mut poll, 1, 200) };
        if ready <= 0 {
            continue;
        }
        // SAFETY: `buf` is valid for its length.
        let n = unsafe { libc::read(fd.as_raw_fd(), buf.as_mut_ptr().cast(), buf.len()) };
        match n {
            n if n > 0 => sink(&buf[..n as usize]),
            // No writer at the moment (poll reports a hang-up at once): wait.
            0 => std::thread::sleep(Duration::from_millis(50)),
            _ => {
                let error = std::io::Error::last_os_error();
                if error.kind() != std::io::ErrorKind::WouldBlock
                    && error.kind() != std::io::ErrorKind::Interrupted
                {
                    fifo = None;
                    std::thread::sleep(RETRY);
                }
            }
        }
    }
}

/// Gets each Opus packet (on a GStreamer thread).
pub type Listener = Arc<dyn Fn(&[u8]) + Send + Sync>;

/// Where the packets go: the connection whose window is the viewer, set on
/// `resume` and taken away on `pause` and when the connection ends.
#[derive(Default)]
pub struct Tap {
    listener: Mutex<Option<(u64, Listener)>>,
}

impl Tap {
    pub fn set(&self, id: u64, listener: Listener) {
        *self.lock() = Some((id, listener));
    }

    /// Takes the listener away when it is still `id`'s.
    pub fn clear(&self, id: u64) {
        let mut listener = self.lock();
        if listener.as_ref().is_some_and(|(owner, _)| *owner == id) {
            *listener = None;
        }
    }

    pub fn is_on(&self) -> bool {
        self.lock().is_some()
    }

    /// Hands a packet to the listener; the lock is not held while it runs.
    fn send(&self, packet: &[u8]) {
        let listener = self.lock().as_ref().map(|(_, listener)| listener.clone());
        if let Some(listener) = listener {
            listener(packet);
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Option<(u64, Listener)>> {
        self.listener
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }
}

/// Cuts the pipe's bytes into whole 20 ms frames and keeps long silence out
/// of the encoder.
#[derive(Debug)]
pub struct Frames {
    buf: Vec<u8>,
    /// Silent frames since the last sound.
    quiet: u32,
}

impl Default for Frames {
    fn default() -> Self {
        Self {
            buf: Vec::with_capacity(FRAME_BYTES * 2),
            quiet: HANGOVER,
        }
    }
}

impl Frames {
    /// Calls `each` with every whole frame to encode: sound, and silence up to
    /// [`HANGOVER`] frames after it.
    pub fn push(&mut self, pcm: &[u8], mut each: impl FnMut(&[u8])) {
        self.buf.extend_from_slice(pcm);
        let mut at = 0;
        while self.buf.len() - at >= FRAME_BYTES {
            let frame = &self.buf[at..at + FRAME_BYTES];
            at += FRAME_BYTES;
            if frame.iter().all(|&b| b == 0) {
                if self.quiet >= HANGOVER {
                    continue;
                }
                self.quiet += 1;
            } else {
                self.quiet = 0;
            }
            each(frame);
        }
        self.buf.drain(..at);
    }

    /// Forgets a part frame and starts as after a silence.
    pub fn reset(&mut self) {
        self.buf.clear();
        self.quiet = HANGOVER;
    }
}

/// The Opus pipeline, as text.
pub fn describe() -> String {
    format!(
        "appsrc name=src is-live=true format=time block=false leaky-type=downstream \
         max-bytes={BACKLOG} caps=audio/x-raw,format=S16LE,rate={RATE},channels={CHANNELS},layout=interleaved ! \
         opusenc bitrate={BITRATE} frame-size=20 ! \
         appsink name=sink sync=false max-buffers=64 drop=true"
    )
}

/// A running Opus encoder: frames in, packets out to `on_packet`.
pub struct Opus {
    pipeline: gst::Pipeline,
    src: gst_app::AppSrc,
    /// Samples pushed: the next frame's time.
    samples: u64,
}

impl Opus {
    pub fn start(on_packet: impl Fn(&[u8]) + Send + Sync + 'static) -> Result<Self, String> {
        let pipeline = gst::parse::launch(&describe())
            .map_err(|e| {
                format!(
                    "opusenc cannot be built: {}",
                    crate::encoder::short(&e.to_string())
                )
            })?
            .downcast::<gst::Pipeline>()
            .map_err(|_| "the audio description is not a pipeline".to_string())?;
        let src = pipeline
            .by_name("src")
            .and_then(|e| e.downcast::<gst_app::AppSrc>().ok())
            .ok_or("the audio pipeline lacks its appsrc")?;
        let sink = pipeline
            .by_name("sink")
            .and_then(|e| e.downcast::<gst_app::AppSink>().ok())
            .ok_or("the audio pipeline lacks its appsink")?;
        sink.set_callbacks(
            gst_app::AppSinkCallbacks::builder()
                .new_sample(move |sink| {
                    let sample = sink.pull_sample().map_err(|_| gst::FlowError::Eos)?;
                    let buffer = sample.buffer().ok_or(gst::FlowError::Error)?;
                    let map = buffer.map_readable().map_err(|_| gst::FlowError::Error)?;
                    on_packet(map.as_slice());
                    Ok(gst::FlowSuccess::Ok)
                })
                .build(),
        );
        pipeline
            .set_state(gst::State::Playing)
            .map_err(|_| "opusenc would not start".to_string())?;
        Ok(Self {
            pipeline,
            src,
            samples: 0,
        })
    }

    /// Gives the encoder one frame of s16le stereo.
    pub fn push(&mut self, frame: &[u8]) -> Result<(), String> {
        let count = (frame.len() / (CHANNELS * 2)) as u64;
        let mut buffer = gst::Buffer::from_mut_slice(frame.to_vec());
        {
            let buffer = buffer.get_mut().ok_or("a new buffer is not writable")?;
            buffer.set_pts(gst::ClockTime::from_nseconds(
                self.samples * 1_000_000_000 / RATE,
            ));
            buffer.set_duration(gst::ClockTime::from_nseconds(count * 1_000_000_000 / RATE));
        }
        self.samples += count;
        self.src
            .push_buffer(buffer)
            .map(|_| ())
            .map_err(|e| format!("opusenc refused audio ({e})"))
    }

    pub fn stop(self) {
        let _ = self.pipeline.set_state(gst::State::Null);
    }
}

/// What the audio thread keeps between reads.
struct Run {
    tap: Arc<Tap>,
    frames: Frames,
    opus: Option<Opus>,
    /// The encoder failed: the sound is dropped from now on.
    failed: bool,
    listening: bool,
}

impl Run {
    fn on_pcm(&mut self, pcm: &[u8]) {
        if !self.tap.is_on() {
            if self.listening {
                self.listening = false;
                self.frames.reset();
            }
            return;
        }
        self.listening = true;
        if self.failed {
            return;
        }
        let Self {
            tap,
            frames,
            opus,
            failed,
            ..
        } = self;
        frames.push(pcm, |frame| {
            if *failed {
                return;
            }
            if opus.is_none() {
                let tap = tap.clone();
                match Opus::start(move |packet| tap.send(packet)) {
                    Ok(started) => *opus = Some(started),
                    Err(e) => {
                        eprintln!("rast-browser-stream: audio: {e}");
                        *failed = true;
                        return;
                    }
                }
            }
            if let Some(encoder) = opus.as_mut()
                && let Err(e) = encoder.push(frame)
            {
                eprintln!("rast-browser-stream: audio: {e}");
                *failed = true;
                if let Some(encoder) = opus.take() {
                    encoder.stop();
                }
            }
        });
    }
}

/// Starts the drain on its own thread: Opus packets go to `tap`'s listener.
pub fn spawn(
    path: std::path::PathBuf,
    stop: Arc<AtomicBool>,
    tap: Arc<Tap>,
) -> std::thread::JoinHandle<()> {
    std::thread::Builder::new()
        .name("audio".into())
        .spawn(move || {
            let mut run = Run {
                tap,
                frames: Frames::default(),
                opus: None,
                failed: false,
                listening: false,
            };
            drain(&path, &stop, |pcm| run.on_pcm(pcm));
            if let Some(opus) = run.opus.take() {
                opus.stop();
            }
        })
        .expect("a thread")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write as _;
    use std::sync::Mutex;

    fn fifo(dir: &Path) -> std::path::PathBuf {
        let path = dir.join("pcm");
        let c = std::ffi::CString::new(path.to_str().unwrap()).unwrap();
        // SAFETY: a plain mkfifo with a NUL-terminated path.
        assert_eq!(unsafe { libc::mkfifo(c.as_ptr(), 0o600) }, 0);
        path
    }

    #[test]
    fn the_fifo_is_read_and_a_writer_never_blocks() {
        let dir = tempfile::tempdir().unwrap();
        let path = fifo(dir.path());
        let stop = Arc::new(AtomicBool::new(false));
        let got = Arc::new(Mutex::new(0usize));
        let reader = {
            let (path, stop, got) = (path.clone(), stop.clone(), got.clone());
            std::thread::spawn(move || drain(&path, &stop, |pcm| *got.lock().unwrap() += pcm.len()))
        };
        // More than a pipe holds (64 KiB): a blocked reader would stall this.
        let mut writer = std::fs::OpenOptions::new().write(true).open(&path).unwrap();
        for _ in 0..40 {
            writer.write_all(&[1u8; 16 * 1024]).unwrap();
        }
        drop(writer);
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while *got.lock().unwrap() < 40 * 16 * 1024 && std::time::Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(20));
        }
        stop.store(true, Ordering::Relaxed);
        reader.join().unwrap();
        assert_eq!(*got.lock().unwrap(), 40 * 16 * 1024);
    }

    #[test]
    fn a_file_or_link_in_place_of_the_fifo_is_not_read() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("file");
        std::fs::write(&file, b"x").unwrap();
        assert!(open_fifo(&file).is_none());
        assert!(open_fifo(&dir.path().join("missing")).is_none());
        let path = fifo(dir.path());
        assert!(open_fifo(&path).is_some());
        let link = dir.path().join("link");
        std::os::unix::fs::symlink(&path, &link).unwrap();
        assert!(open_fifo(&link).is_none());
    }

    fn tone(frames: usize) -> Vec<u8> {
        let mut pcm = Vec::with_capacity(frames * FRAME_BYTES);
        for i in 0..frames * FRAME_BYTES / 4 {
            let v = ((i as f64 * 440.0 * 2.0 * std::f64::consts::PI / RATE as f64).sin() * 8000.0)
                as i16;
            pcm.extend_from_slice(&v.to_le_bytes());
            pcm.extend_from_slice(&v.to_le_bytes());
        }
        pcm
    }

    fn count(frames: &mut Frames, pcm: &[u8]) -> usize {
        let mut n = 0;
        frames.push(pcm, |frame| {
            assert_eq!(frame.len(), FRAME_BYTES);
            n += 1;
        });
        n
    }

    #[test]
    fn sound_is_cut_into_whole_20_ms_frames() {
        let mut frames = Frames::default();
        let pcm = tone(3);
        assert_eq!(count(&mut frames, &pcm[..FRAME_BYTES * 3 / 2]), 1);
        assert_eq!(
            count(&mut frames, &pcm[FRAME_BYTES * 3 / 2..FRAME_BYTES * 5 / 2]),
            1
        );
        assert_eq!(count(&mut frames, &pcm[FRAME_BYTES * 5 / 2..]), 1);
        frames.reset();
        assert_eq!(count(&mut frames, &pcm[..FRAME_BYTES / 2]), 0);
    }

    #[test]
    fn silence_goes_on_only_for_the_hangover() {
        let mut frames = Frames::default();
        let silence = vec![0u8; FRAME_BYTES * 40];
        assert_eq!(
            count(&mut frames, &silence),
            0,
            "silence at the start is dropped"
        );
        assert_eq!(count(&mut frames, &tone(2)), 2);
        assert_eq!(count(&mut frames, &silence), HANGOVER as usize);
        assert_eq!(count(&mut frames, &silence), 0);
        assert_eq!(count(&mut frames, &tone(1)), 1);
    }

    #[test]
    fn a_listener_is_cleared_only_by_its_own_connection() {
        let tap = Tap::default();
        let got = Arc::new(Mutex::new(Vec::new()));
        let sink = got.clone();
        tap.set(
            1,
            Arc::new(move |p: &[u8]| sink.lock().unwrap().push(p.to_vec())),
        );
        tap.send(&[1]);
        tap.clear(2);
        assert!(tap.is_on());
        tap.send(&[2]);
        tap.clear(1);
        assert!(!tap.is_on());
        tap.send(&[3]);
        assert_eq!(*got.lock().unwrap(), vec![vec![1], vec![2]]);
    }

    #[test]
    fn opus_packets_come_out_of_the_frames() {
        crate::encoder::init().unwrap();
        let packets = Arc::new(Mutex::new(Vec::<usize>::new()));
        let sink = packets.clone();
        let mut opus = Opus::start(move |p| sink.lock().unwrap().push(p.len())).unwrap();
        let pcm = tone(25);
        for frame in pcm.chunks(FRAME_BYTES) {
            opus.push(frame).unwrap();
        }
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while packets.lock().unwrap().len() < 20 && std::time::Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(20));
        }
        opus.stop();
        let packets = packets.lock().unwrap();
        assert!(packets.len() >= 20, "{} packets", packets.len());
        // 96 kbit/s in 20 ms frames: about 240 bytes each.
        assert!(packets.iter().all(|&n| n > 0 && n < 1500), "{packets:?}");
    }

    #[test]
    fn sound_in_the_pipe_reaches_the_listener_as_opus_only_while_one_listens() {
        crate::encoder::init().unwrap();
        let dir = tempfile::tempdir().unwrap();
        let path = fifo(dir.path());
        let stop = Arc::new(AtomicBool::new(false));
        let tap = Arc::new(Tap::default());
        let packets = Arc::new(Mutex::new(0usize));
        let handle = spawn(path.clone(), stop.clone(), tap.clone());
        let mut writer = std::fs::OpenOptions::new().write(true).open(&path).unwrap();
        // Nobody listens: read and dropped.
        writer.write_all(&tone(10)).unwrap();
        std::thread::sleep(Duration::from_millis(100));
        let sink = packets.clone();
        tap.set(7, Arc::new(move |_p: &[u8]| *sink.lock().unwrap() += 1));
        writer.write_all(&tone(25)).unwrap();
        writer.write_all(&vec![0u8; FRAME_BYTES * 100]).unwrap();
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while *packets.lock().unwrap() < 25 + HANGOVER as usize - 5
            && std::time::Instant::now() < deadline
        {
            std::thread::sleep(Duration::from_millis(20));
        }
        std::thread::sleep(Duration::from_millis(200));
        let got = *packets.lock().unwrap();
        // The tone and the hangover, not the long silence (Opus holds a
        // frame or two back).
        assert!(
            (25 + HANGOVER as usize - 5..=25 + HANGOVER as usize + 1).contains(&got),
            "{got} packets"
        );
        tap.clear(7);
        stop.store(true, Ordering::Relaxed);
        drop(writer);
        handle.join().unwrap();
    }

    #[test]
    fn a_missing_pipe_ends_with_the_stop_flag() {
        let stop = Arc::new(AtomicBool::new(false));
        let handle = spawn(
            std::path::PathBuf::from("/nonexistent/pcm"),
            stop.clone(),
            Arc::new(Tap::default()),
        );
        std::thread::sleep(Duration::from_millis(50));
        stop.store(true, Ordering::Relaxed);
        handle.join().unwrap();
    }
}
