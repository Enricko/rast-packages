// RAST Web's worker: runs the page engine (Blitz, WebAssembly) off the
// desktop's thread and draws into the window's canvas (an OffscreenCanvas).
// Pages and their files come from the package's server program
// (`/api/rastweb/fetch`); the engine runs no page JavaScript.
//
// Messages from the window: init, open, back, forward, reload, stop,
// pointer, wheel, key, text, paste, resize, scrollBy.
// To the window: ready, state, offer (a file to save), clipboard, failed.

import init, { Engine } from "./engine/rast_web_engine.js";

/** Files fetched at once for a page. */
const PARALLEL = 8;
/** Files kept for pages that use them again (logos, styles, fonts). */
const CACHE_BYTES = 96 * 1024 * 1024;

let engine = null;
let canvas = null;
let paint2d = null;
let csrf = "";
let api = "/api/rastweb";
let language = "en-US";

/** Back and forward: `{url, scroll}`. */
const history = [];
let at = -1;
/** The page shown: `{url, title}`; `loading` while one is on its way. */
let page = { url: "", title: "" };
let loading = false;
let navigation = 0;
let error = "";

const queue = [];
let running = 0;
const cache = new Map();
let cacheBytes = 0;

let frameAsked = false;
let dirty = true;
let lastState = "";

const post = (message, transfer) => self.postMessage(message, transfer || []);

self.onmessage = async (event) => {
  const m = event.data;
  try {
    if (m.type === "init") return await start(m);
    if (!engine) return;
    switch (m.type) {
      case "csrf":
        csrf = m.csrf;
        break;
      case "open":
        void open({ url: m.url, method: "GET", form: [] }, { push: true });
        break;
      case "back":
        void travel(-1);
        break;
      case "forward":
        void travel(1);
        break;
      case "reload":
        if (history[at]) void open({ url: history[at].url, method: "GET", form: [] }, { push: false, scroll: engine.scroll_y() });
        break;
      case "stop":
        navigation += 1;
        loading = false;
        break;
      case "pointer":
        engine.pointer(m.kind, m.x, m.y, m.button, m.mods);
        break;
      case "wheel":
        engine.wheel(m.dx, m.dy, m.mods);
        break;
      case "scrollBy":
        engine.scroll_by(m.dy);
        break;
      case "key":
        engine.key(m.down, m.key, m.code, m.mods, m.repeat, m.location, m.text ?? undefined);
        break;
      case "text":
        engine.commit_text(m.text);
        break;
      case "paste":
        engine.paste(m.text);
        break;
      case "resize":
        engine.resize(m.width, m.height, m.scale);
        dirty = true;
        break;
    }
  } catch (e) {
    post({ type: "failed", message: String(e && e.message ? e.message : e) });
  }
  ask();
};

async function start(m) {
  canvas = m.canvas;
  paint2d = canvas.getContext("2d", { alpha: false });
  csrf = m.csrf;
  api = m.api || api;
  language = m.language || language;
  await init({ module_or_path: new URL("./engine/rast_web_engine_bg.wasm", import.meta.url) });
  engine = new Engine(m.width, m.height, m.scale);
  const fonts = await Promise.all(
    m.fonts.map(async (font) => {
      const response = await fetch(new URL(font.file, import.meta.url), { credentials: "same-origin" });
      return { bytes: new Uint8Array(await response.arrayBuffer()), generic: font.generic };
    }),
  );
  for (const font of fonts) engine.add_font(font.bytes, font.generic);
  post({ type: "ready" });
  if (m.url) await open({ url: m.url, method: "GET", form: [] }, { push: true });
  else showStart();
}

function showStart() {
  engine.load(
    `<!doctype html><html><head><title>New page</title><style>
      body{font-family:sans-serif;color:#5f6773;display:flex;align-items:center;justify-content:center;height:90vh;margin:0}
      h1{font-weight:600;font-size:22px;color:#30363d;margin:0 0 8px}p{margin:0;font-size:14px}
    </style></head><body><div style="text-align:center"><h1>RAST Web</h1><p>Type an address or a search above.</p></div></body></html>`,
    "about:blank",
  );
  page = { url: "", title: "" };
  dirty = true;
}

// ------------------------------------------------------------------ pages

