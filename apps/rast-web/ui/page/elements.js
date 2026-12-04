// HTML elements with behaviour of their own: links, forms and their fields,
// images, scripts, style sheets (CSSOM), templates, media, dialogs. Also
// what a click does when nobody cancels it.

import { S, domException, native, resolveURL, touch } from "./shared.js";
import { Event, InputEvent, SubmitEvent, dispatch } from "./events.js";
import {
  DocumentFragment,
  HTMLElement,
  ID,
  TAG_CLASSES,
  document,
  documentBase,
  make,
  onActivate,
  wrappers,
} from "./dom.js";

const E = () => S.E;

function reflect(Class, names, kind = "string") {
  for (const name of names) {
    const attr = name.toLowerCase();
    Object.defineProperty(Class.prototype, name, {
      configurable: true,
      enumerable: true,
      get() {
        const v = this.getAttribute(attr);
        if (kind === "bool") return v !== null;
        if (kind === "number") return v === null ? 0 : Number(v) || 0;
        if (kind === "url") return v === null ? "" : (resolveURL(v, documentBase()) ?? v);
        return v ?? "";
      },
      set(v) {
        if (kind === "bool") this.toggleAttribute(attr, !!v);
        else this.setAttribute(attr, String(v));
      },
    });
  }
}

// ------------------------------------------------------------------ links

/** The parts of a link's address (`a.host`, `a.pathname`, …). */
function urlParts(Class) {
  const part = (name) => ({
    configurable: true,
    get() {
      try {
        return new URL(this.href)[name];
      } catch {
        return "";
      }
    },
    set(v) {
      try {
        const u = new URL(this.href);
        u[name] = v;
        this.href = u.href;
      } catch {}
    },
  });
  for (const name of ["protocol", "host", "hostname", "port", "pathname", "search", "hash", "username", "password"]) {
    Object.defineProperty(Class.prototype, name, part(name));
  }
  Object.defineProperty(Class.prototype, "origin", {
    configurable: true,
    get() {
      try {
        return new URL(this.href).origin;
      } catch {
        return "";
      }
    },
  });
  Class.prototype.toString = function () {
    return this.href;
  };
}

export class HTMLAnchorElement extends HTMLElement {
  get text() {
    return this.textContent;
  }
  set text(v) {
    this.textContent = v;
  }
  get relList() {
    return this.rel.split(/\s+/).filter(Boolean);
  }
}
reflect(HTMLAnchorElement, ["href"], "url");
reflect(HTMLAnchorElement, ["target", "rel", "download", "hreflang", "type", "referrerPolicy", "ping", "name"]);
urlParts(HTMLAnchorElement);

export class HTMLAreaElement extends HTMLElement {}
reflect(HTMLAreaElement, ["href"], "url");
reflect(HTMLAreaElement, ["target", "rel", "download", "alt", "coords", "shape"]);
urlParts(HTMLAreaElement);

// ------------------------------------------------------------------ images

const LOADED = Symbol("loaded");

export class HTMLImageElement extends HTMLElement {
  get src() {
    const v = this.getAttribute("src");
    return v === null ? "" : (resolveURL(v, documentBase()) ?? v);
  }
  set src(v) {
    this.setAttribute("src", String(v));
    this[LOADED] = false;
    if (!this.isConnected && S.scripted) preload(this, this.src);
  }
  get currentSrc() {
    return this.src;
  }
  get complete() {
    return !this.getAttribute("src") || !!this[LOADED];
  }
  get naturalWidth() {
    return this[LOADED] ? this._natural?.[0] || this.getBoundingClientRect().width : 0;
  }
  get naturalHeight() {
    return this[LOADED] ? this._natural?.[1] || this.getBoundingClientRect().height : 0;
  }
  get width() {
    const v = this.getAttribute("width");
    return v !== null ? Number(v) || 0 : Math.round(this.getBoundingClientRect().width);
  }
  set width(v) {
    this.setAttribute("width", String(v));
  }
  get height() {
    const v = this.getAttribute("height");
    return v !== null ? Number(v) || 0 : Math.round(this.getBoundingClientRect().height);
  }
  set height(v) {
    this.setAttribute("height", String(v));
  }
  decode() {
    return this.complete ? Promise.resolve() : new Promise((resolve, reject) => {
      this.addEventListener("load", () => resolve(), { once: true });
      this.addEventListener("error", () => reject(domException("The image failed to load.", "EncodingError")), { once: true });
    });
  }
}
reflect(HTMLImageElement, ["alt", "srcset", "sizes", "crossOrigin", "useMap", "loading", "decoding", "referrerPolicy", "fetchPriority", "name"]);
reflect(HTMLImageElement, ["isMap"], "bool");

let fetchHook = async () => null;
/** Set by net.js: fetches a file for the page through the host. */
export function onFileFetch(fn) {
  fetchHook = fn;
}

/** An image the page made without showing it yet (`new Image()`): fetched
 *  so its `load` event fires and a later showing is quick. */
function preload(image, url) {
  if (!url) return;
  fetchHook(url, "resource").then(
    (got) => {
      if (image.src !== url) return;
      if (got && got.ok) {
        imageLoaded(image, got.bytes);
      } else {
        dispatch(image, new Event("error"));
      }
    },
    () => image.src === url && dispatch(image, new Event("error")),
  );
}

