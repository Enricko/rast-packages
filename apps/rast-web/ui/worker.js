// RAST Web's host worker: it keeps the window's back and forward, the
// files pages use, their cookies and storage, and draws the window's canvas
// (an OffscreenCanvas). Each page runs in a worker of its own (page.js,
// started from a `data:` address, so it has an opaque origin and reaches
// nothing of RAST's): the engine (Blitz, WebAssembly) and the page's
// scripts run there and send their frames here.
//
// Everything a page asks for goes through here, with a browser's rules:
// the account's cookies go only to the page's own site (third-party cookies
// stay out), and cross-origin reads need the site's CORS consent. Pages and
// files come from the package's server program (`/api/rastweb/fetch`),
// which reaches public addresses only.
//
// Messages from the window: init, csrf, open, home, start, back, forward,
// reload, stop, pointer, wheel, key, text, paste, resize, scrollBy,
// scrollTo, cleared.
// To the window: ready, state, offer (a file to save), hint and notice
// (notes about the page), clipboard, open (a new window), failed.

/** Files kept for pages that use them again (logos, styles, fonts). */
const CACHE_BYTES = 96 * 1024 * 1024;
/** The most a page may send in one request. */
const MAX_SENT = 16 * 1024 * 1024;
/** A click or key press lets a page open a window or copy text this long. */
const ACTIVATION_MS = 5000;

let canvas = null;
let paint2d = null;
let csrf = "";
let api = "/api/rastweb";
let language = "en-US";
let userAgent = "";
let size = { width: 800, height: 600, scale: 1 };
/** The engine, compiled once, and the fonts, for every page's worker. */
let wasmModule = null;
let fonts = [];
/** page.js as a `data:` address. */
let pageAddress = "";

/** Well-known sites, for a start page with few of the person's own. */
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

/** Back and forward: `{url, scroll, doc, state}`; the start page is the
 *  url "". Entries a page made with `pushState` share its `doc`. */
const history = [];
let at = -1;

/** The page shown (`doc`) and the one on its way (`next`): `{id, worker,
 *  url, origin, title, scripted, notices}`. */
let doc = null;
let next = null;
let docIds = 0;
let loading = false;
let navigation = 0;
let error = "";
/** When the person last clicked, typed or scrolled. */
let lastInput = -1e9;
let lastState = "";
let pageState = { title: "", cursor: "default", link: "", waiting: 0, scroll: 0, height: 0 };

/** `localStorage` by origin (kept by the server) and `sessionStorage` by
 *  origin (this window only). */
const localStore = new Map();
const localTimers = new Map();
const sessionStore = new Map();

const cache = new Map();
let cacheBytes = 0;

const post = (message, transfer) => self.postMessage(message, transfer || []);

self.onmessage = async (event) => {
  const m = event.data;
  try {
    if (m.type === "init") return await start(m);
    if (!wasmModule) return;
    if (m.type === "pointer" || m.type === "wheel" || m.type === "scrollBy" || m.type === "scrollTo" || m.type === "key" || m.type === "text" || m.type === "paste") {
      if (m.type !== "pointer" || m.kind === 1 || m.kind === 2 || m.type === "key") lastInput = performance.now();
      if (doc) doc.worker.postMessage(m);
      return;
    }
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
        if (doc && !doc.url && !loading) await showStart({ push: false });
        break;
      case "back":
        void traverse(-1);
        break;
      case "forward":
        void traverse(1);
        break;
      case "reload":
        if (history[at] && !history[at].url) await showStart({ push: false });
        else if (history[at]) void open({ url: history[at].url, method: "GET", form: [] }, { push: false, scroll: pageState.scroll });
        break;
      case "stop":
        navigation += 1;
        loading = false;
        if (next) {
          next.worker.terminate();
          next = null;
        }
        sendState();
        break;
      case "resize":
        size = { width: m.width, height: m.height, scale: m.scale };
        for (const d of [doc, next]) if (d) d.worker.postMessage({ type: "resize", ...size });
        break;
      case "cleared":
        localStore.clear();
        sessionStore.clear();
        cache.clear();
        cacheBytes = 0;
        break;
    }
  } catch (e) {
    post({ type: "failed", message: String(e && e.message ? e.message : e) });
  }
};

