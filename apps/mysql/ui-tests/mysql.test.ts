import assert from "node:assert/strict";
import test from "node:test";

import { examples, inHome, mysqlVersion, shown } from "../src/apps/mysql/connect";

test("the window says where the server is", () => {
  assert.equal(shown({ on: false, running: false }), "off");
  assert.equal(shown({ on: true, running: true }), "running");
  // Switched on and not running yet: the first start creates the databases.
  assert.equal(shown({ on: true, running: false }), "starting");
  // RAST cannot tell (no Docker): only the switch is known.
  assert.equal(shown({ on: true, running: null }), "unknown");
  assert.equal(shown({ on: false }), "off");
});

test("MySQL's version is the package's without RAST's build number", () => {
  assert.equal(mysqlVersion("8.4.13"), "8.4.13");
  assert.equal(mysqlVersion("8.4.13.2"), "8.4.13");
  assert.equal(mysqlVersion(null), "");
});

test("programs connect through the socket in the home folder", () => {
  const socket = "/home/alice/.local/share/rast-mysql/mysqld.sock";
  const shownExamples = examples(socket, "/home/alice/.local/share/rast-mysql/client.cnf");
  assert.ok(shownExamples.every((example) => example.code.includes("rast-mysql")));
  assert.equal(shownExamples[0].code, "mysql --defaults-file=/home/alice/.local/share/rast-mysql/client.cnf");
  assert.ok(shownExamples.some((example) => example.code.includes(`unix_socket=${socket}`)));
});

test("paths in the home folder are shown as File Station shows them", () => {
  assert.equal(inHome("/home/alice/.local/share/rast-mysql/data", "/home/alice"), "/.local/share/rast-mysql/data");
  assert.equal(inHome("/elsewhere/x", "/home/alice"), "/elsewhere/x");
});
