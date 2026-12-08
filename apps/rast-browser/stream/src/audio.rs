//! The audio FIFO: PulseAudio's pipe sink writes s16le 48 kHz stereo into
//! `/run/session/audio/pcm`. The program reads it all the time, so
//! PulseAudio never blocks on a full pipe; the bytes go to a sink. Today the
//! sink drops them; task 21 plugs Opus encoding in here.

use std::os::fd::{AsRawFd as _, FromRawFd as _, OwnedFd};
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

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

/// Starts the drain on its own thread; the sink drops what it reads.
pub fn spawn(path: std::path::PathBuf, stop: Arc<AtomicBool>) -> std::thread::JoinHandle<()> {
    std::thread::Builder::new()
        .name("audio".into())
        .spawn(move || drain(&path, &stop, |_pcm| {}))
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

    #[test]
    fn a_missing_pipe_ends_with_the_stop_flag() {
        let stop = Arc::new(AtomicBool::new(false));
        let handle = spawn(std::path::PathBuf::from("/nonexistent/pcm"), stop.clone());
        std::thread::sleep(Duration::from_millis(50));
        stop.store(true, Ordering::Relaxed);
        handle.join().unwrap();
    }
}
