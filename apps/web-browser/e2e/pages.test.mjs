// The browser's page in a real Chrome, with programs on localhost as
// websites: what keeps them apart, and what they need of a browser.
import assert from "node:assert/strict";
import { after, before, test as each } from "node:test";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { openPage, pause, startChrome, until } from "./chrome.mjs";
import { openFirefoxPage, startFirefox } from "./firefox.mjs";
import { looks, plainly } from "./looks.mjs";
import { startProgram, startSignIn } from "./programs.mjs";
import { startRelay, startSite, startWindow } from "./stand-in.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const only = process.env.ONLY ? new RegExp(process.env.ONLY) : null;
/** `BROWSER=firefox` runs them in Firefox, without those that need Chrome's inner commands. */
const inFirefox = process.env.BROWSER === "firefox";
const test = (name, run) => each(name, { skip: Boolean(only && !only.test(name)) }, run);
const chromeTest = inFirefox ? (name) => each(name, { skip: true }, () => {}) : test;

let chrome, relay, window, a, b, id, port;
let tabs = 0;

const json = JSON.stringify;
const open = async (url, place = "local") => {
  const tab = `t${++tabs}`;
  await window.evaluate(`(tell(${json(place)}, { do: "open", tab: ${json(tab)}, url: ${json(url)} }), show(${json(place)}, ${json(tab)}))`);
  return tab;
};
const close = (tab, place = "local") => window.evaluate(`tell(${json(place)}, { do: "close", tab: ${json(tab)} })`);
const state = (tab) => window.evaluate(`tabs[${json(tab)}] ?? null`);
/** What a page's script returns. */
const result = async (page, ms = 12_000) => {
  let timer;
  const late = new Promise((_, reject) => (timer = setTimeout(() => reject(new Error("the page's script said nothing")), ms)));
  return Promise.race([page.value, late]).finally(() => clearTimeout(timer));
};
const run = async (host, script, options) => {
  const page = a.page(host, script, options);
  const tab = await open(page.url);
  try {
    return await result(page);
  } finally {
    await close(tab);
  }
};

before(async () => {
  a = await startProgram();
  b = await startProgram();
  id = await startSignIn();
  const site = await startSite(join(root, "site-build"));
  relay = await startRelay(join(root, "target/release/rast-web-browser"), [site]);
  port = await startWindow(relay, site);
  chrome = inFirefox ? await startFirefox() : await startChrome({ args: ["--headless=new", "--disable-gpu"] });
  window = await (inFirefox ? openFirefoxPage : openPage)(chrome, `http://localhost:${port}/`);
  await until(() => window.evaluate("typeof start === 'function'"), "the window");
  await window.evaluate('Promise.all([start("local", ["web", "local"]), start("web", ["web"])])');
});

after(async () => {
  if (process.env.LOGS) for (const line of window.logs.slice(-40)) console.log(`log: ${line.slice(0, 400)}`);
  chrome?.stop();
  relay?.stop();
  a?.stop();
  b?.stop();
  id?.stop();
  setTimeout(() => process.exit(), 300).unref();
});

// ------------------------------------------------- between two websites

test("a script reads another site only when that site lets it", async () => {
  const allow = { headers: { "access-control-allow-origin": "*" }, body: "open" };
  const secret = { body: "secret" };
  const personal = { headers: { "access-control-allow-origin": "$origin", "access-control-allow-credentials": "true" }, body: "yours" };
  const said = await run("a", `
    const text = (url, init) => attempt(async () => (await fetch(url, init)).text());
    const xhr = (url, credentials) => new Promise((resolve) => {
      const request = new XMLHttpRequest();
      request.open("GET", url);
      request.withCredentials = credentials;
      request.onload = () => resolve(request.responseText);
      request.onerror = () => resolve("refused");
      request.send();
    });
    return {
      closed: await text(${json(b.says("b", secret))}),
      open: await text(${json(b.says("b", allow))}),
      openPersonal: await text(${json(b.says("b", allow))}, { credentials: "include" }),
      personal: await text(${json(b.says("b", personal))}, { credentials: "include" }),
      xhrClosed: await xhr(${json(b.says("b", secret))}, false),
      xhrOpen: await xhr(${json(b.says("b", allow))}, false),
      xhrOpenPersonal: await xhr(${json(b.says("b", allow))}, true),
      xhrPersonal: await xhr(${json(b.says("b", personal))}, true),
      blind: await attempt(async () => {
        const answer = await fetch(${json(b.says("b", secret))}, { mode: "no-cors" });
        return [answer.type, answer.status, await answer.text()];
      }),
      sameOriginOnly: await text(${json(b.says("b", allow))}, { mode: "same-origin" }),
      led: await text("/says?say=" + encodeURIComponent(JSON.stringify({ status: 302, headers: { location: ${json(b.says("b", secret))} } }))),
      ledOpen: await text("/says?say=" + encodeURIComponent(JSON.stringify({ status: 302, headers: { location: ${json(b.says("b", allow))} } }))),
    };`);
  assert.deepEqual(said, {
    closed: "refused: TypeError",
    open: "open",
    openPersonal: "refused: TypeError",
    personal: "yours",
    xhrClosed: "refused",
    xhrOpen: "open",
    xhrOpenPersonal: "refused",
    xhrPersonal: "yours",
    blind: ["opaque", 0, ""],
    sameOriginOnly: "refused: TypeError",
    led: "refused: TypeError",
    ledOpen: "open",
  });
});

test("another site is asked before a request that may change something there", async () => {
  const agrees = {
    body: "changed",
    headers: { "access-control-allow-origin": "$origin" },
    options: { status: 204, headers: { "access-control-allow-origin": "$origin", "access-control-allow-headers": "content-type", "access-control-allow-methods": "PUT" } },
  };
  const silent = { body: "changed", headers: { "access-control-allow-origin": "$origin" } };
  const said = await run("a", `
    const send = (url, method) => attempt(async () => (await fetch(url, { method, headers: { "content-type": "application/json" }, body: "{}" })).text());
    return [
      await send(${json(b.says("b", silent, "/silent"))}, "POST"),
      await send(${json(b.says("b", agrees, "/agrees"))}, "POST"),
      await send(${json(b.says("b", agrees, "/agrees"))}, "PUT"),
      await send(${json(b.says("b", agrees, "/agrees"))}, "DELETE"),
    ];`);
  assert.deepEqual(said, ["refused: TypeError", "changed", "changed", "refused: TypeError"]);
  const methods = (path) => b.asked.filter((one) => one.path === path).map(({ method }) => method);
  assert.deepEqual(methods("/silent"), ["OPTIONS"]);
  assert.deepEqual(methods("/agrees"), ["OPTIONS", "POST", "OPTIONS", "PUT", "OPTIONS"]);
});

test("cookies stay with their site", async () => {
  const sets = { headers: { "set-cookie": ["session=secret; Path=/; HttpOnly", "theme=dark; Path=/"] }, body: "set" };
  const first = await run("c", `
    await (await fetch("/says?say=" + encodeURIComponent(${json(json(sets))}))).text();
    document.cookie = "mine=1; path=/";
    document.cookie = "session=stolen; path=/";
    document.cookie = "wide=1; path=/; domain=localhost";
    const own = await (await fetch("/echo")).json();
    return { seen: document.cookie.split("; ").sort(), sent: own.headers.cookie.split("; ").sort() };`);
  assert.deepEqual(first, { seen: ["mine=1", "theme=dark"], sent: ["mine=1", "session=secret", "theme=dark"] });
  const other = await run("d", `return [document.cookie, (await (await fetch("/echo")).json()).headers.cookie ?? null];`);
  assert.deepEqual(other, ["", null]);
  // A later page of the same site has them, too.
  assert.deepEqual((await run("c", `return document.cookie.split("; ").sort();`)), ["mine=1", "theme=dark"]);
  // Other sites send them along only when a page of theirs asks with them, and never the Lax ones.
  const none = { headers: { "set-cookie": ["any=1; Path=/; SameSite=None; Secure", "lax=1; Path=/"] }, body: "set" };
  await run("e", `await (await fetch("/says?say=" + encodeURIComponent(${json(json(none))}))).text();`);
  const echo = a.says("e", { headers: { "access-control-allow-origin": "$origin", "access-control-allow-credentials": "true" } });
  const cross = await run("a", `
    const cookies = async (init) => (await (await fetch(${json(echo)}, init)).json()).headers.cookie ?? null;
    return [await cookies(), await cookies({ credentials: "include" })];`);
  assert.deepEqual(cross, [null, "any=1"]);
});

test("a page sees another site's window only from outside", async () => {
  const inner = b.page("b", `
    const look = (what) => { try { return String(what()); } catch (error) { return "refused: " + error.name; } };
    parent.postMessage({
      parentDocument: look(() => parent.document),
      topDocument: look(() => top.document.title),
      parentPlace: look(() => parent.location.href),
      frame: look(() => window.frameElement),
      ancestors: [...location.ancestorOrigins],
    }, "*");
    addEventListener("message", ({ data, origin, source }) => source.postMessage({ heard: data, from: origin }, origin));
  `);
  const said = await run("a", `
    const frame = document.querySelector("iframe");
    const from = await message();
    const answer = message();
    frame.contentWindow.postMessage("to b", "http://b.localhost:${b.port}");
    const reply = await answer;
    const missed = message(400);
    frame.contentWindow.postMessage("to c", "http://c.localhost:${b.port}");
    const none = await missed;
    const look = (what) => { try { return String(what()); } catch (error) { return "refused: " + error.name; } };
    return {
      from: from.data,
      origin: from.origin,
      same: from.source === frame.contentWindow,
      reply: reply.data,
      none,
      document: look(() => frame.contentDocument),
      window: look(() => frame.contentWindow.document),
      storage: look(() => frame.contentWindow.localStorage),
      place: look(() => frame.contentWindow.location.href),
      source: look(() => from.source.document),
      closed: look(() => frame.contentWindow.closed),
    };`, { html: `<iframe src="${inner.url}"></iframe>` });
  assert.deepEqual(said, {
    from: {
      parentDocument: "refused: SecurityError",
      topDocument: "refused: SecurityError",
      parentPlace: "refused: SecurityError",
      frame: "null",
      ancestors: [`http://a.localhost:${a.port}`],
    },
    origin: `http://b.localhost:${b.port}`,
    same: true,
    reply: { heard: "to b", from: `http://a.localhost:${a.port}` },
    none: null,
    document: "null",
    window: "refused: SecurityError",
    storage: "refused: SecurityError",
    place: "refused: SecurityError",
    source: "refused: SecurityError",
    closed: "false",
  });
});

