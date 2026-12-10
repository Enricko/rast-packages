//! The files a session moves (`docs/BROWSER-DESIGN.md` §18.9): what Chrome
//! downloaded into the session's `downloads/` folder, and what the person
//! chose for a page, written into its `uploads/` folder. Names here are the
//! person's own: none reaches a log.

use std::fs::File;
use std::io;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};

/// The largest download moved into the account's files (§18.3, gate B).
pub const MAX_DOWNLOAD: u64 = 4 << 30;
/// Downloads under way at once.
pub const MAX_DOWNLOADS: usize = 20;
/// What one file chooser takes, all files together.
pub const MAX_CHOOSER_BYTES: u64 = 2 << 30;
/// What a session takes in uploads, all choosers together: the page reads
/// its files when it sends them, so they stay until the session ends.
pub const MAX_SESSION_UPLOADS: u64 = 4 << 30;
/// Files in one chooser.
pub const MAX_CHOOSER_FILES: usize = 100;
/// A file name's length in bytes.
const NAME_MAX: usize = 200;
/// A path in the account's files.
pub const PATH_MAX: usize = 4096;

/// Chrome's download ids: a UUID in lowercase.
pub fn valid_guid(id: &str) -> bool {
    id.len() == 36
        && id.bytes().enumerate().all(|(i, b)| match i {
            8 | 13 | 18 | 23 => b == b'-',
            _ => b.is_ascii_digit() || (b'a'..=b'f').contains(&b),
        })
}

/// A file name to show and save: the last part of `raw` without control
/// characters, slashes or leading dots, at most [`NAME_MAX`] bytes (the
/// extension kept); `fallback` when nothing is left.
pub fn safe_name(raw: &str, fallback: &str) -> String {
    let last = raw.rsplit(['/', '\\']).next().unwrap_or("");
    let cleaned: String = last
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    let trimmed = cleaned.trim().trim_start_matches('.').trim();
    if trimmed.is_empty() {
        return fallback.to_string();
    }
    if trimmed.len() <= NAME_MAX {
        return trimmed.to_string();
    }
    let (stem, ext) = match trimmed.rfind('.') {
        Some(dot) if trimmed.len() - dot <= 16 => trimmed.split_at(dot),
        _ => (trimmed, ""),
    };
    let mut cut = NAME_MAX - ext.len();
    while !stem.is_char_boundary(cut) {
        cut -= 1;
    }
    format!("{}{ext}", stem[..cut].trim_end())
}

/// A path in the account's files as the window names one: absolute, no
/// `.` or `..` part, no control character, at most [`PATH_MAX`] bytes.
pub fn valid_rast_path(path: &str) -> bool {
    path.starts_with('/')
        && path.len() <= PATH_MAX
        && !path.chars().any(char::is_control)
        && path.split('/').all(|part| part != "." && part != "..")
        && path.len() > 1
}

/// A plain file name: one path part, not `.` or `..`, no NUL, at most 255
/// bytes.
fn plain_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 255
        && name != "."
        && name != ".."
        && !name.contains(['/', '\0'])
}

/// The name of a finished download in the session's `downloads/` folder,
/// out of the path Chrome reports (`filePath` of `Browser.downloadProgress`
/// `completed`, in the browser's view): only a plain name right in
/// `in_browser`.
pub fn download_name(file_path: &str, in_browser: &str) -> Option<String> {
    let (parent, name) = file_path.rsplit_once('/')?;
    (parent == in_browser.trim_end_matches('/') && !parent.is_empty() && plain_name(name))
        .then(|| name.to_string())
}

