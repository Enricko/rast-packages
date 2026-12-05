// A page's own worker: the engine (Blitz, WebAssembly) holds the page's
// document, and the page's scripts run here against it. The worker has an
// opaque origin and talks only to the host (the window's worker), which
// fetches files, keeps history, cookies and storage, and draws the frames
// this worker paints.
//
// From the host: boot, pointer, wheel, key, text, paste, resize, scrollBy,
// scrollTo, popstate, cookie, fetched, drawn.
// To the host: frame, state, navigate, history, traverse, fetch, local,
// session, cookie, clipboard, open, notice, console, failed.

/* global wasm_bindgen */
import { S, native, onReport, onSchedule, toHost, touch, onBase } from "./shared.js";
import {
  ClipboardEvent,
  Event,
  EVENT_CLASSES,
  FocusEvent,
  InputEvent,
  KeyboardEvent,
  MouseEvent,
  PointerEvent,
  PopStateEvent,
  HashChangeEvent,
  WheelEvent,
  EventTarget,
  WINDOW_HANDLER_TYPES,
  defineHandlers,
  dispatch,
  makeTarget,
  onPassiveRoots,
  trusted,
  createEvent,
} from "./events.js";
import * as dom from "./dom.js";
import * as elements from "./elements.js";
import * as win from "./window.js";
import * as net from "./net.js";
import * as anim from "./animations.js";
import { fileArrived, onFilesWaiting, reportError, runPage, reportWays } from "./scripts.js";

const { ID, wrap, document: _unused, onCookie, startDocument, documentBase } = dom;
void _unused;

let E = null;
/** Files the engine waits for: `[id, url]`, and how many are on their way. */
const queue = [];
let running = 0;
const PARALLEL = 8;
/** The pointer's last place (wheel turns go where it points). */
let pointerAt = { x: 0, y: 0 };
/** A frame is with the host; the next waits for its `drawn`. */
let inFlight = false;
let frameAsked = false;
let lastState = "";
/** When the person last scrolled, pointed or typed: the page's own motion
 *  is drawn for a while after. */
let lastInput = 0;
const MOTION_MS = 5000;
/** A field's value when it got focus (`change` fires on blur if it moved). */
const focusValues = new WeakMap();
/** A link with `target="_blank"` the person clicked: its page opens in a
 *  new window. */
let blankLink = null;

// ------------------------------------------------------------------ boot

native.addEventListener("message", (event) => {
  const m = event.data;
  if (!m || typeof m !== "object") return;
  if (m.type === "boot") {
    boot(m).catch((error) => toHost({ type: "failed", message: String(error && error.message ? error.message : error) }));
    return;
  }
  if (!E) return;
  try {
    handle(m);
  } catch (error) {
    reportError(error);
  }
  ask();
});

async function boot(m) {
  await wasm_bindgen({ module_or_path: m.module });
  E = new wasm_bindgen.Engine(m.width, m.height, m.scale);
  for (const font of m.fonts) E.add_font(new Uint8Array(font.bytes), font.generic);
  Object.assign(S, {
    E,
    url: m.url,
    origin: originOf(m.url),
    referrer: m.referrer || "",
    scripted: !!m.scripted,
    width: m.width,
    height: m.height,
    scale: m.scale,
    dark: !!m.dark,
    language: m.language || "en-US",
    userAgent: m.userAgent || "",
    cookie: m.cookie || "",
    historyLength: m.historyLength || 1,
    historyState: m.historyState ?? null,
  });
  E.load(m.html, m.url, !!m.scripted);
  E.update(performance.now());
  startDocument();
  onBase(documentBase);
  installGlobals(m);
  net.keepPageBlobs();
  lastInput = performance.now();
  const place = () => {
    if (m.scroll) E.scroll_page(0, m.scroll);
    else if (m.url.includes("#")) win.scrollToFragment(new URL(m.url).hash);
  };
  if (S.scripted) {
    void reportWays();
    runPage(() => {
      E.update(performance.now());
      place();
    }).catch(reportError);
  } else {
    S.readyState = "complete";
    E.update(performance.now());
    place();
  }
  touch();
}

