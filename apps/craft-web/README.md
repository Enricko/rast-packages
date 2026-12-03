# Craft apps (ArtCraft) for RAST

ArtCraft's Craft apps — PhotoCraft, PdfCraft, FilmCraft, WordCraft,
LightCraft, VectorCraft, EffectCraft, CADCraft, GridCraft, FigCraft,
DesignCraft, DeckCraft, SoundCraft, TextureCraft, MaterialCraft and Craft
Anything — publish web builds (WebAssembly) with each release. Each one is
its own App Center package here, so an administrator installs only the ones
they want and each updates on its own.

App Center offers **PdfCraft and WordCraft** for now (since 2026-12-03, the
owner's choice: these two first). The others wait in `crafts.json`'s
`paused` list with their last packaged versions; their releases stay on
GitHub. To offer one again, move it back to `apps`, put its catalog entry
back (`package.py catalog-entries <min RAST>` prints it) and run the
catalog workflow.

RAST shows the app's `web/index.html` as a web page window: a frame sandboxed
in an origin of its own, which reaches nothing of RAST (no session, no API)
and keeps no storage between visits.

From RAST 0.9.20 the page comes with RAST's bridge script, which runs an app
that follows ArtCraft's Craft web host contract in its same-document host
mode: the window opens the person's RAST file in it, Save writes the file
back, Save As and exports ask for a folder, and the app's page command API
answers other apps (RAST AI's `use_app`). `crafts.json` says what each
packaged build carries: `files` (the host mode: documents from RAST, with
`opens` for File Station's "Open with") and `commands` (the page command
API). In every app, the app's own Open chooses from the person's RAST
files (File Station) and what it would download is saved there: RAST's page
script answers the browser's file picker and downloads with RAST's own.

## Files

| File | What it is |
|---|---|
| `crafts.json` | The apps App Center offers (`apps`) and the ones waiting (`paused`): package id, name, upstream repository, the version packaged, and what its build carries (`files`, `opens`, `commands`) |
| `artcraft-release-signing-key.asc` | ArtCraft's release signing key, pinned (fingerprint in `crafts.json`) |
| `artcraft-launcher-catalog.pub.pem` | The Ed25519 key ArtCraft's launcher verifies getartcraft.com's catalog with (from storytold/craft-launcher), pinned |
| `watch.py` | Starts the craft-upstream workflow when ArtCraft publishes (run every few minutes by a timer on the maintainer's server) |
| `package.py` | `check`, `build <package> <out> [--smoke <scripts>]`, `smoke`, `upstream`, `update`, `tell`, `catalog-entries <minRastVersion>` |
| `smoke.mjs` | The smoke test: a build run as RAST shows it, in headless Chrome |
| `test_package.py`, `test_watch.py` | Tests of `package.py` and `watch.py` (`python3 -I -m unittest discover -s apps/craft-web -p "test_*.py"`) |
| `../../icons/<package>.png` | Each app's own 128 px icon, from its repository |

`package.py build` downloads `<repo>-web-<version>.zip` from the upstream
release `v<version>` and accepts it only when upstream's SHA256SUMS.txt is
signed by the pinned key (gpgv) and lists the zip's SHA-256, which must also
be GitHub's digest for the asset. The unmodified build becomes
`<package>/web/`, next to `NOTICE-RAST.md`; the archives are reproducible.

## Smoke test

`smoke.mjs` runs a build as RAST shows it: served with RAST's headers (the
sandboxing CSP of its web page windows, CORS for scripts and WebAssembly),
RAST's page scripts (`web_storage.js`, `web_bridge.js`, from RAST's
`src/apphost`) just before `</body>`, at the address RAST gives it
(`index.html?control`: the Craft apps' opt-in for their page command API,
which PdfCraft and FigCraft wait for), in a sandboxed frame of a page that
answers as RAST's window does, in headless Chrome without a GPU (as AI
Agent's windows on the server). It passes when the app starts (Trunk's start
event, or it takes documents or commands), takes RAST documents if
crafts.json says `files` (its `ready` event in host mode), and lists its
commands if it says `commands` (`engine.commands`, or `ui.commands` in
PdfCraft). It reports
missing files, CSP refusals and page errors, and notes an app that now
offers more than crafts.json says.

    python3 -I apps/craft-web/package.py smoke <package> <dir with RAST's web_bridge.js, web_storage.js> [<version>]

Node 22 and Chrome; nothing from npm.

## Releasing

ArtCraft's new releases come by themselves: the **craft-upstream** workflow
looks at each app's latest stable upstream release,
and for a newer one downloads and verifies it as `build` does, then runs its
smoke test. The versions that pass are set in `crafts.json` on main,
released by the craft-web workflow and listed by a catalog run, so App Center
offers the update minutes after (RAST looks at the catalog every few
minutes, and App Center shows Update).

GitHub starts the workflow's hourly schedule only now and then, so
`watch.py` starts it instead: a timer on the maintainer's server runs it
every ten minutes. It reads ArtCraft's signed launcher catalog
(getartcraft.com/launcher-catalog.toml, verified with the pinned key; each
app's latest GitHub release when the catalog cannot be had), compares it
with crafts.json on main, and runs the workflow (`gh workflow run`) for a
version it was not run for, and again every six hours for one still held.
It decides nothing about what ships: the workflow verifies every download.

    python3 -I apps/craft-web/watch.py [--dry-run]

The timer (`rast-craft-watch.timer` and `.service` on the server) runs a
copy in `~/rast-automation/craft-watch/` as the maintainer's account, with
its own `gh` sign-in; copy `watch.py` and the key there again after
changing them. A version that fails is held: App Center keeps the one before it,
and an issue named "<App> <version> held from App Center" says why (one per
version; closed when a later run releases the app). Nightlies are left out.

By hand: set the app's `version` in `crafts.json`, then push the tag
`<package>-v<version>` (or run the Craft web apps workflow by hand). Every
release runs the smoke test before it publishes. The
catalog lists a package once `catalog.config.json` has its entry
(`package.py catalog-entries` prints them); the entries need a RAST whose
catalog tool knows app packages without a server and web page windows.
