# RAST Browser

A Chrome or Chromium on the server for each account, in its own network
namespace and under its own user, shown in a RAST window. RAST starts the
browser (host API 13, `docs/BROWSER-DESIGN.md` §18 in the RAST repository);
this package controls it and brings it to the window.

**Status: 0.1.0 previews, not published (phase 4, tasks 15–26 done).**
Next: the preview on the server and the live check (task 27, §18.12 steps
5–8 and §18.13), then the release with the maintainer's OK. Where the work
stands and how to go on: `docs/BROWSER-HANDOFF.md` in the RAST repository.

## What it does

- **One browser per account.** Opening RAST Browser starts the account's
  browser, or picks up the one that runs. A second window of the same
  account shows the same browser; the window that opened last shows the
  page, and the other offers "Show it here". A browser with no window
  stops after 30 minutes.
- **Tabs and the address bar.** Up to 10 tabs, Back, Forward, Reload and
  Stop. The address bar takes an address or words to search for. Only
  `http` and `https` addresses open.
- **The picture.** It comes over the WebSocket (W), and over WebRTC (R)
  where the device reaches the server directly (LAN, Tailscale) and R is
  quicker. Through Cloudflare Tunnel it stays on W. A hidden window pauses
  the picture.
- **Sound.** It starts with the first click or key in the window.
- **Keys.** The keys go by their position on a US layout. On a Mac:
  - Cmd+C, V, X, A, Z, Shift+Z and F act as Ctrl in the page.
  - Cmd+L goes to the address bar.
  - Cmd+T, Cmd+W and Cmd+R open a tab, close it and reload it.
  - Cmd+[ and Cmd+] go back and forward.
  - Cmd+← and Cmd+→ go to the line's start and end, and Option+← and
    Option+→ move by word.
  - Typed text the key table lacks (emoji, dead keys, an IME) reaches the
    page as text.
- **Clipboard.** Plain text both ways, up to 1 MiB. Paste with the device's
  own shortcut. What the page copies reaches the device's clipboard after
  a click or key in the window.
- **Downloads.** They go into Home → Downloads, up to 4 GiB each. A line
  under the page shows progress, Stop and "Show in File Station". RAST's
  download restrictions and Safe Browsing apply.
- **File choosers.** A page's "choose a file" asks where the files come
  from: this device, or the account's RAST files. Up to 100 files and 2 GiB
  per chooser, and 4 GiB per session.
- **Reconnect.** A connection that drops is opened again at once, and the
  page shows again within about 2 seconds. R that stalls hands the picture
  back to W within about 2 seconds.
- **Window size.** The browser's screen keeps the size it started with, and
  the picture is letterboxed in a window of another size. From 16 px of
  difference the toolbar offers **Fit to window**. It restarts the browser
  at the window's size: the tabs come back, but anything typed into a page
  and not yet sent is lost.

## Setting it up

1. RAST with host API 13 (RAST 0.12 or newer), and its root helper
   restarted after the update so that it reports `session` 1.
2. Install RAST Browser from App Center.
3. On Control Panel → Hardware, the Browser sessions card lists what the
   server still needs (Google Chrome or Chromium, pasta, Xvfb, PulseAudio,
   nftables, GStreamer parts). Install what is missing there.
4. On Control Panel → Hardware → Apps, an administrator turns on "Browser
   sessions" for RAST Browser and an encoder (the processor, or a graphics
   card). Both are off by default.
5. Accounts that may open RAST Browser get access as for any app.

## When it does not start

The window says why. The common reasons:

| The window says | What to do |
| --- | --- |
| An administrator allows browser sessions in Control Panel → Hardware | Turn on "Browser sessions" for RAST Browser; the window starts by itself. |
| …turns on an encoder for it… | Turn on the processor or a graphics card for RAST Browser; the window starts within 5 s. |
| RAST's root helper needs a restart | `sudo systemctl restart rast-terminal.service` (open root shells end). |
| The server needs more installed | Control Panel → Hardware lists the missing parts with Install rows. |
| The server runs as many browsers as it allows | At most 4 run at once; one has to close first. |
| The server is short on memory | A start needs 3 GiB free. |
| This RAST needs an update | RAST is older than host API 13. |

## Privacy and security

- Chrome keeps its sandbox: RAST owns Chrome's flags and checks the sandbox
  on every renderer while the browser runs.
- Each account's browser runs under its own user, with its profile (0700)
  in the package's data folder, in its own network namespace. That
  namespace reaches the internet only: not the server, not the LAN, not
  cloud metadata.
- No address, title, search, file name, clipboard text or WebRTC detail
  reaches a log. Session starts and ends and downloads go to the activity
  log.
- The package controls the browsers it starts, through DevTools. It
  enables no script domain in pages and injects nothing into them. That is
  why the "Browser sessions" switch is off by default and administrators
  turn it on.
- A session starts, attaches and stops only for the account RAST names for
  the window. Administrators cannot open another account's browser.

## Parts

| Folder | What |
| --- | --- |
| `server/` | `bin/rast-browser`: the app's server program (host API client, sessions per account, DevTools control, the window's WebSocket, downloads, uploads) |
| `stream/` | `bin/rast-browser-stream`: runs in a session's stream unit (screen capture and encoding, W and R, input through XTest, sound, the clipboard) |
| `ui/` | the window (built with RAST's frontend by `scripts/build.sh`) |
| `PROTOCOL.md` | the window's messages, and the stream socket between the two programs |
| `scripts/` | build, package, notices, hand-run end-to-end checks and `install-preview.sh` (hand-installed previews) |

## Build and test

```sh
cd apps/rast-browser
cargo fmt --all --check && cargo clippy --locked --workspace --all-targets -- -D warnings
cargo test --locked --workspace --all-targets
scripts/build.sh <RAST checkout> --check            # the window: tsc and its tests
cargo build --release --locked --workspace          # target/release/rast-browser{,-stream}
scripts/build.sh <RAST checkout> ui-build           # the window (needs `npm ci` in the checkout's frontend/)
python3 scripts/third-party.py --check              # after a dependency changes
```

The stream program needs GStreamer's development headers (the workflow's
apt line lists them). The Rust parts build and test on Linux only.

For a hand install, `scripts/package.sh <RAST checkout> [out dir]` builds the
same archive (release binaries, the window, licences) and prints its path;
`scripts/install-preview.sh` installs it as a preview (root, after a
database backup; its unpacking runs as RAST's user).

The release workflow (`.github/workflows/rast-browser.yml`) tests every
change and publishes a release only for a tag `rast-browser-v<version>`, or
by hand from `main`, with build attestations. It assembles the package
archive `rast-browser-<version>-linux-<arch>.tar.gz`.

## Hard rules

Chrome keeps its sandbox (RAST owns Chrome's flags); no address, title or
search reaches a log; no token is passed in an argument; a session is only
started for the account RAST names for the window.
