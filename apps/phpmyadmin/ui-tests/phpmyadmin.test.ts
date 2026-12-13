import assert from "node:assert/strict";
import test from "node:test";

import { afterFailure, afterStart, MYSQL_TRIES, phpMyAdminVersion } from "../src/apps/phpmyadmin/start";

test("a running phpMyAdmin shows below its own prefix only", () => {
  assert.deepEqual(afterStart({ state: "running", url: "/phpmyadmin/" }), { kind: "show", url: "/phpmyadmin/" });
  assert.deepEqual(afterStart({ state: "running" }), { kind: "show", url: "/phpmyadmin/" });
  // Whatever the answer says, the frame shows phpMyAdmin and nothing else.
  assert.deepEqual(afterStart({ state: "running", url: "https://elsewhere.example/" }), { kind: "show", url: "/phpmyadmin/" });
});

test("the window waits while the server prepares phpMyAdmin", () => {
  const next = afterStart({ state: "preparing", message: "Downloading…" });
  assert.equal(next.kind, "wait");
  assert.equal(next.kind === "wait" && next.message, "Downloading…");
});

test("the window waits while MySQL starts for the first time", () => {
  const starting = { installed: true, on: true, running: false };
  assert.equal(afterFailure("MySQL did not start", starting, 1).kind, "wait");
  // Not for ever.
  assert.equal(afterFailure("MySQL did not start", starting, MYSQL_TRIES).kind, "stop");
  // MySQL runs (or RAST cannot tell): the error is the answer.
  assert.equal(afterFailure("refused", { on: true, running: true }, 1).kind, "stop");
  assert.equal(afterFailure("refused", { on: true, running: null }, 1).kind, "stop");
  assert.equal(afterFailure("refused", null, 1).kind, "stop");
});

test("a missing MySQL sends the person to App Center", () => {
  const next = afterFailure("phpMyAdmin needs MySQL; install MySQL from App Center", { installed: false, on: false }, 1);
  assert.deepEqual(next, { kind: "stop", message: "phpMyAdmin needs MySQL; install MySQL from App Center", appCenter: true });
  const other = afterFailure("phpMyAdmin needs MySQL, which this account may not use; ask an administrator", null, 1);
  assert.equal(other.kind === "stop" && other.appCenter, false);
});

test("phpMyAdmin's version is the package's without RAST's build number", () => {
  assert.equal(phpMyAdminVersion("5.2.3"), "5.2.3");
  assert.equal(phpMyAdminVersion("5.2.3.1"), "5.2.3");
  assert.equal(phpMyAdminVersion(undefined), "");
});
