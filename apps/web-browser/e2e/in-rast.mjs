// The package as people meet it: sign in to RAST, open RAST Browser, give it
// its addresses, and browse localhost (and real websites with REAL=1).
// ONLY names the parts to run after the setup: tabs, devices, people, real.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { openPage, pause, startChrome, until } from "./chrome.mjs";
import { startProgram } from "./programs.mjs";

const { RAST_PORT, APPS_PORT, PASSWORD, HEAD, LOGS } = process.env;
const parts = (process.env.ONLY || "tabs,devices,people").split(",");
const RAST = `http://localhost:${RAST_PORT}`;
const WEB = `http://browser.localhost:${APPS_PORT}`;
const LOCAL = `http://browser-local.localhost:${APPS_PORT}`;
const json = JSON.stringify;
const shop = await startProgram();
const chrome = await startChrome({
  args: [...(HEAD ? [] : ["--headless=new"]), "--disable-gpu", "--window-size=1400,900"],
});
let failed = 0;
let shot = 0;
/** The desk used last: a picture of it is kept when a step fails. */
let last;

/** RAST in a page of its own, signed in, with what a person does there. */
async function desk(name, password, context) {
  const page = await openPage(chrome, "about:blank", context);
  const ask = (expression) => page.evaluate(expression);
  const send = (method, params = {}) => chrome.send(method, params, page.sessionId);
  const it = {
    page,
    ask,
    send,
    picture: async (what) => {
      await pause(350);
      const { data } = await send("Page.captureScreenshot", { format: "png" });
      writeFileSync(`/out/${String(++shot).padStart(2, "0")}-${what}.png`, Buffer.from(data, "base64"));
    },
    /** Put text into a field the way a person does. */
    type: async (selector, text) => {
      const field = `document.querySelector(${json(selector)})`;
      await until(async () => {
        await ask(`(${field}.focus(), ${field}.select?.())`);
        await pause(60);
        if (!(await ask(`document.activeElement === ${field}`))) return false;
        await send("Input.insertText", { text });
        return ask(`${field}.value === ${json(text)}`);
      }, `${text} in ${selector}`, 5000);
    },
    key: async (key, code, more = {}) => {
      for (const type of ["keyDown", "keyUp"]) {
        await send("Input.dispatchKeyEvent", { type, key, code: key, windowsVirtualKeyCode: code, ...(type === "keyDown" && key === "Enter" ? { text: "\r" } : {}), ...more });
      }
    },
    /** Where a thing with this text is, once it shows. */
    find: (selector, text) =>
      until(
        () =>
          ask(`(() => { const all = [...document.querySelectorAll(${json(selector)})].filter((one) => ${text ? `one.textContent.includes(${json(text)})` : "true"} && one.offsetParent);
            const one = all.at(-1); if (!one) return null; const box = one.getBoundingClientRect(); return [box.x + box.width / 2, box.y + box.height / 2]; })()`),
        `${selector} ${text ?? ""}`,
        6000,
      ),
    press: async ([x, y], button = "left") => {
      await send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
      for (const type of ["mousePressed", "mouseReleased"]) await send("Input.dispatchMouseEvent", { type, x, y, button, clickCount: 1 });
    },
    click: async (selector, text, button) => it.press(await it.find(selector, text), button),
    text: (selector) => ask(`document.querySelector(${json(selector)})?.textContent ?? null`),
    has: (selector, what = selector, ms = 8000) => until(() => ask(`!!document.querySelector(${json(selector)})`), what, ms),
    go: async (address) => {
      await it.type(".rwb-address", address);
      await it.key("Enter", 13);
    },
    /** The names on the tabs, the one in front with a star before it. */
    tabs: () => ask(`[...document.querySelectorAll(".rwb-tab")].map((one) => (one.classList.contains("active") ? "*" : "") + one.querySelector(".rwb-tab-name").textContent)`),
    title: (text, ms = 15_000) =>
      until(() => ask(`document.querySelector(".rwb-tab.active .rwb-tab-name")?.textContent.includes(${json(text)})`), `a tab called ${text}`, ms),
    api: (method, path, body) =>
      ask(`(async () => { const { csrfToken } = await (await fetch("/api/auth/me")).json().catch(() => ({}));
        const answer = await fetch(${json(path)}, { method: ${json(method)}, headers: { "content-type": "application/json", "x-csrf-token": csrfToken ?? "" }, body: ${body === undefined ? "undefined" : json(json(body))} });
        return [answer.status, await answer.json().catch(() => null)]; })()`),
  };
  last = it;
  await send("Page.navigate", { url: RAST });
  await until(() => ask(`!!document.querySelector("input[type=password]") || !!document.querySelector(".taskbar")`), "the sign-in page");
  if (await ask(`!!document.querySelector("input[type=password]")`)) {
    await it.type("input[autocomplete=username], input[name=username]", name);
    await it.type("input[type=password]", password);
    for (let tries = 0; tries < 4 && !(await ask(`!!document.querySelector(".taskbar")`)); tries++) {
      await it.key("Enter", 13);
      await it.has(".taskbar", "the desktop", 4000).catch(() => {});
    }
  }
  await it.has(".taskbar", "the desktop", 20_000);
  return it;
}

