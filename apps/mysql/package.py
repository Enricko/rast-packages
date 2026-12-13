#!/usr/bin/env python3
"""MySQL for RAST's App Center (package `mysql`, app `mysql`).

The package is MySQL's own Linux build ("Linux - Generic", glibc 2.28,
x86-64, minimal) from cdn.mysql.com, checked against MySQL's signature with
the release key pinned here (mysql-release-key.asc, fingerprint
KEY_FINGERPRINT), laid out as `mysql/`. Beside it are RAST's program that runs
it for one account (`bin/rast-mysql`), the two libraries the server is linked
with that Ubuntu 24.04 does not bring by those names (`lib/`, Ubuntu's own,
from its signed archive) and RAST's window (`ui/`, built by
scripts/build-ui.sh). upstream.json holds the MySQL version this repository
releases now: the package's version is MySQL's, with `build` (when above 0)
as a fourth number for a change to RAST's own part.

    package.py check
        upstream.json and the package's files are well formed.
    package.py version
        Print the package's version (8.4.13, or 8.4.13.1 for build 1).
    package.py pinned
        Print the MySQL version it holds (8.4.13).
    package.py build <dir>
        Download MySQL, verify its signature, and lay the package out in <dir>
        (without ui/). Run on Ubuntu 24.04: the libraries come from its signed
        archive (apt-get download).
    package.py smoke <dir>
        Run the laid out package's server as RAST does, for a made-up home
        folder: it starts, answers on its socket, keeps a database across a
        restart and stops cleanly.

Run with `python3 -I`.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import signal
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
UPSTREAM_FILE = HERE / "upstream.json"
KEY_FILE = HERE / "mysql-release-key.asc"
# MySQL Release Engineering <mysql-build@oss.oracle.com>: the key MySQL signs
# 8.4.7 and later with (https://dev.mysql.com/doc/refman/8.4/en/checking-gpg-signature.html).
KEY_FINGERPRINT = "BCA43417C3B485DD128EC6D4B7B3B788A8D3785C"
PROGRAM = "bin/rast-mysql"
VERSION = re.compile(r"^8\.4\.(0|[1-9]\d*)$")
# MySQL's own servers only.
DOWNLOADS = (
    "https://cdn.mysql.com/Downloads/MySQL-8.4/{name}",
    "https://downloads.mysql.com/archives/get/p/23/file/{name}",
)
SIGNATURES = (
    "https://dev.mysql.com/downloads/gpg/?file={name}&p=23",
    "https://downloads.mysql.com/archives/gpg/?file={name}&p=23",
)
# What of MySQL's build the package keeps: the server, the usual client
# tools, their libraries and the server's messages and character sets.
KEPT_PROGRAMS = ("mysqld", "mysql", "mysqladmin", "mysqldump", "mysqlcheck", "mysqlimport", "mysqlshow", "mysqlbinlog")
KEPT_TOP = ("bin", "lib", "share", "LICENSE", "README")
# Ubuntu 24.04 packages, and the libraries taken from each as the name MySQL
# asks for (Ubuntu 24.04 renamed libaio.so.1; its ABI on x86-64 is the same).
LIBRARIES = {
    "libaio1t64": [("libaio.so.1t64", "libaio.so.1")],
    "libnuma1": [("libnuma.so.1", "libnuma.so.1")],
}
SMOKE_TIMEOUT = 180


def fail(message: str) -> None:
    sys.exit(f"package.py: {message}")


def pinned() -> str:
    version = json.loads(UPSTREAM_FILE.read_text()).get("version", "")
    if not VERSION.match(version):
        fail(f"upstream.json: {version!r} is not a MySQL 8.4 version")
    return version


def package_version() -> str:
    """MySQL's version, and `build` after it when it is above 0."""
    build = json.loads(UPSTREAM_FILE.read_text()).get("build", 0)
    if isinstance(build, bool) or not isinstance(build, int) or not 0 <= build < 1000:
        fail(f"upstream.json: not a build number: {build!r}")
    return f"{pinned()}.{build}" if build else pinned()


def archive_name(version: str) -> str:
    return f"mysql-{version}-linux-glibc2.28-x86_64-minimal.tar.xz"


def download(urls: tuple, name: str, dest: Path) -> None:
    errors = []
    for url in urls:
        url = url.format(name=name)
        request = urllib.request.Request(url, headers={"User-Agent": "rast-packages"})
        try:
            with urllib.request.urlopen(request, timeout=120) as answer, dest.open("wb") as out:
                if not answer.geturl().startswith(("https://cdn.mysql.com/", "https://dev.mysql.com/", "https://downloads.mysql.com/")):
                    raise OSError(f"sent elsewhere: {answer.geturl()}")
                shutil.copyfileobj(answer, out)
            if dest.stat().st_size > 0:
                print(f"{name}: {url}")
                return
        except OSError as error:
            errors.append(f"{url}: {error}")
    fail(f"could not download {name}: {'; '.join(errors)}")


