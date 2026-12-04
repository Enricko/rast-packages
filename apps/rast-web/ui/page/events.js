// DOM events for the page: EventTarget, the Event classes, and dispatch with
// capture, target and bubble phases along the node's ancestors, the
// document and the window. The worker's own Event and EventTarget stay with
// the browser objects that use them (AbortSignal, MessagePort, …).

import { native, report } from "./shared.js";

const L = Symbol("listeners");
const K = Symbol("event");
/** The `on…` handler properties set on a target. */
export const HANDLERS = Symbol("handlers");
/** Set by dom.js: a node's parent in the event path, the window for the
 *  document. */
let parentHook = () => null;
export function onEventParent(fn) {
  parentHook = fn;
}
/** Set by dom.js: an element's `on…` attribute as a handler, compiled once. */
let attributeHandlerHook = () => null;
export function onAttributeHandler(fn) {
  attributeHandlerHook = fn;
}

const PASSIVE_BY_DEFAULT = new Set(["wheel", "mousewheel", "touchstart", "touchmove"]);
let passiveRoots = () => false;
export function onPassiveRoots(fn) {
  passiveRoots = fn;
}

function flatten(options) {
  if (typeof options === "boolean") return { capture: options };
  if (options && typeof options === "object") return options;
  return {};
}

export class EventTarget {
  constructor() {
    this[L] = null;
  }

  addEventListener(type, callback, options) {
    if (callback == null) return;
    const o = flatten(options);
    const capture = !!o.capture;
    if (o.signal && o.signal.aborted) return;
    type = String(type);
    if (!this[L]) this[L] = new Map();
    let list = this[L].get(type);
    if (!list) this[L].set(type, (list = []));
    if (list.some((l) => l.callback === callback && l.capture === capture && !l.removed)) return;
    const passive = o.passive === undefined ? PASSIVE_BY_DEFAULT.has(type) && passiveRoots(this) : !!o.passive;
    const entry = { callback, capture, once: !!o.once, passive, removed: false };
    list.push(entry);
    if (o.signal && typeof o.signal.addEventListener === "function") {
      o.signal.addEventListener("abort", () => this.removeEventListener(type, callback, { capture }), { once: true });
    }
  }

  removeEventListener(type, callback, options) {
    const list = this[L]?.get(String(type));
    if (!list) return;
    const capture = !!flatten(options).capture;
    const at = list.findIndex((l) => l.callback === callback && l.capture === capture && !l.removed);
    if (at >= 0) {
      list[at].removed = true;
      list.splice(at, 1);
    }
  }

  dispatchEvent(event) {
    if (!(event instanceof Event)) throw new TypeError("Failed to execute 'dispatchEvent': parameter 1 is not of type 'Event'.");
    const k = event[K];
    if (k.dispatching) throw new DOMException("The event is already being dispatched.", "InvalidStateError");
    k.trusted = false;
    return dispatch(this, event);
  }

  static [Symbol.hasInstance](value) {
    // Subclasses (Node, Element, …) inherit this: they check as usual.
    if (this !== EventTarget) return Function.prototype[Symbol.hasInstance].call(this, value);
    if (value === self) return true;
    if (value instanceof native.EventTarget) return true;
    return value != null && typeof value === "object" && L in value;
  }
}

/** The window keeps its listeners like any target. */
export function makeTarget(object) {
  object[L] = null;
}

/** The targets an event at `target` passes: the target, then its parents
 *  up to the window. A `load` event from inside the document stops at the
 *  document, as in browsers (window `load` listeners hear only the page's
 *  own load). */
export function pathOf(target, type) {
  const path = [target];
  let at = target;
  for (let i = 0; i < 4096; i++) {
    if (type === "load" && at !== target && at.nodeType === 9) break;
    const next = parentHook(at);
    if (!next) break;
    path.push(next);
    at = next;
  }
  return path;
}

/** Dispatches `event` at `target`; false when a listener cancelled it. */
export function dispatch(target, event, trusted = false) {
  const k = event[K];
  k.trusted = trusted;
  k.dispatching = true;
  k.target = target;
  k.stop = false;
  k.stopNow = false;
  const path = pathOf(target, k.type);
  k.path = path;
  try {
    // Capture: from the window down to the target's parent.
    for (let i = path.length - 1; i > 0 && !k.stop; i--) invoke(path[i], event, 1, true);
    // At the target: capture listeners, then the others.
    if (!k.stop) invoke(path[0], event, 2, true);
    if (!k.stop) invoke(path[0], event, 2, false);
    // Bubble: from the target's parent up to the window.
    if (k.bubbles) for (let i = 1; i < path.length && !k.stop; i++) invoke(path[i], event, 3, false);
  } finally {
    k.dispatching = false;
    k.phase = 0;
    k.current = null;
  }
  return !k.canceled;
}

