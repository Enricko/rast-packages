#!/usr/bin/env python3
"""code-server for RAST's App Center (package `code-server`, app `vscode`).

The package is code-server's own Linux release from
https://github.com/coder/code-server/releases (checked against the SHA-256
GitHub keeps for each release file), laid out as `code-server/`, with one folder added: RAST's own extension
(`extension/` here) among VS Code's built-in ones. Beside it is RAST's window
(`ui/`, built by scripts/build-ui.sh). upstream.json holds the version this
repository releases now: the package's version is code-server's, with `build`
(when above 0) as a fourth number for a change to RAST's own part, so
4.150.0.1 is newer than 4.150.0 and older than 4.150.1.

    package.py check
        upstream.json and the package's files are well formed.
    package.py version
        Print the package's version (4.150.0, or 4.150.0.1 for build 1).
    package.py pinned
        Print the code-server version it holds (4.150.0).
    package.py latest
        Print the newest stable upstream release (nothing when it is not
        newer than upstream.json's).
    package.py fetch <version> <target> <dir>
        Download code-server <version> for <target> (linux-x86_64 or
        linux-aarch64), verify it, unpack it as <dir>/code-server and add
        RAST's extension.
    package.py smoke <dir> <version>
        Run <dir>/code-server as RAST does (on a socket, its own sign-in off)
        and check that it answers with VS Code's page.
    package.py update <out.json>
        If upstream has a newer stable release: fetch it for linux-x86_64,
        smoke test it, and set it in upstream.json. <out.json> says what
        happened ({"released": [...]} or {"held": [...]}).

Uses `gh` (GH_TOKEN) for GitHub's API and downloads. Run with `python3 -I`.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import tarfile
import tempfile
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
UPSTREAM_FILE = HERE / "upstream.json"
UPSTREAM_REPO = "coder/code-server"
TARGETS = {"linux-x86_64": "amd64", "linux-aarch64": "arm64"}
VERSION = re.compile(r"^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$")
PROGRAM = "code-server/bin/code-server"
EXTENSION = HERE / "extension"
EXTENSION_FILES = ("package.json", "extension.js")
BUILT_IN = "code-server/lib/vscode/extensions"
EXTENSION_NAME = "rast-ai"
SMOKE_TIMEOUT = 90


def fail(message: str) -> None:
    sys.exit(f"package.py: {message}")


def version_key(version: str) -> tuple[int, int, int]:
    match = VERSION.match(version)
    if not match:
        raise ValueError(f"not a version: {version!r}")
    return tuple(int(part) for part in match.groups())  # type: ignore[return-value]


def pinned() -> str:
    data = json.loads(UPSTREAM_FILE.read_text())
    version = data.get("version", "")
    version_key(version)
    return version


def package_version() -> str:
    """code-server's version, and `build` after it when it is above 0."""
    build = json.loads(UPSTREAM_FILE.read_text()).get("build", 0)
    if isinstance(build, bool) or not isinstance(build, int) or not 0 <= build < 1000:
        raise ValueError(f"not a build number: {build!r}")
    return f"{pinned()}.{build}" if build else pinned()


def script_name() -> str:
    """The extension's script in the package, named after its contents.

    Browsers keep the files of built-in extensions for a year, under an
    address that changes only with VS Code's own build. A new `build` of this
    package has the same VS Code, so its script needs another name."""
    return f"extension-{sha256(EXTENSION / 'extension.js')[:16]}.js"


def add_extension(out: Path) -> None:
    """Put RAST's extension among VS Code's built-in ones."""
    built_in = out / BUILT_IN
    if not built_in.is_dir():
        fail(f"{BUILT_IN} is missing: VS Code keeps its built-in extensions elsewhere")
    dest = built_in / EXTENSION_NAME
    if dest.exists():
        fail(f"VS Code has a built-in extension named {EXTENSION_NAME} now")
    dest.mkdir()
    script = script_name()
    manifest = json.loads((EXTENSION / "package.json").read_text())
    manifest["browser"] = f"./{script}"
    (dest / "package.json").write_text(json.dumps(manifest, indent=2) + "\n")
    shutil.copyfile(EXTENSION / "extension.js", dest / script)
    for file in dest.iterdir():
        os.chmod(file, 0o644)


def asset_name(version: str, target: str) -> str:
    return f"code-server-{version}-linux-{TARGETS[target]}.tar.gz"


def gh(*args: str) -> str:
    return subprocess.run(
        ["gh", *args], check=True, capture_output=True, text=True
    ).stdout


