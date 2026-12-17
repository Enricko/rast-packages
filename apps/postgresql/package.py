#!/usr/bin/env python3
"""PostgreSQL for RAST's App Center (runtime package `postgresql`).

The package is PostgreSQL itself, built from postgresql.org's own source
archive: the archive's SHA-256 must equal the one postgresql.org publishes
beside it (`.sha256`, fetched over HTTPS from ftp.postgresql.org), and
nothing in the source is changed. It is configured for a prefix of its own
and made relocatable (every program finds `lib/` next to its `bin/` through
`$ORIGIN`, and PostgreSQL finds `share/` relative to its programs), so RAST
installs each version side by side under
`/var/lib/rast/packages/runtimes/postgresql/<version>/`.

Which versions: one channel per PostgreSQL major version in
`catalog.config.json` (`packages.postgresql.channels`). postgresql.org's
own list of versions (https://www.postgresql.org/versions.json) says the
newest minor version of each; the catalog lists each built and released
version (tag `postgresql-v<version>`).

    package.py check
        The catalog configuration and this package's files are well formed.
    package.py channels
        Print the channels the catalog offers (one major version per line).
    package.py newest
        Print, as JSON, the newest official version of each channel that
        postgresql.org still supports: {"19": "19.0", "18": "18.7", ...}.
    package.py channel <version>
        Print the channel <version> belongs to (its major version); fails for
        a version that is not PostgreSQL's or a line the catalog leaves out.
    package.py build <version> <dir>
        Download the source, verify it, build and lay out the package in <dir>.
        Needs a C toolchain, bison, flex, patchelf and the -dev packages of
        OpenSSL, readline, zlib, zstd, lz4 and libuuid.
    package.py smoke <dir> <version>
        Run the laid out package as a person would: initdb, start the server
        on a socket in a temporary folder, use psql, pgcrypto, uuid-ossp and
        pg_dump, then stop it.

Run with `python3 -I`.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
CONFIG = HERE.parent.parent / "catalog.config.json"
PACKAGE = "postgresql"
VERSIONS_URL = "https://www.postgresql.org/versions.json"
SOURCE = "https://ftp.postgresql.org/pub/source"
# 18.7, 19.0: PostgreSQL's own numbering since version 10.
VERSION = re.compile(r"^(1[0-9]|[2-9][0-9])\.(0|[1-9][0-9]*)\Z")
# Libraries the programs may load from the system: the C library and the
# libraries every distribution with OpenSSL 3 has (same names since Ubuntu
# 22.04 and Debian 12). Everything of PostgreSQL's own is in lib/.
SYSTEM_LIBRARIES = re.compile(
    r"^(linux-vdso|linux-gate|ld-linux[-a-z0-9_.]*|libc|libm|libdl|libpthread|librt|"
    r"libssl|libcrypto|libz|libzstd|liblz4|libreadline|libtinfo|libncursesw?|libuuid|libgcc_s)\.so"
)
# What a person runs; the manifest names the same (catalog.config.json).
PROGRAMS = (
    "psql", "pg_dump", "pg_dumpall", "pg_restore", "pg_isready", "createdb", "dropdb",
    "createuser", "dropuser", "initdb", "pg_ctl", "postgres", "pg_basebackup",
    "pg_upgrade", "pgbench", "vacuumdb", "reindexdb", "clusterdb", "pg_config",
)
# Extensions people expect from a full PostgreSQL (contrib).
EXTENSIONS = ("pgcrypto", "uuid-ossp", "pg_stat_statements", "hstore", "citext", "pg_trgm", "postgres_fdw")
TIMEOUT = 120


def fail(message: str) -> None:
    sys.exit(f"package.py: {message}")


def config() -> dict:
    entry = json.loads(CONFIG.read_text()).get("packages", {}).get(PACKAGE)
    if not isinstance(entry, dict):
        fail(f"{CONFIG.name} has no packages.{PACKAGE}")
    return entry


def channels() -> list[str]:
    ids = [channel.get("id", "") for channel in config().get("channels", [])]
    for channel in ids:
        if not re.fullmatch(r"1[0-9]|[2-9][0-9]", channel):
            fail(f"{CONFIG.name}: channel {channel!r} is not a PostgreSQL major version")
    if not ids:
        fail(f"{CONFIG.name}: packages.{PACKAGE} has no channels")
    return ids


def get(url: str) -> bytes:
    request = urllib.request.Request(url, headers={"User-Agent": "rast-packages"})
    try:
        with urllib.request.urlopen(request, timeout=300) as answer:
            if not answer.geturl().startswith(("https://ftp.postgresql.org/", "https://www.postgresql.org/")):
                fail(f"{url} sent elsewhere: {answer.geturl()}")
            return answer.read()
    except OSError as error:
        fail(f"could not download {url}: {error}")
    raise AssertionError  # unreachable


def newest_of(versions: list[dict], offered: list[str]) -> dict[str, str]:
    """The newest minor version of each offered major that is still supported."""
    found: dict[str, str] = {}
    for entry in versions:
        major, minor = str(entry.get("major", "")), str(entry.get("latestMinor", ""))
        if major not in offered or entry.get("supported") is not True or not minor.isdigit():
            continue
        version = f"{major}.{int(minor)}"
        if VERSION.match(version):
            found[major] = version
    return {major: found[major] for major in offered if major in found}


def channel_of(version: str, offered: list[str]) -> str:
    """The channel a version is released in: its major version, offered."""
    if not VERSION.match(version):
        fail(f"{version!r} is not a PostgreSQL version (such as 18.7)")
    major = version.split(".", 1)[0]
    if major not in offered:
        fail(f"PostgreSQL {major} is not a channel of the catalog ({', '.join(offered)})")
    return major


def sha256_of(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as file:
        for block in iter(lambda: file.read(1 << 20), b""):
            digest.update(block)
    return digest.hexdigest()


def published_sha256(text: str, name: str) -> str:
    """The SHA-256 a `.sha256` file gives for `name` (`<hex>  <name>`)."""
    for line in text.splitlines():
        fields = line.split()
        if len(fields) == 2 and fields[1].lstrip("*") == name and re.fullmatch(r"[0-9a-f]{64}", fields[0]):
            return fields[0]
    fail(f"the published checksum file names no SHA-256 for {name}")
    raise AssertionError  # unreachable


def source(version: str, work: Path) -> Path:
    """The verified, unpacked source tree of `version`."""
    if not VERSION.match(version):
        fail(f"{version!r} is not a PostgreSQL version")
    name = f"postgresql-{version}.tar.bz2"
    base = f"{SOURCE}/v{version}/{name}"
    archive = work / name
    archive.write_bytes(get(base))
    expected = published_sha256(get(base + ".sha256").decode(), name)
    actual = sha256_of(archive)
    if actual != expected:
        fail(f"{name}: SHA-256 {actual}, postgresql.org publishes {expected}")
    print(f"{name}: SHA-256 {actual} matches postgresql.org's", file=sys.stderr)
    with tarfile.open(archive, "r:bz2") as tar:
        tar.extractall(work, filter="data")
    tree = work / f"postgresql-{version}"
    if not (tree / "configure").is_file():
        fail(f"{name} has no configure script")
    return tree


def run(argv: list[str], cwd: Path | None = None, env: dict | None = None) -> None:
    print("+", " ".join(argv), file=sys.stderr, flush=True)
    subprocess.run(argv, cwd=cwd, env=env, check=True, stdout=sys.stderr)


def elf_files(root: Path) -> list[Path]:
    found = []
    for path in sorted(root.rglob("*")):
        if path.is_file() and not path.is_symlink():
            with path.open("rb") as file:
                if file.read(4) == b"\x7fELF":
                    found.append(path)
    return found


def build(version: str, out: Path) -> None:
    if out.exists() and any(out.iterdir()):
        fail(f"{out} is not empty")
    out.mkdir(parents=True, exist_ok=True)
    jobs = str(os.cpu_count() or 2)
    with tempfile.TemporaryDirectory(prefix="pg-build-") as work:
        tree = source(version, Path(work))
        # The prefix holds "postgresql", so PostgreSQL keeps share/, lib/ and
        # include/ without a subfolder; the files are moved out of DESTDIR.
        prefix = "/opt/rast-postgresql"
        run([
            "./configure", f"--prefix={prefix}", "--disable-rpath",
            "--with-openssl", "--with-readline", "--with-zstd", "--with-lz4",
            "--with-uuid=e2fs", "--without-icu", "--without-libxml", "--without-llvm",
        ], cwd=tree)
        run(["make", f"-j{jobs}", "world-bin"], cwd=tree)
        stage = Path(work) / "stage"
        run(["make", f"DESTDIR={stage}", "install-world-bin"], cwd=tree)
        for item in (stage / prefix.lstrip("/")).iterdir():
            shutil.move(str(item), out / item.name)
        # PostgreSQL's licence goes with its programs.
        shutil.copy(tree / "COPYRIGHT", out / "COPYRIGHT")
    for path in elf_files(out):
        # Every program and library finds libpq and the others in lib/,
        # wherever it sits (bin/, lib/, or pgxs's test tools deep in lib/).
        up = os.path.relpath(out / "lib", path.parent)
        rpath = "$ORIGIN" if up == "." else f"$ORIGIN/{up}"
        run(["patchelf", "--set-rpath", rpath, str(path)])
        run(["strip", "--strip-unneeded", str(path)])
    lay_out_checks(out, version)
    print(f"postgresql {version} laid out in {out}", file=sys.stderr)


def lay_out_checks(root: Path, version: str) -> None:
    for program in PROGRAMS:
        if not os.access(root / "bin" / program, os.X_OK):
            fail(f"bin/{program} is missing")
    for extension in EXTENSIONS:
        if not (root / "share" / "extension" / f"{extension}.control").is_file():
            fail(f"the {extension} extension is missing")
    missing = []
    for path in elf_files(root):
        out = subprocess.run(["ldd", str(path)], capture_output=True, text=True)
        for line in out.stdout.splitlines():
            line = line.strip()
            if "not found" in line:
                missing.append(f"{path.relative_to(root)}: {line}")
                continue
            name = line.split()[0] if line else ""
            if "=>" in line and not line.split("=>")[1].strip().startswith(str(root)) and not SYSTEM_LIBRARIES.match(name):
                missing.append(f"{path.relative_to(root)} loads {name} from the system")
    if missing:
        fail("libraries:\n  " + "\n  ".join(missing))
    out = subprocess.run([str(root / "bin" / "pg_config"), "--version"], capture_output=True, text=True)
    if out.stdout.strip() != f"PostgreSQL {version}":
        fail(f"pg_config --version says {out.stdout.strip()!r}")


def smoke(root: Path, version: str) -> None:
    lay_out_checks(root, version)
    with tempfile.TemporaryDirectory(prefix="pg-smoke-") as work:
        data, sock = Path(work) / "data", Path(work) / "sock"
        sock.mkdir()
        env = {"PATH": f"{root / 'bin'}:/usr/bin:/bin", "LANG": "C.UTF-8", "HOME": work, "PGHOST": str(sock)}
        bin_ = root / "bin"

        def sql(statement: str, database: str = "postgres") -> str:
            out = subprocess.run(
                [str(bin_ / "psql"), "-X", "-A", "-t", "-v", "ON_ERROR_STOP=1", "-d", database, "-c", statement],
                env=env, capture_output=True, text=True, timeout=TIMEOUT,
            )
            if out.returncode != 0:
                fail(f"psql {statement!r}: {out.stderr.strip()}")
            return out.stdout.strip()

        for program in ("psql", "postgres", "pg_dump"):
            out = subprocess.run([str(bin_ / program), "--version"], env=env, capture_output=True, text=True)
            if f"(PostgreSQL) {version}" not in out.stdout:
                fail(f"{program} --version says {out.stdout.strip()!r}")
        run([str(bin_ / "initdb"), "-D", str(data), "-U", "postgres", "--auth=trust", "-E", "UTF8", "--locale=C.UTF-8"], env=env)
        options = f"-c listen_addresses='' -c unix_socket_directories='{sock}'"
        run([str(bin_ / "pg_ctl"), "-D", str(data), "-l", str(Path(work) / "log"), "-o", options, "-w", "-t", "60", "start"], env=env)
        try:
            env["PGUSER"] = "postgres"
            if not sql("SELECT version()").startswith(f"PostgreSQL {version} "):
                fail("the server reports another version")
            sql("CREATE DATABASE shop")
            for extension in ("pgcrypto", "uuid-ossp", "pg_stat_statements", "citext"):
                sql(f'CREATE EXTENSION "{extension}"', "shop")
            sql("CREATE TABLE items (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name citext, made timestamptz DEFAULT now())", "shop")
            sql("INSERT INTO items (name) VALUES ('Lamp'), ('Desk')", "shop")
            if sql("SELECT count(*) FROM items WHERE name = 'LAMP'", "shop") != "1":
                fail("citext did not compare without case")
            dump = subprocess.run([str(bin_ / "pg_dump"), "-d", "shop"], env=env, capture_output=True, text=True, timeout=TIMEOUT)
            if dump.returncode != 0 or "CREATE TABLE public.items" not in dump.stdout:
                fail(f"pg_dump: {dump.stderr.strip()}")
            sql("CREATE DATABASE copy")
            load = subprocess.run([str(bin_ / "psql"), "-X", "-q", "-v", "ON_ERROR_STOP=1", "-d", "copy"],
                                  input=dump.stdout, env=env, capture_output=True, text=True, timeout=TIMEOUT)
            if load.returncode != 0 or sql("SELECT count(*) FROM items", "copy") != "2":
                fail(f"the dump did not load: {load.stderr.strip()}")
        finally:
            run([str(bin_ / "pg_ctl"), "-D", str(data), "-m", "fast", "-w", "-t", "120", "stop"], env=env)
    print(f"postgresql {version} starts, answers psql, loads its extensions, dumps and stops cleanly")


def check() -> None:
    entry = config()
    offered = channels()
    runtime = entry.get("runtime", {})
    names = {executable.get("name") for executable in runtime.get("executables", [])}
    if names != set(PROGRAMS):
        fail(f"{CONFIG.name}: packages.{PACKAGE}.runtime.executables must name {', '.join(PROGRAMS)}")
    for executable in runtime.get("executables", []):
        if executable.get("path") != f"bin/{executable.get('name')}":
            fail(f"{CONFIG.name}: {executable.get('name')} is not in bin/")
    if entry.get("releaseRepos") != ["Enricko/rast-packages"] or "app" in entry:
        fail(f"{CONFIG.name}: packages.{PACKAGE} is a runtime released by this repository")
    print(f"postgresql: channels {', '.join(offered)}; package files are well formed")


def main(argv: list[str]) -> None:
    command, args = (argv[0], argv[1:]) if argv else ("", [])
    if command == "check" and not args:
        check()
    elif command == "channels" and not args:
        print("\n".join(channels()))
    elif command == "newest" and not args:
        print(json.dumps(newest_of(json.loads(get(VERSIONS_URL)), channels()), sort_keys=True))
    elif command == "channel" and len(args) == 1:
        print(channel_of(args[0], channels()))
    elif command == "build" and len(args) == 2:
        build(args[0], Path(args[1]).resolve())
    elif command == "smoke" and len(args) == 2:
        smoke(Path(args[0]).resolve(), args[1])
    else:
        fail(__doc__ or "")


if __name__ == "__main__":
    main(sys.argv[1:])
