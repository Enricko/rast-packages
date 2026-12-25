import assert from "node:assert/strict";
import { test } from "node:test";
import { refreshes } from "../src/moving";

test("a Refresh header is read as browsers do", () => {
  const base = new URL("https://site.test/dir/page?x=1");
  const read = (said: string): [number, string | null] | null => {
    const found = refreshes(said, base);
    return found && [found.seconds, found.url?.href ?? null];
  };
  assert.deepEqual(read("5"), [5, null]);
  assert.deepEqual(read(" 3.7 "), [3, null]);
  assert.deepEqual(read(".5;url=next"), [0, "https://site.test/dir/next"]);
  assert.deepEqual(read("0;url=/next?a=b;c"), [0, "https://site.test/next?a=b;c"]);
  assert.deepEqual(read("2; URL = 'https://other.test/a b' and more"), [2, "https://other.test/a%20b"]);
  assert.deepEqual(read('1, "there"'), [1, "https://site.test/dir/there"]);
  assert.deepEqual(read("1 there"), [1, "https://site.test/dir/there"]);
  assert.deepEqual(read("4;url="), [4, null]);
  for (const nothing of ["", "soon", "url=/x", "5x;url=/x", "0;url=javascript:alert(1)", "0;url=data:text/html,x", "0;url=http://"]) {
    assert.equal(read(nothing), null, nothing);
  }
});
