// Web Animations: `element.animate(…)`, `Animation`, `KeyframeEffect`,
// `document.timeline` and `getAnimations()`. Each running animation writes
// its current values into the element's inline style once a frame (numbers
// in matching values are blended, other values switch half way).

import { S, touch } from "./shared.js";
import { Event, EventTarget, dispatch } from "./events.js";
import { Document, Element, ID, cssName, document } from "./dom.js";
import { requestAnimationFrame } from "./window.js";

const E = () => S.E;

// ------------------------------------------------------------------ easing

const NAMED = {
  linear: null,
  ease: [0.25, 0.1, 0.25, 1],
  "ease-in": [0.42, 0, 1, 1],
  "ease-out": [0, 0, 0.58, 1],
  "ease-in-out": [0.42, 0, 0.58, 1],
};

function bezier(x1, y1, x2, y2) {
  const at = (a, b, t) => 3 * a * t * (1 - t) * (1 - t) + 3 * b * t * t * (1 - t) + t * t * t;
  return (x) => {
    if (x <= 0 || x >= 1) return x;
    let lo = 0;
    let hi = 1;
    let t = x;
    for (let i = 0; i < 24; i++) {
      const v = at(x1, x2, t);
      if (Math.abs(v - x) < 1e-5) break;
      if (v < x) lo = t;
      else hi = t;
      t = (lo + hi) / 2;
    }
    return at(y1, y2, t);
  };
}

const easings = new Map();
function easingOf(text) {
  const key = String(text || "linear").trim().toLowerCase();
  let fn = easings.get(key);
  if (fn) return fn;
  if (key in NAMED) fn = NAMED[key] ? bezier(...NAMED[key]) : (x) => x;
  else if (key.startsWith("cubic-bezier(")) {
    const n = key.slice(13, -1).split(",").map(Number);
    fn = n.length === 4 && n.every(Number.isFinite) ? bezier(...n) : (x) => x;
  } else if (key.startsWith("steps(")) {
    const [count, where = "end"] = key.slice(6, -1).split(",").map((s) => s.trim());
    const n = Math.max(1, Number.parseInt(count, 10) || 1);
    const start = where === "start" || where === "jump-start";
    fn = (x) => Math.min(1, (start ? Math.ceil(x * n) : Math.floor(x * n)) / n);
  } else if (key === "step-start") fn = (x) => (x > 0 ? 1 : 0);
  else if (key === "step-end") fn = (x) => (x >= 1 ? 1 : 0);
  else fn = (x) => x;
  easings.set(key, fn);
  return fn;
}

// ------------------------------------------------------------------ values

const NUMBER = /-?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/gi;

/** A value `t` of the way from `a` to `b`. */
function blend(a, b, t) {
  if (a === b) return b;
  const na = a.match(NUMBER);
  const nb = b.match(NUMBER);
  if (na && nb && na.length === nb.length) {
    const sa = a.split(NUMBER);
    const sb = b.split(NUMBER);
    if (sa.length === sb.length && sa.every((part, i) => part === sb[i])) {
      let out = sa[0];
      for (let i = 0; i < na.length; i++) out += String(Math.round((Number(na[i]) + (Number(nb[i]) - Number(na[i])) * t) * 10000) / 10000) + sa[i + 1];
      return out;
    }
  }
  return t < 0.5 ? a : b;
}

const NOT_PROPERTIES = new Set(["offset", "easing", "composite"]);

