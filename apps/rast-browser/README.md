# RAST Browser

A Chrome or Chromium on the server for each account, in its own network
namespace and under its own user, shown in a RAST window. RAST starts the
browser (host API 13, `docs/BROWSER-DESIGN.md` §18 in the RAST repository);
this package controls it and brings it to the window.

**Status: 0.1.0 previews, not published (phase 4, tasks 15–23 done).**
Sessions per account with tabs and an address bar, the page's picture and
input over the WebSocket (W) or WebRTC (R), sound, the clipboard both ways,
downloads into Home → Downloads and file choosers fed from the device or
from RAST files. Next: reconnect and screen size (task 24), the gate B
review, these docs, then the live check on the server. Where the work
stands and how to go on: `docs/BROWSER-HANDOFF.md` in the RAST repository.

## Parts

| Folder | What |
| --- | --- |
| `server/` | `bin/rast-browser`: the app's server program (host API client, sessions per account, DevTools control, the window's WebSocket) |
| `stream/` | `bin/rast-browser-stream`: runs in a session's stream unit (screen capture and encoding, input through XTest, sound, the clipboard) |
| `ui/` | the window (built with RAST's frontend by `scripts/build.sh`) |
| `PROTOCOL.md` | the window's messages |
| `scripts/` | build, package, notices, hand-run end-to-end checks and `install-preview.sh` (hand-installed previews) |

## Needs

RAST with host API 13, an administrator's switch under Control Panel →
Hardware → Apps ("Browser sessions"), and what the switch's page lists as
missing (a browser, pasta, Xvfb and nftables).

## Build

```sh
cd apps/rast-browser
cargo build --release --locked --workspace          # target/release/rast-browser{,-stream}
scripts/build.sh <RAST checkout> ui-build            # the window (needs `npm ci` in the checkout's frontend/)
```

For a hand install, `scripts/package.sh <RAST checkout> [out dir]` builds the
same archive (release binaries, the window, licences) and prints its path.

The release workflow (`.github/workflows/rast-browser.yml`) assembles the
package archive `rast-browser-<version>-linux-<arch>.tar.gz` from these.

## Hard rules

Chrome keeps its sandbox (RAST owns Chrome's flags); no address, title or
search reaches a log; no token is passed in an argument; a session is only
started for the account RAST names for the window.