/** Open the app as a person does: the desktop's search, its name, Enter. */
async function openApp(it) {
  await pause(400);
  await it.ask(`document.querySelector('[aria-label*="Start"], .start-button, .taskbar button')?.click()`);
  await pause(300);
  await it.send("Input.insertText", { text: "RAST Browser" });
  await pause(400);
  await it.key("Enter", 13);
  await it.has(".app-rwb", "the window");
}

let me;
const step = async (name, run) => {
  const began = Date.now();
  try {
    const said = await run();
    if (process.env.PICS) await last?.picture(name.replace(/\W+/g, "-").slice(0, 40));
    console.log(`ok   ${name} (${Date.now() - began} ms)${said === undefined ? "" : `: ${json(said)}`}`);
  } catch (error) {
    failed += 1;
    console.log(`FAIL ${name}: ${error.message}`);
    await last?.picture(`failed-${name.replace(/\W+/g, "-").slice(0, 40)}`).catch(() => {});
  }
};
/** What a visitor of an address gets, without a browser or a sign-in. */
const visit = (host, path) =>
  new Promise((resolve, reject) => {
    request({ port: APPS_PORT, host: "127.0.0.1", path, headers: { host: `${host}:${APPS_PORT}` } }, (reply) => {
      let all = "";
      reply.on("data", (data) => (all += data)).on("end", () => resolve({ status: reply.statusCode, headers: reply.headers, text: all }));
    })
      .on("error", reject)
      .end();
  });

await step("an administrator gives the browser its addresses", async () => {
  me = await desk("boss", PASSWORD);
  await openApp(me);
  await me.click(".rwb-notice .btn", "Choose them");
  await me.has(".rwb-setup");
  const names = await me.ask(`[...document.querySelectorAll(".rwb-setup input")].map((one) => one.value)`);
  assert.deepEqual(names, ["browser.localhost", "browser-local.localhost"]);
  await me.click(".modal button", "Use these");
  await me.has(".rwb-start", "the start page");
});

