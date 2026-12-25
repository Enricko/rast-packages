import assert from "node:assert/strict";
import { test } from "node:test";
import { mayCover, SiteJar, type JarChange } from "../src/cookies";

const at = (url: string): URL => new URL(url);

test("a site sets cookies for itself and its own names alone", () => {
  assert.equal(mayCover("shop.example.com", "example.com"), true);
  assert.equal(mayCover("shop.example.com", "shop.example.com"), true);
  for (const [host, domain] of [
    ["evil.com", "bank.com"],
    ["evilbank.com", "bank.com"],
    ["shop.example.com", "com"],
    ["shop.example.co.uk", "co.uk"],
    ["me.github.io", "github.io"],
    ["example.com", "shop.example.com"],
    ["10.0.0.1", "0.0.1"],
    ["app.localhost", "localhost"],
  ]) {
    assert.equal(mayCover(host, domain), false, `${host} for ${domain}`);
  }
  const jar = new SiteJar();
  jar.setCookies("sid=evil; Domain=bank.com; Path=/", at("https://evil.com/"));
  jar.setCookies("all=1; domain=.com", at("https://evil.com/"));
  assert.equal(jar.getCookies(at("https://bank.com/"), false), "");
  jar.setCookies("sid=1; Domain=.bank.com; Path=/", at("https://www.bank.com/"));
  assert.equal(jar.getCookies(at("https://bank.com/"), false), "sid=1");
  assert.equal(jar.getCookies(at("https://evil.com/"), false), "");
});

test("a page gets the cookies of its own site that scripts may read", () => {
  const jar = new SiteJar();
  jar.setCookies("session=secret; HttpOnly; Path=/", at("https://a.example/"));
  jar.setCookies("theme=dark; Path=/", at("https://a.example/"));
  jar.setCookies("wide=1; Domain=example.com; Path=/", at("https://www.example.com/"));
  jar.setCookies("other=1; Path=/", at("https://b.example/"));
  const names = (host: string): string[] =>
    Object.values(JSON.parse(jar.forPage(host)) as Record<string, { name: string }>).map(({ name }) => name).sort();
  assert.deepEqual(names("a.example"), ["theme"]);
  assert.deepEqual(names("b.example"), ["other"]);
  assert.deepEqual(names("shop.example.com"), ["wide"]);
  assert.deepEqual(names("c.example"), []);
  assert.ok(!jar.forPage("a.example").includes("secret"));
  // The site's own requests carry it all the same.
  assert.equal(jar.getCookies(at("https://a.example/"), false), "session=secret; theme=dark");
});

test("a page's script leaves the cookies kept from it alone", () => {
  const jar = new SiteJar();
  const url = at("https://a.example/");
  jar.setCookies("session=secret; HttpOnly; Path=/", url);
  jar.setFromPage("session=mine; Path=/", url);
  jar.setFromPage("hidden=1; HttpOnly", url);
  jar.setFromPage("seen=1; Path=/", url);
  assert.equal(jar.getCookies(url, false), "session=secret; seen=1");
});

test("other windows follow every change", () => {
  const jar = new SiteJar();
  const other = new SiteJar();
  const changes: JarChange[] = [];
  jar.onChange = (change) => {
    changes.push(change);
    other.apply(structuredClone(change));
  };
  const url = at("https://a.example/");
  jar.setCookies("a=1; Path=/", url);
  jar.setCookies("b=2; Path=/", url);
  jar.setCookies("a=3; Path=/", url);
  assert.equal(other.getCookies(url, false), jar.getCookies(url, false));
  jar.setCookies("a=; Path=/; Max-Age=0", url);
  assert.equal(other.getCookies(url, false), "b=2");
  assert.deepEqual(changes.map(({ cookie }) => cookie?.value ?? null), ["1", "2", "3", null]);
});

test("one site cannot fill the jar", () => {
  const jar = new SiteJar();
  const url = at("https://a.example/");
  for (let n = 0; n < 400; n++) jar.setCookies(`c${n}=1; Path=/`, url);
  assert.equal(jar.getCookies(url, false).split("; ").length, 180);
  assert.ok(jar.getCookies(url, false).includes("c399=1"));
});
