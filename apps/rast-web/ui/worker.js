// RAST Web's worker: runs the page engine (Blitz, WebAssembly) off the
// desktop's thread and draws into the window's canvas (an OffscreenCanvas).
// Pages and their files come from the package's server program
// (`/api/rastweb/fetch`); the engine runs no page JavaScript.
//
// Messages from the window: init, open, home, start (the start page's search
// engine and colours), back, forward, reload, stop, pointer, wheel, key,
// text, paste, resize, scrollBy, scrollTo.
// To the window: ready, state, offer (a file to save), hint (a note about
// the page), clipboard, failed.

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

/** Sites that work well without JavaScript, for a start page with few of
 *  the person's own. */
const SUGGESTED = [
  { url: "https://en.wikipedia.org/", title: "Wikipedia" },
  { url: "https://news.ycombinator.com/", title: "Hacker News" },
  { url: "https://github.com/", title: "GitHub" },
  { url: "https://www.bbc.com/news", title: "BBC News" },
  { url: "https://lite.cnn.com/", title: "CNN Lite" },
  { url: "https://docs.rs/", title: "Docs.rs" },
  { url: "https://lobste.rs/", title: "Lobsters" },
  { url: "https://www.bing.com/news", title: "Bing News" },
];
/** The search engines' sites, by name. */
const SEARCH_SITES = [
  { url: "https://www.bing.com/", title: "Bing" },
  { url: "https://html.duckduckgo.com/", title: "DuckDuckGo" },
  { url: "https://search.brave.com/", title: "Brave Search" },
];
/** Tile colours, chosen by the site's name. */
const TILE_COLORS = ["#c2552d", "#2f6fdd", "#1f8f5f", "#8a4fd6", "#c23f74", "#0f8a9c", "#b07a12", "#5b6472"];

/** The start page's search form and colours (from the window). */
let startInfo = { action: "https://www.bing.com/search", param: "q", label: "Bing", dark: false };

/** Back and forward: `{url, scroll}`; the start page is the url "". */
const history = [];
let at = -1;
/** The page shown: `{url, title}`; `loading` while one is on its way. */
let page = { url: "", title: "" };
let loading = false;
let navigation = 0;
let error = "";

const queue = [];
let running = 0;
/** When the person last scrolled, pointed or typed, or a page opened: the
 *  page's own motion (fading scroll bars, transitions) is drawn for a while
 *  after. */
let lastInput = 0;
const MOTION_MS = 5000;
let motionTimer = 0;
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
    if (m.type === "pointer" || m.type === "wheel" || m.type === "scrollBy" || m.type === "scrollTo" || m.type === "key" || m.type === "text") lastInput = performance.now();
    switch (m.type) {
      case "csrf":
        csrf = m.csrf;
        break;
      case "open":
        void open({ url: m.url, method: "GET", form: [] }, { push: true });
        break;
      case "home":
        navigation += 1;
        loading = false;
        await showStart({ push: true });
        break;
      case "start":
        startInfo = { ...startInfo, ...m.start };
        if (!page.url && !loading) await showStart({ push: false });
        break;
      case "back":
        void travel(-1);
        break;
      case "forward":
        void travel(1);
        break;
      case "reload":
        if (history[at] && !history[at].url) await showStart({ push: false });
        else if (history[at]) void open({ url: history[at].url, method: "GET", form: [] }, { push: false, scroll: engine.scroll_y() });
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
      case "scrollTo":
        engine.scroll_to(m.y);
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
  if (m.start) startInfo = { ...startInfo, ...m.start };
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
  else await showStart({ push: true });
}

// ------------------------------------------------------------------ start page

/** The start page: a search box and shortcuts to the sites the person opens
 *  most (kept per account by the server program), filled up with sites that
 *  work well without JavaScript. */
async function showStart(how) {
  let sites = [];
  try {
    const response = await fetch(`${api}/start`, { credentials: "same-origin" });
    if (response.ok) sites = (await response.json()).sites || [];
  } catch {}
  const hostOf = (url) => {
    try {
      return new URL(url).host;
    } catch {
      return "";
    }
  };
  const known = new Map([...SUGGESTED, ...SEARCH_SITES].map((s) => [hostOf(s.url), s.title]));
  const shown = [];
  const seen = new Set();
  for (const site of [...sites, ...SUGGESTED]) {
    const host = hostOf(site.url);
    if (!host || seen.has(host) || shown.length >= 8) continue;
    seen.add(host);
    shown.push({ url: site.url, name: site.title || known.get(host) || site.guess || host.replace(/^www\./, "") });
  }
  if (how.push) pushHistory("");
  page = { url: "", title: "" };
  error = "";
  engine.load(startPage(shown), "about:blank");
  dirty = true;
  sendState();
  ask();
}