def releases() -> list[dict]:
    out = gh("api", f"repos/{UPSTREAM_REPO}/releases?per_page=30")
    return json.loads(out)


def stable_release(items: list[dict]) -> dict | None:
    """The newest release that is not a draft or pre-release, has a version
    tag `v<x.y.z>` and both Linux archives with a SHA-256 digest."""
    best = None
    for release in items:
        if release.get("draft") or release.get("prerelease"):
            continue
        tag = release.get("tag_name", "")
        version = tag[1:] if tag.startswith("v") else ""
        if not VERSION.match(version):
            continue
        assets = {a.get("name"): a for a in release.get("assets", [])}
        if not all(
            str((assets.get(asset_name(version, t)) or {}).get("digest", "")).startswith("sha256:")
            for t in TARGETS
        ):
            continue
        if best is None or version_key(version) > version_key(best["version"]):
            best = {"version": version, "assets": assets}
    return best


def newer(latest: str | None, current: str) -> bool:
    return latest is not None and version_key(latest) > version_key(current)


def safe_members(archive: tarfile.TarFile, top: str) -> list[tarfile.TarInfo]:
    """Every member is inside `top/`, regular, a folder or a link that stays
    inside the archive; nothing else (devices, absolute paths, `..`)."""
    members = []
    for member in archive.getmembers():
        name = member.name.rstrip("/")
        parts = name.split("/")
        if name.startswith("/") or ".." in parts or parts[0] != top:
            raise ValueError(f"unexpected path in the archive: {member.name}")
        if not (member.isfile() or member.isdir() or member.issym() or member.islnk()):
            raise ValueError(f"unexpected kind of file in the archive: {member.name}")
        if member.issym() or member.islnk():
            target = member.linkname
            if member.issym():
                resolved = os.path.normpath(os.path.join(os.path.dirname(name), target))
            else:
                resolved = os.path.normpath(target)
            if target.startswith("/") or resolved.split("/")[0] != top:
                raise ValueError(f"a link leaves the archive: {member.name} -> {target}")
        members.append(member)
    return members


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as file:
        for block in iter(lambda: file.read(1 << 20), b""):
            digest.update(block)
    return digest.hexdigest()


def fetch(version: str, target: str, out: Path) -> None:
    version_key(version)
    if target not in TARGETS:
        fail(f"unknown target {target}")
    release = json.loads(gh("api", f"repos/{UPSTREAM_REPO}/releases/tags/v{version}"))
    if release.get("draft") or release.get("prerelease"):
        fail(f"v{version} is not a stable release")
    name = asset_name(version, target)
    asset = next((a for a in release.get("assets", []) if a.get("name") == name), None)
    if asset is None or not str(asset.get("digest", "")).startswith("sha256:"):
        fail(f"v{version} has no {name} with a digest")
    expected = asset["digest"].split(":", 1)[1]
    with tempfile.TemporaryDirectory() as work:
        work = Path(work)
        gh("release", "download", f"v{version}", "-R", UPSTREAM_REPO, "-p", name, "-D", str(work))
        archive = work / name
        actual = sha256(archive)
        if actual != expected:
            fail(f"{name}: SHA-256 {actual}, GitHub says {expected}")
        top = name[: -len(".tar.gz")]
        unpacked = work / "unpacked"
        unpacked.mkdir()
        with tarfile.open(archive) as tar:
            members = safe_members(tar, top)
            tar.extractall(unpacked, members=members, filter="tar")
        out.mkdir(parents=True, exist_ok=True)
        dest = out / "code-server"
        if dest.exists():
            shutil.rmtree(dest)
        shutil.move(str(unpacked / top), dest)
    program = out / PROGRAM
    if not program.is_file() or not os.access(program, os.X_OK):
        fail(f"{PROGRAM} is missing from {name}")
    add_extension(out)
    print(f"code-server {version} for {target}: {name} (sha256 {expected})")


def reported_version(output: str) -> str | None:
    """The version in `code-server --version`'s output: the first word of its
    last line. A first run logs that it wrote its config file before it."""
    lines = (output or "").strip().splitlines()
    return lines[-1].split()[0] if lines else None