function originOf(url) {
  try {
    const u = new URL(url);
    return u.protocol === "http:" || u.protocol === "https:" ? u.origin : "null";
  } catch {
    return "null";
  }
}

// ------------------------------------------------------------------ the page's globals

/** Puts the page's window together on this worker's global object. */
function installGlobals(m) {
  const g = self;
  // The global object and its worker-scope prototypes (not EventTarget's,
  // which every other event target shares).
  const scopes = [];
  for (let o = g; o && o !== native.EventTarget.prototype && o !== Object.prototype; o = Object.getPrototypeOf(o)) scopes.push(o);
  const clear = (name) => {
    for (const o of scopes) {
      const d = Object.getOwnPropertyDescriptor(o, name);
      if (d && d.configurable) delete o[name];
    }
  };
  const define = (name, value) => {
    clear(name);
    Object.defineProperty(g, name, { value, writable: true, configurable: true, enumerable: false });
  };
  const getter = (name, get, set) => {
    clear(name);
    Object.defineProperty(g, name, { get, set: set || (() => {}), configurable: true, enumerable: true });
  };

  // What a worker has and a window lacks.
  for (const name of ["importScripts", "WorkerGlobalScope", "DedicatedWorkerGlobalScope", "WorkerNavigator", "WorkerLocation", "indexedDB", "IDBFactory", "caches", "FileReaderSync"]) {
    define(name, undefined);
  }
  define("close", () => {});

  // Events and the window as an event target.
  for (const [name, Class] of Object.entries(EVENT_CLASSES)) define(name, Class);
  define("EventTarget", EventTarget);
  // Called bare (`addEventListener("load", …)`), they act on the window.
  for (const name of ["addEventListener", "removeEventListener", "dispatchEvent"]) {
    const method = EventTarget.prototype[name];
    define(name, { [name](...args) { return method.apply(this ?? g, args); } }[name]);
  }
  makeTarget(g);
  for (const type of WINDOW_HANDLER_TYPES) clear(`on${type}`);
  defineHandlers(g, WINDOW_HANDLER_TYPES);
  onPassiveRoots((target) => target === g || target === dom.document || target === dom.document.documentElement || target === dom.document.body);

  // The window.
  class Window extends EventTarget {
    static [Symbol.hasInstance](value) {
      return value === g;
    }
  }
  define("Window", Window);
  for (const name of ["window", "self", "globalThis", "top", "parent", "frames"]) define(name, g);
  define("opener", null);
  define("frameElement", null);
  define("name", "");
  define("closed", false);
  define("length", 0);
  define("origin", S.origin);
  define("isSecureContext", S.url.startsWith("https:"));
  define("crossOriginIsolated", false);
  define("status", "");
  define("event", undefined);
  getter("document", () => dom.document);
  getter("location", () => win.location, (url) => win.navigateTo(url));
  define("history", win.history);
  define("navigator", win.makeNavigator(navigator));
  define("screen", win.makeScreen());
  // `performance.timing` / `.navigation` (older page code reads them).
  const origin = Math.round(performance.timeOrigin);
  const timing = {};
  for (const name of ["navigationStart", "fetchStart", "domainLookupStart", "domainLookupEnd", "connectStart", "connectEnd", "requestStart", "responseStart", "responseEnd", "domLoading"]) timing[name] = origin;
  for (const name of ["unloadEventStart", "unloadEventEnd", "redirectStart", "redirectEnd", "secureConnectionStart", "domInteractive", "domContentLoadedEventStart", "domContentLoadedEventEnd", "domComplete", "loadEventStart", "loadEventEnd"]) timing[name] = 0;
  timing.toJSON = () => ({ ...timing });
  try {
    Object.defineProperty(performance, "timing", { value: timing, configurable: true });
    Object.defineProperty(performance, "navigation", { value: { type: 0, redirectCount: 0, TYPE_NAVIGATE: 0, TYPE_RELOAD: 1, TYPE_BACK_FORWARD: 2 }, configurable: true });
  } catch {
    // Kept as the worker made it.
  }
  define("localStorage", new win.Storage(m.local, "local"));
  define("sessionStorage", new win.Storage(m.session, "session"));
  getter("innerWidth", () => S.width);
  getter("innerHeight", () => S.height);
  getter("outerWidth", () => S.width);
  getter("outerHeight", () => S.height + 80);
  getter("devicePixelRatio", () => S.scale);
  getter("scrollX", () => E.scroll_x());
  getter("scrollY", () => E.scroll_y());
  getter("pageXOffset", () => E.scroll_x());
  getter("pageYOffset", () => E.scroll_y());
  define("screenX", 0);
  define("screenY", 0);
  define("screenLeft", 0);
  define("screenTop", 0);
  const scrollWindow = (by) =>
    function (x, y) {
      let left = x;
      let top = y;
      let smooth = false;
      if (x && typeof x === "object") {
        left = x.left;
        top = x.top;
        smooth = x.behavior === "smooth";
      }
      const nx = left === undefined ? E.scroll_x() : (by ? E.scroll_x() : 0) + (Number(left) || 0);
      const ny = top === undefined ? E.scroll_y() : (by ? E.scroll_y() : 0) + (Number(top) || 0);
      E.scroll_page(nx, ny);
      void smooth;
      afterScroll();
      touch();
    };
  define("scrollTo", scrollWindow(false));
  define("scroll", scrollWindow(false));
  define("scrollBy", scrollWindow(true));
  define("visualViewport", {
    get width() {
      return S.width;
    },
    get height() {
      return S.height;
    },
    scale: 1,
    offsetLeft: 0,
    offsetTop: 0,
    get pageLeft() {
      return E.scroll_x();
    },
    get pageTop() {
      return E.scroll_y();
    },
    addEventListener() {},
    removeEventListener() {},
  });
  define("getComputedStyle", win.getComputedStyle);
  define("matchMedia", win.matchMedia);
  define("MediaQueryList", win.MediaQueryList);
  define("requestAnimationFrame", win.requestAnimationFrame);
  define("cancelAnimationFrame", win.cancelAnimationFrame);
  define("webkitRequestAnimationFrame", win.requestAnimationFrame);
  define("requestIdleCallback", win.requestIdleCallback);
  define("cancelIdleCallback", win.cancelIdleCallback);
  define("MutationObserver", win.MutationObserver);
  define("WebKitMutationObserver", win.MutationObserver);
  define("IntersectionObserver", win.IntersectionObserver);
  define("IntersectionObserverEntry", class IntersectionObserverEntry {});
  define("ResizeObserver", win.ResizeObserver);
  define("customElements", win.customElements);
  define("CustomElementRegistry", win.CustomElementRegistry);
  define("DOMParser", win.DOMParser);
  define("XMLSerializer", win.XMLSerializer);
  define("CSS", win.CSS);
  define("Range", win.Range);
  define("StaticRange", win.Range);
  define("Selection", class Selection {});
  define("getSelection", win.getSelection);
  define("NodeFilter", win.NodeFilter);
  define("TreeWalker", win.TreeWalker);
  define("NodeIterator", win.NodeIterator);
  define("Location", win.Location);
  define("History", win.History);
  define("Storage", win.Storage);
  define("alert", win.alert);
  define("confirm", win.confirm);
  define("prompt", win.prompt);
  define("print", () => {});
  define("stop", () => {});
  define("focus", () => {});
  define("blur", () => {});
  define("moveTo", () => {});
  define("resizeTo", () => {});
  define("open", win.openWindow);
  define("postMessage", win.postMessage);
  define("Notification", Object.assign(function Notification() {
    throw new TypeError("Notifications are unavailable in RAST Web.");
  }, { permission: "denied", requestPermission: () => Promise.resolve("denied") }));

  // The network.
  define("fetch", net.fetch);
  define("XMLHttpRequest", net.XMLHttpRequest);
  define("XMLHttpRequestEventTarget", net.XMLHttpRequestEventTarget);
  define("WebSocket", net.WebSocket);
  define("EventSource", net.EventSource);
  define("Worker", net.Worker);
  define("SharedWorker", net.SharedWorker);
  win.onBeacon(net.beacon);
  elements.onFileFetch((url) => net.fileFetch(url, "image"));

  // The DOM's classes.
  const classes = {
    Node: dom.Node,
    CharacterData: dom.CharacterData,
    Text: dom.Text,
    CDATASection: dom.Text,
    Comment: dom.Comment,
    DocumentFragment: dom.DocumentFragment,
    ShadowRoot: dom.ShadowRootLike,
    Document: dom.Document,
    HTMLDocument: dom.HTMLDocument,
    Element: dom.Element,
    HTMLElement: dom.HTMLElement,
    HTMLUnknownElement: dom.HTMLElement,
    SVGElement: dom.SVGElement,
    SVGGraphicsElement: dom.SVGElement,
    SVGSVGElement: dom.SVGSVGElement,
    Attr: dom.Attr,
    NodeList: dom.NodeList,
    HTMLCollection: dom.HTMLCollection,
    CSSStyleDeclaration: dom.CSSStyleDeclaration,
    CSSStyleSheet: elements.CSSStyleSheet,
    StyleSheet: elements.CSSStyleSheet,
    CSSRule: elements.CSSRule,
    FormData: elements.FormData,
    DocumentType: class DocumentType {},
    Animation: anim.Animation,
    KeyframeEffect: anim.KeyframeEffect,
    AnimationEffect: anim.KeyframeEffect,
    AnimationTimeline: anim.AnimationTimeline,
    DocumentTimeline: anim.DocumentTimeline,
    ClipboardItem: win.ClipboardItem,
  };
  for (const [name, value] of Object.entries(elements)) {
    if (/^HTML[A-Za-z]*Element$/.test(name) && typeof value === "function") classes[name] = value;
  }
  for (const [name, Class] of Object.entries(elements.SIMPLE_CLASSES)) classes[name] = Class;
  for (const [name, value] of Object.entries(classes)) define(name, value);
  define("Image", function Image(width, height) {
    const image = dom.document.createElement("img");
    if (width !== undefined) image.width = width;
    if (height !== undefined) image.height = height;
    return image;
  });
  define("Option", function Option(text, value, defaultSelected, selected) {
    const option = dom.document.createElement("option");
    if (text !== undefined) option.text = String(text);
    if (value !== undefined) option.value = String(value);
    if (defaultSelected) option.defaultSelected = true;
    if (selected) option.selected = true;
    return option;
  });
  define("Audio", function Audio(src) {
    const audio = dom.document.createElement("audio");
    if (src !== undefined) audio.src = src;
    return audio;
  });
  dom.document.createEvent = createEvent;

  // `document.cookie`: kept here at once, then by the host.
  onCookie((text) => {
    S.cookie = mergeCookie(S.cookie, text);
    toHost({ type: "cookie", text: text.slice(0, 4096) });
  });

  // Errors from the page's code, wherever they come from.
  onReport(reportError);
  native.addEventListener("error", (event) => {
    event.preventDefault();
    reportError(event.error ?? new Error(event.message));
  });
  native.addEventListener("unhandledrejection", (event) => {
    event.preventDefault();
    const shown = dispatch(g, trusted(new EVENT_CLASSES.PromiseRejectionEvent("unhandledrejection", { promise: event.promise, reason: event.reason, cancelable: true })), true);
    if (shown) toHost({ type: "console", level: "error", text: `Uncaught (in promise) ${event.reason && event.reason.stack ? event.reason.stack : String(event.reason)}`.slice(0, 2000) });
  });
}