/** An image's file arrived: `load` once (and its size when readable). */
export function imageLoaded(image, bytes) {
  if (image[LOADED]) return;
  image[LOADED] = true;
  if (bytes) {
    try {
      createImageBitmap(new Blob([bytes])).then(
        (bitmap) => {
          image._natural = [bitmap.width, bitmap.height];
          bitmap.close();
          dispatch(image, new Event("load"));
        },
        () => dispatch(image, new Event("load")),
      );
      return;
    } catch {}
  }
  dispatch(image, new Event("load"));
}
export function imageFailed(image) {
  if (image[LOADED]) return;
  image[LOADED] = true;
  dispatch(image, new Event("error"));
}

export class HTMLPictureElement extends HTMLElement {}
export class HTMLSourceElement extends HTMLElement {}
reflect(HTMLSourceElement, ["src"], "url");
reflect(HTMLSourceElement, ["srcset", "sizes", "type", "media"]);

// ------------------------------------------------------------------ forms

const TEXT_TYPES = new Set(["text", "search", "url", "tel", "email", "password", "number", "date", "time", "datetime-local", "month", "week", "color", "range", ""]);
const VALIDITY = Object.freeze({ valid: true, valueMissing: false, typeMismatch: false, patternMismatch: false, tooLong: false, tooShort: false, rangeUnderflow: false, rangeOverflow: false, stepMismatch: false, badInput: false, customError: false });

function formOwner(element) {
  const id = element.getAttribute("form");
  if (id) {
    const form = document.getElementById(id);
    if (form && form.localName === "form") return form;
  }
  return element.closest("form");
}

const fieldMethods = {
  get form() {
    return formOwner(this);
  },
  get validity() {
    return VALIDITY;
  },
  get validationMessage() {
    return "";
  },
  get willValidate() {
    return !this.disabled;
  },
  checkValidity() {
    return true;
  },
  reportValidity() {
    return true;
  },
  setCustomValidity() {},
  get labels() {
    const id = this.id;
    const out = id ? Array.from(document.querySelectorAll(`label[for="${id}"]`)) : [];
    const around = this.closest("label");
    if (around && !out.includes(around)) out.push(around);
    return out;
  },
};
function field(Class) {
  for (const key of Object.getOwnPropertyNames(fieldMethods)) {
    Object.defineProperty(Class.prototype, key, Object.getOwnPropertyDescriptor(fieldMethods, key));
  }
  reflect(Class, ["name"]);
  reflect(Class, ["disabled", "autofocus"], "bool");
}

