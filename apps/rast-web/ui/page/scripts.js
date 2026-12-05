// The page's scripts: the ones in the page as it arrives (in order, then
// `defer` and module scripts, then `DOMContentLoaded` and `load`), the ones
// a script adds later, import maps, JavaScript modules (each file rewritten
// so its imports point at the files already loaded), `document.write`, and
// the `load` events of images, style sheets and scripts.
//
// Classic scripts run with the worker's `importScripts`, so they share one
// global scope as they do in a browser tab. Modules run with `import()` of
// `blob:` files this worker makes.

import { S, native, report, resolveURL, toHost, touch } from "./shared.js";
import { ErrorEvent, Event, PageTransitionEvent, dispatch, trusted } from "./events.js";
import { document, hooks, onCreated, onWrite, parseFragment } from "./dom.js";
import { imageFailed, imageLoaded } from "./elements.js";
import { customInserted, customRemoved } from "./window.js";
import { fileFetch } from "./net.js";
import { parse as lexModule } from "./vendor/es-module-lexer.js";
import { ownModules } from "./ownmodules.js";

/** Scripts made with `createElement` (they run when put in the page;
 *  scripts from `innerHTML` stay inert, as in browsers). */
const created = new WeakSet();
let createdWaiting = 0;
/** Scripts already started. */
const started = new WeakSet();
/** Scripts the page started that still load (`load` waits for them). */
let loadingScripts = 0;
let loadWaiters = [];

const CLASSIC_TYPES = new Set(["", "text/javascript", "application/javascript", "text/ecmascript", "application/ecmascript", "application/x-javascript", "text/jscript", "text/livescript", "text/x-javascript", "text/x-ecmascript", "module"]);

function scriptKind(element) {
  const type = (element.getAttribute("type") ?? "").trim().toLowerCase();
  if (type === "module") return "module";
  if (type === "importmap") return "importmap";
  if (CLASSIC_TYPES.has(type)) {
    const language = element.getAttribute("language");
    if (!type && language && !/^(java|ecma|j|live)script/i.test(language)) return null;
    return "classic";
  }
  return null;
}

// ------------------------------------------------------------------ running code

// How scripts run here. A page's worker has no origin of its own; most
// browsers load `blob:` scripts in it, but some (Chrome 157 on a Mac) load
// none. There classic scripts run from `data:` addresses (or by `eval`,
// for one too long for an address), and modules through RAST Web's own
// loader (ownmodules.js). Test builds may force a way (RAST_FORCE_SCRIPTS).
const FORCED = typeof RAST_FORCE_SCRIPTS === "string" ? RAST_FORCE_SCRIPTS : "";
let classicWay = "";

function classicLoads(kind) {
  const code = "self.__rastScriptProbe = 1;";
  const file = kind === "blob" ? native.createObjectURL(new native.Blob([code], { type: "text/javascript" })) : `data:text/javascript,${encodeURIComponent(code)}`;
  try {
    native.importScripts(file);
  } catch {
    // Refused: the next way.
  } finally {
    if (kind === "blob") native.revokeObjectURL(file);
  }
  const loads = self.__rastScriptProbe === 1;
  delete self.__rastScriptProbe;
  return loads;
}

/** `blob`, `data` or `eval`. */
function classicMode() {
  if (!classicWay) classicWay = FORCED || (classicLoads("blob") ? "blob" : classicLoads("data") ? "data" : "eval");
  return classicWay;
}

let moduleWay = null;
/** `blob` or `own`. */
function moduleMode() {
  if (!moduleWay) {
    moduleWay = FORCED
      ? Promise.resolve("own")
      : (async () => {
          const file = native.createObjectURL(new native.Blob(["export default 7;"], { type: "text/javascript" }));
          try {
            return (await import(file)).default === 7 ? "blob" : "own";
          } catch {
            return "own";
          } finally {
            native.revokeObjectURL(file);
          }
        })();
  }
  return moduleWay;
}