test("frames of the same site work together", async () => {
  const inner = a.page("a", `parent.fromInside = document.title; window.mine = 7;`);
  const said = await run("a", `
    const frame = document.querySelector("iframe");
    if (!frame.contentWindow.mine) await loaded(frame);
    const made = document.createElement("iframe");
    document.body.append(made);
    made.contentDocument.write("<p id=x>written</p><script>parent.written = document.getElementById('x').textContent<\\/script>");
    made.contentDocument.close();
    return {
      title: frame.contentDocument.title, mine: frame.contentWindow.mine, inside: window.fromInside,
      place: frame.contentWindow.location.href, written: window.written,
      element: frame.contentWindow.frameElement === frame,
    };`, { html: `<iframe src="${inner.url}"></iframe>` });
  const id = inner.url.split("/").pop();
  assert.deepEqual(said, { title: `run ${id}`, mine: 7, inside: `run ${id}`, place: inner.url, written: "written", element: true });
});

test("a script in an address runs in pages of its own site alone", async () => {
  // Says where it ran to the page around it.
  const code = `javascript:void(parent.postMessage("ran in " + location.host, "*"))`;
  const inside = `
    const go = {
      link: () => Object.assign(document.createElement("a"), { href: ${json(code)}, target: "_parent" }),
      form: () => Object.assign(document.createElement("form"), { action: ${json(code)}, target: "_parent" }),
    };
    onmessage = ({ data }) => {
      if (data === "link") { const one = go.link(); document.body.append(one); one.click(); }
      else if (data === "form") { const one = go.form(); document.body.append(one); one.submit(); }
      else if (data === "place") parent.location = ${json(code)};
      else if (data === "open") window.open(${json(code)}, "_top");
    };
    parent.postMessage("ready", "*");`;
  const tries = async (host) => run("a", `
    const frame = document.querySelector("iframe");
    const code = ${json(code)};
    const all = {};
    const heard = [];
    addEventListener("message", ({ data }) => heard.push(data));
    while (!heard.length) await pause(20);
    const add = (tag, given) => { const one = Object.assign(document.createElement(tag), given); document.body.append(one); return one; };
    const ways = {
      place: () => { frame.contentWindow.location = code; },
      href: () => { frame.contentWindow.location.href = code; },
      replace: () => frame.contentWindow.location.replace(code),
      open: () => window.open(code, "inner"),
      link: () => add("a", { href: code, target: "inner" }).click(),
      form: () => add("form", { action: code, target: "inner", method: "post" }).submit(),
      source: () => { frame.src = code; },
      capitals: () => { frame.src = code.replace("javascript", " JavaScript"); },
      "from inside: link": () => frame.contentWindow.postMessage("link", "*"),
      "from inside: form": () => frame.contentWindow.postMessage("form", "*"),
      "from inside: place": () => frame.contentWindow.postMessage("place", "*"),
      "from inside: open": () => frame.contentWindow.postMessage("open", "*"),
    };
    for (const [name, way] of Object.entries(ways)) {
      heard.length = 0;
      try { way(); } catch {}
      for (let n = 0; n < 12 && !heard.length; n++) await pause(20);
      all[name] = heard.join();
    }
    return all;`, { html: `<iframe name=inner src="${(host === "a" ? a : b).page(host, inside).url}"></iframe>` });
  const there = await tries("b");
  assert.deepEqual(Object.values(there).filter(Boolean), [], json(there));
  const own = await tries("a");
  assert.deepEqual(new Set(Object.values(own)), new Set([`ran in a.localhost:${a.port}`]), json(own));
});

test("a script in an address is written in many ways", async () => {
  const said = await run("a", `
    const heard = [];
    window.hear = (...all) => heard.push(all.join(" "));
    const links = [
      "javascript:hear('plain', location.host)",
      " JavaScript:hear('capitals', location.host)",
      "java\\nscript:hear('apart', location.host)",
      "javascript:hear(%22coded%22,%20%6Cocation.host)",
      "javascript:hear('100%', 10 %3 , '%25')",
      "javascript:hear('é ✓')",
      "javascript:hear('#part')",
    ];
    for (const href of links) {
      const link = document.createElement("a");
      link.setAttribute("href", href);
      document.body.append(link);
      link.click();
      await pause(30);
    }
    document.querySelector("#written").click();
    await pause(30);
    location.href = "javascript:hear('place', location.host)";
    await pause(60);
    const blank = document.createElement("iframe");
    document.body.append(blank);
    blank.contentWindow.hear = hear;
    blank.contentWindow.location.href = "javascript:hear('in a blank frame')";
    await pause(60);
    return { heard, kept: document.querySelector("#written").getAttribute("href") };`,
    { html: `<a id=written href="JAVASCRIPT:hear(&quot;written&quot;, location.host)">x</a>` });
  const host = `a.localhost:${a.port}`;
  assert.deepEqual(said.heard, [
    `plain ${host}`, `capitals ${host}`, `apart ${host}`, `coded ${host}`, "100% 1 %", "é ✓", "#part", `written ${host}`, `place ${host}`, "in a blank frame",
  ]);
  assert.equal(said.kept, 'JAVASCRIPT:hear("written", location.host)');
});

test("a picture or a text in a frame is as open to its site as any page", async () => {
  const frames = [
    a.says("a", { headers: { "content-type": "image/svg+xml" }, body: '<svg xmlns="http://www.w3.org/2000/svg"/>' }, "/picture"),
    a.says("a", { headers: { "content-type": "application/json" }, body: '{"a":1}' }, "/data"),
    a.says("a", { headers: { "content-type": "text/plain" }, body: "words" }, "/words"),
  ].map((url) => `<iframe src="${url.replaceAll("&", "&amp;")}"></iframe>`);
  const said = await run("a", `
    await new Promise((resolve) => document.readyState === "complete" ? resolve() : addEventListener("load", resolve));
    const all = [...document.querySelectorAll("iframe")].map((frame) => [frame.contentWindow.location.pathname, frame.contentDocument.documentElement.textContent.trim()]);
    const first = document.querySelector("iframe");
    first.contentWindow.location.href = "/words";
    await loaded(first);
    return [...all, first.contentWindow.location.pathname];`, { html: frames.join("") });
  assert.deepEqual(said, [["/picture", ""], ["/data", '{"a":1}'], ["/words", "words"], "/words"]);
  // And to another site as closed; so is a notice of the browser's own, in place of a page that did not come.
  const strangers = [frames[0].replaceAll("a.localhost", "b.localhost"), `<iframe src="http://b.localhost:1/"></iframe>`, `<iframe src="http://a.localhost:1/"></iframe>`];
  const look = await run("a", `
    await new Promise((resolve) => document.readyState === "complete" ? resolve() : addEventListener("load", resolve));
    return [...document.querySelectorAll("iframe")].map((frame) => {
      const look = (what) => { try { return String(what(frame.contentWindow)); } catch (error) { return error.name; } };
      return [look((it) => it.localStorage), look((it) => it.indexedDB), look((it) => it.document), String(frame.contentDocument), look((it) => it.closed)];
    });`, { html: strangers.join("") });
  assert.deepEqual(look, strangers.map(() => ["SecurityError", "SecurityError", "SecurityError", "null", "false"]));
});

