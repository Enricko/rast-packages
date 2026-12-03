#!/usr/bin/env python3
"""Start the craft-upstream workflow as soon as ArtCraft publishes a Craft app.

    python3 -I apps/craft-web/watch.py [--dry-run]

GitHub runs the workflow's hourly schedule only now and then (most of its
runs are skipped), so a timer on the maintainer's server runs this every few
minutes instead. It reads ArtCraft's signed launcher catalog
(https://getartcraft.com/launcher-catalog.toml, the list ArtCraft's own
launcher installs from, verified with the launcher's pinned Ed25519 key), or
each app's latest GitHub release when the catalog cannot be had or verified,
and compares them with crafts.json on main. When an app has a newer stable
release with a signed web build that the workflow has not been started for,
it starts the workflow (`gh workflow run`), which verifies, smoke tests and
releases it. A version the workflow held is tried again every six hours.

Nothing here decides what ships: the workflow checks every download against
ArtCraft's signed checksums. Needs gh (signed in, allowed to run workflows)
and openssl. State: $XDG_STATE_HOME/rast-craft-watch/state.json.
"""

import base64
import json
import os
import re
import subprocess
import sys
import tempfile
import time
import tomllib
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = "Enricko/rast-packages"
WORKFLOW = "craft-upstream.yml"
CATALOG = "https://getartcraft.com/launcher-catalog.toml"
# ArtCraft's launcher verifies its catalog with this key
# (storytold/craft-launcher crates/core/assets/launcher-catalog-public-key.pem).
CATALOG_KEY = HERE / "artcraft-launcher-catalog.pub.pem"
MAX_CATALOG = 2 * 1024 * 1024
VERSION = re.compile(r"^[0-9]+\.[0-9]+\.[0-9]+$")
# A version the workflow was started for and that is still waiting (held by
# its smoke test, or a run that failed) is tried again after this long.
RETRY_SECONDS = 6 * 3600
BUSY = {"queued", "in_progress", "waiting", "requested", "pending"}


def log(message: str) -> None:
    print(f"craft-watch: {message}", flush=True)


def gh(*args: str) -> str:
    return subprocess.run(["gh", *args], check=True, capture_output=True, text=True, timeout=60).stdout


def version_key(version: str) -> tuple:
    return tuple(int(part) for part in version.split("."))


def newer(app: dict, version: str, assets: set[str], signature: bool = True) -> bool:
    """Whether `version` (a stable upstream release with these asset names)
    is newer than the packaged one and carries a web build with checksums
    (and their signature when the source lists signatures: ArtCraft's
    catalog leaves them out), as the workflow's own check (package.py
    newer_version) asks."""
    if not VERSION.match(version) or version_key(version) <= version_key(app["version"]):
        return False
    needed = {f"{app['repo']}-web-{version}.zip", "SHA256SUMS.txt"} | ({"SHA256SUMS.txt.asc"} if signature else set())
    return needed <= assets


def fetch(url: str) -> bytes:
    request = urllib.request.Request(url, headers={"User-Agent": "rast-craft-watch"})
    with urllib.request.urlopen(request, timeout=30) as response:
        data = response.read(MAX_CATALOG + 1)
    if len(data) > MAX_CATALOG:
        raise ValueError(f"{url} is larger than {MAX_CATALOG} bytes")
    return data


def verified(document: bytes, signature: bytes, key: Path) -> bool:
    """Whether `signature` (base64 of an Ed25519 signature) signs `document` under `key`."""
    try:
        raw = base64.b64decode(signature.strip(), validate=True)
    except ValueError:
        return False
    if len(raw) != 64:
        return False
    with tempfile.TemporaryDirectory(prefix="craft-watch-") as scratch:
        doc, sig = Path(scratch) / "catalog.toml", Path(scratch) / "catalog.sig"
        doc.write_bytes(document)
        sig.write_bytes(raw)
        done = subprocess.run(
            ["openssl", "pkeyutl", "-verify", "-pubin", "-inkey", str(key), "-rawin", "-in", str(doc), "-sigfile", str(sig)],
            capture_output=True,
            timeout=30,
        )
    return done.returncode == 0


