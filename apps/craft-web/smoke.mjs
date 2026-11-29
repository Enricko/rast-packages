#!/usr/bin/env node
// Smoke test of one Craft app's web build as RAST shows it: in a web page
// window, a frame sandboxed in an origin of its own, with RAST's own page
// scripts (web_storage.js, web_bridge.js) just before </body> and RAST's
// headers (the sandboxing CSP, CORS for its scripts and WebAssembly).
//
//     node smoke.mjs <web dir> <scripts dir> [--files] [--commands]
//                    [--timeout <seconds>] [--shot <png>]
//
// <scripts dir> holds RAST's web_bridge.js and web_storage.js (and, if
// present, proxy.rs, whose WEB_CSP is used in place of the copy below).
// It passes when the app starts (Trunk's start event), and:
// - --files: it takes documents from RAST (its `<app>:ready` in host mode);
// - --commands: its page command API answers (`engine.commands`, or
//   `ui.commands` in an app without an engine).
// The last line is `SMOKE {json}` with what it found. Node 22 and Chrome
// (CHROME, or google-chrome / chromium on PATH); nothing else.

import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { extname, join, normalize, resolve, sep } from "node:path";

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const option = (name, fallback) => {
  const at = args.indexOf(name);
  return at >= 0 && at + 1 < args.length ? args[at + 1] : fallback;
};
const [WEB, SCRIPTS] = args.filter((a, i) => !a.startsWith("--") && !["--timeout", "--shot"].includes(args[i - 1]));
if (!WEB || !SCRIPTS) {
  console.error("usage: node smoke.mjs <web dir> <scripts dir> [--files] [--commands] [--timeout s] [--shot png]");
  process.exit(2);
}
const WANT_FILES = flag("--files");
const WANT_COMMANDS = flag("--commands");
const TIMEOUT_MS = Number(option("--timeout", "180")) * 1000;
const SHOT = option("--shot", "");

// RAST's web page window (src/apphost/proxy.rs WEB_CSP and
// frontend/src/core/web-window.ts WEB_SANDBOX).
const SANDBOX = "allow-scripts allow-forms allow-modals allow-popups allow-downloads allow-pointer-lock";
let csp =
  `sandbox ${SANDBOX}; default-src 'self'; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' blob:; ` +
  "style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; font-src 'self' data:; " +
  "media-src 'self' data: blob:; worker-src 'self' blob:; connect-src 'self' data: blob: https:; " +
  "frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'";
// RAST opens the page as `index.html?control` (the Craft apps' opt-in for
// their page command API), from RAST 0.9.21.
let query = "?control";
const proxy = join(SCRIPTS, "proxy.rs");
if (existsSync(proxy)) {
  const source = readFileSync(proxy, "utf8");
  const found = source.match(/const WEB_CSP: &str = "((?:[^"\\]|\\[\s\S])*)";/);
  if (found) csp = found[1].replace(/\\\n\s*/g, "");
  if (!source.includes('{page}?control"')) query = "";
}
const pageScripts =
  `<script>${readFileSync(join(SCRIPTS, "web_storage.js"), "utf8")}</script>` +
  `<script>${readFileSync(join(SCRIPTS, "web_bridge.js"), "utf8")}</script>`;

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".css": "text/css",
  ".json": "application/json",
  ".map": "application/json",
  ".wasm": "application/wasm",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".txt": "text/plain; charset=utf-8",
  ".wav": "audio/wav",
  ".mp3": "audio/mpeg",
  ".ogg": "audio/ogg",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
};

