import assert from "node:assert/strict";
import test from "node:test";

import { readAsk, readPick } from "../src/apps/vscode/bridge";
import { askText, editorUrl, folderOf, isGone, lineOf, placeOf, rastPath, targetOf, workspacePath, workspaceUrl } from "../src/apps/vscode/paths";
import { decide, fit, MARKER, readMarker, writeMarker, type BrowserState, type Saved } from "../src/apps/vscode/state";

test("the folder to open comes from the window's params", () => {
  assert.equal(placeOf(undefined), "/");
  assert.equal(placeOf({}), "/");
  assert.equal(placeOf({ root: "/site" }), "/site");
  assert.equal(placeOf({ path: "/site/src" }), "/site/src");
  assert.equal(placeOf({ root: "  " }), "/");
  assert.equal(placeOf("x"), "/");
});

test("RAST paths are folders of the home folder in the workspace", () => {
  assert.equal(workspacePath("/home/alice", "/"), "/home/alice");
  assert.equal(workspacePath("/home/alice/", "/site/src/"), "/home/alice/site/src");
  assert.equal(workspacePath("/home/alice", "site//./src"), "/home/alice/site/src");
  // Shared folders and ways out of the home folder are not in it.
  assert.equal(workspacePath("/home/alice", "/shared/team"), null);
  assert.equal(workspacePath("/home/alice", "/server/etc/hosts"), null);
  assert.equal(workspacePath("/home/alice", "/site/../../etc"), null);
  assert.equal(workspacePath("/home/alice", "/a\\b"), null);
});

test("code-server opens the folder from its address", () => {
  assert.equal(editorUrl("/home/alice"), "/code/?folder=%2Fhome%2Falice");
  assert.equal(editorUrl("/home/alice/my site"), "/code/?folder=%2Fhome%2Falice%2Fmy%20site");
});

test("a file to show is told apart from the window's own place", () => {
  assert.equal(targetOf({ path: "/site/a.ts", line: 4 }), "/site/a.ts");
  assert.equal(targetOf({ root: "/site" }), null);
  assert.equal(targetOf(undefined), null);
  assert.equal(lineOf({ path: "/a", line: 4 }), 4);
  assert.equal(lineOf({ path: "/a", line: 0 }), undefined);
  assert.equal(lineOf({ path: "/a", line: "4" }), undefined);
  assert.equal(folderOf("/site/a.ts"), "/site");
  assert.equal(folderOf("/a.ts"), "/");
});

test("workspace paths are RAST paths inside the home folder only", () => {
  assert.equal(rastPath("/home/alice", "/home/alice/site/a.ts"), "/site/a.ts");
  assert.equal(rastPath("/home/alice", "/home/alice"), "/");
  assert.equal(rastPath("/home/alice", "/home/alicia/a.ts"), null);
  assert.equal(rastPath("/home/alice", "/tmp/a.ts"), null);
});

test("Ask RAST AI names the file, or quotes the selection", () => {
  const file = { path: "/home/alice/site/a.ts", folder: false };
  const ask = (more: object) => askText("/home/alice", { files: [file], language: "typescript", unsaved: false, ...more });
  assert.equal(ask({}), "About my file /site/a.ts: ");
  assert.equal(ask({ unsaved: true }), "About my file /site/a.ts (with changes I have not saved yet): ");
  assert.equal(ask({ files: [{ path: "/home/alice/site", folder: true }] }), "About my folder /site: ");
  assert.equal(ask({ files: [file, { ...file, path: "/home/alice/b.ts" }] }), "About these:\n- /site/a.ts\n- /b.ts\n\n");
  assert.equal(ask({ files: [{ path: "/tmp/x.log", folder: false }] }), "About my file x.log (outside my RAST files): ");
  assert.equal(ask({ files: [] }), "");
  assert.equal(
    ask({ selection: { text: "let a = 1;\n", from: 3, to: 3, cut: false } }),
    "About line 3 of my file /site/a.ts:\n```typescript\nlet a = 1;\n```\n\n",
  );
  // Backticks in the text get a longer fence; a long one says it was cut.
  assert.equal(
    ask({ language: "plaintext", selection: { text: "```x", from: 1, to: 2, cut: true } }),
    "About lines 1–2 of my file /site/a.ts:\n````\n```x\n…\n````\n\n",
  );
});

test("only well-formed questions are taken from the channel", () => {
  assert.equal(readAsk(null), null);
  assert.equal(readAsk({ to: "code", type: "ask" }), null);
  assert.deepEqual(readAsk({ to: "window", type: "ask", files: [{ path: 1 }, { path: "/a" }], selection: { text: 1 } }), {
    files: [{ path: "/a", folder: false }],
    language: "",
    unsaved: false,
  });
});