/** `document.cookie = "a=b; Max-Age=0"` on the page's own copy. */
function mergeCookie(cookies, text) {
  const [pair, ...attributes] = String(text).split(";");
  const at = pair.indexOf("=");
  const name = (at >= 0 ? pair.slice(0, at) : "").trim();
  const value = (at >= 0 ? pair.slice(at + 1) : pair).trim();
  let gone = false;
  for (const attribute of attributes) {
    const [key, v = ""] = attribute.split("=");
    const k = key.trim().toLowerCase();
    if (k === "max-age" && Number(v) <= 0) gone = true;
    if (k === "expires" && Date.parse(v) < Date.now()) gone = true;
    if (k === "httponly") return cookies;
  }
  const kept = cookies
    .split(/;\s*/)
    .filter(Boolean)
    .filter((c) => {
      const i = c.indexOf("=");
      return (i >= 0 ? c.slice(0, i) : "") !== name;
    });
  if (!gone) kept.push(name ? `${name}=${value}` : value);
  return kept.join("; ");
}

// ------------------------------------------------------------------ input

function handle(m) {
  switch (m.type) {
    case "pointer": {
      pointerAt = { x: m.x, y: m.y };
      lastInput = performance.now();
      if (m.kind === 1 || m.kind === 2) S.activation = performance.now();
      E.pointer(m.kind, m.x, m.y, m.button, m.mods);
      dispatchRecorded();
      break;
    }
    case "wheel": {
      lastInput = performance.now();
      const target = wrap(E.element_at(pointerAt.x, pointerAt.y)) || dom.document.documentElement;
      const event = new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaX: m.dx, deltaY: m.dy, deltaMode: 0, clientX: pointerAt.x, clientY: pointerAt.y, ...mods(m.mods) });
      if (dispatch(target, trusted(event), true)) {
        E.wheel(m.dx, m.dy, m.mods);
        dispatchRecorded();
      } else E.take_events();
      break;
    }
    case "key":
      lastInput = performance.now();
      key(m);
      break;
    case "text":
      lastInput = performance.now();
      E.commit_text(String(m.text));
      dispatchRecorded();
      break;
    case "paste": {
      const text = String(m.text);
      const target = focusedTarget();
      const data = { getData: (type) => (/text/i.test(type) ? text : ""), setData() {}, types: ["text/plain"], items: [], files: [] };
      if (dispatch(target, trusted(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: data })), true)) {
        E.paste(text);
        dispatchRecorded();
      }
      break;
    }
    case "resize":
      E.resize(m.width, m.height, m.scale);
      S.width = m.width;
      S.height = m.height;
      S.scale = m.scale;
      win.mediaChanged();
      dispatch(self, trusted(new Event("resize")), true);
      touch();
      break;
    case "scrollBy":
      lastInput = performance.now();
      E.scroll_by(m.dy);
      afterScroll();
      break;
    case "scrollTo":
      lastInput = performance.now();
      E.scroll_to(m.y);
      afterScroll();
      break;
    case "popstate": {
      const old = S.url;
      S.url = m.url;
      S.historyState = m.state ?? null;
      dispatch(self, trusted(new PopStateEvent("popstate", { state: S.historyState })), true);
      if (old.split("#")[1] !== m.url.split("#")[1]) {
        if (m.url.includes("#")) win.scrollToFragment(new URL(m.url).hash);
        dispatch(self, trusted(new HashChangeEvent("hashchange", { oldURL: old, newURL: m.url })), true);
      }
      break;
    }
    case "cookie":
      S.cookie = String(m.cookie || "");
      break;
    case "fetched":
      net.fetched(m);
      break;
    case "drawn":
      inFlight = false;
      break;
  }
}

