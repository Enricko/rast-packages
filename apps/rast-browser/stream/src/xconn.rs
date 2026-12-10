//! The connection to X (pure Rust, x11rb): the peer check, the cookie,
//! XTest input, MIT-SHM capture, XDamage and XFixes cursor shapes.
//!
//! Xvfb's socket (`X0`) and cookie (`Xauthority`) are in the folder RAST binds
//! at `/run/session/x11`. Everything that comes from X (pixels, cursor
//! images) is untrusted input of bounded size.

use crate::input::{InputEvent, Op, Translator};
use std::error::Error;
use std::io::Read as _;
use std::os::fd::{AsRawFd as _, FromRawFd as _, OwnedFd, RawFd};
use std::os::unix::fs::{MetadataExt as _, OpenOptionsExt as _};
use std::os::unix::net::UnixStream;
use std::path::Path;
use x11rb::connection::Connection as _;
use x11rb::protocol::Event;
use x11rb::protocol::damage::{self, ConnectionExt as _};
use x11rb::protocol::shm::{self, ConnectionExt as _};
use x11rb::protocol::xfixes::{self, ConnectionExt as _};
use x11rb::protocol::xproto;
use x11rb::protocol::xtest::ConnectionExt as _;
use x11rb::rust_connection::{DefaultStream, RustConnection};

pub type XError = Box<dyn Error + Send + Sync>;
pub type XResult<T> = Result<T, XError>;

/// The cookie file is a few dozen bytes; anything longer is not read.
const XAUTHORITY_CAP: u64 = 64 * 1024;
/// The largest cursor shape sent (width and height).
pub const CURSOR_MAX: u16 = 128;

fn err(message: impl Into<String>) -> XError {
    message.into().into()
}

// ------------------------------------------------------------ Xauthority

/// One entry of an Xauthority file.
#[derive(Debug, PartialEq, Eq)]
pub struct AuthEntry {
    pub family: u16,
    pub address: Vec<u8>,
    pub number: Vec<u8>,
    pub name: Vec<u8>,
    pub data: Vec<u8>,
}

/// Reads the entries of an Xauthority file: `u16` family, then address,
/// display number, name and data, each with a `u16` length. A cut-off tail
/// ends the list.
pub fn parse_xauthority(bytes: &[u8]) -> Vec<AuthEntry> {
    fn take<'a>(bytes: &mut &'a [u8], n: usize) -> Option<&'a [u8]> {
        if bytes.len() < n {
            return None;
        }
        let (head, tail) = bytes.split_at(n);
        *bytes = tail;
        Some(head)
    }
    fn counted(bytes: &mut &[u8]) -> Option<Vec<u8>> {
        let n = take(bytes, 2)?;
        let n = usize::from(u16::from_be_bytes([n[0], n[1]]));
        take(bytes, n).map(<[u8]>::to_vec)
    }
    let mut rest = bytes;
    let mut out = Vec::new();
    while !rest.is_empty() {
        let entry = (|| {
            let family = take(&mut rest, 2)?;
            Some(AuthEntry {
                family: u16::from_be_bytes([family[0], family[1]]),
                address: counted(&mut rest)?,
                number: counted(&mut rest)?,
                name: counted(&mut rest)?,
                data: counted(&mut rest)?,
            })
        })();
        match entry {
            Some(entry) => out.push(entry),
            None => break,
        }
    }
    out
}

/// The `MIT-MAGIC-COOKIE-1` entry for display `number` (any host; an entry
/// without a number fits every display): `(name, data)`.
pub fn cookie_for(bytes: &[u8], number: &str) -> Option<(Vec<u8>, Vec<u8>)> {
    parse_xauthority(bytes)
        .into_iter()
        .find(|e| {
            e.name == b"MIT-MAGIC-COOKIE-1"
                && (e.number == number.as_bytes() || e.number.is_empty())
        })
        .map(|e| (e.name, e.data))
}

// ------------------------------------------------------------ peers

/// The uid of the process at the other end of a Unix socket (`SO_PEERCRED`).
pub fn peer_uid(fd: RawFd) -> std::io::Result<u32> {
    let mut cred = libc::ucred {
        pid: 0,
        uid: 0,
        gid: 0,
    };
    let mut len = std::mem::size_of::<libc::ucred>() as libc::socklen_t;
    // SAFETY: `cred` and `len` are valid for the call and `len` is its size.
    let rc = unsafe {
        libc::getsockopt(
            fd,
            libc::SOL_SOCKET,
            libc::SO_PEERCRED,
            std::ptr::addr_of_mut!(cred).cast(),
            &mut len,
        )
    };
    if rc == 0 {
        Ok(cred.uid)
    } else {
        Err(std::io::Error::last_os_error())
    }
}