export class HTMLInputElement extends HTMLElement {
  get type() {
    const t = (this.getAttribute("type") || "text").toLowerCase();
    return t;
  }
  set type(v) {
    this.setAttribute("type", String(v));
  }
  get value() {
    const typed = E().value(this[ID]);
    if (typed !== undefined) return typed;
    const v = this.getAttribute("value");
    if (v !== null) return v;
    return this.type === "checkbox" || this.type === "radio" ? "on" : "";
  }
  set value(v) {
    const text = v == null ? "" : String(v);
    if (E().value(this[ID]) !== undefined || TEXT_TYPES.has(this.type)) E().set_attr(this[ID], "value", text);
    else this.setAttribute("value", text);
    touch();
  }
  get defaultValue() {
    return this.getAttribute("value") ?? "";
  }
  set defaultValue(v) {
    this.setAttribute("value", String(v));
  }
  get checked() {
    return E().checked(this[ID]) ?? this.hasAttribute("checked");
  }
  set checked(v) {
    const want = !!v;
    if (this.checked === want) return;
    if (want && this.type === "radio" && this.name) {
      const scope = this.form || document;
      for (const other of scope.querySelectorAll(`input[type="radio"][name="${this.name}"]`)) if (other !== this && other.checked) E().set_checked(other[ID], false);
    }
    E().set_checked(this[ID], want);
    touch();
  }
  get defaultChecked() {
    return this.hasAttribute("checked");
  }
  set defaultChecked(v) {
    this.toggleAttribute("checked", !!v);
  }
  get indeterminate() {
    return !!this._indeterminate;
  }
  set indeterminate(v) {
    this._indeterminate = !!v;
  }
  get files() {
    return Object.assign([], { item: () => null });
  }
  set files(_) {}
  get valueAsNumber() {
    const n = parseFloat(this.value);
    return Number.isNaN(n) ? NaN : n;
  }
  set valueAsNumber(v) {
    this.value = String(v);
  }
  get valueAsDate() {
    const d = new Date(this.value);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  set valueAsDate(d) {
    this.value = d ? d.toISOString().slice(0, 10) : "";
  }
  get selectionStart() {
    return this.value.length;
  }
  set selectionStart(_) {}
  get selectionEnd() {
    return this.value.length;
  }
  set selectionEnd(_) {}
  get selectionDirection() {
    return "none";
  }
  setSelectionRange() {}
  setRangeText(text) {
    this.value = String(text);
  }
  select() {
    this.focus();
  }
  stepUp(n = 1) {
    this.value = String((parseFloat(this.value) || 0) + n * (parseFloat(this.step) || 1));
  }
  stepDown(n = 1) {
    this.stepUp(-n);
  }
  showPicker() {}
}
field(HTMLInputElement);
reflect(HTMLInputElement, ["placeholder", "min", "max", "step", "pattern", "accept", "autocomplete", "inputMode", "list", "dirName", "formAction", "formMethod", "formTarget", "formEnctype"]);
reflect(HTMLInputElement, ["src"], "url");
reflect(HTMLInputElement, ["readOnly", "required", "multiple", "formNoValidate"], "bool");
reflect(HTMLInputElement, ["maxLength", "minLength", "size"], "number");

export class HTMLTextAreaElement extends HTMLElement {
  get type() {
    return "textarea";
  }
  get value() {
    return E().value(this[ID]) ?? this.textContent;
  }
  set value(v) {
    E().set_attr(this[ID], "value", v == null ? "" : String(v));
    touch();
  }
  get defaultValue() {
    return this.textContent;
  }
  set defaultValue(v) {
    this.textContent = v;
  }
  get textLength() {
    return this.value.length;
  }
  get selectionStart() {
    return this.value.length;
  }
  set selectionStart(_) {}
  get selectionEnd() {
    return this.value.length;
  }
  set selectionEnd(_) {}
  setSelectionRange() {}
  setRangeText(text) {
    this.value = String(text);
  }
  select() {
    this.focus();
  }
}
field(HTMLTextAreaElement);
reflect(HTMLTextAreaElement, ["placeholder", "wrap", "autocomplete", "dirName"]);
reflect(HTMLTextAreaElement, ["readOnly", "required"], "bool");
reflect(HTMLTextAreaElement, ["rows", "cols", "maxLength", "minLength"], "number");

export class HTMLButtonElement extends HTMLElement {
  get type() {
    const t = (this.getAttribute("type") || "submit").toLowerCase();
    return t === "reset" || t === "button" ? t : "submit";
  }
  set type(v) {
    this.setAttribute("type", String(v));
  }
}
field(HTMLButtonElement);
reflect(HTMLButtonElement, ["value", "formAction", "formMethod", "formTarget", "formEnctype", "popoverTargetAction"]);
reflect(HTMLButtonElement, ["formNoValidate"], "bool");

export class HTMLOptionElement extends HTMLElement {
  constructor(text, value, defaultSelected, selected) {
    super();
    if (text !== undefined) this.textContent = String(text);
    if (value !== undefined) this.setAttribute("value", String(value));
    if (defaultSelected) this.setAttribute("selected", "");
    if (selected) this._selected = true;
  }
  get value() {
    return this.getAttribute("value") ?? this.text;
  }
  set value(v) {
    this.setAttribute("value", String(v));
  }
  get text() {
    return this.textContent.replace(/\s+/g, " ").trim();
  }
  set text(v) {
    this.textContent = v;
  }
  get label() {
    return this.getAttribute("label") ?? this.text;
  }
  set label(v) {
    this.setAttribute("label", String(v));
  }
  get selected() {
    if (this._selected !== undefined) return this._selected;
    if (this.hasAttribute("selected")) return true;
    const select = this.closest("select");
    if (select && !select.multiple) {
      const options = Array.from(select.querySelectorAll("option"));
      if (!options.some((o) => o._selected || o.hasAttribute("selected"))) return options[0] === this;
    }
    return false;
  }
  set selected(v) {
    const select = this.closest("select");
    if (v && select && !select.multiple) for (const o of select.options) o._selected = false;
    this._selected = !!v;
    // Blitz draws the option marked `selected`.
    if (select && !select.multiple) for (const o of select.options) E().remove_attr(o[ID], "selected");
    if (v) E().set_attr(this[ID], "selected", "");
    touch();
  }
  get defaultSelected() {
    return this.hasAttribute("selected");
  }
  set defaultSelected(v) {
    this.toggleAttribute("selected", !!v);
  }
  get index() {
    const select = this.closest("select");
    return select ? select.options.indexOf(this) : 0;
  }
  get form() {
    return this.closest("select")?.form ?? null;
  }
}
reflect(HTMLOptionElement, ["disabled"], "bool");

export class HTMLSelectElement extends HTMLElement {
  get type() {
    return this.multiple ? "select-multiple" : "select-one";
  }
  get options() {
    const options = Array.from(this.querySelectorAll("option"));
    Object.assign(options, {
      item: (i) => options[i] ?? null,
      namedItem: (n) => options.find((o) => o.id === n || o.getAttribute("name") === n) ?? null,
      add: (o, before) => this.add(o, before),
      remove: (i) => this.remove(i),
    });
    // A getter of its own (Object.assign would read it now, and an
    // option's `selected` reads the list).
    Object.defineProperty(options, "selectedIndex", {
      get: () => options.findIndex((o) => o.selected),
      set: (i) => (this.selectedIndex = i),
    });
    return options;
  }
  get length() {
    return this.options.length;
  }
  get selectedOptions() {
    return this.options.filter((o) => o.selected);
  }
  get selectedIndex() {
    return this.options.findIndex((o) => o.selected);
  }
  set selectedIndex(i) {
    const options = this.options;
    options.forEach((o, n) => (o.selected = n === Number(i)));
  }
  get value() {
    return this.selectedOptions[0]?.value ?? "";
  }
  set value(v) {
    const options = this.options;
    const at = options.findIndex((o) => o.value === String(v));
    options.forEach((o, n) => (o.selected = n === at));
  }
  item(i) {
    return this.options[i] ?? null;
  }
  namedItem(name) {
    return this.options.namedItem(name);
  }
  add(option, before) {
    const ref = typeof before === "number" ? this.options[before] : before;
    if (ref) ref.parentNode.insertBefore(option, ref);
    else this.appendChild(option);
  }
  remove(index) {
    if (index === undefined) return super.remove();
    this.options[index]?.remove();
  }
}
field(HTMLSelectElement);
reflect(HTMLSelectElement, ["multiple", "required"], "bool");
reflect(HTMLSelectElement, ["size"], "number");

export class HTMLOptGroupElement extends HTMLElement {}
reflect(HTMLOptGroupElement, ["label"]);
reflect(HTMLOptGroupElement, ["disabled"], "bool");

export class HTMLLabelElement extends HTMLElement {
  get htmlFor() {
    return this.getAttribute("for") ?? "";
  }
  set htmlFor(v) {
    this.setAttribute("for", String(v));
  }
  get control() {
    const id = this.htmlFor;
    if (id) return document.getElementById(id);
    return this.querySelector("input, select, textarea, button");
  }
  get form() {
    return this.control?.form ?? null;
  }
}

export class HTMLFieldSetElement extends HTMLElement {
  get elements() {
    return Array.from(this.querySelectorAll("input, select, textarea, button, fieldset, output, object"));
  }
  get type() {
    return "fieldset";
  }
}
field(HTMLFieldSetElement);

export class HTMLOutputElement extends HTMLElement {
  get value() {
    return this.textContent;
  }
  set value(v) {
    this.textContent = v;
  }
}
field(HTMLOutputElement);

const CONTROLS = "input, select, textarea, button, fieldset, output, object";

export class HTMLFormElement extends HTMLElement {
  get elements() {
    const own = Array.from(this.querySelectorAll(CONTROLS)).filter((e) => formOwner(e) === this);
    const id = this.id;
    if (id) for (const e of document.querySelectorAll(`[form="${id}"]`)) if (!own.includes(e)) own.push(e);
    const out = Object.assign(own, {
      item: (i) => own[i] ?? null,
      namedItem: (n) => own.find((e) => e.id === n || e.getAttribute("name") === n) ?? null,
    });
    for (const e of own) {
      const name = e.getAttribute("name") || e.id;
      if (name && !(name in out)) out[name] = e;
    }
    return out;
  }
  get length() {
    return this.elements.length;
  }
  get action() {
    const v = this.getAttribute("action");
    return v ? (resolveURL(v, documentBase()) ?? v) : S.url;
  }
  set action(v) {
    this.setAttribute("action", String(v));
  }
  get method() {
    return (this.getAttribute("method") || "get").toLowerCase() === "post" ? "post" : "get";
  }
  set method(v) {
    this.setAttribute("method", String(v));
  }
  get enctype() {
    return this.getAttribute("enctype") || "application/x-www-form-urlencoded";
  }
  set enctype(v) {
    this.setAttribute("enctype", String(v));
  }
  get encoding() {
    return this.enctype;
  }
  submit() {
    E().submit(this[ID], this[ID]);
    touch();
  }
  requestSubmit(submitter) {
    submitForm(this, submitter || null);
  }
  reset() {
    if (!dispatch(this, new Event("reset", { bubbles: true, cancelable: true }))) return;
    for (const e of this.elements) {
      if (e.localName === "input") {
        if (e.type === "checkbox" || e.type === "radio") e.checked = e.defaultChecked;
        else e.value = e.defaultValue;
      } else if (e.localName === "textarea") e.value = e.defaultValue;
    }
  }
  checkValidity() {
    return true;
  }
  reportValidity() {
    return true;
  }
}
reflect(HTMLFormElement, ["target", "acceptCharset", "autocomplete", "rel"]);
reflect(HTMLFormElement, ["noValidate"], "bool");

/** Fires `submit`; when nobody cancels it, sends the form (Blitz collects
 *  the fields as they are now). */
export function submitForm(form, submitter) {
  const event = new SubmitEvent("submit", { bubbles: true, cancelable: true, submitter });
  if (!dispatch(form, event)) return false;
  E().submit(form[ID], submitter ? submitter[ID] : form[ID]);
  touch();
  return true;
}

/** A form's fields as `[name, value]` pairs (`new FormData(form)`). */
export function formEntries(form, submitter) {
  const out = [];
  for (const e of form.elements) {
    const name = e.getAttribute("name");
    if (!name || e.disabled || e.closest("datalist")) continue;
    const tag = e.localName;
    if (tag === "input") {
      const type = e.type;
      if (type === "checkbox" || type === "radio") {
        if (e.checked) out.push([name, e.value]);
      } else if (type === "submit" || type === "image" || type === "button" || type === "reset") {
        if (e === submitter) out.push([name, e.value]);
      } else if (type !== "file") out.push([name, e.value]);
    } else if (tag === "button") {
      if (e === submitter && e.type === "submit") out.push([name, e.value]);
    } else if (tag === "select") {
      for (const o of e.selectedOptions) out.push([name, o.value]);
    } else if (tag === "textarea") out.push([name, e.value]);
  }
  return out;
}

// ------------------------------------------------------------------ scripts, styles, links

export class HTMLScriptElement extends HTMLElement {
  get src() {
    const v = this.getAttribute("src");
    return v === null ? "" : (resolveURL(v, documentBase()) ?? v);
  }
  set src(v) {
    this.setAttribute("src", String(v));
  }
  get text() {
    return this.textContent;
  }
  set text(v) {
    this.textContent = v;
  }
  get async() {
    return this._forceAsync !== undefined && !this.hasAttribute("async") ? this._forceAsync : this.hasAttribute("async");
  }
  set async(v) {
    this._forceAsync = false;
    this.toggleAttribute("async", !!v);
  }
  static supports(type) {
    return type === "classic" || type === "module" || type === "importmap";
  }
}
reflect(HTMLScriptElement, ["type", "crossOrigin", "integrity", "charset", "referrerPolicy", "nonce", "fetchPriority"]);
reflect(HTMLScriptElement, ["defer", "noModule"], "bool");

export class HTMLLinkElement extends HTMLElement {
  get href() {
    const v = this.getAttribute("href");
    return v === null ? "" : (resolveURL(v, documentBase()) ?? v);
  }
  set href(v) {
    this.setAttribute("href", String(v));
  }
  get relList() {
    const rel = this.rel.toLowerCase().split(/\s+/).filter(Boolean);
    return Object.assign(rel, { contains: (t) => rel.includes(t), supports: (t) => ["stylesheet", "preload", "modulepreload", "icon", "prefetch", "preconnect", "dns-prefetch"].includes(t) });
  }
  get sheet() {
    return /\bstylesheet\b/i.test(this.rel) ? sheetOf(this) : null;
  }
}
reflect(HTMLLinkElement, ["rel", "as", "media", "type", "crossOrigin", "integrity", "hreflang", "sizes", "referrerPolicy", "fetchPriority", "imageSrcset", "imageSizes"]);
reflect(HTMLLinkElement, ["disabled"], "bool");

export class HTMLStyleElement extends HTMLElement {
  get sheet() {
    return this.isConnected ? sheetOf(this) : null;
  }
}
reflect(HTMLStyleElement, ["media", "type", "nonce"]);
reflect(HTMLStyleElement, ["disabled"], "bool");

// ------------------------------------------------------------------ CSSOM

const SHEETS = new WeakMap();
export function sheetOf(owner) {
  let sheet = SHEETS.get(owner);
  if (!sheet) {
    sheet = Object.create(CSSStyleSheet.prototype);
    sheet._owner = owner;
    SHEETS.set(owner, sheet);
  }
  return E().sheet_exists(owner[ID]) ? sheet : sheet._constructed ? sheet : null;
}

function cssomError(error) {
  const name = typeof error === "string" ? error : "SyntaxError";
  return domException(`Failed to change the style sheet (${name}).`, name);
}

function ruleList(owner, path) {
  const count = E().sheet_rule_count(owner[ID], Uint32Array.from(path));
  const out = [];
  for (let i = 0; i < Math.max(0, count); i++) out.push(new CSSRule(owner, path.concat(i)));
  return Object.assign(out, { item: (i) => out[i] ?? null });
}

export class CSSStyleSheet {
  constructor() {
    // A constructed sheet lives in a `<style>` of its own once adopted.
    const style = document.createElement("style");
    this._owner = style;
    this._constructed = true;
    SHEETS.set(style, this);
  }
  _adopt() {
    if (!this._owner.isConnected) (document.head || document.documentElement).appendChild(this._owner);
  }
  get ownerNode() {
    return this._constructed ? null : this._owner;
  }
  get cssRules() {
    return ruleList(this._owner, []);
  }
  get rules() {
    return this.cssRules;
  }
  get href() {
    return this._owner.localName === "link" ? this._owner.href : null;
  }
  get media() {
    const m = this._owner.getAttribute("media") || "";
    return Object.assign(m ? [m] : [], { mediaText: m });
  }
  get title() {
    return this._owner.getAttribute("title");
  }
  get type() {
    return "text/css";
  }
  get disabled() {
    return !!this._disabled;
  }
  set disabled(v) {
    this._disabled = !!v;
    E().sheet_disable(this._owner[ID], !!v);
    touch();
  }
  get ownerRule() {
    return null;
  }
  get parentStyleSheet() {
    return null;
  }
  insertRule(rule, index = 0) {
    if (this._constructed) this._adopt();
    try {
      const at = E().sheet_insert(this._owner[ID], new Uint32Array(0), String(rule), index >>> 0);
      touch();
      return at;
    } catch (error) {
      throw cssomError(error);
    }
  }
  deleteRule(index) {
    try {
      E().sheet_delete(this._owner[ID], new Uint32Array(0), index >>> 0);
      touch();
    } catch (error) {
      throw cssomError(error);
    }
  }
  addRule(selector, style, index) {
    this.insertRule(`${selector} { ${style} }`, index === undefined ? this.cssRules.length : index);
    return -1;
  }
  removeRule(index) {
    this.deleteRule(index || 0);
  }
  replaceSync(text) {
    this._owner.textContent = String(text);
  }
  replace(text) {
    this.replaceSync(text);
    return Promise.resolve(this);
  }
}

export class CSSRule {
  constructor(owner, path) {
    this._owner = owner;
    this._path = path;
  }
  _info() {
    return E().sheet_rule(this._owner[ID], Uint32Array.from(this._path)) || { interface: "CSSRule", type: 0, cssText: "", hasRules: false, hasStyle: false, attrs: [] };
  }
  get cssText() {
    return this._info().cssText;
  }
  get type() {
    return this._info().type;
  }
  get selectorText() {
    return this._info().attrs.find((a) => a[0] === "selectorText")?.[1] ?? "";
  }
  get name() {
    return this._info().attrs.find((a) => a[0] === "name")?.[1] ?? "";
  }
  get conditionText() {
    return this._info().attrs.find((a) => a[0] === "conditionText")?.[1] ?? "";
  }
  get media() {
    const text = this._info().attrs.find((a) => a[0] === "media" || a[0] === "conditionText")?.[1] ?? "";
    return { mediaText: text, length: text ? 1 : 0 };
  }
  get keyText() {
    return this._info().attrs.find((a) => a[0] === "keyText")?.[1] ?? "";
  }
  get parentStyleSheet() {
    return sheetOf(this._owner);
  }
  get parentRule() {
    return this._path.length > 1 ? new CSSRule(this._owner, this._path.slice(0, -1)) : null;
  }
  get cssRules() {
    return this._info().hasRules ? ruleList(this._owner, this._path) : undefined;
  }
  insertRule(rule, index = 0) {
    try {
      const at = E().sheet_insert(this._owner[ID], Uint32Array.from(this._path), String(rule), index >>> 0);
      touch();
      return at;
    } catch (error) {
      throw cssomError(error);
    }
  }
  deleteRule(index) {
    try {
      E().sheet_delete(this._owner[ID], Uint32Array.from(this._path), index >>> 0);
      touch();
    } catch (error) {
      throw cssomError(error);
    }
  }
  appendRule(rule) {
    this.insertRule(rule, this.cssRules?.length ?? 0);
  }
  get style() {
    if (!this._info().hasStyle) return undefined;
    const owner = this._owner;
    const path = Uint32Array.from(this._path);
    const methods = {
      getPropertyValue: (n) => E().sheet_style_get(owner[ID], path, String(n)),
      setProperty: (n, v, p) => {
        E().sheet_style_set(owner[ID], path, String(n), v == null ? "" : String(v), String(p || "") === "important");
        touch();
      },
      removeProperty: (n) => {
        const old = E().sheet_style_get(owner[ID], path, String(n));
        E().sheet_style_set(owner[ID], path, String(n), "", false);
        touch();
        return old;
      },
      getPropertyPriority: () => "",
    };
    return new Proxy(
      {},
      {
        get(_t, prop) {
          if (typeof prop !== "string") return undefined;
          if (prop in methods) return methods[prop];
          if (prop === "cssText") return E().sheet_style_text(owner[ID], path);
          return E().sheet_style_get(owner[ID], path, prop.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`));
        },
        set(_t, prop, value) {
          if (typeof prop === "string") {
            E().sheet_style_set(owner[ID], path, prop.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`), value == null ? "" : String(value), false);
            touch();
          }
          return true;
        },
      },
    );
  }
}
for (const [name, value] of Object.entries({ STYLE_RULE: 1, CHARSET_RULE: 2, IMPORT_RULE: 3, MEDIA_RULE: 4, FONT_FACE_RULE: 5, PAGE_RULE: 6, KEYFRAMES_RULE: 7, KEYFRAME_RULE: 8, NAMESPACE_RULE: 10, SUPPORTS_RULE: 12 })) {
  Object.defineProperty(CSSRule, name, { value });
}

