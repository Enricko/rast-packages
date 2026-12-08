import { test } from "node:test";
import assert from "node:assert/strict";
import { codecFromAnnexB, cursorPixels, fitRect, isMac, keyDown, keyUp, nalUnits, parseFrame, serverButton, toScreen, wheelPixels, type KeyLike } from "../src/apps/rastbrowser/video";
import { initialState, parseServerMessage, reduce } from "../src/apps/rastbrowser/session";

function frameBytes(type: number, key: boolean, seq: number, ms: number, data: number[]): ArrayBuffer {
  const buffer = new ArrayBuffer(14 + data.length);
  const view = new DataView(buffer);
  view.setUint8(0, type);
  view.setUint8(1, key ? 1 : 0);
  view.setUint32(2, seq, false);
  view.setFloat64(6, ms, false);
  new Uint8Array(buffer, 14).set(data);
  return buffer;
}

test("a frame's header gives its seq, key flag and time; other types are dropped", () => {
  const f = parseFrame(frameBytes(1, true, 70000, 1234.5, [0, 0, 0, 1, 0x67]));
  assert.ok(f);
  assert.equal(f.seq, 70000);
  assert.equal(f.key, true);
  assert.equal(f.serverMs, 1234.5);
  assert.deepEqual(Array.from(f.data), [0, 0, 0, 1, 0x67]);
  assert.equal(parseFrame(frameBytes(3, false, 1, 0, [1, 2])), null);
  assert.equal(parseFrame(new ArrayBuffer(14)), null);
});

test("the codec comes from the access unit's SPS", () => {
  // SPS (Constrained Baseline 3.1), PPS, IDR, with 4- and 3-byte start codes.
  const au = new Uint8Array([0, 0, 0, 1, 0x67, 0x42, 0xc0, 0x1f, 0xaa, 0, 0, 0, 1, 0x68, 0xce, 0, 0, 1, 0x65, 0x88]);
  const nals = nalUnits(au);
  assert.deepEqual(nals.map((n) => n[0]), [0x67, 0x68, 0x65]);
  assert.equal(nals[0].length, 5);
  assert.equal(codecFromAnnexB(au), "avc1.42c01f");
  assert.equal(codecFromAnnexB(new Uint8Array([0, 0, 1, 0x41, 0x9a])), null);
});

test("the picture is letterboxed and a click lands on the screen's pixel", () => {
  const screen = { width: 1280, height: 720 };
  const fit = fitRect({ width: 1000, height: 1000 }, screen);
  assert.deepEqual(fit, { x: 0, y: 218.75, width: 1000, height: 562.5 });
  assert.deepEqual(toScreen({ x: 500, y: 500 }, fit, screen), { x: 640, y: 360 });
  // Outside the picture: held to its edge.
  assert.deepEqual(toScreen({ x: -20, y: 10 }, fit, screen), { x: 0, y: 0 });
  assert.deepEqual(toScreen({ x: 2000, y: 2000 }, fit, screen), { x: 1279, y: 719 });
  assert.deepEqual(fitRect({ width: 0, height: 10 }, screen), { x: 0, y: 0, width: 0, height: 0 });
});

test("wheel deltas are pixels", () => {
  assert.deepEqual(wheelPixels({ deltaX: 0, deltaY: 3, deltaMode: 1 }, 720), { dx: 0, dy: 120 });
  assert.deepEqual(wheelPixels({ deltaX: 1, deltaY: 0, deltaMode: 2 }, 720), { dx: 720, dy: 0 });
  assert.deepEqual(wheelPixels({ deltaX: 0, deltaY: -53, deltaMode: 0 }, 720), { dx: 0, dy: -53 });
});

const key = (code: string, mods: Partial<KeyLike> = {}): KeyLike => ({ code, key: "", shiftKey: false, ctrlKey: false, altKey: false, metaKey: false, ...mods });

test("keys go by code; Meta stays on the device", () => {
  assert.deepEqual(keyDown(key("KeyA"), false, false), { events: [{ code: "KeyA", down: true }], chord: false });
  assert.deepEqual(keyDown(key("ShiftLeft", { shiftKey: true }), true, false).events, [{ code: "ShiftLeft", down: true }]);
  assert.deepEqual(keyDown(key("MetaLeft", { metaKey: true }), true, false).events, []);
  assert.deepEqual(keyUp("MetaLeft", false), []);
  assert.deepEqual(keyUp("KeyA", false), [{ code: "KeyA", down: false }]);
  assert.deepEqual(keyUp("KeyC", true), []);
  // Off a Mac, Ctrl and Alt combinations pass through as they are.
  assert.deepEqual(keyDown(key("KeyC", { ctrlKey: true }), false, false).events, [{ code: "KeyC", down: true }]);
});

