//! The clipboard (`docs/BROWSER-DESIGN.md` §7), plain text both ways, at
//! most [`CAP`] bytes.
//!
//! - Device → page: the window sends the text it was given on the paste
//!   shortcut. This connection then owns X's `CLIPBOARD` with that text,
//!   and the caller types Ctrl+V.
//! - Page → device: XFixes says when another client (Chrome) takes
//!   `CLIPBOARD`. Its text is asked for as `UTF8_STRING` and goes to the
//!   window.
//!
//! An owner answering with `INCR` (an incremental transfer) is passed over.
//! Chrome uses it only above its largest request, far over [`CAP`]. Nothing
//! read or owned here goes to a log.

use crate::xconn::{XError, XResult, XSock};
use std::sync::{Arc, Mutex};
use x11rb::connection::{Connection, RequestConnection};
use x11rb::protocol::Event;
use x11rb::protocol::xfixes::{self, ConnectionExt as _};
use x11rb::protocol::xproto::{
    self, AtomEnum, ConnectionExt as _, CreateWindowAux, EventMask, PropMode, WindowClass,
};
use x11rb::wrapper::ConnectionExt as _;

/// The longest text taken either way (bytes of UTF-8).
pub const CAP: usize = 1024 * 1024;

fn err(message: &str) -> XError {
    message.into()
}

#[derive(Debug, Clone, Copy)]
struct Atoms {
    clipboard: u32,
    targets: u32,
    utf8: u32,
    text: u32,
    mime: u32,
    incr: u32,
    /// Where an owner puts the text we ask for.
    landing: u32,
}

/// What a request for our text gets: the property's type and bytes, or
/// `None` (refused).
fn answer_for(atoms: &Atoms, target: u32, text: &[u8]) -> Option<(u32, Answer)> {
    if target == atoms.targets {
        let list = vec![atoms.targets, atoms.utf8, atoms.text, atoms.mime];
        Some((AtomEnum::ATOM.into(), Answer::Atoms(list)))
    } else if target == atoms.utf8 || target == atoms.text {
        Some((atoms.utf8, Answer::Bytes(text.to_vec())))
    } else if target == atoms.mime {
        Some((atoms.mime, Answer::Bytes(text.to_vec())))
    } else {
        None
    }
}

#[derive(Debug, PartialEq)]
enum Answer {
    Atoms(Vec<u32>),
    Bytes(Vec<u8>),
}

/// The text of a property read in one piece: `None` when it is `INCR`, of
/// another type, cut short (more than [`CAP`]) or empty.
fn text_of(atoms: &Atoms, kind: u32, format: u8, bytes_after: u32, value: &[u8]) -> Option<String> {
    if kind == atoms.incr || bytes_after > 0 || value.is_empty() || value.len() > CAP || format != 8
    {
        return None;
    }
    if kind != atoms.utf8 && kind != atoms.mime && kind != u32::from(AtomEnum::STRING) {
        return None;
    }
    Some(String::from_utf8_lossy(value).into_owned())
}

/// This connection's clipboard: shared by the reader (which owns text) and
/// the `clipboard` thread (which answers and watches).
pub struct Clipboard {
    sock: XSock,
    window: u32,
    atoms: Atoms,
    /// The text this connection owns `CLIPBOARD` with.
    ours: Mutex<Option<Arc<Vec<u8>>>>,
}

impl Clipboard {
    pub fn new(sock: XSock) -> XResult<Self> {
        let conn = &sock.conn;
        conn.xfixes_query_version(5, 0)?.reply()?;
        let atom =
            |name: &[u8]| -> XResult<u32> { Ok(conn.intern_atom(false, name)?.reply()?.atom) };
        let atoms = Atoms {
            clipboard: atom(b"CLIPBOARD")?,
            targets: atom(b"TARGETS")?,
            utf8: atom(b"UTF8_STRING")?,
            text: atom(b"TEXT")?,
            mime: atom(b"text/plain;charset=utf-8")?,
            incr: atom(b"INCR")?,
            landing: atom(b"RAST_CLIPBOARD")?,
        };
        let window = conn.generate_id()?;
        conn.create_window(
            0,
            window,
            sock.root(),
            -10,
            -10,
            1,
            1,
            0,
            WindowClass::INPUT_ONLY,
            x11rb::COPY_FROM_PARENT,
            &CreateWindowAux::new(),
        )?
        .check()?;
        conn.xfixes_select_selection_input(
            window,
            atoms.clipboard,
            xfixes::SelectionEventMask::SET_SELECTION_OWNER,
        )?
        .check()?;
        Ok(Self {
            sock,
            window,
            atoms,
            ours: Mutex::new(None),
        })
    }