def from_catalog(catalog: dict, owner: str) -> dict[str, tuple[str, set[str]]]:
    """Each upstream repository's latest stable release in ArtCraft's
    launcher catalog: {repo: (version, asset names)}."""
    found = {}
    for entry in catalog.get("apps", []):
        repo = str(entry.get("repo", ""))
        stable = (entry.get("releases") or {}).get("stable") or {}
        if not repo.startswith(f"{owner}/") or not stable or stable.get("prerelease"):
            continue
        version = str(stable.get("version", ""))
        assets = {str(asset.get("name", "")) for asset in stable.get("assets", [])}
        found[repo.split("/", 1)[1]] = (version, assets)
    return found


def from_github(config: dict) -> dict[str, tuple[str, set[str]]]:
    owner = config["upstream"]["owner"]
    found = {}
    for app in config["apps"]:
        try:
            release = json.loads(gh("api", f"repos/{owner}/{app['repo']}/releases/latest"))
        except (subprocess.SubprocessError, ValueError) as error:
            log(f"{owner}/{app['repo']}: no latest release ({error})")
            continue
        if release.get("draft") or release.get("prerelease"):
            continue
        tag = str(release.get("tag_name", ""))
        found[app["repo"]] = (tag[1:] if tag.startswith("v") else "", {a.get("name", "") for a in release.get("assets", [])})
    return found


def latest(config: dict) -> tuple[dict[str, tuple[str, set[str]]], str]:
    """Upstream's latest releases, and where they came from."""
    try:
        document, signature = fetch(CATALOG), fetch(CATALOG + ".sig")
        if not verified(document, signature, CATALOG_KEY):
            raise ValueError("its signature does not verify with the launcher's key")
        return from_catalog(tomllib.loads(document.decode("utf-8")), config["upstream"]["owner"]), "getartcraft.com"
    except (OSError, ValueError, subprocess.SubprocessError, tomllib.TOMLDecodeError) as error:
        log(f"ArtCraft's catalog: {error}; asking GitHub")
        return from_github(config), "GitHub"


def waiting(config: dict, releases: dict[str, tuple[str, set[str]]], signature: bool = True) -> list[str]:
    """`package@version` for each app with a newer release than crafts.json's."""
    out = []
    for app in config["apps"]:
        version, assets = releases.get(app["repo"], ("", set()))
        if newer(app, version, assets, signature):
            out.append(f"{app['package']}@{version}")
    return sorted(out)


def should_start(pending: list[str], state: dict, now: float) -> bool:
    """Start the workflow for a version it was not started for, and again
    for the same ones after RETRY_SECONDS."""
    if not pending:
        return False
    if state.get("started") != pending:
        return True
    return now - float(state.get("at", 0)) >= RETRY_SECONDS


def state_file() -> Path:
    base = Path(os.environ.get("XDG_STATE_HOME") or Path.home() / ".local" / "state")
    return base / "rast-craft-watch" / "state.json"


def main() -> None:
    dry = sys.argv[1:] == ["--dry-run"]
    if sys.argv[1:] and not dry:
        print(__doc__.strip().splitlines()[2].strip(), file=sys.stderr)
        sys.exit(2)
    config = json.loads(gh("api", "-H", "Accept: application/vnd.github.raw", f"repos/{REPO}/contents/apps/craft-web/crafts.json?ref=main"))
    releases, source = latest(config)
    pending = waiting(config, releases, signature=source == "GitHub")
    path = state_file()
    try:
        state = json.loads(path.read_text())
    except (OSError, ValueError):
        state = {}
    if not pending:
        log(f"every Craft app is at ArtCraft's latest stable release ({source})")
        return
    if not should_start(pending, state, time.time()):
        log(f"waiting on the workflow for {', '.join(pending)} ({source})")
        return
    runs = json.loads(gh("run", "list", "-R", REPO, "--workflow", WORKFLOW, "--limit", "5", "--json", "status"))
    if any(run.get("status") in BUSY for run in runs):
        log(f"newer: {', '.join(pending)} ({source}); a craft-upstream run is under way, next look then")
        return
    if dry:
        log(f"newer: {', '.join(pending)} ({source}); would start {WORKFLOW}")
        return
    gh("workflow", "run", WORKFLOW, "-R", REPO, "--ref", "main")
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps({"started": pending, "at": time.time()}) + "\n")
    log(f"newer: {', '.join(pending)} ({source}); started {WORKFLOW}")


if __name__ == "__main__":
    main()
