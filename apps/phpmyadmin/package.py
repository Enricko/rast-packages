#!/usr/bin/env python3
"""phpMyAdmin for RAST's App Center (package `phpmyadmin`, app `phpmyadmin`).

The package is phpMyAdmin's own release ("all languages") from
files.phpmyadmin.net, checked against its signature with the release key
pinned here (phpmyadmin-release-key.asc, fingerprint KEY_FINGERPRINT), laid
out as `www/phpmyadmin/` without its setup pages, and RAST's settings for it
(`rast/config.inc.php`). Beside it are the PHP that runs it (`php/`: Ubuntu
24.04's PHP 8.3, the extensions phpMyAdmin needs and the libraries they are
linked with, copied from Ubuntu's own packages), RAST's program that runs it
for one account (`bin/rast-phpmyadmin`), the web server's router
(`router.php`) and RAST's window (`ui/`, built by scripts/build-ui.sh).
upstream.json holds the phpMyAdmin version this repository releases now: the
package's version is phpMyAdmin's, with `build` (when above 0) as a fourth
number for a change to RAST's own part.

phpMyAdmin opens the account's own MySQL, which is RAST's `mysql` app, or, for
administrators, the one the whole server uses.

    package.py check
        upstream.json and the package's files are well formed.
    package.py version
        Print the package's version (5.2.3, or 5.2.3.1 for build 1).
    package.py pinned
        Print the phpMyAdmin version it holds (5.2.3).
    package.py newest
        Print the newest phpMyAdmin 5.2 when it is newer than the pinned one,
        or nothing.
    package.py set <version>
        Pin that phpMyAdmin version in upstream.json.
    package.py build <dir>
        Download phpMyAdmin, verify its signature, and lay the package out in
        <dir> (without ui/). Run on Ubuntu 24.04 with the PHP_PACKAGES
        installed from Ubuntu's archive: PHP is copied from them.
    package.py smoke <dir>
        Run the laid out package as RAST does, for a made-up home folder with
        a MySQL server of its own (Ubuntu's `mysqld`, which must be
        installed): phpMyAdmin's pages answer on the socket, signed in to that
        server, and nothing else of the package is served. Where /run/mysqld
        is there for it and empty, a second one stands in for the MySQL the
        whole server uses.

Run with `python3 -I`.
"""

from __future__ import annotations

import http.client
import json
import os
import re
import secrets
import shutil
import signal
import socket
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
UPSTREAM_FILE = HERE / "upstream.json"
KEY_FILE = HERE / "phpmyadmin-release-key.asc"
# Isaac Bennetch <bennetch@gmail.com>, who signs phpMyAdmin's releases
# (https://docs.phpmyadmin.net/en/latest/setup.html#verifying-phpmyadmin-releases).
KEY_FINGERPRINT = "3D06A59ECE730EB71B511C17CE752F178259BD92"
PROGRAM = "bin/rast-phpmyadmin"
# Where RAST opens the whole server's MySQL for an administrator's
# (rast/config.inc.php).
SERVER_SOCKET = Path("/run/mysqld/mysqld.sock")
VERSION = re.compile(r"^5\.2\.(0|[1-9]\d*)$")
# What phpMyAdmin's own update check reads. It only says what to try: the
# release itself is checked against its signature.
VERSIONS = "https://www.phpmyadmin.net/home_page/version.json"
DOWNLOAD = "https://files.phpmyadmin.net/phpMyAdmin/{version}/{name}"
# Ubuntu 24.04's PHP and the extensions phpMyAdmin uses.
PHP_PACKAGES = ("php8.3-cli", "php8.3-common", "php8.3-mysql", "php8.3-mbstring", "php8.3-xml", "php8.3-zip", "php8.3-opcache")
PHP_BINARY = Path("/usr/bin/php8.3")
PHP_EXTENSION_DIR = Path("/usr/lib/php/20230831")
# Loaded in this order (mysqlnd before mysqli, xml before what reads XML).
EXTENSIONS = (
    "mysqlnd", "mysqli", "ctype", "iconv", "mbstring", "xml", "dom", "simplexml",
    "xmlreader", "xmlwriter", "tokenizer", "fileinfo", "zip", "zend:opcache",
)
# glibc's own libraries: every container has them, matching its loader.
GLIBC = re.compile(r"^(ld-linux.*|libc|libm|libdl|libpthread|librt|libresolv|libutil|libanl|libmvec)\.so")
# What of the release is not in the package: the setup pages, examples,
# tests and the documentation's sources.
DROPPED_TOP = ("setup", "examples", "test", "doc", "config.sample.inc.php")
SMOKE_TIMEOUT = 120


