import assert from "node:assert/strict";
import test from "node:test";

import { COMMANDS, createCommands } from "../src/apps/android/commands";
import { codecOf, phoneKey, phonePoint, typed } from "../src/apps/android/keys";
import { linkUrl, type PhoneLink, type PhoneState } from "../src/apps/android/link";

test("keys and letters of the person's keyboard", () => {
  assert.deepEqual(typed({ key: "a" }), { text: "a" });
  assert.deepEqual(typed({ key: "%" }), { text: "%" });
  assert.deepEqual(typed({ key: "Enter" }), { key: "enter" });
  assert.deepEqual(typed({ key: "Escape" }), { key: "back" });
  assert.equal(typed({ key: "c", ctrlKey: true }), null);
  assert.equal(typed({ key: "Shift" }), null);
  assert.equal(typed({ key: "a", isComposing: true }), null);
  assert.equal(phoneKey("Home"), "home");
  assert.equal(phoneKey("ENTER"), "enter");
  assert.equal(phoneKey("F5"), null);
});

test("a point of the picture is a pixel of the phone", () => {
  const box = { left: 100, top: 50, width: 360, height: 800 };
  const phone = { width: 720, height: 1600 };
  assert.deepEqual(phonePoint({ clientX: 280, clientY: 450 }, box, phone), { x: 360, y: 800 });
  assert.deepEqual(phonePoint({ clientX: 0, clientY: 9999 }, box, phone), { x: 0, y: 1599 });
});

test("the codec comes from the video's own parameter set", () => {
  assert.equal(codecOf(new Uint8Array([0, 0, 0, 1, 0x67, 0x64, 0x00, 0x1f, 0xac])), "avc1.64001f");
  assert.equal(codecOf(new Uint8Array([0, 0, 0, 1, 0x65, 1, 2, 3, 4])), null);
  assert.equal(linkUrl({ protocol: "https:", host: "rast.example" }, true), "wss://rast.example/api/android/phone/ws");
  assert.equal(linkUrl({ protocol: "http:", host: "a:1" }, false), "ws://a:1/api/android/phone/ws?video=0");
});

function rig(state: PhoneState["state"]) {
  const asked: unknown[] = [];
  const link: PhoneLink = {
    ask: <T>(type: string, params?: Record<string, unknown>) => {
      asked.push([type, params ?? {}]);
      return Promise.resolve((type === "screenshot" ? "iVBOR" : "done") as T);
    },
    touch: () => undefined,
    close: () => undefined,
  };
  const person = { at: 0, times: 2 };
  return { asked, run: createCommands({ link: () => link, state: () => ({ state, width: 720, height: 1600 }), person }) };
}

test("RAST AI looks, taps, types and runs commands", async () => {
  const { asked, run } = rig("ready");
  assert.deepEqual(await run("ui.screenshot", {}), { png: "iVBOR", width: 720, height: 1600 });
  await run("ui.click", { x: 10, y: 20 });
  await run("ui.key", { key: "Home" });
  await run("engine.execute", { command: "app.install", params: { path: "/a/app.apk" } });
  assert.deepEqual(asked.slice(1), [
    ["tap", { x: 10, y: 20, count: 1, hold: 0.05 }],
    ["key", { key: "home" }],
    ["install", { path: "/a/app.apk" }],
  ]);
  assert.equal(((await run("rast.pause", {})) as { worked: number }).worked, 2);
  assert.equal(((await run("rast.pause", {})) as { worked: number }).worked, 0);
  assert.equal(((await run("engine.commands", {})) as { commands: unknown[] }).commands.length, COMMANDS.length);
  await assert.rejects(run("ui.click", { x: "1" }), /give x/);
  await assert.rejects(run("engine.execute", { command: "app.start", params: { package: "a; reboot" } }), /package/);
  await assert.rejects(run("ui.fly", {}), /unknown method/);
});

test("a phone that is not on says why", async () => {
  await assert.rejects(rig("licence").run("ui.screenshot", {}), /accepts Google's licence/);
  await assert.rejects(rig("booting").run("ui.text", { text: "a" }), /still starting/);
});
