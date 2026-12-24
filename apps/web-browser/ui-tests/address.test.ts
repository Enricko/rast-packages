import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { destination, nameOf, shown } from "../src/apps/web-browser/address";

describe("the address bar", () => {
  it("opens what is an address", () => {
    const cases: [string, string][] = [
      ["youtube.com", "https://youtube.com/"],
      [" https://example.com/a?b=c#d ", "https://example.com/a?b=c#d"],
      ["HTTP://Example.com", "http://example.com/"],
      ["sub.example.co.id/path/x", "https://sub.example.co.id/path/x"],
      ["example.com:8443/x", "https://example.com:8443/x"],
      ["bücher.example", "https://xn--bcher-kva.example/"],
      ["localhost", "http://localhost/"],
      ["localhost:3001", "http://localhost:3001/"],
      ["localhost:3001/admin?x=1", "http://localhost:3001/admin?x=1"],
      ["app.localhost:8000", "http://app.localhost:8000/"],
      ["127.0.0.1:5173", "http://127.0.0.1:5173/"],
      ["[::1]:5173/a", "http://[::1]:5173/a"],
      [":3001", "http://localhost:3001/"],
      [":3001/docs", "http://localhost:3001/docs"],
      ["192.168.1.1", "http://192.168.1.1/"],
      ["myserver:8080", "http://myserver:8080/"],
    ];
    for (const [typed, url] of cases) assert.equal(destination(typed, "bing"), url);
  });

  it("searches for everything else", () => {
    const search = (text: string): string => `https://www.google.com/search?q=${encodeURIComponent(text)}`;
    for (const text of ["cuaca jakarta", "rust", "what is example.com", "javascript:alert(1)", "file:///etc/passwd", "1.5", "a..b", "3001", "me@example.com", "https://user:pass@example.com/", ":99999", "https://"]) {
      assert.equal(destination(text, "google"), search(text));
    }
    assert.equal(destination("a&b", "bing"), "https://www.bing.com/search?q=a%26b");
  });

  it("shows addresses the short way", () => {
    assert.equal(shown("https://www.youtube.com/"), "youtube.com");
    assert.equal(shown("https://example.com/a%20b?q=%C3%BC"), "example.com/a%20b?q=ü");
    assert.equal(shown("http://example.com/"), "http://example.com");
    assert.equal(shown("http://localhost:3001/x"), "localhost:3001/x");
    assert.equal(nameOf("https://www.example.com/x"), "example.com");
  });
});