test("a site that stays out of frames is not shown in another site's", async () => {
  const asks = (headers) => b.page("b", `parent.postMessage("shown", "*");`, { head: headers }).url;
  const said = await run("a", `
    const shown = async (url) => {
      const frame = document.createElement("iframe");
      const word = message(900);
      frame.src = url;
      document.body.append(frame);
      const heard = await word;
      frame.remove();
      return heard?.data ?? "kept out";
    };
    return [
      await shown(${json(asks({}))}),
      await shown(${json(asks({ "x-frame-options": "DENY" }))}),
      await shown(${json(asks({ "x-frame-options": "SAMEORIGIN" }))}),
      await shown(${json(asks({ "content-security-policy": "frame-ancestors 'none'" }))}),
      await shown(${json(asks({ "content-security-policy": `frame-ancestors http://a.localhost:${a.port}` }))}),
    ];`);
  assert.deepEqual(said, ["shown", "kept out", "kept out", "kept out", "shown"]);
});

test("a page is laid out by the rules its doctype asks for", async () => {
  // The site's script says so, too: whatever comes first, the page layer is there before it.
  const says = `<script>fetch("/report-mode", { method: "POST", body: document.compatMode + " " + location.host.split(":")[0] })</script>`;
  const strict = '"-//W3C//DTD XHTML 1.0 Strict//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-strict.dtd"';
  const pages = [
    [`<!doctype html><title>x</title>${says}`, "CSS1Compat"],
    [`<!-- first --> \n<!DOCTYPE html><html><body>x</body></html>${says}<div>after its end</div>`, "CSS1Compat"],
    [`<?xml version="1.0"?><!DOCTYPE html PUBLIC ${strict}><p>x${says}`, "CSS1Compat"],
    [`<html><head>${says}</head></html>`, "BackCompat"],
    [`${says}<!doctype html><p>too late`, "BackCompat"],
    [`text<!doctype html>${says}`, "BackCompat"],
  ];
  for (const [body, mode] of pages) {
    const before = a.asked.length;
    const tab = await open(a.says("a", { body }, "/mode"));
    const said = await until(() => a.asked.slice(before).find(({ path }) => path === "/report-mode"), "the page's mode", 5000);
    assert.equal(said.body, `${mode} a.localhost`, body);
    await close(tab);
  }
});

chromeTest("a page looks and reads as it does in the browser itself", async () => {
  const { html, script } = looks(a, b);
  const files = (from) => [...a.asked.slice(from[0]), ...b.asked.slice(from[1])].map(({ path }) => path).filter((path) => /^\/(pic|css)\//.test(path));
  const now = () => [a.asked.length, b.asked.length];
  let before = now();
  const there = a.page("a", script, { html });
  const plain = await openPage(chrome, there.url);
  const expected = await result(there);
  const wanted = new Set(files(before));
  await chrome.send("Target.closeTarget", { targetId: plain.targetId });
  before = now();
  const here = a.page("a", script, { html });
  const tab = await open(here.url);
  const said = await result(here);
  assert.deepEqual([...new Set(files(before))].sort(), [...wanted].sort(), "the same files are asked for");
  assert.deepEqual(plainly(said), plainly(expected));
  assert.ok(wanted.size > 50 && Object.keys(expected.read).length > 60, "the page does what it is for");
  await close(tab);
});

test("what a site stores is its own", async () => {
  const store = `
    const open = (name) => new Promise((resolve, reject) => {
      const request = indexedDB.open(name, 1);
      request.onupgradeneeded = () => request.result.createObjectStore("s");
      request.onsuccess = () => { request.result.close(); resolve(request.result.name); };
      request.onerror = () => reject(request.error);
    });
    const list = async () => (await indexedDB.databases()).map(({ name }) => name).sort();
    const drop = (name) => new Promise((resolve) => { indexedDB.deleteDatabase(name).onsuccess = () => resolve(true); });`;
  const first = await run("a", `${store}
    localStorage.setItem("token", "secret"); sessionStorage.setItem("s", "1"); localStorage.plain = "x";
    const cache = await attempt(async () => { const one = await caches.open("files"); await one.put("/kept", new Response("kept")); return caches.keys(); });
    return { opened: await open("db"), names: await list(), keys: Object.keys(localStorage).sort(), length: localStorage.length, key: ["token", "plain"].includes(localStorage.key(0)), cache };`);
  assert.deepEqual(first, { opened: "db", names: ["db"], keys: ["plain", "token"], length: 2, key: true, cache: ["files"] });
  const other = await run("b", `${store}
    const before = { names: await list(), token: localStorage.getItem("token"), length: localStorage.length, session: sessionStorage.length, cache: await attempt(() => caches.keys()) };
    await drop("db"); localStorage.clear();
    return before;`);
  assert.deepEqual(other, { names: [], token: null, length: 0, session: 0, cache: [] });
  const still = await run("a", `${store} return { names: await list(), token: localStorage.token };`);
  assert.deepEqual(still, { names: ["db"], token: "secret" });
});

test("a channel of one site is not heard by another", async () => {
  const inner = b.page("b", `
    const channel = new BroadcastChannel("news");
    channel.onmessage = ({ data }) => parent.postMessage({ heard: data, name: channel.name }, "*");
    parent.postMessage("listening", "*");`);
  const same = a.page("a", `
    const channel = new BroadcastChannel("news");
    channel.onmessage = ({ data }) => parent.postMessage({ heard: data, name: channel.name }, "*");
    parent.postMessage("listening", "*");`);
  const said = await run("a", `
    const heard = [];
    addEventListener("message", ({ data, origin }) => heard.push(origin + " " + JSON.stringify(data)));
    while (heard.length < 2) await pause(20);
    new BroadcastChannel("news").postMessage("private");
    await pause(300);
    return heard.slice(2);`, { html: `<iframe src="${inner.url}"></iframe><iframe src="${same.url}"></iframe>` });
  assert.deepEqual(said, [`http://a.localhost:${a.port} {"heard":"private","name":"news"}`]);
});

test("a WebSocket carries the cookies of the site it goes to", async () => {
  await run("s", `document.cookie = "of-s=1; path=/";`);
  const said = await run("t", `
    document.cookie = "of-t=1; path=/";
    const talk = (url) => new Promise((resolve) => {
      const heard = [];
      const socket = new WebSocket(url);
      socket.binaryType = "arraybuffer";
      socket.onmessage = ({ data }) => {
        heard.push(typeof data === "string" ? data : [...new Uint8Array(data)]);
        if (heard.length === 1) { socket.send("hello"); socket.send(new Uint8Array([1, 2, 3])); }
        if (heard.length === 3) socket.close(4001, "bye");
      };
      socket.onclose = ({ code, reason }) => resolve({ heard, code, reason });
      socket.onerror = () => resolve("error");
    });
    return [await talk("ws://t.localhost:${a.port}/ws"), await talk("ws://s.localhost:${a.port}/ws")];`);
  const [own, other] = said;
  assert.notEqual(own, "error");
  assert.deepEqual(own.heard.slice(1), ["hello", [1, 2, 3]]);
  assert.deepEqual([own.code, own.reason], [4001, "bye"]);
  const head = (one) => JSON.parse(one.heard[0]);
  assert.equal(head(own).cookie, "of-t=1");
  assert.equal(head(own).origin, `http://t.localhost:${a.port}`);
  assert.equal(head(other).cookie, undefined);
  assert.equal(head(other).origin, `http://t.localhost:${a.port}`);
});

// ------------------------------------------------------- what pages need

test("websites hear what they would from this browser itself, and nothing of ours", async () => {
  const page = a.page("a", `return { agent: navigator.userAgent, languages: navigator.languages, fetched: (await (await fetch("/echo", { method: "POST", body: "x" })).json()).headers };`);
  const tab = await open(page.url);
  const said = await result(page);
  await close(tab);
  const opened = a.asked.find(({ path }) => page.url.endsWith(path)).headers;
  assert.equal(opened["user-agent"], said.agent);
  assert.match(opened["accept-language"], new RegExp(`^${said.languages[0]}(,|$)`));
  assert.match(opened["accept-encoding"], /gzip/);
  assert.deepEqual([opened["sec-fetch-mode"], opened["sec-fetch-dest"], opened["upgrade-insecure-requests"]], ["navigate", "document", "1"]);
  assert.deepEqual([said.fetched["sec-fetch-mode"], said.fetched["sec-fetch-site"]], ["cors", "same-origin"]);
  assert.equal(said.fetched.referer, page.url);
  assert.equal(said.fetched.origin, new URL(page.url).origin);
  if (process.env.LOGS) console.log(opened, said.fetched);
  for (const headers of [opened, said.fetched]) {
    const all = JSON.stringify(headers);
    assert.ok(!all.includes("web.localhost") && !all.includes("local.localhost") && !all.includes("rast"), all);
  }
});

test("a page's policies for its own address leave its tab alone", async () => {
  const said = await run("a", `return [document.title.startsWith("run"), typeof SharedArrayBuffer];`, { head: {
    "document-isolation-policy": "isolate-and-require-corp",
    "cross-origin-opener-policy": "same-origin",
    "cross-origin-embedder-policy": "require-corp",
    "origin-agent-cluster": "?0",
    "content-security-policy": "sandbox allow-scripts",
    "permissions-policy": "autoplay=()",
  } });
  assert.equal(said[0], true);
});

test("a site signs its people out", async () => {
  const out = { headers: { "clear-site-data": '"cookies"' }, body: "out" };
  const said = await run("o", `
    document.cookie = "one=1; path=/";
    const before = document.cookie;
    await fetch("/says?say=" + encodeURIComponent(${json(json(out))}));
    return [before, document.cookie];`);
  assert.deepEqual(said, ["one=1", ""]);
});

test("forms, streams, parts of files and workers", async () => {
  const said = await run("a", `
    const events = await new Promise((resolve) => {
      const source = new EventSource("/events");
      const got = [];
      const start = performance.now();
      source.onmessage = ({ data }) => { got.push(data); if (got.length === 3) { source.close(); resolve({ got, soon: performance.now() - start < 2000 }); } };
      source.onerror = () => resolve("error");
    });
    const part = await fetch("/bytes/100000", { headers: { range: "bytes=10-19" } });
    const whole = await (await fetch("/bytes/3000000")).arrayBuffer();
    const form = new FormData();
    form.append("name", "value");
    form.append("file", new File(["content"], "a.txt", { type: "text/plain" }));
    const sent = await (await fetch("/echo", { method: "POST", body: form })).json();
    const code = "onmessage = async ({ data }) => { const answer = await fetch(data); postMessage(await answer.text()); }";
    const ask = (worker, url) => new Promise((resolve) => { worker.onmessage = ({ data }) => resolve(data); worker.onerror = () => resolve("error"); worker.postMessage(url); });
    const blob = URL.createObjectURL(new Blob([code], { type: "text/javascript" }));
    const script = "/says?say=" + encodeURIComponent(JSON.stringify({ headers: { "content-type": "text/javascript" }, body: code }));
    const target = "/says?say=" + encodeURIComponent(JSON.stringify({ body: "for a worker" }));
    return {
      events,
      part: [part.status, (await part.arrayBuffer()).byteLength],
      whole: whole.byteLength,
      sent: [sent.method, /multipart\\/form-data/.test(sent.headers["content-type"]), sent.body.includes("content")],
      worker: await ask(new Worker(script), new URL(target, location.href).href),
      moduleWorker: await ask(new Worker(script, { type: "module" }), new URL(target, location.href).href),
      blobWorker: await ask(new Worker(blob), new URL(target, location.href).href),
    };`);
  assert.deepEqual(said, {
    events: { got: ["1", "2", "3"], soon: true },
    part: [206, 10],
    whole: 3_000_000,
    sent: ["POST", true, true],
    worker: "for a worker",
    moduleWorker: "for a worker",
    blobWorker: "for a worker",
  });
});