const parentPage = `<!doctype html><meta charset="utf-8"><body style="margin:0">
<iframe id="f" sandbox="${SANDBOX}" name='rast-storage:{"v":1,"local":{}}' src="/app/index.html${query}"
  style="width:1440px;height:900px;border:0"></iframe>
<script>
window.got = [];
const frame = document.getElementById("f");
addEventListener("message", (event) => {
  const m = event.data;
  if (!m || m.rastWeb !== 1 || event.source !== frame.contentWindow) return;
  if (m.kind === "storage") {
    // A new account's storage: no databases yet.
    if (m.id !== undefined) {
      event.source.postMessage({ rastWeb: 1, kind: "storage-reply", id: m.id, ok: true, result: m.op === "idb.list" ? [] : null }, "*");
    }
    return;
  }
  window.got.push(m.kind === "save" ? { kind: "save", name: m.name, id: m.id } : m);
});
window.send = (m) => frame.contentWindow.postMessage({ rastWeb: 1, ...m }, "*");
</script></body>`;

const root = resolve(WEB);
// Files the page asked for that the build lacks.
const missing = new Set();
const server = createServer((req, res) => {
  const path = decodeURIComponent(new URL(req.url, "http://x").pathname);
  if (path === "/" || path === "/parent.html") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(parentPage);
    return;
  }
  if (!path.startsWith("/app/")) {
    res.writeHead(404).end();
    return;
  }
  const file = normalize(join(root, path.slice("/app/".length) || "index.html"));
  if (file !== root && !file.startsWith(root + sep)) {
    res.writeHead(403).end();
    return;
  }
  let body;
  try {
    body = statSync(file).isFile() ? readFileSync(file) : null;
  } catch {
    body = null;
  }
  if (!body) {
    missing.add(path.slice("/app/".length));
    res.writeHead(404).end();
    return;
  }
  if (file === join(root, "index.html")) {
    const html = body.toString("utf8");
    const at = html.toLowerCase().lastIndexOf("</body>");
    body = Buffer.from(at >= 0 ? html.slice(0, at) + pageScripts + html.slice(at) : html + pageScripts);
  }
  res.writeHead(200, {
    "Content-Type": TYPES[extname(file).toLowerCase()] || "application/octet-stream",
    "Content-Length": body.length,
    "Content-Security-Policy": csp,
    "Access-Control-Allow-Origin": "*",
    "X-Frame-Options": "SAMEORIGIN",
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "no-store",
  });
  res.end(body);
});
await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
const base = `http://127.0.0.1:${server.address().port}`;

// ------------------------------------------------------------------ Chrome

const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const chromePath =
  process.env.CHROME ||
  ["/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser"].find(existsSync);
if (!chromePath) {
  console.error("smoke: no Chrome (set CHROME)");
  process.exit(2);
}
const profile = mkdtempSync(join(tmpdir(), "craft-smoke-"));
const chromeArgs = [
  "--headless=new",
  "--remote-debugging-port=0",
  `--user-data-dir=${profile}`,
  "--no-first-run",
  "--no-default-browser-check",
  "--window-size=1440,900",
  // As AI Agent's windows on the server: WebGL without a GPU.
  "--enable-unsafe-swiftshader",
  "--use-angle=swiftshader",
  "--ignore-gpu-blocklist",
  "--disable-renderer-backgrounding",
  "--disable-background-timer-throttling",
  "about:blank",
];
if (process.env.CI === "true") chromeArgs.unshift("--no-sandbox");
const chrome = spawn(chromePath, chromeArgs, { stdio: "ignore", detached: true });

const errors = [];
// Execution contexts of the app's page (its frame): [sessionId, contextId].
const appContexts = [];
let ws;
let nextId = 1;
const pending = new Map();
const send = (method, params = {}, sessionId) =>
  new Promise((ok, fail) => {
    const id = nextId++;
    pending.set(id, { ok, fail });
    ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  });

let found = { ok: false, started: false, documents: false, commands: false, reply: null, notes: [], errors };
let pageSession;
const finish = async (code) => {
  console.log(`SMOKE ${JSON.stringify({ ...found, errors: errors.slice(0, 8) })}`);
  try {
    process.kill(-chrome.pid, "SIGKILL");
  } catch {}
  server.close();
  await sleep(300);
  rmSync(profile, { recursive: true, force: true });
  process.exit(code);
};

