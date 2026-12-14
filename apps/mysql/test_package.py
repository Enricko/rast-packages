"""Tests for the MySQL program's and package.py's own parts (no MySQL, no
network). Run with `python3 -I -m unittest discover -s . -p "test_*.py"`."""

import importlib.machinery
import importlib.util
import io
import os
import socket
import subprocess
import sys
import tarfile
import tempfile
import threading
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.dont_write_bytecode = True


def load(name, path):
    loader = importlib.machinery.SourceFileLoader(name, str(path))
    module = importlib.util.module_from_spec(importlib.util.spec_from_loader(name, loader))
    loader.exec_module(module)
    return module


program = load("rast_mysql", HERE / "bin" / "rast-mysql")
package = load("package", HERE / "package.py")


class Options(unittest.TestCase):
    def test_the_server_listens_on_the_socket_in_the_home_folder_only(self):
        text = program.server_file()
        self.assertIn(f"socket={program.SOCKET}\n", text)
        self.assertIn(f"datadir={program.DATA}\n", text)
        self.assertIn("skip-networking=ON\n", text)
        self.assertIn("mysqlx=OFF\n", text)
        # The account's own options come last, so they win.
        self.assertTrue(text.rstrip().endswith(f"!includedir {program.CONF_D}"))
        self.assertTrue(str(program.SOCKET).startswith(str(program.HOME)))

    def test_the_client_file_is_read_back(self):
        with tempfile.TemporaryDirectory() as work:
            client = Path(work) / "client.cnf"
            original = program.CLIENT
            program.CLIENT = client
            try:
                program.write_private(client, program.client_file("s3cret-_x"))
                self.assertEqual(client.stat().st_mode & 0o777, 0o600)
                options = program.read_client()
            finally:
                program.CLIENT = original
        self.assertEqual(options["password"], "s3cret-_x")
        self.assertEqual(options["user"], "root")
        self.assertEqual(options["socket"], str(program.SOCKET))

    def test_the_server_finds_the_package_libraries(self):
        env = program.server_env()
        self.assertTrue(env["LD_LIBRARY_PATH"].startswith(str(program.PACKAGE / "lib")))


class Handshake(unittest.TestCase):
    def serve_once(self, path, greeting):
        listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        listener.bind(str(path))
        listener.listen(1)

        def answer():
            conn, _ = listener.accept()
            conn.sendall(greeting)
            conn.close()
            listener.close()

        threading.Thread(target=answer, daemon=True).start()

    def test_a_server_that_greets_says_its_version(self):
        with tempfile.TemporaryDirectory() as work:
            path = Path(work) / "s.sock"
            self.serve_once(path, b"\x4a\0\0\0\x0a8.4.13\0rest")
            self.assertEqual(program.handshake(path), "8.4.13")

    def test_nothing_else_is_a_server(self):
        with tempfile.TemporaryDirectory() as work:
            self.assertIsNone(program.handshake(Path(work) / "none.sock"))
            path = Path(work) / "s.sock"
            self.serve_once(path, b"HTTP/1.1 200 OK\r\n\r\n")
            self.assertIsNone(program.handshake(path))


