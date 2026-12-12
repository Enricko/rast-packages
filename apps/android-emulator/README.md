# Android Emulator

An Android 14 phone in a RAST window, as an App Center package
(`android-emulator`, desktop app id `android`): click and type in it, install
`.apk` files from File Station, run apps on it from VS Code, and let RAST AI
work in it. Each administrator has their own phone; its apps and data stay.

It needs RAST 0.13.1, Docker (App Center → Docker), an x86-64 server with
hardware virtualization (KVM, "VT-x" or "AMD-V" in the BIOS), about 12 GB of
free space and 5 GB of memory while a phone is on.

## Google's part

The phone is Google's Android Emulator. The Android SDK licence does not allow
passing it on, so **nothing of Google's is in this package**: the window shows
Google's licence, and only once the person accepted it are the parts in
`sdk.json` downloaded from `dl.google.com` (1.1 GB), checked against Google's
SHA-1 and unpacked in the person's own `~/Android/Sdk`. The acceptance is kept
where Android's own tools keep it (`~/Android/Sdk/licenses`); parts another
Android tool installed there are used as they are.

Removing the package leaves `~/Android` and `~/.android` (the phone's data) in
the person's files.

## With VS Code

The phone's adb server listens on `~/.android/rast-adb.sock`, a file in the
person's home folder that their VS Code container sees too; RAST sets
`ADB_SERVER_SOCKET`, `ANDROID_HOME` and `PATH` there. With the phone's window
open, in VS Code's terminal:

```sh
adb devices                  # emulator-5554  device
adb install app-debug.apk
adb logcat
```

Gradle (`./gradlew installDebug`) and Flutter (`flutter run`) use the same adb.

## With RAST AI

RAST AI's `use_app` works in the person's own window of the phone, where they
see each step: a picture of the screen, the elements on it with their places,
taps, swipes, keys and text, installing and starting apps, the log, and
commands in the phone's shell (`ui/commands.ts`). It needs RAST open in a
browser.

## How it runs

RAST runs `bin/rast-android` in a container like the person's VS Code: their
home folder, their own user id, a read-only system, no capabilities, and
`/dev/kvm` as its one device. Its ports listen inside the container only. The
window speaks to it through RAST (`/api/android/phone/`, behind RAST's
sign-in): JSON messages, and the screen as H.264 from Android's own
`screenrecord`, decoded by the browser. A browser without that (RAST opened
without https, or no H.264) gets two pictures a second.

The phone turns off 30 minutes after its last window closed.

## Files

| Path | What |
| --- | --- |
| `bin/rast-android` | the phone program (Python 3, standard library only) |
| `sdk.json` | what it downloads from Google, with sizes and SHA-1 |
| `app.json` | the window, as the catalog lists it |
| `ui/`, `ui-tests/` | the window, built with RAST's frontend at `rast-commit.txt` |
| `package.py` | lays the package out, with the X11 client libraries the emulator needs |

```sh
python3 -I package.py check
python3 -I -m unittest discover -s . -p "test_*.py"
scripts/build-ui.sh <RAST checkout> [out dir]   # → app.js + app.css
python3 -I package.py build /tmp/pkg            # on Ubuntu 24.04
```

A release is the tag `android-emulator-v<VERSION>`; the workflow builds,
checks and attests it.