try {
  // Chrome's first start on a fresh machine can take a while.
  const portFile = join(profile, "DevToolsActivePort");
  let exited = null;
  chrome.on("exit", (code, signal) => (exited = signal || code));
  for (let i = 0; i < 600 && !existsSync(portFile) && exited === null; i += 1) await sleep(100);
  if (!existsSync(portFile)) throw new Error(exited === null ? "Chrome did not start within 60 s" : `Chrome exited (${exited})`);
  const [port, path] = readFileSync(portFile, "utf8").trim().split("\n");
  ws = new WebSocket(`ws://127.0.0.1:${port}${path}`);
  await new Promise((ok, fail) => {
    ws.onopen = ok;
    ws.onerror = () => fail(new Error("no DevTools connection"));
  });
  ws.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      const { ok, fail } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) fail(new Error(message.error.message));
      else ok(message.result);
      return;
    }
    if (message.method === "Target.attachedToTarget") {
      // The app's frame (sandboxed frames may run in a process of their own).
      const child = message.params.sessionId;
      send("Runtime.enable", {}, child).catch(() => {});
      send("Log.enable", {}, child).catch(() => {});
      send("Runtime.runIfWaitingForDebugger", {}, child).catch(() => {});
    } else if (message.method === "Runtime.exceptionThrown") {
      const d = message.params.exceptionDetails;
      errors.push(String(d.exception?.description || d.text).split("\n")[0].slice(0, 300));
    } else if (message.method === "Runtime.executionContextCreated") {
      const context = message.params.context;
      if (String(context.origin).startsWith(base) || context.origin === "null" || context.name === "") {
        appContexts.push([message.sessionId, context.id, context.origin]);
      }
    } else if (message.method === "Log.entryAdded" && message.params.entry.level === "error") {
      // CSP refusals, failed loads.
      errors.push(String(message.params.entry.text).slice(0, 300));
    } else if (message.method === "Runtime.consoleAPICalled" && message.params.type === "warning") {
      const text = message.params.args.map((a) => a.value ?? a.description ?? "").join(" ");
      if (/couldn't|could not|failed|unavailable/i.test(text)) errors.push(`warning: ${text.slice(0, 300)}`);
    } else if (message.method === "Runtime.consoleAPICalled" && message.params.type === "error") {
      errors.push(
        message.params.args
          .map((a) => a.value ?? a.description ?? "")
          .join(" ")
          .slice(0, 300),
      );
    }
  };
  const { targetId } = await send("Target.createTarget", { url: "about:blank" });
  ({ sessionId: pageSession } = await send("Target.attachToTarget", { targetId, flatten: true }));
  await send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, pageSession);
  await send("Runtime.enable", {}, pageSession);
  await send("Log.enable", {}, pageSession);
  await send("Page.enable", {}, pageSession);
  await send("Page.navigate", { url: `${base}/parent.html` }, pageSession);

  const got = async () => {
    const { result } = await send("Runtime.evaluate", { expression: "JSON.stringify(window.got || [])", returnByValue: true }, pageSession);
    return JSON.parse(result.value || "[]");
  };
  const deadline = Date.now() + TIMEOUT_MS;
  let hello = null;
  let readyAt = 0;
  while (Date.now() < deadline) {
    const messages = await got().catch(() => []);
    hello = messages.filter((m) => m.kind === "hello").pop() || hello;
    if (hello?.started || hello?.documents || hello?.commands) {
      readyAt ||= Date.now();
      const complete = (!WANT_FILES || hello.documents) && (!WANT_COMMANDS || hello.commands);
      // Once started, what the app offers settles within a few seconds.
      if (complete || Date.now() - readyAt > 20000) break;
    }
    await sleep(500);
  }
  // An app that takes documents or answers commands runs, whatever start
  // event its page has (EffectCraft starts without Trunk's).
  found.started = Boolean(hello?.started || hello?.documents || hello?.commands);
  found.documents = Boolean(hello?.documents);
  found.commands = Boolean(hello?.commands);
  found.app = hello?.app ?? null;
  console.log(`started: ${found.started}, takes RAST documents: ${found.documents}, takes commands: ${found.commands}`);

  if (found.commands) {
    // The app's list of commands: `engine.commands` in most Craft apps,
    // `ui.commands` in the ones without an engine (PdfCraft).
    for (const method of ["engine.commands", "ui.commands"]) {
      const id = `smoke-${method}`;
      await send("Runtime.evaluate", { expression: `window.send(${JSON.stringify({ kind: "request", id, method, params: {} })})` }, pageSession);
      const until = Date.now() + 30000;
      let reply = null;
      while (Date.now() < until && !reply) {
        reply = (await got().catch(() => [])).find((m) => m.kind === "reply" && m.id === id) || null;
        if (!reply) await sleep(250);
      }
      const result = reply?.result;
      const listed = Array.isArray(result) ? result.length : Array.isArray(result?.commands) ? result.commands.length : null;
      found.reply = reply ? { method, ok: reply.ok === true, error: reply.error ?? null, commands: listed } : { method, ok: false, error: "no reply" };
      console.log(`${method}: ${JSON.stringify(found.reply)}`);
      if (found.reply.ok || !/unknown method/i.test(String(found.reply.error))) break;
    }
  }
  if (WANT_COMMANDS && !found.commands) {
    // Where is it? Page objects with a request function, in the app's frame.
    const probe = `JSON.stringify(Object.keys(window).filter((k) => { try { return window[k] && typeof window[k].request === "function"; } catch { return false; } }).concat(typeof document.querySelector("canvas[id]")?.id === "string" ? ["canvas#" + document.querySelector("canvas[id]").id] : []))`;
    const seen = new Set();
    for (const [session, contextId] of appContexts) {
      try {
        const { result } = await send("Runtime.evaluate", { expression: probe, contextId, returnByValue: true }, session);
        for (const name of JSON.parse(result.value || "[]")) seen.add(name);
      } catch {}
    }
    found.apiProbe = [...seen];
    console.log(`page objects with request(): ${found.apiProbe.join(", ") || "none"}`);
  }
  if (found.documents && !WANT_FILES) found.notes.push("it now takes RAST documents: crafts.json could say files (and opens)");
  if (found.commands && !WANT_COMMANDS) found.notes.push("it now answers commands: crafts.json could say commands");

  if (SHOT) {
    const { data } = await send("Page.captureScreenshot", { format: "png" }, pageSession);
    writeFileSync(SHOT, Buffer.from(data, "base64"));
  }
  found.missing = [...missing].slice(0, 20);
  const problems = [];
  if (!found.started) problems.push("it did not start (no Trunk start event)");
  if (WANT_FILES && !found.documents) problems.push("it no longer takes RAST documents (no ready event in host mode)");
  if (WANT_COMMANDS && !found.commands) problems.push("its page command API is gone");
  if (WANT_COMMANDS && found.commands && !found.reply?.ok) problems.push(`its command list did not answer: ${found.reply?.error ?? "no reply"}`);
  found.ok = problems.length === 0;
  found.problems = problems;
  for (const note of found.notes) console.log(`note: ${note}`);
  for (const problem of problems) console.log(`FAIL: ${problem}`);
  if (found.missing.length) console.log(`missing files: ${found.missing.join(", ")}`);
  if (errors.length) console.log(`page errors:\n  ${errors.slice(0, 8).join("\n  ")}`);
  await finish(found.ok ? 0 : 1);
} catch (error) {
  found.problems = [`smoke test broke: ${error.message}`];
  console.log(`FAIL: smoke test broke: ${error.stack || error}`);
  await finish(1);
}