chromeTest("what goes past the page layer still leaves through the relay", async () => {
  const image = { headers: { "content-type": "image/svg+xml" }, body: '<svg xmlns="http://www.w3.org/2000/svg" width="7" height="7"/>' };
  // The browser's own picture, asked by an address the page layer never saw.
  await run("a", `return 1;`);
  const page = a.page("a", `
    window.go = false;
    addEventListener("message", () => { window.go = true; });
    document.title = "raw";
    while (!window.go) await pause(30);
    return 1;`);
  const tab = await open(page.url);
  await until(async () => (await state(tab))?.title === "raw", "the page");
  const { origin } = new URL(await window.evaluate("frames.local.src"));
  const raw = (expression) => window.inFrame(origin, 'document.title === "raw"', expression);
  const picture = await raw(`new Promise((resolve) => { const one = new Image(); one.onload = () => resolve(one.naturalWidth); one.onerror = () => resolve("error"); one.src = ${json(b.says("b", image, "/astray.svg"))}; })`);
  assert.equal(picture, 7);
  assert.equal(b.asked.filter(({ path }) => path === "/astray.svg").at(-1).headers.referer?.startsWith(origin) ?? false, false);
  // A script's own request has no way out at all.
  assert.equal(await raw(`globalThis[Symbol.for("scramjet client global")].natives.call("fetch", window, ${json(b.says("b", { headers: { "access-control-allow-origin": "*" }, body: "x" }, "/direct"))}).then(() => "sent", (error) => error.name)`), "TypeError");
  assert.equal(b.asked.some(({ path }) => path === "/direct"), false);
  await raw("postMessage(1)");
  await result(page);
  await close(tab);
});

test("a page's last word arrives after its tab closed", async () => {
  const page = a.page("a", `addEventListener("pagehide", () => navigator.sendBeacon("/last", "bye")); return 1;`);
  const tab = await open(page.url);
  await result(page);
  await close(tab);
  await until(() => a.asked.some(({ path, body }) => path === "/last" && body === "bye"), "the last word", 4000);
});

test("large files come whole, over one connection and over many", async () => {
  const said = await run("a", `
    const size = async (count) => (await (await fetch("/bytes/" + count)).arrayBuffer()).byteLength;
    const start = performance.now();
    const one = await size(60_000_000);
    const single = performance.now() - start;
    const many = await Promise.all(Array.from({ length: 12 }, () => size(3_000_000)));
    const first = await size(9_000_000);
    const second = await size(9_000_000);
    return { one, many: many.every((count) => count === 3_000_000), first, second, mbPerSecond: Math.round(60_000 / single) };`);
  if (process.env.LOGS) console.log(said);
  assert.deepEqual([said.one, said.many, said.first, said.second], [60_000_000, true, 9_000_000, 9_000_000]);
});

test("what may be kept is fetched once", async () => {
  const kept = { headers: { "content-type": "text/javascript", "cache-control": "max-age=60" }, body: "window.count = (window.count ?? 0) + 1;" };
  const checked = { headers: { "content-type": "text/plain", "cache-control": "no-cache", etag: '"7"' }, body: "checked" };
  const said = await run("a", `
    const add = (src) => new Promise((resolve) => { const one = document.createElement("script"); one.src = src; one.onload = resolve; document.head.append(one); });
    const kept = "/kept.js?say=" + encodeURIComponent(${json(json(kept))});
    await Promise.all([add(kept), add(kept), add(kept)]);
    await add(kept);
    const checked = "/checked?say=" + encodeURIComponent(${json(json(checked))});
    const texts = [await (await fetch(checked)).text(), await (await fetch(checked)).text()];
    return [window.count, texts];`);
  assert.deepEqual(said, [4, ["checked", "checked"]]);
  assert.equal(a.asked.filter(({ path }) => path === "/kept.js").length, 1);
  const asks = a.asked.filter(({ path }) => path === "/checked");
  assert.deepEqual(asks.map(({ headers }) => headers["if-none-match"]), [undefined, '"7"']);
});

test("an answer that breaks off is an error, not a short answer", async () => {
  const said = await run("a", `return attempt(async () => (await (await fetch("/broken/")).text()).length);`);
  assert.match(String(said), /^refused: /);
});

test("a worker is held to the same rules", async () => {
  const code = "onmessage = async ({ data }) => { try { postMessage(await (await fetch(data)).text()); } catch (error) { postMessage('refused: ' + error.name); } }";
  const said = await run("a", `
    const script = "/says?say=" + encodeURIComponent(JSON.stringify({ headers: { "content-type": "text/javascript" }, body: ${json(code)} }));
    const ask = (url) => new Promise((resolve) => { const worker = new Worker(script); worker.onmessage = ({ data }) => resolve(data); worker.postMessage(url); });
    return [await ask(${json(b.says("b", { body: "secret" }))}), await ask(${json(b.says("b", { headers: { "access-control-allow-origin": "*" }, body: "open" }))})];`);
  assert.deepEqual(said, ["refused: TypeError", "open"]);
});

test("a worker has WebSockets, too", async () => {
  const code = `onmessage = ({ data }) => {
    const socket = new WebSocket(data);
    socket.binaryType = "arraybuffer";
    const heard = [];
    socket.onmessage = ({ data }) => {
      heard.push(typeof data === "string" ? data : data instanceof ArrayBuffer && [...new Uint8Array(data)]);
      if (heard.length === 1) { socket.send("hello"); socket.send(new Uint8Array([1, 2, 3])); }
      if (heard.length === 3) socket.close(4001, "bye");
    };
    socket.onclose = ({ code, reason }) => postMessage({ heard, code, reason });
  }`;
  const said = await run("w", `
    document.cookie = "of-w=1; path=/";
    const script = "/says?say=" + encodeURIComponent(JSON.stringify({ headers: { "content-type": "text/javascript" }, body: ${json(code)} }));
    return new Promise((resolve) => { const worker = new Worker(script); worker.onmessage = ({ data }) => resolve(data); worker.onerror = () => resolve("error"); worker.postMessage("ws://w.localhost:${a.port}/ws"); });`);
  assert.notEqual(said, "error");
  assert.deepEqual([said.heard.slice(1), said.code, said.reason], [["hello", [1, 2, 3]], 4001, "bye"]);
  const head = JSON.parse(said.heard[0]);
  assert.deepEqual([head.cookie, head.origin], ["of-w=1", `http://w.localhost:${a.port}`]);
});

// ------------------------------------------------------------------ tabs

/** Click in the shown page, as a person does. */
const click = async (x, y, options = {}) => {
  for (const type of ["mousePressed", "mouseReleased"]) {
    await chrome.send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1, ...options }, window.sessionId);
  }
};
const place = (at) => `style="position:fixed;left:0;top:${at}px;width:300px;height:40px;background:#ddd"`;
const titled = (title, more = "") => ({ body: `<!doctype html><title>${title}</title><body>${more}` });
const wait = async (tab, title) => {
  try {
    return await until(async () => (await state(tab))?.title === title && state(tab), `${tab} to show ${title}`, 5000);
  } catch (error) {
    const { title: now, ...rest } = (await state(tab)) ?? {};
    throw new Error(`${error.message}; it is ${json(now)} ${json(rest)}`);
  }
};

/** Until the tab is at this path, which it says at once (its title it says later). */
const landed = (tab, path) =>
  until(async () => {
    const { url, loading } = (await state(tab)) ?? {};
    return url && !loading && new URL(url).pathname === path;
  }, `${tab} to come to ${path}`, 4000);

test("a tab goes back and forward through its own history", async () => {
  const third = a.says("a", titled("third"), "/3");
  const second = a.says("a", titled("second", `<a href="${third}" ${place(0)}>on</a><script>
    onclick = (event) => { if (event.target.id === "push") { history.pushState({ n: 1 }, "", "/pushed"); document.title = "pushed"; } };
    onpopstate = () => { document.title = "popped"; };
  </script><div id=push ${place(60)}>push</div>`), "/2");
  const first = a.says("a", titled("first", `<a href="${second.replaceAll("&", "&amp;")}" ${place(0)}>on</a>`), "/1");
  const tab = await open(first);
  let now = await wait(tab, "first");
  assert.deepEqual([now.url, now.back, now.forward], [first, false, false]);
  await click(20, 20);
  now = await wait(tab, "second");
  assert.deepEqual([now.url, now.back, now.forward], [second, true, false]);
  await click(20, 80);
  now = await wait(tab, "pushed");
  assert.deepEqual([now.url, now.back], [`http://a.localhost:${a.port}/pushed`, true]);
  const tell = (what) => window.evaluate(`tell("local", { do: ${json(what)}, tab: ${json(tab)} })`);
  await tell("back");
  now = await until(async () => (await state(tab)).url === second && state(tab), "the second page again");
  assert.deepEqual([now.back, now.forward], [true, true]);
  await tell("back");
  now = await wait(tab, "first");
  assert.deepEqual([now.back, now.forward], [false, true]);
  await tell("forward");
  now = await wait(tab, "second");
  await click(20, 20);
  now = await wait(tab, "third");
  assert.deepEqual([now.url, now.back, now.forward], [third, true, false]);
  await tell("reload");
  await pause(300);
  now = await wait(tab, "third");
  assert.deepEqual([now.back, now.forward], [true, false]);
  await close(tab);
});

const attribute = (url) => url.replaceAll("&", "&amp;");
/** An address that answers with another one to go on to; the script in its text must never run. */
const moved = (program, host, to, told = {}) =>
  program.says(host, { status: 302, body: "<title>raw</title><script>document.title = /ran/.source</script>", ...told, headers: { location: to, ...told.headers } }, "/moved");

