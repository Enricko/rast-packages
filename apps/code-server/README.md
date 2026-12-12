# VS Code (code-server)

[code-server](https://github.com/coder/code-server) as an App Center package
(`code-server`, desktop app id `vscode`): Visual Studio Code in a RAST
window, working on the person's own RAST home folder and the shared folders
they may use.

The package holds code-server's own Linux release (verified against the
SHA-256 GitHub keeps for it) with RAST's small extension (`extension/`) among
VS Code's built-in ones, and RAST's window for it (`ui/`). Its version is
code-server's, so App Center shows a new code-server release as an update of
this package; a change to RAST's own part adds a fourth number (4.150.0.1).

## With RAST AI

- **Ask RAST AI** (right-click in the editor or on files and folders in the
  Explorer, the sparkle in the editor's title bar, or the Command Palette)
  opens RAST AI on a new chat that names the file or quotes the selection,
  for the person to finish and send. It is there when the account may open
  RAST AI.
- RAST AI's `open_app` and File Station's "Open in VS Code" show a file, at
  its line, in the VS Code that already runs: its terminals and editors stay.
- Open Folder, Open File, Add Folder to Workspace and Save As (and Ctrl+S on a
  new file) open RAST's file dialog: File Station in a window over VS Code
  (RAST with `ui.pickFolder` in its window SDK). In a browser tab of its own,
  with an older RAST, and for what is not text, VS Code shows its own box.
  Dialogs other extensions open stay VS Code's own.
- The extension and the window speak over a `BroadcastChannel` in the
  person's browser. Nothing goes over the network, and RAST AI gets only what
  its message box shows.

## How RAST runs it

RAST (0.13 and later) does the rest; nothing here is a server program of its
own:

- Each person gets their own code-server, started when they open the window,
  in a sandbox container like their Terminal's: their home folder at
  `/home/<name>`, the shared folders they may use at `/shared/<name>`
  (read-only where File Station gives them read access only; RAST 0.13.3 and
  later, earlier ones have the home folder only), their own user id, a
  read-only system, no capabilities and RAST's limits. It is stopped after 30 minutes without an open window, when
  the person is turned off or their role changes, and when the package is
  removed or updated.
- code-server listens on a Unix socket only, with its own password off; RAST
  serves it at `/code/` to the signed-in person, with RAST's session and
  RAST's own cookies never passed on.
- Admins can install extensions from Open VSX (their code-server has a
  network); everyone else's code-server has none (they can install a
  `.vsix` file from their folder).
- VS Code is not open to everyone: an admin grants it per person, like
  Terminal. It needs Docker (App Center → Docker).

## Files

| Path | What |
| --- | --- |
| `upstream.json` | the code-server version this repository releases now |
| `app.json` | the window, as the catalog lists it |
| `ui/`, `ui-tests/` | the window, built with RAST's frontend at `rast-commit.txt` |
| `extension/` | RAST's extension inside VS Code |
| `package.py` | finds, downloads, verifies and smoke tests code-server's releases |

```sh
python3 -I package.py check
python3 -I -m unittest discover -s . -p "test_*.py"
scripts/build-ui.sh <RAST checkout> [out dir]   # → app.js + app.css
GH_TOKEN=… python3 -I package.py fetch 4.150.0 linux-x86_64 /tmp/cs
python3 -I package.py smoke /tmp/cs 4.150.0
```

## Updates

The `code-server-upstream` workflow looks for a newer stable code-server
release every hour. A newer one is downloaded, verified and smoke tested
(started as RAST starts it, on a socket, and asked for VS Code's page); if it
passes, it is set in `upstream.json` on main, released by the `code-server`
workflow as `code-server-v<version>` (both targets, each smoke tested on its
own architecture, with `SHA256SUMS` and build-provenance attestations), and
the catalog workflow is started, so App Center offers the update.

A version that fails is held (the run's summary says why) and tried again
the next hour. To ship a change to the window or
the extension before the next code-server version, raise `build` in
`upstream.json` and run the `code-server` workflow by hand (a new code-server
version drops `build` again). `package.py` names the extension's script after
its contents: browsers keep built-in extensions' files for a year, at an
address that stays the same for every `build` of one code-server version.