function mods(bits) {
  return { altKey: !!(bits & 1), ctrlKey: !!(bits & 2), metaKey: !!(bits & 4), shiftKey: !!(bits & 8) };
}

function focusedTarget() {
  return wrap(E.focused()) || dom.document.body || dom.document.documentElement;
}

const TEXT_INPUTS = new Set(["", "text", "search", "email", "url", "tel", "password", "number", "date", "time", "datetime-local", "month", "week"]);

function key(m) {
  const target = focusedTarget();
  const init = { key: m.key, code: m.code, location: m.location, repeat: !!m.repeat, bubbles: true, cancelable: true, composed: true, ...mods(m.mods) };
  if (m.down) S.activation = performance.now();
  const allowed = dispatch(target, trusted(new KeyboardEvent(m.down ? "keydown" : "keyup", init)), true);
  if (!allowed) return;
  if (m.down && m.text && !(m.mods & 0b0110)) {
    const press = new KeyboardEvent("keypress", { ...init, charCode: m.text.codePointAt(0), keyCode: m.text.codePointAt(0) });
    if (!dispatch(target, trusted(press), true)) return;
  }
  E.key(m.down, m.key, m.code, m.mods, !!m.repeat, m.location, m.text ?? undefined);
  dispatchRecorded();
  // Enter in a text field sends its form, after the page's listeners.
  if (m.down && !m.repeat && m.key === "Enter" && !(m.mods & 0b0111) && target.localName === "input" && TEXT_INPUTS.has((target.getAttribute("type") || "").toLowerCase())) {
    const [form, button] = E.implicit_submit();
    if (form !== undefined && form >= 0) {
      E.drop_navigation();
      changeIfMoved(target);
      if (button >= 0) wrap(button).click();
      else elements.submitForm(wrap(form), null);
    }
  }
}