async function travel(step) {
  const next = at + step;
  if (!history[next]) return;
  if (history[at]) history[at].scroll = engine.scroll_y();
  at = next;
  const entry = history[at];
  await open({ url: entry.url, method: "GET", form: [] }, { push: false, scroll: entry.scroll });
}

function sameDocument(a, b) {
  try {
    const x = new URL(a);
    const y = new URL(b);
    x.hash = "";
    y.hash = "";
    return x.href === y.href;
  } catch {
    return false;
  }
}

/** Opens a page: a link, a form, the address bar, Back or Forward. */
async function open(nav, how) {
  try {
    await openPage(nav, how);
  } finally {
    ask();
  }
}

async function openPage(nav, how) {
  // A link to a place on the same page only scrolls.
  if (nav.method === "GET" && !nav.form.length && page.url && sameDocument(nav.url, page.url) && new URL(nav.url).hash) {
    if (how.push) pushHistory(nav.url);
    page.url = nav.url;
    engine.go_to_fragment(decodeURIComponent(new URL(nav.url).hash.slice(1)));
    dirty = true;
    sendState();
    return;
  }
  const mine = ++navigation;
  loading = true;
  error = "";
  sendState();
  let got;
  try {
    got = await ask_server({ url: nav.url, method: nav.method, form: nav.form, main: true, referer: page.url || undefined, language });
  } catch (e) {
    if (mine !== navigation) return;
    loading = false;
    error = e.message;
    sendState();
    return;
  }
  if (mine !== navigation) return;
  const type = got.type.split(";")[0].trim().toLowerCase();
  const attachment = /^\s*attachment/i.test(got.disposition);
  let html;
  if (!attachment && (type === "text/html" || type === "application/xhtml+xml" || type === "")) {
    html = decode(got.bytes, got.type);
  } else if (!attachment && type.startsWith("image/")) {
    html = `<!doctype html><html><head><title>${escapeHtml(fileName(got.url))}</title></head><body style="margin:0;background:#1c1f24;min-height:100vh;display:flex;align-items:center;justify-content:center"><img src="${escapeHtml(got.url)}" style="max-width:100%;max-height:100vh"></body></html>`;
    cachePut(got.url, got);
  } else if (!attachment && (type.startsWith("text/") || type === "application/json")) {
    html = `<!doctype html><html><head><title>${escapeHtml(fileName(got.url))}</title></head><body style="margin:0"><pre style="white-space:pre-wrap;font-family:monospace;font-size:13px;padding:12px;margin:0">${escapeHtml(decode(got.bytes, got.type))}</pre></body></html>`;
  } else {
    // A file to keep, not a page: the window offers to save it.
    loading = false;
    post({ type: "offer", url: got.url, request: nav, name: fileName(got.url, got.disposition), size: got.bytes.length, contentType: type });
    sendState();
    return;
  }
  if (how.push) pushHistory(got.url);
  else if (history[at]) history[at].url = got.url;
  page = { url: got.url, title: "" };
  engine.load(html, got.url);
  loading = false;
  dirty = true;
  if (how.scroll) {
    engine.update(performance.now());
    engine.scroll_to(how.scroll);
  } else {
    const hash = new URL(got.url).hash;
    if (hash) {
      engine.update(performance.now());
      engine.go_to_fragment(decodeURIComponent(hash.slice(1)));
    }
  }
  sendState();
}

function pushHistory(url) {
  if (history[at]) history[at].scroll = engine.scroll_y();
  history.splice(at + 1);
  history.push({ url, scroll: 0 });
  at = history.length - 1;
  if (history.length > 200) {
    history.shift();
    at -= 1;
  }
}

// ------------------------------------------------------------------ network