test("an address that moved leads the tab on", async () => {
  // The end stays out of frames, and is an error page: a tab shows both.
  const end = b.says("b", { ...titled("the end"), status: 429, headers: { "x-frame-options": "DENY" } }, "/end");
  const way = moved(a, "a", moved(b, "x", end, { status: 301 }), { status: 307 });
  const first = a.says("a", titled("first", `<a href="${attribute(way)}#part" ${place(0)}>on</a><a href="${attribute(way)}" target="_blank" ${place(60)}>new</a>
    <button id=b ${place(120)}>open</button><script>b.onclick = () => { const made = window.open(${json(way)}); document.title = made ? "opened" : "none"; }</script>`), "/first");
  const tab = await open(first);
  await wait(tab, "first");
  await click(20, 20);
  let now = await wait(tab, "the end");
  assert.deepEqual([now.url, now.back, now.forward, now.loading], [`${end}#part`, true, false, false]);
  await window.evaluate(`tell("local", { do: "back", tab: ${json(tab)} })`);
  now = await wait(tab, "first");
  assert.deepEqual([now.url, now.back, now.forward], [first, false, true]);
  for (const [y, left] of [[80, "first"], [140, "opened"]]) {
    const before = await window.evaluate("said.length");
    await click(20, y);
    const made = await until(() => window.evaluate(`said.slice(${before}).find(({ is }) => is === "opened")?.tab`), "a new tab", 4000);
    now = await wait(made, "the end");
    assert.equal(now.url, end);
    await wait(tab, left);
    await close(made);
    await window.evaluate(`show("local", ${json(tab)})`);
  }
  await close(tab);
  // As it is when the person types it.
  const typed = await open(way);
  now = await wait(typed, "the end");
  assert.deepEqual([now.url, now.back], [end, false]);
  await close(typed);
  const long = await open(`http://a.localhost:${a.port}/steps/16`);
  await wait(long, "arrived");
  await close(long);
});

test("a form signs somebody in and leads on", async () => {
  const home = a.page("m", "return { cookies: document.cookie, at: location.pathname };");
  const there = new URL(home.url).pathname;
  const kept = b.says("b", {}, "/kept");
  const tab = await open(a.says("m", titled("sign in", `
    <form method=post action="${attribute(moved(a, "m", there, { status: 303, headers: { "set-cookie": ["signed=in; Path=/", "hidden=1; Path=/; HttpOnly"] } }))}">
      <input type=hidden name=user value="a b"><button ${place(0)}>sign in</button></form>`)));
  await wait(tab, "sign in");
  await click(20, 20);
  assert.deepEqual(await result(home), { cookies: "signed=in", at: there });
  const [sent] = a.asked.filter(({ path, method }) => path === "/moved" && method === "POST").slice(-1);
  assert.equal(sent.body, "user=a+b");
  const came = a.asked.findLast(({ path }) => path === there);
  assert.deepEqual([came.method, came.headers.cookie.split("; ").sort()], ["GET", ["hidden=1", "signed=in"]]);
  await close(tab);
  // 307 asks for the same once more, form and all.
  const again = await open(a.says("m", titled("send", `
    <form method=post action="${attribute(moved(a, "m", kept, { status: 307 }))}"><input type=hidden name=user value="c d"><button ${place(0)}>send</button></form>`)));
  await wait(again, "send");
  await click(20, 20);
  const got = await until(() => b.asked.findLast(({ path }) => path === "/kept"), "the form", 4000);
  assert.deepEqual([got.method, got.body], ["POST", "user=c+d"]);
  await close(again);
});

test("frames, workers and pictures follow an address that moved", async () => {
  const speaks = b.says("b", titled("inner", `<script>parent.postMessage(["came", location.pathname], "*")</script>`), "/speaks");
  const shut = b.says("b", { ...titled("inner", `<script>parent.postMessage(["came", location.pathname], "*")</script>`), headers: { "x-frame-options": "DENY" } }, "/shut");
  const work = { headers: { "content-type": "text/javascript" }, body: `postMessage("works")` };
  const image = { headers: { "content-type": "image/svg+xml" }, body: '<svg xmlns="http://www.w3.org/2000/svg" width="7" height="7"/>' };
  const said = await run("a", `
    const shown = async (url) => {
      const frame = document.createElement("iframe");
      const heard = message(1200);
      frame.src = url;
      document.body.append(frame);
      return (await heard)?.data ?? null;
    };
    const works = (url) => new Promise((resolve) => {
      try {
        const worker = new Worker(url);
        worker.onmessage = ({ data }) => resolve(data);
        worker.onerror = () => resolve("refused");
      } catch { resolve("refused"); }
      setTimeout(() => resolve("silent"), 1500);
    });
    const picture = (url) => new Promise((resolve) => { const one = new Image(); one.onload = () => resolve(one.naturalWidth); one.onerror = () => resolve("refused"); one.src = url; });
    return {
      frame: await shown(${json(moved(a, "a", speaks))}),
      shut: await shown(${json(moved(a, "a", shut))}),
      worker: await works(${json(moved(a, "a", a.says("a", work)))}),
      strange: await works(${json(moved(a, "a", b.says("b", work)))}),
      picture: await picture(${json(moved(a, "a", b.says("b", image)))}),
    };`);
  assert.deepEqual(said, { frame: ["came", "/speaks"], shut: null, worker: "works", strange: "refused", picture: 7 });
});

test("a page put into another one in an old way is held like a frame", async () => {
  // What runs in there says what it can reach: its own address as the site's, or ours.
  const inner = (program, host) =>
    program.says(host, titled("inner", `<script>
      let up = "closed";
      try { up = String(parent.parent.document.title); } catch {}
      parent.postMessage({ at: location.href.split("?")[0], up }, "*");
    </script>`), "/inner");
  const near = inner(a, "a");
  const far = inner(b, "b");
  const say = `<script>const got = []; onmessage = ({ data }) => got.push(data); setTimeout(() => fetch("/report-old", { method: "POST", body: JSON.stringify(got) }), 1300)</script>`;
  const ways = {
    object: (url) => titled("outer", `${say}<object data="${attribute(url)}" type="text/html"></object>`),
    embed: (url) => titled("outer", `${say}<embed src="${attribute(url)}" type="text/html">`),
    frameset: (url) => ({ body: `<!doctype html><title>outer</title>${say}<frameset cols="*"><frame src="${attribute(url)}"></frameset>` }),
  };
  for (const [way, page] of Object.entries(ways)) {
    for (const url of [near, far]) {
      const before = a.asked.length;
      const tab = await open(a.says("a", page(url), `/outer-${way}`));
      const said = await until(() => a.asked.slice(before).find(({ path }) => path === "/report-old"), `${way} to say something`, 5000);
      // Browsers show nothing of ours in the first two: their requests pass the service worker by.
      const here = { at: url.split("?")[0], up: url === near ? "outer" : "closed" };
      assert.deepEqual(JSON.parse(said.body), way === "frameset" ? [here] : [], `${way} ${url}`);
      await close(tab);
    }
  }
});

test("an answer that leads nowhere runs no scripts, and says why", async () => {
  const script = "<title>raw</title><script>document.title = 'ran'</script>";
  const ways = [300, 302, 305].map((status) => a.says("a", { status, body: script }, `/status${status}`));
  for (const nowhere of ["javascript:document.title='ran'", "data:text/html,<title>ran</title>", "mailto:somebody@example.com"]) {
    ways.push(moved(a, "a", nowhere));
  }
  const said = `a.localhost:${a.port} leads out of the browser`;
  for (const nowhere of ways) {
    const tab = await open(nowhere);
    await wait(tab, said);
    await pause(100);
    assert.equal((await state(tab)).title, said, nowhere);
    await close(tab);
  }
  const broken = await open(moved(a, "a", "http://"));
  await wait(broken, `a.localhost:${a.port} ended the connection`);
  await close(broken);
  const round = await open(`http://a.localhost:${a.port}/steps/round`);
  await wait(round, `a.localhost:${a.port} leads round in circles`);
  await close(round);
});

test("a page goes on after the time its Refresh header says", async () => {
  const end = b.says("b", titled("the end"), "/end");
  for (const said of [`0;url=${end}`, `0; URL='${end}'`]) {
    const tab = await open(a.says("a", { ...titled("soon"), headers: { refresh: said } }, "/soon"));
    const now = await wait(tab, "the end");
    assert.equal(now.url, end);
    await close(tab);
  }
  const before = a.asked.length;
  const tab = await open(a.says("a", { ...titled("again"), headers: { refresh: "1" } }, "/again"));
  await until(() => a.asked.slice(before).filter(({ path }) => path === "/again").length >= 2, "the page again", 5000);
  await close(tab);
  const never = await open(a.says("a", { ...titled("stays"), headers: { refresh: "0;url=javascript:document.title='ran'" } }, "/stays"));
  await wait(never, "stays");
  await pause(300);
  assert.equal((await state(never)).title, "stays");
  await close(never);
});