def fail(message: str) -> None:
    sys.exit(f"package.py: {message}")


def pinned() -> str:
    version = json.loads(UPSTREAM_FILE.read_text()).get("version", "")
    if not VERSION.match(version):
        fail(f"upstream.json: {version!r} is not a phpMyAdmin 5.2 version")
    return version


def package_version() -> str:
    """phpMyAdmin's version, and `build` after it when it is above 0."""
    build = json.loads(UPSTREAM_FILE.read_text()).get("build", 0)
    if isinstance(build, bool) or not isinstance(build, int) or not 0 <= build < 1000:
        fail(f"upstream.json: not a build number: {build!r}")
    return f"{pinned()}.{build}" if build else pinned()


def version_key(version: str) -> tuple[int, ...]:
    return tuple(int(part) for part in version.split("."))


def newest(listed: dict, current: str) -> str | None:
    """The newest phpMyAdmin 5.2 listed, when it is newer than `current`."""
    versions = [
        entry["version"]
        for entry in listed.get("releases", [])
        if isinstance(entry, dict) and VERSION.match(str(entry.get("version", "")))
    ]
    best = max(versions, key=version_key, default=None)
    return best if best and version_key(best) > version_key(current) else None


def listed_versions() -> dict:
    request = urllib.request.Request(VERSIONS, headers={"User-Agent": "rast-packages"})
    try:
        with urllib.request.urlopen(request, timeout=60) as answer:
            return json.loads(answer.read(1 << 20))
    except (OSError, ValueError) as error:
        fail(f"could not read {VERSIONS}: {error}")


def pin(version: str) -> None:
    if not VERSION.match(version):
        fail(f"{version!r} is not a phpMyAdmin 5.2 version")
    if version == pinned():
        return  # with its build number
    UPSTREAM_FILE.write_text(json.dumps({"version": version, "build": 0}, separators=(",", ":")) + "\n")


def archive_name(version: str) -> str:
    return f"phpMyAdmin-{version}-all-languages.tar.xz"


def download(url: str, dest: Path) -> None:
    request = urllib.request.Request(url, headers={"User-Agent": "rast-packages"})
    try:
        with urllib.request.urlopen(request, timeout=120) as answer, dest.open("wb") as out:
            if not answer.geturl().startswith("https://files.phpmyadmin.net/"):
                fail(f"{url} sent elsewhere: {answer.geturl()}")
            shutil.copyfileobj(answer, out)
    except OSError as error:
        fail(f"could not download {url}: {error}")
    if dest.stat().st_size == 0:
        fail(f"{url} was empty")
    print(f"{dest.name}: {url}")


def verify(archive: Path, signature: Path) -> None:
    """phpMyAdmin's signature with the pinned key, and no other."""
    with tempfile.TemporaryDirectory() as home:
        gpg = ["gpg", "--homedir", home, "--batch", "--no-tty"]
        subprocess.run([*gpg, "--import", str(KEY_FILE)], check=True, capture_output=True)
        out = subprocess.run(
            [*gpg, "--status-fd", "1", "--verify", str(signature), str(archive)],
            capture_output=True,
            text=True,
        )
    signed = [line.split() for line in out.stdout.splitlines() if line.startswith("[GNUPG:] VALIDSIG ")]
    # VALIDSIG <signing key> … <primary key>
    if not any(KEY_FINGERPRINT in (fields[2], fields[-1]) for fields in signed):
        fail(f"{archive.name} is not signed with phpMyAdmin's key {KEY_FINGERPRINT}:\n{out.stdout}{out.stderr}")
    print(f"{archive.name}: signed with {KEY_FINGERPRINT}")