function invoke(target, event, phase, capture) {
  const k = event[K];
  k.current = target;
  k.phase = phase;
  if (!capture) {
    // An `on…` attribute written in the page's HTML.
    attributeHandlerHook(target, k.type);
  }
  const list = target[L]?.get(k.type);
  if (!list || !list.length) return;
  for (const entry of list.slice()) {
    if (entry.removed) continue;
    if (entry.capture !== capture && phase !== 2) continue;
    if (phase === 2 && entry.capture !== capture) continue;
    if (entry.once) target.removeEventListener(k.type, entry.callback, { capture: entry.capture });
    k.passive = entry.passive;
    try {
      const callback = entry.callback;
      if (typeof callback === "function") callback.call(target, event);
      else if (callback && typeof callback.handleEvent === "function") callback.handleEvent(event);
    } catch (error) {
      report(error);
    }
    k.passive = false;
    if (k.stopNow) break;
  }
}

/** `on…` handler properties (`element.onclick = …`) for these types. */
export const HANDLER_TYPES = (
  "abort,animationend,animationiteration,animationstart,auxclick,beforeinput,blur,cancel,canplay,change,click,close,contextmenu,copy,cut,dblclick,drag,dragend,dragenter,dragleave,dragover,dragstart,drop,error,focus,focusin,focusout,input,invalid,keydown,keypress,keyup,load,loadeddata,loadedmetadata,loadstart,mousedown,mouseenter,mouseleave,mousemove,mouseout,mouseover,mouseup,paste,pointercancel,pointerdown,pointerenter,pointerleave,pointermove,pointerout,pointerover,pointerup,reset,resize,scroll,scrollend,select,selectionchange,submit,toggle,touchcancel,touchend,touchmove,touchstart,transitionend,transitionrun,transitionstart,wheel"
).split(",");
export const WINDOW_HANDLER_TYPES = HANDLER_TYPES.concat(
  "afterprint,beforeprint,beforeunload,hashchange,languagechange,message,messageerror,offline,online,pagehide,pageshow,popstate,rejectionhandled,storage,unhandledrejection,unload".split(","),
);

/** Defines `on<type>` properties on `object` (a prototype or the window). */
export function defineHandlers(object, types) {
  for (const type of types) {
    const name = `on${type}`;
    if (Object.prototype.hasOwnProperty.call(object, name)) continue;
    Object.defineProperty(object, name, {
      configurable: true,
      enumerable: true,
      get() {
        return this[HANDLERS]?.[type]?.fn ?? null;
      },
      set(fn) {
        setHandler(this, type, typeof fn === "function" ? fn : null);
      },
    });
  }
}

/** Sets an `on…` handler: one listener per type, calling what is set now. */
export function setHandler(target, type, fn) {
  if (!target[HANDLERS]) target[HANDLERS] = Object.create(null);
  let slot = target[HANDLERS][type];
  if (!slot) {
    slot = target[HANDLERS][type] = { fn: null };
    target.addEventListener(type, function (event) {
      const handler = slot.fn;
      if (!handler) return;
      let result;
      if (type === "error" && event instanceof ErrorEvent && target === self) {
        result = handler.call(this, event.message, event.filename, event.lineno, event.colno, event.error);
        if (result === true) event.preventDefault();
        return;
      }
      result = handler.call(this, event);
      if (type === "beforeunload") return;
      if (result === false) event.preventDefault();
    });
  }
  slot.fn = fn;
}

// ------------------------------------------------------------------ events

