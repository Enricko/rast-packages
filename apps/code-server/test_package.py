"""Tests for package.py's pure parts: which upstream release counts, and
which archive members may be unpacked. Run with
`python3 -I -m unittest discover -s apps/code-server -p "test_*.py"`."""

import io
import importlib.util
import json
import tarfile
import tempfile
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location("package", Path(__file__).with_name("package.py"))
package = importlib.util.module_from_spec(spec)
spec.loader.exec_module(package)


def release(tag, draft=False, prerelease=False, digest=True, arches=("amd64", "arm64")):
    version = tag[1:]
    return {
        "tag_name": tag,
        "draft": draft,
        "prerelease": prerelease,
        "assets": [
            {
                "name": f"code-server-{version}-linux-{arch}.tar.gz",
                "digest": "sha256:" + "a" * 64 if digest else None,
            }
            for arch in arches
        ],
    }


def archive(*members):
    data = io.BytesIO()
    with tarfile.open(fileobj=data, mode="w") as tar:
        for name, kind, target in members:
            info = tarfile.TarInfo(name)
            info.type = kind
            info.linkname = target
            tar.addfile(info, io.BytesIO(b"") if kind == tarfile.REGTYPE else None)
    data.seek(0)
    return tarfile.open(fileobj=data)


class StableRelease(unittest.TestCase):
    def test_newest_stable_with_both_archives(self):
        found = package.stable_release(
            [
                release("v4.151.0", prerelease=True),
                release("v4.150.1", draft=True),
                release("v4.150.0"),
                release("v4.99.0"),
                release("v4.149.0", arches=("amd64",)),
            ]
        )
        self.assertEqual(found["version"], "4.150.0")

    def test_versions_compare_as_numbers(self):
        found = package.stable_release([release("v4.9.0"), release("v4.10.0")])
        self.assertEqual(found["version"], "4.10.0")

    def test_skips_odd_tags_and_missing_digests(self):
        self.assertIsNone(
            package.stable_release(
                [release("v4.150.0-rc.1"), release("4.150.0"), release("v4.150.0", digest=False)]
            )
        )

    def test_newer(self):
        self.assertTrue(package.newer("4.150.1", "4.150.0"))
        self.assertFalse(package.newer("4.150.0", "4.150.0"))
        self.assertFalse(package.newer("4.99.0", "4.150.0"))
        self.assertFalse(package.newer(None, "4.150.0"))

    def test_upstream_json_pins_a_version(self):
        package.version_key(package.pinned())
        self.assertTrue(package.package_version().startswith(package.pinned()))

    def test_a_build_is_a_fourth_number(self):
        kept = package.UPSTREAM_FILE
        with tempfile.TemporaryDirectory() as work:
            package.UPSTREAM_FILE = Path(work) / "upstream.json"
            try:
                for text, wanted in (
                    ('{"version": "4.150.0"}', "4.150.0"),
                    ('{"version": "4.150.0", "build": 0}', "4.150.0"),
                    ('{"version": "4.150.0", "build": 2}', "4.150.0.2"),
                ):
                    package.UPSTREAM_FILE.write_text(text)
                    self.assertEqual(package.package_version(), wanted)
                package.UPSTREAM_FILE.write_text('{"version": "4.150.0", "build": "2"}')
                with self.assertRaises(ValueError):
                    package.package_version()
            finally:
                package.UPSTREAM_FILE = kept


class Extension(unittest.TestCase):
    def test_goes_among_the_built_in_ones_once(self):
        with tempfile.TemporaryDirectory() as work:
            with self.assertRaises(SystemExit):
                package.add_extension(Path(work))
            (Path(work) / package.BUILT_IN).mkdir(parents=True)
            package.add_extension(Path(work))
            added = Path(work) / package.BUILT_IN / package.EXTENSION_NAME
            script = package.script_name()
            self.assertEqual(sorted(p.name for p in added.iterdir()), sorted(["package.json", script]))
            self.assertEqual(json.loads((added / "package.json").read_text())["browser"], f"./{script}")
            self.assertEqual((added / script).read_bytes(), (package.EXTENSION / "extension.js").read_bytes())
            with self.assertRaises(SystemExit):
                package.add_extension(Path(work))

    def test_a_changed_script_has_another_name(self):
        # Browsers keep a built-in extension's file for a year by its address.
        kept = package.EXTENSION
        try:
            with tempfile.TemporaryDirectory() as work:
                package.EXTENSION = Path(work)
                names = []
                for text in ("one", "two", "one"):
                    (Path(work) / "extension.js").write_text(text)
                    names.append(package.script_name())
        finally:
            package.EXTENSION = kept
        self.assertNotEqual(names[0], names[1])
        self.assertEqual(names[0], names[2])


class ReportedVersion(unittest.TestCase):
    line = "4.150.0 1728082c60d40a36e4ded3a6f8e36432f4af3453 with Code 1.150.0\n"

    def test_the_version_line_alone(self):
        self.assertEqual(package.reported_version(self.line), "4.150.0")

    def test_after_a_first_runs_log_line(self):
        log = "[2026-12-12T12:05:32.281Z] info  Wrote default config file to /home/runner/.config/code-server/config.yaml\n"
        self.assertEqual(package.reported_version(log + self.line), "4.150.0")

    def test_no_output(self):
        self.assertIsNone(package.reported_version(""))
        self.assertIsNone(package.reported_version("\n"))


class SafeMembers(unittest.TestCase):
    top = "code-server-4.150.0-linux-amd64"

    def test_accepts_files_folders_and_inner_links(self):
        tar = archive(
            (f"{self.top}/", tarfile.DIRTYPE, ""),
            (f"{self.top}/bin/code-server", tarfile.REGTYPE, ""),
            (f"{self.top}/lib/node", tarfile.SYMTYPE, "../node"),
        )
        self.assertEqual(len(package.safe_members(tar, self.top)), 3)

    def test_refuses_paths_and_links_outside(self):
        for member in [
            ("other/file", tarfile.REGTYPE, ""),
            (f"/{self.top}/file", tarfile.REGTYPE, ""),
            (f"{self.top}/../file", tarfile.REGTYPE, ""),
            (f"{self.top}/link", tarfile.SYMTYPE, "../../etc/passwd"),
            (f"{self.top}/link", tarfile.SYMTYPE, "/etc/passwd"),
            (f"{self.top}/dev", tarfile.CHRTYPE, ""),
        ]:
            with self.subTest(member=member[0]), self.assertRaises(ValueError):
                package.safe_members(archive(member), self.top)


if __name__ == "__main__":
    unittest.main()
