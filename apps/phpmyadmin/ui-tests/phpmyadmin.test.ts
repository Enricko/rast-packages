import assert from "node:assert/strict";
import test from "node:test";

import { afterFailure, afterStart, asked, choices, isGone, MYSQL_TRIES, pageBefore, pageOf, phpMyAdminVersion, pickServer, type Server } from "../src/apps/phpmyadmin/start";

const own: Server = { id: "account", name: "Your own MySQL" };
const shared: Server = { id: "server", name: "This server's MySQL", version: "8.4.13.1" };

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

test("the window opens the server asked for, else the last one, else the first", () => {
  assert.equal(pickServer([own, shared], undefined, null), "account");
  assert.equal(pickServer([own, shared], undefined, "server"), "server");
  assert.equal(pickServer([own, shared], "account", "server"), "account");
  // The one shown last is no longer on offer.
  assert.equal(pickServer([own], undefined, "server"), "account");
  assert.equal(pickServer([shared], undefined, null), "server");
  // Asked for and not there: RAST says why, no other one opens instead.
  assert.equal(pickServer([own], "server", null), "server");
  assert.equal(pickServer([], undefined, "server"), null);
  // RAST before 0.13.5: it opens the account's own by itself.
  assert.equal(pickServer(undefined, "server", "server"), null);
});

test("the switch offers the servers there are, and the one being opened", () => {
  assert.deepEqual(choices([own, shared], "server"), [own, shared]);
  assert.deepEqual(choices([own], "account"), [own]);
  assert.deepEqual(choices([own], "server").map((one) => one.id), ["account", "server"]);
  assert.deepEqual(choices(undefined, null), []);
});

test("another app may ask for a database on one of the servers", () => {
  assert.deepEqual(asked({ server: "server", database: "shop" }), { server: "server", database: "shop" });
  assert.deepEqual(asked({ server: "elsewhere", database: 7 }), {});
  assert.deepEqual(asked(null), {});
  assert.deepEqual(asked("server"), {});
  const url = "/phpmyadmin/index.php?server=2";
  assert.equal(pageOf(url, undefined), url);
  const page = new URL(pageOf(url, "a b&server=1"), "http://nas.local");
  assert.equal(page.pathname, "/phpmyadmin/index.php");
  assert.deepEqual([...page.searchParams], [["server", "2"], ["route", "/database/structure"], ["db", "a b&server=1"]]);
  const next = afterStart({ state: "running", url }, "shop");
  assert.equal(next.kind === "show" && next.url, "/phpmyadmin/index.php?server=2&route=%2Fdatabase%2Fstructure&db=shop");
});

test("phpMyAdmin's version is the package's without RAST's build number", () => {
  assert.equal(phpMyAdminVersion("5.2.3"), "5.2.3");
  assert.equal(phpMyAdminVersion("5.2.3.1"), "5.2.3");
  assert.equal(phpMyAdminVersion(undefined), "");
});

test("RAST's page in place of phpMyAdmin is known, and the page before it", () => {
  assert.equal(isGone("phpMyAdmin is not running"), true);
  assert.equal(isGone("phpMyAdmin did not answer"), true);
  assert.equal(isGone("localhost / shop | phpMyAdmin 5.2.3"), false);
  assert.equal(isGone(undefined), false);
  assert.equal(pageBefore("/phpmyadmin/index.php", "?route=/sql&db=shop"), "/phpmyadmin/index.php?route=/sql&db=shop");
  assert.equal(pageBefore("/login", ""), null);
});
