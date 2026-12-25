import assert from "node:assert/strict";
import { test } from "node:test";
import { storageFor } from "../src/walls";

/** A browser's storage, as far as the wall uses it. */
function real(): Storage {
  const all = new Map<string, string>();
  const methods = {
    getItem: (key: string) => all.get(key) ?? null,
    setItem: (key: string, value: string) => void all.set(key, String(value)),
    removeItem: (key: string) => void all.delete(key),
    clear: () => all.clear(),
  };
  return new Proxy({} as Storage, {
    get: (_target, name) => (methods as Record<PropertyKey, unknown>)[name],
    ownKeys: () => [...all.keys()],
    getOwnPropertyDescriptor: (_target, name) =>
      all.has(String(name)) ? { value: all.get(String(name)), enumerable: true, configurable: true } : undefined,
  });
}

test("each site has a storage of its own", () => {
  const store = real();
  const bank = storageFor(store, () => "bank.com@");
  const evil = storageFor(store, () => "bank.co@");
  bank.setItem("token", "secret");
  (bank as unknown as Record<string, string>).theme = "dark";
  assert.equal(bank.length, 2);
  assert.deepEqual(Object.keys(bank), ["token", "theme"]);
  assert.equal(bank.key(0), "token");
  assert.equal(bank.key(5), null);
  assert.equal(bank.theme, "dark");
  assert.equal("token" in bank, true);
  assert.equal(bank.missing, undefined);
  assert.equal(bank.getItem("missing"), null);
  // The other site's name begins the same.
  assert.equal(evil.length, 0);
  assert.equal(evil.key(0), null);
  assert.deepEqual(Object.keys(evil), []);
  evil.setItem("token", "own");
  evil.clear();
  assert.equal(evil.getItem("token"), null);
  assert.equal(bank.getItem("token"), "secret");
  delete (bank as unknown as Record<string, string>).theme;
  assert.equal(bank.length, 1);
});