/** `document.styleSheets`: the sheets of the page's `<style>` and
 *  `<link rel=stylesheet>`, in order. */
export function documentSheets() {
  const out = [];
  for (const owner of document.querySelectorAll("style, link[rel~='stylesheet' i]")) {
    const sheet = sheetOf(owner);
    if (sheet) out.push(sheet);
  }
  return Object.assign(out, { item: (i) => out[i] ?? null });
}

// ------------------------------------------------------------------ the rest

export class HTMLTemplateElement extends HTMLElement {
  get content() {
    const id = E().template_content(this[ID]);
    if (id < 0) return document.createDocumentFragment();
    return wrappers_get(id) || make(DocumentFragment, id);
  }
  get innerHTML() {
    return E().inner_html(this.content[ID]);
  }
  set innerHTML(html) {
    const content = this.content;
    for (const child of content.childNodes) content.removeChild(child);
    E().set_inner_html(content[ID], String(html));
    touch();
  }
}
const wrappers_get = (id) => wrappers.get(id);

export class HTMLIFrameElement extends HTMLElement {
  get contentWindow() {
    return null;
  }
  get contentDocument() {
    return null;
  }
}
reflect(HTMLIFrameElement, ["src"], "url");
reflect(HTMLIFrameElement, ["srcdoc", "name", "allow", "referrerPolicy", "loading", "sandbox", "width", "height"]);

