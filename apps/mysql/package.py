#!/usr/bin/env python3
"""MySQL for RAST's App Center (package `mysql`, app `mysql`).

The package is MySQL's own build for Ubuntu 24.04, from MySQL's APT
repository (repo.mysql.com): the repository's index is checked against
MySQL's signature with the release key pinned here (mysql-release-key.asc,
fingerprint KEY_FINGERPRINT), and each .deb against the SHA-256 that index
lists. Their files are laid out as `mysql/` (bin/, lib/mysql/ and share/).
Beside it are the libraries MySQL is linked with that Ubuntu 24.04 does not
bring in RAST's containers (`lib/`, Ubuntu's own, from its signed archive),
RAST's program that runs it for one account (`bin/rast-mysql`) and RAST's
window (`ui/`, built by scripts/build-ui.sh). upstream.json holds the MySQL
version this repository releases now: the package's version is MySQL's, with
`build` (when above 0) as a fourth number for a change to RAST's own part.

    package.py check
        upstream.json and the package's files are well formed.
    package.py version
        Print the package's version (8.4.13, or 8.4.13.1 for build 1).
    package.py pinned
        Print the MySQL version it holds (8.4.13).
    package.py newest
        Print the newest MySQL 8.4 in MySQL's signed repository when it is
        newer than the pinned one, or nothing.
    package.py set <version>
        Pin that MySQL version in upstream.json.
    package.py build <dir>
        Download MySQL, verify it, and lay the package out in <dir> (without
        ui/). Run on Ubuntu 24.04: the libraries come from its signed archive
        (apt-get download).
    package.py smoke <dir>
        Run the laid out package's server as RAST does, for a made-up home
        folder: it starts, answers on its socket, keeps a database across a
        restart and stops cleanly.

Run with `python3 -I`.
"""

from __future__ import annotations

import contextlib
import gzip
import hashlib
import json
import lzma
import os
import re
import shutil
import signal
import subprocess
import sys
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
# 8.4.13, or 8.4.13.1 for a rebuild MySQL publishes as its own release.
VERSION = re.compile(r"^8\.4\.(0|[1-9]\d*)(\.[1-9]\d*)?$")
# MySQL's APT repository for Ubuntu 24.04, and the packages taken from it.
REPOSITORY = "https://repo.mysql.com/apt/ubuntu"
SUITE = "noble"
COMPONENT = "mysql-8.4-lts"
ARCHITECTURE = "amd64"
MYSQL_PACKAGES = (
    "mysql-community-server-core",
    "mysql-community-client-core",
    "mysql-community-client",
    "mysql-common",
)
# What of their files the package keeps: the server, the usual client tools,
# their own libraries and plugins, and the server's messages and character sets.
KEPT_PROGRAMS = ("mysqld", "mysql", "mysqladmin", "mysqldump", "mysqlcheck", "mysqlimport", "mysqlshow", "mysqlbinlog")
# Their dependencies that RAST's containers have already, or that are not
# libraries.
NOT_BUNDLED = re.compile(r"^(libc6|libgcc-s1|libstdc\+\+6|mysql-.*|debconf.*|adduser|perl.*|psmisc|passwd|lsb-base|init-system-helpers|libsystemd0)$")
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
    if build and pinned().count(".") == 3:
        fail("upstream.json: MySQL's version has four numbers already, so it takes no build")
    return f"{pinned()}.{build}" if build else pinned()


def get(url: str, dest: Path) -> None:
    request = urllib.request.Request(url, headers={"User-Agent": "rast-packages"})
    try:
        with urllib.request.urlopen(request, timeout=300) as answer, dest.open("wb") as out:
            if not answer.geturl().startswith(REPOSITORY + "/"):
                fail(f"{url} sent elsewhere: {answer.geturl()}")
            shutil.copyfileobj(answer, out)
    except OSError as error:
        fail(f"could not download {url}: {error}")


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as file:
        for block in iter(lambda: file.read(1 << 20), b""):
            digest.update(block)
    return digest.hexdigest()


