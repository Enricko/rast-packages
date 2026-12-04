// The page's window: `location`, `history`, storage, `navigator`, media
// queries, computed styles, animation frames, the observers (mutation,
// intersection, resize), custom elements, and the smaller globals.

import { S, activated, domException, report, resolveURL, toHost, touch } from "./shared.js";
import { Event, HashChangeEvent, MessageEvent, dispatch } from "./events.js";
import { Document, ID, Node, NodeList, document, hooks, parseFragment, upgrade, wrap } from "./dom.js";
import { runJavascriptURL, onLinkNavigate } from "./elements.js";

const E = () => S.E;

// ------------------------------------------------------------------ navigation

/** Opens another page in this window, or moves within this one when only
 *  the `#fragment` differs. */
export function navigateTo(url, options = {}) {
  const raw = String(url);
  if (/^\s*javascript:/i.test(raw)) {
    runJavascriptURL(raw);
    return;
  }
  const target = resolveURL(raw);
  if (!target) throw domException(`'${raw}' is not a valid URL.`, "SyntaxError");
  if (options.target && options.target !== "_self" && options.target !== "_top" && options.target !== "_parent") {
    openWindow(target);
    return;
  }
  if (!options.reload && sameDocument(target, S.url) && new URL(target).hash) {
    fragmentTo(target, options.replace);
    return;
  }
  toHost({ type: "navigate", url: target, method: "GET", form: [], replace: !!options.replace, reload: !!options.reload });
}
onLinkNavigate((url, options) => navigateTo(url, options));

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

/** A move to `#fragment` on this page: a history entry, the scroll, and
 *  `hashchange`. */
export function fragmentTo(url, replace) {
  const old = S.url;
  S.url = url;
  S.historyState = null;
  toHost({ type: "history", op: replace ? "replace" : "push", url, state: null });
  if (!replace) S.historyLength += 1;
  scrollToFragment(new URL(url).hash);
  if (old !== url) setTimeout(() => dispatch(self, new HashChangeEvent("hashchange", { oldURL: old, newURL: url })), 0);
}