/// The cookie file's bytes: a regular file of the browser user's, opened
/// without following a link and without waiting on a pipe.
fn read_cookie_file(path: &Path, owner: u32) -> XResult<Vec<u8>> {
    let file = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC)
        .open(path)
        .map_err(|e| err(format!("the X cookie file is unreadable ({})", e.kind())))?;
    let meta = file
        .metadata()
        .map_err(|e| err(format!("the X cookie file is unreadable ({})", e.kind())))?;
    if !meta.file_type().is_file() || meta.uid() != owner || meta.len() > XAUTHORITY_CAP {
        return Err(err(
            "the X cookie file is not a small regular file of the browser user's",
        ));
    }
    let mut cookie = Vec::new();
    file.take(XAUTHORITY_CAP)
        .read_to_end(&mut cookie)
        .map_err(|e| err(format!("the X cookie file is unreadable ({})", e.kind())))?;
    Ok(cookie)
}

/// A connection to X, with a handle that ends it from another thread.
pub struct XSock {
    pub conn: RustConnection,
    closer: UnixStream,
}

impl XSock {
    /// Connects to `<dir>/X0` as display `:0`: the socket's other end must
    /// belong to `expected_uid` (the browser user), the cookie comes from
    /// `<dir>/Xauthority`.
    pub fn connect(dir: &Path, expected_uid: u32) -> XResult<Self> {
        let stream = UnixStream::connect(dir.join("X0"))
            .map_err(|e| err(format!("the X socket is unreachable ({})", e.kind())))?;
        let uid = peer_uid(stream.as_raw_fd())?;
        if uid != expected_uid {
            return Err(err(
                "the X socket belongs to another user than the browser's",
            ));
        }
        let cookie = read_cookie_file(&dir.join("Xauthority"), expected_uid)?;
        let (name, data) = cookie_for(&cookie, "0")
            .ok_or_else(|| err("the X cookie file has no cookie for display 0"))?;
        let closer = stream.try_clone()?;
        let (stream, _) = DefaultStream::from_unix_stream(stream)?;
        let conn = RustConnection::connect_to_stream_with_auth_info(stream, 0, name, data)
            .map_err(|e| err(format!("X refused the connection ({e})")))?;
        Ok(Self { conn, closer })
    }

    /// A connection to a test X server started with `-ac` (no cookie).
    #[cfg(test)]
    pub fn open_unauthenticated(socket: &Path) -> XResult<Self> {
        let stream = UnixStream::connect(socket)?;
        let closer = stream.try_clone()?;
        let (stream, _) = DefaultStream::from_unix_stream(stream)?;
        let conn = RustConnection::connect_to_stream(stream, 0)?;
        Ok(Self { conn, closer })
    }

    /// A handle that ends the connection (a blocked `wait_for_event` fails).
    pub fn closer(&self) -> XResult<UnixStream> {
        Ok(self.closer.try_clone()?)
    }

    pub fn root(&self) -> u32 {
        self.conn.setup().roots[0].root
    }

    /// The screen's size.
    pub fn size(&self) -> (u16, u16) {
        let screen = &self.conn.setup().roots[0];
        (screen.width_in_pixels, screen.height_in_pixels)
    }
}

// ------------------------------------------------------------ input

/// XTest: runs what the [`Translator`] makes of the window's events.
pub struct XInput {
    sock: XSock,
    translator: Translator,
}

impl XInput {
    pub fn new(sock: XSock) -> XResult<Self> {
        sock.conn.xtest_get_version(2, 2)?.reply()?;
        let (w, h) = sock.size();
        Ok(Self {
            translator: Translator::new(w, h),
            sock,
        })
    }

    pub fn size(&self) -> (u16, u16) {
        self.sock.size()
    }

    pub fn handle(&mut self, event: &InputEvent, now_ms: f64) -> XResult<()> {
        let ops = self.translator.translate(event, now_ms);
        self.run(&ops)
    }

    pub fn release_all(&mut self) -> XResult<()> {
        let ops = self.translator.release_all();
        self.run(&ops)
    }

    /// Ctrl+V (see [`Translator::paste`]).
    pub fn paste(&mut self, now_ms: f64) -> XResult<()> {
        let ops = self.translator.paste(now_ms);
        self.run(&ops)
    }

