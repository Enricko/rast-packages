// The package as people meet it: sign in to RAST, open RAST Browser, give it
// its addresses, and browse localhost (and real websites with REAL=1).
// ONLY names the parts to run after the setup: tabs, links, signin, devices, people, real, google.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { openPage, pause, startChrome, until } from "./chrome.mjs";
import { startProgram, startSignIn } from "./programs.mjs";

const { RAST_PORT, APPS_PORT, PASSWORD, HEAD, LOGS } = process.env;
const parts = (process.env.ONLY || "tabs,links,signin,devices,people").split(",");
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
    press: async ([x, y], button = "left", modifiers = 0) => {
      await send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
      for (const type of ["mousePressed", "mouseReleased"]) await send("Input.dispatchMouseEvent", { type, x, y, button, modifiers, clickCount: 1 });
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

/** A tab of the device's own browser that shows an address; it is closed again. */
async function tabOutside(it, address, context) {
  const { targetId } = await until(async () => {
    const { targetInfos } = await chrome.send("Target.getTargets");
    return targetInfos.find(({ type, url, browserContextId }) => type === "page" && url.startsWith(address) && (!context || browserContextId === context));
  }, `a tab at ${address}`, 8000);
  await chrome.send("Target.closeTarget", { targetId });
  await it.send("Page.bringToFront");
}
/** Put a link into an app's window, or into a page framed there, as big as a thumb. */
const link = (it, app, id, href, framed = "") =>
  it.ask(`(() => {
    const page = ${framed ? `document.getElementById(${json(framed)}).contentDocument` : "document"};
    const one = page.createElement("a");
    Object.assign(one, { id: ${json(id)}, className: "test-link", href: ${json(href)}, target: "_blank", rel: "noopener noreferrer", textContent: ${json(id)} });
    one.style.cssText = "position:absolute;z-index:99;left:20px;font-size:32px;background:#fff;top:" + (60 + 50 * page.querySelectorAll(".test-link").length) + "px";
    ${framed ? "page.body" : `page.querySelector('.window[data-app-id="${app}"] .app')`}.append(one);
  })()`);

if (parts.includes("links")) {
  const titled = (title) => `http://localhost:${shop.port}/says?say=${encodeURIComponent(json({ body: `<title>${title}</title>${title}` }))}`;
  const windows = () => me.ask(`[document.querySelectorAll(".window:has(.app-rwb)").length, !!document.querySelector(".window.is-focused .app-rwb")]`);
  const shut = async () => {
    await me.ask(`document.querySelectorAll(".window:has(.app-rwb) .win-control-close").forEach((one) => one.click())`);
    await until(async () => (await windows())[0] === 0, "no window of the browser");
  };
  await step("a link in an app opens in RAST Browser", async () => {
    await shut();
    await me.ask(`rast.openApp("notepad")`);
    await me.has('.window[data-app-id="notepad"] .app', "Notepad");
    for (const name of ["One", "Two", "Three"]) await link(me, "notepad", name, titled(name));
    await me.click("#One");
    await me.title("One");
    assert.deepEqual(await windows(), [1, true]);
    return me.tabs();
  });
  await step("the next ones go to the window that is open, also from the taskbar", async () => {
    await me.ask(`document.querySelector('.window[data-app-id="notepad"] .win-title').dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }))`);
    assert.deepEqual(await windows(), [1, false]);
    await me.click("#Two");
    await me.title("Two");
    assert.deepEqual([await me.tabs(), await windows()], [["One", "*Two"], [1, true]]);
    await me.ask(`document.querySelector(".window:has(.app-rwb) .win-control-minimize").click()`);
    await me.click("#Three");
    await me.title("Three");
    assert.deepEqual([await me.tabs(), await windows()], [["One", "Two", "*Three"], [1, true]]);
    assert.equal(await me.ask(`!!document.querySelector(".window.is-minimized")`), false);
  });
  await step("two at once with no window open meet in one", async () => {
    await shut();
    await me.press(await me.find("#One"));
    await me.ask(`document.getElementById("Two").click()`);
    await me.title("Two");
    assert.deepEqual([(await me.tabs()).length, await windows()], [2, [1, true]]);
    // The one behind opens when it is looked at.
    await me.click(".rwb-tab:nth-child(1)");
    await me.title("One");
    assert.deepEqual(await me.tabs(), ["*One", "Two"]);
  });
  await step("an app's new tab, and a link in a frame of RAST's address", async () => {
    await me.ask(`window.open(${json(titled("Four"))}, "_blank", "noopener") === null`);
    await me.title("Four");
    await me.ask(`document.querySelector(".window:has(.app-rwb) .win-control-minimize").click()`);
    await me.ask(`new Promise((loaded) => { const one = document.createElement("iframe"); one.id = "framed"; one.src = "/healthz"; one.onload = loaded;
      one.style.cssText = "position:absolute;z-index:98;left:300px;top:60px;width:300px;height:200px;background:#eee"; document.querySelector('.window[data-app-id="notepad"] .app').append(one); }).then(() => 1)`);
    await link(me, "notepad", "Five", titled("Five"), "framed");
    await me.press(await me.ask(`(() => { const a = document.getElementById("framed").getBoundingClientRect(), b = document.getElementById("framed").contentDocument.getElementById("Five").getBoundingClientRect(); return [a.x + b.x + b.width / 2, a.y + b.y + b.height / 2]; })()`));
    await me.title("Five");
    return me.tabs();
  });
  await step("a click with Ctrl is for the device's own browser", async () => {
    const before = await me.tabs();
    await me.ask(`document.querySelector(".window:has(.app-rwb) .win-control-minimize").click()`);
    await me.press(await me.find("#Three"), "left", 2);
    await tabOutside(me, titled("Three"));
    assert.deepEqual(await me.tabs(), before);
  });
  await step("localhost is not offered outside, a website is", async () => {
    await me.ask(`rast.wm.reveal(rast.wm.findWindow("web-browser").id)`);
    const offered = async () => {
      await me.click(".rwb-toolbar [title=More]");
      const [x, y] = await me.find("[role=menuitem], .context-menu button", "Open in your own browser");
      const open = await me.ask(`!document.elementFromPoint(${x}, ${y}).closest("button, [role=menuitem]").matches(":disabled, [aria-disabled=true]")`);
      if (process.env.PICS) await me.picture(`more-${open}`);
      if (open) await me.press([x, y]);
      else await me.key("Escape", 27);
      return open;
    };
    assert.equal(await offered(), false);
    await me.go("http://website.invalid/page");
    await until(() => me.ask(`document.querySelector(".rwb-address").value.includes("website.invalid")`), "the website's address");
    assert.equal(await offered(), true);
    await tabOutside(me, "http://website.invalid/page");
  });
  await step("an ordinary account's links to localhost stay with the device", async () => {
    const password = `Reader-${PASSWORD}`;
    const [made] = await me.api("POST", "/api/users", { username: "reader", password, role: "user", mustChangePassword: false, appRules: [{ appId: "web-browser", rule: "allow" }] });
    assert.equal(made, 200);
    const { browserContextId } = await chrome.send("Target.createBrowserContext");
    const guest = await desk("reader", password, browserContextId);
    await guest.ask(`rast.openApp("files")`);
    await guest.has('.window[data-app-id="files"] .app', "File Station");
    await link(guest, "files", "One", titled("One"));
    await link(guest, "files", "Site", "http://website.invalid/page");
    await guest.click("#One");
    await tabOutside(guest, titled("One"), browserContextId);
    assert.equal(await guest.ask(`!!document.querySelector(".app-rwb")`), false);
    await guest.click("#Site");
    await guest.has(".app-rwb", "the browser");
    await until(() => guest.ask(`document.querySelector(".rwb-address").value.includes("website.invalid")`), "the website's address");
    await me.send("Page.bringToFront");
    last = me;
  });
  await step("without addresses links are the device's, and at once RAST Browser's with them", async () => {
    await shut();
    const names = (web, local) => me.api("PUT", "/api/appsites/web-browser", { addresses: { web, local } });
    const ready = (wanted) => until(async () => (await me.ask(`rast.wm && [...document.querySelectorAll("#Two")].length > 0 && fetch("/api/appfiles").then((one) => one.json()).then(({ apps }) => apps.some(({ site }) => site?.addresses.every(({ host }) => host)))`)) === wanted, "the new addresses");
    assert.equal((await names(null, null))[0], 200);
    await ready(false);
    await pause(900);
    await me.click("#Two");
    await tabOutside(me, titled("Two"));
    assert.deepEqual(await windows(), [0, false]);
    assert.equal((await names("browser.localhost", "browser-local.localhost"))[0], 200);
    await ready(true);
    await pause(900);
    await me.click("#Two");
    await me.title("Two");
  });
}

if (parts.includes("signin") || parts.includes("real")) {
  const own = "http://website.invalid/oauth/authorize?client_id=1&redirect_uri=http://localhost/";
  await step("a page to sign in opens in the device's own browser", async () => {
    await me.ask(`rast.openApp("notepad")`);
    await me.has('.window[data-app-id="notepad"] .app', "Notepad");
    await link(me, "notepad", "Connect", own);
    const before = await me.tabs();
    await me.click("#Connect");
    await tabOutside(me, "http://website.invalid/oauth");
    // As apps open it: by a script, for a click.
    await link(me, "notepad", "Script", "#");
    await me.ask(`document.getElementById("Script").onclick = (event) => { event.preventDefault(); window.open(${json(own)}, "_blank", "noopener,noreferrer"); }`);
    await me.click("#Script");
    await tabOutside(me, "http://website.invalid/oauth");
    assert.deepEqual(await me.tabs(), before);
    await me.ask(`rast.wm.reveal(rast.wm.findWindow("web-browser").id)`);
  });
}
/** A program on localhost whose button opens a small window, and says what came of it in its title. */
const asksWho = (url, more = "") => `http://localhost:${shop.port}/says?say=${encodeURIComponent(json({ body: `<title>Shop</title><button style="width:300px;height:60px">Continue</button><script>
  let made; ${more}
  document.querySelector("button").onclick = () => { made = open(${json(url)}, "signin", "width=500,height=600"); };
  addEventListener("message", ({ data, source }) => { document.title = ["Hello", data.code, source === made].join(" "); });</script>` }))}`;
const inPlace = async (x, y) => {
  const [left, top] = await me.ask(`(() => { const box = document.querySelector(".rwb-place.shown").getBoundingClientRect(); return [box.x, box.y]; })()`);
  await me.press([left + x, top + y]);
};

if (parts.includes("signin")) {
  const id = await startSignIn();
  await step("a program on localhost signs somebody in through a small window", async () => {
    const other = `http://localhost:${shop.port}/says?say=${encodeURIComponent(json({ body: "<title>Other</title>other" }))}`;
    await me.go(asksWho(id.authorize(`http://localhost:${shop.port}/`, { way: "message" })));
    await me.title("Shop");
    // Another tab beside it: the one that asked is to come back, not the next one.
    await me.ask(`window.open(${json(other)}, "_blank", "noopener") === null`);
    await me.title("Other");
    await me.click(".rwb-tab", "Shop");
    await me.title("Shop");
    await inPlace(30, 30);
    await me.title("who is there");
    const during = await me.tabs();
    assert.equal(during.indexOf("*who is there"), during.indexOf("Shop") + 1);
    await inPlace(30, 30);
    await me.title("Hello ann true");
    const after = await me.tabs();
    assert.ok(after.includes("*Hello ann true") && after.includes("Other") && after.length === during.length - 1, json(after));
    // The next one is not asked again.
    await inPlace(30, 30);
    await until(() => id.asked.filter(({ path }) => path === "/authorize").length >= 3, "the second sign-in");
    assert.equal(id.asked.filter(({ method }) => method === "POST").length, 1);
    return after;
  });
  id.stop();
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
  await step("a website in a small window of a program on localhost", async () => {
    const back = `http://localhost:${shop.port}/says?say=${encodeURIComponent(json({ body: "<title>Back</title><script>opener.postMessage({ code: 'back' }, '*')</script>" }))}`;
    await me.go(asksWho("https://example.com/"));
    await me.title("Shop");
    await inPlace(30, 30);
    await me.title("Example Domain");
    assert.equal(await me.ask(`document.querySelector(".rwb-address").value`), "example.com");
    const lead = (url) => me.page.inFrame(LOCAL, `document.title === "Example Domain"`, `(() => { const link = document.createElement("a"); link.href = ${json(url)}; document.body.append(link); setTimeout(() => link.click(), 0); })()`);
    // To another program the person is asked, back to its own it goes at once.
    const other = await startProgram();
    await lead(`http://localhost:${other.port}/says`);
    await me.has(".modal", "the question");
    await me.picture("signin-question");
    await me.click(".modal button", "Cancel");
    await pause(500);
    assert.equal(other.asked.length, 0);
    await me.title("Example Domain");
    await lead(back);
    await me.title("Back");
    assert.equal(await me.ask(`!!document.querySelector(".modal")`), false);
    await me.click(".rwb-tab", "Hello back true");
    other.stop();
  });
}

// Few of these: Google asks a server that comes by often whether it is a robot.
if (parts.includes("google")) {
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