export class Event {
  constructor(type, init) {
    if (arguments.length === 0) throw new TypeError("Failed to construct 'Event': 1 argument required, but only 0 present.");
    const o = init || {};
    this[K] = {
      type: String(type),
      bubbles: !!o.bubbles,
      cancelable: !!o.cancelable,
      composed: !!o.composed,
      target: null,
      current: null,
      phase: 0,
      stop: false,
      stopNow: false,
      canceled: false,
      passive: false,
      dispatching: false,
      trusted: false,
      path: [],
      time: performance.now(),
    };
  }
  get type() {
    return this[K].type;
  }
  get target() {
    return this[K].target;
  }
  get srcElement() {
    return this[K].target;
  }
  get currentTarget() {
    return this[K].current;
  }
  get eventPhase() {
    return this[K].phase;
  }
  get bubbles() {
    return this[K].bubbles;
  }
  get cancelable() {
    return this[K].cancelable;
  }
  get composed() {
    return this[K].composed;
  }
  get defaultPrevented() {
    return this[K].canceled;
  }
  get isTrusted() {
    return this[K].trusted;
  }
  get timeStamp() {
    return this[K].time;
  }
  get returnValue() {
    return !this[K].canceled;
  }
  set returnValue(value) {
    if (!value) this.preventDefault();
  }
  get cancelBubble() {
    return this[K].stop;
  }
  set cancelBubble(value) {
    if (value) this[K].stop = true;
  }
  composedPath() {
    return this[K].dispatching ? this[K].path.slice() : [];
  }
  stopPropagation() {
    this[K].stop = true;
  }
  stopImmediatePropagation() {
    this[K].stop = true;
    this[K].stopNow = true;
  }
  preventDefault() {
    const k = this[K];
    if (k.cancelable && !k.passive) k.canceled = true;
  }
  initEvent(type, bubbles, cancelable) {
    const k = this[K];
    if (k.dispatching) return;
    k.type = String(type);
    k.bubbles = !!bubbles;
    k.cancelable = !!cancelable;
    k.canceled = false;
  }
}
for (const [name, value] of [
  ["NONE", 0],
  ["CAPTURING_PHASE", 1],
  ["AT_TARGET", 2],
  ["BUBBLING_PHASE", 3],
]) {
  Object.defineProperty(Event, name, { value });
  Object.defineProperty(Event.prototype, name, { value });
}

/** Marks a runtime-made event as coming from the person (`isTrusted`). */
export function trusted(event) {
  event[K].trusted = true;
  return event;
}

function copy(target, init, defaults) {
  for (const key of Object.keys(defaults)) {
    const value = init && init[key] !== undefined ? init[key] : defaults[key];
    Object.defineProperty(target, key, { value, enumerable: true, configurable: true });
  }
}

export class CustomEvent extends Event {
  constructor(type, init) {
    super(type, init);
    this._detail = init && init.detail !== undefined ? init.detail : null;
  }
  get detail() {
    return this._detail;
  }
  initCustomEvent(type, bubbles, cancelable, detail) {
    this.initEvent(type, bubbles, cancelable);
    this._detail = detail;
  }
}

export class UIEvent extends Event {
  constructor(type, init) {
    super(type, init);
    copy(this, init, { view: null, detail: 0, which: 0 });
  }
}

const MODIFIER_DEFAULTS = { ctrlKey: false, shiftKey: false, altKey: false, metaKey: false };

export class MouseEvent extends UIEvent {
  constructor(type, init) {
    super(type, init);
    copy(this, init, {
      screenX: 0,
      screenY: 0,
      clientX: 0,
      clientY: 0,
      button: 0,
      buttons: 0,
      relatedTarget: null,
      movementX: 0,
      movementY: 0,
      ...MODIFIER_DEFAULTS,
    });
    const pageX = init && init.pageX !== undefined ? init.pageX : this.clientX + (self.scrollX || 0);
    const pageY = init && init.pageY !== undefined ? init.pageY : this.clientY + (self.scrollY || 0);
    Object.defineProperties(this, {
      pageX: { value: pageX, enumerable: true },
      pageY: { value: pageY, enumerable: true },
      x: { value: this.clientX, enumerable: true },
      y: { value: this.clientY, enumerable: true },
    });
  }
  get offsetX() {
    const r = this.target?.getBoundingClientRect?.();
    return r ? this.clientX - r.left : this.clientX;
  }
  get offsetY() {
    const r = this.target?.getBoundingClientRect?.();
    return r ? this.clientY - r.top : this.clientY;
  }
  get layerX() {
    return this.offsetX;
  }
  get layerY() {
    return this.offsetY;
  }
  getModifierState(key) {
    return modifierState(this, key);
  }
  initMouseEvent(type, bubbles, cancelable, view, detail, sx, sy, cx, cy, ctrl, alt, shift, meta, button, related) {
    this.initEvent(type, bubbles, cancelable);
    copy(this, { view, detail, screenX: sx, screenY: sy, clientX: cx, clientY: cy, ctrlKey: ctrl, altKey: alt, shiftKey: shift, metaKey: meta, button, relatedTarget: related }, {
      view: null,
      detail: 0,
      screenX: 0,
      screenY: 0,
      clientX: 0,
      clientY: 0,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      metaKey: false,
      button: 0,
      relatedTarget: null,
    });
  }
}