test("links and scripts open tabs of their own", async () => {
  const opened = async (act) => {
    const before = await window.evaluate("said.length");
    await act();
    return until(() => window.evaluate(`said.slice(${before}).find(({ is }) => is === "opened")?.tab`), "a new tab", 4000);
  };
  const target = a.says("a", titled("target", `<script>
    const known = opener ? "knows" : "alone";
    document.title = "target " + known + " " + name;
    opener?.postMessage("from the new tab", "*");
    onclick = () => close();
  </script>`), "/target");
  const link = target.replaceAll("&", "&amp;");
  const tab = await open(a.says("a", titled("start", `
    <a href="${link}" target="_blank" ${place(0)}>blank</a>
    <a href="${link}" ${place(60)}>plain</a>
    <button id=b ${place(120)}>open</button>
    <form action="/form" target="_blank" ${place(180)}><input type=hidden name=q value="a b"><button style="width:300px;height:40px">send</button></form>
    <a href="${link}" target="_blank" onclick="event.preventDefault(); document.title = 'kept'" ${place(240)}>kept</a>
    <button id=c ${place(300)}>by a script</button>
    <script>
      b.onclick = () => { const made = window.open("${target}", "named"); document.title = made ? "opened " + made.closed : "none"; };
      c.onclick = () => Object.assign(document.createElement("a"), { href: "${target}", target: "_blank" }).click();
      onmessage = ({ data, source }) => { document.title = data; };
    </script>`)));
  await wait(tab, "start");
  const show = () => window.evaluate(`show("local", ${json(tab)})`);

  const blank = await opened(() => click(20, 20));
  await wait(blank, "target alone");
  await show();
  const aside = await opened(() => click(20, 80, { button: "middle" }));
  await wait(aside, "target alone");
  await show();
  const byKey = await opened(() => click(20, 80, { modifiers: 2 }));
  await wait(byKey, "target alone");
  await show();
  const script = await opened(() => click(20, 140));
  await wait(script, "target knows named");
  await wait(tab, "from the new tab");
  await show();
  const form = await opened(() => click(20, 200));
  await until(() => a.asked.some(({ path, query }) => path === "/form" && query === "?q=a+b"), "the form");
  await show();
  const scripted = await opened(() => click(20, 320));
  await wait(scripted, "target alone");
  await show();
  await click(20, 260);
  await wait(tab, "kept");
  // The page a script opened closes itself.
  await window.evaluate(`show("local", ${json(script)})`);
  await click(400, 300);
  await until(() => window.evaluate(`said.some(({ is, tab }) => is === "closed" && tab === ${json(script)})`), "the tab to close itself");
  for (const one of [tab, blank, aside, byKey, form, scripted]) await close(one);
});

/** What a test does with the tabs that pages open. */
const opened = async (act) => {
  const before = await window.evaluate("said.length");
  await act();
  return until(() => window.evaluate(`said.slice(${before}).find(({ is }) => is === "opened")?.tab`), "a new tab", 4000);
};
const gone = (tab) => until(() => window.evaluate(`said.some(({ is, tab }) => is === "closed" && tab === ${json(tab)})`), `${tab} to close itself`, 4000);
const forget = async () => {
  const before = await window.evaluate("said.length");
  await window.evaluate(`tell("local", { do: "forget" })`);
  await until(() => window.evaluate(`said.slice(${before}).some(({ is }) => is === "forgotten")`), "it to forget");
};

test("who signed in with a website once goes on to others with it", async () => {
  await forget();
  const welcome = () => titled("shop", `<script>const said = new URLSearchParams(location.search); document.title = ["welcome", said.get("code"), said.get("state"), document.cookie].join(" ");</script>`);
  const go = async (host) => {
    const page = titled("start", `<a href="${attribute(id.authorize(a.says(host, welcome(), "/callback"), { state: host }))}" ${place(0)}>Continue</a>`);
    const tab = await open(a.says(host, { ...page, headers: { "set-cookie": `ask=${host}; Path=/; SameSite=Lax` } }));
    await wait(tab, "start");
    await click(20, 20);
    return tab;
  };
  const one = await go("shop");
  await wait(one, "who is there");
  await click(20, 20);
  await wait(one, "welcome ann shop ask=shop");
  assert.match(a.asked.findLast(({ path }) => path === "/callback").headers.cookie, /ask=shop/, "the shop gets its cookie on the way back");
  await close(one);
  const two = await go("books");
  await wait(two, "welcome ann books ask=books");
  assert.equal(id.asked.filter(({ method }) => method === "POST").length, 1, "asked once");
  await close(two);
  // Back with a form (Apple, Microsoft): only the cookies meant for it go along.
  const kept = a.says("mail", titled("came"), "/kept");
  const form = await open(a.says("mail", {
    ...titled("start", `<a href="${attribute(id.authorize(kept, { way: "form" }))}" ${place(0)}>Continue</a>`),
    headers: { "set-cookie": ["lax=1; Path=/; SameSite=Lax", "none=1; Path=/; SameSite=None; Secure"] },
  }));
  await wait(form, "start");
  await click(20, 20);
  await wait(form, "came");
  const got = a.asked.findLast(({ path }) => path === "/kept");
  assert.deepEqual([got.method, got.body, got.headers.cookie], ["POST", "code=ann", "none=1"]);
  await close(form);
});

test("a window to sign in answers the page that opened it", async () => {
  await forget();
  const back = a.says("shop", titled("callback", `<script>opener.done?.(new URLSearchParams(location.search).get("code")); if (opener.done) close();</script>`), "/callback");
  const quiet = a.says("shop", titled("callback"), "/callback");
  const message = id.authorize(back, { way: "message" });
  const ways = {
    // Asks which window it was, and where from.
    "a message": `const made = open(${json(message)}, "signin", "popup,width=500,height=600");
      addEventListener("message", ({ data, origin, source }) => tell(source === made, origin === ${json(id.origin)}, data.code)); follow(made);`,
    "a message to an empty window that is led on": `const made = open("", "signin", "width=500,height=600");
      addEventListener("message", ({ data, origin, source }) => tell(source === made, origin === ${json(id.origin)}, data.code));
      setTimeout(() => { made.location.href = ${json(message)}; }, 50); follow(made);`,
    "a function of the page": `const made = open(${json(id.authorize(back))}, "signin"); window.done = (code) => tell(true, true, code); follow(made);`,
    // Looks again and again where the window is, and may not know while it is elsewhere.
    "a look at its address": `const made = open(${json(id.authorize(quiet))}, "signin"); let refused = false;
      const timer = setInterval(() => { try { const code = new URL(made.location.href).searchParams.get("code"); if (code) { clearInterval(timer); made.close(); tell(refused, true, code); } } catch { refused = true; } }, 20); follow(made);`,
  };
  for (const [name, script] of Object.entries(ways)) {
    if (name === "a look at its address") await forget(); // so that somebody has to say who they are, elsewhere
    const tab = await open(a.says("shop", titled("start", `<button id=b ${place(0)}>Continue</button><script>
      let said = [];
      const tell = (...what) => { said = what; };
      const follow = (made) => { const timer = setInterval(() => { if (made.closed) { clearInterval(timer); setTimeout(() => { document.title = said.join(" ") || "nothing"; }, 100); } }, 20); };
      b.onclick = () => { ${script.replaceAll("</", "<\\/")} };</script>`)));
    await wait(tab, "start");
    const made = await opened(() => click(20, 20));
    if (name === "a message" || name === "a look at its address") {
      await wait(made, "who is there");
      await window.evaluate(`show("local", ${json(made)})`);
      await click(20, 20);
    }
    await gone(made).catch((error) => assert.fail(`${name}: ${error.message}`));
    await wait(tab, "true true ann").catch((error) => assert.fail(`${name}: ${error.message}`));
    await close(tab);
  }
});

test("a sign-in button in a frame works through its own window", async () => {
  await forget();
  const tab = await open(a.says("shop", titled("start", `<iframe src="${id.origin}/button" style="position:fixed;left:0;top:0;border:0;width:300px;height:40px"></iframe>
    <script>const frame = document.querySelector("iframe").contentWindow;
    addEventListener("message", ({ data, origin, source }) => { document.title = [source === frame, origin === ${json(id.origin)}, data.code].join(" "); });</script>`)));
  await wait(tab, "start");
  await pause(300);
  const made = await opened(() => click(20, 20));
  await wait(made, "who is there");
  await window.evaluate(`show("local", ${json(made)})`);
  await click(20, 20);
  await gone(made);
  await wait(tab, "true true ann");
  await close(tab);
});

test("a program on localhost may sign people in with a website", async () => {
  const site = "https://example.com/";
  const tab = await open(a.says("app", titled("start", `<button id=small ${place(0)}>Continue</button><button id=large ${place(60)}>Read</button>
    <button id=back ${place(120)}>back</button><button id=other ${place(180)}>other</button><script>
    let made;
    small.onclick = () => { made = open(${json(site)}, "signin", "width=500,height=600"); };
    large.onclick = () => { open(${json(site)}); };
    back.onclick = () => { made.location.href = "/back"; };
    other.onclick = () => { made.location.href = ${json(b.says("other", titled("other"), "/other"))}; };</script>`)));
  await wait(tab, "start");
  const elsewhere = (one) => window.evaluate(`said.filter(({ is, tab }) => is === "elsewhere" && tab === ${json(one)}).map(({ url }) => url)`);
  const show = () => window.evaluate(`show("local", ${json(tab)})`);
  // The small window shows the website (or that it cannot be reached from here), and stays known to the page.
  const signin = await opened(() => click(20, 20));
  await until(async () => (await state(signin))?.url === site, "the website", 9000);
  assert.deepEqual(await elsewhere(signin), []);
  // Another program is the person's to allow, the one it came from is not.
  await show();
  await click(20, 200);
  await until(async () => (await elsewhere(signin)).length > 0, "the question", 4000);
  assert.match((await elsewhere(signin))[0], /^http:\/\/other\.localhost:\d+\/other/);
  assert.equal((await state(signin)).url, site);
  await click(20, 140);
  await landed(signin, "/back");
  assert.equal((await elsewhere(signin)).length, 1);
  // Said yes, the window goes there.
  await window.evaluate(`tell("local", { do: "open", tab: ${json(signin)}, url: ${json(b.says("other", titled("other"), "/other"))} })`);
  await landed(signin, "/other");
  // A tab of its own is no sign-in: it goes on where websites are.
  await show();
  const large = await opened(() => click(20, 80));
  await until(async () => (await elsewhere(large)).length > 0, "the word", 4000);
  for (const one of [tab, signin, large]) await close(one);
});

