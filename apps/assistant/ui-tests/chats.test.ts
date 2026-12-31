// RAST AI 2 without a browser: where a chat works, the workspace it opens on,
// and what it takes from the VS Code inside.
import { test } from "node:test";
import assert from "node:assert/strict";
import { address, CHATS, insidePath, inView, maySaveSkill, placeOf, readState, SKILL, workspaceName, workspaceText } from "../src/apps/assistant/chats";

test("a place is read with care", () => {
  assert.deepEqual(placeOf(undefined), { chat: "claude", folder: "/RAST AI" });
  assert.deepEqual(placeOf({ chat: "codex", folder: "/work", other: 1 }), { chat: "codex", folder: "/work" });
  assert.deepEqual(placeOf({ chat: "x", folder: "work" }), { chat: "claude", folder: "/RAST AI" });
});

test("folders are named as VS Code has them", () => {
  assert.equal(insidePath("/home/ann", "/"), "/home/ann");
  assert.equal(insidePath("/home/ann", "/work/a"), "/home/ann/work/a");
  assert.equal(insidePath("/home/ann", "/shared/team"), "/shared/team");
  assert.equal(insidePath("/home/ann", "/sharedx"), "/home/ann/sharedx");
});

test("each chat and folder has a workspace of its own", () => {
  const base = placeOf({ chat: "claude", folder: "/work" });
  const names = [base, { ...base, folder: "/work2" }, { ...base, chat: "codex" as const }].map(workspaceName);
  assert.equal(new Set(names).size, 3);
  assert.match(names[0]!, /^claude-[0-9a-f]{8}\.code-workspace$/);
  assert.equal(address(base, "/home/ann"), `/code/?workspace=${encodeURIComponent(`/home/ann/.local/share/rast-ai/${names[0]}`)}`);
});

test("the workspace shows one chat and nothing around it", () => {
  const { folders, settings } = JSON.parse(workspaceText(placeOf({ folder: "/work" }), "/home/ann", true));
  assert.deepEqual(folders, [{ path: "/home/ann/work" }]);
  assert.equal(settings["rast.chat"], "claude");
  assert.equal(settings["workbench.colorTheme"], "Default Dark Modern");
  // What belongs to the person or the extension's maker is not set here.
  assert.deepEqual(Object.keys(settings).filter((key) => /login|permission|environment|wrapper|executable/i.test(key)), []);
});

test("a window hears its own chat only", () => {
  const heard = { to: "window", place: "/a", state: "missing" };
  assert.deepEqual(readState(heard, "/a"), { state: "missing", error: "" });
  for (const other of [null, "x", { ...heard, place: "/b" }, { ...heard, to: "chat" }, { ...heard, state: "constructor" }]) assert.equal(readState(other, "/a"), null);
});

test("VS Code's own question about the folder is seen", () => {
  assert.deepEqual((["starting", "trust", "missing", "installing", "open", "failed", undefined] as const).map(inView), [false, true, false, false, true, false, false]);
  assert.deepEqual(readState({ to: "window", place: "/a", state: "trust" }, "/a"), { state: "trust", error: "" });
});

test("the skill is short, and a person's own is left alone", () => {
  assert.ok(SKILL.length < 1700, `${SKILL.length}`);
  assert.match(SKILL, /^---\nname: rast\ndescription: .+\n---\n/);
  assert.equal(maySaveSkill(null), true);
  assert.equal(maySaveSkill(SKILL), false);
  assert.equal(maySaveSkill(SKILL.replace("short tables", "tables")), true);
  assert.equal(maySaveSkill("---\nname: rast\ndescription: mine\n---\n"), false);
  assert.deepEqual(CHATS.map((chat) => chat.id), ["claude", "codex"]);
});
