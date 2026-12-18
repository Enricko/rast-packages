"""Tests for the phone program's and package.py's own parts (no phone, no
network). Run with `python3 -I -m unittest discover -s . -p "test_*.py"`."""

import importlib.machinery
import importlib.util
import stat
import tempfile
import unittest
import zipfile
from pathlib import Path

HERE = Path(__file__).resolve().parent


def load(name, path):
    loader = importlib.machinery.SourceFileLoader(name, str(path))
    module = importlib.util.module_from_spec(importlib.util.spec_from_loader(name, loader))
    loader.exec_module(module)
    return module


import sys

sys.dont_write_bytecode = True
phone = load("rast_android", HERE / "bin" / "rast-android")
package = load("package", HERE / "package.py")

SPS, PPS = b"\0\0\0\1\x67\x64\0\x1f", b"\0\0\0\1\x68\xee"
KEY, DELTA, SECOND = b"\0\0\0\1\x65\x88\x80", b"\0\0\0\1\x41\x9a\x21", b"\0\0\1\x41\x05\x22"


class Licence(unittest.TestCase):
    XML = b"""<r:repo xmlns:r="x"><license id="other">no</license><license id="android-sdk-license">Terms

  1. First line
  and its second.

2. Next</license></r:repo>"""

    def test_the_hash_is_androids_own(self):
        text = phone.licence_text(self.XML, "android-sdk-license")
        self.assertTrue(text.startswith("Terms"))
        # Line breaks inside a paragraph and indentation do not count.
        self.assertEqual(
            phone.licence_hash(text), phone.licence_hash("Terms\n\n1. First line and its second.\n\n2. Next\n")
        )
        with self.assertRaises(ValueError):
            phone.licence_text(self.XML, "missing")

    def test_nothing_is_accepted_until_the_person_does(self):
        with tempfile.TemporaryDirectory() as sdk:
            sdk = Path(sdk)
            self.assertFalse(phone.accepted(sdk, "android-sdk-license"))
            (sdk / "licenses").mkdir()
            (sdk / "licenses" / "android-sdk-license").write_text("\n")
            self.assertFalse(phone.accepted(sdk, "android-sdk-license"))
            phone.accept(sdk, "android-sdk-license", "a" * 40)
            phone.accept(sdk, "android-sdk-license", "b" * 40)
            phone.accept(sdk, "android-sdk-license", "b" * 40)
            self.assertTrue(phone.accepted(sdk, "android-sdk-license"))
            self.assertEqual(
                (sdk / "licenses" / "android-sdk-license").read_text().split(), ["a" * 40, "b" * 40]
            )


class Unpacking(unittest.TestCase):
    def archive(self, folder, members):
        path = Path(folder) / "a.zip"
        with zipfile.ZipFile(path, "w") as out:
            for name, data, mode in members:
                info = zipfile.ZipInfo(name)
                info.external_attr = mode << 16
                out.writestr(info, data)
        return path

    def test_programs_and_links_inside_stay(self):
        with tempfile.TemporaryDirectory() as work:
            sdk = Path(work) / "sdk"
            path = self.archive(work, [
                ("emulator/emulator", b"x", stat.S_IFREG | 0o755),
                ("emulator/lib/a.so", b"y", stat.S_IFREG | 0o644),
                ("emulator/lib/b.so", b"a.so", stat.S_IFLNK | 0o777),
                ("emulator/source.properties", b"", stat.S_IFREG | 0o644),
            ])
            phone.unpack(path, sdk, "emulator")
            self.assertTrue((sdk / "emulator/emulator").stat().st_mode & 0o100)
            self.assertEqual((sdk / "emulator/lib/b.so").read_bytes(), b"y")
            config = {"parts": [{"folder": "emulator"}, {"folder": "platform-tools"}]}
            self.assertEqual(phone.missing_parts(config, sdk), [{"folder": "platform-tools"}])

    def test_nothing_lands_outside(self):
        link = stat.S_IFLNK | 0o777
        for members in (
            [("../x", b"", 0o644)],
            [("/etc/x", b"", 0o644)],
            [("other/x", b"", 0o644)],
            [("emulator/l", b"/etc/passwd", link)],
            [("emulator/l", b"../../..", link)],
            [("emulator/d", b".", link), ("emulator/d/../../x", b"", 0o644)],
        ):
            with tempfile.TemporaryDirectory() as work, self.assertRaises(ValueError, msg=members[0][0]):
                phone.unpack(self.archive(work, members), Path(work) / "sdk", "emulator")


