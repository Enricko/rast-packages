// What the page runtime's parts share: the engine, the page's address and
// size, the link to the window's worker (the host), and the frame schedule.
//
// The runtime runs inside the page's own worker, which has an opaque origin
// and only the host to talk to. Everything here is the page's own: the host
// decides what the page may fetch, open or keep.

/** Browser functions the runtime keeps for itself before the page's
 *  globals replace them. */
export const native = {
  postMessage: self.postMessage.bind(self),
  addEventListener: self.addEventListener.bind(self),
  fetch: self.fetch.bind(self),
  importScripts: self.importScripts.bind(self),
  setTimeout: self.setTimeout.bind(self),
  clearTimeout: self.clearTimeout.bind(self),
  Event: self.Event,
  EventTarget: self.EventTarget,
  FormData: self.FormData,
  Blob: self.Blob,
  URL: self.URL,
  createObjectURL: URL.createObjectURL.bind(URL),
  revokeObjectURL: URL.revokeObjectURL.bind(URL),
  WebAssembly: self.WebAssembly,
  /** Indirect `eval` (global scope), for browsers that load no `blob:`
   *  script in a page's worker. */
  eval: self.eval,
};

export const S = {
  /** The engine (Blitz, WebAssembly). */
  E: null,
  /** The page's address, its origin and the page that led here. */
  url: "about:blank",
  origin: "null",
  referrer: "",
  /** Whether the page's scripts run. */
  scripted: false,
  /** The page's size in CSS pixels and the device's pixel ratio. */
  width: 800,
  height: 600,
  scale: 1,
  dark: false,
  language: "en-US",
  userAgent: "",
  /** `document.readyState`. */
  readyState: "loading",
  /** When the person last clicked or typed (user activation). */
  activation: -1e9,
  /** The page changed since the last frame. */
  dirty: true,
  /** `document.cookie`, as the host last said. */
  cookie: "",
  /** `history.length` and `history.state`. */
  historyLength: 1,
  historyState: null,
  /** The script running now (`document.currentScript`). */
  currentScript: null,
};

/** Sends a message to the host (the window's worker). */
export function toHost(message, transfer) {
  native.postMessage(message, transfer || []);
}

let frameHook = () => {};
/** Set by main.js: asks for a frame soon. */
export function onSchedule(fn) {
  frameHook = fn;
}

/** The page changed: draw it again soon. */
export function touch() {
  S.dirty = true;
  frameHook();
}

/** Whether the person clicked or typed in the last few seconds. */
export function activated(ms = 5000) {
  return performance.now() - S.activation < ms;
}

/** An address resolved against the page's base address. */
export function resolveURL(url, base) {
  try {
    return new URL(String(url), base || baseURL()).href;
  } catch {
    return null;
  }
}

let baseHook = () => S.url;
export function onBase(fn) {
  baseHook = fn;
}
export function baseURL() {
  return baseHook() || S.url;
}

export function originOf(url) {
  try {
    const u = new URL(url);
    return u.protocol === "http:" || u.protocol === "https:" ? u.origin : "null";
  } catch {
    return "null";
  }
}

/** Reports an error from the page's own code (its console shows it). */
export function report(error) {
  try {
    reportHook(error);
  } catch {}
}
let reportHook = (error) => console.error(error);
export function onReport(fn) {
  reportHook = fn;
}

export const domException = (message, name) => new DOMException(message, name);