def verified_release(signed: Path) -> str:
    """The text of the repository's InRelease, if MySQL's key signed it."""
    with tempfile.TemporaryDirectory() as home:
        gpg = ["gpg", "--homedir", home, "--batch", "--no-tty"]
        subprocess.run([*gpg, "--import", str(KEY_FILE)], check=True, capture_output=True)
        plain = Path(home) / "Release"
        out = subprocess.run(
            [*gpg, "--status-fd", "1", "--output", str(plain), "--decrypt", str(signed)],
            capture_output=True,
            text=True,
        )
        signed_by = [line.split() for line in out.stdout.splitlines() if line.startswith("[GNUPG:] VALIDSIG ")]
        # VALIDSIG <signing key> … <primary key>
        if out.returncode != 0 or not any(KEY_FINGERPRINT in (fields[2], fields[-1]) for fields in signed_by):
            fail(f"{signed.name} is not signed with MySQL's key {KEY_FINGERPRINT}:\n{out.stdout}{out.stderr}")
        print(f"{SUITE} InRelease: signed with {KEY_FINGERPRINT}")
        return plain.read_text()


def release_hashes(release: str) -> dict[str, tuple[str, int]]:
    """The SHA256 section of a Release file: path -> (sha256, size)."""
    hashes, inside = {}, False
    for line in release.splitlines():
        if not line.startswith(" "):
            inside = line.strip() == "SHA256:"
            continue
        if inside:
            fields = line.split()
            if len(fields) == 3 and re.fullmatch(r"[0-9a-f]{64}", fields[0]) and fields[1].isdigit():
                hashes[fields[2]] = (fields[0], int(fields[1]))
    return hashes


def stanzas(text: str) -> list[dict[str, str]]:
    """A Packages file's paragraphs (continuation lines are kept)."""
    found = []
    for block in re.split(r"\n\s*\n", text.strip()):
        fields, last = {}, None
        for line in block.splitlines():
            if line[:1] in (" ", "\t") and last:
                fields[last] += "\n" + line.strip()
            elif ":" in line:
                last, value = line.split(":", 1)
                fields[last] = value.strip()
        if fields:
            found.append(fields)
    return found


def chosen(packages: list[dict[str, str]], version: str) -> dict[str, dict[str, str]]:
    """The MYSQL_PACKAGES of `version` (8.4.13 is 8.4.13-1ubuntu24.04, 8.4.13.1
    is 8.4.13.1-1ubuntu24.04)."""
    picked = {}
    for name in MYSQL_PACKAGES:
        matches = [
            stanza for stanza in packages
            if stanza.get("Package") == name
            and stanza.get("Architecture") in (ARCHITECTURE, "all")
            and re.fullmatch(re.escape(version) + r"-\d+ubuntu24\.04", stanza.get("Version", ""))
        ]
        if not matches:
            versions = sorted({s.get("Version", "") for s in packages if s.get("Package") == name})
            fail(f"the repository has no {name} {version} (it has {', '.join(versions) or 'none'})")
        picked[name] = matches[-1]
    return picked


def checked(path: Path, sha: str, size: int) -> None:
    if path.stat().st_size != size or sha256(path) != sha:
        fail(f"{path.name} does not match the SHA-256 the signed index lists")


def depends(stanza: dict[str, str]) -> set[str]:
    """The Ubuntu packages a .deb depends on (the first of each choice)."""
    names = set()
    for part in stanza.get("Depends", "").replace("\n", " ").split(","):
        name = part.split("|")[0].strip().split(" ")[0].split(":")[0]
        if name and not NOT_BUNDLED.match(name):
            names.add(name)
    return names