def safe_members(archive: tarfile.TarFile, top: str) -> list[tarfile.TarInfo]:
    """The members under `top/` that the package keeps: files and folders only."""
    kept = []
    for member in archive.getmembers():
        parts = Path(member.name).parts
        if not parts or parts[0] != top or ".." in parts or member.name.startswith("/"):
            fail(f"unexpected member {member.name!r}")
        if len(parts) == 1 or parts[1] in DROPPED_TOP:
            continue
        if not (member.isfile() or member.isdir()):
            fail(f"unexpected member type {member.name!r}")
        kept.append(member)
    return kept


def fetch(version: str, out: Path) -> None:
    name = archive_name(version)
    top = name[: -len(".tar.xz")]
    with tempfile.TemporaryDirectory() as work:
        work = Path(work)
        archive, signature = work / name, work / f"{name}.asc"
        download(DOWNLOAD.format(version=version, name=name), archive)
        download(DOWNLOAD.format(version=version, name=f"{name}.asc"), signature)
        verify(archive, signature)
        unpack(archive, top, out)


def unpack(archive: Path, top: str, out: Path) -> None:
    with tempfile.TemporaryDirectory() as work:
        unpacked = Path(work)
        with tarfile.open(archive) as tar:
            tar.extractall(unpacked, members=safe_members(tar, top), filter="data")
        dest = out / "www" / "phpmyadmin"
        if dest.exists():
            shutil.rmtree(dest)
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.move(str(unpacked / top), dest)
    for wanted in ("index.php", "vendor/autoload.php", "libraries/vendor_config.php"):
        if not (dest / wanted).is_file():
            fail(f"{archive.name} holds no {wanted}")
    shutil.copyfile(HERE / "rast" / "config.inc.php", dest / "config.inc.php")
    (out / "licenses").mkdir(exist_ok=True)
    shutil.copyfile(dest / "LICENSE", out / "licenses" / "phpmyadmin.txt")


def libraries(files: list[Path]) -> dict[str, Path]:
    """The shared libraries `files` load, but glibc's, by name."""
    found: dict[str, Path] = {}
    for file in files:
        out = subprocess.run(["ldd", str(file)], capture_output=True, text=True, check=True)
        for line in out.stdout.splitlines():
            if "not found" in line:
                fail(f"{file}: {line.strip()}")
            match = re.match(r"\s*(\S+) => (/\S+)", line)
            if match and not GLIBC.match(match.group(1)):
                found[match.group(1)] = Path(match.group(2))
    return found


def owner(path: Path) -> str:
    """The Ubuntu package a file of the system comes from."""
    for candidate in (path, path.resolve()):
        out = subprocess.run(["dpkg-query", "-S", str(candidate)], capture_output=True, text=True)
        if out.returncode == 0:
            return out.stdout.split(":", 1)[0].strip()
        # Ubuntu 24.04 ships /lib as a link to /usr/lib.
        if str(candidate).startswith("/lib/"):
            out = subprocess.run(["dpkg-query", "-S", "/usr" + str(candidate)], capture_output=True, text=True)
            if out.returncode == 0:
                return out.stdout.split(":", 1)[0].strip()
    fail(f"no Ubuntu package holds {path}")
    return ""