export class HTMLCanvasElement extends HTMLElement {
  getContext() {
    return null;
  }
  toDataURL() {
    return "data:,";
  }
  toBlob(callback) {
    setTimeout(() => callback(null), 0);
  }
  transferControlToOffscreen() {
    throw domException("Canvas drawing is unavailable in RAST Web.", "NotSupportedError");
  }
  captureStream() {
    return null;
  }
  get width() {
    return Number(this.getAttribute("width")) || 300;
  }
  set width(v) {
    this.setAttribute("width", String(v));
  }
  get height() {
    return Number(this.getAttribute("height")) || 150;
  }
  set height(v) {
    this.setAttribute("height", String(v));
  }
}

export class HTMLMediaElement extends HTMLElement {
  play() {
    return Promise.reject(domException("Playing media is unavailable in RAST Web.", "NotSupportedError"));
  }
  pause() {}
  load() {}
  canPlayType() {
    return "";
  }
  addTextTrack() {
    return { addCue() {}, removeCue() {}, mode: "disabled" };
  }
  get paused() {
    return true;
  }
  get ended() {
    return false;
  }
  get currentTime() {
    return 0;
  }
  set currentTime(_) {}
  get duration() {
    return NaN;
  }
  get readyState() {
    return 0;
  }
  get networkState() {
    return 0;
  }
  get volume() {
    return 1;
  }
  set volume(_) {}
  get muted() {
    return this.hasAttribute("muted");
  }
  set muted(v) {
    this.toggleAttribute("muted", !!v);
  }
  get playbackRate() {
    return 1;
  }
  set playbackRate(_) {}
  get buffered() {
    return { length: 0, start: () => 0, end: () => 0 };
  }
  get textTracks() {
    return [];
  }
  get currentSrc() {
    return this.src;
  }
}
reflect(HTMLMediaElement, ["src"], "url");
reflect(HTMLMediaElement, ["preload", "crossOrigin"]);
reflect(HTMLMediaElement, ["autoplay", "loop", "controls", "playsInline"], "bool");
export class HTMLVideoElement extends HTMLMediaElement {
  get videoWidth() {
    return 0;
  }
  get videoHeight() {
    return 0;
  }
  requestPictureInPicture() {
    return Promise.reject(domException("Unavailable.", "NotSupportedError"));
  }
}
reflect(HTMLVideoElement, ["poster"], "url");
export class HTMLAudioElement extends HTMLMediaElement {}