def signed_index(work: Path) -> list[dict[str, str]]:
    """What MySQL's repository has, from its index signed with the pinned key."""
    get(f"{REPOSITORY}/dists/{SUITE}/InRelease", work / "InRelease")
    hashes = release_hashes(verified_release(work / "InRelease"))
    index = f"{COMPONENT}/binary-{ARCHITECTURE}/Packages"
    for suffix, opener in (("", open), (".gz", gzip.open), (".xz", lzma.open)):
        if index + suffix in hashes:
            break
    else:
        fail(f"the signed index lists no {index}")
    sha, size = hashes[index + suffix]
    packages_file = work / ("Packages" + suffix)
    get(f"{REPOSITORY}/dists/{SUITE}/{index}{suffix}", packages_file)
    checked(packages_file, sha, size)
    with opener(packages_file, "rt", encoding="utf-8") as file:
        return stanzas(file.read())


def version_key(version: str) -> tuple[int, ...]:
    return tuple(int(part) for part in version.split("."))


def newest(packages: list[dict[str, str]], current: str) -> str | None:
    """The newest MySQL 8.4 all MYSQL_PACKAGES are there for, when it is newer
    than `current`."""
    found = []
    for name in MYSQL_PACKAGES:
        found.append({
            match.group(1)
            for stanza in packages
            if stanza.get("Package") == name and stanza.get("Architecture") in (ARCHITECTURE, "all")
            and (match := re.fullmatch(r"([0-9.]+)-\d+ubuntu24\.04", stanza.get("Version", "")))
            and VERSION.match(match.group(1))
        })
    best = max(set.intersection(*found), key=version_key, default=None)
    return best if best and version_key(best) > version_key(current) else None


def pin(version: str) -> None:
    if not VERSION.match(version):
        fail(f"{version!r} is not a MySQL 8.4 version")
    if version == pinned():
        return  # with its build number
    UPSTREAM_FILE.write_text(json.dumps({"version": version, "build": 0}, separators=(",", ":")) + "\n")


def fetch(version: str, out: Path) -> set[str]:
    """MySQL's .debs of `version`, laid out in out/mysql; returns what they depend on."""
    with tempfile.TemporaryDirectory() as work:
        work = Path(work)
        picked = chosen(signed_index(work), version)
        root = work / "root"
        needs: set[str] = set()
        for name, stanza in picked.items():
            filename = stanza["Filename"]
            if ".." in filename.split("/") or filename.startswith("/"):
                fail(f"{name}: unexpected file name {filename!r}")
            deb = work / Path(filename).name
            get(f"{REPOSITORY}/{filename}", deb)
            checked(deb, stanza["SHA256"], int(stanza["Size"]))
            subprocess.run(["dpkg-deb", "-x", str(deb), str(root)], check=True)
            needs |= depends(stanza)
            print(f"{deb.name}: SHA-256 as signed")
        lay_out_mysql(root, out)
    return needs


def lay_out_mysql(root: Path, out: Path) -> None:
    """The .debs' files as the package keeps them: mysql/bin, mysql/lib/mysql
    (plugins and MySQL's own libraries) and mysql/share (messages, character
    sets)."""
    dest = out / "mysql"
    if dest.exists():
        shutil.rmtree(dest)
    (dest / "bin").mkdir(parents=True)
    for program in KEPT_PROGRAMS:
        found = [p for p in (root / "usr/sbin" / program, root / "usr/bin" / program) if p.is_file()]
        if not found:
            fail(f"MySQL's packages hold no {program}")
        shutil.copy2(found[0], dest / "bin" / program)
    library = root / "usr/lib/mysql"
    if not (library / "plugin").is_dir():
        fail("MySQL's packages hold no usr/lib/mysql/plugin")
    # $ORIGIN/../lib/mysql/private from bin/, as from usr/sbin and usr/bin.
    shutil.copytree(library, dest / "lib" / "mysql", symlinks=True)
    messages = next(iter(sorted(root.glob("usr/share/mysql*/english/errmsg.sys"))), None)
    charsets = next(iter(sorted(root.glob("usr/share/mysql*/charsets/Index.xml"))), None)
    if messages is None or charsets is None:
        fail("MySQL's packages hold no messages (english/errmsg.sys) or character sets")
    shutil.copytree(messages.parent.parent, dest / "share", symlinks=True)
    if not (dest / "share" / "charsets").is_dir():
        shutil.copytree(charsets.parent, dest / "share" / "charsets", symlinks=True)
    for link in dest.rglob("*"):
        if link.is_symlink():
            target = os.path.normpath(link.parent / os.readlink(link))
            if os.readlink(link).startswith("/") or not target.startswith(str(dest)):
                fail(f"{link.relative_to(dest)} points outside the package")
    docs = next(iter(sorted(root.glob("usr/share/doc/mysql-community-server-core"))), None)
    (out / "licenses").mkdir(exist_ok=True)
    for name in ("LICENSE", "copyright"):
        source = docs / name if docs else None
        if source and source.is_file():
            shutil.copyfile(source, out / "licenses" / ("mysql.txt" if name == "LICENSE" else "mysql-copyright.txt"))
    if not (out / "licenses" / "mysql.txt").exists() and not (out / "licenses" / "mysql-copyright.txt").exists():
        fail("MySQL's packages hold no licence")