/** Keyframes in either form, as `[{offset, easing, values: Map}]`. */
function normalise(keyframes) {
  if (keyframes == null) return [];
  let frames;
  if (Array.isArray(keyframes) || typeof keyframes[Symbol.iterator] === "function") {
    frames = Array.from(keyframes, (frame) => ({ ...frame }));
  } else {
    // `{opacity: [0, 1], offset: [0, 1]}`.
    const lists = Object.entries(keyframes).map(([k, v]) => [k, Array.isArray(v) ? v : [v]]);
    const count = Math.max(0, ...lists.map(([, v]) => v.length));
    frames = Array.from({ length: count }, () => ({}));
    for (const [key, values] of lists) {
      values.forEach((value, i) => {
        const at = values.length === 1 ? count - 1 : Math.round((i * (count - 1)) / Math.max(1, values.length - 1));
        frames[at][key] = value;
      });
    }
  }
  const out = frames.map((frame) => {
    const values = new Map();
    for (const [key, value] of Object.entries(frame)) {
      if (NOT_PROPERTIES.has(key) || value == null) continue;
      values.set(cssName(key), String(value));
    }
    const offset = frame.offset == null ? null : Number(frame.offset);
    return { offset: Number.isFinite(offset) ? offset : null, easing: frame.easing || "linear", values };
  });
  // Missing offsets spread evenly between the known ones.
  if (out.length) {
    if (out[0].offset === null) out[0].offset = out.length === 1 ? 1 : 0;
    if (out[out.length - 1].offset === null) out[out.length - 1].offset = 1;
    let last = 0;
    for (let i = 1; i < out.length; i++) {
      if (out[i].offset === null) continue;
      const gap = i - last;
      for (let j = last + 1; j < i; j++) out[j].offset = out[last].offset + ((out[i].offset - out[last].offset) * (j - last)) / gap;
      last = i;
    }
  }
  return out;
}

/** The inline values of an element before an animation touched them. */
function readInline(element, names) {
  const style = element.getAttribute("style") || "";
  const out = new Map();
  for (const name of names) out.set(name, E().style_get(style, name));
  return out;
}

/** Writes values into the inline style without telling observers (an
 *  animation's values are drawing, not page changes). */
function writeInline(element, values) {
  if (!element.isConnected && !element.parentNode) return;
  const before = element.getAttribute("style") || "";
  let style = before;
  for (const [name, value] of values) style = E().style_with(style, name, value, false);
  if (style !== before) {
    E().set_attr(element[ID], "style", style);
    touch();
  }
}

// ------------------------------------------------------------------ timing

function timingOf(options) {
  const o = typeof options === "number" ? { duration: options } : options && typeof options === "object" ? options : {};
  const duration = o.duration === "auto" || o.duration == null ? 0 : Math.max(0, Number(o.duration) || 0);
  const iterations = o.iterations === Infinity || o.iterations === "Infinity" ? Infinity : Math.max(0, o.iterations == null ? 1 : Number(o.iterations) || 0);
  return {
    delay: Number(o.delay) || 0,
    endDelay: Number(o.endDelay) || 0,
    fill: o.fill || "auto",
    iterationStart: Number(o.iterationStart) || 0,
    iterations,
    duration,
    direction: o.direction || "normal",
    easing: o.easing || "linear",
    id: o.id == null ? "" : String(o.id),
  };
}

export class AnimationTimeline {
  get currentTime() {
    return performance.now();
  }
}
export class DocumentTimeline extends AnimationTimeline {}
const timeline = new DocumentTimeline();

export class KeyframeEffect {
  constructor(target, keyframes, options) {
    this.target = target ?? null;
    this._frames = normalise(keyframes);
    this._timing = timingOf(options);
    this.pseudoElement = null;
    this.composite = "replace";
    this.iterationComposite = "replace";
  }
  getKeyframes() {
    return this._frames.map((f) => ({ offset: f.offset, computedOffset: f.offset, easing: f.easing, composite: "auto", ...Object.fromEntries(f.values) }));
  }
  setKeyframes(keyframes) {
    this._frames = normalise(keyframes);
  }
  getTiming() {
    const { id: _id, ...timing } = this._timing;
    return timing;
  }
  updateTiming(options = {}) {
    this._timing = timingOf({ ...this._timing, ...options });
  }
  getComputedTiming() {
    const t = this._timing;
    const active = t.duration * t.iterations;
    return { ...this.getTiming(), activeDuration: active, endTime: Math.max(0, t.delay + active + t.endDelay), localTime: null, progress: null, currentIteration: null };
  }
  /** Values at `time` ms into the effect; null when nothing applies. */
  _valuesAt(time) {
    const t = this._timing;
    const frames = this._frames;
    if (!frames.length) return null;
    const fill = t.fill === "auto" ? "none" : t.fill;
    const active = t.duration * t.iterations;
    let progress;
    let iteration = 0;
    if (time < t.delay) {
      if (fill !== "backwards" && fill !== "both") return null;
      progress = t.iterationStart % 1;
    } else if (time >= t.delay + active) {
      if (fill !== "forwards" && fill !== "both") return null;
      const end = t.iterationStart + t.iterations;
      iteration = Math.max(0, Math.ceil(end) - 1);
      progress = end % 1 === 0 && t.iterations > 0 ? 1 : end % 1;
    } else {
      const raw = t.duration > 0 ? (time - t.delay) / t.duration + t.iterationStart : 1;
      iteration = Math.floor(raw);
      progress = raw - iteration;
    }
    const reverse = t.direction === "reverse" || (t.direction === "alternate" && iteration % 2 === 1) || (t.direction === "alternate-reverse" && iteration % 2 === 0);
    if (reverse) progress = 1 - progress;
    progress = easingOf(t.easing)(progress);
    const names = new Set();
    for (const f of frames) for (const name of f.values.keys()) names.add(name);
    const out = new Map();
    for (const name of names) {
      const having = frames.filter((f) => f.values.has(name));
      // A property missing at an end keeps the element's own value there.
      const base = this._base?.get(name) ?? "";
      const points = having.map((f) => ({ offset: f.offset, value: f.values.get(name), easing: f.easing }));
      if (points[0].offset > 0) points.unshift({ offset: 0, value: base, easing: "linear" });
      if (points[points.length - 1].offset < 1) points.push({ offset: 1, value: base, easing: "linear" });
      let i = 0;
      while (i < points.length - 2 && progress >= points[i + 1].offset) i++;
      const a = points[i];
      const b = points[i + 1] ?? a;
      const span = b.offset - a.offset;
      const local = span > 0 ? easingOf(a.easing)(Math.min(1, Math.max(0, (progress - a.offset) / span))) : 1;
      out.set(name, blend(a.value, b.value, local));
    }
    return out;
  }
}