async function start(m) {
  canvas = m.canvas;
  paint2d = canvas.getContext("2d", { alpha: false });
  csrf = m.csrf;
  api = m.api || api;
  language = m.language || language;
  size = { width: m.width, height: m.height, scale: m.scale };
  if (m.start) startInfo = { ...startInfo, ...m.start };
  const here = (file) => new URL(file, self.location.href);
  const [compiled, page, loaded, status] = await Promise.all([
    WebAssembly.compileStreaming(fetch(here("./engine/rast_web_engine_bg.wasm"), { credentials: "same-origin" })),
    fetch(here("./page.js"), { credentials: "same-origin" }).then((r) => {
      if (!r.ok) throw new Error(`page.js (${r.status})`);
      return r.text();
    }),
    Promise.all(
      m.fonts.map(async (font) => {
        const response = await fetch(here(font.file), { credentials: "same-origin" });
        return { bytes: await response.arrayBuffer(), generic: font.generic };
      }),
    ),
    fetch(`${api}/status`, { credentials: "same-origin" })
      .then((r) => (r.ok ? r.json() : {}))
      .catch(() => ({})),
  ]);
  wasmModule = compiled;
  pageAddress = `data:text/javascript;charset=utf-8,${encodeURIComponent(page)}`;
  fonts = loaded;
  userAgent = status.userAgent || "Mozilla/5.0 (X11; Linux x86_64; rv:128.0) Gecko/20100101 Firefox/128.0";
  post({ type: "ready" });
  if (m.url) await open({ url: m.url, method: "GET", form: [] }, { push: true });
  else await showStart({ push: true });
}

// ------------------------------------------------------------------ page workers

/** Starts a page's worker; it replaces the page shown at its first frame. */
async function startDocument({ url, html, scripted, referrer = "", scroll = 0, state = null, cookie = null }) {
  const origin = originOf(url);
  const live = scripted && origin !== "null";
  const [local, pageCookie] = await Promise.all([live ? loadLocal(origin) : {}, !live ? "" : typeof cookie === "string" ? cookie : documentCookie(url)]);
  if (next) next.worker.terminate();
  const worker = new Worker(pageAddress, { name: "RAST Web page" });
  const d = { id: ++docIds, worker, url, origin, title: "", scripted, notices: 0, lastNotice: 0, html, referrer, frames: 0, problems: [], failedRequests: 0, stats: null };
  next = d;
  if (scripted && /^https?:/.test(url)) setTimeout(() => reportPage(d), 12_000);
  worker.onmessage = (event) => {
    try {
      fromPage(d, event.data);
    } catch (e) {
      console.error("RAST Web: a page's message failed", e);
    }
  };
  worker.onerror = (event) => {
    event.preventDefault();
    problem(d, `the page's worker stopped: ${event.message}`);
    console.error(`RAST Web: a page's worker stopped: ${event.message} (${event.filename}:${event.lineno})`);
    if (d === next || d === doc) {
      loading = false;
      error = `The page stopped: ${event.message || "its engine failed"}.`;
      sendState();
    }
  };
  worker.postMessage({
    type: "boot",
    module: wasmModule,
    fonts,
    url,
    html,
    scripted,
    referrer,
    scroll,
    width: size.width,
    height: size.height,
    scale: size.scale,
    dark: startInfo.dark,
    language,
    userAgent,
    cookie: pageCookie,
    local,
    session: sessionStore.get(origin) || {},
    historyLength: history.length,
    historyState: state,
  });
  return d;
}

/** The page's first frame: it becomes the page shown. */
function swapIn(d) {
  if (doc && doc !== d) doc.worker.terminate();
  doc = d;
  next = null;
  loading = false;
  pageState = { title: "", cursor: "default", link: "", waiting: 0, scroll: 0, height: 0 };
  sendState();
}