def ubuntu_libraries(out: Path, needs: set[str]) -> None:
    """The libraries of the Ubuntu packages MySQL depends on, from Ubuntu's archive."""
    (out / "lib").mkdir(exist_ok=True)
    (out / "licenses").mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory() as work:
        os.chmod(work, 0o755)
        # apt checks each file against Ubuntu's signed lists.
        subprocess.run(["apt-get", "download", *(f"{name}:amd64" for name in sorted(needs))], cwd=work, check=True)
        for name in sorted(needs):
            debs = list(Path(work).glob(f"{name}_*.deb"))
            if len(debs) != 1:
                fail(f"apt-get downloaded {len(debs)} files for {name}")
            root = Path(work) / name
            subprocess.run(["dpkg-deb", "-x", str(debs[0]), str(root)], check=True)
            libraries = [path for path in root.rglob("*.so*") if path.is_file() and not path.is_symlink()]
            for library in libraries:
                shutil.copyfile(library, out / "lib" / library.name)
                os.chmod(out / "lib" / library.name, 0o644)
                # The names programs ask for (libfoo.so.1 -> libfoo.so.1.2.3).
            for link in root.rglob("*.so*"):
                if link.is_symlink() and (out / "lib" / Path(os.readlink(link)).name).exists() and not (out / "lib" / link.name).exists():
                    os.symlink(Path(os.readlink(link)).name, out / "lib" / link.name)
            copyright = root / "usr/share/doc" / name / "copyright"
            if copyright.is_file():
                shutil.copyfile(copyright, out / "licenses" / f"{name}.txt")
            print(f"{debs[0].name}: {', '.join(sorted(l.name for l in libraries)) or 'no libraries'}")


def build(out: Path) -> None:
    check()
    out.mkdir(parents=True, exist_ok=True)
    needs = fetch(pinned(), out)
    ubuntu_libraries(out, needs)
    (out / "bin").mkdir(exist_ok=True)
    shutil.copyfile(HERE / PROGRAM, out / PROGRAM)
    os.chmod(out / PROGRAM, 0o755)
    (out / "VERSION").write_text(package_version() + "\n")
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
            # The server says 8.4.13 for MySQL's rebuild 8.4.13.1 too.
            if not version.startswith(".".join(pinned().split(".")[:3])):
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
    elif command == "newest" and not args:
        # Only the version goes to standard output.
        with tempfile.TemporaryDirectory() as work, contextlib.redirect_stdout(sys.stderr):
            found = newest(signed_index(Path(work)), pinned())
        print(found or "")
    elif command == "set" and len(args) == 1:
        pin(args[0])
    elif command == "build" and len(args) == 1:
        build(Path(args[0]).resolve())
    elif command == "smoke" and len(args) == 1:
        smoke(Path(args[0]).resolve())
    else:
        fail(__doc__ or "")


if __name__ == "__main__":
    main(sys.argv[1:])
