import { test } from "node:test";
import assert from "node:assert/strict";
import { endedText, initialState, parseServerMessage, reduce, retryDelay, rastStart, socketUrl, tabLabel, type ServerMessage } from "../src/apps/rastbrowser/session";

const parse = (v: unknown): ServerMessage => {
  const m = parseServerMessage(JSON.stringify(v));
  assert.ok(m, JSON.stringify(v));
  return m;
};

test("the socket lives at the app's path on this page's server", () => {
  assert.equal(socketUrl({ protocol: "https:", host: "rast.example" }), "wss://rast.example/api/browser/ws");
  assert.equal(socketUrl({ protocol: "http:", host: "localhost:8080" }), "ws://localhost:8080/api/browser/ws");
  assert.deepEqual(JSON.parse(rastStart("abc")), { type: "rast.start", csrf: "abc" });
});

test("a start goes from starting to running to ended", () => {
  let s = initialState();
  assert.equal(s.phase, "connecting");
  s = reduce(s, parse({ type: "starting" }));
  assert.equal(s.phase, "starting");
  s = reduce(s, parse({ type: "ready", sessionId: "s3f9a0c41d2b7e655", browser: { name: "Google Chrome", version: "158.0.8127.36" }, width: 1280, height: 720, scale: 1, audio: false }));
  assert.equal(s.phase, "running");
  assert.equal(s.browser, "Google Chrome 158");
  assert.equal(s.sessionId, "s3f9a0c41d2b7e655");
  s = reduce(s, parse({ type: "ended", reason: "exited", detail: "crashed" }));
  assert.equal(s.phase, "ended");
  assert.equal(endedText(s.reason, s.detail), "Chrome stopped unexpectedly.");
});

test("tabs, the front tab and what Back and Forward offer", () => {
  let s = reduce(initialState(), parse({ type: "ready", sessionId: "s1", browser: { name: "Chromium", version: null }, width: 1, height: 1, scale: 1, audio: false }));
  s = reduce(s, parse({ type: "tabs", tabs: [{ id: "A", title: "One", url: "https://one.example/" }, { id: "B", title: "", url: "about:blank" }], active: "B" }));
  assert.equal(s.active, "B");
  assert.equal(s.browser, "Chromium");
  s = reduce(s, parse({ type: "nav", tabId: "B", canGoBack: true, canGoForward: false }));
  assert.equal(s.canGoBack, true);
  // Another tab's answer changes nothing.
  s = reduce(s, parse({ type: "nav", tabId: "A", canGoBack: false, canGoForward: true }));
  assert.equal(s.canGoBack, true);
  assert.equal(s.canGoForward, false);
  // The front tab changes: its buttons wait for its own answer.
  s = reduce(s, parse({ type: "tabs", tabs: s.tabs, active: "A" }));
  assert.equal(s.canGoBack, false);
  // An active id that is not a tab falls back to the first tab.
  s = reduce(s, parse({ type: "tabs", tabs: [{ id: "A", title: "One", url: "" }], active: "Z" }));
  assert.equal(s.active, "A");
  s = reduce(s, parse({ type: "tabs", tabs: [], active: null }));
  assert.equal(s.active, "");
});

test("a refused start is shown with the server's words", () => {
  let s = reduce(initialState(), parse({ type: "starting" }));
  s = reduce(s, parse({ type: "error", code: "not_granted", message: "An administrator allows browser sessions in Control Panel → Hardware." }));
  assert.equal(s.phase, "ended");
  assert.equal(s.reason, "refused");
  assert.match(s.notice, /Control Panel/);
  // An error while the browser runs keeps it running.
  let running = reduce(initialState(), parse({ type: "ready", sessionId: "s1", browser: { name: "Chrome", version: null }, width: 1, height: 1, scale: 1, audio: false }));
  running = reduce(running, parse({ type: "error", code: "bad_address", message: "Try a web address." }));
  assert.equal(running.phase, "running");
  assert.equal(running.noticeCode, "bad_address");
});

test("messages the window does not know are ignored", () => {
  for (const text of ["", "[]", "null", "42", "{", '{"type":"rtc.offer"}', '{"type":7}', "{}"]) {
    assert.equal(parseServerMessage(text), null, text);
  }
  const m = parse({ type: "tabs", tabs: [{ id: 1 }, { id: "A", title: 5, url: null }, null], active: 3 });
  assert.equal(m.type === "tabs" && m.tabs.length, 1);
  assert.equal(m.type === "tabs" && m.active, null);
});

test("tabs are labelled by title, else site", () => {
  assert.equal(tabLabel({ id: "A", title: " Docs ", url: "https://x.example/" }), "Docs");
  assert.equal(tabLabel({ id: "A", title: "", url: "https://docs.example/a/b" }), "docs.example");
  assert.equal(tabLabel({ id: "A", title: "", url: "about:blank" }), "New tab");
  assert.equal(tabLabel({ id: "A", title: "about:blank", url: "about:blank" }), "New tab");
  assert.equal(tabLabel({ id: "A", title: "Draft", url: "about:blank" }), "Draft");
  assert.equal(tabLabel({ id: "A", title: "", url: "" }), "New tab");
});

test("every end has words, and none uses the words the wording rule leaves out", () => {
  const reasons = ["stopped", "idle", "revoked", "ended-by-admin", "access-lost", "device-gone", "server-stopped", "rast-stopped", "refused", "unheard-of"];
  const exits = ["sandbox", "uplink", "display", "crashed", "disk", "disconnected", "missing", ""];
  const texts = [...reasons.map((r) => endedText(r)), ...exits.map((d) => endedText("exited", d))];
  for (const text of texts) {
    assert.ok(text.length > 10);
    assert.doesNotMatch(` ${text.toLowerCase()} `, / no |don't|won't|can't|couldn't/);
  }
  assert.match(endedText("revoked"), /administrator/);
});

test("reconnects wait a little longer each time, up to 10 seconds", () => {
  assert.deepEqual([0, 1, 2, 3, 4, 5, 20].map(retryDelay), [1, 3, 5, 7, 9, 10, 10]);
});
