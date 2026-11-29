# Craft apps (ArtCraft) for RAST

ArtCraft's Craft apps — PhotoCraft, PdfCraft, FilmCraft, WordCraft,
LightCraft, VectorCraft, EffectCraft, CADCraft, GridCraft, FigCraft,
DesignCraft, DeckCraft, SoundCraft, TextureCraft, MaterialCraft and Craft
Anything — publish web builds (WebAssembly) with each release. Each one is
its own App Center package here, so an administrator installs only the ones
they want and each updates on its own.

RAST shows the app's `web/index.html` as a web page window: a frame sandboxed
in an origin of its own, which reaches nothing of RAST (no session, no API)
and keeps no storage between visits.

From RAST 0.9.20 the page comes with RAST's bridge script, which runs an app
that follows ArtCraft's Craft web host contract in its same-document host
mode: the window opens the person's RAST file in it, Save writes the file
back, Save As and exports ask for a folder, and the app's page command API
answers other apps (AI Agent's `use_app`). `crafts.json` says what each
packaged build carries: `files` (the host mode: documents from RAST, with
`opens` for File Station's "Open with") and `commands` (the page command
API). The others open files from the person's device and save downloads.

## Files

| File | What it is |
|---|---|
| `crafts.json` | The apps: package id, name, upstream repository, the version packaged, and what its build carries (`files`, `opens`, `commands`) |
| `artcraft-release-signing-key.asc` | ArtCraft's release signing key, pinned (fingerprint in `crafts.json`) |
| `package.py` | `check`, `build <package> <out> [--smoke <scripts>]`, `smoke`, `upstream`, `update`, `tell`, `catalog-entries <minRastVersion>` |
| `smoke.mjs` | The smoke test: a build run as RAST shows it, in headless Chrome |
| `test_package.py` | Tests of `package.py` (`python3 -I -m unittest discover -s apps/craft-web -p "test_*.py"`) |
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
(every hour, or by hand) looks at each app's latest stable upstream release,
and for a newer one downloads and verifies it as `build` does, then runs its
smoke test. The versions that pass are set in `crafts.json` on main,
released by the craft-web workflow and listed by a catalog run, so App Center
offers the update within the hour (RAST looks at the catalog every few
minutes). A version that fails is held: App Center keeps the one before it,
and an issue named "<App> <version> held from App Center" says why (one per
version; closed when a later run releases the app). Nightlies are left out.

By hand: set the app's `version` in `crafts.json`, then push the tag
`<package>-v<version>` (or run the Craft web apps workflow by hand). Every
release runs the smoke test before it publishes. The
catalog lists a package once `catalog.config.json` has its entry
(`package.py catalog-entries` prints them); the entries need a RAST whose
catalog tool knows app packages without a server and web page windows.