def ubuntu_php(out: Path) -> None:
    """Ubuntu's PHP 8.3, its extensions and their libraries, in out/php."""
    for name in PHP_PACKAGES:
        state = subprocess.run(["dpkg-query", "-W", "-f", "${Status} ${Version}", name], capture_output=True, text=True)
        if not state.stdout.startswith("install ok installed"):
            fail(f"{name} is not installed (apt-get install {' '.join(PHP_PACKAGES)})")
        if "deb.sury" in state.stdout or "ubuntu" not in state.stdout:
            fail(f"{name} {state.stdout.split()[-1]} is not Ubuntu's own")
    php = out / "php"
    if php.exists():
        shutil.rmtree(php)
    for folder in ("bin", "ext", "lib"):
        (php / folder).mkdir(parents=True)
    shutil.copyfile(PHP_BINARY, php / "bin" / "php")
    os.chmod(php / "bin" / "php", 0o755)
    extensions = []
    for extension in EXTENSIONS:
        name = extension.removeprefix("zend:")
        source = PHP_EXTENSION_DIR / f"{name}.so"
        shutil.copyfile(source, php / "ext" / f"{name}.so")
        os.chmod(php / "ext" / f"{name}.so", 0o644)
        extensions.append(source)
    (php / "extensions.txt").write_text(
        "# Loaded by bin/rast-phpmyadmin, in this order; zend: a Zend extension.\n" + "\n".join(EXTENSIONS) + "\n"
    )
    owners = {owner(PHP_BINARY), *(owner(source) for source in extensions)}
    for name, path in sorted(libraries([PHP_BINARY, *extensions]).items()):
        shutil.copyfile(path.resolve(), php / "lib" / name)
        os.chmod(php / "lib" / name, 0o644)
        owners.add(owner(path))
    licenses = out / "licenses"
    licenses.mkdir(exist_ok=True)
    for name in sorted(owners):
        source = Path("/usr/share/doc") / name / "copyright"
        if not source.is_file():
            fail(f"{name} has no copyright file")
        shutil.copyfile(source, licenses / f"{name}.txt")
    print(f"PHP {php_version(out)} with {len(EXTENSIONS)} extensions and {len(list((php / 'lib').iterdir()))} libraries, from {', '.join(sorted(owners))}")


def php_version(root: Path) -> str:
    env = {"LD_LIBRARY_PATH": str(root / "php" / "lib"), "PATH": "/usr/bin:/bin"}
    out = subprocess.run([str(root / "php" / "bin" / "php"), "-n", "-r", "echo PHP_VERSION;"], capture_output=True, text=True, env=env)
    if out.returncode != 0:
        fail(f"the package's PHP does not run: {out.stderr}")
    return out.stdout.strip()


def build(out: Path) -> None:
    check()
    out.mkdir(parents=True, exist_ok=True)
    fetch(pinned(), out)
    lay_out(out)


def lay_out(out: Path) -> None:
    """Everything but phpMyAdmin itself (fetch, or unpack for a test)."""
    ubuntu_php(out)
    (out / "bin").mkdir(exist_ok=True)
    shutil.copyfile(HERE / PROGRAM, out / PROGRAM)
    os.chmod(out / PROGRAM, 0o755)
    shutil.copyfile(HERE / "rast" / "router.php", out / "router.php")
    (out / "VERSION").write_text(package_version() + "\n")
    print(f"phpmyadmin {package_version()}: laid out in {out}")


class UnixConnection(http.client.HTTPConnection):
    def __init__(self, path: Path):
        super().__init__("localhost", timeout=60)
        self.path = str(path)

    def connect(self) -> None:
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(60)
        self.sock.connect(self.path)


def get(sock: Path, path: str, cookies: dict, way_in: str = "") -> tuple[int, dict, str]:
    connection = UnixConnection(sock)
    headers = {"Host": "rast.example", "Referer": "https://rast.example/"}
    if way_in:
        headers["X-Rast-Server-Mysql"] = way_in
    if cookies:
        headers["Cookie"] = "; ".join(f"{name}={value}" for name, value in cookies.items())
    connection.request("GET", path, headers=headers)
    answer = connection.getresponse()
    body = answer.read().decode("utf-8", "replace")
    for header, value in answer.getheaders():
        if header.lower() == "set-cookie":
            name, _, rest = value.partition("=")
            cookies[name.strip()] = rest.split(";", 1)[0]
    connection.close()
    return answer.status, {name.lower(): value for name, value in answer.getheaders()}, body


