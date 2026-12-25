# RAST Browser

A web browser in a RAST window, for RAST's App Center (package and app
`web-browser`): tabs, an address bar with search, favorites, files to save,
full screen, YouTube with sound, and, for administrators, the programs on this
server's localhost.

The person's own browser draws the pages and plays their sound. The server
runs no browser engine: a small program passes connections on (about 10 MB of
memory at rest), so nothing is streamed as a picture and nothing is installed
on the device.

```
 RAST's window (ui/)            the browser's own address (site/)
 tabs, address bar    <------>  tabs' pages, each website in a frame
        |             message          |  every request of a page
        |              port            |  comes to the service worker,
        |                              |  is checked, and leaves by the
        | WebSocket, signed in         |  port the window handed over
        v                              v
 RAST  ->  bin/rast-web-browser (src/)  ->  the website, or localhost
```

- **HTTP and TLS end on the device** (libcurl in WebAssembly): the server
  passes encrypted bytes on and sees a website's name, not what is read there.
- **Two addresses** ([RAST's `app.site`](https://github.com/Enricko/rast/blob/main/docs/APP-PACKAGES.md)):
  one for websites and one for localhost, both apart from RAST's own. A
  website has no way to localhost or to RAST; a link that leads there asks
  the person first. An administrator chooses the two names when the app opens
  for the first time (`browser.example.com`, `browser-local.example.com`).
- **What stays closed**: for websites, everything but public addresses. On
  localhost, RAST's own ports (also behind a web server in front of it), SSH,
  mail, databases, queues, debuggers and container programs. Localhost is for
  administrators.
- **Opened by themselves the two addresses do nothing**: they serve a page
  that says so. The way out is a WebSocket only RAST's signed-in window gets.

`PROTOCOL.md` says how the parts speak to each other.

## Links

Links to websites anywhere in RAST open here (`"opens": ["web", "localhost"]` in
the manifest; [RAST's side](https://github.com/Enricko/rast/blob/main/docs/APP-PACKAGES.md#links)):
in a tab of the window that is open, or in a new window. Links to localhost
come here for administrators. Pages to sign in and of an account (Google,
GitHub, a provider's keys) stay with the person's own browser, where they are
signed in. *More → Open in your own browser* takes a page out again, for the
ones that turn servers away.

## Signing in

Who signs in to a website here stays signed in, and the websites that offer
*Continue with …* go on with it: by an address that leads there and back, a
form, or a window that answers the page and closes. The tab that asked comes
back to the front.

- Passkeys, Chrome's own account picker and its saved passwords go by a
  page's real address, which here is the browser's. Websites are told that
  there are none, and offer a password or a code.
- Programs on localhost sign people in the same way. The small window they
  open for it shows the website at localhost's address, beside the program, so
  that it can answer; it has sign-ins of its own, apart from those in the tabs
  of websites. It leads back to the program it came from; to any other one the
  person is asked first. A link or a plain new tab goes to the websites' tabs.
- A website decides for itself whom it lets in: some take a sign-in from here
  for an unusual one and ask for a code, or refuse.

## Good to know

- **Requests leave from this server.** Websites see its address and place.
  Some ask for a check first, or turn servers away: pages behind Cloudflare's
  bot check (Stack Overflow, ChatGPT), Reddit, some banks, Netflix and others
  with copy protection of their own.
- **Websites are kept apart by this program's page layer** (Scramjet and the
  rules in `site/src`), less strictly than by a browser that gives each site a
  process. A website made to get around it could read what other websites keep
  in here, sign-ins included; RAST itself and localhost stay out of its reach.
  Use the device's own browser for banking and the accounts that matter most.
- **The strictest setup** gives the two addresses a domain of their own, apart
  from RAST's: pages under one domain can set cookies for each other, and such
  a website could fill RAST's address with them until they are cleared.
- **Sign-ins stay on the device**, in the browser RAST is open in, until
  *Settings → Browsing data → Forget*. Another device has its own.
- **The open tabs' addresses** are kept with the account's desktop in RAST, so
  that the window comes back on every device; what was read there is not.
- **Passwords**: the device's own password manager sees one address for all
  websites in here. Say *Never* when it offers to save one for the browser's
  address, and fill passwords in from a manager of your own.
- **Frames that a page writes itself**, mostly advertisements, show without
  their pictures in Chrome: its service workers stay out of such frames. The
  addresses asked for there reach RAST's web server, which answers *not
  found*.
- **PDF files are saved** instead of shown; the camera, the microphone and
  the location stay off; the browser's own *Save link as…* and *Open link in
  new tab* know nothing of these pages (use a click, or a middle click).
- **HTTPS on localhost** opens with a certificate the device trusts; a
  program with one it made itself opens by its `http://` address.
- **Browsers**: made for current Chrome and Edge. Firefox passes the same tests
  but one (a page's last message as its tab closes); Safari is still to come.

## Layout

| Path | What |
| --- | --- |
| `src/` | The server program (`bin/rast-web-browser`): the relay and its rules, the list of localhost's pages, each account's favorites and search engine |
| `site/` | What the two addresses serve: the page with the tabs, its service worker, the scripts in every website's page |
| `ui/`, `ui-tests/` | RAST's window (window SDK v1) and its unit tests |
| `e2e/` | Tests in a real Chrome: the pages alone (`run.sh`), the package in a RAST of its own (`in-rast.sh`), real websites by hand (`look.sh`) |
| `scripts/build-site.mjs` | Builds `site/` |
| `scripts/build-ui.sh` | Type-checks, tests and bundles the window with a RAST checkout |
| `scripts/package.sh` | Builds the package archive by hand, as the workflow does |
| `scripts/third-party.py` | Writes `THIRD-PARTY-NOTICES.md` |

## Build and test

```sh
cargo fmt --check
cargo clippy --locked --all-targets -- -D warnings
cargo test --locked && cargo build --release --locked

(cd site && npm ci --ignore-scripts && npm run check && npm test)
node scripts/build-site.mjs

scripts/build-ui.sh <RAST checkout at rast-commit.txt> ui-build
sh e2e/run.sh
```

`e2e/run.sh` needs Google Chrome or Chromium (`CHROME=<path>`), and runs it with
its sandbox: as an ordinary user, or on a server as root in a throwaway unit.

## Release

Bump `version` in `Cargo.toml`, add notes to `CHANGELOG.md`, push the tag
`web-browser-v<version>`. The `web-browser` workflow builds x86_64 and aarch64
archives, attests them and publishes the release; the catalog workflow lists
it.

The first release needs RAST's release with `app.site` before it: then
`RAST_VERSION` in `.github/workflows/{catalog,ci}.yml`,
`schema/rast-package.schema.json` and an entry `web-browser` in
`catalog.config.json` (its `app` is the one in
`scripts/preview-manifest.json`) go in together. Until then
`scripts/install-preview.sh` installs a build by hand.

## Not to be confused with

[`apps/rast-browser`](../rast-browser) (Chrome on the server, sent as video)
and [`apps/rast-web`](../rast-web) (an engine of RAST's own) are paused.