/// Opens a finished download: `dir/name`, not followed through a link,
/// a regular file with one link, owned by the browser's user, at most
/// [`MAX_DOWNLOAD`] bytes. The file and its size.
pub fn open_download(dir: &Path, name: &str, owner: u32) -> io::Result<(File, u64)> {
    if !plain_name(name) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "not a plain name",
        ));
    }
    let file = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC)
        .open(dir.join(name))?;
    let meta = file.metadata()?;
    if !meta.file_type().is_file() || meta.nlink() != 1 || meta.uid() != owner {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "not the browser's own file",
        ));
    }
    if meta.len() > MAX_DOWNLOAD {
        return Err(io::Error::new(io::ErrorKind::FileTooLarge, "too large"));
    }
    Ok((file, meta.len()))
}

/// Removes `dir/name` (a download moved or given up); quiet when it is
/// gone already.
pub fn remove_download(dir: &Path, name: &str) {
    if plain_name(name) {
        let _ = std::fs::remove_file(dir.join(name));
    }
}

/// Makes `uploads/folder/` and creates `name` in it for writing: the
/// folder takes the uploads folder's group (the browser's) from its setgid
/// bit, the file is 0640 and new (never one that was there). The file and
/// its path as written.
pub fn create_upload(uploads: &Path, folder: &str, name: &str) -> io::Result<(File, PathBuf)> {
    use std::os::unix::fs::DirBuilderExt;
    let valid =
        |part: &str| !part.is_empty() && part != "." && part != ".." && !part.contains(['/', '\0']);
    if !valid(folder) || !valid(name) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "not a file name",
        ));
    }
    let dir = uploads.join(folder);
    std::fs::DirBuilder::new().mode(0o750).create(&dir)?;
    let path = dir.join(name);
    let file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o640)
        .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
        .open(&path)?;
    Ok((file, path))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::os::unix::fs::PermissionsExt;

    #[test]
    fn download_ids_are_lowercase_uuids() {
        assert!(valid_guid("3144409a-d083-467a-85a8-b38b88a43f3a"));
        assert!(!valid_guid("3144409A-d083-467a-85a8-b38b88a43f3a"));
        assert!(!valid_guid("../../etc/passwd-0000-0000-000000000000"));
        assert!(!valid_guid("3144409a-d083-467a-85a8-b38b88a43f3"));
        assert!(!valid_guid("3144409a/d083-467a-85a8-b38b88a43f3a"));
    }

    #[test]
    fn a_finished_download_is_named_only_right_in_the_session_folder() {
        let dir = "/run/session/downloads";
        assert_eq!(
            download_name("/run/session/downloads/report (1).pdf", dir).as_deref(),
            Some("report (1).pdf")
        );
        assert_eq!(
            download_name("/run/session/downloads/a.pdf", "/run/session/downloads/").as_deref(),
            Some("a.pdf")
        );
        for path in [
            "/run/session/downloads/../profile/Cookies",
            "/run/session/downloads/sub/a.pdf",
            "/run/session/downloadsX/a.pdf",
            "/run/session/a.pdf",
            "/run/session/downloads/..",
            "/run/session/downloads/.",
            "/run/session/downloads/",
            "/run/session/downloads/a\0b",
            "a.pdf",
            "",
        ] {
            assert_eq!(download_name(path, dir), None, "{path:?}");
        }
        let long = format!("{dir}/{}", "x".repeat(256));
        assert_eq!(download_name(&long, dir), None);
        assert_eq!(download_name("/a.pdf", "/"), None);
    }

    #[test]
    fn names_lose_folders_controls_and_leading_dots() {
        assert_eq!(safe_name("report.pdf", "download"), "report.pdf");
        assert_eq!(safe_name("../../.bashrc", "download"), "bashrc");
        assert_eq!(safe_name("a\\b\\c.txt", "download"), "c.txt");
        assert_eq!(
            safe_name("x\u{0}y\u{1b}[31m.txt", "download"),
            "x y [31m.txt"
        );
        assert_eq!(safe_name("  ..  ", "download"), "download");
        assert_eq!(safe_name("", "file"), "file");
        let long = format!("{}.pdf", "é".repeat(300));
        let cut = safe_name(&long, "download");
        assert!(cut.len() <= 200 && cut.ends_with(".pdf"), "{}", cut.len());
        let no_ext = "a".repeat(500);
        assert_eq!(safe_name(&no_ext, "download").len(), 200);
    }

    #[test]
    fn rast_paths_are_absolute_and_plain() {
        assert!(valid_rast_path("/Documents/a.pdf"));
        assert!(valid_rast_path("/shared/TEAM/b c.png"));
        assert!(!valid_rast_path("/"));
        assert!(!valid_rast_path("Documents/a.pdf"));
        assert!(!valid_rast_path("/Documents/../x"));
        assert!(!valid_rast_path("/a\nb"));
        assert!(!valid_rast_path(&format!("/{}", "a".repeat(5000))));
    }

    #[test]
    fn a_download_opens_only_as_the_browsers_own_regular_file() {
        let dir = tempfile::tempdir().unwrap();
        let me = unsafe { libc::geteuid() };
        let guid = "3144409a-d083-467a-85a8-b38b88a43f3a";
        std::fs::write(dir.path().join(guid), b"hello").unwrap();
        let (mut file, size) = open_download(dir.path(), guid, me).unwrap();
        assert_eq!(size, 5);
        let mut text = String::new();
        file.read_to_string(&mut text).unwrap();
        assert_eq!(text, "hello");
        // Another owner.
        assert!(open_download(dir.path(), guid, me + 1).is_err());
        // A second link.
        let other = "4144409a-d083-467a-85a8-b38b88a43f3a";
        std::fs::hard_link(dir.path().join(guid), dir.path().join(other)).unwrap();
        assert!(open_download(dir.path(), guid, me).is_err());
        std::fs::remove_file(dir.path().join(other)).unwrap();
        assert!(open_download(dir.path(), guid, me).is_ok());
        // A link to elsewhere.
        let link = "5144409a-d083-467a-85a8-b38b88a43f3a";
        std::os::unix::fs::symlink("/etc/hostname", dir.path().join(link)).unwrap();
        assert!(open_download(dir.path(), link, me).is_err());
        // A folder, and a FIFO (opened without waiting).
        let folder = "6144409a-d083-467a-85a8-b38b88a43f3a";
        std::fs::create_dir(dir.path().join(folder)).unwrap();
        assert!(open_download(dir.path(), folder, me).is_err());
        let fifo = "7144409a-d083-467a-85a8-b38b88a43f3a";
        let c = std::ffi::CString::new(dir.path().join(fifo).to_str().unwrap()).unwrap();
        assert_eq!(unsafe { libc::mkfifo(c.as_ptr(), 0o600) }, 0);
        assert!(open_download(dir.path(), fifo, me).is_err());
        // Not an id.
        assert!(open_download(dir.path(), "../x", me).is_err());
        remove_download(dir.path(), guid);
        assert!(!dir.path().join(guid).exists());
        remove_download(dir.path(), "../x");
    }

    #[test]
    fn an_upload_is_a_new_0640_file_in_its_own_folder() {
        let dir = tempfile::tempdir().unwrap();
        let (mut file, path) = create_upload(dir.path(), "c1-0", "a.pdf").unwrap();
        file.write_all(b"x").unwrap();
        assert_eq!(path, dir.path().join("c1-0/a.pdf"));
        let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode & !0o640, 0, "{mode:o}");
        // Never over a file that is there.
        assert!(create_upload(dir.path(), "c1-0", "a.pdf").is_err());
        std::os::unix::fs::symlink("/tmp/x", dir.path().join("c1-1")).unwrap();
        assert!(create_upload(dir.path(), "c1-1", "b.pdf").is_err());
        for (folder, name) in [
            ("..", "a"),
            ("c", ".."),
            ("c/d", "a"),
            ("c", "a/b"),
            ("", "a"),
        ] {
            assert!(
                create_upload(dir.path(), folder, name).is_err(),
                "{folder} {name}"
            );
        }
    }
}