class Repository(unittest.TestCase):
    RELEASE = (
        "Origin: MySQL\nSuite: noble\nMD5Sum:\n d41d8cd98f00b204e9800998ecf8427e 10 mysql-8.4-lts/binary-amd64/Packages\n"
        "SHA256:\n " + "a" * 64 + " 1234 mysql-8.4-lts/binary-amd64/Packages\n "
        + "b" * 64 + " 99 mysql-8.4-lts/binary-amd64/Packages.gz\n bad line\n"
    )
    PACKAGES = """Package: mysql-community-server-core
Version: 8.4.12-1ubuntu24.04
Architecture: amd64
Filename: pool/mysql-8.4-lts/m/mysql-community/mysql-community-server-core_8.4.12-1ubuntu24.04_amd64.deb
SHA256: 11

Package: mysql-community-server-core
Version: 8.4.13-1ubuntu24.04
Architecture: amd64
Depends: libaio1t64 (>= 0.3.93), libc6 (>= 2.38), libnuma1 (>= 2.0.11), libssl3t64 (>= 3.0.0),
 libstdc++6 (>= 13.1), mysql-common (>= 8.4.13-1ubuntu24.04), zlib1g | libz-ng
Filename: pool/mysql-8.4-lts/m/mysql-community/mysql-community-server-core_8.4.13-1ubuntu24.04_amd64.deb
SHA256: 22

Package: mysql-community-server-core
Version: 8.4.13.1-1ubuntu24.04
Architecture: amd64
SHA256: 44

Package: mysql-community-client-core
Version: 8.4.13-1ubuntu24.04
Architecture: amd64
SHA256: 33

Package: mysql-community-client
Version: 8.4.13-1ubuntu24.04
Architecture: amd64

Package: mysql-common
Version: 8.4.13-1ubuntu24.04
Architecture: all
"""

    def test_only_the_sha256_section_is_read(self):
        hashes = package.release_hashes(self.RELEASE)
        self.assertEqual(hashes["mysql-8.4-lts/binary-amd64/Packages"], ("a" * 64, 1234))
        self.assertEqual(hashes["mysql-8.4-lts/binary-amd64/Packages.gz"], ("b" * 64, 99))
        self.assertEqual(len(hashes), 2)

    def test_the_pinned_version_is_taken(self):
        picked = package.chosen(package.stanzas(self.PACKAGES), "8.4.13")
        self.assertEqual(set(picked), set(package.MYSQL_PACKAGES))
        self.assertEqual(picked["mysql-community-server-core"]["SHA256"], "22")
        with self.assertRaises(SystemExit) as missing:
            package.chosen(package.stanzas(self.PACKAGES), "8.4.14")
        self.assertIn("8.4.13-1ubuntu24.04", str(missing.exception))
        # MySQL's rebuild 8.4.13.1 is its own version.
        with self.assertRaises(SystemExit):
            package.chosen(package.stanzas(self.PACKAGES), "8.4.13.1")
        # 8.4.1 is not 8.4.13.
        with self.assertRaises(SystemExit):
            package.chosen(package.stanzas(self.PACKAGES), "8.4.1")

    def test_the_newest_version_has_all_its_packages(self):
        listed = package.stanzas(self.PACKAGES)
        # 8.4.13.1 has its server only, so far.
        self.assertEqual(package.newest(listed, "8.4.12"), "8.4.13")
        self.assertIsNone(package.newest(listed, "8.4.13"))
        rest = [
            {"Package": name, "Version": "8.4.13.1-1ubuntu24.04", "Architecture": "amd64"}
            for name in package.MYSQL_PACKAGES
        ]
        self.assertEqual(package.newest(listed + rest, "8.4.13"), "8.4.13.1")
        self.assertIsNone(package.newest([], "8.4.13"))

    def test_a_version_is_pinned_without_its_build_number(self):
        original = package.UPSTREAM_FILE
        with tempfile.TemporaryDirectory() as work:
            package.UPSTREAM_FILE = Path(work) / "upstream.json"
            try:
                package.UPSTREAM_FILE.write_text('{"version":"8.4.13","build":2}')
                package.pin("8.4.13")
                self.assertEqual(package.package_version(), "8.4.13.2")
                package.pin("8.4.14")
                self.assertEqual(package.package_version(), "8.4.14")
                with self.assertRaises(SystemExit):
                    package.pin("9.0.1; id")
            finally:
                package.UPSTREAM_FILE = original

    def test_libraries_mysql_depends_on_are_bundled_but_glibcs(self):
        server = package.chosen(package.stanzas(self.PACKAGES), "8.4.13")["mysql-community-server-core"]
        self.assertEqual(package.depends(server), {"libaio1t64", "libnuma1", "libssl3t64", "zlib1g"})

    def test_a_file_must_match_its_signed_hash(self):
        with tempfile.TemporaryDirectory() as work:
            path = Path(work) / "x.deb"
            path.write_bytes(b"mysql")
            package.checked(path, package.sha256(path), 5)
            for sha, size in ((package.sha256(path), 6), ("0" * 64, 5)):
                with self.assertRaises(SystemExit):
                    package.checked(path, sha, size)