/** One page or file from the server program. */
async function ask_server(body) {
  const response = await fetch(`${api}/fetch`, {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json", "x-csrf-token": csrf },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    let message = `That page failed to load (${response.status}).`;
    try {
      const answer = await response.json();
      if (answer && answer.message) message = answer.message;
    } catch {}
    if (response.status === 401) message = "You are signed out. Sign in again to go on.";
    throw new Error(message);
  }
  return {
    url: response.headers.get("x-web-url") || body.url,
    status: Number(response.headers.get("x-web-status") || 0),
    type: response.headers.get("x-web-type") || "",
    disposition: response.headers.get("x-web-disposition") || "",
    bytes: new Uint8Array(await response.arrayBuffer()),
  };
}

/** A file a page uses: from the cache, `data:` here, else the server. */
async function file(url) {
  const kept = cache.get(url);
  if (kept) {
    cache.delete(url);
    cache.set(url, kept);
    return kept;
  }
  if (url.startsWith("data:")) {
    const response = await fetch(url);
    return { url, bytes: new Uint8Array(await response.arrayBuffer()), status: 200 };
  }
  const got = await ask_server({ url, method: "GET", main: false, referer: page.url || undefined, language });
  if (got.status >= 200 && got.status < 300) cachePut(url, got);
  return got;
}

function cachePut(url, got) {
  if (got.bytes.length > 16 * 1024 * 1024) return;
  if (cache.has(url)) return;
  cache.set(url, got);
  cacheBytes += got.bytes.length;
  for (const [key, value] of cache) {
    if (cacheBytes <= CACHE_BYTES) break;
    cache.delete(key);
    cacheBytes -= value.bytes.length;
  }
}

function pump() {
  for (const wanted of engine.requests()) queue.push({ id: wanted[0], url: wanted[1], navigation });
  while (running < PARALLEL && queue.length) {
    const job = queue.shift();
    if (job.navigation !== navigation) continue;
    running += 1;
    file(job.url)
      .then((got) => {
        if (job.navigation === navigation) engine.provide(job.id, got.url || job.url, got.bytes);
      })
      .catch((e) => {
        if (job.navigation === navigation) engine.fail(job.id, job.url, String(e.message || e));
      })
      .finally(() => {
        running -= 1;
        ask();
      });
  }
}

// ------------------------------------------------------------------ frames

function ask() {
  if (frameAsked) return;
  frameAsked = true;
  const run = () => {
    frameAsked = false;
    frame();
  };
  if (typeof self.requestAnimationFrame === "function") self.requestAnimationFrame(run);
  else setTimeout(run, 16);
}

function frame() {
  if (!engine) return;
  const changed = engine.update(performance.now());
  pump();
  const nav = engine.navigation();
  if (nav) void open(nav, { push: true });
  if (changed || dirty) {
    dirty = false;
    draw();
  }
  const copied = engine.clipboard();
  if (copied) post({ type: "clipboard", text: copied });
  sendState();
  // Files still arriving keep the frames going.
  if (running || queue.length) ask();
}

function draw() {
  const width = engine.device_width();
  const height = engine.device_height();
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
  }
  const pixels = engine.paint();
  paint2d.putImageData(new ImageData(new Uint8ClampedArray(pixels.buffer, pixels.byteOffset, pixels.byteLength), width, height), 0, 0);
}

function sendState() {
  const title = page.url ? engine.title() : "";
  if (title) page.title = title;
  const state = {
    type: "state",
    url: page.url,
    title: page.title,
    loading,
    error,
    back: at > 0,
    forward: at < history.length - 1,
    cursor: engine.cursor(),
    link: engine.hover_link() || "",
    waiting: engine.waiting() + queue.length,
  };
  const key = JSON.stringify(state);
  if (key === lastState) return;
  lastState = key;
  post(state);
}

// ------------------------------------------------------------------ text

function decode(bytes, contentType) {
  let label = /charset=([^;\s]+)/i.exec(contentType || "")?.[1];
  if (!label) {
    const head = new TextDecoder("latin1").decode(bytes.subarray(0, 2048));
    label = /<meta[^>]+charset=["']?([\w-]+)/i.exec(head)?.[1];
  }
  try {
    return new TextDecoder(label || "utf-8").decode(bytes);
  } catch {
    return new TextDecoder("utf-8").decode(bytes);
  }
}

function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

function fileName(url, disposition = "") {
  const named = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(disposition)?.[1];
  if (named) {
    try {
      return decodeURIComponent(named);
    } catch {
      return named;
    }
  }
  try {
    const last = new URL(url).pathname.split("/").filter(Boolean).pop();
    return last ? decodeURIComponent(last) : new URL(url).host;
  } catch {
    return "download";
  }
}