test("tabs of a site hear when one of them signs in", async () => {
  const listen = `<script>const heard = [];
    const tell = (what) => { heard.push(what); document.title = heard.sort().join(" "); };
    addEventListener("storage", ({ key, newValue, storageArea, url }) => { if (key === "who") tell("storage:" + newValue + ":" + (storageArea === localStorage) + ":" + new URL(url).pathname); });
    new BroadcastChannel("who").onmessage = ({ data }) => tell("channel:" + data);</script>`;
  const near = await open(a.says("shop", titled("near", listen)));
  const far = await open(a.says("books", titled("far", listen)));
  await wait(near, "near");
  await wait(far, "far");
  await run("shop", `localStorage.setItem("who", "ann"); new BroadcastChannel("who").postMessage("ann"); await pause(200); localStorage.removeItem("who"); return 1;`);
  const { title } = await until(async () => /channel.*storage/.test((await state(near))?.title) && state(near), "the word", 3000);
  assert.match(title, /^channel:ann storage:ann:true:\/run\/\d+/);
  assert.equal((await state(far)).title, "far");
  for (const one of [near, far]) await close(one);
});

test("websites offer ways to sign in that work here", async () => {
  const said = await run("shop", `return {
    passkey: "PublicKeyCredential" in window || typeof PublicKeyCredential !== "undefined",
    browser: "IdentityCredential" in window,
    kept: "PasswordCredential" in window || "FederatedCredential" in window,
    asked: await navigator.credentials?.get({ publicKey: { challenge: new Uint8Array(16) } }).then(() => "came", ({ name }) => name) ?? "none",
  };`);
  assert.deepEqual(said, { passkey: false, browser: false, kept: false, asked: "NotAllowedError" });
});

chromeTest("a page saves files on this device", async () => {
  mkdirSync("/tmp/saved", { recursive: true });
  const begun = [];
  chrome.on(({ method, params }) => {
    if (method === "Browser.downloadWillBegin") begun.push({ id: params.guid, name: params.suggestedFilename });
    if (method === "Browser.downloadProgress") Object.assign(begun.find(({ id }) => id === params.guid) ?? {}, { state: params.state });
  });
  await chrome.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: "/tmp/saved", eventsEnabled: true });
  const file = (told, path) => a.says("a", { headers: { "content-type": "application/zip" }, body: "zip", ...told }, path).replaceAll("&", "&amp;");
  const html = { headers: { "content-type": "text/html", "content-disposition": "attachment; filename=report.html" }, body: "<title>as it is</title><script>1</script>" };
  const tab = await open(a.says("a", titled("start", `
    <a href="${file({ headers: { "content-type": "text/html" }, body: "<title>x</title>" }, "/x/page")}" download="named.html" ${place(0)}>named</a>
    <a href="${file({}, "/x/laporan%20akhir.zip")}" ${place(60)}>by its address</a>
    <a href="${file(html, "/x/report")}" ${place(120)}>by its site</a>
    <button id=b ${place(180)}>made here</button>
    <a href="${file({ status: 404 }, "/x/gone")}" download="gone.zip" ${place(240)}>gone</a>
    <a id=late href="#" ${place(300)}>made on the way</a>
    <a href="${file({}, "/x/kept.zip")}" download onclick="event.preventDefault(); document.title = 'kept'" ${place(360)}>kept</a>
    <a href="${attribute(moved(a, "a", b.says("b", { headers: { "content-type": "application/zip" }, body: "far" }, "/y/release-1.0.zip")))}" ${place(480)}>release</a>
    <a href="${attribute(moved(a, "a", a.says("a", { body: "near" }, "/y/near")))}" download="near.txt" ${place(540)}>near</a>
    <a href="${b.says("b", titled("other site"), "/x/other").replaceAll("&", "&amp;")}" download ${place(420)}>of another site</a>
    <script>
      b.onclick = () => {
        const link = document.createElement("a");
        link.href = URL.createObjectURL(new Blob(["a,b"], { type: "text/csv" }));
        link.download = "table.csv";
        link.click();
        URL.revokeObjectURL(link.href);
      };
      late.onclick = function () { this.href = "data:text/plain,late"; this.download = "late.txt"; };
    </script>`)));
  await wait(tab, "start");
  const saved = async (y, name, content) => {
    await click(20, y);
    const got = await until(() => begun.find((one) => one.name === name && one.state === "completed"), `${name} (${json(begun)})`, 6000);
    assert.equal(readFileSync(`/tmp/saved/${got.name}`, "utf8"), content);
    assert.equal((await state(tab)).loading, false);
  };
  await saved(20, "named.html", "<title>x</title>");
  assert.equal(a.asked.findLast(({ path }) => path === "/x/page").headers.referer?.split("?")[0], a.says("a").split("?")[0], "the site hears which page it was");
  await saved(80, "laporan akhir.zip", "zip");
  await saved(140, "report.html", html.body);
  await saved(200, "table.csv", "a,b");
  await saved(320, "late.txt", "late");
  await saved(500, "release-1.0.zip", "far");
  await saved(560, "near.txt", "near");
  await click(20, 260);
  await until(() => window.evaluate(`said.some(({ is, name }) => is === "unsaved" && name === "gone.zip")`), "a word about the lost file", 4000);
  assert.equal((await state(tab)).title, "start");
  await click(20, 380);
  await wait(tab, "kept");
  await click(20, 440);
  await wait(tab, "other site");
  assert.equal(begun.length, 7, json(begun));
  await close(tab);
});

test("a page writes into an empty tab it opened", async () => {
  const paper = `<title>receipt</title><button id=b ${place(0)}>x</button><a id=l href="/rest">rest</a>
    <script>b.onclick = () => { document.title = ["from", opener.document.title, l.href, localStorage.getItem("kept")].join(" "); }</script>`;
  const page = a.page("a", `
    localStorage.setItem("kept", "yes");
    document.querySelector("#open").onclick = () => {
      const made = window.open("", "paper");
      made.document.write(${json(paper).replaceAll("</", "<\\/")});
      made.document.close();
      document.title = "written";
    };
    document.querySelector("#later").onclick = () => {
      const made = window.open();
      made.opener = null;
      setTimeout(() => { made.location = "goal"; }, 100);
    };
    const blank = document.createElement("iframe");
    document.body.append(blank);
    return [blank.contentWindow.localStorage.getItem("kept"), blank.contentWindow.localStorage.length === localStorage.length];`,
    { html: `<base href="/deep/"><button id=open ${place(0)}>print</button><button id=later ${place(60)}>on</button>` });
  const tab = await open(page.url);
  assert.deepEqual(await result(page), ["yes", true], "a blank frame keeps what its page keeps");
  const opened = async (act) => {
    const before = await window.evaluate("said.length");
    await act();
    return until(() => window.evaluate(`said.slice(${before}).find(({ is }) => is === "opened")?.tab`), "a new tab", 4000);
  };
  const made = await opened(() => click(20, 20));
  await wait(tab, "written");
  const now = await wait(made, "receipt");
  assert.deepEqual([now.url, now.loading], ["", false]);
  await window.evaluate(`show("local", ${json(made)})`);
  await click(20, 20);
  await wait(made, `from written http://a.localhost:${a.port}/rest yes`);
  await window.evaluate(`show("local", ${json(tab)})`);
  const later = await opened(() => click(20, 80));
  await landed(later, "/deep/goal");
  for (const one of [tab, made, later]) await close(one);
});

test("a page goes on by itself, in its own tab and in one it was opened in", async () => {
  const goal = a.says("a", titled("goal"), "/goal");
  const ways = {
    "location =": `location = "${goal}"`,
    "location +=": `history.replaceState(null, "", "/go"); location += "al"`,
    "a location of its own": `const go = (location) => { location = "${goal}"; return location; }; window.location.href = go("x")`,
    "window.location =": `window.location = "${goal}"`,
    "document.location =": `document.location = "${goal}"`,
    "location.href =": `location.href = "${goal}"`,
    "location.assign()": `location.assign("${goal}")`,
    "location.replace()": `location.replace("${goal}")`,
    "location.search =": `history.replaceState(null, "", "/goal"); location.search = "?say={}"`,
    "a form": `const f = document.createElement("form"); f.action = "/goal"; document.body.append(f); f.submit()`,
    "a hash": `onhashchange = () => { if (location.hash === "#on") location.assign("${goal}"); }; location.hash = "on"`,
  };
  // By itself, in its tab.
  for (const [name, script] of Object.entries(ways)) {
    const tab = await open(a.says("a", titled("start", `<script>setTimeout(() => { ${script}; }, 30)</script>`)));
    await landed(tab, "/goal").catch((error) => assert.fail(`${name}: ${error.message}`));
    await close(tab);
  }
  // In a tab that another page opened, knows and sends somewhere.
  const steps = Object.values(ways).map((script) => a.says("a", titled("step", `<script>setTimeout(() => { ${script}; }, 30)</script>`), "/step"));
  const tab = await open(a.says("a", titled("start", `<button ${place(0)}>x</button><script>
    const steps = ${json(steps).replaceAll("</", "<\\/")};
    let n = 0;
    document.querySelector("button").onclick = () => { const made = window.open("", "step" + n); made.location.href = steps[n++]; };
  </script>`)));
  await landed(tab, "/says");
  for (const name of Object.keys(ways)) {
    await window.evaluate(`show("local", ${json(tab)})`);
    const before = await window.evaluate("said.length");
    await click(20, 20);
    const made = await until(() => window.evaluate(`said.slice(${before}).find(({ is }) => is === "opened")?.tab`), "a new tab", 4000);
    await landed(made, "/goal").catch((error) => assert.fail(`in a tab it was opened in, ${name}: ${error.message}`));
    await close(made);
  }
  await close(tab);
});

