// Firefox through its own driver (geckodriver), with as much of chrome.mjs's
// interface as the page tests need.
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pause } from "./chrome.mjs";

const CONTROL = "\uE009";
const free = () =>
  new Promise((resolve) => {
    const server = createServer().listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });

export async function startFirefox({ folder = process.env.FIREFOX ?? "/snap/firefox/current/usr/lib/firefox" } = {}) {
  const [port, inner] = [await free(), await free()];
  const root = mkdtempSync(join(tmpdir(), "firefox-"));
  mkdirSync("/tmp/saved", { recursive: true });
  const driver = spawn(`${folder}/geckodriver`, ["--port", port, "--marionette-port", inner, "--binary", `${folder}/firefox`, "--profile-root", root], {
    stdio: ["ignore", process.env.LOGS ? "inherit" : "ignore", "ignore"],
  });
  const ask = async (method, path, body) => {
    const answer = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { "content-type": "application/json" },
      body: body && JSON.stringify(body),
    });
    const { value } = await answer.json();
    if (!answer.ok) throw new Error(`${value.error}: ${value.message}`);
    return value;
  };
  for (let n = 0; ; n++) {
    try {
      await ask("GET", "/status");
      break;
    } catch (error) {
      if (n > 50) throw error;
      await pause(100);
    }
  }
  const prefs = {
    "browser.download.folderList": 2,
    "browser.download.dir": "/tmp/saved",
    "browser.download.useDownloadDir": true,
    "browser.download.always_ask_before_handling_new_types": false,
    "devtools.console.stdout.content": true,
  };
  const { sessionId } = await ask("POST", "/session", {
    capabilities: { alwaysMatch: { browserName: "firefox", "moz:firefoxOptions": { args: ["-headless", "-width", "1280", "-height", "800"], prefs } } },
  });
  const here = `/session/${sessionId}`;
  await ask("POST", `${here}/timeouts`, { script: 20_000 });
  const evaluate = async (expression) => {
    // In the page's own scope, where its scripts' names are.
    const { value, error } = await ask("POST", `${here}/execute/async`, {
      script: `const done = arguments[1];
        window.eval("(async () => JSON.stringify({ value: await (" + arguments[0] + ") }))()")
          .then((text) => done(text), (error) => done(JSON.stringify({ error: String(error) })));`,
      args: [expression],
    }).then(JSON.parse);
    if (error) throw new Error(error);
    return value;
  };
  /** Go into the frame that shows: the driver's mouse stays within one document. */
  const enter = async (mark) => {
    const id = await ask("POST", `${here}/execute/sync`, {
      script: "return [...document.querySelectorAll('iframe')].findIndex((one) => one.classList.contains(arguments[0]))",
      args: [mark],
    });
    if (id >= 0) await ask("POST", `${here}/frame`, { id });
  };
  const send = async (method, params) => {
    if (method === "Page.navigate") return ask("POST", `${here}/url`, { url: params.url });
    if (method === "Page.reload") return ask("POST", `${here}/refresh`, {});
    if (method !== "Input.dispatchMouseEvent") throw new Error(`${method} is Chrome's alone`);
    if (params.type !== "mousePressed") return undefined; // pressed and released together
    const button = params.button === "middle" ? 1 : 0;
    const keys = params.modifiers === 2;
    const still = { type: "pause", duration: 0 };
    await enter("on");
    await enter("shown");
    await ask("POST", `${here}/actions`, {
      actions: [
        { type: "key", id: "keys", actions: keys ? [{ type: "keyDown", value: CONTROL }, still, still, { type: "keyUp", value: CONTROL }] : [still] },
        {
          type: "pointer",
          id: "mouse",
          parameters: { pointerType: "mouse" },
          actions: [
            { type: "pointerMove", duration: 0, x: params.x, y: params.y, origin: "viewport" },
            { type: "pointerDown", button },
            { type: "pointerUp", button },
          ],
        },
      ],
    })
      .catch((error) => {
        if (!/no such window/.test(error.message)) throw error; // the click closed the page it went to
      })
      .finally(() => ask("POST", `${here}/frame`, { id: null }));
  };
  return { send, on() {}, evaluate, ask: (method, path, body) => ask(method, here + path, body), stop: () => void ask("DELETE", here).catch(() => {}).finally(() => driver.kill()) };
}

export async function openFirefoxPage(firefox, url) {
  await firefox.send("Page.navigate", { url });
  return { evaluate: firefox.evaluate, logs: [], sessions: new Map(), sessionId: null };
}