export class HTMLDialogElement extends HTMLElement {
  get open() {
    return this.hasAttribute("open");
  }
  set open(v) {
    this.toggleAttribute("open", !!v);
  }
  get returnValue() {
    return this._returnValue ?? "";
  }
  set returnValue(v) {
    this._returnValue = String(v);
  }
  show() {
    this.setAttribute("open", "");
  }
  showModal() {
    this.setAttribute("open", "");
  }
  close(value) {
    if (!this.open) return;
    if (value !== undefined) this.returnValue = value;
    this.removeAttribute("open");
    dispatch(this, new Event("close"));
  }
  requestClose(value) {
    if (dispatch(this, new Event("cancel", { cancelable: true }))) this.close(value);
  }
}

export class HTMLDetailsElement extends HTMLElement {
  get open() {
    return this.hasAttribute("open");
  }
  set open(v) {
    this.toggleAttribute("open", !!v);
    dispatch(this, new Event("toggle"));
  }
}

export class HTMLMetaElement extends HTMLElement {}
reflect(HTMLMetaElement, ["name", "content", "httpEquiv", "charset", "media"]);
export class HTMLBaseElement extends HTMLElement {}
reflect(HTMLBaseElement, ["href"], "url");
reflect(HTMLBaseElement, ["target"]);
export class HTMLTitleElement extends HTMLElement {
  get text() {
    return this.textContent;
  }
  set text(v) {
    this.textContent = v;
  }
}
export class HTMLObjectElement extends HTMLElement {}
export class HTMLEmbedElement extends HTMLElement {}
export class HTMLSlotElement extends HTMLElement {
  assignedNodes() {
    return [];
  }
  assignedElements() {
    return [];
  }
  assign() {}
}
export class HTMLTableElement extends HTMLElement {
  get rows() {
    return Array.from(this.querySelectorAll("tr"));
  }
  get tBodies() {
    return Array.from(this.children).filter((c) => c.localName === "tbody");
  }
  get tHead() {
    return this.querySelector("thead");
  }
  get tFoot() {
    return this.querySelector("tfoot");
  }
  get caption() {
    return this.querySelector("caption");
  }
}
export class HTMLTableRowElement extends HTMLElement {
  get cells() {
    return Array.from(this.children).filter((c) => c.localName === "td" || c.localName === "th");
  }
  get rowIndex() {
    const table = this.closest("table");
    return table ? table.rows.indexOf(this) : -1;
  }
}
export class HTMLTableCellElement extends HTMLElement {
  get cellIndex() {
    const row = this.parentElement;
    return row && row.cells ? row.cells.indexOf(this) : -1;
  }
}
reflect(HTMLTableCellElement, ["colSpan", "rowSpan"], "number");
export class HTMLTableSectionElement extends HTMLElement {
  get rows() {
    return Array.from(this.children).filter((c) => c.localName === "tr");
  }
}

