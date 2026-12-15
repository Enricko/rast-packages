"""Tests for the phpMyAdmin program's and package.py's own parts (no
phpMyAdmin, no MySQL, no network; the PHP files are run with PHP when it is
installed). Run with `python3 -I -m unittest discover -s . -p "test_*.py"`."""

import importlib.machinery
import importlib.util
import io
import json
import os
import shutil
import subprocess
import sys
import tarfile
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.dont_write_bytecode = True
PHP = shutil.which("php")


def load(name, path):
    loader = importlib.machinery.SourceFileLoader(name, str(path))
    module = importlib.util.module_from_spec(importlib.util.spec_from_loader(name, loader))
    loader.exec_module(module)
    return module


program = load("rast_phpmyadmin", HERE / "bin" / "rast-phpmyadmin")
package = load("package", HERE / "package.py")


class Program(unittest.TestCase):
    def test_extensions_load_in_their_order(self):
        with tempfile.TemporaryDirectory() as work:
            listed = Path(work) / "extensions.txt"
            listed.write_text("# a comment\n" + "\n".join(package.EXTENSIONS) + "\n")
            original = program.EXTENSIONS
            program.EXTENSIONS = listed
            try:
                options = program.extensions()
            finally:
                program.EXTENSIONS = original
        self.assertEqual(options[0], f"extension_dir={program.PHP_DIR / 'ext'}")
        self.assertLess(options.index("extension=mysqlnd"), options.index("extension=mysqli"))
        self.assertLess(options.index("extension=xml"), options.index("extension=dom"))
        self.assertIn(f"zend_extension={program.PHP_DIR / 'ext' / 'opcache'}.so", options)

    def test_php_listens_on_loopback_and_keeps_its_files_to_itself(self):
        original = program.extensions
        program.extensions = lambda: []
        try:
            command = program.php_command(4321, Path("/tmp/rast-phpmyadmin-x"))
        finally:
            program.extensions = original
        self.assertEqual(command[:2], [str(program.PHP), "-n"])
        self.assertIn("127.0.0.1:4321", command)
        self.assertIn("session.save_path=/tmp/rast-phpmyadmin-x/sessions", command)
        self.assertIn("sys_temp_dir=/tmp/rast-phpmyadmin-x/tmp", command)
        self.assertIn("upload_tmp_dir=/tmp/rast-phpmyadmin-x/tmp", command)
        # A cookie named "server" decides nothing.
        self.assertIn("request_order=GP", command)
        self.assertIn("display_errors=0", command)
        self.assertEqual(command[-1], str(program.ROUTER))

    def test_php_gets_only_what_it_needs_of_the_environment(self):
        os.environ["RAST_SECRET_TEST"] = "x"
        try:
            env = program.php_env(Path("/tmp/rast-phpmyadmin-x"))
        finally:
            del os.environ["RAST_SECRET_TEST"]
        self.assertNotIn("RAST_SECRET_TEST", env)
        self.assertEqual(env["LD_LIBRARY_PATH"], str(program.PHP_DIR / "lib"))
        self.assertEqual(env["RAST_PHPMYADMIN_STATE"], "/tmp/rast-phpmyadmin-x")

    def test_a_time_zone_is_passed_on_only_when_it_is_a_name(self):
        for zone, wanted in (("Asia/Jakarta", "Asia/Jakarta"), (":Europe/Berlin", "Europe/Berlin"), ("", "UTC"), ("a b", "UTC"), ("x;y", "UTC")):
            os.environ["TZ"] = zone
            try:
                self.assertEqual(program.timezone(), wanted, zone)
            finally:
                del os.environ["TZ"]

    def test_prepare_makes_a_private_folder_and_a_secret(self):
        with tempfile.TemporaryDirectory() as work:
            original = tempfile.tempdir
            tempfile.tempdir = work
            try:
                state, other = program.prepare(), program.prepare()
            finally:
                tempfile.tempdir = original
            self.assertNotEqual(state, other)
            self.assertEqual(state.parent, Path(work))
            for folder in (state, state / "sessions", state / "tmp"):
                self.assertEqual(folder.stat().st_mode & 0o777, 0o700)
            secret = state / "secret"
            self.assertEqual(secret.stat().st_mode & 0o777, 0o600)
            self.assertEqual(len(secret.read_text().strip()), 64)
            self.assertNotEqual(secret.read_text(), (other / "secret").read_text())