function afterScroll() {
  dispatch(dom.document, trusted(new Event("scroll", { bubbles: true })), true);
  touch();
}

function changeIfMoved(field) {
  if (!focusValues.has(field)) return;
  const before = focusValues.get(field);
  const now = E.value(field[ID]);
  if (now !== undefined && now !== before) {
    focusValues.set(field, now);
    dispatch(field, trusted(new Event("change", { bubbles: true })), true);
  }
}

// ------------------------------------------------------------------ events Blitz dispatched

const SKIP = new Set(["keydown", "keyup", "keypress", "wheel"]);
const NO_BUBBLE = new Set(["focus", "blur", "mouseenter", "mouseleave", "pointerenter", "pointerleave", "scroll", "load", "error"]);

function eventFor(type, d, bubbles, cancelable) {
  const base = { bubbles: bubbles && !NO_BUBBLE.has(type), cancelable, composed: true, view: self };
  if (d.kind === "pointer") {
    const init = { ...base, clientX: d.clientX, clientY: d.clientY, screenX: d.clientX, screenY: d.clientY, button: d.button, buttons: d.buttons, ...mods(d.mods) };
    if (type.startsWith("pointer")) return new PointerEvent(type, { ...init, pointerId: 1, pointerType: "mouse", isPrimary: true, width: 1, height: 1, pressure: d.buttons ? 0.5 : 0 });
    if (type === "click" || type === "auxclick" || type === "contextmenu" || type === "mousedown" || type === "mouseup") return new MouseEvent(type, { ...init, detail: 1 });
    if (type === "dblclick") return new MouseEvent(type, { ...init, detail: 2 });
    return new MouseEvent(type, init);
  }
  if (type === "focus" || type === "blur" || type === "focusin" || type === "focusout") return new FocusEvent(type, base);
  if (d.kind === "input" || type === "input" || type === "beforeinput") return new InputEvent(type, { ...base, inputType: "insertText", data: null });
  return new Event(type, base);
}