    fn run(&self, ops: &[Op]) -> XResult<()> {
        if ops.is_empty() {
            return Ok(());
        }
        let root = self.sock.root();
        for op in ops {
            let (kind, detail, x, y) = match *op {
                Op::Motion { x, y } => (xproto::MOTION_NOTIFY_EVENT, 0, x, y),
                Op::Button { detail, press } => (
                    if press {
                        xproto::BUTTON_PRESS_EVENT
                    } else {
                        xproto::BUTTON_RELEASE_EVENT
                    },
                    detail,
                    0,
                    0,
                ),
                Op::Key { keycode, press } => (
                    if press {
                        xproto::KEY_PRESS_EVENT
                    } else {
                        xproto::KEY_RELEASE_EVENT
                    },
                    keycode,
                    0,
                    0,
                ),
            };
            self.sock
                .conn
                .xtest_fake_input(kind, detail, 0, root, x, y, 0)?;
        }
        self.sock.conn.flush()?;
        Ok(())
    }
}

// ------------------------------------------------------------ capture

struct ShmMap {
    ptr: *mut u8,
    len: usize,
}

// SAFETY: the mapping is private to its owner; the struct only hands out
// reads through `&self`, and nothing else keeps the pointer.
unsafe impl Send for ShmMap {}

impl Drop for ShmMap {
    fn drop(&mut self) {
        // SAFETY: `ptr` and `len` are what `mmap` returned and asked for.
        unsafe { libc::munmap(self.ptr.cast(), self.len) };
    }
}

/// Full-screen grabs through a memfd shared with X (MIT-SHM, attached by
/// descriptor), BGRx.
pub struct Capture {
    sock: XSock,
    root: u32,
    width: u16,
    height: u16,
    seg: shm::Seg,
    map: ShmMap,
}

impl Capture {
    pub fn new(sock: XSock) -> XResult<Self> {
        let (width, height) = sock.size();
        let setup = sock.conn.setup();
        let screen = &setup.roots[0];
        let format = setup
            .pixmap_formats
            .iter()
            .find(|f| f.depth == screen.root_depth);
        if screen.root_depth != 24
            || format.is_none_or(|f| f.bits_per_pixel != 32)
            || setup.image_byte_order != xproto::ImageOrder::LSB_FIRST
        {
            return Err(err("the screen is not 24-bit BGRx"));
        }
        let len = usize::from(width) * usize::from(height) * 4;
        sock.conn.shm_query_version()?.reply()?;
        // SAFETY: a plain syscall with a valid NUL-terminated name.
        let raw = unsafe {
            libc::memfd_create(
                c"rast-capture".as_ptr(),
                libc::MFD_CLOEXEC | libc::MFD_ALLOW_SEALING,
            )
        };
        if raw < 0 {
            return Err(err("memfd_create failed"));
        }
        // SAFETY: `raw` is a new descriptor nothing else owns.
        let fd = unsafe { OwnedFd::from_raw_fd(raw) };
        // SAFETY: valid descriptor, `len` is the size of the file we want.
        if unsafe { libc::ftruncate(fd.as_raw_fd(), len as libc::off_t) } != 0 {
            return Err(err("the capture buffer could not be sized"));
        }
        // X gets the descriptor: sealed, it cannot shrink the file under
        // our mapping (a read past its end would be SIGBUS).
        // SAFETY: valid descriptor, plain fcntl.
        if unsafe {
            libc::fcntl(
                fd.as_raw_fd(),
                libc::F_ADD_SEALS,
                libc::F_SEAL_SHRINK | libc::F_SEAL_GROW | libc::F_SEAL_SEAL,
            )
        } != 0
        {
            return Err(err("the capture buffer could not be sealed"));
        }
        // SAFETY: a shared read mapping of the memfd just sized to `len`.
        let ptr = unsafe {
            libc::mmap(
                std::ptr::null_mut(),
                len,
                libc::PROT_READ,
                libc::MAP_SHARED,
                fd.as_raw_fd(),
                0,
            )
        };
        if ptr == libc::MAP_FAILED {
            return Err(err("the capture buffer could not be mapped"));
        }
        let map = ShmMap {
            ptr: ptr.cast(),
            len,
        };
        let seg = sock.conn.generate_id()?;
        // X gets its own copy of the descriptor; the read-write side is X's.
        shm::attach_fd(&sock.conn, seg, fd, false)?.check()?;
        Ok(Self {
            root: screen.root,
            width,
            height,
            seg,
            map,
            sock,
        })
    }

    pub fn size(&self) -> (u16, u16) {
        (self.width, self.height)
    }

