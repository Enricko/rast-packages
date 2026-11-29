"""Tests of package.py's pure parts: python3 -I -m unittest discover -s apps/craft-web -p "test_*.py"."""

import json
import unittest
from pathlib import Path

import package

APP = {"package": "filmcraft", "name": "FilmCraft", "repo": "filmcraft", "version": "0.20.1"}


def release(tag: str, *, prerelease: bool = False, draft: bool = False, assets=None) -> dict:
    version = tag[1:]
    if assets is None:
        assets = [f"filmcraft-web-{version}.zip", "SHA256SUMS.txt", "SHA256SUMS.txt.asc", "filmcraft-linux.tar.gz"]
    return {"tag_name": tag, "prerelease": prerelease, "draft": draft, "assets": [{"name": n} for n in assets]}


class NewerVersion(unittest.TestCase):
    def test_a_newer_stable_release_with_a_signed_web_build(self):
        self.assertEqual(package.newer_version(APP, release("v0.21.0")), "0.21.0")
        self.assertEqual(package.newer_version(APP, release("v0.20.10")), "0.20.10", "numbers, not text")

    def test_the_same_or_an_older_release(self):
        self.assertIsNone(package.newer_version(APP, release("v0.20.1")))
        self.assertIsNone(package.newer_version(APP, release("v0.9.9")))

    def test_nightlies_drafts_and_odd_tags(self):
        self.assertIsNone(package.newer_version(APP, release("v0.21.0", prerelease=True)))
        self.assertIsNone(package.newer_version(APP, release("v0.21.0", draft=True)))
        self.assertIsNone(package.newer_version(APP, release("v0.21.0-nightly.1")))
        self.assertIsNone(package.newer_version(APP, release("0.21.0")))

    def test_a_release_without_its_web_build_or_signature(self):
        self.assertIsNone(package.newer_version(APP, release("v0.21.0", assets=["filmcraft-web-0.21.0.zip", "SHA256SUMS.txt"])))
        self.assertIsNone(package.newer_version(APP, release("v0.21.0", assets=["SHA256SUMS.txt", "SHA256SUMS.txt.asc"])))


class WithVersions(unittest.TestCase):
    def test_only_the_versions_change(self):
        text = (Path(package.HERE) / "crafts.json").read_text()
        changed = package.with_versions(text, {"filmcraft": "9.9.9"})
        before, after = json.loads(text), json.loads(changed)
        film = next(a for a in after["apps"] if a["package"] == "filmcraft")
        self.assertEqual(film["version"], "9.9.9")
        film["version"] = next(a for a in before["apps"] if a["package"] == "filmcraft")["version"]
        self.assertEqual(after, before)
        self.assertEqual(len(changed.splitlines()), len(text.splitlines()), "same layout")


class Broke(unittest.TestCase):
    def test_the_harness_failing_is_told_from_the_app_failing(self):
        self.assertTrue(package.broke({"ok": False, "problems": ["smoke test broke: Chrome did not start within 60 s"]}))
        self.assertTrue(package.broke({"ok": False, "problems": []}), "a test that reported nothing")
        self.assertFalse(package.broke({"ok": False, "problems": ["it did not start (no Trunk start event)"]}))


class Summary(unittest.TestCase):
    def test_released_and_held(self):
        text = package.summary(
            {
                "released": [{"name": "FilmCraft", "from": "0.20.1", "to": "0.21.0"}],
                "held": [{"name": "PhotoCraft", "from": "0.23.1", "to": "0.24.0", "reason": "it did not start"}],
            }
        )
        self.assertIn("**FilmCraft 0.21.0** (was 0.20.1): passed, released", text)
        self.assertIn("**PhotoCraft 0.24.0**: held, App Center keeps 0.23.1: it did not start", text)
        self.assertEqual(package.held_title("PhotoCraft", "0.24.0"), "PhotoCraft 0.24.0 held from App Center")


if __name__ == "__main__":
    unittest.main()