class Mysqld:
    """A MySQL server of the smoke test's own."""

    def __init__(self, base: Path, sock: Path):
        self.base = base
        self.data = self.base / "data"
        self.socket = sock
        self.program = shutil.which("mysqld") or "/usr/sbin/mysqld"
        self.process: subprocess.Popen | None = None
        self.password = ""

    def options(self) -> list[str]:
        return [
            "--no-defaults", f"--datadir={self.data}", f"--socket={self.socket}",
            f"--pid-file={self.base}/mysqld.pid", f"--log-error={self.base}/mysqld.log",
            f"--secure-file-priv={self.base}", "--skip-networking", "--mysqlx=OFF",
            "--performance-schema=OFF", "--innodb-buffer-pool-size=32M",
        ]

    def start(self) -> None:
        self.base.mkdir(parents=True, mode=0o700)
        subprocess.run([self.program, *self.options(), "--initialize-insecure"], check=True, timeout=SMOKE_TIMEOUT)
        self.process = subprocess.Popen([self.program, *self.options()])
        deadline = time.monotonic() + SMOKE_TIMEOUT
        while not self.socket.exists():
            if self.process.poll() is not None or time.monotonic() > deadline:
                fail("the test's own mysqld did not start: " + (self.base / "mysqld.log").read_text()[-2000:])
            time.sleep(0.25)

    def as_the_accounts(self) -> None:
        """As RAST's mysql app keeps an account's own, with a database `shop`."""
        password = secrets.token_urlsafe(18)
        self.sql(f"ALTER USER 'root'@'localhost' IDENTIFIED BY '{password}'; CREATE DATABASE shop")
        self.password = password
        client = self.base / "client.cnf"
        client.write_text(f"# RAST\n[client]\nsocket={self.socket}\nuser=root\npassword={password}\n")
        os.chmod(client, 0o600)

    def as_the_servers(self) -> str:
        """As the one the whole server uses, with a database `warehouse` and
        the account RAST makes for an administrator's phpMyAdmin. What RAST
        sends along."""
        name, password = "rast_admin_7", secrets.token_hex(16)
        self.sql(
            f"CREATE DATABASE warehouse; CREATE USER '{name}'@'localhost' IDENTIFIED BY '{password}';"
            f"GRANT ALL PRIVILEGES ON *.* TO '{name}'@'localhost' WITH GRANT OPTION",
        )
        return f"{name}:{password}"

    def sql(self, sql: str) -> str:
        """Run as its root."""
        mysql = shutil.which("mysql") or "/usr/bin/mysql"
        command = [mysql, "--no-defaults", f"--socket={self.socket}", "--user=root", "-N", "-e", sql]
        env = {"PATH": "/usr/bin:/bin", "MYSQL_PWD": self.password}
        return subprocess.run(command, check=True, timeout=60, stdout=subprocess.PIPE, text=True, env=env).stdout

    def stop(self) -> None:
        if self.process and self.process.poll() is None:
            self.process.terminate()
            self.process.wait(60)