if (parts.includes("tabs")) {
  await step("the start page lists programs on localhost, without RAST's own ports", async () => {
    const found = await until(async () => {
      const all = await me.ask(`[...document.querySelectorAll(".rwb-port-address")].map((one) => one.textContent)`);
      return all.includes(`localhost:${shop.port}`) && all;
    }, "the test's program", 9000);
    assert.ok(!found.includes(`localhost:${RAST_PORT}`) && !found.includes(`localhost:${APPS_PORT}`));
    await me.picture("start");
    return found.length;
  });
  await step("a localhost page opens by its port", async () => {
    const answer = shop.page("a", `document.cookie = "kept=1; max-age=9999"; document.title = "Shop"; return [location.host, document.cookie];`, {
      html: `<a id="new" target="_blank" href="/says?say=${encodeURIComponent(json({ body: "<title>Second</title>two" }))}" style="font-size:40px">Another tab</a>
        <p><a id="save" download="notes.txt" href="/bytes/300000" style="font-size:40px">Save</a></p>`,
    });
    await me.go(answer.url.replace("a.localhost", "localhost"));
    assert.deepEqual(await Promise.race([answer.value, pause(12_000)]), [`localhost:${shop.port}`, "kept=1"]);
    await me.title("Shop");
    await me.picture("localhost");
  });
  const inPage = (expression, which = `!!document.querySelector("#new")`) => me.page.inFrame(LOCAL, which, expression);
  /** Where a thing in the framed page is on the screen. */
  const placeOf = async (selector) => {
    const [x, y] = await inPage(`(() => { const box = document.querySelector(${json(selector)}).getBoundingClientRect(); return [box.x + box.width / 2, box.y + box.height / 2]; })()`);
    const [left, top] = await me.ask(`(() => { const box = document.querySelector(".rwb-place.shown").getBoundingClientRect(); return [box.x, box.y]; })()`);
    return [left + x, top + y];
  };
  await step("a link opens a tab in front, a middle click one behind", async () => {
    await me.press(await placeOf("#new"));
    await until(async () => (await me.tabs()).join() === "Shop,*Second", "the second tab in front");
    await me.click(".rwb-tab", "Shop");
    await me.press(await placeOf("#new"), "middle");
    await until(async () => (await me.tabs()).join() === "*Shop,Second,Second", "a third tab behind");
    await me.click(".rwb-tab:nth-child(2)", undefined, "middle");
    await until(async () => (await me.tabs()).join() === "*Shop,Second", "the second tab closed");
    return me.tabs();
  });
  await step("a file is saved on this device", async () => {
    mkdirSync("/tmp/saved");
    await chrome.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: "/tmp/saved", eventsEnabled: true });
    const saved = new Promise((resolve) => {
      let name = "";
      chrome.on(({ method, params }) => {
        if (method === "Browser.downloadWillBegin") name = params.suggestedFilename;
        if (method === "Browser.downloadProgress" && params.state !== "inProgress") resolve([name, params.state, params.receivedBytes]);
      });
    });
    await me.press(await placeOf("#save"));
    const got = await Promise.race([saved, pause(6000)]);
    assert.deepEqual(got, ["notes.txt", "completed", 300_000]);
    await until(() => me.ask(`!document.querySelector(".rwb-tab.active .spinner")`), "the tab at rest");
    assert.deepEqual(await me.tabs(), ["*Shop", "Second"]);
  });
  await step("RAST's own ports stay closed", async () => {
    await me.go(`localhost:${RAST_PORT}`);
    await me.title(`localhost:${RAST_PORT} stays closed`);
    await me.go(`localhost:${APPS_PORT}`);
    await me.title(`localhost:${APPS_PORT} stays closed`);
    await me.picture("closed");
    await me.click(".rwb-toolbar [title=Back]");
    await me.title(`localhost:${RAST_PORT}`);
    await me.click(".rwb-toolbar [title=Back]");
    await me.title("Shop");
  });
  await step("a favorite is kept, renamed and removed", async () => {
    await me.click(".rwb-star");
    await until(async () => (await me.api("GET", "/api/webbrowser/settings"))[1].favorites.length === 5, "five favorites");
    await me.click(".rwb-strip > .rwb-icon");
    await me.click(".rwb-tile", "Shop", "right");
    await me.click("[role=menuitem], .context-menu button", "Rename");
    await me.has(".modal input");
    await me.type(".modal input", "My shop");
    if (process.env.PICS) await me.picture("rename");
    await me.click(".modal button", "Rename");
    if (process.env.PICS) await me.picture("renamed");
    await me.find(".rwb-tile", "My shop");
    await me.picture("favorites");
    await me.click(".rwb-tile", "My shop", "right");
    await me.click("[role=menuitem], .context-menu button", "Remove");
    await until(async () => (await me.api("GET", "/api/webbrowser/settings"))[1].favorites.length === 4, "four favorites");
  });
  await step("Local lists the programs", async () => {
    await me.click(".rwb-local");
    await me.find("[role=menuitem], .context-menu button", `localhost:${shop.port}`);
    await me.picture("local");
    await me.key("Escape", 27);
  });
  await step("the search engine changes, and browsing data is forgotten", async () => {
    await me.click(".rwb-tab", "Shop");
    assert.equal(await inPage("document.cookie"), "kept=1");
    await me.click(".rwb-toolbar [title=More]");
    await me.click("[role=menuitem], .context-menu button", "Settings");
    await me.has(".rwb-lines");
    await me.picture("settings");
    await me.ask(`(() => { const one = document.querySelector(".rwb-lines select"); one.value = "duckduckgo"; one.dispatchEvent(new Event("change", { bubbles: true })); })()`);
    await until(async () => (await me.api("GET", "/api/webbrowser/settings"))[1].search === "duckduckgo", "the new search engine");
    await me.click(".rwb-lines .btn", "Forget");
    await pause(200);
    await me.click(".modal:not(:has(.rwb-lines)) button", "Forget");
    // The tab in front loads again: what its page set is set again, by a page that begins anew.
    await me.ask(`[...document.querySelectorAll(".modal button")].find((one) => one.textContent === "Done")?.click()`);
    await me.title("Shop");
    await until(async () => (await me.tabs()).length === 3, "the tabs again");
    return me.tabs();
  });
  await step("the window looks right when it is dark, and narrow", async () => {
    await me.click(".rwb-strip > .rwb-icon");
    await me.ask(`document.documentElement.dataset.theme = "dark"`);
    await me.picture("dark");
    await me.click(".rwb-tab", "Shop");
    await me.ask(`(() => { const one = document.querySelector(".window:has(.app-rwb)"); one.style.width = "460px"; one.style.height = "420px"; })()`);
    await me.picture("narrow");
    await me.ask(`document.documentElement.dataset.theme = "light"`);
  });
  await step("the tabs come back after a reload of RAST", async () => {
    const before = await me.tabs();
    await pause(1500);
    await me.send("Page.reload");
    await until(async () => (await me.tabs()).length > 1, "the window again", 15_000);
    await pause(500);
    await me.press([700, 20]);
    await me.title("Shop");
    return { before, after: await me.tabs() };
  });
}