test("shared folders VS Code shows are at the same path as in RAST", () => {
  const shared = ["Team files", "Docs"];
  assert.equal(workspacePath("/home/alice", "/shared/Team files/plan.md", shared), "/shared/Team files/plan.md");
  assert.equal(workspacePath("/home/alice", "/shared/Docs", shared), "/shared/Docs");
  // Not mounted, not a shared folder, leaving it: not in the workspace.
  assert.equal(workspacePath("/home/alice", "/shared/Secret/a", shared), null);
  assert.equal(workspacePath("/home/alice", "/shared", shared), null);
  assert.equal(workspacePath("/home/alice", "/shared/Docs/../Secret", shared), null);
  assert.equal(rastPath("/home/alice", "/shared/Docs/a.ts", shared), "/shared/Docs/a.ts");
  assert.equal(rastPath("/home/alice", "/shared/Docs", shared), "/shared/Docs");
  assert.equal(rastPath("/home/alice", "/shared/Docsx/a.ts", shared), null);
  assert.equal(rastPath("/home/alice", "/shared/Secret/a.ts", shared), null);
  assert.equal(workspaceUrl("/rast/RAST.code-workspace"), "/code/?workspace=%2Frast%2FRAST.code-workspace");
  const about = { files: [{ path: "/shared/Docs/a.ts", folder: false }], language: "typescript", unsaved: false };
  assert.equal(askText("/home/alice", about, shared), "About my file /shared/Docs/a.ts: ");
});

test("only well-formed requests open the file dialog", () => {
  assert.equal(readPick({ to: "code", type: "pick", id: "1", kind: "folder" }), null);
  assert.equal(readPick({ to: "window", type: "pick", id: "1", kind: "delete" }), null);
  assert.equal(readPick({ to: "window", type: "pick", kind: "folder" }), null);
  assert.deepEqual(readPick({ to: "window", type: "pick", id: "1", kind: "save", name: "a.txt", folder: 3, extra: 1 }), { id: "1", kind: "save", name: "a.txt" });
});

test("VS Code's browser state follows the account, not the browser", () => {
  const state: BrowserState = { version: 1, databases: { "vscode-web-state-db-global": { a: "1" } }, local: {} };
  const saved = (account: number, updatedAt: number | null, has = true): Saved => ({
    account,
    state: has ? state : null,
    updatedAt,
  });
  // The first time with RAST keeping it: the browser's state becomes the account's.
  assert.equal(decide(null, saved(1, null, false)), "keep");
  // Saved from another browser or device, or this one holds another account's.
  assert.equal(decide(null, saved(1, 5)), "restore");
  assert.equal(decide({ account: 2, updatedAt: 9 }, saved(1, 5)), "restore");
  assert.equal(decide({ account: 1, updatedAt: 4 }, saved(1, 5)), "restore");
  // This browser's own, as new as RAST's.
  assert.equal(decide({ account: 1, updatedAt: 5 }, saved(1, 5)), "keep");
  // Another account's, and nothing saved for this one: VS Code starts clean.
  assert.equal(decide({ account: 2, updatedAt: 9 }, saved(1, null, false)), "clear");
  assert.equal(decide({ account: 1, updatedAt: 9 }, saved(1, null, false)), "keep");
});

test("the account's own databases stay when the state is too large", () => {
  const big = (n: number): Record<string, string> => ({ k: "x".repeat(n) });
  const state: BrowserState = {
    version: 1,
    databases: {
      "vscode-web-state-db-global": big(100),
      "vscode-web-state-db-global-shared": big(10),
      "vscode-web-state-db--a": big(500),
      "vscode-web-state-db--b": big(50),
    },
    local: { userDataProfiles: "[]" },
  };
  assert.deepEqual(fit(state, 10_000), state);
  const kept = fit(state, 400);
  assert.deepEqual(Object.keys(kept.databases).sort(), [
    "vscode-web-state-db--b",
    "vscode-web-state-db-global",
    "vscode-web-state-db-global-shared",
  ]);
  assert.deepEqual(kept.local, state.local);
});

test("the browser remembers whose VS Code state it holds", () => {
  const items = new Map<string, string>();
  const storage = {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, value),
    removeItem: (key: string) => void items.delete(key),
  } as unknown as Storage;
  assert.equal(readMarker(storage), null);
  writeMarker(storage, { account: 3, updatedAt: 42 });
  assert.deepEqual(readMarker(storage), { account: 3, updatedAt: 42 });
  items.set(MARKER, "{not json");
  assert.equal(readMarker(storage), null);
  items.set(MARKER, JSON.stringify({ account: "3" }));
  assert.equal(readMarker(storage), null);
});

test("RAST's page in place of VS Code is known", () => {
  assert.equal(isGone("VS Code is not running"), true);
  assert.equal(isGone("VS Code did not answer"), true);
  assert.equal(isGone("is not running.md - admin - VS Code"), false);
  assert.equal(isGone(null), false);
});