const PAGE_MESSAGES = new Set(["frame", "state", "navigate", "history", "traverse", "fetch", "local", "session", "cookie", "clipboard", "open", "notice", "console", "failed", "broken", "stats"]);

/** Preview diagnostics: what went wrong in a page, for its report. */
function problem(d, text) {
  if (d.problems.length < 8) d.problems.push(String(text).slice(0, 600));
}

/** Preview diagnostics: 12 s after a web page starts, the window tells the
 *  server program (its log, without addresses) how the page went — to find
 *  why a page stays empty on one computer and opens on another. */
function reportPage(d) {
  const version = /\/appfiles\/rastweb\/([^/]+)\//.exec(self.location.href)?.[1] || "";
  const browser = `${(/(Chrome|Firefox|Edg)\/[\d.]+|Version\/[\d.]+ Safari/.exec(navigator.userAgent) || [""])[0]} ${navigator.platform || ""} cores=${navigator.hardwareConcurrency || 0} memory=${navigator.deviceMemory || 0}`;
  const stats = d.stats ? `scripts: classic ${d.stats.classic}, modules ${d.stats.modules} (ran ${d.stats.modulesRun}, failed ${d.stats.modulesFailed}), blob import ${d.stats.blobImport || "untested"}` : "scripts: no stats";
  void fetch(`${api}/report`, {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json", "x-csrf-token": csrf },
    body: JSON.stringify({
      window: decodeURIComponent(version),
      browser,
      frames: d.frames,
      height: d === doc ? pageState.height : 0,
      scripted: d.scripted,
      failedRequests: d.failedRequests,
      problems: [stats, ...d.problems],
    }),
  }).catch(() => {});
}

/** A message from a page's worker. The page is untrusted: everything is
 *  checked here. */
function fromPage(d, m) {
  if (!m || typeof m !== "object" || !PAGE_MESSAGES.has(m.type)) return;
  if (d !== doc && d !== next) return;
  switch (m.type) {
    case "frame":
      d.frames += 1;
      if (d === next) swapIn(d);
      draw(m);
      d.worker.postMessage({ type: "drawn" });
      break;
    case "state":
      if (d !== doc) return;
      pageState = {
        title: String(m.title || "").slice(0, 300),
        cursor: typeof m.cursor === "string" ? m.cursor.slice(0, 40) : "default",
        link: typeof m.link === "string" ? m.link.slice(0, 2048) : "",
        waiting: Number(m.waiting) || 0,
        scroll: Number(m.scroll) || 0,
        height: Number(m.height) || 0,
      };
      if (d.url) d.title = pageState.title;
      sendState();
      break;
    case "navigate": {
      if (d !== doc) return;
      const url = webAddress(m.url);
      if (!url) return;
      const method = m.method === "POST" ? "POST" : "GET";
      const form = Array.isArray(m.form) ? m.form.filter((p) => Array.isArray(p) && p.length === 2).map(([k, v]) => [String(k), String(v)]).slice(0, 2000) : [];
      void open({ url, method, form }, { push: !m.replace, referrer: d.url });
      break;
    }
    case "history":
      if (d !== doc) return;
      pageHistory(d, m);
      break;
    case "traverse":
      if (d !== doc) return;
      void traverse(Math.trunc(Number(m.delta) || 0));
      break;
    case "fetch":
      void pageFetch(d, m);
      break;
    case "local":
      if (d.origin !== "null" && m.items && typeof m.items === "object") saveLocal(d.origin, m.items);
      break;
    case "session":
      if (d.origin !== "null" && m.items && typeof m.items === "object") sessionStore.set(d.origin, copyItems(m.items));
      break;
    case "cookie":
      if (d.origin !== "null" && typeof m.text === "string") void setCookie(d, m.text.slice(0, 4096));
      break;
    case "clipboard":
      if (d === doc && typeof m.text === "string" && activated()) post({ type: "clipboard", text: m.text.slice(0, 1 << 20) });
      break;
    case "open": {
      const url = webAddress(m.url);
      if (d === doc && url && activated()) {
        lastInput = -1e9;
        post({ type: "open", url });
      }
      break;
    }
    case "notice": {
      const now = performance.now();
      if (d !== doc || d.notices >= 20 || now - d.lastNotice < 1000) return;
      d.notices += 1;
      d.lastNotice = now;
      post({ type: "notice", text: `${hostName(d.url)} says: ${String(m.text).slice(0, 500)}` });
      break;
    }
    case "stats":
      d.stats = {
        classic: Number(m.classic) || 0,
        modules: Number(m.modules) || 0,
        modulesRun: Number(m.modulesRun) || 0,
        modulesFailed: Number(m.modulesFailed) || 0,
        blobImport: String(m.blobImport || "").slice(0, 300),
      };
      break;
    case "console":
      if (m.level === "error") problem(d, m.text);
      d.logged = (d.logged || 0) + 1;
      if (d.logged <= 50) console.warn(`[page ${hostName(d.url)}]`, String(m.text).slice(0, 4000));
      break;
    case "broken":
      problem(d, "the engine stopped inside the page's scripts");
      // The engine stopped inside this page's scripts: the page again,
      // drawn from its HTML alone.
      if (d.scripted && !d.reopened) {
        d.reopened = true;
        const scroll = d === doc ? pageState.scroll : 0;
        void startDocument({ url: d.url, html: d.html, scripted: false, referrer: d.referrer, scroll });
        post({ type: "notice", text: "RAST Web shows this page without its scripts: they stopped its engine." });
      }
      break;
    case "failed":
      problem(d, `the page failed to start: ${m.message}`);
      if (d === next) {
        next.worker.terminate();
        next = null;
        loading = false;
      }
      error = `The page stopped: ${String(m.message).slice(0, 300)}`;
      sendState();
      break;
  }
}