// ------------------------------------------------------------------ animations

const running = new Set();
const byElement = new WeakMap();
let ticking = false;

function tick(now) {
  ticking = false;
  for (const animation of Array.from(running)) animation._tick(now);
  if (running.size) {
    ticking = true;
    requestAnimationFrame(tick);
  }
}
function schedule() {
  if (ticking) return;
  ticking = true;
  requestAnimationFrame(tick);
}

let nextId = 1;

export class Animation extends EventTarget {
  constructor(effect = null, timelineArg = timeline) {
    super();
    this._effect = effect;
    this.timeline = timelineArg;
    this.id = effect?._timing?.id || "";
    this._serial = nextId++;
    this._rate = 1;
    this._start = null;
    this._hold = 0;
    this._state = "idle";
    this.onfinish = null;
    this.oncancel = null;
    this.onremove = null;
    this.replaceState = "active";
    this.pending = false;
    this._newFinished();
    this.ready = Promise.resolve(this);
  }
  _newFinished() {
    this.finished = new Promise((resolve, reject) => {
      this._resolve = resolve;
      this._reject = reject;
    });
    this.finished.catch(() => {});
  }
  get effect() {
    return this._effect;
  }
  set effect(value) {
    this._effect = value;
  }
  get playState() {
    return this._state;
  }
  get playbackRate() {
    return this._rate;
  }
  set playbackRate(rate) {
    const now = this.currentTime;
    this._rate = Number(rate) || 0;
    if (now !== null) this.currentTime = now;
  }
  updatePlaybackRate(rate) {
    this.playbackRate = rate;
  }
  get startTime() {
    return this._start;
  }
  set startTime(value) {
    this._start = value == null ? null : Number(value);
  }
  get currentTime() {
    if (this._state === "idle") return null;
    if (this._state === "paused" || this._start === null) return this._hold;
    return (performance.now() - this._start) * this._rate;
  }
  set currentTime(value) {
    const time = Number(value) || 0;
    if (this._state === "running") this._start = performance.now() - time / (this._rate || 1);
    else this._hold = time;
    this._apply(time);
    if (this._state === "finished" && time < this._end()) {
      this._state = "paused";
    }
  }
  _end() {
    const t = this._effect?._timing;
    if (!t) return 0;
    return Math.max(0, t.delay + t.duration * t.iterations + t.endDelay);
  }
  _target() {
    return this._effect?.target ?? null;
  }
  _register() {
    const target = this._target();
    if (!target) return;
    let list = byElement.get(target);
    if (!list) byElement.set(target, (list = new Set()));
    list.add(this);
    if (!this._effect._base) {
      const names = new Set();
      for (const f of this._effect._frames) for (const name of f.values.keys()) names.add(name);
      this._effect._base = readInline(target, names);
    }
  }
  _apply(time) {
    const target = this._target();
    if (!target || !this._effect) return;
    const values = this._effect._valuesAt(time);
    writeInline(target, values ?? this._effect._base ?? new Map());
  }
  _tick() {
    if (this._state !== "running") return;
    const time = this.currentTime;
    const end = this._end();
    if (this._rate >= 0 ? time >= end : time <= 0) {
      this._apply(this._rate >= 0 ? end : 0);
      this._finish();
      return;
    }
    this._apply(time);
  }
  _finish() {
    this._hold = this._rate >= 0 ? this._end() : 0;
    this._state = "finished";
    running.delete(this);
    const event = new Event("finish");
    Object.defineProperty(event, "currentTime", { value: this._hold });
    Object.defineProperty(event, "timelineTime", { value: performance.now() });
    queueMicrotask(() => {
      this._resolve(this);
      dispatch(this, event);
    });
  }
  play() {
    if (!this._effect) return;
    this._register();
    if (this._state === "finished" || this._state === "idle") {
      if (this._state === "finished") this._newFinished();
      this._hold = this._rate >= 0 ? 0 : this._end();
    }
    this._state = "running";
    this._start = performance.now() - this._hold / (this._rate || 1);
    running.add(this);
    this._apply(this._hold);
    schedule();
  }
  pause() {
    if (this._state === "idle") this._register();
    this._hold = this.currentTime ?? 0;
    this._state = "paused";
    running.delete(this);
  }
  finish() {
    if (!this._effect) return;
    if (this._state === "idle") this._register();
    this._state = "running";
    this._apply(this._rate >= 0 ? this._end() : 0);
    this._finish();
  }
  cancel() {
    if (this._state === "idle") return;
    const target = this._target();
    running.delete(this);
    this._state = "idle";
    this._start = null;
    this._hold = 0;
    if (target && this._effect?._base) writeInline(target, this._effect._base);
    byElement.get(target)?.delete(this);
    this._reject(new DOMException("The user aborted a request.", "AbortError"));
    this._newFinished();
    const event = new Event("cancel");
    queueMicrotask(() => dispatch(this, event));
  }
  reverse() {
    this._rate = -this._rate;
    if (this._state === "idle" || this._state === "finished") {
      this._hold = this._rate >= 0 ? 0 : this._end();
      this._state = "paused";
    }
    this.play();
  }
  persist() {
    this.replaceState = "persisted";
  }
  commitStyles() {
    // The values are already in the inline style.
  }
  get [Symbol.toStringTag]() {
    return "Animation";
  }
}

