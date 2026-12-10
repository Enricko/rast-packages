#!/usr/bin/env python3
"""Chrome as RAST Browser's window for an end-to-end WebRTC check (R).

Usage: scripts/rtc-e2e.py <dir>   (while the ignored Rust test `chrome_e2e`
       runs with RTC_E2E_DIR=<dir>; RTC_E2E_MANGLE=1 there checks that a
       wrong fingerprint ends with no input taken)
Headless Chrome (CHROME, default /opt/google/chrome/chrome) answers the
stream program's offer through files, adds the server's candidates, opens
the `input` channel, sends one input event, and prints what it received.
Its own candidates are not sent, as in the window.
"""
import json, os, select, subprocess, sys, time

work = sys.argv[1]
r_in, w_in = os.pipe(); r_out, w_out = os.pipe()
def child(): os.dup2(r_in, 3); os.dup2(w_out, 4)
chrome = subprocess.Popen(
    [os.environ.get("CHROME", "/opt/google/chrome/chrome"), "--headless=new", f"--user-data-dir={work}/profile", "--remote-debugging-pipe",
     "--no-first-run", "--no-default-browser-check", "--password-store=basic", "--autoplay-policy=no-user-gesture-required",
     "about:blank"],
    preexec_fn=child, pass_fds=(3, 4), env=dict(os.environ, HOME=work), stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
os.close(r_in); os.close(w_out)
buf = b""; n = 0
def call(method, params=None, session=None, timeout=15):
    global buf, n
    n += 1; m = {"id": n, "method": method, "params": params or {}}
    if session: m["sessionId"] = session
    os.write(w_in, json.dumps(m).encode() + b"\0")
    end = time.time() + timeout
    while time.time() < end:
        if not select.select([r_out], [], [], 0.5)[0]:
            continue
        buf += os.read(r_out, 1 << 20)
        while b"\0" in buf:
            msg, buf = buf.split(b"\0", 1); r = json.loads(msg)
            if r.get("id") == n: return r
    return {}

def js(expr, session):
    r = call("Runtime.evaluate", {"expression": expr, "awaitPromise": True, "returnByValue": True}, session)
    res = r.get("result", {})
    if "exceptionDetails" in res:
        raise RuntimeError(json.dumps(res["exceptionDetails"])[:400])
    return res.get("result", {}).get("value")

time.sleep(1.5)
page = [t["targetId"] for t in call("Target.getTargets")["result"]["targetInfos"] if t["type"] == "page"][0]
s = call("Target.attachToTarget", {"targetId": page, "flatten": True})["result"]["sessionId"]

offer_path = os.path.join(work, "offer.sdp")
for _ in range(100):
    if os.path.exists(offer_path): break
    time.sleep(0.1)
offer = open(offer_path).read()
answer = js("""(async () => {
  window.events = []; window.frames = 0;
  const pc = window.pc = new RTCPeerConnection({iceServers: [], bundlePolicy: "max-bundle"});
  const stream = new MediaStream();
  const video = document.createElement("video"); video.muted = true; video.autoplay = true; document.body.append(video);
  pc.ontrack = (e) => { try { e.receiver.jitterBufferTarget = 0; } catch (x) {} stream.addTrack(e.track); video.srcObject = stream; video.play().catch(() => {});
    window.events.push("track " + e.track.kind); };
  const count = () => { window.frames++; video.requestVideoFrameCallback(count); };
  video.requestVideoFrameCallback(count);
  pc.onconnectionstatechange = () => window.events.push("pc " + pc.connectionState);
  pc.ondatachannel = (e) => { window.events.push("channel " + e.channel.label);
    e.channel.onopen = () => { window.events.push("channel open");
      // At once and then on, as a moving pointer does.
      let n = 0;
      const tick = () => { if (e.channel.readyState !== "open") return;
        e.channel.send(JSON.stringify({type: "input", kind: "move", x: 12 + (n++ %% 50), y: 34})); setTimeout(tick, 200); };
      tick(); }; };
  await pc.setRemoteDescription({type: "offer", sdp: %s});
  const a = await pc.createAnswer(); await pc.setLocalDescription(a); return a.sdp;
})()""" % json.dumps(offer), s)
open(os.path.join(work, "answer.sdp"), "w").write(answer)
added = 0
end = time.time() + 15
while time.time() < end:
    p = os.path.join(work, "server-cands.jsonl")
    if os.path.exists(p):
        lines = open(p).read().splitlines()
        for line in lines[added:]:
            js("window.pc.addIceCandidate(%s).then(() => 1).catch(e => String(e))" % line, s)
        added = len(lines)
    time.sleep(0.3)
report = js("""(async () => {
  const stats = await window.pc.getStats(); const out = {events: window.events, frames: window.frames};
  stats.forEach((r) => {
    if (r.type === "inbound-rtp") out[r.kind] = {packets: r.packetsReceived, decoded: r.framesDecoded, lost: r.packetsLost, jitterBufferDelay: r.jitterBufferDelay, emitted: r.jitterBufferEmittedCount, codec: r.codecId, w: r.frameWidth, h: r.frameHeight, audioEnergy: r.totalAudioEnergy};
    if (r.type === "transport") out.pair = r.selectedCandidatePairId;
  });
  stats.forEach((r) => { if (r.id === out.pair) out.rtt = r.currentRoundTripTime; });
  return out;
})()""", s)
print(json.dumps(report, indent=1))
print("server candidates given:", added)
chrome.terminate(); chrome.wait()