class Video(unittest.TestCase):
    def test_units_are_cut_at_pictures(self):
        units = phone.AccessUnits()
        stream = SPS + PPS + KEY + DELTA + SECOND + DELTA
        found = []
        for at in range(0, len(stream), 5):
            found += units.feed(stream[at : at + 5])
        found += units.flush()
        self.assertEqual([key for key, _ in found], [True, False, False])
        self.assertTrue(found[0][1].startswith(SPS) and found[0][1].endswith(KEY))
        # The second slice of a picture belongs to it.
        self.assertEqual(found[1][1].count(b"\0\0\1"), 2)
        self.assertFalse(units.cut)

    def test_a_picture_cut_in_two_is_noticed(self):
        units = phone.AccessUnits()
        units.feed(SPS + PPS + KEY)
        self.assertEqual(len(units.flush()), 1)
        units.feed(DELTA)
        self.assertFalse(units.cut)
        units.flush()
        units.feed(b"\x11\x22\x33")
        self.assertTrue(units.cut)


class Screen(unittest.TestCase):
    def test_points_turn_with_the_phone(self):
        w, h = phone.WIDTH, phone.HEIGHT
        self.assertEqual(phone.on_panel(10, 20, 0), (10, 20))
        self.assertEqual(phone.on_panel(-5, 99999, 0), (0, h - 1))
        self.assertEqual(phone.turned_size(1), (h, w))
        self.assertEqual(phone.on_panel(0, 0, 1), (w - 1, 0))
        self.assertEqual(phone.on_panel(h - 1, w - 1, 1), (0, h - 1))
        self.assertEqual(phone.on_panel(0, 0, 3), (0, h - 1))

    def test_text_is_typed_as_written(self):
        self.assertEqual(phone.text_pieces("a b"), ["a%sb"])
        self.assertEqual(phone.text_pieces("100%s ok"), ["100%", "s%sok"])
        self.assertEqual(phone.text_pieces("50% sure"), ["50%%ssure"])

    def test_what_is_on_the_screen(self):
        xml = (
            "noise<?xml version='1.0'?><hierarchy rotation='0'>"
            "<node class='android.widget.FrameLayout' bounds='[0,0][720,1600]'>"
            "<node class='android.widget.Button' text='OK' clickable='true' bounds='[100,200][300,260]'/>"
            "<node class='android.widget.EditText' text='' bounds='[0,0][10,10]'/></node></hierarchy>\ntail"
        )
        button, field = phone.elements(xml)
        self.assertEqual(button, {"text": "OK", "kind": "Button", "clickable": True, "x": 200, "y": 230})
        self.assertEqual(field["kind"], "EditText")
        with self.assertRaises(ValueError):
            phone.elements("ERROR: null root node")