if (parts.includes("devices")) {
  await step("on the account's other devices the window waits for somebody", async () => {
    const { browserContextId } = await chrome.send("Target.createBrowserContext");
    const other = await desk("boss", PASSWORD, browserContextId);
    await pause(11_000); // whoever signed in there is gone
    const answer = shop.page("a", `document.title = "Shop";`);
    await me.go(answer.url.replace("a.localhost", "localhost"));
    await me.title("Shop");
    const loads = () => shop.asked.filter(({ path }) => path.startsWith("/run/")).length;
    await until(async () => (await other.tabs()).join() === "*Shop", "the same window there", 15_000);
    await pause(1500);
    assert.equal(loads(), 1, "the page is loaded on the device in use");
    await other.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 300, y: 300 });
    await until(() => loads() === 2, "its page once somebody moves the mouse there");
    await other.title("Shop");
  });
}

if (parts.includes("people")) {
  await step("a stranger at the browser's addresses gets a page that does nothing", async () => {
    for (const host of ["browser.localhost", "browser-local.localhost"]) {
      const { status, headers, text } = await visit(host, "/");
      assert.deepEqual([status, headers["set-cookie"], text.includes("opens in RAST")], [200, undefined, true]);
      for (const path of ["/api/auth/me", "/api/webbrowser/settings", "/api/webbrowser/ports", "/api/webbrowser/local", "/..%2f..%2frast.db", "/%2e%2e/ui/app.js"]) {
        assert.equal((await visit(host, path)).status, 404, path);
      }
    }
    // A link into it opens in a tab of the device's own browser: no way out from there.
    const { browserContextId } = await chrome.send("Target.createBrowserContext");
    const alone = await openPage(chrome, `${LOCAL}/~/sj/web/x/http%3A%2F%2Flocalhost%3A${shop.port}%2F`, browserContextId);
    await pause(1200);
    const text = await alone.evaluate("document.body?.innerText ?? ''");
    assert.ok(!text.includes("GET"), text);
    return text.slice(0, 80);
  });
  await step("an ordinary account browses websites, and localhost stays with administrators", async () => {
    const password = `Guest-${PASSWORD}`;
    const [made] = await me.api("POST", "/api/users", { username: "guest", password, role: "user", mustChangePassword: false, appRules: [{ appId: "web-browser", rule: "allow" }] });
    assert.equal(made, 200);
    const { browserContextId } = await chrome.send("Target.createBrowserContext");
    const guest = await desk("guest", password, browserContextId);
    await openApp(guest);
    await guest.has(".rwb-start", "the start page");
    assert.equal(await guest.ask(`document.querySelector(".rwb-local").hidden`), true);
    assert.equal(await guest.ask(`document.querySelectorAll(".rwb-port").length`), 0);
    const asked = shop.asked.length;
    await guest.go(`localhost:${shop.port}`);
    await until(() => guest.ask(`document.body.innerText.includes("localhost opens for administrators")`), "a word about it");
    await guest.picture("guest");
    const [status] = await guest.api("GET", "/api/webbrowser/ports");
    assert.equal(status, 403);
    // The relay to localhost refuses them, whoever asks it.
    const said = await guest.ask(`new Promise(async (resolve) => {
      const { csrfToken } = await (await fetch("/api/auth/me")).json();
      const socket = new WebSocket("ws://" + location.host + "/api/webbrowser/local");
      const all = [];
      socket.onopen = () => socket.send(JSON.stringify({ type: "rast.start", csrf: csrfToken }));
      socket.onmessage = ({ data }) => all.push(typeof data === "string" ? data : "bytes");
      socket.onclose = ({ code }) => resolve([...all, code]);
      setTimeout(() => resolve([...all, "open"]), 4000);
    })`);
    assert.ok(!said.includes("open") && !said.includes("bytes"), json(said));
    assert.equal(shop.asked.length, asked, "nothing reached localhost");
    // Nor do they choose the browser's addresses.
    const [put] = await guest.api("PUT", "/api/appsites/web-browser", { addresses: { web: "a.localhost", local: "b.localhost" } });
    assert.equal(put, 403);
    return said;
  });
}