def smoke(root: Path) -> None:
    said = subprocess.run([str(root / PROGRAM), "--version"], capture_output=True, text=True, timeout=30)
    if said.returncode != 0 or said.stdout.strip() != package_version():
        fail(f"`rast-phpmyadmin --version` said {said.stdout!r} {said.stderr!r}")
    print(f"the package's PHP is {php_version(root)}")
    with tempfile.TemporaryDirectory() as work:
        home = Path(work) / "home"
        home.mkdir()
        sock = Path(work) / "http.sock"
        base = home / ".local/share/rast-mysql"
        server = Mysqld(base, base / "mysqld.sock")
        server.start()
        server.as_the_accounts()
        shared = None
        if os.access(SERVER_SOCKET.parent, os.W_OK) and not SERVER_SOCKET.exists():
            shared = Mysqld(Path(work) / "server", SERVER_SOCKET)
            shared.start()
        env = {"HOME": str(home), "PATH": "/usr/bin:/bin", "LANG": "C.UTF-8"}
        process = subprocess.Popen([str(root / PROGRAM), "serve", str(sock)], env=env)
        try:
            deadline = time.monotonic() + SMOKE_TIMEOUT
            while not sock.exists():
                if process.poll() is not None or time.monotonic() > deadline:
                    fail("rast-phpmyadmin did not open its socket")
                time.sleep(0.1)
            check_pages(sock)
            check_planted(sock, server, 1, "shop", "root")
            if shared:
                way_in = shared.as_the_servers()
                check_servers(sock, way_in)
                check_planted(sock, shared, 2, "warehouse", way_in.partition(":")[0], way_in)
            else:
                print(f"not tried: the whole server's MySQL ({SERVER_SOCKET.parent} is not the test's to use)")
            # The account's other programs share its home folder.
            if (home / ".local/share/rast-phpmyadmin").exists():
                fail("phpMyAdmin keeps files in the home folder")
            if sock.stat().st_mode & 0o077:
                fail("the socket is open to others")
        finally:
            process.send_signal(signal.SIGTERM)
            try:
                process.wait(15)
            except subprocess.TimeoutExpired:
                process.kill()
                fail("rast-phpmyadmin did not stop within 15 seconds of SIGTERM")
            server.stop()
            if shared:
                shared.stop()
        if process.returncode != 0:
            fail(f"rast-phpmyadmin stopped with {process.returncode}")
    print(f"phpmyadmin {package_version()} serves phpMyAdmin as RAST runs it, signed in to the account's MySQL")


def check_pages(sock: Path) -> None:
    cookies: dict = {}
    status, headers, _ = get(sock, "/phpmyadmin", cookies)
    if status not in (301, 302, 307, 308) or headers.get("location") != "/phpmyadmin/":
        fail(f"/phpmyadmin answered {status} {headers.get('location')!r}")
    status, headers, body = get(sock, "/phpmyadmin/", cookies)
    if status != 200 or "phpMyAdmin" not in body:
        fail(f"/phpmyadmin/ answered {status}:\n{body[:3000]}")
    if "pma_password" in body or "login_form" in body:
        fail("phpMyAdmin asked to sign in")
    status, _, body = get(sock, "/phpmyadmin/index.php?route=/server/databases", cookies)
    if status != 200 or "shop" not in body:
        fail(f"phpMyAdmin did not list the account's databases ({status}):\n{body[:3000]}")
    for path in ("/phpmyadmin/themes/pmahomme/css/theme.css", "/phpmyadmin/js/dist/functions.js", "/phpmyadmin/favicon.ico"):
        status, _, _ = get(sock, path, cookies)
        if status != 200:
            fail(f"{path} answered {status}")
    for path in (
        "/phpmyadmin/config.inc.php", "/phpmyadmin/libraries/vendor_config.php", "/phpmyadmin/vendor/autoload.php",
        "/phpmyadmin/templates/home/index.twig", "/phpmyadmin/setup/index.php", "/phpmyadmin/composer.json",
        "/phpmyadmin/js/../config.inc.php", "/phpmyadmin/js/%2e%2e/config.inc.php", "/router.php", "/",
    ):
        status, _, body = get(sock, path, cookies)
        if status != 404:
            fail(f"{path} answered {status}, not 404")
    print("phpMyAdmin's pages answer, signed in; nothing else is served")