// `onfinish` / `oncancel` as handlers.
for (const type of ["finish", "cancel", "remove"]) {
  const key = `on${type}`;
  Object.defineProperty(Animation.prototype, key, {
    get() {
      return this[`_${key}`] ?? null;
    },
    set(fn) {
      if (this[`_${key}`]) this.removeEventListener(type, this[`_${key}`]);
      this[`_${key}`] = typeof fn === "function" ? fn : null;
      if (this[`_${key}`]) this.addEventListener(type, this[`_${key}`]);
    },
    configurable: true,
  });
}

function animationsOf(element, subtree) {
  const out = [];
  const add = (e) => {
    for (const a of byElement.get(e) || []) if (a._state === "running" || a._state === "paused" || (a._state === "finished" && a._effect?._timing.fill !== "none" && a._effect?._timing.fill !== "auto")) out.push(a);
  };
  add(element);
  if (subtree) for (const e of element.querySelectorAll("*")) add(e);
  return out.sort((a, b) => a._serial - b._serial);
}

Object.defineProperty(Element.prototype, "animate", {
  value(keyframes, options) {
    const effect = new KeyframeEffect(this, keyframes, options);
    const animation = new Animation(effect, timeline);
    animation.play();
    return animation;
  },
  writable: true,
  configurable: true,
});
Object.defineProperty(Element.prototype, "getAnimations", {
  value(options) {
    return animationsOf(this, Boolean(options && options.subtree));
  },
  writable: true,
  configurable: true,
});
Object.defineProperty(Document.prototype, "getAnimations", {
  value() {
    return document.documentElement ? animationsOf(document.documentElement, true) : [];
  },
  writable: true,
  configurable: true,
});
Object.defineProperty(Document.prototype, "timeline", { get: () => timeline, configurable: true });
