import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { OFFERED, suggest, Visits, type Suggestion } from "../src/apps/web-browser/suggest";

const NOW = 1_800_000_000_000;
const DAY = 86_400_000;

function store(): Pick<Storage, "getItem" | "setItem" | "removeItem"> & { kept: Map<string, string> } {
  const kept = new Map<string, string>();
  return { kept, getItem: (key) => kept.get(key) ?? null, setItem: (key, value) => void kept.set(key, value), removeItem: (key) => void kept.delete(key) };
}

const nothing = { tabs: [] as Suggestion[], favorites: [], ports: [], visits: [] };

describe("the address bar's suggestions", () => {
  it("fit what is typed, each address once", () => {
    const from = {
      tabs: [{ kind: "tab" as const, title: "RAST on GitHub", url: "https://github.com/Enricko/RAST", tab: "w3" }],
      favorites: [{ title: "GitHub", url: "https://github.com/" }],
      ports: [{ port: 3000, title: "Shop" }],
      visits: [
        { url: "https://github.com/", title: "GitHub", times: 9, at: NOW },
        { url: "https://news.example/github-is-down", title: "News", times: 1, at: NOW - 30 * DAY },
        { url: "https://www.weather.example/", title: "Weather", times: 40, at: NOW },
      ],
    };
    assert.deepEqual(suggest("gith", from, NOW).map((one) => [one.kind, one.url]), [
      ["favorite", "https://github.com/"],
      ["tab", "https://github.com/Enricko/RAST"],
      ["visited", "https://news.example/github-is-down"],
    ]);
    // Several words, in any order; the scheme does not matter.
    assert.deepEqual(suggest("rast github", from, NOW).map((one) => one.tab), ["w3"]);
    assert.equal(suggest("https://www.weather", from, NOW)[0]?.url, "https://www.weather.example/");
    assert.deepEqual(suggest("shop", from, NOW).map((one) => one.url), ["http://localhost:3000/"]);
    assert.deepEqual(suggest("  ", from, NOW), []);
    assert.deepEqual(suggest("nowhere", from, NOW), []);
  });

  it("find titles without their accents, and take typed signs as they are", () => {
    const visits = [{ url: "https://example.com/menu", title: "Café Zürich", times: 1, at: NOW }];
    assert.equal(suggest("cafe zur", { ...nothing, visits }, NOW).length, 1);
    assert.equal(suggest("c++ (", { ...nothing, visits }, NOW).length, 0);
  });

  it("put pages opened often first, and are few", () => {
    const visits = Array.from({ length: 30 }, (_, n) => ({ url: `https://shop${n}.example/`, title: `Shop ${n}`, times: n === 17 ? 20 : 1, at: NOW }));
    const found = suggest("shop", { ...nothing, visits }, NOW);
    assert.equal(found.length, OFFERED);
    assert.equal(found[0]?.url, "https://shop17.example/");
  });
});

describe("the pages visited on this device", () => {
  it("are kept for the next window, the latest first", () => {
    const device = store();
    const visits = new Visits("me", device);
    visits.note("https://a.example/", "a.example", NOW);
    visits.note("https://b.example/", "B", NOW + 1);
    // Its title came later: the same visit.
    visits.note("https://a.example/", "The A page", NOW + 2, false);
    assert.deepEqual(new Visits("me", device).list.map(({ url, title, times }) => [url, title, times]), [
      ["https://a.example/", "The A page", 1],
      ["https://b.example/", "B", 1],
    ]);
    visits.note("https://b.example/", "B", NOW + 3);
    assert.equal(visits.list[0]?.times, 2);
    assert.deepEqual(new Visits("somebody else", device).list, []);
  });

  it("can be forgotten, one or all", () => {
    const device = store();
    const visits = new Visits("me", device);
    visits.note("https://a.example/", "A", NOW);
    visits.note("https://b.example/", "B", NOW);
    visits.forget("https://a.example/");
    assert.deepEqual(visits.list.map((one) => one.url), ["https://b.example/"]);
    visits.forget();
    assert.equal(device.kept.size, 0);
  });

  it("leave out what is broken or not a page", () => {
    const device = store();
    device.setItem("me", JSON.stringify([{ url: "javascript:alert(1)", title: "x", times: 1, at: 1 }, null, 5, { url: "https://ok.example/", title: "Ok", times: 1, at: 1 }]));
    assert.deepEqual(new Visits("me", device).list.map((one) => one.url), ["https://ok.example/"]);
    device.setItem("me", "{broken");
    assert.deepEqual(new Visits("me", device).list, []);
    const full = new Visits("me", { getItem: () => null, setItem: () => { throw new Error("full"); }, removeItem: () => {} });
    full.note("https://a.example/", "A", NOW);
    assert.equal(full.list.length, 1);
    full.note(`https://a.example/${"x".repeat(900)}`, "Long", NOW);
    assert.equal(full.list.length, 1);
  });
});
