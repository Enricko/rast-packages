import { test } from "node:test";
import assert from "node:assert/strict";
import { addressFor, modifierBits, pageName, search, sizeText, typedText, wheelPixels } from "../src/apps/rastweb/address";

test("the address bar opens addresses or searches without JavaScript", () => {
  assert.equal(addressFor("en.wikipedia.org/wiki/Rust", "bing"), "https://en.wikipedia.org/wiki/Rust");
  assert.equal(addressFor("http://example.com", "bing"), "http://example.com");
  assert.equal(addressFor("nvidia stock", "bing"), "https://www.bing.com/search?q=nvidia%20stock");
  assert.equal(addressFor("rust lang", "duckduckgo"), "https://html.duckduckgo.com/html/?q=rust%20lang");
  assert.equal(addressFor("localhost:8080", "bing"), "https://localhost:8080");
  assert.equal(addressFor("   ", "bing"), null);
  assert.equal(search("nope").id, "bing");
});

test("pages are named by their title, else their site", () => {
  assert.equal(pageName("  Rust ", "https://rust-lang.org/"), "Rust");
  assert.equal(pageName("", "https://rust-lang.org/learn"), "rust-lang.org");
  assert.equal(pageName("", ""), "");
});

test("keys and wheels reach the engine as the DOM names them", () => {
  const base = { altKey: false, ctrlKey: false, metaKey: false, shiftKey: false };
  assert.equal(modifierBits({ ...base, ctrlKey: true, shiftKey: true }, false), 10);
  assert.equal(modifierBits({ ...base, metaKey: true }, true), 2);
  assert.equal(typedText({ key: "a", altKey: false, ctrlKey: false, metaKey: false }, false), "a");
  assert.equal(typedText({ key: "a", altKey: false, ctrlKey: true, metaKey: false }, false), undefined);
  assert.equal(typedText({ key: "Enter", altKey: false, ctrlKey: false, metaKey: false }, false), undefined);
  assert.equal(wheelPixels(3, 1, 600), 120);
  assert.equal(sizeText(2_516_582), "2.4 MB");
});