    /// Owns `CLIPBOARD` with `text` (the device's, for a paste).
    pub fn own(&self, text: &str) -> XResult<()> {
        let conn = &self.sock.conn;
        if text.is_empty() || text.len() > CAP || text.len() + 4096 > conn.maximum_request_bytes() {
            return Err(err("the text is empty or too long"));
        }
        // Owner first, text after: a `SelectionClear` still queued from an
        // earlier copy then finds us the owner and keeps the text (`watch`).
        // Chrome asks only after the caller's Ctrl+V, after this returns.
        conn.set_selection_owner(self.window, self.atoms.clipboard, x11rb::CURRENT_TIME)?
            .check()?;
        if self.owner()? != self.window {
            return Err(err("X kept another owner"));
        }
        self.set_ours(Some(Arc::new(text.as_bytes().to_vec())));
        Ok(())
    }

    fn owner(&self) -> XResult<u32> {
        Ok(self
            .sock
            .conn
            .get_selection_owner(self.atoms.clipboard)?
            .reply()?
            .owner)
    }

    fn set_ours(&self, text: Option<Arc<Vec<u8>>>) {
        *self
            .ours
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = text;
    }

    /// Answers for the text owned and passes every text another client
    /// copies to `copied`, until the connection ends (its closer).
    pub fn watch(&self, copied: &mut dyn FnMut(String)) -> XResult<()> {
        let conn = &self.sock.conn;
        let atoms = &self.atoms;
        loop {
            match conn.wait_for_event()? {
                Event::SelectionRequest(e) => self.answer(&e)?,
                Event::SelectionClear(e) if e.selection == atoms.clipboard => {
                    // A late clear from before the newest `own` is not ours.
                    if self.owner()? != self.window {
                        self.set_ours(None);
                    }
                }
                Event::XfixesSelectionNotify(e)
                    if e.selection == atoms.clipboard
                        && e.owner != self.window
                        && e.owner != x11rb::NONE =>
                {
                    conn.convert_selection(
                        self.window,
                        atoms.clipboard,
                        atoms.utf8,
                        atoms.landing,
                        e.selection_timestamp,
                    )?;
                    conn.flush()?;
                }
                Event::SelectionNotify(e)
                    if e.requestor == self.window
                        && e.selection == atoms.clipboard
                        && e.property == atoms.landing =>
                {
                    let words = u32::try_from(CAP / 4 + 1).unwrap_or(u32::MAX);
                    let reply = conn
                        .get_property(true, self.window, atoms.landing, AtomEnum::ANY, 0, words)?
                        .reply()?;
                    if let Some(text) = text_of(
                        atoms,
                        reply.type_,
                        reply.format,
                        reply.bytes_after,
                        &reply.value,
                    ) {
                        copied(text);
                    } else if reply.bytes_after > 0 {
                        // The rest of a long text: let it go.
                        conn.delete_property(self.window, atoms.landing)?;
                        conn.flush()?;
                    }
                }
                _ => {}
            }
        }
    }