/** Gives the page's listeners the events Blitz dispatched, then does what
 *  a browser does after them (or leaves it when one cancelled). */
function dispatchRecorded() {
  if (!S.scripted) {
    E.take_events();
    return;
  }
  for (let round = 0; round < 4; round++) {
    const events = E.take_events();
    if (!events.length) return;
    for (const item of events) {
      if (SKIP.has(item.type)) continue;
      // Pointer events go to elements (a text node's parent).
      let target = null;
      for (const id of item.chain) {
        const node = wrap(id);
        if (node && (node.nodeType === 1 || node.nodeType === 9)) {
          target = node;
          break;
        }
      }
      if (!target) continue;
      if (item.type === "scroll" && (target === dom.document.documentElement || target === dom.document.body)) target = dom.document;
      const event = eventFor(item.type, item.data || {}, item.bubbles, item.cancelable);
      const allowed = dispatch(target, trusted(event), true);
      after(item.type, target, allowed);
    }
  }
}

function after(type, target, allowed) {
  if (type === "focus" && (target.localName === "input" || target.localName === "textarea")) {
    focusValues.set(target, E.value(target[ID]));
    return;
  }
  if (type === "blur" && (target.localName === "input" || target.localName === "textarea")) {
    changeIfMoved(target);
    focusValues.delete(target);
    return;
  }
  if (type !== "click") return;
  const field = target.closest ? target.closest("input, button, a[href], area[href]") : null;
  if (!allowed) {
    E.drop_navigation();
    if (field && field.localName === "input" && /^(checkbox|radio)$/i.test(field.type)) {
      if (field.type === "checkbox") E.set_checked(field[ID], !E.checked(field[ID]));
    }
    return;
  }
  if (!field) return;
  if (field.localName === "input" && /^(checkbox|radio)$/i.test(field.type)) {
    elements.fieldChanged(field);
    return;
  }
  if ((field.localName === "a" || field.localName === "area") && /^_blank$/i.test(field.getAttribute("target") || "")) {
    blankLink = field.href;
    return;
  }
  const submits = (field.localName === "button" && /^(submit|)$/i.test(field.getAttribute("type") || "")) || (field.localName === "input" && /^(submit|image)$/i.test(field.type));
  if (submits && field.form) {
    const pending = E.navigation();
    if (pending) {
      // Blitz sent the form; the page's `submit` listeners come first, and
      // the form goes with the values they leave.
      elements.submitForm(field.form, field);
    }
  }
}

