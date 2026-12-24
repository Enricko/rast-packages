import assert from "node:assert/strict";
import { test } from "node:test";
import { addedHeaders, asksFirst, mayAsk, mayRead, preflightAge, type RawHeaders } from "../src/cors";
import { mayFrame } from "../src/framing";
import { isLocalhost, placeOf } from "../src/messages";

const A = "https://a.example";

test("a page reads another site only when that site lets it", () => {
  const says = (...headers: RawHeaders): RawHeaders => headers;
  assert.equal(mayRead(says(), A, false), false);
  assert.equal(mayRead(says(["Access-Control-Allow-Origin", "*"]), A, false), true);
  assert.equal(mayRead(says(["access-control-allow-origin", A]), A, false), true);
  assert.equal(mayRead(says(["access-control-allow-origin", "https://b.example"]), A, false), false);
  assert.equal(mayRead(says(["access-control-allow-origin", "null"]), A, false), false);
  // With the person's cookies it takes more.
  assert.equal(mayRead(says(["access-control-allow-origin", "*"], ["access-control-allow-credentials", "true"]), A, true), false);
  assert.equal(mayRead(says(["access-control-allow-origin", A]), A, true), false);
  assert.equal(mayRead(says(["access-control-allow-origin", A], ["access-control-allow-credentials", "true"]), A, true), true);
  // Said twice is not said.
  assert.equal(mayRead(says(["access-control-allow-origin", A], ["access-control-allow-origin", A]), A, false), false);
});

test("requests that may change something are asked about first", () => {
  assert.equal(asksFirst("GET", [["accept", "*/*"], ["user-agent", "x"], ["sec-ch-ua", "y"]]), false);
  assert.equal(asksFirst("POST", [["content-type", "text/plain;charset=UTF-8"]]), false);
  assert.equal(asksFirst("POST", [["content-type", "application/json"]]), true);
  assert.equal(asksFirst("DELETE", []), true);
  assert.equal(asksFirst("GET", [["x-requested-with", "XMLHttpRequest"]]), true);
  assert.deepEqual(addedHeaders([["X-B", "1"], ["Authorization", "z"], ["x-b", "2"], ["Origin", A]]), ["authorization", "x-b"]);

  const json: RawHeaders = [["content-type", "application/json"], ["authorization", "x"]];
  const answer = (headers: RawHeaders, status = 204) => ({ status, headers: [["access-control-allow-origin", A], ...headers] as RawHeaders });
  assert.equal(mayAsk(answer([["access-control-allow-headers", "content-type, Authorization"]]), A, false, "POST", json), true);
  assert.equal(mayAsk(answer([["access-control-allow-headers", "*"]]), A, false, "POST", json), false);
  assert.equal(mayAsk(answer([["access-control-allow-headers", "content-type,authorization"]], 404), A, false, "POST", json), false);
  assert.equal(mayAsk(answer([]), A, false, "PUT", []), false);
  assert.equal(mayAsk(answer([["access-control-allow-methods", "GET, PUT"]]), A, false, "PUT", []), true);
  assert.equal(mayAsk(answer([["access-control-allow-methods", "*"]]), A, false, "PUT", []), true);
  assert.equal(mayAsk({ status: 200, headers: [["access-control-allow-methods", "PUT"]] }, A, false, "PUT", []), false);
  assert.equal(preflightAge([["access-control-max-age", "600"]]), 600);
  assert.equal(preflightAge([["access-control-max-age", "999999"]]), 7200);
  assert.equal(preflightAge([]), 5);
});

test("a site says who may show it in a frame", () => {
  const page = new URL("https://bank.example/account");
  const from = (origin: string, ...headers: RawHeaders): boolean => mayFrame(headers, page, new URL(origin));
  assert.equal(from("https://evil.example"), true);
  assert.equal(from("https://evil.example", ["X-Frame-Options", "DENY"]), false);
  assert.equal(from("https://bank.example", ["X-Frame-Options", "DENY"]), false);
  assert.equal(from("https://evil.example", ["X-Frame-Options", "SAMEORIGIN"]), false);
  assert.equal(from("https://bank.example", ["X-Frame-Options", "sameorigin"]), true);
  assert.equal(from("https://evil.example", ["X-Frame-Options", "ALLOWALL"]), true);
  const policy = (value: string): [string, string] => ["Content-Security-Policy", value];
  assert.equal(from("https://evil.example", policy("default-src 'self'")), true);
  assert.equal(from("https://evil.example", policy("default-src *; frame-ancestors 'none'")), false);
  assert.equal(from("https://bank.example", policy("frame-ancestors 'self'")), true);
  assert.equal(from("https://evil.example", policy("frame-ancestors 'self'")), false);
  assert.equal(from("https://app.partner.example", policy("frame-ancestors https://*.partner.example")), true);
  assert.equal(from("https://partner.example", policy("frame-ancestors https://*.partner.example")), false);
  assert.equal(from("https://app.partner.example.evil.example", policy("frame-ancestors *.partner.example")), false);
  assert.equal(from("https://partner.example:8443", policy("frame-ancestors https://partner.example")), false);
  assert.equal(from("https://partner.example:8443", policy("frame-ancestors https://partner.example:*")), true);
  assert.equal(from("http://partner.example", policy("frame-ancestors https:")), false);
  // The policy takes the older header's place; two policies must both allow it.
  assert.equal(from("https://partner.example", ["X-Frame-Options", "DENY"], policy("frame-ancestors https://partner.example")), true);
  assert.equal(from("https://partner.example", policy("frame-ancestors *"), policy("frame-ancestors 'self'")), false);
});

test("localhost is told by its name", () => {
  for (const host of ["localhost", "LOCALHOST", "app.localhost", "127.0.0.1", "[::1]"]) assert.equal(isLocalhost(host), true, host);
  for (const host of ["localhost.example.com", "127.0.0.1.nip.io", "127.0.0.2", "10.0.0.1"]) assert.equal(isLocalhost(host), false, host);
  assert.equal(placeOf(new URL("http://localhost:3001/x")), "local");
  assert.equal(placeOf(new URL("https://example.com/")), "web");
});