if (parts.includes("real")) {
  await step("a website", async () => {
    await me.go("example.com");
    await me.title("Example Domain");
    await me.picture("website");
  });
  await step("a website reaches localhost only when the person lets it", async () => {
    const asked = shop.asked.length;
    const lead = () => me.page.inFrame(WEB, `document.title === "Example Domain"`, `(() => { const link = document.createElement("a"); link.href = "http://localhost:${shop.port}/says"; document.body.append(link); setTimeout(() => link.click(), 0); })()`);
    await lead();
    await me.has(".modal", "the question");
    await me.picture("question");
    await me.click(".modal button", "Cancel");
    await pause(800);
    assert.equal(shop.asked.length, asked);
    await me.title("Example Domain");
    await lead();
    await me.click(".modal button", "Open");
    await until(() => shop.asked.length > asked, "the page on localhost");
    await me.title(`localhost:${shop.port}`);
    await me.click(".rwb-toolbar [title=Back]");
    await me.title("Example Domain");
  });
  await step("a website framed by a localhost page stays out of localhost", async () => {
    const answer = shop.page("a", `const frame = document.querySelector("iframe"); await loaded(frame); return (await fetch("/says")).status;`, {
      html: `<iframe src="https://example.com/"></iframe>`,
    });
    await me.go(answer.url.replace("a.localhost", "localhost"));
    assert.equal(await Promise.race([answer.value, pause(12_000)]), 200, "the page itself reaches it");
    const asked = shop.asked.length;
    const said = await me.page.inFrame(LOCAL, `document.title === "Example Domain"`, `(async () => {
      const all = [];
      for (const go of [
        () => fetch("http://localhost:${shop.port}/stolen", { mode: "no-cors" }).then(() => "came"),
        () => new Promise((resolve, reject) => { const one = new Image(); one.onload = () => resolve("came"); one.onerror = () => reject(new Error("refused")); one.src = "http://localhost:${shop.port}/stolen.png"; }),
        () => new Promise((resolve, reject) => { const one = new WebSocket("ws://localhost:${shop.port}/stolen"); one.onopen = () => resolve("came"); one.onerror = () => reject(new Error("refused")); }),
        () => new Promise((resolve) => { const one = document.createElement("iframe"); one.onload = () => resolve("shown"); one.src = "http://localhost:${shop.port}/stolen"; document.body.append(one); }),
      ]) all.push(await go().catch(() => "refused"));
      return all;
    })()`);
    assert.deepEqual(said, ["refused", "refused", "refused", "shown"]);
    assert.equal(shop.asked.length, asked, "nothing of it reached localhost");
  });
  await step("YouTube", async () => {
    await me.go("https://www.youtube.com/watch?v=aqz-KE-bpKQ");
    await me.title("Big Buck Bunny", 25_000);
    const playing = await until(
      () => me.page.inFrame(WEB, `!!document.querySelector("video")?.currentTime`, `(() => { const one = document.querySelector("video"); return one.currentTime > 5 && [one.videoWidth, one.videoHeight, one.muted, Math.round(one.currentTime)]; })()`),
      "a video that plays",
      25_000,
    );
    await me.picture("youtube");
    return playing;
  });
  await step("a search", async () => {
    await me.go("cuaca jakarta");
    await me.title("cuaca jakarta", 20_000);
    await pause(2500);
    await me.picture("search");
  });
}
if (LOGS) for (const line of last.page.logs.slice(-30)) if (!/quirky|focus-without/.test(line)) console.log(`log: ${line.slice(0, 300)}`);
chrome.stop();
shop.stop();
console.log(failed ? `${failed} failed` : "all ok");
process.exit(failed ? 1 : 0);