def verify(archive: Path, signature: Path) -> None:
    """MySQL's signature with the pinned key, and no other."""
    with tempfile.TemporaryDirectory() as home:
        gpg = ["gpg", "--homedir", home, "--batch", "--no-tty"]
        subprocess.run([*gpg, "--import", str(KEY_FILE)], check=True, capture_output=True)
        out = subprocess.run(
            [*gpg, "--status-fd", "1", "--verify", str(signature), str(archive)],
            capture_output=True,
            text=True,
        )
    signed = [
        line.split()
        for line in out.stdout.splitlines()
        if line.startswith("[GNUPG:] VALIDSIG ")
    ]
    # VALIDSIG <signing key> … <primary key>
    if not any(KEY_FINGERPRINT in (fields[2], fields[-1]) for fields in signed):
        fail(f"{archive.name} is not signed with MySQL's key {KEY_FINGERPRINT}:\n{out.stdout}{out.stderr}")
    print(f"{archive.name}: signed with {KEY_FINGERPRINT}")


def safe_members(archive: tarfile.TarFile, top: str) -> list[tarfile.TarInfo]:
    """The members under `top/` that the package keeps, none pointing out."""
    kept = []
    for member in archive.getmembers():
        parts = Path(member.name).parts
        if not parts or parts[0] != top or ".." in parts or member.name.startswith("/"):
            fail(f"unexpected member {member.name!r}")
        if len(parts) == 1:
            continue
        if parts[1] not in KEPT_TOP:
            continue
        if parts[1] == "bin" and len(parts) > 2 and parts[2] not in KEPT_PROGRAMS:
            continue
        if not (member.isfile() or member.isdir() or member.issym()):
            fail(f"unexpected member type {member.name!r}")
        if member.issym():
            target = Path(member.name).parent / member.linkname
            if member.linkname.startswith("/") or ".." in Path(os.path.normpath(target)).parts:
                fail(f"{member.name!r} points outside the archive")
        kept.append(member)
    return kept


def fetch(version: str, out: Path) -> None:
    name = archive_name(version)
    top = name[: -len(".tar.xz")]
    with tempfile.TemporaryDirectory() as work:
        work = Path(work)
        archive, signature = work / name, work / f"{name}.asc"
        download(DOWNLOADS, name, archive)
        download(SIGNATURES, name, signature)
        verify(archive, signature)
        unpacked = work / "unpacked"
        unpacked.mkdir()
        with tarfile.open(archive) as tar:
            tar.extractall(unpacked, members=safe_members(tar, top), filter="tar")
        dest = out / "mysql"
        if dest.exists():
            shutil.rmtree(dest)
        shutil.move(str(unpacked / top), dest)
    for program in ("mysqld", "mysql"):
        if not os.access(out / "mysql" / "bin" / program, os.X_OK):
            fail(f"{name} holds no bin/{program}")


def ubuntu_libraries(out: Path) -> None:
    (out / "lib").mkdir(exist_ok=True)
    (out / "licenses").mkdir(exist_ok=True)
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
            for library, as_name in libraries:
                found = next(iter(root.rglob(library)), None)
                if found is None:
                    fail(f"{name} holds no {library}")
                shutil.copyfile(found.resolve(), out / "lib" / as_name)
                os.chmod(out / "lib" / as_name, 0o644)
            shutil.copyfile(root / "usr/share/doc" / name / "copyright", out / "licenses" / f"{name}.txt")
            print(f"{debs[0].name}: {', '.join(as_name for _, as_name in libraries)}")


def build(out: Path) -> None:
    check()
    out.mkdir(parents=True, exist_ok=True)
    fetch(pinned(), out)
    ubuntu_libraries(out)
    (out / "bin").mkdir(exist_ok=True)
    shutil.copyfile(HERE / PROGRAM, out / PROGRAM)
    os.chmod(out / PROGRAM, 0o755)
    (out / "VERSION").write_text(package_version() + "\n")
    shutil.copyfile(out / "mysql" / "LICENSE", out / "licenses" / "mysql.txt")
    print(f"mysql {package_version()}: laid out in {out}")


def missing_libraries(root: Path) -> list[str]:
    env = {"LD_LIBRARY_PATH": str(root / "lib"), "PATH": "/usr/bin:/bin"}
    missing = []
    for program in ("mysqld", "mysql", "mysqldump"):
        out = subprocess.run(["ldd", str(root / "mysql" / "bin" / program)], capture_output=True, text=True, env=env)
        missing += [f"{program}: {line.strip()}" for line in out.stdout.splitlines() if "not found" in line]
    return missing


