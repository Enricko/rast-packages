import assert from "node:assert/strict";
import test from "node:test";

import { APPS_FOLDER, isApk, mayBringApps, pathsOf, putApk, RAST_FILES } from "../src/apps/android/apks";
import { COMMANDS, createCommands } from "../src/apps/android/commands";
import { memoryLabel, modelLabel, readPlace, SHORTCUTS } from "../src/apps/android/data";
import { TOOL_ICONS } from "../src/apps/android/icons";
import { codecOf, phoneKey, phonePoint, shortcut, shortcutLabel, typed } from "../src/apps/android/keys";
import { deviceLayout, MARGIN, zoomLabel, zoomStep, ZOOMS } from "../src/apps/android/layout";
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

test("Android Studio's shortcuts, and the browser's own stay", () => {
  assert.equal(shortcut({ key: "p", ctrlKey: true }), "power");
  assert.equal(shortcut({ key: "P", metaKey: true }), "power");
  assert.equal(shortcut({ key: "=", ctrlKey: true }), "volumeup");
  assert.equal(shortcut({ key: "-", ctrlKey: true }), "volumedown");
  assert.equal(shortcut({ key: "ArrowLeft", ctrlKey: true }), "rotateLeft");
  assert.equal(shortcut({ key: "ArrowRight", ctrlKey: true }), "rotateRight");
  assert.equal(shortcut({ key: "s", ctrlKey: true }), "screenshot");
  assert.equal(shortcut({ key: "h", ctrlKey: true }), "home");
  assert.equal(shortcut({ key: "Backspace", ctrlKey: true }), "back");
  assert.equal(shortcut({ key: "o", ctrlKey: true }), "overview");
  assert.equal(shortcut({ key: "A", ctrlKey: true, shiftKey: true }), "controls");
  assert.equal(shortcut({ key: "+", ctrlKey: true, shiftKey: true }), "zoomIn");
  for (const key of ["c", "v", "a", "x", "z"]) assert.equal(shortcut({ key, ctrlKey: true }), null, key);
  assert.equal(shortcut({ key: "p" }), null);
  assert.equal(shortcut({ key: "p", ctrlKey: true, altKey: true }), null);
  assert.equal(shortcutLabel("power", false), "Ctrl+P");
  assert.equal(shortcutLabel("controls", true), "⌘⇧A");
  for (const [action] of SHORTCUTS) assert.ok(shortcutLabel(action, false), action);
});

test("the phone fits the window in its frame, and zooms", () => {
  const phone = { width: 720, height: 1600 };
  const fit = deviceLayout({ width: 400, height: 800 }, phone, "fit");
  assert.ok(fit.frame.width <= 400 - 2 * MARGIN + 1 && fit.frame.height <= 800 - 2 * MARGIN + 1, JSON.stringify(fit));
  assert.equal(fit.frame.width, fit.screen.width + 2 * fit.bezel);
  assert.ok(Math.abs(fit.screen.width / fit.screen.height - 0.45) < 0.01);
  const side = deviceLayout({ width: 900, height: 500 }, { width: 1600, height: 720 }, "fit");
  assert.ok(side.screen.width > side.screen.height && side.frame.height <= 500 - 2 * MARGIN + 1);
  const actual = deviceLayout({ width: 400, height: 800 }, phone, 1);
  assert.deepEqual(actual.screen, { width: 720, height: 1600 });
  assert.equal(zoomStep(0.4, 1), 0.5);
  assert.equal(zoomStep(0.5, 1), 0.67);
  assert.equal(zoomStep(0.5, -1), 0.33);
  assert.equal(zoomStep(2, 1), ZOOMS[ZOOMS.length - 1]);
  assert.equal(zoomStep(0.2, -1), ZOOMS[0]);
  assert.equal(zoomLabel("fit", 0.456), "Fit (46%)");
  assert.equal(zoomLabel(1.25, 1.25), "125%");
});

test("a place is a latitude and a longitude", () => {
  assert.deepEqual(readPlace("-6.2088", " 106,8456"), { latitude: -6.2088, longitude: 106.8456 });
  assert.equal(readPlace("91", "0"), null);
  assert.equal(readPlace("", "0"), null);
  assert.equal(readPlace("north", "0"), null);
  assert.ok(TOOL_ICONS.includes("rotateLeft") && TOOL_ICONS.includes("camera"));
});

test("the device panel names its models and memory", () => {
  assert.equal(memoryLabel(2048), "2 GB");
  assert.equal(memoryLabel(3072), "3 GB");
  assert.equal(memoryLabel(1536), "1.5 GB");
  assert.equal(modelLabel({ id: "pixel-9", name: "Pixel 9", width: 1080, height: 2424, density: 420 }), "Pixel 9 — 1080 × 2424, 420 dpi");
});

test("a tablet or a tall phone fits the window", () => {
  for (const phone of [{ width: 2560, height: 1600 }, { width: 1344, height: 2992 }, { width: 2076, height: 2152 }]) {
    const view = { width: 540, height: 880 };
    const fit = deviceLayout(view, phone, "fit");
    assert.ok(fit.frame.width <= view.width - 2 * MARGIN + 1 && fit.frame.height <= view.height - 2 * MARGIN + 1, JSON.stringify(fit));
    assert.ok(Math.abs(fit.screen.width / fit.screen.height - phone.width / phone.height) < 0.01);
  }
});

test("apps dropped on the phone", () => {
  assert.equal(mayBringApps(["text/plain", RAST_FILES]), true);
  assert.equal(mayBringApps(["Files"]), true);
  assert.equal(mayBringApps(["text/plain"]), false);
  assert.deepEqual(pathsOf('["/Downloads/shop.apk","relative.apk",7]'), ["/Downloads/shop.apk"]);
  assert.deepEqual(pathsOf("{"), []);
  assert.deepEqual(["a.APK", "a.apk.zip", "apk"].map(isApk), [true, false, false]);
});

test("the computer's app is uploaded in pieces that a tunnel takes", async () => {
  const asked: string[] = [];
  const parts: number[] = [];
  const api = {
    post: async (path: string, body?: unknown) => {
      asked.push(`${path} ${JSON.stringify(body ?? null)}`);
      if (path.endsWith("mkdir")) throw new Error("it is there");
      return path.endsWith("init") ? { uploadId: "u 1", chunkSize: 64 << 20 } : { path: `${APPS_FOLDER}/shop.apk` };
    },
    uploadRaw: async (path: string, part: Blob, how: { onProgress?: (loaded: number, total: number) => void }) => {
      asked.push(`${path} ${part.size}`);
      how.onProgress?.(part.size, part.size);
    },
  } as unknown as Parameters<typeof putApk>[0];
  const file = new File([new Uint8Array(20 << 20)], "shop.apk");
  assert.equal(await putApk(api, file, (part) => parts.push(part)), "/Android/Apps/shop.apk");
  assert.deepEqual(asked.slice(2), [
    `/api/files/upload/init ${JSON.stringify({ dir: APPS_FOLDER, name: "shop.apk", size: 20 << 20, overwrite: true })}`,
    `/api/files/upload/chunk?uploadId=u%201&offset=0 ${16 << 20}`,
    `/api/files/upload/chunk?uploadId=u%201&offset=${16 << 20} ${4 << 20}`,
    "/api/files/upload/complete?uploadId=u%201 null",
  ]);
  assert.deepEqual(parts, [0.8, 1]);
});
