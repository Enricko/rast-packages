# Android Emulator

An Android 14 phone in a RAST window, as an App Center package
(`android-emulator`, desktop app id `android`): click and type in it, install
`.apk` files from File Station, run apps on it from VS Code, and let RAST AI
work in it. Each administrator has their own phone; its apps and data stay.

It needs RAST 0.13.1, Docker (App Center → Docker), an x86-64 server with
hardware virtualization (KVM, "VT-x" or "AMD-V" in the BIOS), about 12 GB of
free space and 5 GB of memory while a phone is on.

## The window

It looks and works like the emulator in Android Studio:

- **The phone** sits in a device frame that turns with the screen. It fits the
  window as you resize it, or shows at a set zoom (20% to 200%) that you can
  scroll around.
- **The side toolbar** has power (hold it for the power menu), volume up and
  down, rotate left and right, take a screenshot, zoom in, zoom out and fit,
  back, home and overview, install an `.apk`, and the extended controls.
  Screenshots go to `~/Pictures/Android Emulator` in the person's files.
- **An `.apk` dropped on the phone** is installed: from File Station, or from
  the computer (it goes to `~/Android/Apps` first).
- **Extended controls** (the `⋯` button, or Ctrl+Shift+A):
  - *Location*: a latitude and longitude, a few known places, or this
    computer's own location (`geo fix`).
  - *Cellular*: network type, delay, signal strength, voice and data
    registration.
  - *Battery*: charge level, charger, charging status and health.
  - *Phone*: a call or an SMS to the phone from any number.
  - *Fingerprint*: touch the sensor with one of ten fingers.
  - *Device*: what the phone is (model, Android version, screen, memory,
    storage), with cold boot, power off and wipe data. Its model (compact
    or small phone, Pixel 9, Pixel 9 Pro XL, an open foldable or a tablet:
    the screen's size and dpi), memory (2–8 GB, up to half the server's)
    and CPU cores (2–8, the server's processors but two) are chosen there;
    saving restarts a phone that is on, and its apps and files are kept.
    Screens over 1920 pixels come to the window as a scaled video; touches
    keep the phone's own pixels.
  - *Shortcuts*: the keyboard shortcuts.

Keyboard shortcuts, with Ctrl (⌘ on a Mac): P power, = and - volume, ← and →
rotate, S screenshot, H home, Backspace back, O overview, M menu;
Ctrl+Shift+= / - / 0 zoom in, out and fit.

The extended controls speak to the emulator's console (`127.0.0.1:5554`
inside the container); `bin/rast-android` builds each command from checked
values only. The camera is off in this phone, so it has no camera controls,
and there is one phone per administrator, so the Device page has no list of
virtual devices to create.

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

The phone draws with the emulator's software graphics (SwiftShader): the
server's GPU is not in the container. Those crash now and then with some
apps (a Flutter app at its start, about one start in five with emulator
37.3.10; every software mode the emulator offers does). The phone then
starts again by itself and the window says why, up to three times in ten
minutes; after that it stays off with the reason, and **Try again** starts
it. Its apps and files are kept either way.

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