function activated() {
  return performance.now() - lastInput < ACTIVATION_MS;
}

function draw(m) {
  const width = m.width >>> 0;
  const height = m.height >>> 0;
  if (!(m.pixels instanceof ArrayBuffer) || !width || !height || width > 16384 || height > 16384 || m.pixels.byteLength !== width * height * 4) return;
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
  }
  paint2d.putImageData(new ImageData(new Uint8ClampedArray(m.pixels), width, height), 0, 0);
}

// ------------------------------------------------------------------ start page

/** The start page: a search box and shortcuts to the sites the person opens
 *  most (kept per account by the server program), filled up with well-known
 *  sites. */
async function showStart(how) {
  let sites = [];
  try {
    const response = await fetch(`${api}/start`, { credentials: "same-origin" });
    if (response.ok) sites = (await response.json()).sites || [];
  } catch {}
  const known = new Map([...SUGGESTED, ...SEARCH_SITES].map((s) => [hostName(s.url), s.title]));
  const shown = [];
  const seen = new Set();
  for (const site of [...sites, ...SUGGESTED]) {
    const host = hostName(site.url);
    if (!host || seen.has(host) || shown.length >= 8) continue;
    seen.add(host);
    shown.push({ url: site.url, name: site.title || known.get(host) || site.guess || host.replace(/^www\./, "") });
  }
  const mine = ++navigation;
  if (how.push) pushHistory({ url: "", doc: 0 });
  error = "";
  const d = await startDocument({ url: "about:blank", html: startPage(shown), scripted: false });
  if (mine !== navigation) return;
  d.start = true;
  history[at].doc = d.id;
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


// ------------------------------------------------------------------ pages

async function traverse(step) {
  const target = at + step;
  if (!history[target] || step === 0) return;
  if (history[at]) history[at].scroll = pageState.scroll;
  const from = history[at];
  at = target;
  const entry = history[at];
  if (doc && entry.doc === doc.id && from && from.doc === doc.id) {
    // The same page: its own `popstate`.
    doc.url = entry.url;
    doc.worker.postMessage({ type: "popstate", url: entry.url, state: entry.state ?? null });
    sendState();
    return;
  }
  if (!entry.url) {
    navigation += 1;
    loading = false;
    await showStart({ push: false });
    return;
  }
  await open({ url: entry.url, method: "GET", form: [] }, { push: false, scroll: entry.scroll, state: entry.state });
}

function pageHistory(d, m) {
  const url = m.url === undefined ? d.url : webAddress(m.url);
  if (!url || originOf(url) !== d.origin) return;
  let state = null;
  try {
    state = m.state === undefined ? null : structuredClone(m.state);
  } catch {}
  d.url = url;
  if (m.op === "push") {
    if (history[at]) history[at].scroll = pageState.scroll;
    pushHistory({ url, doc: d.id, state });
  } else if (history[at]) {
    history[at].url = url;
    history[at].state = state;
  }
  sendState();
}

/** Opens a page: a link, a form, the address bar, Back or Forward. */
async function open(nav, how) {
  const mine = ++navigation;
  loading = true;
  error = "";
  sendState();
  let got;
  try {
    got = await askServer({ url: nav.url, method: nav.method, form: nav.form, main: true, referer: how.referrer || (doc && doc.url) || undefined, language });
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
  let scripted = false;
  if (!attachment && (type === "text/html" || type === "application/xhtml+xml" || type === "")) {
    html = decode(got.bytes, got.type);
    scripted = true;
  } else if (!attachment && type.startsWith("image/")) {
    html = `<!doctype html><html><head><title>${escapeHtml(fileName(got.url))}</title></head><body style="margin:0;background:#1c1f24;min-height:100vh;display:flex;align-items:center;justify-content:center"><img src="${escapeHtml(got.url)}" style="max-width:100%;max-height:100vh"></body></html>`;
    cachePut(cacheKey(got.url, true), { url: got.url, status: got.status, headers: got.headers, bytes: got.bytes });
  } else if (!attachment && (type.startsWith("text/") || type === "application/json")) {
    html = `<!doctype html><html><head><title>${escapeHtml(fileName(got.url))}</title></head><body style="margin:0"><pre style="white-space:pre-wrap;font-family:monospace;font-size:13px;padding:12px;margin:0">${escapeHtml(decode(got.bytes, got.type))}</pre></body></html>`;
  } else {
    // A file to keep, not a page: the window offers to save it.
    loading = false;
    post({ type: "offer", url: got.url, request: nav, name: fileName(got.url, got.disposition), size: got.bytes.length, contentType: type });
    sendState();
    return;
  }
  if (how.push) pushHistory({ url: got.url, doc: 0, state: null });
  else if (history[at]) history[at].url = got.url;
  const d = await startDocument({ url: got.url, html, scripted, referrer: how.referrer || (doc && doc.url) || "", scroll: how.scroll || 0, state: how.state ?? null, cookie: got.cookie });
  if (mine !== navigation) {
    d.worker.terminate();
    if (next === d) next = null;
    return;
  }
  if (history[at]) history[at].doc = d.id;
}

function pushHistory(entry) {
  if (history[at]) history[at].scroll = pageState.scroll;
  history.splice(at + 1);
  history.push({ scroll: 0, state: null, ...entry });
  at = history.length - 1;
  if (history.length > 200) {
    history.shift();
    at -= 1;
  }
}

// ------------------------------------------------------------------ the page's requests

/** One page or file from the server program. */
async function askServer(body) {
  const response = await fetch(`${api}/fetch`, {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json", "x-csrf-token": csrf },
    // The answer describes itself in its body: proxies in front of RAST
    // refuse a site's long header lists.
    body: JSON.stringify({ ...body, framed: true }),
  });
  if (!response.ok) {
    let message = `That page failed to load (${response.status}).`;
    const text = await response.text().catch(() => "");
    try {
      const answer = JSON.parse(text);
      if (answer && typeof answer.message === "string") message = answer.message;
      else if (answer && answer.error && typeof answer.error.message === "string") message = answer.error.message;
    } catch {
      if (response.status === 422 && text) console.warn("RAST Web: the server refused a request:", text.slice(0, 300));
    }
    if (response.status === 401) message = "You are signed out. Sign in again to go on.";
    throw new Error(message);
  }
  // The description's length (4 bytes), the description (JSON), the bytes.
  const all = new Uint8Array(await response.arrayBuffer());
  const length = all.length >= 4 ? new DataView(all.buffer, all.byteOffset, 4).getUint32(0) : -1;
  if (length < 0 || 4 + length > all.length) throw new Error("That page failed to load (RAST Web's server answered in a form this window does not read). Reload this browser tab.");
  const about = JSON.parse(new TextDecoder().decode(all.subarray(4, 4 + length)));
  return {
    url: typeof about.url === "string" && about.url ? about.url : body.url,
    status: Number(about.status) || 0,
    type: typeof about.type === "string" ? about.type : "",
    disposition: typeof about.disposition === "string" ? about.disposition : "",
    headers: Array.isArray(about.headers) ? about.headers.filter((h) => Array.isArray(h) && h.length === 2).map(([n, v]) => [String(n), String(v)]) : [],
    cookie: typeof about.cookie === "string" ? about.cookie : null,
    bytes: all.slice(4 + length),
  };
}

/** A site: its registrable part, roughly (`news.example.co.uk` →
 *  `example.co.uk`). */
function siteOf(origin) {
  let host;
  try {
    host = new URL(origin).hostname;
  } catch {
    return origin;
  }
  if (/^[\d.]+$/.test(host) || host.includes(":")) return host;
  const parts = host.split(".");
  if (parts.length <= 2) return host;
  const second = parts[parts.length - 2];
  const short = parts[parts.length - 1].length === 2 && /^(co|com|net|org|gov|edu|ac|or|ne|go|gob|nic|mil|ltd|plc|sch)$/.test(second);
  return parts.slice(short ? -3 : -2).join(".");
}

const SAFE_HEADERS = new Set(["accept", "accept-language", "content-language", "content-type"]);
const SAFE_TYPES = new Set(["application/x-www-form-urlencoded", "multipart/form-data", "text/plain"]);
const EXPOSED = new Set(["cache-control", "content-language", "content-length", "content-type", "expires", "last-modified", "pragma"]);

function header(headers, name) {
  const found = headers.find(([n]) => n.toLowerCase() === name);
  return found ? found[1] : null;
}

/** Whether a site lets `origin` read its answer (CORS). */
function corsAllows(headers, origin, credentialed) {
  const allow = header(headers, "access-control-allow-origin");
  if (allow === null) return false;
  if (allow.trim() === "*") return !credentialed;
  if (allow.trim() !== origin) return false;
  return !credentialed || (header(headers, "access-control-allow-credentials") || "").trim() === "true";
}

function base64(bytes) {
  let out = "";
  for (let i = 0; i < bytes.length; i += 0x8000) out += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(out);
}

function cacheKey(url, credentialed) {
  return `${credentialed ? "c" : "a"} ${url}`;
}

/** A request from a page's scripts or its engine. */
async function pageFetch(d, m) {
  const id = Number(m.id);
  const reply = (answer, transfer) => {
    if (d === doc || d === next) d.worker.postMessage({ type: "fetched", id, ...answer }, transfer || []);
  };
  try {
    const url = webAddress(m.url);
    if (!url) throw new Error("Failed to fetch");
    const kind = ["fetch", "resource", "script", "module", "image"].includes(m.kind) ? m.kind : "fetch";
    const method = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"].includes(String(m.method).toUpperCase()) ? String(m.method).toUpperCase() : "GET";
    const target = originOf(url);
    const sameOrigin = d.origin !== "null" && target === d.origin;
    const sameSite = d.origin !== "null" && siteOf(target) === siteOf(d.origin);
    const mode = kind === "fetch" ? (["cors", "no-cors", "same-origin"].includes(m.mode) ? m.mode : "cors") : kind === "module" ? "cors" : "no-cors";
    if (mode === "same-origin" && !sameOrigin) throw new Error("Failed to fetch");
    let credentialed;
    if (kind === "fetch") credentialed = m.credentials === "include" ? sameSite : m.credentials === "omit" ? false : sameOrigin;
    else if (kind === "module") credentialed = sameOrigin;
    else credentialed = sameSite;
    const headers = Array.isArray(m.headers)
      ? m.headers
          .filter((h) => Array.isArray(h) && h.length === 2)
          .map(([n, v]) => [String(n).toLowerCase().slice(0, 256), String(v).slice(0, 8192)])
          .slice(0, 64)
      : [];
    let body = null;
    if (m.body instanceof ArrayBuffer && method !== "GET" && method !== "HEAD") {
      if (m.body.byteLength > MAX_SENT) throw new Error("Failed to fetch: the request is larger than 16 MiB.");
      body = base64(new Uint8Array(m.body));
    }
    const cors = mode === "cors" && !sameOrigin;
    const cacheable = kind !== "fetch" && method === "GET";
    if (cacheable) {
      const kept = cache.get(cacheKey(url, credentialed));
      if (kept) {
        cache.delete(cacheKey(url, credentialed));
        cache.set(cacheKey(url, credentialed), kept);
        const bytes = kept.bytes.slice().buffer;
        return reply({ ok: true, status: kept.status, statusText: "", url: kept.url, headers: kept.headers, body: bytes, responseType: "basic", redirected: kept.url !== url }, [bytes]);
      }
    }
    if (cors) {
      const contentType = (header(headers, "content-type") || "").split(";")[0].trim().toLowerCase();
      const unsafe = headers.filter(([n]) => !SAFE_HEADERS.has(n) || (n === "content-type" && !SAFE_TYPES.has(contentType))).map(([n]) => n);
      if (!["GET", "HEAD", "POST"].includes(method) || unsafe.length) {
        const pre = await askServer({ url, preflight: { method, headers: unsafe.join(",") }, origin: d.origin, credentials: false, language });
        const allowed = (header(pre.headers, "access-control-allow-methods") || "").split(",").map((s) => s.trim().toUpperCase());
        const allowedHeaders = (header(pre.headers, "access-control-allow-headers") || "").split(",").map((s) => s.trim().toLowerCase());
        const wildcard = !credentialed;
        if (
          pre.status < 200 ||
          pre.status > 299 ||
          !corsAllows(pre.headers, d.origin, credentialed) ||
          (!["GET", "HEAD", "POST"].includes(method) && !allowed.includes(method) && !(wildcard && allowed.includes("*"))) ||
          unsafe.some((n) => !allowedHeaders.includes(n) && !(wildcard && allowedHeaders.includes("*")))
        ) {
          throw new Error("Failed to fetch: the site gave no CORS consent.");
        }
      }
    }
    const sendOrigin = cors || (method !== "GET" && method !== "HEAD");
    const got = await askServer({
      url,
      method,
      headers,
      body: body ?? undefined,
      origin: sendOrigin && d.origin !== "null" ? d.origin : undefined,
      credentials: credentialed,
      referer: d.url && d.url.startsWith("http") ? d.url : undefined,
      cookieFor: credentialed && d.url.startsWith("http") ? d.url : undefined,
      language,
    });
    if (got.cookie !== null && credentialed) d.worker.postMessage({ type: "cookie", cookie: got.cookie });
    let type = "basic";
    let shownHeaders = got.headers;
    if (cors) {
      if (!corsAllows(got.headers, d.origin, credentialed)) throw new Error("Failed to fetch: the site gave no CORS consent.");
      type = "cors";
      const expose = (header(got.headers, "access-control-expose-headers") || "").split(",").map((s) => s.trim().toLowerCase());
      shownHeaders = got.headers.filter(([n]) => EXPOSED.has(n.toLowerCase()) || expose.includes(n.toLowerCase()) || (!credentialed && expose.includes("*")));
    } else if (mode === "no-cors" && kind === "fetch" && !sameOrigin) {
      return reply({ ok: true, status: 0, statusText: "", url: "", headers: [], body: null, responseType: "opaque", redirected: false });
    }
    if (cacheable && got.status >= 200 && got.status < 300) cachePut(cacheKey(url, credentialed), { url: got.url, status: got.status, headers: shownHeaders, bytes: got.bytes });
    const bytes = got.bytes.buffer;
    reply({ ok: true, status: got.status, statusText: "", url: got.url, headers: shownHeaders, body: bytes, responseType: type, redirected: got.url !== url }, [bytes]);
  } catch (e) {
    d.failedRequests += 1;
    if (m.kind === "script" || m.kind === "module") problem(d, `a ${m.kind} request failed: ${e && e.message ? e.message : e}`);
    reply({ ok: false, error: String(e && e.message ? e.message : e) });
  }
}

function cachePut(key, entry) {
  if (entry.bytes.length > 16 * 1024 * 1024 || cache.has(key)) return;
  cache.set(key, { ...entry, bytes: entry.bytes.slice() });
  cacheBytes += entry.bytes.length;
  for (const [k, value] of cache) {
    if (cacheBytes <= CACHE_BYTES) break;
    cache.delete(k);
    cacheBytes -= value.bytes.length;
  }
}

// ------------------------------------------------------------------ cookies and storage

async function documentCookie(url) {
  try {
    const response = await fetch(`${api}/cookie`, {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json", "x-csrf-token": csrf },
      body: JSON.stringify({ url }),
    });
    return response.ok ? (await response.json()).cookie || "" : "";
  } catch {
    return "";
  }
}

async function setCookie(d, text) {
  if (!d.url.startsWith("http")) return;
  try {
    const response = await fetch(`${api}/cookie`, {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json", "x-csrf-token": csrf },
      body: JSON.stringify({ url: d.url, set: text }),
    });
    if (response.ok && (d === doc || d === next)) d.worker.postMessage({ type: "cookie", cookie: (await response.json()).cookie || "" });
  } catch {}
}

function copyItems(items) {
  const out = {};
  let bytes = 0;
  for (const [k, v] of Object.entries(items)) {
    const key = String(k);
    const value = String(v);
    bytes += (key.length + value.length) * 2;
    if (bytes > 5 * 1024 * 1024) break;
    out[key] = value;
  }
  return out;
}

async function loadLocal(origin) {
  if (localStore.has(origin)) return localStore.get(origin);
  try {
    const response = await fetch(`${api}/storage?origin=${encodeURIComponent(origin)}`, { credentials: "same-origin" });
    const items = response.ok ? (await response.json()).items || {} : {};
    localStore.set(origin, items);
    return items;
  } catch {
    return {};
  }
}

function saveLocal(origin, items) {
  const kept = copyItems(items);
  localStore.set(origin, kept);
  clearTimeout(localTimers.get(origin));
  localTimers.set(
    origin,
    setTimeout(() => {
      localTimers.delete(origin);
      void fetch(`${api}/storage`, {
        method: "PUT",
        credentials: "same-origin",
        headers: { "content-type": "application/json", "x-csrf-token": csrf },
        body: JSON.stringify({ origin, items: localStore.get(origin) || {} }),
      }).catch(() => {});
    }, 400),
  );
}

// ------------------------------------------------------------------ state

function sendState() {
  const url = doc && !doc.start ? doc.url : "";
  const state = {
    type: "state",
    url,
    title: url ? pageState.title || (doc && doc.title) || "" : "",
    loading,
    error,
    back: at > 0,
    forward: at < history.length - 1,
    cursor: pageState.cursor,
    link: pageState.link,
    waiting: pageState.waiting,
    scroll: pageState.scroll,
    height: pageState.height,
  };
  const key = JSON.stringify(state);
  if (key === lastState) return;
  lastState = key;
  post(state);
}

// ------------------------------------------------------------------ addresses and text

function webAddress(text) {
  try {
    const u = new URL(String(text));
    return u.protocol === "http:" || u.protocol === "https:" ? u.href : null;
  } catch {
    return null;
  }
}

function originOf(url) {
  try {
    const u = new URL(url);
    return u.protocol === "http:" || u.protocol === "https:" ? u.origin : "null";
  } catch {
    return "null";
  }
}

function hostName(url) {
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
}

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