test("links and forms lead the windows they name", async () => {
  const goal = (name) => a.says("a", titled(name, `<script>if (parent !== window) parent.postMessage(document.title + " " + name, "*")</script>`), "/goal").replaceAll("&", "&amp;");
  const send = `<button style="width:300px;height:40px">send</button>`;
  const field = `<input type=hidden name=q value=1>`;
  // In the tab's own page the windows around it are the tab itself.
  const own = {
    "a link to _top": `<a href="${goal("there")}" target=_top ${place(0)}>x</a>`,
    "a link to _PARENT": `<a href="${goal("there")}" target=_PARENT ${place(0)}>x</a>`,
    "a link a script made": `<button ${place(0)} onclick="const one = Object.assign(document.createElement('a'), { href: '${goal("there")}', target: '_top' }); document.body.append(one); one.click()">x</button>`,
    "a map": `<img usemap="#m" width=300 height=40 src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" ${place(0)}><map name=m><area shape=rect coords="0,0,300,40" href="${goal("there")}" target=_parent></map>`,
    "a base": `<base target=_top><a href="${goal("there")}" ${place(0)}>x</a>`,
    "a form": `<form action="/goal" target=_top ${place(0)}>${field}${send}</form>`,
    "a form's button": `<form action="/goal" ${place(0)}>${field}${send.replace("<button", "<button formtarget=_parent")}</form>`,
    "a form under a base": `<base target=_parent><form action="/goal" ${place(0)}>${field}${send}</form>`,
    "a form a script sends": `<form id=f action="/goal" target=_parent method=get>${field}</form><button ${place(0)} onclick="f.submit()">x</button>`,
  };
  for (const [name, html] of Object.entries(own)) {
    const tab = await open(a.says("a", titled("start", html)));
    await landed(tab, "/says");
    await click(20, 20);
    await landed(tab, "/goal").catch((error) => assert.fail(`${name}: ${error.message}`));
    await close(tab);
  }
  // From a frame they lead the page around it.
  const around = {
    "a link to _top": `<a href="${goal("there")}" target=_top ${place(0)}>x</a>`,
    "a form to _top": `<form action="/goal" target=_top ${place(0)}>${field}${send}</form>`,
    "a form a script sends to _parent": `<form id=f action="/goal" target=_parent>${field}</form><button ${place(0)} onclick="f.submit()">x</button>`,
  };
  for (const [name, html] of Object.entries(around)) {
    const inner = b.says("b", titled("inner", html)).replaceAll("&", "&amp;");
    const tab = await open(a.says("a", titled("start", `<iframe src="${inner}" style="position:fixed;inset:0;border:0;width:600px;height:300px"></iframe>`)));
    await landed(tab, "/says");
    await pause(100);
    await click(20, 20);
    await landed(tab, "/goal").catch((error) => assert.fail(`from a frame, ${name}: ${error.message}`));
    await close(tab);
  }
  // A frame without a name, led by one in it.
  const deep = a.says("a", titled("deep", `<form id=f action="${goal("led")}" method=post target=_parent></form><script>f.submit()</script>`)).replaceAll("&", "&amp;");
  const middle = a.says("a", titled("middle", `<iframe src="${deep}"></iframe>`)).replaceAll("&", "&amp;");
  assert.equal((await run("a", `return (await message(3000))?.data;`, { html: `<iframe src="${middle}"></iframe>` })), "led ");
  // A form that a script sends to a tab of its own.
  const tab = await open(a.says("a", titled("start", `<form id=f action="/says" target=_blank method=post><input type=hidden name=x value="1 2"></form>
    <button ${place(0)} onclick="f.submit(); document.title = 'sent'">x</button><script>f.submit()</script>`)));
  await wait(tab, "start");
  const before = await window.evaluate("said.length");
  const opened = () => window.evaluate(`said.slice(${before}).filter(({ is }) => is === "opened").map(({ tab }) => tab)`);
  await click(20, 20);
  await wait(tab, "sent");
  const [made] = await until(async () => (await opened()).length > 0 && opened(), "a new tab", 4000);
  await until(() => a.asked.some(({ path, method, body }) => path === "/says" && method === "POST" && body === "x=1+2"), "the form");
  assert.equal(a.asked.filter(({ body }) => body === "x=1+2").length, 1, "only for the click");
  for (const one of [tab, made]) await close(one);
});

test("a form that leads into a hidden frame leaves the tab where it is", async () => {
  const pixel = a.says("a", { headers: { "content-type": "image/svg+xml" }, body: '<svg xmlns="http://www.w3.org/2000/svg"/>' }, "/pixel");
  const start = a.says("a", titled("start", `<iframe name=hidden hidden></iframe>
    <form id=f method=post action="${pixel.replaceAll("&", "&amp;")}" target=hidden><input name=q value=1></form>
    <button id=b ${place(0)}>send</button><a href="${pixel.replaceAll("&", "&amp;")}" ${place(60)}>picture</a>
    <script>b.onclick = () => { f.submit(); document.title = "sent"; }</script>`));
  const tab = await open(start);
  await wait(tab, "start");
  await click(20, 20);
  await wait(tab, "sent");
  await until(() => a.asked.some(({ path, method }) => path === "/pixel" && method === "POST"), "the form");
  await pause(400);
  assert.equal((await state(tab)).url, start);
  // A picture opened as a page has an address, too, and Back leads out of it.
  await click(20, 80);
  await until(async () => (await state(tab)).url === pixel, "the picture");
  assert.equal((await state(tab)).back, true);
  await window.evaluate(`tell("local", { do: "back", tab: ${json(tab)} })`);
  await wait(tab, "start");
  await close(tab);
});

test("an address of the other place goes to the window", async () => {
  const tab = await open(a.says("a", titled("start", `<a href="https://example.com/x?y=1" ${place(0)}>out</a>`)));
  await wait(tab, "start");
  const start = await window.evaluate("said.length");
  await click(20, 20);
  const news = await until(() => window.evaluate(`said.slice(${start}).find(({ is }) => is === "elsewhere")`), "the word");
  assert.deepEqual(news, { place: "local", is: "elsewhere", tab, url: "https://example.com/x?y=1" });
  assert.equal((await state(tab)).title, "start");
  await close(tab);
  // So does one that another address leads to.
  const before = await window.evaluate("said.length");
  const way = moved(a, "a", "https://example.com/z");
  const led = await open(way);
  const more = await until(() => window.evaluate(`said.slice(${before}).find(({ is }) => is === "elsewhere")`), "the word");
  assert.deepEqual(more, { place: "local", is: "elsewhere", tab: led, url: "https://example.com/z", from: way });
  await close(led);
});

test("a program that listens on ::1 alone opens, too", async () => {
  const six = await startProgram("::1");
  const page = six.page("localhost", "return location.href;");
  const url = page.url.replace("localhost.localhost", "localhost");
  const tab = await open(url);
  assert.equal(await result(page), url);
  await close(tab);
  six.stop();
});

test("a page that cannot be reached says why", async () => {
  const gone = await startProgram();
  gone.stop();
  const tab = await open(`http://localhost:${gone.port}/`);
  const now = await wait(tab, `localhost:${gone.port} has not answered`);
  assert.equal(now.url, `http://localhost:${gone.port}/`);
  await close(tab);
  // Ports the relay keeps closed.
  const ssh = await open("http://localhost:22/");
  await wait(ssh, "localhost:22 stays closed");
  await close(ssh);
});

test("cookies outlive the window, and can be forgotten", async () => {
  const again = async () => {
    await chrome.send("Page.navigate", { url: `http://localhost:${port}/` }, window.sessionId);
    await until(() => window.evaluate("typeof start === 'function'"), "the window");
    await window.evaluate('Promise.all([start("local", ["web", "local"]), start("web", ["web"])])');
  };
  await run("k", `document.cookie = "kept=1; path=/; max-age=3600"; localStorage.kept = "1";`);
  await pause(300);
  await again();
  // A reload past every cache leaves the service worker out at first.
  await chrome.send("Page.reload", { ignoreCache: true }, window.sessionId);
  await pause(300);
  await until(() => window.evaluate("typeof start === 'function'"), "the window");
  await window.evaluate('Promise.all([start("local", ["web", "local"]), start("web", ["web"])])');
  assert.deepEqual(await run("k", `return [document.cookie, localStorage.kept];`), ["kept=1", "1"]);
  await window.evaluate('tell("local", { do: "forget" })');
  await until(() => window.evaluate('said.some(({ is }) => is === "forgotten")'), "it to forget");
  assert.deepEqual(await run("k", `return [document.cookie, localStorage.kept ?? null];`), ["", null]);
  await again();
  assert.deepEqual(await run("k", `return [document.cookie, localStorage.kept ?? null];`), ["", null]);
});

chromeTest("pages go on after the browser stopped the service worker, or the relay went away", async () => {
  await chrome.send("ServiceWorker.enable", {}, [...window.sessions.keys()].at(-1)).catch(() => {});
  const page = a.page("a", `
    const text = async () => (await fetch("/says?say=" + encodeURIComponent('{"body":"here"}'))).text();
    const before = await text();
    window.go = false;
    addEventListener("message", () => { window.go = true; });
    document.title = "ready";
    while (!window.go) await pause(50);
    return [before, await text()];`, { html: `<button onclick="postMessage(1)" ${place(0)}>go</button>` });
  const tab = await open(page.url);
  await wait(tab, "ready");
  const stopped = [];
  for (const { targetId, type } of (await chrome.send("Target.getTargets")).targetInfos) {
    if (type !== "service_worker") continue;
    await chrome.send("Target.closeTarget", { targetId });
    stopped.push(targetId);
  }
  assert.ok(stopped.length > 0, "a service worker was running");
  await pause(300);
  await click(20, 20);
  assert.deepEqual(await result(page), ["here", "here"]);
  await close(tab);

  // The relay's line breaks and a new one takes its place.
  await window.evaluate('(sockets.local.close(), tell("local", { do: "relay-gone", place: "local" }))');
  const waits = a.page("a", `return "here";`);
  const later = await open(waits.url);
  await pause(400);
  await window.evaluate('bridge("local").then((port) => { ports.local.postMessage({ do: "relay", place: "local" }, [port]); })');
  assert.equal(await result(waits), "here");
  await close(later);
});
