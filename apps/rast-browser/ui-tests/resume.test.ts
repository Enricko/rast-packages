import { test } from "node:test";
import assert from "node:assert/strict";
import { fitSize, fitWanted, initialState, parseServerMessage, reduce, retryDelay, socketCheck, endedText, type ServerMessage } from "../src/apps/rastbrowser/session";
import { rStalled } from "../src/apps/rastbrowser/rtc";

const parse = (v: unknown): ServerMessage => {
  const m = parseServerMessage(JSON.stringify(v));
  assert.ok(m, JSON.stringify(v));
  return m;
};

const running = () =>
  reduce(initialState(), parse({ type: "ready", sessionId: "s1", browser: { name: "Google Chrome", version: "158" }, width: 1280, height: 720, scale: 1, audio: false }));

test("a dropped socket is tried again at once, then a little later each time", () => {
  assert.deepEqual([0, 1, 2, 3, 4, 5, 6, 20].map(retryDelay), [0, 0.25, 0.5, 1, 2, 4, 8, 8]);
});

test("a quiet socket is pinged after 1 s and dropped after 3 s", () => {
  assert.equal(socketCheck(10_000, 10_500), "ok");
  assert.equal(socketCheck(10_000, 11_000), "ping");
  assert.equal(socketCheck(10_000, 12_900), "ping");
  assert.equal(socketCheck(10_000, 13_000), "dead");
});

test("R counts as stalled when its pongs stop for 2 s", () => {
  // Since R took over, pongs came; the last one 1.9 s ago: still fine.
  assert.equal(rStalled(1_000, 5_000, 6_900), false);
  assert.equal(rStalled(1_000, 5_000, 7_000), true);
  // No pong at all yet: counted from when R took over.
  assert.equal(rStalled(1_000, null, 2_900), false);
  assert.equal(rStalled(1_000, null, 3_000), true);
});

test("the size Fit to window asks for is RAST's: even and in range", () => {
  assert.deepEqual(fitSize({ width: 1001.6, height: 699.2 }), { width: 1002, height: 698 });
  assert.deepEqual(fitSize({ width: 100, height: 100 }), { width: 320, height: 240 });
  assert.deepEqual(fitSize({ width: 5000, height: 3000 }), { width: 3840, height: 2160 });
});

test("Fit to window is offered once the window and the screen differ by 16 px", () => {
  const s = running();
  assert.equal(fitWanted(s, { width: 1280, height: 720 }), false);
  assert.equal(fitWanted(s, { width: 1294, height: 710 }), false, "a few pixels: letterbox");
  assert.equal(fitWanted(s, { width: 1296, height: 720 }), true);
  assert.equal(fitWanted(s, { width: 1280, height: 600 }), true);
  // A window that is not the viewer, or a browser not running, is not offered it.
  assert.equal(fitWanted({ ...s, viewer: false }, { width: 900, height: 600 }), false);
  assert.equal(fitWanted({ ...s, phase: "starting" }, { width: 900, height: 600 }), false);
  // At the limits there is nothing to fit.
  assert.equal(fitWanted({ ...s, width: 3840, height: 2160 }, { width: 5000, height: 3000 }), false);
});

test("an end for a new size starts again instead of ending", () => {
  let s = reduce(running(), parse({ type: "ended", reason: "resized" }));
  assert.equal(s.phase, "starting");
  assert.equal(endedText("resized"), "The browser restarted to fit the window.");
  // A restart that could not stop the browser leaves it running.
  s = reduce(running(), parse({ type: "starting" }));
  s = reduce(s, parse({ type: "error", code: "resize_failed", message: "The browser could not restart at the new size." }));
  assert.equal(s.phase, "running");
  assert.equal(s.noticeCode, "resize_failed");
});