export function scrollToFragment(hash) {
  let name = hash.replace(/^#/, "");
  try {
    name = decodeURIComponent(name);
  } catch {}
  if (!name || name === "top") {
    E().scroll_page(0, 0);
  } else if (!E().go_to_fragment(name)) {
    const target = document.querySelector(`[name="${name.replace(/"/g, '\\"')}"]`);
    target?.scrollIntoView();
  }
  touch();
}

export class Location {
  get href() {
    return S.url;
  }
  set href(url) {
    navigateTo(url);
  }
  _part(name) {
    try {
      return new URL(S.url)[name];
    } catch {
      return "";
    }
  }
  _set(name, value) {
    const u = new URL(S.url);
    u[name] = value;
    navigateTo(u.href);
  }
  get protocol() {
    return this._part("protocol");
  }
  set protocol(v) {
    this._set("protocol", v);
  }
  get host() {
    return this._part("host");
  }
  set host(v) {
    this._set("host", v);
  }
  get hostname() {
    return this._part("hostname");
  }
  set hostname(v) {
    this._set("hostname", v);
  }
  get port() {
    return this._part("port");
  }
  set port(v) {
    this._set("port", v);
  }
  get pathname() {
    return this._part("pathname");
  }
  set pathname(v) {
    this._set("pathname", v);
  }
  get search() {
    return this._part("search");
  }
  set search(v) {
    this._set("search", v);
  }
  get hash() {
    return this._part("hash");
  }
  set hash(v) {
    const u = new URL(S.url);
    u.hash = String(v);
    fragmentTo(u.href, false);
  }
  get origin() {
    return S.origin;
  }
  get ancestorOrigins() {
    return Object.assign([], { contains: () => false, item: () => null });
  }
  assign(url) {
    navigateTo(url);
  }
  replace(url) {
    navigateTo(url, { replace: true });
  }
  reload() {
    navigateTo(S.url, { reload: true, replace: true });
  }
  toString() {
    return S.url;
  }
  valueOf() {
    return this;
  }
}
export const location = new Location();

export class History {
  get length() {
    return S.historyLength;
  }
  get state() {
    return S.historyState;
  }
  get scrollRestoration() {
    return S.scrollRestoration || "auto";
  }
  set scrollRestoration(v) {
    S.scrollRestoration = v === "manual" ? "manual" : "auto";
  }
  pushState(state, _title, url) {
    change(state, url, "push");
  }
  replaceState(state, _title, url) {
    change(state, url, "replace");
  }
  back() {
    toHost({ type: "traverse", delta: -1 });
  }
  forward() {
    toHost({ type: "traverse", delta: 1 });
  }
  go(delta) {
    const step = Number(delta) || 0;
    if (step === 0) location.reload();
    else toHost({ type: "traverse", delta: step });
  }
}

function change(state, url, op) {
  let next = S.url;
  if (url !== undefined && url !== null) {
    next = resolveURL(url);
    if (!next) throw domException(`'${url}' is not a valid URL.`, "SecurityError");
    if (new URL(next).origin !== S.origin) {
      throw domException(`A history state object with URL '${next}' cannot be created in a document with origin '${S.origin}'.`, "SecurityError");
    }
  }
  const copy = state === undefined ? null : structuredClone(state);
  S.url = next;
  S.historyState = copy;
  if (op === "push") S.historyLength += 1;
  toHost({ type: "history", op, url: next, state: copy });
}
export const history = new History();

// ------------------------------------------------------------------ storage

const STORAGE_LIMIT = 5 * 1024 * 1024;

export class Storage {
  constructor(items, kind) {
    const map = new Map(Object.entries(items || {}).map(([k, v]) => [String(k), String(v)]));
    // Changes go to the host at the end of the script's turn (before a
    // page it opens next replaces this one).
    let queued = false;
    const flush = () => {
      queued = false;
      toHost({ type: kind, items: Object.fromEntries(map) });
    };
    const changed = () => {
      if (!queued) {
        queued = true;
        queueMicrotask(flush);
      }
    };
    const size = () => {
      let n = 0;
      for (const [k, v] of map) n += (k.length + v.length) * 2;
      return n;
    };
    const api = {
      getItem: (key) => map.get(String(key)) ?? null,
      setItem: (key, value) => {
        key = String(key);
        value = String(value);
        const old = map.get(key);
        if (old === value) return;
        map.set(key, value);
        if (size() > STORAGE_LIMIT) {
          if (old === undefined) map.delete(key);
          else map.set(key, old);
          throw domException("The quota has been exceeded.", "QuotaExceededError");
        }
        changed();
      },
      removeItem: (key) => {
        if (map.delete(String(key))) changed();
      },
      clear: () => {
        if (map.size) {
          map.clear();
          changed();
        }
      },
      key: (i) => Array.from(map.keys())[i] ?? null,
    };
    return new Proxy(this, {
      get(target, prop) {
        if (prop === "length") return map.size;
        if (typeof prop === "symbol") return target[prop];
        if (prop in api) return api[prop];
        if (prop in Storage.prototype) return target[prop];
        return map.get(prop) ?? undefined;
      },
      set(_t, prop, value) {
        if (typeof prop === "string") api.setItem(prop, value);
        return true;
      },
      deleteProperty(_t, prop) {
        if (typeof prop === "string") api.removeItem(prop);
        return true;
      },
      has(_t, prop) {
        return typeof prop === "string" && (map.has(prop) || prop in api);
      },
      ownKeys() {
        return Array.from(map.keys());
      },
      getOwnPropertyDescriptor(_t, prop) {
        return typeof prop === "string" && map.has(prop) ? { value: map.get(prop), enumerable: true, configurable: true, writable: true } : undefined;
      },
    });
  }
}

// ------------------------------------------------------------------ navigator, screen

export function makeNavigator(native) {
  const languages = S.language.split(",").map((l) => l.split(";")[0].trim()).filter(Boolean);
  const connection = Object.assign(new (class NetworkInformation {})(), {
    effectiveType: "4g",
    downlink: 10,
    rtt: 50,
    saveData: false,
    type: "wifi",
    addEventListener() {},
    removeEventListener() {},
  });
  return {
    userAgent: S.userAgent,
    appVersion: S.userAgent.replace(/^Mozilla\//, ""),
    appName: "Netscape",
    appCodeName: "Mozilla",
    product: "Gecko",
    productSub: "20100101",
    vendor: "",
    vendorSub: "",
    platform: "Linux x86_64",
    oscpu: "Linux x86_64",
    language: languages[0] || "en-US",
    languages: Object.freeze(languages.length ? languages : ["en-US"]),
    onLine: true,
    cookieEnabled: true,
    doNotTrack: null,
    globalPrivacyControl: false,
    hardwareConcurrency: native.hardwareConcurrency || 4,
    maxTouchPoints: 0,
    pdfViewerEnabled: false,
    webdriver: false,
    connection,
    plugins: Object.assign([], { item: () => null, namedItem: () => null, refresh() {} }),
    mimeTypes: Object.assign([], { item: () => null, namedItem: () => null }),
    javaEnabled: () => false,
    vibrate: () => false,
    sendBeacon: (url, data) => {
      beaconHook(url, data);
      return true;
    },
    clipboard: {
      writeText: (text) => {
        if (!activated()) return Promise.reject(domException("Writing to the clipboard needs a click or a key press first.", "NotAllowedError"));
        toHost({ type: "clipboard", text: String(text) });
        return Promise.resolve();
      },
      write: async (items) => {
        if (!activated()) throw domException("Writing to the clipboard needs a click or a key press first.", "NotAllowedError");
        for (const item of items || []) {
          if (!(item instanceof ClipboardItem) || !item.types.includes("text/plain")) continue;
          const blob = await item.getType("text/plain");
          toHost({ type: "clipboard", text: await blob.text() });
          return;
        }
        throw domException("RAST Web copies text only.", "NotAllowedError");
      },
      readText: () => Promise.reject(domException("Pages read no clipboard in RAST Web.", "NotAllowedError")),
      read: () => Promise.reject(domException("Pages read no clipboard in RAST Web.", "NotAllowedError")),
    },
    permissions: { query: () => Promise.resolve({ state: "denied", onchange: null, addEventListener() {}, removeEventListener() {} }) },
    geolocation: {
      getCurrentPosition: (_ok, fail) => fail && setTimeout(() => fail({ code: 1, message: "Location is unavailable in RAST Web.", PERMISSION_DENIED: 1 }), 0),
      watchPosition: (_ok, fail) => {
        if (fail) setTimeout(() => fail({ code: 1, message: "Location is unavailable in RAST Web.", PERMISSION_DENIED: 1 }), 0);
        return 0;
      },
      clearWatch() {},
    },
    storage: { estimate: () => Promise.resolve({ quota: STORAGE_LIMIT, usage: 0 }), persist: () => Promise.resolve(false), persisted: () => Promise.resolve(false) },
    mediaCapabilities: { decodingInfo: () => Promise.resolve({ supported: false, smooth: false, powerEfficient: false }) },
    registerProtocolHandler() {},
    getGamepads: () => [],
  };
}
let beaconHook = () => {};
export function onBeacon(fn) {
  beaconHook = fn;
}

export function makeScreen() {
  const orientation = { type: "landscape-primary", angle: 0, addEventListener() {}, removeEventListener() {}, lock: () => Promise.reject(domException("Unavailable.", "NotSupportedError")), unlock() {} };
  return {
    get width() {
      return Math.max(S.width, 1280);
    },
    get height() {
      return Math.max(S.height, 800);
    },
    get availWidth() {
      return Math.max(S.width, 1280);
    },
    get availHeight() {
      return Math.max(S.height, 800);
    },
    availLeft: 0,
    availTop: 0,
    colorDepth: 24,
    pixelDepth: 24,
    orientation,
    isExtended: false,
    addEventListener() {},
    removeEventListener() {},
  };
}

// ------------------------------------------------------------------ media queries

const queries = new Set();

/** Whether a media query matches the page now. */
export function mediaMatches(text) {
  const list = String(text).toLowerCase().split(",").map((q) => q.trim());
  if (list.length === 1 && list[0] === "") return true;
  return list.some((q) => queryMatches(q));
}

function length(value) {
  const m = /^(-?[\d.]+)(px|em|rem|vw|vh|dppx|x|dpi|)?$/.exec(value.trim());
  if (!m) return NaN;
  const n = parseFloat(m[1]);
  switch (m[2]) {
    case "em":
    case "rem":
      return n * 16;
    case "vw":
      return (n * S.width) / 100;
    case "vh":
      return (n * S.height) / 100;
    case "dpi":
      return n / 96;
    default:
      return n;
  }
}

function feature(name, value) {
  const width = S.width;
  const height = S.height;
  const numeric = {
    width,
    height,
    "device-width": width,
    "device-height": height,
    "aspect-ratio": width / height,
    resolution: S.scale,
    "-webkit-device-pixel-ratio": S.scale,
    "device-pixel-ratio": S.scale,
    color: 8,
    "color-index": 0,
    monochrome: 0,
  };
  for (const prefix of ["min-", "max-"]) {
    if (name.startsWith(prefix)) {
      const base = name.slice(prefix.length).replace(/^-webkit-/, "-webkit-");
      const have = numeric[base];
      if (have === undefined) return false;
      let want = base === "aspect-ratio" ? ratio(value) : length(value);
      if (Number.isNaN(want)) return false;
      return prefix === "min-" ? have >= want : have <= want;
    }
  }
  if (numeric[name] !== undefined) {
    if (value === undefined) return numeric[name] !== 0;
    const want = name === "aspect-ratio" ? ratio(value) : length(value);
    return Math.abs(numeric[name] - want) < 0.01;
  }
  const keyword = {
    orientation: width >= height ? "landscape" : "portrait",
    "prefers-color-scheme": "light",
    "prefers-reduced-motion": "no-preference",
    "prefers-contrast": "no-preference",
    "prefers-reduced-transparency": "no-preference",
    "prefers-reduced-data": "no-preference",
    "forced-colors": "none",
    "inverted-colors": "none",
    hover: "hover",
    "any-hover": "hover",
    pointer: "fine",
    "any-pointer": "fine",
    "display-mode": "browser",
    scripting: "enabled",
    update: "fast",
    "color-gamut": "srgb",
    "dynamic-range": "standard",
    grid: "0",
    "overflow-block": "scroll",
    "overflow-inline": "scroll",
  };
  if (keyword[name] !== undefined) return value === undefined ? keyword[name] !== "none" && keyword[name] !== "no-preference" : keyword[name] === value.trim();
  return false;
}

function ratio(value) {
  const [a, b] = value.split("/").map((x) => parseFloat(x));
  return b ? a / b : a;
}

function queryMatches(query) {
  let q = query.trim();
  let negate = false;
  if (q.startsWith("not ")) {
    negate = true;
    q = q.slice(4);
  }
  q = q.replace(/^only\s+/, "");
  let ok = true;
  for (const part of q.split(/\s+and\s+/)) {
    const p = part.trim();
    if (!p) continue;
    if (p === "all" || p === "screen") continue;
    if (p === "print" || p === "speech" || p === "tv" || p === "handheld") {
      ok = false;
      continue;
    }
    const inner = /^\((.*)\)$/.exec(p)?.[1]?.trim();
    if (inner === undefined) {
      ok = false;
      continue;
    }
    if (inner.startsWith("not ")) {
      ok = ok && !queryMatches(inner.slice(4));
      continue;
    }
    // Range syntax: (width >= 600px), (400px <= width < 800px).
    const range = /^(?:([\d.]+[a-z]*)\s*(<=|<|>=|>)\s*)?([a-z-]+)\s*(?:(<=|<|>=|>|=)\s*([\d.]+[a-z/\d. ]*))?$/.exec(inner);
    if (range && (range[2] || range[4])) {
      const name = range[3];
      const have = { width: S.width, height: S.height, "aspect-ratio": S.width / S.height, resolution: S.scale }[name];
      if (have === undefined) {
        ok = false;
        continue;
      }
      const test = (a, op, b) => (op === "<" ? a < b : op === "<=" ? a <= b : op === ">" ? a > b : op === ">=" ? a >= b : Math.abs(a - b) < 0.01);
      if (range[1] && !test(length(range[1]), range[2], have)) ok = false;
      if (range[4] && !test(have, range[4], name === "aspect-ratio" ? ratio(range[5]) : length(range[5]))) ok = false;
      continue;
    }
    const [name, value] = inner.split(":").map((x) => x && x.trim());
    if (!feature(name, value)) ok = false;
  }
  return negate ? !ok : ok;
}

export class MediaQueryList {
  constructor(media) {
    this.media = String(media);
    this._matches = mediaMatches(this.media);
    this._listeners = [];
    this.onchange = null;
  }
  get matches() {
    return mediaMatches(this.media);
  }
  addListener(fn) {
    this.addEventListener("change", fn);
  }
  removeListener(fn) {
    this.removeEventListener("change", fn);
  }
  addEventListener(type, fn) {
    if (type !== "change" || !fn) return;
    if (!this._listeners.includes(fn)) this._listeners.push(fn);
    queries.add(this);
  }
  removeEventListener(type, fn) {
    this._listeners = this._listeners.filter((f) => f !== fn);
  }
  dispatchEvent() {
    return true;
  }
  _check() {
    const now = mediaMatches(this.media);
    if (now === this._matches) return;
    this._matches = now;
    const event = Object.assign(new Event("change"), { matches: now, media: this.media });
    for (const fn of [this.onchange, ...this._listeners]) {
      if (!fn) continue;
      try {
        if (typeof fn === "function") fn.call(this, event);
        else fn.handleEvent?.(event);
      } catch (error) {
        report(error);
      }
    }
  }
}

export function matchMedia(query) {
  const list = new MediaQueryList(query);
  queries.add(list);
  return list;
}

/** The page's size changed: media query lists that changed say so. */
export function mediaChanged() {
  for (const list of queries) list._check();
}

// ------------------------------------------------------------------ computed style

export function getComputedStyle(element, pseudo) {
  if (!(element instanceof Node) || element.nodeType !== 1) throw new TypeError("Failed to execute 'getComputedStyle': parameter 1 is not of type 'Element'.");
  const id = element[ID];
  const get = (name) => (pseudo && /content/.test(name) ? "none" : E().computed(id, String(name)));
  const methods = {
    getPropertyValue: get,
    getPropertyPriority: () => "",
    item: () => "",
    setProperty: () => {
      throw domException("Computed styles are read-only.", "NoModificationAllowedError");
    },
    removeProperty: () => {
      throw domException("Computed styles are read-only.", "NoModificationAllowedError");
    },
  };
  return new Proxy(
    {},
    {
      get(_t, prop) {
        if (typeof prop !== "string") return undefined;
        if (prop in methods) return methods[prop];
        if (prop === "length") return 0;
        if (prop === "cssText") return "";
        if (prop === "parentRule") return null;
        if (prop === "cssFloat") return get("float");
        return get(prop.startsWith("--") ? prop : prop.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`).replace(/^(webkit|moz|ms)-/, "-$1-"));
      },
      set() {
        return true;
      },
      has(_t, prop) {
        return typeof prop === "string";
      },
    },
  );
}

// ------------------------------------------------------------------ animation frames

let frameCallbacks = new Map();
let nextFrameId = 1;
export function requestAnimationFrame(callback) {
  if (typeof callback !== "function") throw new TypeError("Failed to execute 'requestAnimationFrame': The callback provided as parameter 1 is not a function.");
  const id = nextFrameId++;
  frameCallbacks.set(id, callback);
  touch();
  return id;
}
export function cancelAnimationFrame(id) {
  frameCallbacks.delete(id);
}
export function framesWaiting() {
  return frameCallbacks.size > 0;
}
/** Runs the callbacks asked for before this frame. */
export function runFrames(now) {
  if (!frameCallbacks.size) return;
  const due = frameCallbacks;
  frameCallbacks = new Map();
  for (const callback of due.values()) {
    try {
      callback(now);
    } catch (error) {
      report(error);
    }
  }
}

export function requestIdleCallback(callback, options) {
  const start = performance.now();
  return setTimeout(() => {
    try {
      callback({ didTimeout: false, timeRemaining: () => Math.max(0, 50 - (performance.now() - start)) });
    } catch (error) {
      report(error);
    }
  }, Math.min(options?.timeout ?? 1, 50));
}
export function cancelIdleCallback(id) {
  clearTimeout(id);
}

// ------------------------------------------------------------------ mutation observers

const registrations = [];
let deliveryQueued = false;
const pendingObservers = new Set();

export class MutationObserver {
  constructor(callback) {
    if (typeof callback !== "function") throw new TypeError("Failed to construct 'MutationObserver': The callback provided as parameter 1 is not a function.");
    this._callback = callback;
    this._records = [];
  }
  observe(target, options = {}) {
    if (!(target instanceof Node)) throw new TypeError("Failed to execute 'observe' on 'MutationObserver': parameter 1 is not of type 'Node'.");
    const o = { ...options };
    if (o.attributeOldValue || o.attributeFilter) o.attributes ??= true;
    if (o.characterDataOldValue) o.characterData ??= true;
    if (!o.childList && !o.attributes && !o.characterData) {
      throw new TypeError("Failed to execute 'observe' on 'MutationObserver': The options object must set at least one of 'attributes', 'characterData', or 'childList' to true.");
    }
    const at = registrations.findIndex((r) => r.observer === this && r.target === target);
    if (at >= 0) registrations.splice(at, 1);
    registrations.push({ observer: this, target, options: o });
    hooks.record = recordMutation;
  }
  disconnect() {
    for (let i = registrations.length - 1; i >= 0; i--) if (registrations[i].observer === this) registrations.splice(i, 1);
    this._records = [];
    if (!registrations.length) hooks.record = null;
  }
  takeRecords() {
    const out = this._records;
    this._records = [];
    return out;
  }
}

function recordMutation(type, target, info) {
  for (const reg of registrations) {
    const o = reg.options;
    if (type === "attributes" && !o.attributes) continue;
    if (type === "characterData" && !o.characterData) continue;
    if (type === "childList" && !o.childList) continue;
    if (reg.target !== target && !(o.subtree && reg.target.contains(target))) continue;
    if (type === "attributes" && o.attributeFilter && !o.attributeFilter.includes(info.name)) continue;
    const keepOld = (type === "attributes" && o.attributeOldValue) || (type === "characterData" && o.characterDataOldValue);
    reg.observer._records.push({
      type,
      target,
      addedNodes: NodeList.from(info.added || []),
      removedNodes: NodeList.from(info.removed || []),
      previousSibling: info.previous ?? null,
      nextSibling: info.next ?? null,
      attributeName: info.name ?? null,
      attributeNamespace: null,
      oldValue: keepOld ? (info.oldValue ?? null) : null,
    });
    pendingObservers.add(reg.observer);
    queueDelivery();
  }
}

/** Deliveries in a row without the event loop turning: past a limit the
 *  next waits a turn (observers that answer every change with another
 *  change would otherwise stop the page). */
let deliveriesInRow = 0;
let rowStarted = 0;
function queueDelivery() {
  if (deliveryQueued) return;
  deliveryQueued = true;
  if (deliveriesInRow > 200) {
    deliveriesInRow = 0;
    toHost({ type: "console", level: "warn", text: `mutation observers looped for ${Math.round(performance.now() - rowStarted)} ms` });
    setTimeout(deliverMutations, 0);
  } else queueMicrotask(deliverMutations);
}

function deliverMutations() {
  deliveryQueued = false;
  if (deliveriesInRow === 0) {
    rowStarted = performance.now();
    setTimeout(() => (deliveriesInRow = 0), 0);
  }
  deliveriesInRow += 1;
  const observers = Array.from(pendingObservers);
  pendingObservers.clear();
  for (const observer of observers) {
    const records = observer.takeRecords();
    if (!records.length) continue;
    try {
      observer._callback(records, observer);
    } catch (error) {
      report(error);
    }
  }
}

// ------------------------------------------------------------------ intersection and resize observers

const intersectionObservers = new Set();
const resizeObservers = new Set();

function margins(text, width, height) {
  const parts = String(text || "0px").trim().split(/\s+/);
  const values = parts.map((p, i) => (p.endsWith("%") ? (parseFloat(p) / 100) * (i % 2 === 0 ? height : width) : parseFloat(p) || 0));
  const [top, right = top, bottom = top, left = right] = values;
  return { top, right, bottom, left };
}

export class IntersectionObserver {
  constructor(callback, options = {}) {
    if (typeof callback !== "function") throw new TypeError("Failed to construct 'IntersectionObserver': The callback provided as parameter 1 is not a function.");
    this._callback = callback;
    this._root = options.root ?? null;
    this._margin = options.rootMargin ?? "0px";
    const t = options.threshold ?? 0;
    this._thresholds = (Array.isArray(t) ? t : [t]).map(Number).sort((a, b) => a - b);
    this._targets = new Map();
  }
  get root() {
    return this._root;
  }
  get rootMargin() {
    return this._margin;
  }
  get thresholds() {
    return this._thresholds;
  }
  get scrollMargin() {
    return "0px";
  }
  observe(target) {
    if (this._targets.has(target)) return;
    this._targets.set(target, null);
    intersectionObservers.add(this);
    touch();
  }
  unobserve(target) {
    this._targets.delete(target);
  }
  disconnect() {
    this._targets.clear();
    intersectionObservers.delete(this);
  }
  takeRecords() {
    return [];
  }
}

export class ResizeObserver {
  constructor(callback) {
    if (typeof callback !== "function") throw new TypeError("Failed to construct 'ResizeObserver': The callback provided as parameter 1 is not a function.");
    this._callback = callback;
    this._targets = new Map();
  }
  observe(target) {
    this._targets.set(target, null);
    resizeObservers.add(this);
    touch();
  }
  unobserve(target) {
    this._targets.delete(target);
  }
  disconnect() {
    this._targets.clear();
    resizeObservers.delete(this);
  }
}

/** After layout: the intersection and resize observers whose targets
 *  changed hear about it. */
export function runObservers() {
  const now = performance.now();
  for (const observer of intersectionObservers) {
    const entries = [];
    let root;
    if (observer._root && observer._root.nodeType === 1) {
      const r = observer._root.getBoundingClientRect();
      root = { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
    } else root = { left: 0, top: 0, right: S.width, bottom: S.height };
    const m = margins(observer._margin, root.right - root.left, root.bottom - root.top);
    root = { left: root.left - m.left, top: root.top - m.top, right: root.right + m.right, bottom: root.bottom + m.bottom };
    for (const [target, last] of observer._targets) {
      const connected = target.isConnected;
      const r = connected ? target.getBoundingClientRect() : new DOMRect();
      const laidOut = connected && (r.width > 0 || r.height > 0 || r.x !== 0 || r.y !== 0);
      const left = Math.max(r.left, root.left);
      const top = Math.max(r.top, root.top);
      const right = Math.min(r.right, root.right);
      const bottom = Math.min(r.bottom, root.bottom);
      const intersecting = laidOut && left <= right && top <= bottom;
      const area = r.width * r.height;
      const ratio = intersecting ? (area > 0 ? ((right - left) * (bottom - top)) / area : 1) : 0;
      let index = -1;
      if (intersecting) for (let i = 0; i < observer._thresholds.length; i++) if (ratio >= observer._thresholds[i]) index = i;
      if (last && last.index === index && last.intersecting === intersecting) continue;
      observer._targets.set(target, { index, intersecting });
      entries.push({
        target,
        time: now,
        isIntersecting: intersecting,
        intersectionRatio: ratio,
        boundingClientRect: r,
        intersectionRect: intersecting ? new DOMRect(left, top, right - left, bottom - top) : new DOMRect(),
        rootBounds: new DOMRect(root.left, root.top, root.right - root.left, root.bottom - root.top),
        isVisible: intersecting,
      });
    }
    if (entries.length) {
      try {
        observer._callback(entries, observer);
      } catch (error) {
        report(error);
      }
    }
  }
  for (const observer of resizeObservers) {
    const entries = [];
    for (const [target, last] of observer._targets) {
      const r = target.isConnected ? target.getBoundingClientRect() : new DOMRect();
      const w = target.nodeType === 1 && target.clientWidth !== undefined && target.isConnected ? target.clientWidth || r.width : r.width;
      const h = target.nodeType === 1 && target.clientHeight !== undefined && target.isConnected ? target.clientHeight || r.height : r.height;
      if (last && last[0] === w && last[1] === h) continue;
      observer._targets.set(target, [w, h]);
      const box = [{ inlineSize: w, blockSize: h }];
      entries.push({ target, contentRect: new DOMRect(0, 0, w, h), contentBoxSize: box, borderBoxSize: [{ inlineSize: r.width, blockSize: r.height }], devicePixelContentBoxSize: [{ inlineSize: w * S.scale, blockSize: h * S.scale }] });
    }
    if (entries.length) {
      try {
        observer._callback(entries, observer);
      } catch (error) {
        report(error);
      }
    }
  }
}
export function observersWaiting() {
  for (const o of intersectionObservers) for (const v of o._targets.values()) if (v === null) return true;
  for (const o of resizeObservers) for (const v of o._targets.values()) if (v === null) return true;
  return false;
}

// ------------------------------------------------------------------ custom elements

const registry = new Map();
const names = new Map();
const waiting = new Map();
const CONNECTED = new WeakSet();
const ATTRIBUTES_DONE = new WeakSet();

export class CustomElementRegistry {
  define(name, Class) {
    name = String(name);
    if (!/^[a-z][a-z0-9._·À-￿]*-[a-z0-9._\-·À-￿]*$/.test(name)) throw domException(`'${name}' is not a valid custom element name.`, "SyntaxError");
    if (registry.has(name)) throw domException(`The name '${name}' has already been used with this registry.`, "NotSupportedError");
    if (typeof Class !== "function") throw new TypeError("The custom element's class must be a constructor.");
    const observed = new Set(Array.from(Class.observedAttributes || [], String));
    registry.set(name, { Class, observed });
    names.set(Class, name);
    definedSelector = "";
    for (const element of document.querySelectorAll(name)) {
      const ready = element instanceof Class ? element : upgradeTo(element, Class);
      if (ready) settle(ready, element.isConnected);
    }
    const wait = waiting.get(name);
    if (wait) {
      waiting.delete(name);
      wait.resolve(Class);
    }
  }
  get(name) {
    return registry.get(String(name))?.Class;
  }
  getName(Class) {
    return names.get(Class) ?? null;
  }
  whenDefined(name) {
    name = String(name);
    if (registry.has(name)) return Promise.resolve(registry.get(name).Class);
    let wait = waiting.get(name);
    if (!wait) {
      let resolve;
      const promise = new Promise((r) => (resolve = r));
      wait = { promise, resolve };
      waiting.set(name, wait);
    }
    return wait.promise;
  }
  upgrade(root) {
    if (!registry.size || !root || root.nodeType !== 1) return;
    for (const element of definedIn(root)) {
      const { Class } = registry.get(element.localName);
      if (!(element instanceof Class)) upgradeTo(element, Class);
    }
  }
}
export const customElements = new CustomElementRegistry();

function upgradeTo(element, Class) {
  try {
    upgrade(element, Class);
    return element;
  } catch (error) {
    report(error);
    return null;
  }
}

/** A custom element's first attributes and `connectedCallback`. */
function settle(element, connected) {
  const entry = registry.get(element.localName);
  if (!entry) return;
  if (!ATTRIBUTES_DONE.has(element)) {
    ATTRIBUTES_DONE.add(element);
    if (typeof element.attributeChangedCallback === "function") {
      for (const name of entry.observed) {
        const value = element.getAttribute(name);
        if (value !== null) call(element, "attributeChangedCallback", name, null, value);
      }
    }
  }
  if (connected && !CONNECTED.has(element)) {
    CONNECTED.add(element);
    call(element, "connectedCallback");
  }
}

function call(element, name, ...args) {
  if (typeof element[name] !== "function") return;
  try {
    element[name](...args);
  } catch (error) {
    report(error);
  }
}

hooks.defined = (name) => registry.get(name)?.Class ?? null;
hooks.construct = (Class) => {
  for (let C = Class; C && C !== Function.prototype; C = Object.getPrototypeOf(C)) {
    const name = names.get(C);
    if (name) {
      return E().create_element(0, name);
    }
  }
  throw new TypeError("Illegal constructor");
};
hooks.attributeChanged = (element, name, old, value) => {
  if (!registry.size) return;
  const entry = registry.get(element.localName);
  if (entry && entry.observed.has(name) && element instanceof entry.Class) call(element, "attributeChangedCallback", name, old, value);
};

/** One selector for every defined name (a subtree is searched once). */
let definedSelector = "";
function definedIn(node) {
  const found = [];
  if (registry.has(node.localName)) found.push(node);
  if (node.firstElementChild) {
    if (!definedSelector) definedSelector = Array.from(registry.keys()).join(",");
    for (const e of node.querySelectorAll(definedSelector)) found.push(e);
  }
  return found;
}

/** Custom elements in a subtree put into the document. */
export function customInserted(node) {
  if (!registry.size || node.nodeType !== 1) return;
  const found = definedIn(node);
  for (const element of found) {
    const entry = registry.get(element.localName);
    const ready = element instanceof entry.Class ? element : upgradeTo(element, entry.Class);
    if (ready) {
      CONNECTED.delete(ready);
      settle(ready, true);
    }
  }
}
export function customRemoved(node) {
  if (!registry.size || node.nodeType !== 1) return;
  const found = definedIn(node);
  for (const element of found) {
    if (CONNECTED.has(element)) {
      CONNECTED.delete(element);
      call(element, "disconnectedCallback");
    }
  }
}

// ------------------------------------------------------------------ smaller globals

export class DOMParser {
  parseFromString(text, type) {
    const html = E().create_element(0, "html");
    E().set_inner_html(html, String(text));
    const root = wrap(html);
    const find = (name) => Array.from(root.children).find((c) => c.localName === name) ?? null;
    return {
      nodeType: 9,
      contentType: type,
      documentElement: root,
      get head() {
        return find("head");
      },
      get body() {
        return find("body") ?? root;
      },
      get title() {
        return root.querySelector("title")?.textContent ?? "";
      },
      querySelector: (s) => root.querySelector(s),
      querySelectorAll: (s) => root.querySelectorAll(s),
      getElementById: (id) => root.querySelector(`#${CSS.escape(String(id))}`),
      getElementsByTagName: (n) => root.getElementsByTagName(n),
      getElementsByClassName: (n) => root.getElementsByClassName(n),
      createElement: (n) => document.createElement(n),
      createTextNode: (t) => document.createTextNode(t),
      importNode: (n, deep) => n.cloneNode(deep),
      get childNodes() {
        return [root];
      },
      get firstChild() {
        return root;
      },
      get children() {
        return [root];
      },
    };
  }
}

/** `ClipboardItem` (text is what reaches the clipboard). */
export class ClipboardItem {
  constructor(items, options = {}) {
    if (!items || typeof items !== "object") throw new TypeError("Failed to construct 'ClipboardItem': parameter 1 is not an object.");
    this._items = { ...items };
    this.presentationStyle = options.presentationStyle || "unspecified";
  }
  get types() {
    return Object.keys(this._items);
  }
  async getType(type) {
    if (!(type in this._items)) throw domException(`The type '${type}' was not found`, "NotFoundError");
    const value = await this._items[type];
    return value instanceof Blob ? value : new Blob([String(value)], { type });
  }
  static supports(type) {
    return ["text/plain", "text/html", "image/png"].includes(String(type));
  }
}

/** `document.implementation`: documents for parsing (jQuery and others
 *  make one to parse HTML in); their nodes live in the page's engine. */
const implementation = {
  createHTMLDocument(title) {
    const made = new DOMParser().parseFromString(`<!doctype html><html><head><title></title></head><body></body></html>`, "text/html");
    if (title !== undefined) made.querySelector("title")?.append(String(title));
    made.implementation = implementation;
    made.createDocumentFragment = () => document.createDocumentFragment();
    made.createComment = (t) => document.createComment(t);
    made.createElementNS = (ns, name) => document.createElementNS(ns, name);
    made.adoptNode = (n) => n;
    return made;
  },
  createDocument() {
    return this.createHTMLDocument();
  },
  createDocumentType(name, publicId, systemId) {
    return { nodeType: 10, name, publicId, systemId };
  },
  hasFeature: () => true,
};
Object.defineProperty(Document.prototype, "implementation", { get: () => implementation, configurable: true });

/** `document.fonts`: fonts count as loaded (the engine fetches a page's
 *  fonts itself). */
const fontSet = {
  status: "loaded",
  size: 0,
  onloading: null,
  onloadingdone: null,
  onloadingerror: null,
  check: () => true,
  load: () => Promise.resolve([]),
  add() {
    return fontSet;
  },
  delete: () => false,
  clear() {},
  has: () => false,
  forEach() {},
  values: () => [][Symbol.iterator](),
  [Symbol.iterator]: () => [][Symbol.iterator](),
  addEventListener() {},
  removeEventListener() {},
  dispatchEvent: () => true,
};
fontSet.ready = Promise.resolve(fontSet);
Object.defineProperty(Document.prototype, "fonts", { get: () => fontSet, configurable: true });
Object.defineProperty(Document.prototype, "createTreeWalker", {
  value: (root, whatToShow, filter) => new TreeWalker(root, whatToShow, filter),
  writable: true,
  configurable: true,
});
Object.defineProperty(Document.prototype, "createNodeIterator", {
  value: (root, whatToShow, filter) => new NodeIterator(root, whatToShow, filter),
  writable: true,
  configurable: true,
});
Object.defineProperty(Document.prototype, "createRange", { value: () => new Range(), writable: true, configurable: true });

export class XMLSerializer {
  serializeToString(node) {
    if (!node) return "";
    if (node.nodeType === 9) return node.documentElement?.outerHTML ?? "";
    if (node.nodeType === 11) return node.childNodes.map((c) => this.serializeToString(c)).join("");
    if (node.nodeType === 1) return node.outerHTML;
    return node.textContent ?? "";
  }
}

export const CSS = {
  supports(property, value) {
    if (value === undefined) return E().supports(String(property), "");
    return E().supports(String(property), String(value));
  },
  escape(value) {
    return String(value).replace(/([\0-\x1f\x7f]|^-?\d)|^-$|[^\w\-\u0080-￿]/g, (match, code) =>
      code ? `\\${code.charCodeAt(code.length - 1).toString(16)} ` : `\\${match}`,
    );
  },
  registerProperty() {},
  px: (n) => `${n}px`,
  number: (n) => n,
};

/** `window.open`: a new RAST Web window, after a click or a key press. */
export function openWindow(url) {
  const target = url ? resolveURL(url) : null;
  if (target && activated(5000)) toHost({ type: "open", url: target });
  return null;
}

/** Page dialogs show as a note in the window; scripts go on at once. */
export function alert(message) {
  toHost({ type: "notice", text: String(message ?? "").slice(0, 500) });
}
export function confirm(message) {
  toHost({ type: "notice", text: String(message ?? "").slice(0, 500) });
  return false;
}
export function prompt(message) {
  toHost({ type: "notice", text: String(message ?? "").slice(0, 500) });
  return null;
}

/** The page's own `postMessage`: a `message` event for its own listeners. */
export function postMessage(data) {
  const copy = structuredClone(data);
  setTimeout(() => dispatch(self, new MessageEvent("message", { data: copy, origin: S.origin, source: self })), 0);
}

// ------------------------------------------------------------------ selection, ranges, tree walkers

export class Range {
  constructor() {
    this.startContainer = document;
    this.startOffset = 0;
    this.endContainer = document;
    this.endOffset = 0;
  }
  get collapsed() {
    return this.startContainer === this.endContainer && this.startOffset === this.endOffset;
  }
  get commonAncestorContainer() {
    for (let n = this.startContainer; n; n = n.parentNode) if (n === this.endContainer || n.contains(this.endContainer)) return n;
    return document;
  }
  setStart(node, offset) {
    this.startContainer = node;
    this.startOffset = offset;
  }
  setEnd(node, offset) {
    this.endContainer = node;
    this.endOffset = offset;
  }
  setStartBefore(node) {
    this.setStart(node.parentNode, node.parentNode ? node.parentNode.childNodes.indexOf(node) : 0);
  }
  setStartAfter(node) {
    this.setStart(node.parentNode, node.parentNode ? node.parentNode.childNodes.indexOf(node) + 1 : 0);
  }
  setEndBefore(node) {
    this.setEnd(node.parentNode, node.parentNode ? node.parentNode.childNodes.indexOf(node) : 0);
  }
  setEndAfter(node) {
    this.setEnd(node.parentNode, node.parentNode ? node.parentNode.childNodes.indexOf(node) + 1 : 0);
  }
  selectNode(node) {
    this.setStartBefore(node);
    this.setEndAfter(node);
  }
  selectNodeContents(node) {
    this.setStart(node, 0);
    this.setEnd(node, node.nodeType === 1 || node.nodeType === 11 ? node.childNodes.length : (node.textContent || "").length);
  }
  collapse(toStart) {
    if (toStart) this.setEnd(this.startContainer, this.startOffset);
    else this.setStart(this.endContainer, this.endOffset);
  }
  cloneRange() {
    const r = new Range();
    r.setStart(this.startContainer, this.startOffset);
    r.setEnd(this.endContainer, this.endOffset);
    return r;
  }
  detach() {}
  getBoundingClientRect() {
    const node = this.startContainer.nodeType === 1 ? this.startContainer : this.startContainer.parentElement;
    return node?.getBoundingClientRect?.() ?? new DOMRect();
  }
  getClientRects() {
    return [this.getBoundingClientRect()];
  }
  createContextualFragment(html) {
    return parseFragment(String(html));
  }
  insertNode(node) {
    const c = this.startContainer;
    if (c.nodeType === 1 || c.nodeType === 11 || c.nodeType === 9) c.insertBefore(node, c.childNodes[this.startOffset] ?? null);
    else c.parentNode?.insertBefore(node, c.nextSibling);
  }
  deleteContents() {}
  extractContents() {
    return document.createDocumentFragment();
  }
  cloneContents() {
    return document.createDocumentFragment();
  }
  surroundContents(node) {
    this.insertNode(node);
  }
  compareBoundaryPoints() {
    return 0;
  }
  comparePoint() {
    return 0;
  }
  isPointInRange() {
    return false;
  }
  intersectsNode() {
    return false;
  }
  toString() {
    return "";
  }
}
Object.assign(Range, { START_TO_START: 0, START_TO_END: 1, END_TO_END: 2, END_TO_START: 3 });

const selection = {
  anchorNode: null,
  anchorOffset: 0,
  focusNode: null,
  focusOffset: 0,
  isCollapsed: true,
  rangeCount: 0,
  type: "None",
  direction: "none",
  addRange() {},
  removeAllRanges() {},
  removeRange() {},
  empty() {},
  collapse() {},
  collapseToStart() {},
  collapseToEnd() {},
  extend() {},
  setBaseAndExtent() {},
  selectAllChildren() {},
  deleteFromDocument() {},
  containsNode: () => false,
  getRangeAt() {
    throw domException("The index is out of range.", "IndexSizeError");
  },
  modify() {},
  toString: () => "",
};
export function getSelection() {
  return selection;
}

export const NodeFilter = {
  FILTER_ACCEPT: 1,
  FILTER_REJECT: 2,
  FILTER_SKIP: 3,
  SHOW_ALL: 0xffffffff,
  SHOW_ELEMENT: 0x1,
  SHOW_ATTRIBUTE: 0x2,
  SHOW_TEXT: 0x4,
  SHOW_CDATA_SECTION: 0x8,
  SHOW_PROCESSING_INSTRUCTION: 0x40,
  SHOW_COMMENT: 0x80,
  SHOW_DOCUMENT: 0x100,
  SHOW_DOCUMENT_TYPE: 0x200,
  SHOW_DOCUMENT_FRAGMENT: 0x400,
};

export class TreeWalker {
  constructor(root, whatToShow = 0xffffffff, filter = null) {
    this.root = root;
    this.whatToShow = whatToShow >>> 0;
    this.filter = filter;
    this.currentNode = root;
  }
  _accept(node) {
    if (!((1 << (node.nodeType - 1)) & this.whatToShow)) return 3;
    const f = this.filter;
    if (!f) return 1;
    return (typeof f === "function" ? f(node) : f.acceptNode(node)) || 1;
  }
  parentNode() {
    for (let n = this.currentNode; n && n !== this.root; ) {
      n = n.parentNode;
      if (n && this._accept(n) === 1) return (this.currentNode = n);
    }
    return null;
  }
  firstChild() {
    return this._child(true);
  }
  lastChild() {
    return this._child(false);
  }
  _child(first) {
    let n = first ? this.currentNode.firstChild : this.currentNode.lastChild;
    while (n) {
      const r = this._accept(n);
      if (r === 1) return (this.currentNode = n);
      if (r === 3) {
        const c = first ? n.firstChild : n.lastChild;
        if (c) {
          n = c;
          continue;
        }
      }
      while (n) {
        const s = first ? n.nextSibling : n.previousSibling;
        if (s) {
          n = s;
          break;
        }
        const p = n.parentNode;
        if (!p || p === this.root || p === this.currentNode) return null;
        n = p;
      }
    }
    return null;
  }
  nextSibling() {
    return this._sibling(true);
  }
  previousSibling() {
    return this._sibling(false);
  }
  _sibling(next) {
    let n = this.currentNode;
    if (n === this.root) return null;
    for (;;) {
      let s = next ? n.nextSibling : n.previousSibling;
      while (s) {
        const r = this._accept(s);
        if (r === 1) return (this.currentNode = s);
        const c = next ? s.firstChild : s.lastChild;
        if (r === 3 && c) {
          s = c;
          continue;
        }
        s = next ? s.nextSibling : s.previousSibling;
      }
      n = n.parentNode;
      if (!n || n === this.root || this._accept(n) === 1) return null;
    }
  }
  nextNode() {
    let n = this.currentNode;
    let r = 1;
    for (;;) {
      while (r !== 2 && n.firstChild) {
        n = n.firstChild;
        r = this._accept(n);
        if (r === 1) return (this.currentNode = n);
      }
      let s = null;
      for (let t = n; t; t = t.parentNode) {
        if (t === this.root) return null;
        s = t.nextSibling;
        if (s) break;
      }
      if (!s) return null;
      n = s;
      r = this._accept(n);
      if (r === 1) return (this.currentNode = n);
    }
  }
  previousNode() {
    let n = this.currentNode;
    while (n !== this.root) {
      let s = n.previousSibling;
      while (s) {
        n = s;
        let r = this._accept(n);
        while (r !== 2 && n.lastChild) {
          n = n.lastChild;
          r = this._accept(n);
        }
        if (r === 1) return (this.currentNode = n);
        s = n.previousSibling;
      }
      if (n === this.root || !n.parentNode) return null;
      n = n.parentNode;
      if (this._accept(n) === 1) return (this.currentNode = n);
    }
    return null;
  }
}

export class NodeIterator {
  constructor(root, whatToShow, filter) {
    this._walker = new TreeWalker(root, whatToShow, filter);
    this.root = root;
    this.whatToShow = whatToShow;
    this.filter = filter;
    this.referenceNode = root;
    this.pointerBeforeReferenceNode = true;
  }
  nextNode() {
    if (this.pointerBeforeReferenceNode && this._walker._accept(this.root) === 1 && this.referenceNode === this.root) {
      this.pointerBeforeReferenceNode = false;
      return this.root;
    }
    const n = this._walker.nextNode();
    if (n) this.referenceNode = n;
    return n;
  }
  previousNode() {
    const n = this._walker.previousNode();
    if (n) this.referenceNode = n;
    return n;
  }
  detach() {}
}