/** Runs classic script text in the page's global scope. */
export function runClassic(code, url, element) {
  const name = String(url || S.url).replace(/[\s\n\r]/g, "");
  const text = `${code}\n//# sourceURL=${name}`;
  const way = classicMode();
  const previous = S.currentScript;
  S.currentScript = element || null;
  stats.classic += 1;
  try {
    if (way === "blob") {
      const file = native.createObjectURL(new native.Blob([text], { type: "text/javascript" }));
      try {
        native.importScripts(file);
      } finally {
        native.revokeObjectURL(file);
      }
    } else {
      const address = way === "data" ? `data:text/javascript;charset=utf-8,${encodeURIComponent(text)}` : "";
      // Chrome takes addresses up to 2 MiB.
      if (address && address.length < 2_000_000) native.importScripts(address);
      else native.eval(text);
    }
  } catch (error) {
    reportError(error, name);
  } finally {
    S.currentScript = previous;
    touch();
  }
}

/** An error from the page's own code: `window.onerror`, `error`
 *  listeners, then the console. */
/** Whether an error means the engine stopped (a Rust panic): nothing can
 *  use it after that. */
let engineStopped = false;
function stopsEngine(error) {
  return (typeof WebAssembly !== "undefined" && error instanceof WebAssembly.RuntimeError) || /recursive use of an object detected/.test(String(error && error.message));
}

export function reportError(error, filename = S.url) {
  if (!engineStopped && stopsEngine(error)) {
    engineStopped = true;
    toHost({ type: "broken" });
  }
  const message = error && error.message !== undefined ? `Uncaught ${error.name || "Error"}: ${error.message}` : `Uncaught ${String(error)}`;
  const event = trusted(new ErrorEvent("error", { message, error, filename, lineno: 0, colno: 0, cancelable: true }));
  let shown = true;
  try {
    shown = dispatch(self, event, true);
  } catch {}
  if (shown) {
    try {
      toHost({ type: "console", level: "error", text: `${message}${error && error.stack ? `\n${String(error.stack).slice(0, 2000)}` : ""}` });
    } catch {}
  }
}

// ------------------------------------------------------------------ modules

const importMap = { imports: {}, scopes: {} };
/** Module files by address: `{blob, ready}`. */
const modules = new Map();

function mapSpecifier(specifier, base) {
  const lookup = (table) => {
    if (!table) return null;
    if (Object.prototype.hasOwnProperty.call(table, specifier)) return table[specifier];
    let best = null;
    for (const key of Object.keys(table)) {
      if (key.endsWith("/") && specifier.startsWith(key) && (!best || key.length > best.length)) best = key;
    }
    return best ? table[best] + specifier.slice(best.length) : null;
  };
  for (const scope of Object.keys(importMap.scopes).sort((a, b) => b.length - a.length)) {
    if (base.startsWith(scope)) {
      const mapped = lookup(importMap.scopes[scope]);
      if (mapped) return mapped;
    }
  }
  return lookup(importMap.imports);
}

/** A module specifier as an address. */
function resolveModule(specifier, base) {
  const mapped = mapSpecifier(specifier, base);
  if (mapped) return resolveURL(mapped, base);
  if (/^(\.{0,2}\/)/.test(specifier) || /^[a-z][a-z0-9+.-]*:/i.test(specifier)) return resolveURL(specifier, base);
  throw new TypeError(`Failed to resolve module specifier "${specifier}". Relative references must start with either "/", "./", or "../".`);
}

function addImportMap(text, base) {
  let map;
  try {
    map = JSON.parse(text);
  } catch (error) {
    reportError(error);
    return;
  }
  for (const [key, value] of Object.entries(map.imports || {})) {
    const url = resolveURL(value, base);
    if (url) importMap.imports[key] = url;
  }
  for (const [scope, table] of Object.entries(map.scopes || {})) {
    const at = resolveURL(scope, base);
    if (!at) continue;
    importMap.scopes[at] = importMap.scopes[at] || {};
    for (const [key, value] of Object.entries(table || {})) {
      const url = resolveURL(value, base);
      if (url) importMap.scopes[at][key] = url;
    }
  }
}

async function moduleSource(url) {
  if (url.startsWith("data:")) {
    const response = await native.fetch(url);
    return { url, code: await response.text() };
  }
  const got = await fileFetch(url, "module");
  if (!got.ok) throw new TypeError(`Failed to fetch dynamically imported module: ${url}`);
  const type = (got.headers || []).find(([n]) => n.toLowerCase() === "content-type")?.[1] || "";
  const code = new TextDecoder().decode(got.bytes);
  if (/json/i.test(type) && !/javascript|ecmascript/i.test(type)) return { url: got.url || url, code: `export default ${code.trim() || "null"};` };
  if (/^text\/css/i.test(type)) return { url: got.url || url, code: `const s = new CSSStyleSheet(); s.replaceSync(${JSON.stringify(code)}); export default s;` };
  return { url: got.url || url, code };
}

