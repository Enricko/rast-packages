"""Tests for package.py's own parts (no build, no network). Run with
`python3 -I -m unittest discover -s . -p "test_*.py"`."""

import importlib.machinery
import importlib.util
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.dont_write_bytecode = True


def load(name, path):
    loader = importlib.machinery.SourceFileLoader(name, str(path))
    module = importlib.util.module_from_spec(importlib.util.spec_from_loader(name, loader))
    loader.exec_module(module)
    return module


package = load("package", HERE / "package.py")

# The shape of https://www.postgresql.org/versions.json.
VERSIONS = [
    {"major": "19", "latestMinor": "0", "supported": True, "current": True},
    {"major": "18", "latestMinor": "7", "supported": True},
    {"major": "17", "latestMinor": "12", "supported": True},
    {"major": "16", "latestMinor": "16", "supported": True},
    {"major": "13", "latestMinor": "23", "supported": False},
    {"major": "9", "latestMinor": "24", "supported": False},
]


class Versions(unittest.TestCase):
    def test_each_offered_line_gets_its_newest_minor_version(self):
        self.assertEqual(
            package.newest_of(VERSIONS, ["19", "18", "17", "16"]),
            {"19": "19.0", "18": "18.7", "17": "17.12", "16": "16.16"},
        )

    def test_lines_the_catalog_leaves_out_or_postgresql_ended_are_skipped(self):
        self.assertEqual(package.newest_of(VERSIONS, ["18", "13"]), {"18": "18.7"})

    def test_a_malformed_entry_is_skipped(self):
        broken = [{"major": "18", "latestMinor": "x7", "supported": True}, {"major": "17", "supported": True}]
        self.assertEqual(package.newest_of(broken, ["18", "17"]), {})

    def test_version_numbers(self):
        for good in ("18.7", "19.0", "16.16", "10.23"):
            self.assertTrue(package.VERSION.match(good), good)
        for bad in ("18", "18.07", "9.6", "18.7.1", "18.7rc1", "v18.7", "18.7\n"):
            self.assertFalse(package.VERSION.match(bad), bad)

    def test_a_version_belongs_to_its_major_line(self):
        self.assertEqual(package.channel_of("18.7", ["19", "18"]), "18")
        with self.assertRaises(SystemExit):
            package.channel_of("15.4", ["19", "18"])
        with self.assertRaises(SystemExit):
            package.channel_of("18", ["18"])


class Checksums(unittest.TestCase):
    SUM = "a" * 64

    def test_the_published_sum_is_read(self):
        self.assertEqual(package.published_sha256(f"{self.SUM}  postgresql-18.7.tar.bz2\n", "postgresql-18.7.tar.bz2"), self.SUM)
        self.assertEqual(package.published_sha256(f"{self.SUM} *postgresql-18.7.tar.bz2", "postgresql-18.7.tar.bz2"), self.SUM)

    def test_a_sum_for_another_file_or_a_malformed_one_fails(self):
        with self.assertRaises(SystemExit):
            package.published_sha256(f"{self.SUM}  postgresql-18.6.tar.bz2", "postgresql-18.7.tar.bz2")
        with self.assertRaises(SystemExit):
            package.published_sha256("xyz  postgresql-18.7.tar.bz2", "postgresql-18.7.tar.bz2")

    def test_sha256_of_a_file(self):
        with tempfile.NamedTemporaryFile() as file:
            file.write(b"abc")
            file.flush()
            self.assertEqual(
                package.sha256_of(Path(file.name)),
                "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
            )

    def test_a_source_that_is_not_a_version_is_refused_before_any_download(self):
        with tempfile.TemporaryDirectory() as work:
            with self.assertRaises(SystemExit):
                package.source("18.7; rm -rf /", Path(work))


class Libraries(unittest.TestCase):
    def test_the_system_may_give_only_the_c_library_and_common_ones(self):
        for name in ("libc.so.6", "libm.so.6", "libssl.so.3", "libcrypto.so.3", "libz.so.1",
                     "libzstd.so.1", "liblz4.so.1", "libreadline.so.8", "libuuid.so.1",
                     "ld-linux-x86-64.so.2", "ld-linux-aarch64.so.1", "linux-vdso.so.1"):
            self.assertTrue(package.SYSTEM_LIBRARIES.match(name), name)
        for name in ("libpq.so.5", "libicuuc.so.70", "libxml2.so.2", "libLLVM.so.18", "libssl3.so"):
            self.assertFalse(package.SYSTEM_LIBRARIES.match(name), name)


class Configuration(unittest.TestCase):
    def test_the_catalog_entry_is_well_formed(self):
        package.check()

    def test_the_channels_are_major_versions(self):
        channels = package.channels()
        self.assertIn("18", channels)
        self.assertEqual(channels, sorted(channels, key=int, reverse=True), "newest first")


if __name__ == "__main__":
    unittest.main()