const SIMPLE = {
  HTMLDivElement: ["div"],
  HTMLSpanElement: ["span"],
  HTMLParagraphElement: ["p"],
  HTMLHeadingElement: ["h1", "h2", "h3", "h4", "h5", "h6"],
  HTMLUListElement: ["ul"],
  HTMLOListElement: ["ol"],
  HTMLLIElement: ["li"],
  HTMLDListElement: ["dl"],
  HTMLPreElement: ["pre", "listing", "xmp"],
  HTMLQuoteElement: ["blockquote", "q"],
  HTMLHRElement: ["hr"],
  HTMLBRElement: ["br"],
  HTMLBodyElement: ["body"],
  HTMLHeadElement: ["head"],
  HTMLHtmlElement: ["html"],
  HTMLModElement: ["ins", "del"],
  HTMLLegendElement: ["legend"],
  HTMLDataListElement: ["datalist"],
  HTMLProgressElement: ["progress"],
  HTMLMeterElement: ["meter"],
  HTMLTimeElement: ["time"],
  HTMLDataElement: ["data"],
  HTMLMapElement: ["map"],
  HTMLMenuElement: ["menu"],
  HTMLTableCaptionElement: ["caption"],
  HTMLTableColElement: ["col", "colgroup"],
  HTMLTrackElement: ["track"],
  HTMLFrameSetElement: ["frameset"],
  HTMLUnknownElement: [],
};
export const SIMPLE_CLASSES = {};
for (const [name, tags] of Object.entries(SIMPLE)) {
  const Class = { [name]: class extends HTMLElement {} }[name];
  SIMPLE_CLASSES[name] = Class;
  for (const tag of tags) TAG_CLASSES.set(tag, Class);
}