/** A module file: `{url, blob, ready, exports, waitsOn, shell}`. `waitsOn`
 *  holds the modules it waits for now (to find circles). */
function moduleEntry(url) {
  let entry = modules.get(url);
  if (!entry) {
    entry = { url, blob: null, ready: null, exports: null, waitsOn: new Set(), shell: null };
    modules.set(url, entry);
    entry.ready = (async () => {
      const { url: finalURL, code } = await moduleSource(url);
      return compileModule(entry, code, finalURL);
    })();
    entry.ready.catch(() => {});
  }
  return entry;
}

/** Loads a module and what it imports: its `blob:` address, or, where
 *  `blob:` scripts don't load, its record in RAST Web's own loader. */
function loadModule(url) {
  return moduleMode().then((way) => (way === "blob" ? moduleEntry(url).ready : own.load(url)));
}

/** Inline module text (a `<script type="module">` in the page). */
function inlineModule(code, base) {
  return moduleMode().then((way) => {
    if (way !== "blob") return own.inline(code, base);
    const entry = { url: base, blob: null, ready: null, exports: null, waitsOn: new Set(), shell: null };
    entry.ready = compileModule(entry, code, base);
    return entry.ready;
  });
}

/** RAST Web's own module loader (where `blob:` scripts don't load). */
const own = ownModules({ source: (url) => moduleSource(url), resolve: (specifier, base) => resolveModule(specifier, base), lex: (code) => lexModule(code) });

/** Whether `from` waits (through others) for `to`. */
function reaches(from, to, seen = new Set()) {
  if (from === to) return true;
  if (seen.has(from)) return false;
  seen.add(from);
  for (const next of from.waitsOn) if (!next.blob && reaches(next, to, seen)) return true;
  return false;
}

/** The address `entry` imports `dep` by: its file, or, when the two import
 *  each other in a circle, a stand-in whose exports `dep` fills in as it
 *  runs. */
async function dependencyAddress(entry, dep) {
  if (dep.blob) return dep.blob;
  if (dep.exports && reaches(dep, entry)) return shellOf(dep);
  entry.waitsOn.add(dep);
  try {
    return await dep.ready;
  } finally {
    entry.waitsOn.delete(dep);
  }
}

function exportName(name) {
  return /^[A-Za-z_$][\w$]*$/.test(name) ? name : JSON.stringify(name);
}

function shellOf(entry) {
  if (!entry.shell) {
    const names = entry.exports;
    const code =
      names.map((_, i) => `let _${i};`).join("") +
      `export function u$_(m){${names.map((e, i) => `if(${JSON.stringify(e.name)} in m)try{_${i}=m[${JSON.stringify(e.name)}]()}catch(_){}`).join("")}}` +
      `export{${names.map((e, i) => `_${i} as ${exportName(e.name)}`).join(",")}}`;
    entry.shell = native.createObjectURL(new native.Blob([code], { type: "text/javascript" }));
  }
  return entry.shell;
}