function startPage(sites) {
  const dark = startInfo.dark;
  const ink = dark ? "#e6e8eb" : "#1f2328";
  const dim = dark ? "#9aa3ad" : "#5f6773";
  const ground = dark ? "#1d2025" : "#f6f7f9";
  const field = dark ? "#2a2e35" : "#ffffff";
  const line = dark ? "#3a4048" : "#d0d7de";
  const hover = dark ? "#2a2e35" : "#eaedf1";
  const tiles = sites
    .map((site) => {
      let sum = 0;
      for (const c of site.name) sum = (sum * 31 + c.charCodeAt(0)) >>> 0;
      const color = TILE_COLORS[sum % TILE_COLORS.length];
      const letter = escapeHtml([...site.name.replace(/^(the|www)\b\.?\s*/i, "")][0]?.toUpperCase() || "•");
      return `<a class="tile" href="${escapeHtml(site.url)}"><span class="badge" style="background:${color}">${letter}</span><span class="name">${escapeHtml(site.name)}</span></a>`;
    })
    .join("");
  return `<!doctype html><html><head><title>New page</title><style>
    html{background:${ground}}
    body{margin:0;font-family:sans-serif;color:${ink}}
    .wrap{max-width:620px;margin:0 auto;padding:13vh 24px 40px;display:flex;flex-direction:column;align-items:center}
    .brand{display:flex;align-items:center;gap:12px;font-size:28px;font-weight:600;margin-bottom:26px}
    form{display:flex;width:100%;gap:8px}
    input{flex:1;height:46px;padding:0 20px;border:1px solid ${line};border-radius:23px;font-size:15px;background:${field};color:${ink}}
    button{height:46px;padding:0 22px;border:0;border-radius:23px;background:#c2552d;color:#fff;font-size:14px;font-weight:600}
    .tiles{display:flex;flex-wrap:wrap;justify-content:center;width:100%;margin-top:34px}
    .tile{display:flex;flex-direction:column;align-items:center;width:25%;box-sizing:border-box;padding:14px 6px;border-radius:14px;text-decoration:none;color:${ink}}
    .tile:hover{background:${hover}}
    .badge{display:flex;align-items:center;justify-content:center;width:46px;height:46px;border-radius:23px;color:#fff;font-size:19px;font-weight:600;margin-bottom:9px}
    .name{font-size:12.5px;color:${dim};max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  </style></head><body><div class="wrap">
    <div class="brand"><svg width="36" height="36" viewBox="0 0 24 24"><rect x="1" y="1" width="22" height="22" rx="6" fill="#c2552d"/><circle cx="12" cy="12" r="6" fill="none" stroke="#fff" stroke-width="1.5"/><path d="M6 12h12M12 6c-1.9 1.7-2.8 3.7-2.8 6s.9 4.3 2.8 6c1.9-1.7 2.8-3.7 2.8-6S13.9 7.7 12 6z" fill="none" stroke="#ffe2d2" stroke-width="1.2"/></svg>RAST Web</div>
    <form action="${escapeHtml(startInfo.action)}" method="get"><input name="${escapeHtml(startInfo.param)}" placeholder="Search with ${escapeHtml(startInfo.label)}" autofocus><button type="submit">Search</button></form>
    <div class="tiles">${tiles}</div>
  </div></body></html>`;
}

/** Whether a page is built by its scripts: several scripts and little text
 *  in what the site sends. */
function scripted(html) {
  if ((html.match(/<script\b/gi) || []).length < 2) return false;
  const text = html
    .replace(/<head\b[\s\S]*?<\/head>/i, " ")
    .replace(/<(script|style|template|svg)\b[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&[#\w]+;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return text.length < 400;
}

// ------------------------------------------------------------------ pages

async function travel(step) {
  const next = at + step;
  if (!history[next]) return;
  if (history[at]) history[at].scroll = engine.scroll_y();
  at = next;
  const entry = history[at];
  if (!entry.url) {
    navigation += 1;
    loading = false;
    await showStart({ push: false });
    return;
  }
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
  lastInput = performance.now();
  const hint = type === "text/html" && scripted(html);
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
  if (hint) post({ type: "hint", text: "This site builds its page with JavaScript, which RAST Web leaves out, so the page may look empty. Sites that send finished pages, like Wikipedia and news sites, show in full." });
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
  // So does the page's own motion, about 30 times a second, for a while.
  else if (!motionTimer && performance.now() - lastInput < MOTION_MS && engine.animating()) {
    motionTimer = setTimeout(() => {
      motionTimer = 0;
      dirty = true;
      ask();
    }, 33);
  }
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
    scroll: Math.round(engine.scroll_y()),
    height: Math.round(engine.content_height()),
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
