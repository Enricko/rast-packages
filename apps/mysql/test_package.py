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


class Archive(unittest.TestCase):
    def archive(self, members):
        data = io.BytesIO()
        with tarfile.open(fileobj=data, mode="w") as tar:
            for name, kind, link in members:
                info = tarfile.TarInfo(name)
                info.type = kind
                info.linkname = link
                tar.addfile(info, io.BytesIO(b""))
        data.seek(0)
        return tarfile.open(fileobj=data)

    def test_only_the_server_tools_and_their_files_are_kept(self):
        top = "mysql-8.4.13-linux-glibc2.28-x86_64-minimal"
        with self.archive([
            (top, tarfile.DIRTYPE, ""),
            (f"{top}/bin/mysqld", tarfile.REGTYPE, ""),
            (f"{top}/bin/mysql", tarfile.REGTYPE, ""),
            (f"{top}/bin/mysql_config", tarfile.REGTYPE, ""),
            (f"{top}/lib/private/libssl.so.3", tarfile.REGTYPE, ""),
            (f"{top}/lib/private/libssl.so", tarfile.SYMTYPE, "libssl.so.3"),
            (f"{top}/man/man1/mysql.1", tarfile.REGTYPE, ""),
            (f"{top}/LICENSE", tarfile.REGTYPE, ""),
        ]) as tar:
            kept = [member.name.split("/", 1)[1] for member in package.safe_members(tar, top)]
        self.assertEqual(kept, ["bin/mysqld", "bin/mysql", "lib/private/libssl.so.3", "lib/private/libssl.so", "LICENSE"])

    def test_nothing_points_out_of_the_package(self):
        top = "mysql-x"
        for members in (
            [("other/bin/mysqld", tarfile.REGTYPE, "")],
            [(f"{top}/../../etc/passwd", tarfile.REGTYPE, "")],
            [(f"{top}/lib/evil", tarfile.SYMTYPE, "/etc/shadow")],
            [(f"{top}/lib/evil", tarfile.SYMTYPE, "../../../etc/shadow")],
            [(f"{top}/lib/dev", tarfile.CHRTYPE, "")],
        ):
            with self.archive(members) as tar, self.assertRaises(SystemExit):
                package.safe_members(tar, top)


class Signature(unittest.TestCase):
    def test_a_signature_by_another_key_is_refused(self):
        with tempfile.TemporaryDirectory() as home:
            gpg = ["gpg", "--homedir", home, "--batch", "--no-tty", "--passphrase", "", "--pinentry-mode", "loopback"]
            made = subprocess.run([*gpg, "--quick-gen-key", "someone@example.com", "ed25519", "sign", "1d"], capture_output=True)
            if made.returncode != 0:
                self.skipTest("gpg cannot make a key here")
            archive = Path(home) / "mysql.tar.xz"
            archive.write_bytes(b"not mysql")
            signature = Path(home) / "mysql.tar.xz.asc"
            subprocess.run([*gpg, "--armor", "--detach-sign", "-o", str(signature), str(archive)], check=True, capture_output=True)
            with self.assertRaises(SystemExit) as refused:
                package.verify(archive, signature)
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
        self.assertEqual(package.archive_name("8.4.13"), "mysql-8.4.13-linux-glibc2.28-x86_64-minimal.tar.xz")


if __name__ == "__main__":
    unittest.main()
