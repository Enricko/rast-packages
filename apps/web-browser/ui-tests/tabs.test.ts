import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { Place, TabState, ToPage } from "../src/apps/web-browser/messages";
import { delay, mark, unmark } from "../src/apps/web-browser/relay";
import { Tabs } from "../src/apps/web-browser/tabs";

const WEB = "https://example.com/";
const LOCAL = "http://localhost:3001/";

function start(letLocal = true) {
  const people = { here: true };
  const said: string[] = [];
  const asked: string[] = [];
  const tabs = new Tabs({
    tell: (place: Place, message: ToPage) => {
      const { do: what, ...rest } = message;
      said.push([place, what, ...Object.values(rest)].join(" "));
    },
    changed: () => {},
    letLocal: async (from, url) => {
      asked.push(`${from} ${url}`);
      return letLocal;
    },
    here: () => people.here,
  });
  const state = (place: Place, tab: string, more: Partial<TabState>): Promise<void> =>
    tabs.heard(place, { is: "tab", tab, state: { url: "", title: "", icon: null, loading: false, back: false, forward: false, ...more } });
  /** What was said since the last look. */
  const news = (): string[] => said.splice(0);
  const view = () => tabs.view(tabs.front!);
  return { tabs, state, news, asked, view, people };
}

describe("the window's tabs", () => {
  it("open at the start page, and lead to a website", async () => {
    const { tabs, news, state, view } = start();
    tabs.restore(undefined);
    assert.equal(view().url, "");
    assert.equal(view().title, "New tab");
    tabs.go(tabs.front!, WEB);
    assert.deepEqual(news(), [`web open w1.2 ${WEB}`, "web show w1.2"]);
    assert.equal(view().loading, true);
    await state("web", "w1.2", { url: WEB, title: "Example", back: true });
    assert.deepEqual(view(), { id: "w1", url: WEB, place: "web", title: "Example", icon: null, loading: false, back: true, forward: false });
    tabs.back(tabs.front!);
    assert.deepEqual(news(), ["web back w1.2"]);
  });

  it("come back at their place after they were closed", async () => {
    const { tabs, news, state, view } = start();
    tabs.restore({ tabs: [["https://a.example/", "A"], ["https://b.example/", "B"], ["https://c.example/", "C"]], active: 1 });
    news();
    tabs.close(tabs.list[1]!.id);
    tabs.close(tabs.list[0]!.id);
    assert.deepEqual(tabs.closed.map(({ title }) => title), ["b.example", "A"], "the one in front was loading");
    tabs.reopen();
    assert.equal(view().url, "https://a.example/");
    tabs.reopen();
    assert.deepEqual(tabs.list.map((tab) => tabs.view(tab).url), ["https://a.example/", "https://b.example/", "https://c.example/"]);
    assert.equal(view().url, "https://b.example/");
    tabs.reopen();
    assert.equal(tabs.list.length, 3, "nothing is left to open again");
    // The last tab of a window: the empty one that took its place goes.
    for (const tab of [...tabs.list]) tabs.close(tab.id);
    assert.equal(tabs.list.length, 1);
    tabs.reopen();
    assert.equal(tabs.list.length, 1);
    assert.equal(view().url, "https://c.example/");
    // An empty tab, and a window that a website closed itself, are not kept.
    tabs.closed = [];
    tabs.open(null);
    tabs.close(tabs.active);
    assert.equal(tabs.closed.length, 0);
    void state;
  });

  it("take links from elsewhere in RAST", () => {
    const { tabs, news, view, people } = start();
    tabs.restore(undefined);
    // The empty tab in front takes the first one, the next gets its own.
    tabs.visit(WEB);
    assert.deepEqual(news(), [`web open w1.2 ${WEB}`, "web show w1.2"]);
    tabs.visit(LOCAL);
    assert.deepEqual(news(), [`local open w3.4 ${LOCAL}`, "web show ", "local show w3.4"]);
    assert.deepEqual(tabs.list.map(({ id }) => id), ["w1", "w3"]);
    // Before the browser is ready the page waits in its tab.
    people.here = false;
    tabs.visit("https://example.org/");
    assert.deepEqual(news(), ["local show "]);
    assert.equal(view().url, "https://example.org/");
    people.here = true;
    tabs.wake();
    assert.deepEqual(news(), ["web open w5.6 https://example.org/", "web show w5.6"]);
  });

  it("go from a website to localhost and back", async () => {
    const { tabs, news, state, view, asked } = start();
    tabs.restore({ url: WEB });
    await state("web", "w1.2", { url: WEB });
    news();
    // A link of the website: the person is asked.
    await tabs.heard("web", { is: "elsewhere", tab: "w1.2", url: LOCAL });
    assert.deepEqual(asked, [`${WEB} ${LOCAL}`]);
    assert.deepEqual(news(), [`local open w1.3 ${LOCAL}`, "web show ", "local show w1.3"]);
    assert.equal(view().url, LOCAL);
    assert.equal(view().back, true);
    // Back within localhost first, then to the website.
    await state("local", "w1.3", { url: `${LOCAL}two`, back: true });
    tabs.back(tabs.front!);
    assert.deepEqual(news(), ["local back w1.3"]);
    await state("local", "w1.3", { url: LOCAL, forward: true });
    tabs.back(tabs.front!);
    assert.deepEqual(news(), ["web show w1.2", "local show "]);
    assert.equal(view().url, WEB);
    assert.equal(view().forward, true);
    // The website goes on by itself: the way ahead is another one now.
    await state("web", "w1.2", { url: `${WEB}next`, back: true });
    assert.deepEqual(news(), ["local close w1.3"]);
    assert.equal(view().forward, false);
  });

  it("name the address that led to localhost, when it is one of the page's place", async () => {
    const { tabs, state, asked } = start(false);
    tabs.restore({ url: WEB });
    await state("web", "w1.2", { url: WEB });
    for (const from of ["https://short.example/x", LOCAL, "javascript:alert(1)", 7]) {
      await tabs.heard("web", { is: "elsewhere", tab: "w1.2", url: LOCAL, from: from as string });
    }
    assert.deepEqual(asked, [`https://short.example/x ${LOCAL}`, `${WEB} ${LOCAL}`, `${WEB} ${LOCAL}`, `${WEB} ${LOCAL}`]);
  });

  it("ask before a website reaches localhost, and stay when the answer is no", async () => {
    const { tabs, news, state, view } = start(false);
    tabs.restore({ url: WEB });
    await state("web", "w1.2", { url: WEB });
    news();
    await tabs.heard("web", { is: "elsewhere", tab: "w1.2", url: LOCAL });
    assert.deepEqual(news(), []);
    assert.equal(view().url, WEB);
  });

  it("open beside the page that opens them, and close", async () => {
    const { tabs, news, view } = start();
    tabs.restore({ url: WEB });
    tabs.open(null);
    tabs.choose("w1");
    news();
    await tabs.heard("web", { is: "opened", tab: "new", from: "w1.2", front: true });
    assert.deepEqual(tabs.list.map(({ id }) => id), ["w1", "w4", "w3"]);
    assert.equal(tabs.active, "w4");
    assert.deepEqual(news(), ["web show new"]);
    await tabs.heard("web", { is: "opened", tab: "aside", from: "w1.2", front: false });
    assert.equal(tabs.active, "w4");
    await tabs.heard("web", { is: "closed", tab: "new" });
    assert.deepEqual(tabs.list.map(({ id }) => id), ["w1", "w5", "w3"]);
    // The last one leaves a new tab behind.
    for (const { id } of [...tabs.list]) tabs.close(id);
    assert.equal(tabs.list.length, 1);
    assert.equal(view().url, "");
  });

  it("show a blank page that a website made", async () => {
    const { tabs, state, view } = start();
    tabs.restore({ url: WEB });
    await tabs.heard("web", { is: "opened", tab: "new", from: "w1.2", front: true });
    assert.deepEqual([view().url, view().place, view().loading], ["", "web", true]);
    await state("web", "new", { title: "Receipt" });
    assert.deepEqual([view().url, view().place, view().loading, view().title], ["", "web", false, "Receipt"]);
    assert.deepEqual(tabs.kept().tabs.map(([url]) => url), [WEB]);
    assert.equal(tabs.view(tabs.open(null)).place, null);
  });

  it("a page's window closes to the tab that opened it", async () => {
    const { tabs, state, view } = start();
    tabs.restore({ tabs: [[WEB, "Shop"], ["https://other.example/", "Other"]], active: 0 });
    await state("web", "w1.3", { url: WEB });
    await tabs.heard("web", { is: "opened", tab: "signin", from: "w1.3", front: true });
    await state("web", "signin", { url: "https://id.example/" });
    assert.deepEqual([tabs.list.length, view().url], [3, "https://id.example/"]);
    await tabs.heard("web", { is: "closed", tab: "signin" });
    assert.equal(view().url, WEB);
    // The person closes one: the same. When its opener is gone, the next tab comes.
    await tabs.heard("web", { is: "opened", tab: "again", from: "w1.3", front: true });
    tabs.close(tabs.active);
    assert.equal(view().url, WEB);
    await tabs.heard("web", { is: "opened", tab: "third", from: "w1.3", front: true });
    tabs.close("w1");
    tabs.close(tabs.active);
    assert.equal(view().url, "https://other.example/");
  });

  it("a program on localhost signs somebody in with a website", async () => {
    const { tabs, news, state, view, asked } = start();
    tabs.restore({ url: LOCAL });
    await state("local", "w1.2", { url: LOCAL });
    // Its own tab goes on at the other place, and says so of no website.
    await state("local", "w1.2", { url: WEB });
    assert.equal(view().url, LOCAL);
    await tabs.heard("local", { is: "opened", tab: "signin", from: "w1.2", front: true });
    await state("local", "signin", { url: "https://id.example/" });
    assert.deepEqual([view().url, view().place], ["https://id.example/", "local"]);
    news();
    // To another program the person lets it, in the same window.
    await tabs.heard("local", { is: "elsewhere", tab: "signin", url: "http://localhost:4000/back", from: "https://id.example/go" });
    assert.deepEqual(asked, ["https://id.example/go http://localhost:4000/back"]);
    assert.deepEqual(news(), ["local open signin http://localhost:4000/back"]);
    await tabs.heard("local", { is: "elsewhere", tab: "w1.2", url: "http://localhost:4000/back" });
    assert.deepEqual([asked.length, news()], [1, []]);
    // An address typed there leaves for the websites' place.
    tabs.go(tabs.front!, WEB);
    assert.match(news()[0], /^web open /);
  });

  it("a small window may not lead on where the person says no", async () => {
    const { tabs, news, state } = start(false);
    tabs.restore({ url: LOCAL });
    await state("local", "w1.2", { url: LOCAL });
    await tabs.heard("local", { is: "opened", tab: "signin", from: "w1.2", front: true });
    news();
    await tabs.heard("local", { is: "elsewhere", tab: "signin", url: "http://localhost:4000/back" });
    assert.deepEqual(news(), []);
  });

  it("a tab opened only to lead to localhost keeps no empty page behind", async () => {
    const { tabs, news, view } = start();
    tabs.restore({ url: WEB });
    await tabs.heard("web", { is: "opened", tab: "new", from: "w1.2", front: true });
    news();
    await tabs.heard("web", { is: "elsewhere", tab: "new", url: LOCAL });
    assert.deepEqual(news(), [`local open w3.4 ${LOCAL}`, "web close new", "local show w3.4"]);
    assert.equal(view().back, false);
  });

  it("come back asleep, and open when they are shown", async () => {
    const { tabs, news, view } = start();
    tabs.restore({ tabs: [[WEB, "Example"], [LOCAL, "Shop"], ["javascript:1", "x"], 7], active: 1 });
    assert.equal(tabs.list.length, 2);
    assert.deepEqual(news(), [`local open w2.3 ${LOCAL}`, "local show w2.3"]);
    assert.equal(tabs.view(tabs.list[0]).title, "Example");
    tabs.choose("w1");
    assert.deepEqual(news(), [`web open w1.4 ${WEB}`, "web show w1.4", "local show "]);
    assert.deepEqual(tabs.kept(), { tabs: [[WEB, "example.com"], [LOCAL, "localhost:3001"]], active: 0 });
    // The website page began anew: its tabs open again.
    tabs.lost("web");
    assert.deepEqual(news(), [`web open w1.5 ${WEB}`, "web show w1.5"]);
    assert.equal(view().url, WEB);
  });

  it("load on the device somebody is at, and follow the other one until then", () => {
    const { tabs, news, view, people } = start();
    people.here = false;
    tabs.restore({ tabs: [[WEB, "Example"]] });
    assert.deepEqual(news(), []);
    assert.equal(view().title, "Example");
    tabs.follow({ tabs: [[WEB, "Example"], [`${WEB}two`, "Two"]], active: 1 });
    assert.deepEqual(news(), []);
    assert.equal(view().url, `${WEB}two`);
    people.here = true;
    tabs.wake();
    assert.deepEqual(news(), [`web open w3.4 ${WEB}two`, "web show w3.4"]);
    // From here on it goes its own way.
    tabs.follow({ tabs: [[LOCAL, "Shop"]] });
    assert.equal(tabs.list.length, 2);
  });

  it("take from a page only what can be drawn", async () => {
    const { tabs, news, state, view, asked } = start();
    tabs.restore({ url: WEB });
    await state("web", "w1.2", { url: WEB, title: "x".repeat(900), icon: "https://example.com/spy.png" });
    assert.equal(view().title.length, 200);
    assert.equal(view().icon, null);
    // Neither a script nor an address of the other place: websites have none on this server.
    for (const url of ["javascript:alert(1)", LOCAL]) {
      await state("web", "w1.2", { url });
      assert.equal(view().url, WEB);
    }
    news();
    await tabs.heard("web", { is: "elsewhere", tab: "w1.2", url: "file:///etc/passwd" });
    assert.deepEqual([news(), asked], [[], []]);
    for (let n = 0; n < 80; n++) await tabs.heard("web", { is: "opened", tab: `n${n}`, from: "w1.2", front: false });
    assert.equal(tabs.list.length, 60);
    assert.equal(news().length, 21);
  });

  it("keep what fits", () => {
    const { tabs } = start();
    tabs.restore({ tabs: Array.from({ length: 90 }, (_, n) => [`https://example.com/${"x".repeat(90)}${n}`, "A page"]) });
    const kept = tabs.kept();
    assert.equal(kept.tabs.length > 20 && kept.tabs.length < 40, true);
    assert.equal(JSON.stringify(kept).length < 4096, true);
  });
});

describe("the relay's line", () => {
  it("tells two pages' connections apart", () => {
    const frame = new Uint8Array([2, 5, 0, 0, 0, 9]).buffer;
    assert.equal(unmark(frame), 0);
    mark(frame);
    assert.deepEqual([...new Uint8Array(frame)], [2, 5, 0, 0, 0x80, 9]);
    assert.equal(unmark(frame), 1);
    assert.deepEqual([...new Uint8Array(frame)], [2, 5, 0, 0, 0, 9]);
  });

  it("tries again at once, then ever later", () => {
    assert.deepEqual([0, 1, 2, 3, 9].map(delay), [0, 250, 500, 1000, 8000]);
  });
});
