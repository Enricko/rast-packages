import assert from "node:assert/strict";
import test from "node:test";

import { editorUrl, placeOf, workspacePath } from "../src/apps/vscode/paths";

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
  assert.equal(workspacePath("/home/alice", "/site/../../etc"), null);
  assert.equal(workspacePath("/home/alice", "/a\\b"), null);
});

test("code-server opens the folder from its address", () => {
  assert.equal(editorUrl("/home/alice"), "/code/?folder=%2Fhome%2Falice");
  assert.equal(editorUrl("/home/alice/my site"), "/code/?folder=%2Fhome%2Falice%2Fmy%20site");
});
