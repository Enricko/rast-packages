# RAST Web

RAST's own web browser, written in Rust. Pages are drawn **on your own
device** by [Blitz](https://github.com/DioxusLabs/blitz) (Rust HTML and CSS,
compiled to WebAssembly), so scrolling, hovering and typing respond at once,
with nothing streamed. RAST's server fetches the pages for it.

Pages run their JavaScript too, in a worker of their own on your device:
React, Vue and other script-built sites (GitHub, personal sites made with
Vite, Wikipedia's search, …) work, with their animations. Video and audio,
WebSockets and sites built on web components polyfills (YouTube) are the
known gaps; such pages show what their HTML holds.

## Using it

- A new window opens the start page: a search box and shortcuts to the sites
  you open most (kept for your account, so they follow you to other
  devices), filled up with well-known sites. The **Home** button (Alt+Home)
  brings it back.
- Type an address, or words to search for, in the bar at the top. Searches go
  to Bing; **⋮ → Search with…** offers DuckDuckGo, Brave Search and Wikipedia.
- Scroll with the wheel, touch, the keyboard or the scroll bar on the right.
- Click links, fill in and send forms, select and copy text. Back, Forward
  and Reload are in the toolbar (also Alt+←, Alt+→, Ctrl+R; Ctrl+L goes to the
  address bar).
- A middle click or Ctrl+click opens a link in a new RAST Web window; a right
  click on a link offers to open or copy it.
- Files that aren't pages (PDFs, archives, …) are offered for saving: **Save
  to Downloads** puts them in Home → Downloads.
- **⋮ → Use this page as start page** sets what a new window and Home open
  (**Use the RAST Web start page** goes back to the shortcuts).
- **⋮ → Clear browsing data…** forgets the cookies, sign-ins and site
  storage sites kept for your account, and the sites on your start page.

## How it works

```
your device                                        RAST server
┌───────────────────────────────────┐              ┌────────────────────────────┐
│ window (ui/app.js)                │  /api/       │ rast-web (server/)         │
│   toolbar, input, canvas          │  rastweb/    │   fetches pages and files  │
│ host worker (ui/worker.js)        │ ───────────▶ │   public addresses only    │
│   history, cookies, the network   │  fetch       │   cookies and site storage │
│   rules, draws frames             │  cookie      │   per account              │
│ ├─ page worker (ui/page.js)       │  storage     │   saves downloads (host    │
│ │    engine (wasm) + page scripts │  download    │   API) and logs them       │
│ └─ one per page, opaque origin    │  clear       │                            │
└───────────────────────────────────┘              └────────────────────────────┘
```

- **engine/**: a Rust crate around Blitz (`blitz-dom`, `blitz-html`,
  `blitz-paint`, the `vello_cpu` renderer). Built for `wasm32-unknown-unknown`
  with SIMD and exported with wasm-bindgen. Pages are parsed, styled (Stylo),
  laid out (Taffy, Parley) and painted on the CPU into RGBA pixels. Its DOM
  calls (`dom.rs`) let page scripts read and change the document.
- **ui/page/**: the page runtime, bundled into `ui/page.js` with the
  engine's glue. Each page gets its own worker started from a `data:`
  address, so it has an opaque origin and sees nothing of RAST. The runtime
  gives page scripts the browser's APIs: the DOM and its events, `window`,
  `location`, `history`, `localStorage`/`sessionStorage`, `document.cookie`,
  `fetch` and `XMLHttpRequest`, timers and animation frames, the mutation,
  intersection and resize observers, custom elements, Web Animations, and
  classic and module scripts (import maps, dynamic `import()`, modules that
  import each other). Scripts run from `blob:` addresses; where a browser
  loads none in a worker of no origin (Chrome 157 on a Mac), classic
  scripts run from `data:` addresses and modules through RAST Web's own
  loader (`ownmodules.js`, acorn finds their `import`/`export` statements).
  Blitz handles input first and the page's listeners hear the events it
  raised; cancelling one cancels the default action.
- **ui/worker.js**: the window's worker. It compiles the engine once, starts
  a page worker per document and swaps it in at its first frame, keeps the
  history, and carries out every request a page makes, under a browser's
  rules: CORS (with preflights), credentials only for the page's own site,
  public addresses only. It draws the frames and keeps site storage in step
  with the server. If the engine ever stops inside a page's scripts, the
  page opens again without them.
- **ui/index.ts**: the window: address bar, keyboard and pointer input,
  menus, download offers, page dialogs, status line.
- **server/**: the app's server program (RAST app package, host API 1):
  `POST /api/rastweb/fetch` (a page or file), `/cookie` (a page's
  `document.cookie`), `GET`/`PUT /storage` (a site's `localStorage`, up to
  5 MB per site and 100 sites per account), `/download` (save to
  Downloads), `/clear` (forget cookies, storage and shortcuts), `GET /start`
  (the start page's shortcuts), `GET /status`. It refuses addresses
  on the server itself or on private networks, at every redirect and for
  every DNS answer, sends a Firefox user agent, and keeps each account's
  cookies, site storage and opened sites in `<app data>/accounts/<id>/`
  (`cookies.json`, `storage/`, `sites.json`; mode 0700 folder).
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