function modifierState(event, key) {
  switch (key) {
    case "Control":
      return event.ctrlKey;
    case "Shift":
      return event.shiftKey;
    case "Alt":
      return event.altKey;
    case "Meta":
      return event.metaKey;
    default:
      return false;
  }
}

export class PointerEvent extends MouseEvent {
  constructor(type, init) {
    super(type, init);
    copy(this, init, {
      pointerId: 1,
      width: 1,
      height: 1,
      pressure: 0,
      tangentialPressure: 0,
      tiltX: 0,
      tiltY: 0,
      twist: 0,
      altitudeAngle: Math.PI / 2,
      azimuthAngle: 0,
      pointerType: "mouse",
      isPrimary: true,
    });
  }
  getCoalescedEvents() {
    return [];
  }
  getPredictedEvents() {
    return [];
  }
}

export class WheelEvent extends MouseEvent {
  constructor(type, init) {
    super(type, init);
    copy(this, init, { deltaX: 0, deltaY: 0, deltaZ: 0, deltaMode: 0 });
  }
}
Object.assign(WheelEvent, { DOM_DELTA_PIXEL: 0, DOM_DELTA_LINE: 1, DOM_DELTA_PAGE: 2 });

const KEY_CODES = {
  Backspace: 8, Tab: 9, Enter: 13, Shift: 16, Control: 17, Alt: 18, Pause: 19, CapsLock: 20, Escape: 27, " ": 32,
  PageUp: 33, PageDown: 34, End: 35, Home: 36, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40,
  Insert: 45, Delete: 46, Meta: 91, ContextMenu: 93, NumLock: 144, ScrollLock: 145,
};
const CODE_CODES = {
  Semicolon: 186, Equal: 187, Comma: 188, Minus: 189, Period: 190, Slash: 191, Backquote: 192,
  BracketLeft: 219, Backslash: 220, BracketRight: 221, Quote: 222,
};

/** The legacy `keyCode` for a key. */
export function keyCodeOf(key, code) {
  if (KEY_CODES[key] !== undefined) return KEY_CODES[key];
  if (/^F([1-9]|1[0-9]|2[0-4])$/.test(key)) return 111 + Number(key.slice(1));
  if (CODE_CODES[code] !== undefined) return CODE_CODES[code];
  if (/^Key[A-Z]$/.test(code)) return code.charCodeAt(3);
  if (/^Digit[0-9]$/.test(code)) return code.charCodeAt(5);
  if (/^Numpad[0-9]$/.test(code)) return 96 + Number(code.slice(6));
  if (key.length === 1) {
    const upper = key.toUpperCase();
    if (/[A-Z0-9]/.test(upper)) return upper.charCodeAt(0);
  }
  return 0;
}

export class KeyboardEvent extends UIEvent {
  constructor(type, init) {
    super(type, init);
    copy(this, init, { key: "", code: "", location: 0, repeat: false, isComposing: false, ...MODIFIER_DEFAULTS });
    const keyCode = init && init.keyCode !== undefined ? init.keyCode : keyCodeOf(this.key, this.code);
    const charCode = init && init.charCode !== undefined ? init.charCode : type === "keypress" && this.key.length === 1 ? this.key.charCodeAt(0) : type === "keypress" && this.key === "Enter" ? 13 : 0;
    Object.defineProperties(this, {
      keyCode: { value: type === "keypress" ? charCode || keyCode : keyCode, enumerable: true },
      charCode: { value: charCode, enumerable: true },
      which: { value: type === "keypress" ? charCode || keyCode : keyCode, enumerable: true },
    });
  }
  getModifierState(key) {
    return modifierState(this, key);
  }
}
Object.assign(KeyboardEvent, { DOM_KEY_LOCATION_STANDARD: 0, DOM_KEY_LOCATION_LEFT: 1, DOM_KEY_LOCATION_RIGHT: 2, DOM_KEY_LOCATION_NUMPAD: 3 });

export class FocusEvent extends UIEvent {
  constructor(type, init) {
    super(type, init);
    copy(this, init, { relatedTarget: null });
  }
}

export class InputEvent extends UIEvent {
  constructor(type, init) {
    super(type, init);
    copy(this, init, { data: null, inputType: "", isComposing: false, dataTransfer: null });
  }
  getTargetRanges() {
    return [];
  }
}

