import { test } from "node:test";
import assert from "node:assert/strict";
import { CLIPBOARD_MESSAGE_MAX, createClipboardWriter, pasteMessage, WAIT_MS } from "../src/apps/rastbrowser/clipboard";
import { parseServerMessage } from "../src/apps/rastbrowser/session";
import { isPaste } from "../src/apps/rastbrowser/video";

const key = (code: string, mods: Partial<{ shiftKey: boolean; ctrlKey: boolean; altKey: boolean; metaKey: boolean }> = {}) => ({
  code,
  key: "",
  shiftKey: false,
  ctrlKey: false,
  altKey: false,
  metaKey: false,
  ...mods,
});

test("the paste shortcut is Cmd+V on a Mac and Ctrl+V or Shift+Insert elsewhere", () => {
  assert.equal(isPaste(key("KeyV", { metaKey: true }), true), true);
  assert.equal(isPaste(key("KeyV", { metaKey: true, shiftKey: true }), true), true);
  assert.equal(isPaste(key("KeyV", { ctrlKey: true }), true), false, "Ctrl+V on a Mac is the page's own key");
  assert.equal(isPaste(key("KeyV", { ctrlKey: true }), false), true);
  assert.equal(isPaste(key("Insert", { shiftKey: true }), false), true);
  assert.equal(isPaste(key("Insert", { shiftKey: true }), true), false);
  assert.equal(isPaste(key("KeyV", { metaKey: true, altKey: true }), true), false);
  assert.equal(isPaste(key("KeyV"), false), false);
  assert.equal(isPaste(key("KeyC", { ctrlKey: true }), false), false);
});

test("a paste fits RAST's socket or is refused", () => {
  assert.deepEqual(pasteMessage("hé"), { type: "clipboard", text: "hé", paste: true });
  assert.equal(pasteMessage(""), null);
  assert.ok(pasteMessage("a".repeat(CLIPBOARD_MESSAGE_MAX - 100)));
  assert.equal(pasteMessage("a".repeat(CLIPBOARD_MESSAGE_MAX)), null);
  // Escaped characters count as sent: control characters take six bytes.
  assert.equal(pasteMessage("\u0001".repeat(CLIPBOARD_MESSAGE_MAX / 5)), null);
});

test("the page's text is written at once only after a recent gesture, else on the next", async () => {
  const written: string[] = [];
  let allow = true;
  let recent = false;
  const settle = async () => {
    for (let i = 0; i < 4; i++) await Promise.resolve();
  };
  const writer = createClipboardWriter(
    async (text) => {
      if (!allow) throw new Error("refused");
      written.push(text);
    },
    () => recent,
  );
  // No gesture lately: it waits for the next one.
  writer.write("first");
  await settle();
  assert.deepEqual(written, []);
  writer.gesture();
  await settle();
  assert.deepEqual(written, ["first"]);
  writer.gesture();
  await settle();
  assert.deepEqual(written, ["first"], "written once");
  // Right after a gesture: at once.
  recent = true;
  writer.write("second");
  await settle();
  assert.deepEqual(written, ["first", "second"]);
  // Refused: kept for the next gesture.
  allow = false;
  writer.write("third");
  await settle();
  allow = true;
  writer.gesture();
  await settle();
  assert.deepEqual(written, ["first", "second", "third"]);
  // A prompt that never settles leaves it waiting too.
  const asked: string[] = [];
  const stuck = createClipboardWriter(
    (text) => {
      asked.push(text);
      return new Promise<void>(() => undefined);
    },
    () => true,
  );
  stuck.write("held");
  stuck.gesture();
  assert.deepEqual(asked, ["held", "held"]);
  createClipboardWriter(null, () => true).write("nowhere");
});

test("a text that waits over a minute is dropped", async () => {
  const written: string[] = [];
  let clock = 0;
  const writer = createClipboardWriter(
    async (text) => {
      written.push(text);
    },
    () => false,
    () => clock,
  );
  writer.write("old");
  clock = WAIT_MS + 1;
  writer.gesture();
  await Promise.resolve();
  assert.deepEqual(written, []);
  writer.gesture();
  writer.write("new");
  clock += WAIT_MS - 1;
  writer.gesture();
  await Promise.resolve();
  assert.deepEqual(written, ["new"]);
});

test("the server's clipboard message is text of a bounded length", () => {
  assert.deepEqual(parseServerMessage(JSON.stringify({ type: "clipboard", text: "x" })), { type: "clipboard", text: "x" });
  assert.equal(parseServerMessage(JSON.stringify({ type: "clipboard", text: "" })), null);
  assert.equal(parseServerMessage(JSON.stringify({ type: "clipboard", text: 5 })), null);
  assert.equal(parseServerMessage(JSON.stringify({ type: "clipboard", text: "a".repeat(1024 * 1024 + 1) })), null);
});