def smoke(root: Path, version: str) -> None:
    """Run code-server as RAST runs it and ask for its page over the socket."""
    program = root / PROGRAM
    out = subprocess.run([str(program), "--version"], capture_output=True, text=True, timeout=60)
    if out.returncode != 0 or reported_version(out.stdout) != version:
        fail(f"`code-server --version` said {out.stdout!r} {out.stderr!r}")
    with tempfile.TemporaryDirectory() as home:
        home = Path(home)
        sock = home / "code.sock"
        env = {"HOME": str(home), "PATH": os.environ.get("PATH", "/usr/bin:/bin"), "LANG": "C.UTF-8"}
        process = subprocess.Popen(
            [
                str(program),
                "--socket", str(sock),
                "--socket-mode", "600",
                "--auth", "none",
                "--disable-telemetry",
                "--disable-update-check",
                "--disable-getting-started-override",
                str(home),
            ],
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
        )
        try:
            deadline = time.monotonic() + SMOKE_TIMEOUT
            while not sock.exists():
                if process.poll() is not None or time.monotonic() > deadline:
                    output = process.stdout.read().decode(errors="replace") if process.stdout else ""
                    fail(f"code-server did not open its socket: {output[-2000:]}")
                time.sleep(0.25)
            status, body = http_over_socket(sock, f"/?folder={home}")
            if status != 200 or "vscode-workbench-web-configuration" not in body:
                fail(f"code-server answered {status}: {body[:300]!r}")
            extension = root / BUILT_IN / EXTENSION_NAME
            if not all((extension / name).is_file() for name in ("package.json", script_name())):
                fail("RAST's extension is not in the package")
            status, _ = http_over_socket(sock, "/healthz")
            if status != 200:
                fail(f"code-server's /healthz answered {status}")
        finally:
            process.terminate()
            try:
                process.wait(10)
            except subprocess.TimeoutExpired:
                process.kill()
    print(f"code-server {version} starts and serves VS Code on a socket")


def http_over_socket(path: Path, target: str) -> tuple[int, str]:
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
        client.settimeout(30)
        client.connect(str(path))
        client.sendall(
            f"GET {target} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n".encode()
        )
        data = b""
        while chunk := client.recv(65536):
            data += chunk
    head, _, body = data.partition(b"\r\n\r\n")
    status = int(head.split(b" ", 2)[1])
    return status, body.decode(errors="replace")


def check() -> None:
    version = package_version()
    extension = json.loads((EXTENSION / "package.json").read_text())
    if extension.get("name") != EXTENSION_NAME or extension.get("browser") != "./extension.js":
        fail(f"extension/package.json: the extension is {EXTENSION_NAME}, run by the browser")
    if sorted(p.name for p in EXTENSION.iterdir()) != sorted(EXTENSION_FILES):
        fail(f"extension/ holds exactly {', '.join(EXTENSION_FILES)}")
    app = json.loads((HERE / "app.json").read_text())
    if app.get("id") != "vscode" or "server" in app:
        fail("app.json: the app is `vscode`, a window only (RAST runs code-server)")
    window = app.get("window", {})
    if window.get("entry") != "ui/app.js" or window.get("styles") != ["ui/app.css"]:
        fail("app.json: the window is ui/app.js and ui/app.css")
    commit = (HERE / "rast-commit.txt").read_text().strip()
    if not re.fullmatch(r"[0-9a-f]{40}", commit):
        fail("rast-commit.txt names no commit")
    print(f"code-server {version}: package files are well formed")


def update(out: Path) -> None:
    current = pinned()
    latest = stable_release(releases())
    result: dict = {"released": [], "held": []}
    if latest and newer(latest["version"], current):
        version = latest["version"]
        try:
            with tempfile.TemporaryDirectory() as work:
                fetch(version, "linux-x86_64", Path(work))
                smoke(Path(work), version)
        except SystemExit as error:
            result["held"].append({"version": version, "from": current, "why": str(error)})
        else:
            UPSTREAM_FILE.write_text(json.dumps({"version": version}, indent=2) + "\n")
            result["released"].append({"version": version, "from": current})
    out.write_text(json.dumps(result, indent=2) + "\n")
    print(json.dumps(result))


def main(argv: list[str]) -> None:
    if not argv:
        fail(__doc__ or "")
    command, args = argv[0], argv[1:]
    if command == "check" and not args:
        check()
    elif command == "version" and not args:
        print(package_version())
    elif command == "pinned" and not args:
        print(pinned())
    elif command == "latest" and not args:
        latest = stable_release(releases())
        if latest and newer(latest["version"], pinned()):
            print(latest["version"])
    elif command == "fetch" and len(args) == 3:
        fetch(args[0], args[1], Path(args[2]))
    elif command == "smoke" and len(args) == 2:
        smoke(Path(args[0]), args[1])
    elif command == "update" and len(args) == 1:
        update(Path(args[0]))
    else:
        fail(f"unknown command: {' '.join(argv)}")


if __name__ == "__main__":
    main(sys.argv[1:])