// ------------------------------------------------------------------ pages and files the engine asks for

function pump() {
  for (const [id, url] of E.requests()) queue.push({ id, url });
  while (running < PARALLEL && queue.length) {
    const job = queue.shift();
    running += 1;
    net
      .fileFetch(job.url, "resource")
      .then((got) => {
        E.provide(job.id, got.url || job.url, got.bytes);
        fileArrived(job.url, got.ok, got.bytes);
      })
      .catch((error) => {
        E.fail(job.id, job.url, String(error && error.message ? error.message : error));
        fileArrived(job.url, false, null);
      })
      .finally(() => {
        running -= 1;
        touch();
      });
  }
}
onFilesWaiting(() => (E ? E.waiting() + queue.length + running : 0));

function navigation() {
  const nav = E.navigation();
  if (!nav) return;
  const url = String(nav.url);
  if (/^\s*javascript:/i.test(url)) {
    if (S.scripted) elements.runJavascriptURL(url);
    return;
  }
  if (blankLink && url === blankLink) {
    blankLink = null;
    win.openWindow(url);
    return;
  }
  blankLink = null;
  const method = String(nav.method || "GET").toUpperCase();
  if (method === "GET" && !nav.form.length) {
    win.navigateTo(url);
    return;
  }
  toHost({ type: "navigate", url, method, form: nav.form, replace: false, reload: false });
}

// ------------------------------------------------------------------ frames

function ask() {
  if (frameAsked) return;
  frameAsked = true;
  native.setTimeout(frame, inFlight ? 8 : 0);
}
onSchedule(ask);

let motionTimer = 0;
function frame() {
  frameAsked = false;
  if (!E) return;
  const now = performance.now();
  try {
    win.runFrames(now);
    let changed = E.update(now);
    dispatchRecorded();
    win.runObservers();
    if (S.dirty) changed = E.update(performance.now()) || changed;
    pump();
    navigation();
    const copied = E.clipboard();
    if (copied) toHost({ type: "clipboard", text: copied });
    if ((changed || S.dirty) && !inFlight) {
      S.dirty = false;
      draw();
    } else if (changed) {
      S.dirty = true;
    }
    sendState();
  } catch (error) {
    reportError(error);
  }
  if (S.dirty || win.framesWaiting() || win.observersWaiting() || running || queue.length) {
    if (!frameAsked) {
      frameAsked = true;
      native.setTimeout(frame, 16);
    }
  } else if (!motionTimer && performance.now() - lastInput < MOTION_MS && E.animating()) {
    motionTimer = native.setTimeout(() => {
      motionTimer = 0;
      S.dirty = true;
      ask();
    }, 33);
  }
}

function draw() {
  const width = E.device_width();
  const height = E.device_height();
  const pixels = E.paint();
  inFlight = true;
  toHost({ type: "frame", width, height, pixels: pixels.buffer }, [pixels.buffer]);
}

function sendState() {
  const state = {
    type: "state",
    title: E.title(),
    cursor: E.cursor(),
    link: E.hover_link() || "",
    waiting: E.waiting() + queue.length,
    scroll: Math.round(E.scroll_y()),
    height: Math.round(E.content_height()),
  };
  const key = JSON.stringify(state);
  if (key === lastState) return;
  lastState = key;
  toHost(state);
}
