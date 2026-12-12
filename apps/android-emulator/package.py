#!/usr/bin/env python3
"""The Android Emulator package for RAST's App Center (package
`android-emulator`, app `android`).

It holds RAST's own phone program (`bin/rast-android`), RAST's window (`ui/`,
built by scripts/build-ui.sh), the list of what the program downloads from
Google once the person accepted Google's licence (`sdk.json`), and the X11
client libraries Google's emulator is linked with but does not bring
(`lib/`, Ubuntu 24.04's). Nothing of Google's is in it: the Android SDK
licence does not allow passing the SDK on.

    package.py check
        The package's files are well formed.
    package.py version
        Print the package's version.
    package.py build <dir>
        Lay the package out in <dir> (without ui/). Run on Ubuntu 24.04:
        the libraries come from its signed package archive (apt-get download).
    package.py smoke <dir>
        Check a laid out package: it starts, and holds nothing of Google's.

Run with `python3 -I`.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
PROGRAM = "bin/rast-android"
VERSION = re.compile(r"^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$")
# Ubuntu 24.04 packages and the libraries taken from each.
LIBRARIES = {
    "libx11-6": ["libX11.so.6"],
    "libx11-xcb1": ["libX11-xcb.so.1"],
    "libxext6": ["libXext.so.6"],
    "libxcb1": ["libxcb.so.1"],
    "libxau6": ["libXau.so.6"],
    "libxdmcp6": ["libXdmcp.so.6"],
    "libbsd0": ["libbsd.so.0"],
    "libmd0": ["libmd.so.0"],
}
# Parts of Google's SDK, by name: none may be in the package.
GOOGLES = ("emulator", "qemu-system", "system.img", "adb", "platform-tools", "ramdisk", "vendor.img")


def fail(message: str) -> None:
    sys.exit(f"package.py: {message}")


def version() -> str:
    text = (HERE / "VERSION").read_text().strip()
    if not VERSION.match(text):
        fail(f"VERSION is not a version: {text!r}")
    return text


def check() -> None:
    sdk = json.loads((HERE / "sdk.json").read_text())
    if not sdk["repository"].startswith("https://dl.google.com/android/repository/"):
        fail("sdk.json: Google's own list only")
    for part in sdk["parts"]:
        if set(part) != {"name", "folder", "into", "url", "sha1", "size"}:
            fail(f"sdk.json: {part.get('name')} has other fields than expected")
        if not part["url"].startswith("https://dl.google.com/android/repository/"):
            fail(f"sdk.json: {part['name']} comes from Google's own server only")
        if not re.fullmatch(r"[0-9a-f]{40}", part["sha1"]) or part["size"] <= 0:
            fail(f"sdk.json: {part['name']} has no SHA-1 and size")
        for path in (part["folder"], part["into"]):
            if path.startswith("/") or ".." in path.split("/"):
                fail(f"sdk.json: {part['name']} unpacks elsewhere")
    app = json.loads((HERE / "app.json").read_text())
    window = app.get("window", {})
    if app.get("id") != "android" or "server" in app or window.get("adminOnly") is not True:
        fail("app.json: the app is `android`, a window for administrators (RAST runs the phone)")
    if window.get("entry") != "ui/app.js" or window.get("styles") != ["ui/app.css"]:
        fail("app.json: the window is ui/app.js and ui/app.css")
    if not re.fullmatch(r"[0-9a-f]{40}", (HERE / "rast-commit.txt").read_text().strip()):
        fail("rast-commit.txt names no commit")
    print(f"android-emulator {version()}: package files are well formed")


def build(out: Path) -> None:
    check()
    (out / "bin").mkdir(parents=True, exist_ok=True)
    (out / "lib").mkdir(exist_ok=True)
    (out / "licenses").mkdir(exist_ok=True)
    shutil.copyfile(HERE / PROGRAM, out / PROGRAM)
    os.chmod(out / PROGRAM, 0o755)
    for name in ("VERSION", "sdk.json"):
        shutil.copyfile(HERE / name, out / name)
    with tempfile.TemporaryDirectory() as work:
        os.chmod(work, 0o755)
        # apt checks each file against Ubuntu's signed lists.
        subprocess.run(["apt-get", "download", *(f"{name}:amd64" for name in LIBRARIES)], cwd=work, check=True)
        for name, libraries in LIBRARIES.items():
            debs = list(Path(work).glob(f"{name}_*.deb"))
            if len(debs) != 1:
                fail(f"apt-get downloaded {len(debs)} files for {name}")
            root = Path(work) / name
            subprocess.run(["dpkg-deb", "-x", str(debs[0]), str(root)], check=True)
            for library in libraries:
                found = next(iter(root.rglob(library)), None)
                if found is None:
                    fail(f"{name} holds no {library}")
                shutil.copyfile(found.resolve(), out / "lib" / library)
                os.chmod(out / "lib" / library, 0o644)
            shutil.copyfile(root / "usr/share/doc" / name / "copyright", out / "licenses" / f"{name}.txt")
            print(f"{debs[0].name}: {', '.join(libraries)}")


def googles(root: Path) -> list[str]:
    return [
        str(path.relative_to(root))
        for path in root.rglob("*")
        if path.is_file() and path.name.lower().startswith(GOOGLES)
    ]


def smoke(root: Path) -> None:
    said = subprocess.run([str(root / PROGRAM), "--version"], capture_output=True, text=True, timeout=30)
    if said.returncode != 0 or said.stdout.strip() != version():
        fail(f"`rast-android --version` said {said.stdout!r} {said.stderr!r}")
    if found := googles(root):
        fail(f"the package holds files of Google's SDK: {', '.join(found)}")
    for libraries in LIBRARIES.values():
        for library in libraries:
            path = root / "lib" / library
            env = {"LD_LIBRARY_PATH": str(root / "lib"), "PATH": "/usr/bin:/bin"}
            out = subprocess.run(["ldd", str(path)], capture_output=True, text=True, env=env)
            if out.returncode != 0 or "not found" in out.stdout:
                fail(f"{library} misses a library:\n{out.stdout}{out.stderr}")
    print(f"android-emulator {version()} starts, and holds nothing of Google's")


def main(argv: list[str]) -> None:
    command, args = (argv[0], argv[1:]) if argv else ("", [])
    if command == "check" and not args:
        check()
    elif command == "version" and not args:
        print(version())
    elif command == "build" and len(args) == 1:
        build(Path(args[0]).resolve())
    elif command == "smoke" and len(args) == 1:
        smoke(Path(args[0]).resolve())
    else:
        fail(__doc__ or "")


if __name__ == "__main__":
    main(sys.argv[1:])