const TAGS = {
  a: HTMLAnchorElement,
  area: HTMLAreaElement,
  img: HTMLImageElement,
  picture: HTMLPictureElement,
  source: HTMLSourceElement,
  input: HTMLInputElement,
  textarea: HTMLTextAreaElement,
  button: HTMLButtonElement,
  select: HTMLSelectElement,
  option: HTMLOptionElement,
  optgroup: HTMLOptGroupElement,
  label: HTMLLabelElement,
  fieldset: HTMLFieldSetElement,
  output: HTMLOutputElement,
  form: HTMLFormElement,
  script: HTMLScriptElement,
  link: HTMLLinkElement,
  style: HTMLStyleElement,
  template: HTMLTemplateElement,
  iframe: HTMLIFrameElement,
  canvas: HTMLCanvasElement,
  video: HTMLVideoElement,
  audio: HTMLAudioElement,
  dialog: HTMLDialogElement,
  details: HTMLDetailsElement,
  meta: HTMLMetaElement,
  base: HTMLBaseElement,
  title: HTMLTitleElement,
  object: HTMLObjectElement,
  embed: HTMLEmbedElement,
  slot: HTMLSlotElement,
  table: HTMLTableElement,
  tr: HTMLTableRowElement,
  td: HTMLTableCellElement,
  th: HTMLTableCellElement,
  thead: HTMLTableSectionElement,
  tbody: HTMLTableSectionElement,
  tfoot: HTMLTableSectionElement,
};
for (const [tag, Class] of Object.entries(TAGS)) TAG_CLASSES.set(tag, Class);

// ------------------------------------------------------------------ what a click does

let navigateHook = () => {};
/** Set by window.js: opens a page (a link a script clicked). */
export function onLinkNavigate(fn) {
  navigateHook = fn;
}

/** A click nobody cancelled, from a script (`element.click()`): follow
 *  the link, tick the box, send the form, pass a label's click on. */
onActivate((element) => {
  const target = element.closest("a[href], area[href], button, input, label, summary");
  if (!target) return;
  const tag = target.localName;
  if (tag === "a" || tag === "area") {
    const href = target.getAttribute("href");
    if (/^\s*javascript:/i.test(href)) {
      runJavascriptURL(href);
      return;
    }
    navigateHook(target.href, { target: target.getAttribute("target"), download: target.hasAttribute("download") });
  } else if (tag === "input" && (target.type === "checkbox" || target.type === "radio")) {
    if (target.disabled) return;
    if (target.type === "radio" && target.checked) return;
    target.checked = !target.checked;
    fieldChanged(target);
  } else if ((tag === "button" || (tag === "input" && (target.type === "submit" || target.type === "image"))) && !target.disabled) {
    const form = target.form;
    if (!form) return;
    if (tag === "button" && target.type === "reset") form.reset();
    else if (target.type === "submit" || target.type === "image") submitForm(form, target);
  } else if (tag === "input" && target.type === "reset") {
    target.form?.reset();
  } else if (tag === "label") {
    const control = target.control;
    if (control && control !== element && !control.contains(element)) control.click();
  } else if (tag === "summary") {
    const details = target.parentElement;
    if (details && details.localName === "details") details.open = !details.open;
  }
});

/** `input` and `change` for a field the person (or a click) changed. */
export function fieldChanged(field) {
  dispatch(field, new InputEvent("input", { bubbles: true, composed: true }), true);
  dispatch(field, new Event("change", { bubbles: true }), true);
}

/** `<a href="javascript:…">`: the page's code after the colon. */
export function runJavascriptURL(href) {
  let code = String(href).replace(/^\s*javascript:/i, "");
  try {
    code = decodeURIComponent(code);
  } catch {}
  try {
    (0, eval)(code);
  } catch (error) {
    console.error(error);
  }
}

/** `new FormData(form)` reads the form's fields. */
export class FormData extends native.FormData {
  constructor(form, submitter) {
    super();
    if (form) {
      if (!(form instanceof HTMLFormElement)) throw new TypeError("Failed to construct 'FormData': parameter 1 is not of type 'HTMLFormElement'.");
      for (const [name, value] of formEntries(form, submitter)) this.append(name, value);
    }
  }
}