def release(names):
    data = io.BytesIO()
    with tarfile.open(fileobj=data, mode="w:xz") as tar:
        for name, kind in names:
            info = tarfile.TarInfo(name)
            if kind == "dir":
                info.type = tarfile.DIRTYPE
            elif kind == "link":
                info.type = tarfile.SYMTYPE
                info.linkname = "/etc/passwd"
            tar.addfile(info, io.BytesIO(b"") if kind == "file" else None)
    data.seek(0)
    return tarfile.open(fileobj=data, mode="r:xz")


class Release(unittest.TestCase):
    TOP = "phpMyAdmin-5.2.3-all-languages"

    def test_the_setup_pages_and_examples_are_left_out(self):
        with release([
            (self.TOP, "dir"), (f"{self.TOP}/index.php", "file"), (f"{self.TOP}/setup/index.php", "file"),
            (f"{self.TOP}/examples/signon.php", "file"), (f"{self.TOP}/config.sample.inc.php", "file"),
            (f"{self.TOP}/vendor/autoload.php", "file"),
        ]) as tar:
            kept = [member.name for member in package.safe_members(tar, self.TOP)]
        self.assertEqual(kept, [f"{self.TOP}/index.php", f"{self.TOP}/vendor/autoload.php"])

    def test_links_and_members_outside_are_refused(self):
        for names in (
            [(f"{self.TOP}/a", "link")],
            [("elsewhere/index.php", "file")],
            [(f"{self.TOP}/../x", "file")],
        ):
            with release(names) as tar, self.assertRaises(SystemExit):
                package.safe_members(tar, self.TOP)

    def test_a_signature_by_another_key_is_refused(self):
        if not shutil.which("gpg"):
            self.skipTest("no gpg")
        with tempfile.TemporaryDirectory() as work:
            work = Path(work)
            home = work / "gnupg"
            home.mkdir(mode=0o700)
            gpg = ["gpg", "--homedir", str(home), "--batch", "--no-tty", "--passphrase", "", "--pinentry-mode", "loopback"]
            subprocess.run([*gpg, "--quick-gen-key", "Someone <someone@example.com>", "ed25519", "sign", "1d"], check=True, capture_output=True)
            archive = work / "phpMyAdmin.tar.xz"
            archive.write_bytes(b"not phpMyAdmin")
            subprocess.run([*gpg, "--armor", "--detach-sign", "--output", str(work / "sig.asc"), str(archive)], check=True, capture_output=True)
            with self.assertRaises(SystemExit):
                package.verify(archive, work / "sig.asc")

    def test_the_pinned_key_is_phpmyadmins(self):
        if not shutil.which("gpg"):
            self.skipTest("no gpg")
        out = subprocess.run(
            ["gpg", "--batch", "--with-colons", "--import-options", "show-only", "--import", str(package.KEY_FILE)],
            capture_output=True, text=True, check=True,
        )
        fingerprints = [line.split(":")[9] for line in out.stdout.splitlines() if line.startswith("fpr:")]
        self.assertEqual(fingerprints[0], package.KEY_FINGERPRINT)

    def test_the_newest_5_2_is_found(self):
        listed = {"releases": [{"version": v} for v in ("6.0.0", "5.2.10", "5.2.9", "4.9.11", "5.2.11-rc1")] + ["?"]}
        self.assertEqual(package.newest(listed, "5.2.3"), "5.2.10")
        self.assertIsNone(package.newest(listed, "5.2.10"))
        self.assertIsNone(package.newest({}, "5.2.3"))

    def test_a_version_is_pinned_without_its_build_number(self):
        original = package.UPSTREAM_FILE
        with tempfile.TemporaryDirectory() as work:
            package.UPSTREAM_FILE = Path(work) / "upstream.json"
            try:
                package.UPSTREAM_FILE.write_text('{"version":"5.2.3","build":2}')
                package.pin("5.2.3")
                self.assertEqual(package.package_version(), "5.2.3.2")
                package.pin("5.2.4")
                self.assertEqual(package.package_version(), "5.2.4")
                with self.assertRaises(SystemExit):
                    package.pin("9.0.1; id")
            finally:
                package.UPSTREAM_FILE = original

    def test_versions(self):
        self.assertTrue(package.VERSION.match(package.pinned()))
        upstream = json.loads(package.UPSTREAM_FILE.read_text())
        wanted = package.pinned() + (f".{upstream['build']}" if upstream.get("build") else "")
        self.assertEqual(package.package_version(), wanted)
        self.assertIsNone(package.GLIBC.match("libssl.so.3"))
        self.assertIsNotNone(package.GLIBC.match("libc.so.6"))
        self.assertIsNotNone(package.GLIBC.match("ld-linux-x86-64.so.2"))