test("on a Mac, Cmd shortcuts become Ctrl ones or the window's own", () => {
  const copy = keyDown(key("KeyC", { metaKey: true }), true, false);
  assert.equal(copy.chord, true);
  assert.deepEqual(copy.events, [
    { code: "ControlLeft", down: true },
    { code: "KeyC", down: true },
    { code: "KeyC", down: false },
    { code: "ControlLeft", down: false },
  ]);
  assert.equal(keyDown(key("KeyL", { metaKey: true }), true, false).command, "focusAddress");
  assert.equal(keyDown(key("KeyT", { metaKey: true }), true, false).command, "tab.new");
  assert.equal(keyDown(key("KeyW", { metaKey: true }), true, false).command, "tab.close");
  assert.equal(keyDown(key("BracketLeft", { metaKey: true }), true, false).command, "back");
  assert.deepEqual(keyDown(key("ArrowLeft", { metaKey: true }), true, false).events.map((e) => e.code), ["Home", "Home"]);
  assert.deepEqual(keyDown(key("ArrowDown", { metaKey: true }), true, false).events.map((e) => e.code), ["ControlLeft", "End", "End", "ControlLeft"]);
  const lineDelete = keyDown(key("Backspace", { metaKey: true }), true, false).events;
  assert.deepEqual(lineDelete.map((e) => `${e.code}${e.down ? "+" : "-"}`), ["ShiftLeft+", "Home+", "Home-", "ShiftLeft-", "Backspace+", "Backspace-"]);
  // New windows become new tabs; private windows stay closed.
  assert.equal(keyDown(key("KeyN", { metaKey: true }), true, false).command, "tab.new");
  assert.equal(keyDown(key("KeyN", { ctrlKey: true }), false, false).command, "tab.new");
  const incognito = keyDown(key("KeyN", { ctrlKey: true, shiftKey: true }), false, false);
  assert.deepEqual([incognito.events, incognito.command], [[], undefined]);
  // On a Mac, the Control key's own Ctrl+Shift+N stays on the device too.
  assert.deepEqual(keyDown(key("KeyN", { ctrlKey: true, shiftKey: true }), true, false).events, []);
  // Off a Mac, Meta shortcuts are not mapped.
  assert.equal(keyDown(key("KeyL", { metaKey: true }), false, false).command, undefined);
});

test("developer tools keys stay on the device, press and release", () => {
  const swallowed = { events: [], chord: true };
  assert.deepEqual(keyDown(key("F12"), false, false), swallowed);
  for (const code of ["KeyI", "KeyJ", "KeyC"]) {
    assert.deepEqual(keyDown(key(code, { ctrlKey: true, shiftKey: true }), false, false), swallowed, code);
    assert.deepEqual(keyDown(key(code, { metaKey: true, altKey: true }), true, false), swallowed, code);
  }
  assert.deepEqual(keyDown(key("KeyC", { metaKey: true, shiftKey: true }), true, false), swallowed);
  // A swallowed key sends no release either.
  assert.deepEqual(keyUp("F12", true), []);
  // Copy, and typing a capital I, still reach the page.
  assert.deepEqual(keyDown(key("KeyC", { ctrlKey: true }), false, false).events, [{ code: "KeyC", down: true }]);
  assert.deepEqual(keyDown(key("KeyI", { shiftKey: true }), false, false).events, [{ code: "KeyI", down: true }]);
  assert.equal(keyDown(key("KeyC", { metaKey: true }), true, false).chord, true);
});

test("on a Mac, Option+arrow moves by word with Alt let go around it", () => {
  const word = keyDown(key("ArrowLeft", { altKey: true }), true, true);
  assert.deepEqual(word.events.map((e) => `${e.code}${e.down ? "+" : "-"}`), ["AltLeft-", "ControlLeft+", "ArrowLeft+", "ArrowLeft-", "ControlLeft-", "AltLeft+"]);
  assert.deepEqual(keyDown(key("Backspace", { altKey: true }), true, false).events.map((e) => e.code), ["ControlLeft", "Backspace", "Backspace", "ControlLeft"]);
});

test("buttons, platform and cursor pixels", () => {
  assert.equal(serverButton(0), 0);
  assert.equal(serverButton(4), 4);
  assert.equal(serverButton(5), null);
  assert.equal(serverButton(-1), null);
  assert.equal(isMac("MacIntel"), true);
  assert.equal(isMac("Linux x86_64"), false);
  const px = cursorPixels(btoa(String.fromCharCode(...new Array(16).fill(255))), 2, 2);
  assert.equal(px?.length, 16);
  assert.equal(cursorPixels(btoa("abc"), 2, 2), null);
  assert.equal(cursorPixels("AAAA", 200, 1), null);
  assert.equal(cursorPixels("***", 1, 1), null);
});

test("viewer and cursor messages", () => {
  let s = initialState();
  assert.equal(s.viewer, true);
  const off = parseServerMessage(JSON.stringify({ type: "viewer", active: false }));
  assert.ok(off);
  s = reduce(s, off);
  assert.equal(s.viewer, false);
  const ready = parseServerMessage(JSON.stringify({ type: "ready", sessionId: "s1", browser: { name: "Chromium", version: null }, width: 1280, height: 720, scale: 1, audio: false }));
  assert.ok(ready);
  s = reduce(s, ready);
  assert.deepEqual([s.width, s.height], [1280, 720]);
  assert.deepEqual(parseServerMessage(JSON.stringify({ type: "cursor", serial: 4 })), { type: "cursor", serial: 4, width: undefined, height: undefined, xhot: undefined, yhot: undefined, rgba: undefined });
  const full = parseServerMessage(JSON.stringify({ type: "cursor", serial: 5, width: 2, height: 2, xhot: 0, yhot: 1, rgba: "AAAA" }));
  assert.ok(full && full.type === "cursor" && full.width === 2 && full.rgba === "AAAA");
  assert.equal(parseServerMessage(JSON.stringify({ type: "cursor", serial: -1 })), null);
  // A width past the cap is left out, so the shape is not drawn.
  const wide = parseServerMessage(JSON.stringify({ type: "cursor", serial: 6, width: 500 }));
  assert.ok(wide && wide.type === "cursor" && wide.width === undefined);
});
