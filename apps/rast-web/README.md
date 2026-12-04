# RAST Web

A web browser for RAST, written in Rust. Pages are drawn **on your own
device** by [Blitz](https://github.com/DioxusLabs/blitz) (Rust HTML and CSS,
compiled to WebAssembly), so scrolling, hovering and typing respond at once,
with nothing streamed. RAST's server fetches the pages for it.

RAST Web runs no JavaScript. Articles, documentation, news, forums, GitHub
pages and searches on Bing work well. For sites built with JavaScript (Google
search, YouTube, Gmail, web apps), use RAST's **Browser** app, which runs
Chrome on the server. RAST Web's menu has **Open in Browser** for any page.

## Using it

- Type an address, or words to search for, in the bar at the top. Searches go
  to Bing; **⋮ → Search with…** offers DuckDuckGo, Brave Search and Wikipedia.
- Click links, fill in and send forms, select and copy text. Back, Forward
  and Reload are in the toolbar (also Alt+←, Alt+→, Ctrl+R; Ctrl+L goes to the
  address bar).
- A middle click or Ctrl+click opens a link in a new RAST Web window; a right
  click on a link offers to open or copy it.
- Files that aren't pages (PDFs, archives, …) are offered for saving: **Save
  to Downloads** puts them in Home → Downloads.
- **⋮ → Use this page as start page** sets what a new window opens.
- **⋮ → Clear cookies and sign-ins…** forgets what sites stored for your
  account.

## How it works

```
your device                                   RAST server
┌──────────────────────────────┐              ┌────────────────────────────┐
│ window (ui/app.js)           │  /api/       │ rast-web (server/)         │
│   toolbar, input, canvas     │  rastweb/    │   fetches pages and files  │
│ worker (ui/worker.js)        │ ───────────▶ │   public addresses only    │
│   engine (ui/engine/, wasm)  │  fetch       │   cookies per account      │
│   lays out and paints pages  │  download    │   saves downloads (host    │
│   into an OffscreenCanvas    │  clear       │   API) and logs them       │
└──────────────────────────────┘              └────────────────────────────┘
```

- **engine/**: a Rust crate around Blitz (`blitz-dom`, `blitz-html`,
  `blitz-paint`, the `vello_cpu` renderer). Built for `wasm32-unknown-unknown`
  with SIMD and exported with wasm-bindgen. Pages are parsed, styled (Stylo),
  laid out (Taffy, Parley) and painted on the CPU into RGBA pixels.
- **ui/worker.js**: runs the engine in a module worker (RAST's page policy
  allows WebAssembly there), loads pages and their images, styles and fonts
  through the server, keeps the history and draws each frame.
- **ui/index.ts**: the window: address bar, keyboard and pointer input,
  menus, download offers, status line.
- **server/**: the app's server program (RAST app package, host API 1):
  `POST /api/rastweb/fetch` (a page or file), `/download` (save to
  Downloads), `/clear` (forget cookies), `GET /status`. It refuses addresses
  on the server itself or on private networks, at every redirect and for
  every DNS answer, sends a Firefox user agent, and keeps each account's
  cookies in `<app data>/accounts/<id>/cookies.json` (mode 0700 folder).
- **fonts/**: Liberation Sans, Serif and Mono (SIL OFL 1.1), used where a page
  names fonts the device lacks.

## Building

Needs the toolchain in `rust-toolchain.toml` (with the `wasm32` target),
`wasm-bindgen-cli` at the version pinned in `engine/Cargo.toml`, Node 22 and
a RAST checkout with `npm ci` run in its `frontend/`.

```sh
cargo test --workspace                       # engine and server tests
WASM_BINDGEN=/path/to/wasm-bindgen \
  scripts/build.sh ../../../rast ui-build    # window, worker, engine, fonts
cargo build --release -p rast-web-server     # target/release/rast-web
scripts/third-party.py                       # after changing Cargo.lock
```

`scripts/build.sh … --check` only type-checks and tests the window.

## Releasing

Bump `version` in `Cargo.toml` (`[workspace.package]`), add its notes to
`CHANGELOG.md`, then push the tag `rast-web-v<version>`. The `rast-web`
workflow builds and publishes the release; the catalog workflow lists it in
App Center (package `rast-web`, RAST 0.12.0 or later).

## Licence

AGPL-3.0-only (the repository's [LICENSE](../../LICENSE)); releases
published before the relicense remain MIT ([legacy text](../../docs/LEGACY-MIT-LICENSE.md)).
Third-party software and fonts:
[THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