async function compileModule(entry, code, url) {
  let imports;
  let exports;
  try {
    [imports, exports] = lexModule(code);
  } catch (error) {
    throw new SyntaxError(`${error.message} (${url})`);
  }
  entry.exports = exports.filter((e) => e.n).map((e) => ({ name: e.n, local: e.ln }));
  const edits = [];
  const waits = [];
  const selfNames = [];
  for (const item of imports) {
    if (item.d === -1 && item.n !== undefined) {
      // `import * as me from "<this file>"` (bundlers register chunks so):
      // an object reading this module's own exports when asked.
      const target = resolveModule(item.n, url);
      const statement = /^import\s*\*\s*as\s+([A-Za-z_$][\w$]*)\s*from\s*["']/.exec(code.slice(item.ss, item.se));
      if ((target === url || target === entry.url) && statement) {
        selfNames.push(statement[1]);
        edits.push([item.ss, item.se, ""]);
        continue;
      }
    }
    if (item.d === -2) {
      edits.push([item.s, item.e, `__rastMeta(${JSON.stringify(url)})`]);
    } else if (item.d >= 0) {
      // `import(x)` → `__rastImport("<this module>", x)`.
      edits.push([item.ss, item.d + 1, `__rastImport(${JSON.stringify(url)}, `]);
    } else if (item.n !== undefined) {
      const dep = moduleEntry(resolveModule(item.n, url));
      waits.push(
        dependencyAddress(entry, dep).then((blob) => {
          edits.push([item.s, item.e, blob]);
        }),
      );
    }
  }
  await Promise.all(waits);
  edits.sort((a, b) => b[0] - a[0]);
  let out = code;
  for (const [start, end, text] of edits) {
    const quoted = out[start - 1] === '"' || out[start - 1] === "'";
    out = out.slice(0, start) + (quoted || text === "" || text.startsWith("__rast") ? text : JSON.stringify(text)) + out.slice(end);
  }
  if (selfNames.length) {
    const props = entry.exports
      .filter((e) => e.local && /^[A-Za-z_$][\w$]*$/.test(e.local))
      .map((e) => `${JSON.stringify(e.name)}:{get:()=>${e.local},enumerable:true}`)
      .join(",");
    const made = `Object.freeze(Object.create(null,{${props}${props ? "," : ""}[Symbol.toStringTag]:{value:"Module"}}))`;
    out = `const ${selfNames[0]}=${made};${selfNames.slice(1).map((n) => `const ${n}=${selfNames[0]};`).join("")}\n${out}`;
  }
  if (entry.shell) {
    // The stand-in gets this module's exports at its start (functions are
    // ready then) and again at its end.
    const getters = entry.exports
      .filter((e) => e.local && /^[A-Za-z_$][\w$]*$/.test(e.local))
      .map((e) => `${JSON.stringify(e.name)}:()=>${e.local}`)
      .join(",");
    out = `import{u$_ as __rastU}from"${entry.shell}";__rastU({${getters}});\n${out}\n;__rastU({${getters}});`;
  }
  out += `\n//# sourceURL=${url.replace(/[\s\n\r]/g, "")}`;
  entry.blob = native.createObjectURL(new native.Blob([out], { type: "text/javascript" }));
  return entry.blob;
}

const metas = new Map();
Object.defineProperty(self, "__rastMeta", {
  value: (url) => {
    let meta = metas.get(url);
    if (!meta) {
      meta = { url, resolve: (specifier) => resolveModule(String(specifier), url) };
      metas.set(url, meta);
    }
    return meta;
  },
});
Object.defineProperty(self, "__rastImport", {
  value: async (base, specifier) => {
    const url = resolveModule(String(specifier), base);
    if ((await moduleMode()) !== "blob") return own.namespace(url);
    const blob = await loadModule(url);
    return import(blob);
  },
});

/** How the page's scripts went (preview diagnostics; see the window's
 *  `reportPage`). */
const stats = { classic: 0, modules: 0, modulesRun: 0, modulesFailed: 0, ways: "" };
function sendStats() {
  toHost({ type: "stats", ...stats });
}
/** The ways scripts run here (preview diagnostics). */
export async function reportWays() {
  stats.ways = `classic ${classicMode()}, modules ${await moduleMode()}`;
  sendStats();
}

async function runModule(blobPromise, element) {
  stats.modules += 1;
  sendStats();
  let blob;
  try {
    blob = await blobPromise;
  } catch (error) {
    stats.modulesFailed += 1;
    sendStats();
    reportError(error);
    if (element) fire(element, "error");
    return;
  }
  try {
    if (typeof blob === "string") await import(blob);
    else await own.run(blob);
    stats.modulesRun += 1;
    if (element && element.hasAttribute("src")) fire(element, "load");
  } catch (error) {
    stats.modulesFailed += 1;
    reportError(error);
  }
  sendStats();
  touch();
}

// ------------------------------------------------------------------ script elements

function fire(element, type) {
  try {
    dispatch(element, trusted(new Event(type)), true);
  } catch (error) {
    report(error);
  }
}

async function classicSource(element) {
  const url = element.src;
  if (!url) return null;
  const got = await fileFetch(url, "script").catch(() => null);
  if (!got || !got.ok) return null;
  const charset = element.getAttribute("charset");
  let code;
  try {
    code = new TextDecoder(charset || "utf-8").decode(got.bytes);
  } catch {
    code = new TextDecoder().decode(got.bytes);
  }
  return { code, url: got.url || url };
}

/** A script the page added: inline runs now, a file once it arrives. */
function startScript(element) {
  if (started.has(element) || !element.isConnected) return;
  const kind = scriptKind(element);
  if (!kind) return;
  started.add(element);
  if (created.has(element)) {
    created.delete(element);
    createdWaiting -= 1;
  }
  if (kind === "importmap") {
    addImportMap(element.textContent, S.url);
    return;
  }
  if (element.hasAttribute("nomodule") && kind === "classic") return;
  if (kind === "module") {
    const src = element.getAttribute("src");
    if (src !== null) {
      const url = element.src;
      loadingScripts += 1;
      runModule(loadModule(url), element).finally(scriptDone);
    } else {
      void runModule(inlineModule(element.textContent, S.url), element);
    }
    return;
  }
  if (element.getAttribute("src") !== null) {
    loadingScripts += 1;
    classicSource(element)
      .then((source) => {
        if (!source) return fire(element, "error");
        runClassic(source.code, source.url, element);
        fire(element, "load");
      })
      .finally(scriptDone);
    return;
  }
  runClassic(element.textContent, S.url, element);
}

function scriptDone() {
  loadingScripts -= 1;
  if (loadingScripts === 0) {
    const waiters = loadWaiters;
    loadWaiters = [];
    for (const resolve of waiters) resolve();
  }
}

function scriptsSettled() {
  return loadingScripts === 0 ? Promise.resolve() : new Promise((resolve) => loadWaiters.push(resolve));
}

onCreated((element) => {
  if (element.localName === "script") {
    created.add(element);
    createdWaiting += 1;
  }
});

// ------------------------------------------------------------------ load events of images and style sheets

/** Elements waiting for a file, by address: `[element, kind]`. */
const waitingFiles = new Map();
const loadedOnce = new WeakSet();

function watchFile(element) {
  if (loadedOnce.has(element)) return;
  let url = null;
  let kind = null;
  if (element.localName === "img") {
    const src = element.getAttribute("src");
    if (!src) return;
    url = resolveURL(src);
    kind = "img";
  } else if (element.localName === "link" && /\bstylesheet\b/i.test(element.getAttribute("rel") || "")) {
    const href = element.getAttribute("href");
    if (!href) return;
    url = resolveURL(href);
    kind = "link";
  } else return;
  if (!url) return;
  if (url.startsWith("data:")) {
    loadedOnce.add(element);
    setTimeout(() => (kind === "img" ? imageLoaded(element, null) : fire(element, "load")), 0);
    return;
  }
  let list = waitingFiles.get(url);
  if (!list) waitingFiles.set(url, (list = []));
  if (!list.some(([e]) => e === element)) list.push([element, kind]);
}

/** The engine got (or failed to get) a file. */
export function fileArrived(url, ok, bytes) {
  const list = waitingFiles.get(url);
  if (!list) return;
  waitingFiles.delete(url);
  for (const [element, kind] of list) {
    if (loadedOnce.has(element)) continue;
    loadedOnce.add(element);
    if (kind === "img") {
      if (ok) imageLoaded(element, bytes);
      else imageFailed(element);
    } else fire(element, ok ? "load" : "error");
  }
}

function watchTree(node) {
  if (node.nodeType !== 1) return;
  if (node.localName === "img" || node.localName === "link") watchFile(node);
  if (node.firstElementChild) for (const e of node.querySelectorAll("img[src], link[rel~=stylesheet][href]")) watchFile(e);
}

// ------------------------------------------------------------------ the page's tree changes

hooks.inserted = (node) => {
  customInserted(node);
  if (node.nodeType !== 1) return;
  watchTree(node);
  if (!createdWaiting) return;
  if (node.localName === "script") {
    if (created.has(node)) startScript(node);
    return;
  }
  if (node.firstElementChild) for (const script of node.querySelectorAll("script")) if (created.has(script)) startScript(script);
};
hooks.removed = (node) => customRemoved(node);
const customAttributeChanged = hooks.attributeChanged;
hooks.attributeChanged = (element, name, old, value) => {
  customAttributeChanged(element, name, old, value);
  const local = element.localName;
  if (local === "script" && name === "src") scriptChanged(element);
  else if ((local === "img" && name === "src") || (local === "link" && (name === "href" || name === "rel"))) {
    loadedOnce.delete(element);
    if (element.isConnected) watchFile(element);
  }
};

/** A script's `src` or text set after it went in starts it then. */
export function scriptChanged(element) {
  if (created.has(element) && element.isConnected && !started.has(element)) {
    if (element.getAttribute("src") !== null || element.textContent) startScript(element);
  }
}

// ------------------------------------------------------------------ document.write

onWrite((html) => {
  const script = S.currentScript;
  if (S.readyState !== "loading" || !script || !script.parentNode) {
    // After the page loaded, browsers replace the page; RAST Web keeps it.
    return;
  }
  const fragment = parseFragment(html);
  const scripts = Array.from(fragment.querySelectorAll ? fragment.querySelectorAll("script") : []);
  script.parentNode.insertBefore(fragment, script.nextSibling);
  for (const s of scripts) {
    created.add(s);
    createdWaiting += 1;
    startScript(s);
  }
});

// ------------------------------------------------------------------ the page as it arrives

/** Runs the page's scripts in a browser's order and fires its load events. */
export async function runPage(onReady) {
  const all = Array.from(document.querySelectorAll("script"));
  for (const element of all) started.add(element);
  for (const element of document.querySelectorAll("img[src], link[rel~=stylesheet][href]")) watchFile(element);
  const deferred = [];
  const asyncs = [];
  for (const element of all) {
    if (!element.isConnected) continue;
    const kind = scriptKind(element);
    if (!kind) continue;
    if (kind === "importmap") {
      addImportMap(element.textContent, S.url);
      continue;
    }
    const src = element.getAttribute("src");
    if (kind === "module") {
      const promise = src !== null ? loadModule(element.src) : inlineModule(element.textContent, S.url);
      promise.catch(() => {});
      if (element.hasAttribute("async")) asyncs.push(runModule(promise, element));
      else deferred.push({ module: promise, element });
      continue;
    }
    if (element.hasAttribute("nomodule")) continue;
    if (src === null) {
      runClassic(element.textContent, S.url, element);
      continue;
    }
    const source = classicSource(element);
    if (element.hasAttribute("async")) {
      asyncs.push(
        source.then((s) => {
          if (!s) return fire(element, "error");
          runClassic(s.code, s.url, element);
          fire(element, "load");
        }),
      );
    } else if (element.hasAttribute("defer")) {
      deferred.push({ classic: source, element });
    } else {
      const s = await source;
      if (s) {
        runClassic(s.code, s.url, element);
        fire(element, "load");
      } else fire(element, "error");
    }
  }
  for (const item of deferred) {
    if (item.module) {
      await runModule(item.module, item.element);
    } else {
      const s = await item.classic;
      if (s) {
        runClassic(s.code, s.url, item.element);
        fire(item.element, "load");
      } else fire(item.element, "error");
    }
  }
  S.readyState = "interactive";
  const timing = performance.timing;
  const at = () => Math.round(performance.timeOrigin + performance.now());
  if (timing) timing.domInteractive = timing.domContentLoadedEventStart = at();
  fire(document, "readystatechange");
  dispatch(document, trusted(new Event("DOMContentLoaded", { bubbles: true })), true);
  if (timing) timing.domContentLoadedEventEnd = at();
  onReady?.();
  await Promise.race([Promise.all(asyncs.map((p) => p.catch(() => {}))).then(scriptsSettled), new Promise((r) => setTimeout(r, 8000))]);
  await waitForFiles();
  S.readyState = "complete";
  if (timing) timing.domComplete = timing.loadEventStart = at();
  fire(document, "readystatechange");
  dispatch(self, trusted(new Event("load")), true);
  if (timing) timing.loadEventEnd = at();
  dispatch(self, trusted(new PageTransitionEvent("pageshow", { persisted: false })), true);
  touch();
}

let filesWaiting = () => 0;
export function onFilesWaiting(fn) {
  filesWaiting = fn;
}
/** Waits (up to 10 s) for the page's images and style sheets. */
function waitForFiles() {
  return new Promise((resolve) => {
    const start = performance.now();
    const check = () => {
      if (filesWaiting() === 0 || performance.now() - start > 10000) resolve();
      else setTimeout(check, 50);
    };
    check();
  });
}