export class CompositionEvent extends UIEvent {
  constructor(type, init) {
    super(type, init);
    copy(this, init, { data: "" });
  }
}

export class TouchEvent extends UIEvent {
  constructor(type, init) {
    super(type, init);
    copy(this, init, { touches: [], targetTouches: [], changedTouches: [], ...MODIFIER_DEFAULTS });
  }
}

export class SubmitEvent extends Event {
  constructor(type, init) {
    super(type, init);
    copy(this, init, { submitter: null });
  }
}

export class ErrorEvent extends Event {
  constructor(type, init) {
    super(type, init);
    copy(this, init, { message: "", filename: "", lineno: 0, colno: 0, error: null });
  }
}

export class PromiseRejectionEvent extends Event {
  constructor(type, init) {
    super(type, init);
    copy(this, init, { promise: null, reason: undefined });
  }
}

export class PopStateEvent extends Event {
  constructor(type, init) {
    super(type, init);
    copy(this, init, { state: null, hasUAVisualTransition: false });
  }
}

export class HashChangeEvent extends Event {
  constructor(type, init) {
    super(type, init);
    copy(this, init, { oldURL: "", newURL: "" });
  }
}

export class PageTransitionEvent extends Event {
  constructor(type, init) {
    super(type, init);
    copy(this, init, { persisted: false });
  }
}

export class ProgressEvent extends Event {
  constructor(type, init) {
    super(type, init);
    copy(this, init, { lengthComputable: false, loaded: 0, total: 0 });
  }
}

export class MessageEvent extends Event {
  constructor(type, init) {
    super(type, init);
    copy(this, init, { data: null, origin: "", lastEventId: "", source: null, ports: [] });
  }
}

export class StorageEvent extends Event {
  constructor(type, init) {
    super(type, init);
    copy(this, init, { key: null, oldValue: null, newValue: null, url: "", storageArea: null });
  }
}

export class AnimationEvent extends Event {
  constructor(type, init) {
    super(type, init);
    copy(this, init, { animationName: "", elapsedTime: 0, pseudoElement: "" });
  }
}

export class TransitionEvent extends Event {
  constructor(type, init) {
    super(type, init);
    copy(this, init, { propertyName: "", elapsedTime: 0, pseudoElement: "" });
  }
}

export class ClipboardEvent extends Event {
  constructor(type, init) {
    super(type, init);
    copy(this, init, { clipboardData: null });
  }
}

export class DragEvent extends MouseEvent {
  constructor(type, init) {
    super(type, init);
    copy(this, init, { dataTransfer: null });
  }
}

export class CloseEvent extends Event {
  constructor(type, init) {
    super(type, init);
    copy(this, init, { wasClean: false, code: 0, reason: "" });
  }
}

export class ToggleEvent extends Event {
  constructor(type, init) {
    super(type, init);
    copy(this, init, { oldState: "", newState: "" });
  }
}

export class BeforeUnloadEvent extends Event {}

/** `document.createEvent(name)`. */
export function createEvent(name) {
  const classes = {
    event: Event,
    events: Event,
    htmlevents: Event,
    customevent: CustomEvent,
    uievent: UIEvent,
    uievents: UIEvent,
    mouseevent: MouseEvent,
    mouseevents: MouseEvent,
    keyboardevent: KeyboardEvent,
    focusevent: FocusEvent,
    touchevent: TouchEvent,
    messageevent: MessageEvent,
    popstateevent: PopStateEvent,
    hashchangeevent: HashChangeEvent,
    errorevent: ErrorEvent,
    progressevent: ProgressEvent,
    storageevent: StorageEvent,
  };
  const Class = classes[String(name).toLowerCase()];
  if (!Class) throw new DOMException(`The provided event type ('${name}') is invalid.`, "NotSupportedError");
  return new Class("");
}

export const EVENT_CLASSES = {
  Event,
  CustomEvent,
  UIEvent,
  MouseEvent,
  PointerEvent,
  WheelEvent,
  KeyboardEvent,
  FocusEvent,
  InputEvent,
  CompositionEvent,
  TouchEvent,
  SubmitEvent,
  ErrorEvent,
  PromiseRejectionEvent,
  PopStateEvent,
  HashChangeEvent,
  PageTransitionEvent,
  ProgressEvent,
  MessageEvent,
  StorageEvent,
  AnimationEvent,
  TransitionEvent,
  ClipboardEvent,
  DragEvent,
  CloseEvent,
  ToggleEvent,
  BeforeUnloadEvent,
};
