// A Chrome of its own, driven over a pipe (no port is opened). It runs with
// its sandbox, so not as root.
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export async function startChrome({ binary = process.env.CHROME ?? "/opt/google/chrome/chrome", args = [] } = {}) {
  const profile = mkdtempSync(join(tmpdir(), "chrome-"));
  const child = spawn(
    binary,
    [
      `--user-data-dir=${profile}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--password-store=basic",
      "--window-size=1280,800",
      "--remote-debugging-pipe",
      ...args,
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"] },
  );
  let errors = "";
  child.stderr.on("data", (data) => (errors = (errors + data).slice(-20_000)));
  const [, , , input, output] = child.stdio;
  const waiting = new Map();
  const listeners = new Set();
  let next = 1;
  let rest = "";
  output.on("data", (data) => {
    rest += data;
    for (;;) {
      const at = rest.indexOf("\0");
      if (at < 0) break;
      const message = JSON.parse(rest.slice(0, at));
      rest = rest.slice(at + 1);
      if (message.id) {
        const { resolve, reject } = waiting.get(message.id) ?? {};
        waiting.delete(message.id);
        if (message.error) reject?.(new Error(message.error.message));
        else resolve?.(message.result);
      } else {
        for (const listen of listeners) listen(message);
      }
    }
  });
  const send = (method, params = {}, sessionId) =>
    new Promise((resolve, reject) => {
      const id = next++;
      waiting.set(id, { resolve, reject });
      input.write(`${JSON.stringify({ id, method, params, sessionId })}\0`);
      setTimeout(() => {
        if (waiting.delete(id)) reject(new Error(`${method}: no answer`));
      }, 15_000).unref();
    });
  return { send, on: (listen) => listeners.add(listen), stop: () => child.kill(), child, errors: () => errors };
}

/** A page of its own with every frame below it, wherever Chrome draws them. */
export async function openPage(chrome, url, browserContextId) {
  const { targetId } = await chrome.send("Target.createTarget", { url: "about:blank", browserContextId });
  const { sessionId } = await chrome.send("Target.attachToTarget", { targetId, flatten: true });
  const sessions = new Map([[sessionId, { type: "page", url }]]);
  /** Every place scripts run in: a frame's page, wherever Chrome draws it. */
  const contexts = new Map();
  const logs = [];
  const watch = async (session) => {
    await chrome.send("Runtime.enable", {}, session).catch(() => {});
    await chrome.send("Log.enable", {}, session).catch(() => {});
    await chrome
      .send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, session)
      .catch(() => {});
  };
  chrome.on((message) => {
    if (message.method === "Target.attachedToTarget" && sessions.has(message.sessionId)) {
      const { sessionId: inner, targetInfo } = message.params;
      sessions.set(inner, { type: targetInfo.type, url: targetInfo.url });
      void watch(inner);
    }
    if (!sessions.has(message.sessionId)) return;
    if (message.method === "Runtime.executionContextCreated") {
      const { id, uniqueId, origin, auxData } = message.params.context;
      if (auxData?.isDefault) contexts.set(uniqueId, { session: message.sessionId, id, origin });
    }
    if (message.method === "Runtime.executionContextDestroyed") contexts.delete(message.params.executionContextUniqueId);
    if (message.method === "Runtime.consoleAPICalled") {
      logs.push(message.params.args.map((one) => one.value ?? one.description ?? "").join(" "));
    }
    if (message.method === "Runtime.exceptionThrown") {
      logs.push(`uncaught: ${message.params.exceptionDetails.exception?.description ?? message.params.exceptionDetails.text}`);
    }
    if (message.method === "Log.entryAdded") logs.push(`${message.params.entry.level}: ${message.params.entry.text} ${message.params.entry.url ?? ""}`);
  });
  await watch(sessionId);
  await chrome.send("Page.navigate", { url }, sessionId);
  const evaluate = async (expression, session = sessionId) => {
    const { result, exceptionDetails } = await chrome.send(
      "Runtime.evaluate",
      { expression, awaitPromise: true, returnByValue: true, userGesture: false },
      session,
    );
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value;
  };
  /** Evaluate in the first frame's page at `origin` where `which` holds. */
  const inFrame = async (origin, which, expression) => {
    for (const [uniqueContextId, { session, origin: own }] of [...contexts].reverse()) {
      if (own !== origin) continue;
      const ask = (code) =>
        chrome.send("Runtime.evaluate", { expression: code, uniqueContextId, awaitPromise: true, returnByValue: true }, session);
      const found = await ask(which).catch(() => null);
      if (!found?.result?.value) continue;
      const { result, exceptionDetails } = await ask(expression);
      if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
      return result.value;
    }
    throw new Error(`no page at ${origin}`);
  };
  return { sessionId, sessions, contexts, logs, evaluate, inFrame, targetId };
}

export const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Wait until `ask` gives something. */
export async function until(ask, what, ms = 10_000) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    try {
      last = await ask();
      if (last) return last;
    } catch (error) {
      last = error;
    }
    await pause(100);
  }
  throw new Error(`waited for ${what} (last: ${last instanceof Error ? last.message : JSON.stringify(last)})`);
}