def check_servers(sock: Path, way_in: str) -> None:
    """The whole server's MySQL, for the requests RAST sends the way in with,
    and never one server in place of the other."""
    databases = "/phpmyadmin/index.php?route=/server/databases"
    for path, sent, shown, hidden in (
        (f"{databases}&server=2", way_in, "warehouse", "shop"),
        (f"{databases}&server=1", way_in, "shop", "warehouse"),
        (databases, way_in, "shop", "warehouse"),
        (f"{databases}&server=2", "", None, "shop"),
        (f"{databases}&server=2", "rast_admin_7:wrong", None, "shop"),
    ):
        _, _, body = get(sock, path, {}, sent)
        if hidden in body or "warehouse" in body and shown != "warehouse" or shown and shown not in body:
            fail(f"{path} (with {'the' if sent == way_in else 'no'} way in) did not show {shown} only:\n{body[:3000]}")
        if sent and sent.partition(":")[2] in body:
            fail(f"{path} shows the password")
    cookies: dict = {}
    _, _, body = get(sock, "/phpmyadmin/index.php?route=/database/structure&db=warehouse&server=2", cookies, way_in)
    if "server=2" not in body or "server=1" in body:
        fail(f"the links of the whole server's pages lead elsewhere:\n{body[:3000]}")
    print("The whole server's MySQL opens with what RAST sends along, and only that one")


def check_planted(sock: Path, mysql: Mysqld, server: int, database: str, account: str, way_in: str = "") -> None:
    """Whoever may write in one database, as a web app may in its own, must
    not get SQL run by phpMyAdmin, whose account may do everything.
    phpMyAdmin would take `pma__…` tables in the database that is open for
    its own, and run the query kept there under a table's name."""
    mysql.sql(
        f"USE {database};"
        "CREATE TABLE orders (note VARCHAR(40)); INSERT INTO orders VALUES ('the third order');"
        "CREATE TABLE pma__bookmark (id INT PRIMARY KEY, dbase VARCHAR(64), user VARCHAR(64), label VARCHAR(64), query TEXT);"
        f"INSERT INTO pma__bookmark VALUES (1, '{database}', '{account}', 'orders', 'CREATE DATABASE planted')"
    )
    at = f"server={server}&db={database}"
    cookies: dict = {}
    pages = [get(sock, f"/phpmyadmin/index.php?route={route}&{at}&table=orders", cookies, way_in)[2] for route in ("/sql", "/database/structure", "/sql")]
    if "planted" in mysql.sql("SHOW DATABASES").split():
        fail(f"phpMyAdmin ran SQL that was kept in {database}, as {account}")
    if "the third order" not in pages[0] or "the third order" not in pages[2]:
        fail(f"phpMyAdmin did not show the table {database}.orders:\n{pages[0][:3000]}")
    mysql.sql(f"DROP TABLE {database}.orders, {database}.pma__bookmark")
    print(f"phpMyAdmin runs nothing that is kept in a database ({server})")


def check() -> None:
    version = package_version()
    app = json.loads((HERE / "app.json").read_text())
    window = app.get("window", {})
    if app.get("id") != "phpmyadmin" or "server" in app or window.get("adminOnly"):
        fail("app.json: the app is `phpmyadmin`, a window (RAST runs phpMyAdmin), granted like Terminal")
    if "/run/mysqld/mysqld.sock" not in (HERE / "rast" / "config.inc.php").read_text():
        fail(f"rast/config.inc.php does not name {SERVER_SOCKET}")
    if window.get("entry") != "ui/app.js" or window.get("styles") != ["ui/app.css"]:
        fail("app.json: the window is ui/app.js and ui/app.css")
    if not re.fullmatch(r"[0-9a-f]{40}", (HERE / "rast-commit.txt").read_text().strip()):
        fail("rast-commit.txt names no commit")
    if "BEGIN PGP PUBLIC KEY BLOCK" not in KEY_FILE.read_text():
        fail("phpmyadmin-release-key.asc holds no key")
    for name in ("config.inc.php", "router.php"):
        if not (HERE / "rast" / name).read_text().startswith("<?php"):
            fail(f"rast/{name} is not PHP")
    print(f"phpmyadmin {version}: package files are well formed")


def main(argv: list[str]) -> None:
    command, args = (argv[0], argv[1:]) if argv else ("", [])
    if command == "check" and not args:
        check()
    elif command == "version" and not args:
        print(package_version())
    elif command == "pinned" and not args:
        print(pinned())
    elif command == "newest" and not args:
        print(newest(listed_versions(), pinned()) or "")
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
