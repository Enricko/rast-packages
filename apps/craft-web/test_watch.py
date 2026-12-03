"""Tests of watch.py: python3 -I -m unittest discover -s apps/craft-web -p "test_*.py"."""

import base64
import subprocess
import tempfile
import unittest
from pathlib import Path

import watch

APP = {"package": "pdfcraft", "name": "PdfCraft", "repo": "pdfcraft", "version": "0.22.0"}
SIGNED = {"pdfcraft-web-0.23.2.zip", "SHA256SUMS.txt", "SHA256SUMS.txt.asc", "pdfcraft-0.23.2-linux-x86_64.deb"}


def catalog_app(repo: str, version: str, *, assets=None, prerelease=False) -> dict:
    name = repo.split("/")[1]
    if assets is None:
        assets = [f"{name}-web-{version}.zip", "SHA256SUMS.txt", "SHA256SUMS.txt.asc"]
    return {
        "id": name,
        "repo": repo,
        "releases": {
            "stable": {"version": version, "prerelease": prerelease, "assets": [{"name": a} for a in assets]},
            "nightly": {"version": f"{version}-nightly.1", "prerelease": True, "assets": []},
        },
    }


class Newer(unittest.TestCase):
    def test_a_newer_stable_release_with_a_signed_web_build(self):
        self.assertTrue(watch.newer(APP, "0.23.2", SIGNED))
        self.assertTrue(watch.newer({**APP, "version": "0.9.0"}, "0.10.0", {"pdfcraft-web-0.10.0.zip", "SHA256SUMS.txt", "SHA256SUMS.txt.asc"}))

    def test_the_same_older_unsigned_or_odd_versions(self):
        self.assertFalse(watch.newer(APP, "0.22.0", {"pdfcraft-web-0.22.0.zip", "SHA256SUMS.txt", "SHA256SUMS.txt.asc"}))
        self.assertFalse(watch.newer(APP, "0.21.9", SIGNED))
        self.assertFalse(watch.newer(APP, "0.23.2", {"pdfcraft-web-0.23.2.zip", "SHA256SUMS.txt"}))
        self.assertFalse(watch.newer(APP, "0.23.2", {"SHA256SUMS.txt", "SHA256SUMS.txt.asc"}))
        self.assertFalse(watch.newer(APP, "0.23.2-nightly.1", SIGNED))
        self.assertFalse(watch.newer(APP, "", set()))

    def test_artcrafts_catalog_lists_no_signatures(self):
        listed = {"pdfcraft-web-0.23.2.zip", "SHA256SUMS.txt"}
        self.assertFalse(watch.newer(APP, "0.23.2", listed))
        self.assertTrue(watch.newer(APP, "0.23.2", listed, signature=False))
        self.assertFalse(watch.newer(APP, "0.23.2", {"pdfcraft-web-0.23.2.zip"}, signature=False))


class Catalog(unittest.TestCase):
    def test_only_the_owners_stable_releases(self):
        catalog = {
            "launcher": {"id": "artcraft-launcher", "repo": "storytold/craft-launcher"},
            "apps": [
                catalog_app("storytold/pdfcraft", "0.23.2", assets=["pdfcraft-web-0.23.2.zip", "SHA256SUMS.txt"]),
                catalog_app("storytold/anicraft", "0.3.0", assets=[]),
                catalog_app("storytold/beta", "1.0.0", prerelease=True),
                catalog_app("someone-else/mailcraft", "0.16.0"),
                {"id": "loopcraft", "repo": "storytold/loopcraft", "releases": {}},
            ],
        }
        found = watch.from_catalog(catalog, "storytold")
        self.assertEqual(sorted(found), ["anicraft", "pdfcraft"])
        self.assertEqual(found["pdfcraft"][0], "0.23.2")
        self.assertIn("pdfcraft-web-0.23.2.zip", found["pdfcraft"][1])

    def test_what_waits_for_the_workflow(self):
        config = {
            "upstream": {"owner": "storytold"},
            "apps": [APP, {"package": "wordcraft", "repo": "wordcraft", "version": "0.19.1"}, {"package": "gone", "repo": "gone", "version": "1.0.0"}],
        }
        releases = {
            "pdfcraft": ("0.23.2", SIGNED),
            "wordcraft": ("0.19.1", {"wordcraft-web-0.19.1.zip", "SHA256SUMS.txt", "SHA256SUMS.txt.asc"}),
        }
        self.assertEqual(watch.waiting(config, releases), ["pdfcraft@0.23.2"])
        self.assertEqual(watch.waiting(config, {"pdfcraft": ("0.23.2", {"pdfcraft-web-0.23.2.zip", "SHA256SUMS.txt"})}, signature=False), ["pdfcraft@0.23.2"])


class ShouldStart(unittest.TestCase):
    def test_new_versions_start_it_and_the_same_ones_wait(self):
        self.assertFalse(watch.should_start([], {}, 1000.0))
        self.assertTrue(watch.should_start(["pdfcraft@0.23.2"], {}, 1000.0))
        started = {"started": ["pdfcraft@0.23.2"], "at": 1000.0}
        self.assertFalse(watch.should_start(["pdfcraft@0.23.2"], started, 1000.0 + 600))
        self.assertTrue(watch.should_start(["pdfcraft@0.23.2"], started, 1000.0 + watch.RETRY_SECONDS))
        self.assertTrue(watch.should_start(["pdfcraft@0.23.2", "wordcraft@0.20.0"], started, 1000.0 + 600))
        self.assertTrue(watch.should_start(["pdfcraft@0.23.3"], started, 1000.0 + 600))


class Verified(unittest.TestCase):
    def test_a_signature_by_the_key_and_nothing_else(self):
        with tempfile.TemporaryDirectory() as scratch:
            here = Path(scratch)
            for name in ("one", "two"):
                subprocess.run(["openssl", "genpkey", "-algorithm", "ed25519", "-out", str(here / f"{name}.key")], check=True, capture_output=True)
                subprocess.run(
                    ["openssl", "pkey", "-in", str(here / f"{name}.key"), "-pubout", "-out", str(here / f"{name}.pem")],
                    check=True,
                    capture_output=True,
                )
            document = b'generated_at = "2026-12-03"\n[[apps]]\nrepo = "storytold/pdfcraft"\n'
            (here / "doc").write_bytes(document)
            subprocess.run(
                ["openssl", "pkeyutl", "-sign", "-inkey", str(here / "one.key"), "-rawin", "-in", str(here / "doc"), "-out", str(here / "sig")],
                check=True,
                capture_output=True,
            )
            signature = base64.b64encode((here / "sig").read_bytes()) + b"\n"
            self.assertTrue(watch.verified(document, signature, here / "one.pem"))
            self.assertFalse(watch.verified(document + b" ", signature, here / "one.pem"), "a changed catalog")
            self.assertFalse(watch.verified(document, signature, here / "two.pem"), "another key")
            self.assertFalse(watch.verified(document, b"not base64!", here / "one.pem"))
            self.assertFalse(watch.verified(document, base64.b64encode(b"short"), here / "one.pem"))

    def test_the_pinned_key_is_artcrafts(self):
        text = watch.CATALOG_KEY.read_text()
        self.assertIn("MCowBQYDK2VwAyEArvYP9xTYyIXT+nJ3kRzhHtkTqbC1UnDCHPvO8iP/qRs=", text)


if __name__ == "__main__":
    unittest.main()