    /// Grabs the whole screen; the slice is valid until the next grab.
    pub fn grab(&mut self) -> XResult<&[u8]> {
        shm::get_image(
            &self.sock.conn,
            self.root,
            0,
            0,
            self.width,
            self.height,
            u32::MAX,
            u8::from(xproto::ImageFormat::Z_PIXMAP),
            self.seg,
            0,
        )?
        .reply()?;
        // SAFETY: the mapping is `len` bytes, alive as long as `self`, and X
        // finished writing it when the reply came.
        Ok(unsafe { std::slice::from_raw_parts(self.map.ptr, self.map.len) })
    }
}

// ------------------------------------------------------------ events

/// A cursor shape, straight alpha.
#[derive(Debug, PartialEq, Eq)]
pub struct CursorShape {
    pub serial: u32,
    pub width: u16,
    pub height: u16,
    pub xhot: u16,
    pub yhot: u16,
    pub rgba: Vec<u8>,
}

/// Premultiplied ARGB (what XFixes returns) to straight RGBA bytes.
pub fn argb_to_rgba(pixels: &[u32]) -> Vec<u8> {
    let mut out = Vec::with_capacity(pixels.len() * 4);
    for &p in pixels {
        let a = (p >> 24) & 0xFF;
        let unmul = |c: u32| -> u8 {
            (c * 255 + a / 2)
                .checked_div(a)
                .map_or(0, |v| v.min(255) as u8)
        };
        out.extend_from_slice(&[
            unmul((p >> 16) & 0xFF),
            unmul((p >> 8) & 0xFF),
            unmul(p & 0xFF),
            a as u8,
        ]);
    }
    out
}

/// Where damage and cursor changes of one X connection go.
pub trait EventSink {
    /// Something on the screen changed.
    fn damage(&mut self);
    /// The pointer's shape (at most 128 x 128) is this one.
    fn cursor(&mut self, shape: CursorShape);
}

fn read_cursor(sock: &XSock) -> XResult<Option<CursorShape>> {
    let reply = sock.conn.xfixes_get_cursor_image()?.reply()?;
    let (w, h) = (reply.width, reply.height);
    if w == 0
        || h == 0
        || w > CURSOR_MAX
        || h > CURSOR_MAX
        || reply.cursor_image.len() != usize::from(w) * usize::from(h)
    {
        return Ok(None);
    }
    Ok(Some(CursorShape {
        serial: reply.cursor_serial,
        width: w,
        height: h,
        xhot: reply.xhot,
        yhot: reply.yhot,
        rgba: argb_to_rgba(&reply.cursor_image),
    }))
}