@unittest.skipUnless(PHP, "no PHP")
class Php(unittest.TestCase):
    def run_php(self, code, env):
        out = subprocess.run([PHP, "-n", "-r", code], capture_output=True, text=True, env=env, timeout=30)
        self.assertEqual(out.returncode, 0, out.stderr)
        return out.stdout

    def test_settings_sign_in_with_the_accounts_mysql(self):
        with tempfile.TemporaryDirectory() as home:
            mysql = Path(home) / ".local/share/rast-mysql"
            mysql.mkdir(parents=True)
            (mysql / "client.cnf").write_text(
                "# The account's own MySQL server\n[client]\nsocket=/home/a/.local/share/rast-mysql/mysqld.sock\n"
                "user=root\npassword=Ab-c_d=e;#f\n[mysqldump]\npassword=other\n"
            )
            state = Path(home) / "state"
            state.mkdir()
            (state / "secret").write_text("ab" * 32 + "\n")
            env = {"HOME": home, "RAST_PHPMYADMIN_STATE": str(state), "PATH": "/usr/bin:/bin"}
            code = (
                "$_SERVER['HTTP_HOST'] = 'nas.local:8080'; $_SERVER['HTTP_REFERER'] = 'https://nas.local:8080/';"
                f"include '{HERE / 'rast' / 'config.inc.php'}';"
                "echo json_encode(['server' => $cfg['Servers'][1], 'uri' => $cfg['PmaAbsoluteUri'],"
                " 'secret' => bin2hex($cfg['blowfish_secret']), 'temp' => $cfg['TempDir'], 'check' => $cfg['VersionCheck']]);"
            )
            shown = json.loads(self.run_php(code, env))
        server = shown["server"]
        self.assertEqual(server["auth_type"], "config")
        self.assertEqual(server["socket"], "/home/a/.local/share/rast-mysql/mysqld.sock")
        self.assertEqual(server["user"], "root")
        self.assertEqual(server["password"], "Ab-c_d=e;#f")
        self.assertFalse(server["AllowNoPassword"])
        self.assertEqual(shown["uri"], "https://nas.local:8080/phpmyadmin/")
        self.assertEqual(shown["secret"], "ab" * 32)
        self.assertEqual(shown["temp"], str(state / "tmp"))
        self.assertFalse(shown["check"])

    def servers(self, home, request, header=None):
        """The servers phpMyAdmin knows in a request."""
        env = {"HOME": home, "PATH": "/usr/bin:/bin"}
        sent = f"$_SERVER['HTTP_X_RAST_SERVER_MYSQL'] = '{header}';" if header is not None else ""
        code = (
            f"$_REQUEST = {request}; {sent} include '{HERE / 'rast' / 'config.inc.php'}';"
            "echo json_encode([$cfg['Servers'], isset($cfg['ServerDefault'])], JSON_FORCE_OBJECT);"
        )
        servers, default = json.loads(self.run_php(code, env)).values()
        # phpMyAdmin's own default is 1: its links name any other server.
        self.assertFalse(default)
        return servers

    def test_each_request_knows_one_server_only(self):
        with tempfile.TemporaryDirectory() as home:
            mysql = Path(home) / ".local/share/rast-mysql"
            mysql.mkdir(parents=True)
            (mysql / "client.cnf").write_text("[client]\nsocket=/home/a/own.sock\nuser=root\npassword=own\n")
            way_in = "rast_admin_7:abcd-efgh:ijkl"
            for request in ("[]", "['server' => '1']", "['server' => '3']", "['server' => ['2']]", "['server' => '2 ']"):
                servers = self.servers(home, request, way_in)
                self.assertEqual(list(servers), ["1"], request)
                self.assertEqual((servers["1"]["socket"], servers["1"]["password"]), ("/home/a/own.sock", "own"))
            servers = self.servers(home, "['server' => '2']", way_in)
            self.assertEqual(list(servers), ["2"])
            server = servers["2"]
            self.assertEqual(server["socket"], "/run/mysqld/mysqld.sock")
            self.assertEqual((server["user"], server["password"]), ("rast_admin_7", "abcd-efgh:ijkl"))
            self.assertEqual(server["auth_type"], "config")
            # RAST closed it: no way in, and not the account's own instead.
            for header in (None, "", "rast_admin_7"):
                server = self.servers(home, "['server' => '2']", header)["2"]
                self.assertEqual(server["password"], "")
                self.assertFalse(server["AllowNoPassword"])

    def test_nothing_in_the_home_folder_is_run(self):
        text = (HERE / "rast" / "config.inc.php").read_text()
        self.assertNotIn("include", text)
        self.assertNotIn("require", text)

    def test_a_strange_host_sets_no_address(self):
        with tempfile.TemporaryDirectory() as home:
            env = {"HOME": home, "PATH": "/usr/bin:/bin"}
            code = (
                "$_SERVER['HTTP_HOST'] = 'evil.example/x?'; "
                f"include '{HERE / 'rast' / 'config.inc.php'}';"
                "echo json_encode([isset($cfg['PmaAbsoluteUri']), strlen($cfg['blowfish_secret'])]);"
            )
            self.assertEqual(json.loads(self.run_php(code, env)), [False, 32])

    def test_the_router_serves_phpmyadmins_pages_and_files_only(self):
        served = [
            "/phpmyadmin/", "/phpmyadmin/index.php", "/phpmyadmin/index.php?route=/server/databases",
            "/phpmyadmin/url.php?url=x", "/phpmyadmin/js/messages.php?l=en",
            "/phpmyadmin/js/dist/functions.js", "/phpmyadmin/js/vendor/jquery/jquery.min.js",
            "/phpmyadmin/themes/pmahomme/css/theme.css", "/phpmyadmin/themes/pmahomme/img/logo_right.png",
            "/phpmyadmin/favicon.ico",
        ]
        refused = [
            "/", "/router.php", "/phpmyadmin/config.inc.php", "/phpmyadmin/libraries/vendor_config.php",
            "/phpmyadmin/vendor/autoload.php", "/phpmyadmin/templates/login/form.twig", "/phpmyadmin/setup/",
            "/phpmyadmin/js/../config.inc.php", "/phpmyadmin/js/%2e%2e/config.inc.php", "/phpmyadmin/js/x.php",
            "/phpmyadmin/themes/pmahomme/theme.json.php", "/phpmyadmin/composer.json", "/phpmyadmin/LICENSE",
            "/phpmyadmin/sql/create_tables.sql", "/phpmyadmin/js%00.js",
        ]
        for path, wanted in [(p, "false") for p in served] + [(p, "404") for p in refused]:
            code = (
                f"$_SERVER['REQUEST_URI'] = {json.dumps(path)}; ob_start();"
                f"$served = include '{HERE / 'rast' / 'router.php'}'; ob_end_clean();"
                "echo $served === false ? 'false' : http_response_code();"
            )
            self.assertEqual(self.run_php(code, {"PATH": "/usr/bin:/bin"}), wanted if wanted == "false" else "404", path)

    def test_phpmyadmin_without_its_slash_goes_to_it(self):
        code = (
            "$_SERVER['REQUEST_URI'] = '/phpmyadmin'; ob_start();"
            f"include '{HERE / 'rast' / 'router.php'}'; ob_end_clean(); echo http_response_code();"
        )
        self.assertEqual(self.run_php(code, {"PATH": "/usr/bin:/bin"}), "308")


if __name__ == "__main__":
    unittest.main()