class Controls(unittest.TestCase):
    def test_extended_controls_are_console_commands(self):
        c = phone.console_commands
        self.assertEqual(c({"what": "location", "latitude": -6.2, "longitude": 106.816666}), ["geo fix 106.816666 -6.200000 0"])
        self.assertEqual(
            c({"what": "battery", "level": 42, "charger": "none", "status": "discharging", "health": "good"}),
            ["power capacity 42", "power ac off", "power status discharging", "power health good"],
        )
        self.assertEqual(
            c({"what": "cellular", "network": "LTE", "signal": 2, "voice": "roaming"}),
            ["network speed lte", "gsm signal-profile 2", "gsm voice roaming"],
        )
        self.assertEqual(c({"what": "call", "number": "+1 (555) 555-0100"}), ["gsm call +15555550100"])
        self.assertEqual(c({"what": "sms", "number": "5550100", "text": "hi\nthere"}), ["sms send 5550100 hi there"])
        self.assertEqual(c({"what": "fingerprint", "finger": 1}), ["finger touch 1"])

    def test_nothing_typed_becomes_a_second_command(self):
        c = phone.console_commands
        for bad in (
            {"what": "location", "latitude": 91, "longitude": 0},
            {"what": "location", "latitude": "1; kill", "longitude": 0},
            {"what": "battery", "level": True},
            {"what": "battery", "status": "charging\r\nkill"},
            {"what": "call", "number": "555\r\nkill"},
            {"what": "call", "number": "555 kill"},
            {"what": "sms", "number": "555", "text": ""},
            {"what": "cellular", "network": "6g"},
            {"what": "reboot"},
        ):
            with self.assertRaises(ValueError, msg=bad):
                c(bad)

    def test_the_battery_as_the_emulator_tells_it(self):
        said = "AC: offline\nstatus: Not charging\nhealth: Over voltage\npresent: true\ncapacity: 57"
        self.assertEqual(phone.battery_of(said), {"level": 57, "charger": "none", "status": "not-charging", "health": "overvoltage"})

    def test_the_device_and_its_turns(self):
        device = phone.device_of("hw.lcd.width=720\nhw.lcd.height=1600\nhw.ramSize=2048\navd.ini.displayname=RAST phone\n")
        self.assertEqual((device["width"], device["height"], device["memory"], device["name"]), (720, 1600, 2048, "RAST phone"))
        self.assertEqual(phone.device_of("")["density"], phone.DENSITY)
        self.assertEqual([phone.turned(0, "left"), phone.turned(1, "left"), phone.turned(0, "right"), phone.turned(3, "left")], [1, 2, 3, 0])
        import datetime
        self.assertEqual(phone.screenshot_name(datetime.datetime(2026, 12, 13, 9, 5, 7)), "Screenshot_20261213_090507.png")


class Crashes(unittest.TestCase):
    """The emulator stopping by itself: the phone starts again, a few times."""

    def phone_with(self):
        import asyncio

        one = phone.Phone()
        said, begun = [], []

        async def off():
            one.emulator = None

        async def tell(state, **more):
            said.append((state, more))

        async def boot(note=""):
            return note

        one.off, one.set, one.boot = off, tell, boot
        one.begin = begun.append

        class Stopped:
            returncode = -11

            async def wait(self):
                return -11

        async def crash():
            one.emulator = emulator = Stopped()
            await one.watch(emulator)

        def notes():
            return [asyncio.run(work) for work in begun]

        return one, said, begun, crash, notes

    def test_the_phone_starts_again_and_says_why(self):
        import asyncio

        one, said, begun, crash, notes = self.phone_with()
        asyncio.run(crash())
        self.assertEqual(said, [])
        self.assertEqual(len(begun), 1)
        self.assertIn("stopped by itself", notes()[0])

    def test_repeated_stops_leave_it_off_with_a_reason(self):
        import asyncio

        one, said, begun, crash, notes = self.phone_with()
        for _ in range(phone.CRASH_RESTARTS + 1):
            asyncio.run(crash())
        self.assertEqual(len(notes()), phone.CRASH_RESTARTS)
        self.assertEqual(said[-1][0], "failed")
        self.assertIn(f"{phone.CRASH_RESTARTS + 1} times", said[-1][1]["message"])

    def test_old_stops_are_forgotten(self):
        import asyncio
        import time

        one, said, begun, crash, notes = self.phone_with()
        one.crashes = [time.monotonic() - phone.CRASH_WINDOW - 1] * 10
        asyncio.run(crash())
        self.assertEqual((said, len(notes())), ([], 1))

    def test_turning_it_off_is_no_crash(self):
        import asyncio

        one, said, begun, crash, notes = self.phone_with()

        class Ended:
            returncode = 0

            async def wait(self):
                return 0

        one.emulator = None
        asyncio.run(one.watch(Ended()))
        self.assertEqual((said, begun), ([], []))