    /// Another client (Chrome) asks for the text this connection owns.
    fn answer(&self, e: &xproto::SelectionRequestEvent) -> XResult<()> {
        let conn = &self.sock.conn;
        let ours = self
            .ours
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone();
        // An old client names no property: the target is used (ICCCM).
        let property = if e.property == x11rb::NONE {
            e.target
        } else {
            e.property
        };
        let answer = ours
            .filter(|_| e.selection == self.atoms.clipboard && e.owner == self.window)
            .and_then(|text| answer_for(&self.atoms, e.target, &text));
        let given = match answer {
            Some((kind, Answer::Atoms(list))) => {
                conn.change_property32(PropMode::REPLACE, e.requestor, property, kind, &list)?;
                property
            }
            Some((kind, Answer::Bytes(bytes))) => {
                conn.change_property8(PropMode::REPLACE, e.requestor, property, kind, &bytes)?;
                property
            }
            None => x11rb::NONE,
        };
        let notify = xproto::SelectionNotifyEvent {
            response_type: xproto::SELECTION_NOTIFY_EVENT,
            sequence: 0,
            time: e.time,
            requestor: e.requestor,
            selection: e.selection,
            target: e.target,
            property: given,
        };
        conn.send_event(false, e.requestor, EventMask::NO_EVENT, notify)?;
        conn.flush()?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write as _;
    use std::process::{Command, Stdio};
    use std::time::Duration;

    const ATOMS: Atoms = Atoms {
        clipboard: 100,
        targets: 101,
        utf8: 102,
        text: 103,
        mime: 104,
        incr: 105,
        landing: 106,
    };

    #[test]
    fn requests_get_utf8_text_or_the_list_of_targets() {
        assert_eq!(
            answer_for(&ATOMS, ATOMS.targets, b"x"),
            Some((
                u32::from(AtomEnum::ATOM),
                Answer::Atoms(vec![101, 102, 103, 104])
            ))
        );
        for target in [ATOMS.utf8, ATOMS.text] {
            assert_eq!(
                answer_for(&ATOMS, target, "é".as_bytes()),
                Some((ATOMS.utf8, Answer::Bytes("é".as_bytes().to_vec())))
            );
        }
        assert_eq!(
            answer_for(&ATOMS, ATOMS.mime, b"a"),
            Some((ATOMS.mime, Answer::Bytes(b"a".to_vec())))
        );
        // STRING (Latin-1), MULTIPLE, images: refused.
        assert_eq!(answer_for(&ATOMS, u32::from(AtomEnum::STRING), b"a"), None);
        assert_eq!(answer_for(&ATOMS, 999, b"a"), None);
    }

    #[test]
    fn copied_text_is_whole_small_and_8_bit() {
        assert_eq!(
            text_of(&ATOMS, ATOMS.utf8, 8, 0, "hé".as_bytes()),
            Some("hé".into())
        );
        assert_eq!(text_of(&ATOMS, ATOMS.mime, 8, 0, b"a"), Some("a".into()));
        assert_eq!(
            text_of(&ATOMS, ATOMS.utf8, 8, 0, &[0x61, 0xff]),
            Some("a\u{fffd}".into())
        );
        assert_eq!(
            text_of(&ATOMS, ATOMS.incr, 32, 0, &[0, 0, 16, 0]),
            None,
            "INCR"
        );
        assert_eq!(text_of(&ATOMS, ATOMS.utf8, 8, 4, b"a"), None, "cut short");
        assert_eq!(text_of(&ATOMS, ATOMS.utf8, 8, 0, b""), None);
        assert_eq!(text_of(&ATOMS, ATOMS.utf8, 32, 0, b"abcd"), None);
        assert_eq!(text_of(&ATOMS, 999, 8, 0, b"a"), None, "an image");
        assert_eq!(
            text_of(&ATOMS, ATOMS.utf8, 8, 0, &vec![b'a'; CAP + 1]),
            None
        );
    }

    /// With Xvfb and xclip as the page (run by hand):
    /// `cargo test -p rast-browser-stream clipboard_with_xvfb -- --ignored`
    #[test]
    #[ignore]
    fn clipboard_with_xvfb() {
        let display = 97;
        let socket = std::path::PathBuf::from(format!("/tmp/.X11-unix/X{display}"));
        let mut xvfb = Command::new("Xvfb")
            .args([
                format!(":{display}").as_str(),
                "-ac",
                "-nolisten",
                "tcp",
                "-screen",
                "0",
                "64x64x24",
            ])
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        for _ in 0..50 {
            if socket.exists() {
                break;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        let sock = XSock::open_unauthenticated(&socket).unwrap();
        let closer = sock.closer().unwrap();
        let clipboard = Arc::new(Clipboard::new(sock).unwrap());
        let (tx, rx) = std::sync::mpsc::channel();
        let watching = clipboard.clone();
        let watcher = std::thread::spawn(move || {
            let _ = watching.watch(&mut |text| {
                let _ = tx.send(text);
            });
        });
        // `xclip -i` stays behind as the owner: its output goes nowhere, so
        // only the first process is waited for.
        let xclip = |args: &[&str], input: Option<&str>| -> String {
            let mut child = Command::new("xclip")
                .args(["-selection", "clipboard"])
                .args(args)
                .env("DISPLAY", format!(":{display}"))
                .stdin(Stdio::piped())
                .stdout(if input.is_some() {
                    Stdio::null()
                } else {
                    Stdio::piped()
                })
                .stderr(Stdio::null())
                .spawn()
                .unwrap();
            if let Some(input) = input {
                child
                    .stdin
                    .take()
                    .unwrap()
                    .write_all(input.as_bytes())
                    .unwrap();
            }
            drop(child.stdin.take());
            let out = child.wait_with_output().unwrap();
            String::from_utf8(out.stdout).unwrap()
        };
        // Page → device.
        xclip(&["-i"], Some("from the page é"));
        assert_eq!(
            rx.recv_timeout(Duration::from_secs(3)).unwrap(),
            "from the page é"
        );
        let long = "ä".repeat(400_000);
        xclip(&["-i"], Some(&long));
        assert_eq!(rx.recv_timeout(Duration::from_secs(5)).unwrap(), long);
        // More than CAP: passed over.
        xclip(&["-i"], Some(&"a".repeat(CAP + 10)));
        assert!(rx.recv_timeout(Duration::from_secs(2)).is_err());
        // Device → page, with no echo back.
        clipboard.own("from the device ü\nline 2").unwrap();
        assert_eq!(xclip(&["-o"], None), "from the device ü\nline 2");
        let targets = xclip(&["-o", "-t", "TARGETS"], None);
        assert!(targets.contains("UTF8_STRING"), "{targets}");
        assert_eq!(xclip(&["-o", "-t", "STRING"], None), "");
        assert!(rx.recv_timeout(Duration::from_millis(500)).is_err());
        assert!(clipboard.own(&"a".repeat(CAP + 1)).is_err());
        assert!(clipboard.own("").is_err());
        // A copy in the page takes over again.
        xclip(&["-i"], Some("again"));
        assert_eq!(rx.recv_timeout(Duration::from_secs(3)).unwrap(), "again");
        let _ = closer.shutdown(std::net::Shutdown::Both);
        watcher.join().unwrap();
        let _ = xvfb.kill();
        let _ = xvfb.wait();
    }

    /// With a real Chrome as the page (run by hand, with
    /// `scripts/clipboard-e2e.py`, which starts Xvfb and Chrome):
    /// `CLIP_E2E_DIR=<dir> CLIP_E2E_DISPLAY=<n> cargo test -p rast-browser-stream clipboard_with_chrome -- --ignored`
    /// Chrome's copies land in `<dir>/copied.txt`; `<dir>/own.txt` is owned.
    #[test]
    #[ignore]
    fn clipboard_with_chrome() {
        let (Some(dir), Some(display)) = (
            std::env::var_os("CLIP_E2E_DIR").map(std::path::PathBuf::from),
            std::env::var("CLIP_E2E_DISPLAY").ok(),
        ) else {
            return;
        };
        let socket = std::path::PathBuf::from(format!("/tmp/.X11-unix/X{display}"));
        let sock = XSock::open_unauthenticated(&socket).unwrap();
        let closer = sock.closer().unwrap();
        let clipboard = Arc::new(Clipboard::new(sock).unwrap());
        let watching = clipboard.clone();
        let copied = dir.join("copied.txt");
        let watcher = std::thread::spawn(move || {
            let _ = watching.watch(&mut |text| {
                std::fs::write(&copied, text).unwrap();
            });
        });
        // The script starts Chrome's copy only now.
        std::fs::write(dir.join("ready"), "").unwrap();
        let start = std::time::Instant::now();
        let mut owned = 0;
        while start.elapsed() < Duration::from_secs(40) {
            let own = dir.join("own.txt");
            if let Ok(text) = std::fs::read_to_string(&own) {
                clipboard.own(&text).unwrap();
                std::fs::rename(&own, dir.join("own.done")).unwrap();
                owned += 1;
            }
            if dir.join("stop").exists() {
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        let _ = closer.shutdown(std::net::Shutdown::Both);
        watcher.join().unwrap();
        assert!(
            owned > 0,
            "nothing was owned (run scripts/clipboard-e2e.py)"
        );
    }
}
