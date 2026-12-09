#!/usr/bin/env python3
"""Chrome as the page for the clipboard's end-to-end check (task 22).

Usage: scripts/clipboard-e2e.py <dir>
Starts Xvfb (:96, -ac) and Chrome on it (CHROME, default
/opt/google/chrome/chrome), then the ignored Rust test
`clipboard_with_chrome` with CLIP_E2E_DIR=<dir>. Chrome copies a text
(the test must see it) and pastes the text the test owns (the page must
show it). Prints the results; exits 1 on a mismatch.
"""
import json, os, select, subprocess, sys, time

work = sys.argv[1]
display = "96"
here = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
xvfb = subprocess.Popen(["Xvfb", ":" + display, "-ac", "-nolisten", "tcp", "-screen", "0", "800x600x24"],
                        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
for _ in range(50):
    if os.path.exists("/tmp/.X11-unix/X" + display): break
    time.sleep(0.1)
rust = subprocess.Popen(["cargo", "test", "-q", "-p", "rast-browser-stream", "clipboard_with_chrome", "--", "--ignored"],
                        cwd=here, env=dict(os.environ, CLIP_E2E_DIR=work, CLIP_E2E_DISPLAY=display),
                        stdout=open(os.path.join(work, "rust.out"), "w"), stderr=subprocess.STDOUT)
# The test builds and runs first: it marks `ready` once it watches.
for _ in range(1200):
    if os.path.exists(os.path.join(work, "ready")) or rust.poll() is not None: break
    time.sleep(0.1)
if not os.path.exists(os.path.join(work, "ready")):
    print("the Rust test did not start:", open(os.path.join(work, "rust.out")).read()[-400:])
    xvfb.terminate(); sys.exit(1)
r_in, w_in = os.pipe(); r_out, w_out = os.pipe()
def child(): os.dup2(r_in, 3); os.dup2(w_out, 4)
page = "data:text/html,<textarea id=t autofocus></textarea>"
chrome = subprocess.Popen(
    [os.environ.get("CHROME", "/opt/google/chrome/chrome"), f"--user-data-dir={work}/profile", "--remote-debugging-pipe",
     "--no-first-run", "--no-default-browser-check", "--password-store=basic", "--ozone-platform=x11", page],
    preexec_fn=child, pass_fds=(3, 4), env=dict(os.environ, HOME=work, DISPLAY=":" + display),
    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
os.close(r_in); os.close(w_out)
buf = b""; n = 0
def call(method, params=None, session=None, timeout=15):
    global buf, n
    n += 1; m = {"id": n, "method": method, "params": params or {}}
    if session: m["sessionId"] = session
    os.write(w_in, json.dumps(m).encode() + b"\0")
    end = time.time() + timeout
    while time.time() < end:
        if not select.select([r_out], [], [], 0.5)[0]: continue
        buf += os.read(r_out, 1 << 20)
        while b"\0" in buf:
            msg, buf = buf.split(b"\0", 1); r = json.loads(msg)
            if r.get("id") == n: return r
    return {}
def js(expr, s):
    r = call("Runtime.evaluate", {"expression": expr, "returnByValue": True, "userGesture": True, "awaitPromise": True}, s)
    return r.get("result", {}).get("result", {}).get("value")
def keys(s, command):
    for kind in ("rawKeyDown", "keyUp"):
        call("Input.dispatchKeyEvent", {"type": kind, "modifiers": 2, "key": "v" if command == "paste" else "c",
             "code": "KeyV" if command == "paste" else "KeyC", "windowsVirtualKeyCode": 86 if command == "paste" else 67,
             **({"commands": [command]} if kind == "rawKeyDown" else {})}, s)

ok = True
time.sleep(3)
targets = call("Target.getTargets").get("result", {}).get("targetInfos", [])
pages = [t["targetId"] for t in targets if t["type"] == "page"]
s = call("Target.attachToTarget", {"targetId": pages[0], "flatten": True})["result"]["sessionId"]
call("Page.bringToFront", {}, s)
# Page -> device.
text = "copied in Chrome ✓ é\nsecond line"
js("const t = document.getElementById('t'); t.value = %s; t.focus(); t.select(); true" % json.dumps(text), s)
keys(s, "copy")
copied = os.path.join(work, "copied.txt")
for _ in range(60):
    if os.path.exists(copied) and open(copied, encoding="utf-8").read() == text: break
    time.sleep(0.1)
got = open(copied, encoding="utf-8").read() if os.path.exists(copied) else None
print("page -> device:", "OK" if got == text else f"MISMATCH {got!r}")
ok &= got == text
# Device -> page.
owned = "pasted into Chrome ✓ ü\nline 2"
open(os.path.join(work, "own.txt"), "w", encoding="utf-8").write(owned)
for _ in range(60):
    if os.path.exists(os.path.join(work, "own.done")): break
    time.sleep(0.1)
js("const t = document.getElementById('t'); t.value = ''; t.focus(); true", s)
keys(s, "paste")
time.sleep(0.5)
value = js("document.getElementById('t').value", s)
print("device -> page:", "OK" if value == owned else f"MISMATCH {value!r}")
ok &= value == owned
open(os.path.join(work, "stop"), "w").close()
rust.wait(timeout=60)
print(open(os.path.join(work, "rust.out")).read().strip().splitlines()[-1:])
chrome.terminate(); chrome.wait()
xvfb.terminate(); xvfb.wait()
sys.exit(0 if ok else 1)