class Settings(unittest.TestCase):
    """The model, memory and cores the device panel offers and keeps."""

    CONFIG = "AvdId=rast-phone\nhw.cpu.ncore=4\nhw.ramSize=2048\nhw.lcd.width=720\nhw.lcd.height=1600\nhw.lcd.density=320\nhw.gpu.mode=swiftshader\n"

    def test_the_phone_is_one_of_the_models(self):
        phone_now = phone.device_of(self.CONFIG)
        self.assertEqual((phone_now["model"], phone_now["memory"], phone_now["cores"]), ("compact", 2048, 4))
        self.assertEqual(phone.device_of(self.CONFIG.replace("density=320", "density=300"))["model"], "")

    def test_the_server_bounds_the_choices(self):
        now = phone.device_of(self.CONFIG)
        big = phone.choices(32_000, 12, now)
        self.assertEqual(big["memory"], [2048, 3072, 4096, 6144, 8192])
        self.assertEqual(big["cores"], [2, 4, 6, 8])
        small = phone.choices(4096, 4, now)
        # Up to half the memory, all processors but two; the phone's own always.
        self.assertEqual((small["memory"], small["cores"]), ([2048], [2, 4]))
        self.assertEqual([m["id"] for m in big["models"]][0], "compact")

    def test_a_choice_changes_those_lines_only(self):
        offered = phone.choices(32_000, 12, phone.device_of(self.CONFIG))
        after = phone.with_settings(self.CONFIG, offered, {"model": "tablet", "memory": 4096, "cores": 6})
        seen = phone.device_of(after)
        self.assertEqual(
            (seen["model"], seen["width"], seen["height"], seen["density"], seen["memory"], seen["cores"]),
            ("tablet", 2560, 1600, 320, 4096, 6),
        )
        self.assertIn("hw.gpu.mode=swiftshader\n", after)
        self.assertTrue(after.startswith("AvdId=rast-phone\n"))
        # A config without the lines gets them.
        self.assertEqual(phone.device_of(phone.with_settings("AvdId=x\n", offered, {"model": "pixel-9", "memory": 2048, "cores": 2}))["model"], "pixel-9")

    def test_only_what_is_offered(self):
        offered = phone.choices(4096, 4, phone.device_of(self.CONFIG))
        for wrong in (
            {"model": "iphone", "memory": 2048, "cores": 2},
            {"model": "compact", "memory": 8192, "cores": 2},
            {"model": "compact", "memory": 2048, "cores": 8},
            {"model": "compact", "memory": "2048", "cores": 2},
            {"model": "compact", "memory": 2048, "cores": True},
            {"model": "compact\nhw.gpu.mode=host", "memory": 2048, "cores": 2},
        ):
            with self.assertRaises(ValueError, msg=wrong):
                phone.with_settings(self.CONFIG, offered, wrong)

    def test_touches_and_video_follow_the_screen(self):
        tablet = (2560, 1600)
        self.assertEqual(phone.turned_size(1, tablet), (1600, 2560))
        self.assertEqual(phone.on_panel(0, 0, 0, tablet), (0, 0))
        self.assertEqual(phone.on_panel(10, 20, 1, tablet), (2539, 10))
        self.assertEqual(phone.on_panel(99999, 99999, 2, tablet), (0, 0))
        self.assertEqual(phone.video_size(720, 1600), (720, 1600))
        self.assertEqual(phone.video_size(2560, 1600), (1920, 1200))
        self.assertEqual(phone.video_size(1344, 2992), (862, 1920))


class Package(unittest.TestCase):
    def test_googles_files_are_found(self):
        with tempfile.TemporaryDirectory() as root:
            root = Path(root)
            (root / "bin").mkdir()
            (root / "bin" / "rast-android").write_text("")
            self.assertEqual(package.googles(root), [])
            (root / "bin" / "adb").write_text("")
            self.assertEqual(package.googles(root), ["bin/adb"])


if __name__ == "__main__":
    unittest.main()