def client(root: Path, home: Path, sql: str) -> str:
    env = {"LD_LIBRARY_PATH": str(root / "lib"), "PATH": "/usr/bin:/bin", "HOME": str(home)}
    out = subprocess.run(
        [str(root / "mysql/bin/mysql"), f"--defaults-file={home}/.local/share/rast-mysql/client.cnf", "-N", "-B", "-e", sql],
        capture_output=True,
        text=True,
        env=env,
        timeout=60,
    )
    if out.returncode != 0:
        fail(f"mysql -e {sql!r}: {out.stderr}")
    return out.stdout.strip()


def serve(root: Path, home: Path, sock: Path) -> subprocess.Popen:
    env = {"HOME": str(home), "PATH": "/usr/bin:/bin", "LANG": "C.UTF-8"}
    process = subprocess.Popen([str(root / PROGRAM), "serve", str(sock)], env=env)
    deadline = time.monotonic() + SMOKE_TIMEOUT
    while not sock.exists():
        if process.poll() is not None or time.monotonic() > deadline:
            log = home / ".local/share/rast-mysql/mysqld.log"
            fail(f"rast-mysql did not open its socket:\n{log.read_text()[-3000:] if log.exists() else ''}")
        time.sleep(0.25)
    return process


def stop(process: subprocess.Popen) -> None:
    process.send_signal(signal.SIGTERM)
    try:
        process.wait(30)
    except subprocess.TimeoutExpired:
        process.kill()
        fail("rast-mysql did not stop within 30 seconds of SIGTERM")


def smoke(root: Path) -> None:
    said = subprocess.run([str(root / PROGRAM), "--version"], capture_output=True, text=True, timeout=30)
    if said.returncode != 0 or said.stdout.strip() != package_version():
        fail(f"`rast-mysql --version` said {said.stdout!r} {said.stderr!r}")
    if missing := missing_libraries(root):
        fail("libraries are missing:\n" + "\n".join(missing))
    with tempfile.TemporaryDirectory() as work:
        home = Path(work) / "home"
        home.mkdir()
        sock = Path(work) / "mysql.sock"
        process = serve(root, home, sock)
        try:
            version = client(root, home, "SELECT VERSION()")
            if not version.startswith(pinned()):
                fail(f"the server says it is {version!r}")
            client(root, home, "CREATE DATABASE shop; CREATE TABLE shop.t (id INT PRIMARY KEY); INSERT INTO shop.t VALUES (7)")
            for variable, wanted in (("skip_networking", "1"), ("performance_schema", "0")):
                seen = client(root, home, f"SELECT @@{variable}")
                if seen != wanted:
                    fail(f"@@{variable} is {seen}, not {wanted}")
            mode = (home / ".local/share/rast-mysql/client.cnf").stat().st_mode & 0o777
            if mode != 0o600:
                fail(f"client.cnf is readable by others ({mode:o})")
        finally:
            stop(process)
        if process.returncode != 0:
            fail(f"rast-mysql stopped with {process.returncode}")
        # Again: the same databases, the same password.
        process = serve(root, home, sock)
        try:
            if client(root, home, "SELECT id FROM shop.t") != "7":
                fail("the database did not outlast a restart")
        finally:
            stop(process)
    print(f"mysql {package_version()} starts as RAST runs it, keeps its databases and stops cleanly")


def check() -> None:
    version = package_version()
    app = json.loads((HERE / "app.json").read_text())
    window = app.get("window", {})
    if app.get("id") != "mysql" or "server" in app or window.get("adminOnly"):
        fail("app.json: the app is `mysql`, a window (RAST runs the server), granted like Terminal")
    if window.get("entry") != "ui/app.js" or window.get("styles") != ["ui/app.css"]:
        fail("app.json: the window is ui/app.js and ui/app.css")
    if not re.fullmatch(r"[0-9a-f]{40}", (HERE / "rast-commit.txt").read_text().strip()):
        fail("rast-commit.txt names no commit")
    if "BEGIN PGP PUBLIC KEY BLOCK" not in KEY_FILE.read_text():
        fail("mysql-release-key.asc holds no key")
    print(f"mysql {version}: package files are well formed")


def main(argv: list[str]) -> None:
    command, args = (argv[0], argv[1:]) if argv else ("", [])
    if command == "check" and not args:
        check()
    elif command == "version" and not args:
        print(package_version())
    elif command == "pinned" and not args:
        print(pinned())
    elif command == "build" and len(args) == 1:
        build(Path(args[0]).resolve())
    elif command == "smoke" and len(args) == 1:
        smoke(Path(args[0]).resolve())
    else:
        fail(__doc__ or "")


if __name__ == "__main__":
    main(sys.argv[1:])