/// Watches the root for damage and the pointer for new shapes until the
/// connection ends (its closer was used). Returns the reason.
pub fn watch(sock: &XSock, sink: &mut dyn EventSink) -> XResult<()> {
    let conn = &sock.conn;
    let root = sock.root();
    conn.damage_query_version(1, 1)?.reply()?;
    conn.xfixes_query_version(5, 0)?.reply()?;
    let id = conn.generate_id()?;
    // Bounding box, re-armed on every event: the spike found NonEmpty did not fire again.
    conn.damage_create(id, root, damage::ReportLevel::BOUNDING_BOX)?
        .check()?;
    conn.xfixes_select_cursor_input(root, xfixes::CursorNotifyMask::DISPLAY_CURSOR)?
        .check()?;
    if let Some(shape) = read_cursor(sock)? {
        sink.cursor(shape);
    }
    loop {
        let mut event = Some(conn.wait_for_event()?);
        let (mut changed, mut cursor) = (false, false);
        while let Some(e) = event {
            match e {
                Event::DamageNotify(_) => changed = true,
                Event::XfixesCursorNotify(_) => cursor = true,
                _ => {}
            }
            event = conn.poll_for_event()?;
        }
        if changed {
            // Re-arm first: damage drawn after this is reported again.
            conn.damage_subtract(id, x11rb::NONE, x11rb::NONE)?;
            conn.flush()?;
            sink.damage();
        }
        if cursor && let Some(shape) = read_cursor(sock)? {
            sink.cursor(shape);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// What RAST writes (`xauthority_entry` in src/sessions/browser.rs).
    fn entry(host: &str, number: &str, cookie: &[u8; 16]) -> Vec<u8> {
        fn counted(out: &mut Vec<u8>, bytes: &[u8]) {
            out.extend_from_slice(&(bytes.len() as u16).to_be_bytes());
            out.extend_from_slice(bytes);
        }
        let mut out = 256u16.to_be_bytes().to_vec();
        counted(&mut out, host.as_bytes());
        counted(&mut out, number.as_bytes());
        counted(&mut out, b"MIT-MAGIC-COOKIE-1");
        counted(&mut out, cookie);
        out
    }

    #[test]
    fn the_cookie_file_must_be_a_small_regular_file_of_the_browser_user() {
        let dir = tempfile::tempdir().unwrap();
        // SAFETY: getuid never fails.
        let me = unsafe { libc::getuid() };
        let file = dir.path().join("Xauthority");
        std::fs::write(&file, entry("host", "0", &[7; 16])).unwrap();
        assert!(read_cookie_file(&file, me).is_ok());
        assert!(read_cookie_file(&file, me.wrapping_add(1)).is_err());
        let link = dir.path().join("link");
        std::os::unix::fs::symlink(&file, &link).unwrap();
        assert!(read_cookie_file(&link, me).is_err());
        let fifo = dir.path().join("fifo");
        let name = std::ffi::CString::new(fifo.as_os_str().as_encoded_bytes()).unwrap();
        // SAFETY: a valid NUL-terminated path.
        assert_eq!(unsafe { libc::mkfifo(name.as_ptr(), 0o600) }, 0);
        // A pipe with no writer is refused at once rather than waited on.
        assert!(read_cookie_file(&fifo, me).is_err());
        let big = dir.path().join("big");
        std::fs::write(&big, vec![0; XAUTHORITY_CAP as usize + 1]).unwrap();
        assert!(read_cookie_file(&big, me).is_err());
    }

    #[test]
    fn the_cookie_comes_out_of_rasts_entry() {
        let bytes = entry("host", "0", &[7; 16]);
        let entries = parse_xauthority(&bytes);
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].family, 0x0100);
        assert_eq!(entries[0].address, b"host");
        assert_eq!(
            cookie_for(&bytes, "0"),
            Some((b"MIT-MAGIC-COOKIE-1".to_vec(), vec![7; 16]))
        );
    }

    #[test]
    fn the_entry_for_display_zero_is_picked_whatever_the_host() {
        let mut bytes = entry("a", "1", &[1; 16]);
        bytes.extend(entry("some-other-host", "0", &[2; 16]));
        bytes.extend(entry("c", "0", &[3; 16]));
        assert_eq!(cookie_for(&bytes, "0").unwrap().1, vec![2; 16]);
        assert_eq!(cookie_for(&bytes, "1").unwrap().1, vec![1; 16]);
        assert_eq!(cookie_for(&bytes, "5"), None);
        // An entry without a display number fits any display.
        assert_eq!(
            cookie_for(&entry("h", "", &[9; 16]), "0").unwrap().1,
            vec![9; 16]
        );
    }

    #[test]
    fn a_cut_off_or_odd_file_gives_what_is_whole() {
        let bytes = entry("host", "0", &[7; 16]);
        assert_eq!(cookie_for(&bytes[..bytes.len() - 1], "0"), None);
        assert!(parse_xauthority(&[]).is_empty());
        assert!(parse_xauthority(&[1]).is_empty());
        let mut two = entry("h", "0", &[1; 16]);
        two.extend(&entry("h", "1", &[2; 16])[..10]);
        assert_eq!(parse_xauthority(&two).len(), 1);
        // A length field that points far past the end.
        assert!(parse_xauthority(&[1, 0, 0xFF, 0xFF, 1, 2]).is_empty());
        // Another scheme's entry is no cookie.
        let mut other = Vec::new();
        other.extend_from_slice(&256u16.to_be_bytes());
        for field in [&b"h"[..], b"0", b"XDM-AUTHORIZATION-1", &[0; 16]] {
            other.extend_from_slice(&(field.len() as u16).to_be_bytes());
            other.extend_from_slice(field);
        }
        assert_eq!(cookie_for(&other, "0"), None);
    }

    #[test]
    fn cursor_pixels_become_straight_rgba() {
        // Opaque red, half-transparent premultiplied white-ish, transparent.
        let px = [
            0xFF_FF_00_00u32,
            0x80_80_80_80,
            0x00_12_34_56,
            0x40_10_20_30,
        ];
        let rgba = argb_to_rgba(&px);
        assert_eq!(&rgba[0..4], [255, 0, 0, 255]);
        assert_eq!(&rgba[4..8], [255, 255, 255, 128]);
        assert_eq!(&rgba[8..12], [0, 0, 0, 0]);
        assert_eq!(&rgba[12..16], [64, 128, 191, 64]);
        // Broken premultiplication never overflows.
        assert_eq!(&argb_to_rgba(&[0x01_FF_FF_FF])[..4], [255, 255, 255, 1]);
    }

    #[test]
    fn the_peer_of_a_socket_pair_is_this_process() {
        let (a, _b) = UnixStream::pair().unwrap();
        // SAFETY: getuid never fails.
        assert_eq!(peer_uid(a.as_raw_fd()).unwrap(), unsafe { libc::getuid() });
    }
}
