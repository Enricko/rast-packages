//! Sites' `localStorage`, kept per account: one file per site (origin) in
//! `<account>/storage/`, written whole by the window's worker after the
//! page changes it. At most [`MAX_BYTES`] per site and [`MAX_SITES`] sites
//! (the least recently written go first).

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use url::Url;

/// A site keeps at most this much (keys and values, in UTF-16 units as
/// browsers count, roughly).
pub const MAX_BYTES: usize = 5 * 1024 * 1024;
/// Sites kept per account.
const MAX_SITES: usize = 100;

/// A site's origin (`https://example.com`), when `text` is one.
pub fn origin(text: &str) -> Option<String> {
    let url = Url::parse(text).ok()?;
    if !matches!(url.scheme(), "http" | "https") {
        return None;
    }
    let origin = url.origin().ascii_serialization();
    (origin == text.trim_end_matches('/')).then_some(origin)
}

pub fn size(items: &HashMap<String, String>) -> usize {
    items
        .iter()
        .map(|(k, v)| (k.encode_utf16().count() + v.encode_utf16().count()) * 2)
        .sum()
}

/// The site's file: its origin in hex (no path tricks possible).
fn file(folder: &Path, origin: &str) -> PathBuf {
    let name: String = origin.bytes().map(|b| format!("{b:02x}")).collect();
    folder.join(format!("{name}.json"))
}

pub fn load(folder: &Path, origin: &str) -> HashMap<String, String> {
    std::fs::read(file(folder, origin))
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}

/// Writes a site's storage (empty: removes its file), then trims the sites
/// kept to [`MAX_SITES`].
pub fn save(folder: &Path, origin: &str, items: &HashMap<String, String>) -> std::io::Result<()> {
    use std::os::unix::fs::PermissionsExt as _;
    std::fs::create_dir_all(folder)?;
    std::fs::set_permissions(folder, std::fs::Permissions::from_mode(0o700))?;
    let path = file(folder, origin);
    if items.is_empty() {
        match std::fs::remove_file(&path) {
            Ok(()) => return Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(e) => return Err(e),
        }
    }
    let temporary = path.with_extension("json.tmp");
    std::fs::write(
        &temporary,
        serde_json::to_vec(items).map_err(std::io::Error::other)?,
    )?;
    std::fs::rename(&temporary, &path)?;
    trim(folder)
}

fn trim(folder: &Path) -> std::io::Result<()> {
    let mut files: Vec<(std::time::SystemTime, PathBuf)> = std::fs::read_dir(folder)?
        .filter_map(Result::ok)
        .filter(|e| e.path().extension().is_some_and(|x| x == "json"))
        .filter_map(|e| Some((e.metadata().ok()?.modified().ok()?, e.path())))
        .collect();
    if files.len() <= MAX_SITES {
        return Ok(());
    }
    files.sort();
    for (_, path) in &files[..files.len() - MAX_SITES] {
        let _ = std::fs::remove_file(path);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_web_origins_name_a_site() {
        assert_eq!(
            origin("https://example.com").as_deref(),
            Some("https://example.com")
        );
        assert_eq!(
            origin("https://example.com:8443").as_deref(),
            Some("https://example.com:8443")
        );
        assert_eq!(
            origin("https://example.com/path"),
            None,
            "a page, not a site"
        );
        assert_eq!(origin("file:///etc"), None);
        assert_eq!(origin("not a url"), None);
    }

    #[test]
    fn storage_is_kept_per_site_and_trimmed() {
        let dir = tempfile::tempdir().unwrap();
        let folder = dir.path().join("storage");
        let mut items = HashMap::new();
        items.insert("theme".to_string(), "dark".to_string());
        save(&folder, "https://a.example", &items).unwrap();
        assert_eq!(load(&folder, "https://a.example"), items);
        assert!(load(&folder, "https://b.example").is_empty());
        // Files are named by hex, so an origin never names another path.
        let names: Vec<String> = std::fs::read_dir(&folder)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert!(names.iter().all(|n| {
            n.chars()
                .all(|c| c.is_ascii_hexdigit() || c == '.' || c.is_ascii_alphabetic())
        }));
        save(&folder, "https://a.example", &HashMap::new()).unwrap();
        assert!(load(&folder, "https://a.example").is_empty());
        for n in 0..(MAX_SITES + 5) {
            save(&folder, &format!("https://s{n}.example"), &items).unwrap();
        }
        assert_eq!(std::fs::read_dir(&folder).unwrap().count(), MAX_SITES);
        assert_eq!(size(&items), (5 + 4) * 2);
    }
}