class Layout(unittest.TestCase):
    def test_the_debs_files_are_laid_out_as_rast_mysql_runs_them(self):
        with tempfile.TemporaryDirectory() as work:
            root, out = Path(work) / "root", Path(work) / "out"
            for path in [*(f"usr/bin/{p}" for p in package.KEPT_PROGRAMS if p != "mysqld"), "usr/sbin/mysqld",
                         "usr/bin/mysql_config_editor", "usr/lib/mysql/plugin/component_x.so",
                         "usr/lib/mysql/private/libprotobuf-lite.so.24", "usr/share/mysql-8.4/english/errmsg.sys",
                         "usr/share/mysql-8.4/charsets/Index.xml", "usr/share/doc/mysql-community-server-core/copyright"]:
                (root / path).parent.mkdir(parents=True, exist_ok=True)
                (root / path).write_text("x")
            package.lay_out_mysql(root, out)
            self.assertTrue((out / "mysql/bin/mysqld").is_file())
            self.assertFalse((out / "mysql/bin/mysql_config_editor").exists())
            self.assertTrue((out / "mysql/lib/mysql/private/libprotobuf-lite.so.24").is_file())
            self.assertTrue((out / "mysql/lib/mysql/plugin/component_x.so").is_file())
            self.assertTrue((out / "mysql/share/english/errmsg.sys").is_file())
            self.assertTrue((out / "mysql/share/charsets/Index.xml").is_file())
            self.assertTrue((out / "licenses/mysql-copyright.txt").is_file())
            # Where the server looks for them.
            options = program.server_file()
            self.assertIn(f"plugin-dir={program.MYSQL / 'lib/mysql/plugin'}", options)
            self.assertIn(f"character-sets-dir={program.MYSQL / 'share/charsets'}", options)
            self.assertIn(f"lc-messages-dir={program.MYSQL / 'share'}", options)

    def test_a_link_out_of_the_package_is_refused(self):
        with tempfile.TemporaryDirectory() as work:
            root, out = Path(work) / "root", Path(work) / "out"
            for path in [*(f"usr/bin/{p}" for p in package.KEPT_PROGRAMS), "usr/lib/mysql/plugin/a.so",
                         "usr/share/mysql-8.4/english/errmsg.sys", "usr/share/mysql-8.4/charsets/Index.xml"]:
                (root / path).parent.mkdir(parents=True, exist_ok=True)
                (root / path).write_text("x")
            os.symlink("/etc/shadow", root / "usr/lib/mysql/plugin/evil.so")
            with self.assertRaises(SystemExit):
                package.lay_out_mysql(root, out)


class Signature(unittest.TestCase):
    def test_a_signature_by_another_key_is_refused(self):
        with tempfile.TemporaryDirectory() as home:
            gpg = ["gpg", "--homedir", home, "--batch", "--no-tty", "--passphrase", "", "--pinentry-mode", "loopback"]
            made = subprocess.run([*gpg, "--quick-gen-key", "someone@example.com", "ed25519", "sign", "1d"], capture_output=True)
            if made.returncode != 0:
                self.skipTest("gpg cannot make a key here")
            release = Path(home) / "Release"
            release.write_text("Origin: MySQL\nSHA256:\n")
            signed = Path(home) / "InRelease"
            subprocess.run([*gpg, "--clearsign", "-o", str(signed), str(release)], check=True, capture_output=True)
            with self.assertRaises(SystemExit) as refused:
                package.verified_release(signed)
            self.assertIn(package.KEY_FINGERPRINT, str(refused.exception))

    def test_the_pinned_key_is_mysqls(self):
        with tempfile.TemporaryDirectory() as home:
            shown = subprocess.run(
                ["gpg", "--homedir", home, "--batch", "--with-colons", "--show-keys", str(package.KEY_FILE)],
                capture_output=True, text=True, check=True,
            ).stdout
        fingerprints = [line.split(":")[9] for line in shown.splitlines() if line.startswith("fpr:")]
        self.assertEqual(fingerprints[0], package.KEY_FINGERPRINT)
        self.assertIn("mysql-build@oss.oracle.com", shown)


class Versions(unittest.TestCase):
    def test_the_package_version_is_mysqls_with_rasts_build(self):
        self.assertRegex(package.package_version(), r"^8\.4\.\d+(\.\d+)?$")
        self.assertTrue(package.package_version().startswith(package.pinned()))


if __name__ == "__main__":
    unittest.main()
