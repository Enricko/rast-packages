//! GStreamer loads only the plugins this program uses.
//!
//! The stream unit hides `/var` (§18.9), so Fontconfig finds no cache in it:
//! a plugin that starts Fontconfig while GStreamer builds its registry (pango)
//! reads every font, and the registry is built once per session, as it lives
//! in the unit's private `/tmp`. A folder of links to the plugins in use keeps
//! that scan short and leaves the rest of GStreamer out of the process.

use std::ffi::OsString;
use std::io;
use std::os::unix::fs::DirBuilderExt as _;
use std::path::{Path, PathBuf};

/// The plugin files the pipelines need (`encoder.rs`).
const PLUGINS: &[&str] = &[
    "libgstcoreelements.so",      // capsfilter
    "libgstapp.so",               // appsrc, appsink
    "libgstvideoconvertscale.so", // videoconvert, GStreamer 1.22 and later
    "libgstvideoconvert.so",      // videoconvert, before 1.22
    "libgstvideoparsersbad.so",   // h264parse
    "libgstx264.so",              // x264enc
    "libgstnvcodec.so",           // nvh264enc
    "libgstva.so",                // vapostproc, vah264enc
    "libgstopus.so",              // opusenc
    "libgstwebrtc.so",            // webrtcbin
    "libgstnice.so",              // ICE (libnice)
    "libgstdtls.so",              // DTLS
    "libgstsrtp.so",              // SRTP
    "libgstsctp.so",              // data channels
    "libgstrtp.so",               // rtph264pay, rtpopuspay
    "libgstrtpmanager.so",        // rtpbin, RTX
];

/// Without these nothing can run: the full folder is kept instead.
const NEEDED: &[&str] = &["libgstcoreelements.so", "libgstapp.so"];

/// RAST sets it for the stream unit (one folder, the distribution's).
const VAR: &str = "GST_PLUGIN_SYSTEM_PATH_1_0";

/// Points GStreamer at a new folder in `tmp` that links the plugins of
/// [`PLUGINS`] found in the system plugin folder. When anything is amiss the
/// environment stays as it was, and GStreamer scans the whole folder.
///
/// Call before any thread starts and before `gst::init`.
pub fn narrow(tmp: &Path) {
    let Some(system) = std::env::var_os(VAR).map(PathBuf::from) else {
        return;
    };
    let Some(dir) = linked(&system, tmp) else {
        return;
    };
    // SAFETY: called first thing in `main`, while no other thread runs.
    unsafe { std::env::set_var(VAR, OsString::from(dir)) };
}

/// Makes the folder of links; `None` when the system folder is not one
/// plain absolute folder or a needed plugin is missing.
fn linked(system: &Path, tmp: &Path) -> Option<PathBuf> {
    if !system.is_absolute()
        || system.as_os_str().as_encoded_bytes().contains(&b':')
        || !tmp.is_absolute()
    {
        return None;
    }
    let found: Vec<&str> = PLUGINS
        .iter()
        .copied()
        .filter(|name| system.join(name).is_file())
        .collect();
    if !NEEDED.iter().all(|name| found.contains(name)) {
        return None;
    }
    let dir = tmp.join(format!("rast-browser-gst-{}", std::process::id()));
    // A new folder of our own (mode 0700): one that is already there could be
    // someone else's, so it is never reused.
    make_dir(&dir).ok()?;
    for name in found {
        std::os::unix::fs::symlink(system.join(name), dir.join(name)).ok()?;
    }
    Some(dir)
}

fn make_dir(dir: &Path) -> io::Result<()> {
    std::fs::DirBuilder::new().mode(0o700).create(dir)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn folder(name: &str) -> PathBuf {
        let base = std::env::temp_dir().join(format!(
            "rast-browser-plugins-{name}-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).unwrap();
        base
    }

    #[test]
    fn only_the_plugins_in_use_are_linked() {
        let base = folder("linked");
        let system = base.join("system");
        let tmp = base.join("tmp");
        std::fs::create_dir_all(&system).unwrap();
        std::fs::create_dir_all(&tmp).unwrap();
        for name in [
            "libgstcoreelements.so",
            "libgstapp.so",
            "libgstx264.so",
            "libgstpango.so",
            "libgstvideoparsersbad.so",
        ] {
            std::fs::write(system.join(name), b"").unwrap();
        }
        let dir = linked(&system, &tmp).unwrap();
        let mut names: Vec<String> = std::fs::read_dir(&dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().into_string().unwrap())
            .collect();
        names.sort();
        assert_eq!(
            names,
            [
                "libgstapp.so",
                "libgstcoreelements.so",
                "libgstvideoparsersbad.so",
                "libgstx264.so"
            ]
        );
        assert_eq!(
            std::fs::read_link(dir.join("libgstx264.so")).unwrap(),
            system.join("libgstx264.so")
        );
        use std::os::unix::fs::PermissionsExt as _;
        assert_eq!(
            std::fs::metadata(&dir).unwrap().permissions().mode() & 0o777,
            0o700
        );
        // A folder that is there already is never reused.
        assert!(linked(&system, &tmp).is_none());
        std::fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn the_full_folder_stays_when_something_is_amiss() {
        let base = folder("amiss");
        let system = base.join("system");
        let tmp = base.join("tmp");
        std::fs::create_dir_all(&system).unwrap();
        std::fs::create_dir_all(&tmp).unwrap();
        // No appsrc: nothing could run from the narrow folder.
        std::fs::write(system.join("libgstcoreelements.so"), b"").unwrap();
        assert!(linked(&system, &tmp).is_none());
        std::fs::write(system.join("libgstapp.so"), b"").unwrap();
        // Lists of folders and relative ones are left alone.
        let two = PathBuf::from(format!("{}:/usr/lib", system.display()));
        assert!(linked(&two, &tmp).is_none());
        assert!(linked(Path::new("system"), &tmp).is_none());
        assert!(linked(&system, Path::new("tmp")).is_none());
        assert!(linked(&system, &tmp).is_some());
        std::fs::remove_dir_all(&base).unwrap();
    }
}
