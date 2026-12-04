// The page's DOM: one JavaScript object per Blitz node, made when a script
// first reaches the node (`wrap`). Every read and change goes to Blitz, so
// there is one tree, the one Blitz lays out and paints.

import { S, baseURL, domException, report, resolveURL, touch } from "./shared.js";
import {
  EventTarget,
  FocusEvent,
  HANDLERS,
  HANDLER_TYPES,
  MouseEvent,
  defineHandlers,
  dispatch,
  onAttributeHandler,
  onEventParent,
  setHandler,
} from "./events.js";

export const ID = Symbol("id");
/** Wrappers by node id. */
export const wrappers = new Map();
let internal = null;
let upgrading = null;

export const NS_HTML = "http://www.w3.org/1999/xhtml";
export const NS_SVG = "http://www.w3.org/2000/svg";
export const NS_MATHML = "http://www.w3.org/1998/Math/MathML";
const NS_BY_ID = [NS_HTML, NS_SVG, NS_MATHML];

/** Element classes by local name (filled by elements.js). */
export const TAG_CLASSES = new Map();
/** Hooks other parts set: custom elements, scripts, mutation records. */
export const hooks = {
  /** The custom element class for a name, if defined. */
  defined: () => null,
  /** A node was put into the document (scripts run, custom elements wake). */
  inserted: () => {},
  /** A node left the document. */
  removed: () => {},
  /** Mutation observers want this record. */
  record: null,
  /** A custom element class constructed directly (`new MyElement()`). */
  construct: () => {
    throw new TypeError("Illegal constructor");
  },
  attributeChanged: () => {},
};

const E = () => S.E;

// ------------------------------------------------------------------ wrappers

/** The page's object for node `id` (-1: null). */
export function wrap(id) {
  if (id === undefined || id === null || id < 0) return null;
  const known = wrappers.get(id);
  if (known) return known;
  const type = E().node_type(id);
  if (type === 1) {
    const ns = E().namespace(id);
    const name = E().local_name(id);
    const Custom = ns === 0 ? hooks.defined(name) : null;
    if (Custom) {
      try {
        internal = id;
        const element = new Custom();
        return element;
      } catch (error) {
        internal = null;
        wrappers.delete(id);
        report(error);
      }
    }
    return make(elementClass(ns, name), id);
  }
  if (type === 3) return make(Text, id);
  if (type === 8) return make(Comment, id);
  if (type === 9) return make(DocumentFragment, id);
  return null;
}

export function make(Class, id) {
  internal = id;
  try {
    return new Class();
  } finally {
    internal = null;
  }
}

/** Upgrades an element already in use to a custom element class. */
export function upgrade(element, Class) {
  Object.setPrototypeOf(element, Class.prototype);
  upgrading = element;
  try {
    new Class();
  } finally {
    upgrading = null;
  }
}

function elementClass(ns, name) {
  if (ns === 1) return name === "svg" ? SVGSVGElement : SVGElement;
  if (ns === 2) return Element;
  return TAG_CLASSES.get(name) || HTMLElement;
}

export function idOf(node, what = "parameter 1") {
  if (node == null || typeof node !== "object" || node[ID] === undefined) {
    throw new TypeError(`Failed to execute: ${what} is not of type 'Node'.`);
  }
  return node[ID];
}

const list = (ids) => Array.from(ids, (id) => wrap(id)).filter(Boolean);

/** Shadow roots made so far: until the first, nothing needs hiding. */
let shadowRoots = 0;
const isShadowBox = (node) => node instanceof ShadowRootLike;
/** Children as the page sees them: a host's shadow box is left out. */
const visibleChildren = (node) => {
  const nodes = list(E().children(node[ID]));
  return shadowRoots && node[SHADOW_HOST] ? nodes.filter((n) => !isShadowBox(n)) : nodes;
};
/** Whether `node`, found under `root`, sits inside a shadow tree below it
 *  (outside queries stop at shadow roots, as in browsers). */
function hiddenFrom(root, node) {
  for (let at = node; at && at !== root; ) {
    if (isShadowBox(at)) return true;
    const p = E().parent(at[ID]);
    at = p < 0 ? null : wrap(p);
  }
  return false;
}
const queried = (root, nodes) => (shadowRoots ? nodes.filter((n) => !hiddenFrom(root, n)) : nodes);

// ------------------------------------------------------------------ collections

/** A static list (`NodeList`) with `item()` and the array methods. */
export class NodeList extends Array {
  item(index) {
    return this[index] ?? null;
  }
  static from(items) {
    const out = new NodeList();
    for (const item of items) out.push(item);
    return out;
  }
}
/** `HTMLCollection`: a list with `namedItem()`. */
export class HTMLCollection extends NodeList {
  namedItem(name) {
    return this.find((e) => e.id === name || e.getAttribute("name") === name) ?? null;
  }
}
const nodeList = (items) => NodeList.from(items);
const collection = (items) => HTMLCollection.from(items);

// ------------------------------------------------------------------ Node

export class Node extends EventTarget {
  constructor() {
    if (upgrading) {
      const element = upgrading;
      upgrading = null;
      return element;
    }
    super();
    let id = internal;
    internal = null;
    if (id === null) id = hooks.construct(new.target);
    this[ID] = id;
    wrappers.set(id, this);
  }

  get nodeType() {
    return 0;
  }
  get nodeName() {
    return "";
  }
  get ownerDocument() {
    return document;
  }
  get baseURI() {
    return baseURL();
  }
  get parentNode() {
    const p = E().parent(this[ID]);
    return p < 0 ? null : wrap(p);
  }
  get parentElement() {
    const p = this.parentNode;
    return p && p.nodeType === 1 ? p : null;
  }
  get childNodes() {
    return nodeList(visibleChildren(this));
  }
  get firstChild() {
    const first = wrap(E().first_child(this[ID]));
    return first && isShadowBox(first) ? first.nextSibling : first;
  }
  get lastChild() {
    const last = wrap(E().last_child(this[ID]));
    return last && isShadowBox(last) ? null : last;
  }
  get nextSibling() {
    if (E().parent(this[ID]) < 0 || isShadowBox(this)) return null;
    return wrap(E().sibling(this[ID], 1));
  }
  get previousSibling() {
    if (E().parent(this[ID]) < 0 || isShadowBox(this)) return null;
    const before = wrap(E().sibling(this[ID], -1));
    return before && isShadowBox(before) ? null : before;
  }
  get isConnected() {
    return E().connected(this[ID]);
  }
  hasChildNodes() {
    return E().first_child(this[ID]) >= 0;
  }
  getRootNode() {
    let node = this;
    for (let p = node.parentNode; p; p = p.parentNode) node = p;
    return node;
  }
  contains(other) {
    if (other == null) return false;
    const target = idOf(other);
    for (let at = target; at >= 0; at = E().parent(at)) if (at === this[ID]) return true;
    return false;
  }
  get nodeValue() {
    return null;
  }
  set nodeValue(_) {}
  get textContent() {
    return E().text(this[ID]);
  }
  set textContent(value) {
    replaceAllWithText(this, value == null ? "" : String(value));
  }
  appendChild(node) {
    return insert(this, node, null);
  }
  insertBefore(node, child) {
    return insert(this, node, child ?? null);
  }
  removeChild(child) {
    if (!child || child.parentNode !== this) throw domException("The node to be removed is not a child of this node.", "NotFoundError");
    remove(child);
    return child;
  }
  replaceChild(node, child) {
    if (!child || child.parentNode !== this) throw domException("The node to be replaced is not a child of this node.", "NotFoundError");
    if (node === child) return child;
    const next = child.nextSibling === node ? node.nextSibling : child.nextSibling;
    remove(child);
    insert(this, node, next);
    return child;
  }
  cloneNode(deep = false) {
    if (this instanceof DocumentFragment) {
      const copy = document.createDocumentFragment();
      if (deep) for (const child of this.childNodes) copy.appendChild(child.cloneNode(true));
      return copy;
    }
    const id = E().clone_node(this[ID], !!deep);
    const copy = wrap(id);
    if (copy && this.nodeType === 1 && this.localName === "template" && deep) {
      // A template's contents travel with it.
      const contents = this.content;
      const target = copy.content;
      for (const child of contents.childNodes) target.appendChild(child.cloneNode(true));
    }
    return copy;
  }
  isSameNode(other) {
    return this === other;
  }
  isEqualNode(other) {
    if (!other || other.nodeType !== this.nodeType) return false;
    if (this.nodeType === 1) return this.outerHTML === other.outerHTML;
    return this.textContent === other.textContent;
  }
  compareDocumentPosition(other) {
    if (other === this) return 0;
    const chain = (node) => {
      const out = [];
      for (let n = node; n; n = n.parentNode) out.unshift(n);
      return out;
    };
    const a = chain(this);
    const b = chain(other);
    if (a[0] !== b[0]) return 1 | 32 | (this[ID] < other[ID] ? 4 : 2);
    let i = 0;
    while (i < a.length && i < b.length && a[i] === b[i]) i++;
    if (i === a.length) return 16 | 4; // other is inside this
    if (i === b.length) return 8 | 2; // this is inside other
    const siblings = a[i - 1].childNodes;
    return siblings.indexOf(b[i]) > siblings.indexOf(a[i]) ? 4 : 2;
  }
  normalize() {}
  lookupNamespaceURI() {
    return null;
  }
  lookupPrefix() {
    return null;
  }
  isDefaultNamespace(ns) {
    return ns === NS_HTML;
  }
}
const NODE_TYPES = {
  ELEMENT_NODE: 1,
  ATTRIBUTE_NODE: 2,
  TEXT_NODE: 3,
  CDATA_SECTION_NODE: 4,
  PROCESSING_INSTRUCTION_NODE: 7,
  COMMENT_NODE: 8,
  DOCUMENT_NODE: 9,
  DOCUMENT_TYPE_NODE: 10,
  DOCUMENT_FRAGMENT_NODE: 11,
  DOCUMENT_POSITION_DISCONNECTED: 1,
  DOCUMENT_POSITION_PRECEDING: 2,
  DOCUMENT_POSITION_FOLLOWING: 4,
  DOCUMENT_POSITION_CONTAINS: 8,
  DOCUMENT_POSITION_CONTAINED_BY: 16,
  DOCUMENT_POSITION_IMPLEMENTATION_SPECIFIC: 32,
};
for (const [name, value] of Object.entries(NODE_TYPES)) {
  Object.defineProperty(Node, name, { value });
  Object.defineProperty(Node.prototype, name, { value });
}

// ------------------------------------------------------------------ tree changes

function insert(parent, node, child) {
  idOf(node);
  const pid = parent[ID];
  if (child !== null && child.parentNode !== parent) {
    throw domException("The node before which the new node is to be inserted is not a child of this node.", "NotFoundError");
  }
  if (node instanceof Document) throw domException("Nodes of type '#document' may not be inserted inside nodes of type '#document'.", "HierarchyRequestError");
  if (node instanceof DocumentFragment && !(node instanceof ShadowRootLike)) {
    const kids = list(E().children(node[ID]));
    for (const kid of kids) placeOne(pid, kid, child);
    if (kids.length) {
      hooks.record?.("childList", parent, { added: kids, next: child });
      afterInsert(parent, kids);
    }
    touch();
    return node;
  }
  if (node.contains(parent)) throw domException("The new child element contains the parent.", "HierarchyRequestError");
  if (child === node) child = node.nextSibling;
  const old = node.parentNode;
  if (old) {
    hooks.record?.("childList", old, { removed: [node], previous: node.previousSibling, next: node.nextSibling });
    if (node.isConnected) hooks.removed(node);
  }
  placeOne(pid, node, child);
  hooks.record?.("childList", parent, { added: [node], next: child });
  afterInsert(parent, [node]);
  touch();
  return node;
}

function placeOne(pid, node, child) {
  if (child) E().insert_before(pid, node[ID], child[ID]);
  else E().append(pid, node[ID]);
}

function afterInsert(parent, nodes) {
  if (!E().connected(parent[ID])) return;
  for (const node of nodes) hooks.inserted(node);
}

function remove(node) {
  const parent = node.parentNode;
  if (!parent) return;
  const connected = node.isConnected;
  hooks.record?.("childList", parent, { removed: [node], previous: node.previousSibling, next: node.nextSibling });
  E().detach(node[ID]);
  if (connected) hooks.removed(node);
  touch();
}

function replaceAllWithText(node, text) {
  const id = node[ID];
  const old = hooks.record || node.isConnected ? node.childNodes : null;
  if (old && node.isConnected) for (const child of old) hooks.removed(child);
  for (const child of E().children(id)) E().detach(child);
  let added = [];
  if (text !== "") {
    const t = E().create_text(text);
    E().append(id, t);
    added = [wrap(t)];
  }
  if (old && (old.length || added.length)) hooks.record?.("childList", node, { removed: old, added });
  touch();
}

/** Strings become text nodes (`append("a", el)`). */
function nodesFrom(items) {
  return items.map((item) => (item instanceof Node ? item : document.createTextNode(String(item))));
}
function fragmentOf(items) {
  const nodes = nodesFrom(items);
  if (nodes.length === 1) return nodes[0];
  const fragment = document.createDocumentFragment();
  for (const n of nodes) fragment.appendChild(n);
  return fragment;
}

// ------------------------------------------------------------------ mixins

const parentNodeMixin = {
  get children() {
    return collection(visibleChildren(this).filter((n) => n.nodeType === 1));
  },
  get childElementCount() {
    return this.children.length;
  },
  get firstElementChild() {
    for (let n = this.firstChild; n; n = n.nextSibling) if (n.nodeType === 1) return n;
    return null;
  },
  get lastElementChild() {
    for (let n = this.lastChild; n; n = n.previousSibling) if (n.nodeType === 1) return n;
    return null;
  },
  append(...items) {
    this.appendChild(fragmentOf(items));
  },
  prepend(...items) {
    this.insertBefore(fragmentOf(items), this.firstChild);
  },
  replaceChildren(...items) {
    const fragment = fragmentOf(items);
    for (const child of this.childNodes) this.removeChild(child);
    this.appendChild(fragment);
  },
  querySelector(selector) {
    if (shadowRoots) return this.querySelectorAll(selector)[0] ?? null;
    return wrap(E().query(this instanceof Document ? -1 : this[ID], String(selector)));
  },
  querySelectorAll(selector) {
    return nodeList(queried(this, list(E().query_all(this instanceof Document ? -1 : this[ID], String(selector)))));
  },
  getElementsByTagName(name) {
    const selector = name === "*" ? "*" : String(name).replace(/[^\w-]/g, "");
    return collection(selector ? this.querySelectorAll(selector) : []);
  },
  getElementsByTagNameNS(_ns, name) {
    return this.getElementsByTagName(name);
  },
  getElementsByClassName(names) {
    const classes = String(names).trim().split(/\s+/).filter(Boolean);
    if (!classes.length) return collection([]);
    return collection(this.querySelectorAll(classes.map((c) => `.${cssEscape(c)}`).join("")));
  },
};

const childNodeMixin = {
  get nextElementSibling() {
    for (let n = this.nextSibling; n; n = n.nextSibling) if (n.nodeType === 1) return n;
    return null;
  },
  get previousElementSibling() {
    for (let n = this.previousSibling; n; n = n.previousSibling) if (n.nodeType === 1) return n;
    return null;
  },
  remove() {
    remove(this);
  },
  before(...items) {
    const parent = this.parentNode;
    if (parent) parent.insertBefore(fragmentOf(items), this);
  },
  after(...items) {
    const parent = this.parentNode;
    if (parent) parent.insertBefore(fragmentOf(items), this.nextSibling);
  },
  replaceWith(...items) {
    const parent = this.parentNode;
    if (!parent) return;
    const fragment = fragmentOf(items);
    if (fragment === this) return;
    parent.replaceChild(fragment, this);
  },
};

function mix(target, ...sources) {
  for (const source of sources) {
    for (const key of Object.getOwnPropertyNames(source)) {
      if (!Object.prototype.hasOwnProperty.call(target.prototype, key)) {
        Object.defineProperty(target.prototype, key, Object.getOwnPropertyDescriptor(source, key));
      }
    }
  }
}

// ------------------------------------------------------------------ character data

export class CharacterData extends Node {
  get data() {
    return E().text(this[ID]);
  }
  set data(value) {
    const text = value == null ? "" : String(value);
    const old = hooks.record ? this.data : null;
    E().set_data(this[ID], text);
    hooks.record?.("characterData", this, { oldValue: old });
    touch();
  }
  get nodeValue() {
    return this.data;
  }
  set nodeValue(value) {
    this.data = value;
  }
  get textContent() {
    return this.data;
  }
  set textContent(value) {
    this.data = value;
  }
  get length() {
    return this.data.length;
  }
  appendData(text) {
    this.data += String(text);
  }
  insertData(offset, text) {
    const d = this.data;
    this.data = d.slice(0, offset) + String(text) + d.slice(offset);
  }
  deleteData(offset, count) {
    const d = this.data;
    this.data = d.slice(0, offset) + d.slice(offset + count);
  }
  replaceData(offset, count, text) {
    const d = this.data;
    this.data = d.slice(0, offset) + String(text) + d.slice(offset + count);
  }
  substringData(offset, count) {
    return this.data.substr(offset, count);
  }
}
mix(CharacterData, childNodeMixin);

export class Text extends CharacterData {
  constructor(text) {
    if (internal === null && !upgrading) internal = E().create_text(text === undefined ? "" : String(text));
    super();
  }
  get nodeType() {
    return 3;
  }
  get nodeName() {
    return "#text";
  }
  get wholeText() {
    return this.data;
  }
  splitText(offset) {
    const d = this.data;
    this.data = d.slice(0, offset);
    const rest = document.createTextNode(d.slice(offset));
    if (this.parentNode) this.parentNode.insertBefore(rest, this.nextSibling);
    return rest;
  }
  get assignedSlot() {
    return null;
  }
}

export class Comment extends CharacterData {
  constructor(text) {
    if (internal === null && !upgrading) internal = E().create_comment(text === undefined ? "" : String(text));
    super();
  }
  get nodeType() {
    return 8;
  }
  get nodeName() {
    return "#comment";
  }
}

// ------------------------------------------------------------------ fragments

/** A fragment keeps its children under a detached element of its own. */
export class DocumentFragment extends Node {
  constructor() {
    if (internal === null && !upgrading) internal = E().create_element(0, "rast-fragment");
    super();
  }
  get nodeType() {
    return 11;
  }
  get nodeName() {
    return "#document-fragment";
  }
  get parentNode() {
    return null;
  }
  get textContent() {
    return E().text(this[ID]);
  }
  set textContent(value) {
    replaceAllWithText(this, value == null ? "" : String(value));
  }
  getElementById(id) {
    return this.querySelector(`#${cssEscape(String(id))}`);
  }
}
mix(DocumentFragment, parentNodeMixin);

/** A shadow root, drawn in place: its children are the host's first
 *  children, inside a `display: contents` box (Blitz has no shadow trees). */
export class ShadowRootLike extends DocumentFragment {
  get host() {
    return this._host;
  }
  get mode() {
    return this._mode;
  }
  get parentNode() {
    return null;
  }
  get innerHTML() {
    return E().inner_html(this[ID]);
  }
  set innerHTML(html) {
    setInnerHTML(this, html);
  }
  get adoptedStyleSheets() {
    return this._sheets || [];
  }
  set adoptedStyleSheets(sheets) {
    this._sheets = Array.from(sheets || []);
    for (const sheet of this._sheets) sheet._adopt?.();
  }
  get activeElement() {
    return document.activeElement;
  }
}
const SHADOW_HOST = Symbol("shadowHost");

// ------------------------------------------------------------------ attributes

export class Attr {
  constructor(element, name, value) {
    this.ownerElement = element;
    this.name = name;
    this.localName = name.includes(":") ? name.split(":")[1] : name;
    this.prefix = name.includes(":") ? name.split(":")[0] : null;
    this.namespaceURI = null;
    this._value = value;
    this.specified = true;
  }
  get nodeType() {
    return 2;
  }
  get nodeName() {
    return this.name;
  }
  get value() {
    return this.ownerElement ? (this.ownerElement.getAttribute(this.name) ?? this._value) : this._value;
  }
  set value(v) {
    this._value = String(v);
    this.ownerElement?.setAttribute(this.name, this._value);
  }
  get nodeValue() {
    return this.value;
  }
  get textContent() {
    return this.value;
  }
}

function attributesOf(element) {
  const pairs = E().attrs(element[ID]);
  const out = [];
  for (let i = 0; i < pairs.length; i += 2) out.push(new Attr(element, pairs[i], pairs[i + 1]));
  const map = Object.assign(out, {
    item: (i) => out[i] ?? null,
    getNamedItem: (name) => out.find((a) => a.name === String(name).toLowerCase() || a.name === name) ?? null,
    getNamedItemNS: (_ns, name) => out.find((a) => a.localName === name) ?? null,
    setNamedItem: (attr) => element.setAttribute(attr.name, attr.value),
    removeNamedItem: (name) => element.removeAttribute(name),
  });
  for (const a of out) if (!(a.name in map)) map[a.name] = a;
  return map;
}

// ------------------------------------------------------------------ class list

class DOMTokenList {
  constructor(element, attribute) {
    this._element = element;
    this._attribute = attribute;
  }
  _tokens() {
    return (this._element.getAttribute(this._attribute) || "").split(/\s+/).filter(Boolean);
  }
  _write(tokens) {
    this._element.setAttribute(this._attribute, Array.from(new Set(tokens)).join(" "));
  }
  get length() {
    return new Set(this._tokens()).size;
  }
  get value() {
    return this._element.getAttribute(this._attribute) || "";
  }
  set value(v) {
    this._element.setAttribute(this._attribute, String(v));
  }
  item(i) {
    return Array.from(new Set(this._tokens()))[i] ?? null;
  }
  contains(token) {
    return this._tokens().includes(String(token));
  }
  add(...tokens) {
    const now = this._tokens();
    const add = tokens.map(String).filter((t) => !now.includes(t));
    if (add.length || now.length !== new Set(now).size) this._write(now.concat(add));
  }
  remove(...tokens) {
    const now = this._tokens();
    const drop = new Set(tokens.map(String));
    if (now.some((t) => drop.has(t))) this._write(now.filter((t) => !drop.has(t)));
  }
  toggle(token, force) {
    token = String(token);
    const has = this.contains(token);
    const want = force === undefined ? !has : !!force;
    if (want && !has) this.add(token);
    if (!want && has) this.remove(token);
    return want;
  }
  replace(old, next) {
    const now = this._tokens();
    const at = now.indexOf(String(old));
    if (at < 0) return false;
    now[at] = String(next);
    this._write(now);
    return true;
  }
  supports() {
    return true;
  }
  forEach(fn, thisArg) {
    Array.from(new Set(this._tokens())).forEach(fn, thisArg);
  }
  entries() {
    return Array.from(new Set(this._tokens())).entries();
  }
  keys() {
    return Array.from(new Set(this._tokens())).keys();
  }
  values() {
    return Array.from(new Set(this._tokens())).values();
  }
  [Symbol.iterator]() {
    return Array.from(new Set(this._tokens()))[Symbol.iterator]();
  }
  toString() {
    return this.value;
  }
}

// ------------------------------------------------------------------ inline style

/** `backgroundColor` → `background-color`. */
export function cssName(property) {
  if (property.startsWith("--")) return property;
  if (property === "cssFloat") return "float";
  let name = property.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
  if (/^(webkit|moz|ms|o)-/.test(name)) name = `-${name}`;
  return name;
}
const known = new Map();
/** Whether Blitz knows a CSS property (`'transform' in element.style`). */
export function knownProperty(name) {
  let yes = known.get(name);
  if (yes === undefined) {
    yes = name.startsWith("--") || E().supports(name, "initial") || E().supports(name, "inherit");
    known.set(name, yes);
  }
  return yes;
}

const STYLE = Symbol("style");
function styleOf(element) {
  if (element[STYLE]) return element[STYLE];
  const read = () => element.getAttribute("style") || "";
  const write = (name, value, important) => {
    const now = read();
    const next = E().style_with(now, name, value, important);
    if (next !== now) element.setAttribute("style", next);
  };
  const names = () => {
    const text = E().style_text(read());
    const out = [];
    for (const part of text.split(";")) {
      const name = part.split(":")[0].trim();
      if (name) out.push(name);
    }
    return out;
  };
  const methods = {
    getPropertyValue: (name) => E().style_get(read(), String(name)),
    getPropertyPriority: (name) => {
      const text = E().style_text(read());
      const re = new RegExp(`(^|;)\\s*${String(name).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*:[^;]*!important`, "i");
      return re.test(text) ? "important" : "";
    },
    setProperty: (name, value, priority) => write(String(name), value == null ? "" : String(value), String(priority || "").toLowerCase() === "important"),
    removeProperty: (name) => {
      const old = E().style_get(read(), String(name));
      write(String(name), "", false);
      return old;
    },
    item: (i) => names()[i] ?? "",
    toString: () => "[object CSSStyleDeclaration]",
  };
  const style = new Proxy(Object.create(CSSStyleDeclaration.prototype), {
    get(_t, prop) {
      if (typeof prop === "symbol") return prop === Symbol.toStringTag ? "CSSStyleDeclaration" : undefined;
      if (prop in methods) return methods[prop];
      if (prop === "cssText") return E().style_text(read());
      if (prop === "length") return names().length;
      if (prop === "parentRule") return null;
      if (/^\d+$/.test(prop)) return names()[Number(prop)] ?? "";
      return E().style_get(read(), cssName(prop));
    },
    set(_t, prop, value) {
      if (typeof prop === "symbol") return true;
      if (prop === "cssText") element.setAttribute("style", value == null ? "" : String(value));
      else write(cssName(prop), value == null ? "" : String(value), false);
      return true;
    },
    has(_t, prop) {
      if (typeof prop !== "string") return false;
      return prop in methods || prop === "cssText" || prop === "length" || knownProperty(cssName(prop));
    },
    deleteProperty(_t, prop) {
      if (typeof prop === "string") write(cssName(prop), "", false);
      return true;
    },
  });
  element[STYLE] = style;
  return style;
}
export class CSSStyleDeclaration {}

// ------------------------------------------------------------------ dataset

function datasetOf(element) {
  const attr = (prop) => `data-${prop.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`;
  return new Proxy(
    {},
    {
      get(_t, prop) {
        if (typeof prop !== "string") return undefined;
        return element.getAttribute(attr(prop)) ?? undefined;
      },
      set(_t, prop, value) {
        if (typeof prop === "string") element.setAttribute(attr(prop), String(value));
        return true;
      },
      deleteProperty(_t, prop) {
        if (typeof prop === "string") element.removeAttribute(attr(prop));
        return true;
      },
      has(_t, prop) {
        return typeof prop === "string" && element.hasAttribute(attr(prop));
      },
      ownKeys() {
        return element
          .getAttributeNames()
          .filter((n) => n.startsWith("data-"))
          .map((n) => n.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase()));
      },
      getOwnPropertyDescriptor(_t, prop) {
        const value = typeof prop === "string" ? element.getAttribute(attr(prop)) : null;
        return value === null ? undefined : { value, enumerable: true, configurable: true, writable: true };
      },
    },
  );
}

// ------------------------------------------------------------------ Element

const isHTML = (element) => E().namespace(element[ID]) === 0;

export class Element extends Node {
  get nodeType() {
    return 1;
  }
  get localName() {
    return E().local_name(this[ID]);
  }
  get namespaceURI() {
    return NS_BY_ID[E().namespace(this[ID])];
  }
  get prefix() {
    return null;
  }
  get tagName() {
    const name = this.localName;
    return isHTML(this) ? name.toUpperCase() : name;
  }
  get nodeName() {
    return this.tagName;
  }
  get id() {
    return this.getAttribute("id") ?? "";
  }
  set id(value) {
    this.setAttribute("id", value);
  }
  get className() {
    return this.getAttribute("class") ?? "";
  }
  set className(value) {
    this.setAttribute("class", value);
  }
  get classList() {
    return (this._classList ||= new DOMTokenList(this, "class"));
  }
  set classList(value) {
    this.setAttribute("class", value);
  }
  get slot() {
    return this.getAttribute("slot") ?? "";
  }
  set slot(v) {
    this.setAttribute("slot", v);
  }
  get part() {
    return (this._part ||= new DOMTokenList(this, "part"));
  }
  get attributes() {
    return attributesOf(this);
  }
  _name(name) {
    name = String(name);
    return isHTML(this) ? name.toLowerCase() : name;
  }
  getAttribute(name) {
    return E().attr(this[ID], this._name(name)) ?? null;
  }
  getAttributeNS(_ns, name) {
    return this.getAttribute(name) ?? this.getAttribute(`xlink:${name}`) ?? this.getAttribute(`xml:${name}`);
  }
  getAttributeNode(name) {
    const value = this.getAttribute(name);
    return value === null ? null : new Attr(this, this._name(name), value);
  }
  hasAttribute(name) {
    return this.getAttribute(name) !== null;
  }
  hasAttributeNS(ns, name) {
    return this.getAttributeNS(ns, name) !== null;
  }
  hasAttributes() {
    return E().attrs(this[ID]).length > 0;
  }
  getAttributeNames() {
    const pairs = E().attrs(this[ID]);
    const out = [];
    for (let i = 0; i < pairs.length; i += 2) out.push(pairs[i]);
    return out;
  }
  setAttribute(name, value) {
    name = this._name(name);
    if (!/^[^\s"'>/=]+$/.test(name)) throw domException(`'${name}' is not a valid attribute name.`, "InvalidCharacterError");
    value = String(value);
    const old = this.getAttribute(name);
    E().set_attr(this[ID], name, value);
    afterAttribute(this, name, old, value);
  }
  setAttributeNS(_ns, name, value) {
    name = String(name);
    // `xlink:href` and plain `href` both mean the link for SVG drawing.
    if (name === "xlink:href") this.setAttribute("href", value);
    this.setAttribute(name, value);
  }
  setAttributeNode(attr) {
    this.setAttribute(attr.name, attr.value);
    return null;
  }
  removeAttribute(name) {
    name = this._name(name);
    const old = this.getAttribute(name);
    if (old === null) return;
    E().remove_attr(this[ID], name);
    afterAttribute(this, name, old, null);
  }
  removeAttributeNS(_ns, name) {
    this.removeAttribute(name);
    this.removeAttribute(`xlink:${name}`);
  }
  toggleAttribute(name, force) {
    const has = this.hasAttribute(name);
    const want = force === undefined ? !has : !!force;
    if (want && !has) this.setAttribute(name, "");
    if (!want && has) this.removeAttribute(name);
    return want;
  }
  get innerHTML() {
    return E().inner_html(this[ID]);
  }
  set innerHTML(html) {
    setInnerHTML(this, html);
  }
  get outerHTML() {
    return E().outer_html(this[ID]);
  }
  set outerHTML(html) {
    const parent = this.parentNode;
    if (!parent) return;
    const fragment = parseFragment(String(html));
    parent.replaceChild(fragment, this);
  }
  insertAdjacentHTML(where, html) {
    this.insertAdjacentElement(where, parseFragment(String(html)));
  }
  insertAdjacentText(where, text) {
    this.insertAdjacentElement(where, document.createTextNode(String(text)));
  }
  insertAdjacentElement(where, node) {
    switch (String(where).toLowerCase()) {
      case "beforebegin":
        if (!this.parentNode) return null;
        this.parentNode.insertBefore(node, this);
        break;
      case "afterbegin":
        this.insertBefore(node, this.firstChild);
        break;
      case "beforeend":
        this.appendChild(node);
        break;
      case "afterend":
        if (!this.parentNode) return null;
        this.parentNode.insertBefore(node, this.nextSibling);
        break;
      default:
        throw domException(`The value provided ('${where}') is not one of 'beforeBegin', 'afterBegin', 'beforeEnd', or 'afterEnd'.`, "SyntaxError");
    }
    return node;
  }
  matches(selector) {
    return E().matches(this[ID], String(selector));
  }
  webkitMatchesSelector(selector) {
    return this.matches(selector);
  }
  msMatchesSelector(selector) {
    return this.matches(selector);
  }
  closest(selector) {
    return wrap(E().closest(this[ID], String(selector)));
  }
  // ------------------------------------------------ layout
  getBoundingClientRect() {
    const [x, y, w, h] = E().rect(this[ID]);
    return new DOMRect(x, y, w, h);
  }
  getClientRects() {
    const rect = this.getBoundingClientRect();
    return rect.width || rect.height ? [rect] : [];
  }
  _root() {
    return this === document.documentElement || (this === document.body && document.compatMode !== "CSS1Compat");
  }
  get clientWidth() {
    return this._root() ? S.width : Math.round(E().boxes(this[ID])[0]);
  }
  get clientHeight() {
    return this._root() ? S.height : Math.round(E().boxes(this[ID])[1]);
  }
  get clientTop() {
    return parseFloat(E().computed(this[ID], "border-top-width")) || 0;
  }
  get clientLeft() {
    return parseFloat(E().computed(this[ID], "border-left-width")) || 0;
  }
  get scrollWidth() {
    return this._root() ? Math.max(S.width, Math.round(E().boxes(this[ID])[2])) : Math.round(E().boxes(this[ID])[2]);
  }
  get scrollHeight() {
    return this._root() ? Math.max(S.height, Math.round(E().content_height())) : Math.round(E().boxes(this[ID])[3]);
  }
  get scrollLeft() {
    return this._root() ? E().scroll_x() : E().boxes(this[ID])[4];
  }
  set scrollLeft(x) {
    this.scrollTo(Number(x) || 0, this.scrollTop);
  }
  get scrollTop() {
    return this._root() ? E().scroll_y() : E().boxes(this[ID])[5];
  }
  set scrollTop(y) {
    this.scrollTo(this.scrollLeft, Number(y) || 0);
  }
  scrollTo(x, y) {
    let left = x;
    let top = y;
    let smooth = false;
    if (x && typeof x === "object") {
      left = x.left ?? this.scrollLeft;
      top = x.top ?? this.scrollTop;
      smooth = x.behavior === "smooth";
    }
    left = Number(left) || 0;
    top = Number(top) || 0;
    if (this._root()) E().scroll_page(left, top);
    else E().scroll_node(this[ID], left, top, smooth);
    touch();
  }
  scroll(x, y) {
    this.scrollTo(x, y);
  }
  scrollBy(x, y) {
    if (x && typeof x === "object") this.scrollTo({ left: this.scrollLeft + (x.left || 0), top: this.scrollTop + (x.top || 0), behavior: x.behavior });
    else this.scrollTo(this.scrollLeft + (Number(x) || 0), this.scrollTop + (Number(y) || 0));
  }
  scrollIntoView(arg) {
    const rect = this.getBoundingClientRect();
    let target = rect.top;
    const block = arg && typeof arg === "object" ? arg.block : arg === false ? "end" : "start";
    if (block === "center") target = rect.top - (S.height - rect.height) / 2;
    else if (block === "end") target = rect.bottom - S.height;
    else if (block === "nearest") {
      if (rect.top >= 0 && rect.bottom <= S.height) return;
      target = rect.top < 0 ? rect.top : rect.bottom - S.height;
    }
    E().scroll_page(E().scroll_x(), E().scroll_y() + target);
    touch();
  }
  scrollIntoViewIfNeeded() {
    this.scrollIntoView({ block: "nearest" });
  }
  // ------------------------------------------------ the rest
  attachShadow(init) {
    if (this[SHADOW_HOST]) throw domException("Shadow root cannot be created on a host which already hosts a shadow tree.", "NotSupportedError");
    const box = E().create_element(0, "rast-shadow-root");
    E().set_attr(box, "style", "display: contents");
    const root = make(ShadowRootLike, box);
    shadowRoots += 1;
    root._host = this;
    root._mode = init && init.mode === "closed" ? "closed" : "open";
    const first = E().first_child(this[ID]);
    if (first >= 0) E().insert_before(this[ID], box, first);
    else E().append(this[ID], box);
    this[SHADOW_HOST] = root;
    touch();
    return root;
  }
  get shadowRoot() {
    const root = this[SHADOW_HOST];
    return root && root._mode === "open" ? root : null;
  }
  get assignedSlot() {
    return null;
  }
  setPointerCapture() {}
  releasePointerCapture() {}
  hasPointerCapture() {
    return false;
  }
  requestPointerLock() {}
  requestFullscreen() {
    return Promise.reject(domException("Full screen is unavailable in RAST Web.", "NotSupportedError"));
  }
  checkVisibility() {
    return E().computed(this[ID], "display") !== "none" && E().computed(this[ID], "visibility") !== "hidden";
  }
  computedStyleMap() {
    const id = this[ID];
    return { get: (name) => ({ toString: () => E().computed(id, name) }) };
  }
}
mix(Element, parentNodeMixin, childNodeMixin);

/** After an attribute changed: records, custom elements, and the page's
 *  next frame. */
function afterAttribute(element, name, old, value) {
  if (name.startsWith("on") && element[HANDLERS]?.[name.slice(2)]?.fromAttribute) {
    element[HANDLERS][name.slice(2)].fn = null;
    element[HANDLERS][name.slice(2)].fromAttribute = false;
  }
  hooks.record?.("attributes", element, { name, oldValue: old });
  hooks.attributeChanged(element, name, old, value);
  touch();
}

function setInnerHTML(node, html) {
  const id = node[ID];
  const connected = node.isConnected;
  const old = hooks.record || connected ? node.childNodes : null;
  if (old && connected) for (const child of old) hooks.removed(child);
  E().set_inner_html(id, html == null ? "" : String(html));
  const added = node.childNodes;
  if (old && (old.length || added.length)) hooks.record?.("childList", node, { removed: old, added });
  if (connected) for (const child of added) hooks.inserted(child);
  touch();
}

/** HTML parsed into a fragment (`insertAdjacentHTML`, `outerHTML`). */
export function parseFragment(html) {
  const holder = E().create_element(0, "div");
  E().set_inner_html(holder, html);
  const fragment = document.createDocumentFragment();
  for (const child of E().children(holder)) E().append(fragment[ID], child);
  return fragment;
}

// ------------------------------------------------------------------ HTML and SVG elements

export class HTMLElement extends Element {
  get title() {
    return this.getAttribute("title") ?? "";
  }
  set title(v) {
    this.setAttribute("title", v);
  }
  get lang() {
    return this.getAttribute("lang") ?? "";
  }
  set lang(v) {
    this.setAttribute("lang", v);
  }
  get dir() {
    return this.getAttribute("dir") ?? "";
  }
  set dir(v) {
    this.setAttribute("dir", v);
  }
  get hidden() {
    return this.hasAttribute("hidden");
  }
  set hidden(v) {
    this.toggleAttribute("hidden", !!v);
  }
  get inert() {
    return this.hasAttribute("inert");
  }
  set inert(v) {
    this.toggleAttribute("inert", !!v);
  }
  get tabIndex() {
    const v = parseInt(this.getAttribute("tabindex"), 10);
    if (!Number.isNaN(v)) return v;
    return /^(a|button|input|select|textarea|iframe)$/.test(this.localName) ? 0 : -1;
  }
  set tabIndex(v) {
    this.setAttribute("tabindex", String(v));
  }
  get accessKey() {
    return this.getAttribute("accesskey") ?? "";
  }
  set accessKey(v) {
    this.setAttribute("accesskey", v);
  }
  get draggable() {
    return this.getAttribute("draggable") === "true";
  }
  set draggable(v) {
    this.setAttribute("draggable", v ? "true" : "false");
  }
  get spellcheck() {
    return this.getAttribute("spellcheck") !== "false";
  }
  set spellcheck(v) {
    this.setAttribute("spellcheck", v ? "true" : "false");
  }
  get translate() {
    return this.getAttribute("translate") !== "no";
  }
  set translate(v) {
    this.setAttribute("translate", v ? "yes" : "no");
  }
  get autofocus() {
    return this.hasAttribute("autofocus");
  }
  set autofocus(v) {
    this.toggleAttribute("autofocus", !!v);
  }
  get nonce() {
    return this.getAttribute("nonce") ?? "";
  }
  set nonce(v) {
    this.setAttribute("nonce", v);
  }
  get contentEditable() {
    return this.getAttribute("contenteditable") ?? "inherit";
  }
  set contentEditable(v) {
    this.setAttribute("contenteditable", v);
  }
  get isContentEditable() {
    const v = this.getAttribute("contenteditable");
    return v === "" || v === "true" || v === "plaintext-only";
  }
  get enterKeyHint() {
    return this.getAttribute("enterkeyhint") ?? "";
  }
  get inputMode() {
    return this.getAttribute("inputmode") ?? "";
  }
  set inputMode(v) {
    this.setAttribute("inputmode", v);
  }
  get popover() {
    return this.getAttribute("popover");
  }
  get innerText() {
    return this.textContent;
  }
  set innerText(value) {
    this.textContent = value;
  }
  get outerText() {
    return this.textContent;
  }
  get style() {
    return styleOf(this);
  }
  set style(value) {
    this.setAttribute("style", value);
  }
  get dataset() {
    return (this._dataset ||= datasetOf(this));
  }
  get offsetParent() {
    return wrap(E().offset_parent(this[ID]));
  }
  get offsetLeft() {
    return Math.round(E().offset(this[ID])[0]);
  }
  get offsetTop() {
    return Math.round(E().offset(this[ID])[1]);
  }
  get offsetWidth() {
    return Math.round(E().offset(this[ID])[2]);
  }
  get offsetHeight() {
    return Math.round(E().offset(this[ID])[3]);
  }
  focus(options) {
    focusElement(this, options);
  }
  blur() {
    if (document.activeElement === this) blurElement(this);
  }
  click() {
    if (this.disabled) return;
    const event = new MouseEvent("click", { bubbles: true, cancelable: true, composed: true, view: self, detail: 1 });
    if (dispatch(this, event)) activate(this);
  }
  showPopover() {
    this.style.display = "block";
  }
  hidePopover() {
    this.style.display = "";
  }
  togglePopover() {
    this.style.display = this.style.display === "block" ? "" : "block";
  }
  attachInternals() {
    return { setFormValue() {}, setValidity() {}, checkValidity: () => true, reportValidity: () => true, states: new Set(), form: null, labels: [] };
  }
}
defineHandlers(HTMLElement.prototype, HANDLER_TYPES);

export class SVGElement extends Element {
  get style() {
    return styleOf(this);
  }
  set style(value) {
    this.setAttribute("style", value);
  }
  get dataset() {
    return (this._dataset ||= datasetOf(this));
  }
  get className() {
    const element = this;
    return {
      get baseVal() {
        return element.getAttribute("class") ?? "";
      },
      set baseVal(v) {
        element.setAttribute("class", v);
      },
      get animVal() {
        return element.getAttribute("class") ?? "";
      },
      toString() {
        return element.getAttribute("class") ?? "";
      },
    };
  }
  set className(v) {
    this.setAttribute("class", typeof v === "object" && v ? v.baseVal : v);
  }
  get ownerSVGElement() {
    return this.parentElement?.closest("svg") ?? null;
  }
  get viewportElement() {
    return this.ownerSVGElement;
  }
  getBBox() {
    const r = this.getBoundingClientRect();
    return new DOMRect(0, 0, r.width, r.height);
  }
  getCTM() {
    return new DOMMatrix();
  }
  getScreenCTM() {
    const r = this.getBoundingClientRect();
    return new DOMMatrix([1, 0, 0, 1, r.left, r.top]);
  }
  getTotalLength() {
    return 0;
  }
  getPointAtLength() {
    return new DOMPoint(0, 0);
  }
  focus(options) {
    focusElement(this, options);
  }
  blur() {
    if (document.activeElement === this) blurElement(this);
  }
  get tabIndex() {
    return parseInt(this.getAttribute("tabindex"), 10) || -1;
  }
}
defineHandlers(SVGElement.prototype, HANDLER_TYPES);

export class SVGSVGElement extends SVGElement {
  createSVGPoint() {
    return new DOMPoint();
  }
  createSVGMatrix() {
    return new DOMMatrix();
  }
  createSVGRect() {
    return new DOMRect();
  }
  get viewBox() {
    const element = this;
    return {
      get baseVal() {
        const [x, y, width, height] = (element.getAttribute("viewBox") || "0 0 0 0").split(/[\s,]+/).map(Number);
        return { x, y, width, height };
      },
    };
  }
  suspendRedraw() {
    return 0;
  }
  unsuspendRedraw() {}
  forceRedraw() {}
  pauseAnimations() {}
  unpauseAnimations() {}
}

// ------------------------------------------------------------------ focus

let focusHook = () => {};
/** Set by main.js: the field's value when it gained focus (for `change`). */
export function onFocusChange(fn) {
  focusHook = fn;
}

export function focusElement(element, options) {
  const old = document.activeElement;
  if (old === element) return;
  if (!element.isConnected) return;
  if (!E().focus(element[ID])) return;
  if (old && old !== document.body) {
    dispatch(old, new FocusEvent("blur", { relatedTarget: element }), false);
    dispatch(old, new FocusEvent("focusout", { bubbles: true, relatedTarget: element }), false);
  }
  focusHook(element);
  dispatch(element, new FocusEvent("focus", { relatedTarget: old }), false);
  dispatch(element, new FocusEvent("focusin", { bubbles: true, relatedTarget: old }), false);
  if (!(options && options.preventScroll)) {
    const r = element.getBoundingClientRect();
    if (r.top < 0 || r.bottom > S.height) element.scrollIntoView({ block: "nearest" });
  }
  touch();
}

export function blurElement(element) {
  E().blur();
  dispatch(element, new FocusEvent("blur", {}), false);
  dispatch(element, new FocusEvent("focusout", { bubbles: true }), false);
  focusHook(null);
  touch();
}


// ------------------------------------------------------------------ activation

let activateHook = () => {};
/** Set by elements.js: what a click does when nobody cancelled it (links,
 *  check boxes, send buttons, labels). */
export function onActivate(fn) {
  activateHook = fn;
}
export function activate(element) {
  activateHook(element);
}

// ------------------------------------------------------------------ Document

export class Document extends Node {
  get nodeType() {
    return 9;
  }
  get nodeName() {
    return "#document";
  }
  get ownerDocument() {
    return null;
  }
  get parentNode() {
    return null;
  }
  get textContent() {
    return null;
  }
  set textContent(_) {}
  get documentElement() {
    for (const id of E().children(this[ID])) if (E().node_type(id) === 1) return wrap(id);
    return null;
  }
  _child(names) {
    const html = this.documentElement;
    if (!html) return null;
    for (let c = html.firstElementChild; c; c = c.nextElementSibling) if (names.includes(c.localName)) return c;
    return null;
  }
  get head() {
    return this._child(["head"]);
  }
  get body() {
    return this._child(["body", "frameset"]);
  }
  set body(element) {
    const old = this.body;
    if (old) this.documentElement.replaceChild(element, old);
    else this.documentElement.appendChild(element);
  }
  get title() {
    const t = this.querySelector("title");
    return t ? t.textContent.replace(/\s+/g, " ").trim() : "";
  }
  set title(value) {
    let t = this.querySelector("title");
    if (!t) {
      t = this.createElement("title");
      this.head?.appendChild(t);
    }
    t.textContent = value;
  }
  get URL() {
    return S.url;
  }
  get documentURI() {
    return S.url;
  }
  get baseURI() {
    return baseURL();
  }
  get domain() {
    try {
      return new URL(S.url).hostname;
    } catch {
      return "";
    }
  }
  set domain(_) {}
  get referrer() {
    return S.referrer;
  }
  get cookie() {
    return S.cookie;
  }
  set cookie(value) {
    cookieHook(String(value));
  }
  get readyState() {
    return S.readyState;
  }
  get compatMode() {
    return "CSS1Compat";
  }
  get characterSet() {
    return "UTF-8";
  }
  get charset() {
    return "UTF-8";
  }
  get inputEncoding() {
    return "UTF-8";
  }
  get contentType() {
    return "text/html";
  }
  get doctype() {
    return { nodeType: 10, name: "html", publicId: "", systemId: "", nodeName: "html" };
  }
  get visibilityState() {
    return "visible";
  }
  get hidden() {
    return false;
  }
  get webkitHidden() {
    return false;
  }
  hasFocus() {
    return true;
  }
  get activeElement() {
    return wrap(E().focused()) ?? this.body;
  }
  get defaultView() {
    return self;
  }
  get scrollingElement() {
    return this.documentElement;
  }
  get currentScript() {
    return S.currentScript;
  }
  get lastModified() {
    return new Date().toLocaleString();
  }
  get designMode() {
    return "off";
  }
  set designMode(_) {}
  get dir() {
    return this.documentElement?.getAttribute("dir") ?? "";
  }
  get fullscreenElement() {
    return null;
  }
  get fullscreenEnabled() {
    return false;
  }
  get pointerLockElement() {
    return null;
  }
  get pictureInPictureEnabled() {
    return false;
  }
  get forms() {
    return collection(this.querySelectorAll("form"));
  }
  get images() {
    return collection(this.querySelectorAll("img"));
  }
  get links() {
    return collection(this.querySelectorAll("a[href], area[href]"));
  }
  get scripts() {
    return collection(this.querySelectorAll("script"));
  }
  get embeds() {
    return collection(this.querySelectorAll("embed"));
  }
  get plugins() {
    return collection([]);
  }
  get anchors() {
    return collection(this.querySelectorAll("a[name]"));
  }
  get all() {
    return collection(this.querySelectorAll("*"));
  }
  get location() {
    return self.location;
  }
  set location(url) {
    self.location.href = url;
  }
  createElement(name, options) {
    name = String(name);
    if (!/^[A-Za-z][^\s/>\0]*$/.test(name)) throw domException(`The tag name provided ('${name}') is not a valid name.`, "InvalidCharacterError");
    const local = name.toLowerCase();
    const Custom = hooks.defined(options && options.is ? options.is : local);
    if (Custom && !(options && options.is)) return new Custom();
    const id = E().create_element(0, local);
    const element = wrap(id);
    createdHook(element);
    return element;
  }
  createElementNS(ns, qualified) {
    const name = String(qualified);
    const local = name.includes(":") ? name.split(":")[1] : name;
    const nsId = ns === NS_SVG ? 1 : ns === NS_MATHML ? 2 : 0;
    if (nsId === 0) return this.createElement(local);
    return wrap(E().create_element(nsId, local));
  }
  createTextNode(text) {
    return new Text(text);
  }
  createComment(text) {
    return new Comment(text);
  }
  createCDATASection(text) {
    return new Text(text);
  }
  createProcessingInstruction() {
    return new Comment("");
  }
  createDocumentFragment() {
    return new DocumentFragment();
  }
  createAttribute(name) {
    return new Attr(null, String(name).toLowerCase(), "");
  }
  importNode(node, deep) {
    return node.cloneNode(!!deep);
  }
  adoptNode(node) {
    if (node.parentNode) node.parentNode.removeChild(node);
    return node;
  }
  getElementById(id) {
    return wrap(E().by_id(String(id)));
  }
  getElementsByName(name) {
    return nodeList(this.querySelectorAll(`[name="${cssEscape(String(name))}"]`));
  }
  elementFromPoint(x, y) {
    return wrap(E().element_at(Number(x) || 0, Number(y) || 0));
  }
  elementsFromPoint(x, y) {
    const out = [];
    for (let e = this.elementFromPoint(x, y); e; e = e.parentElement) out.push(e);
    return out;
  }
  caretRangeFromPoint() {
    return null;
  }
  caretPositionFromPoint() {
    return null;
  }
  open() {
    return this;
  }
  close() {}
  write(...parts) {
    writeHook(parts.join(""));
  }
  writeln(...parts) {
    writeHook(`${parts.join("")}\n`);
  }
  execCommand() {
    return false;
  }
  queryCommandSupported() {
    return false;
  }
  queryCommandEnabled() {
    return false;
  }
  queryCommandState() {
    return false;
  }
  exitFullscreen() {
    return Promise.resolve();
  }
  exitPointerLock() {}
  getSelection() {
    return self.getSelection();
  }
  get adoptedStyleSheets() {
    return this._sheets || [];
  }
  set adoptedStyleSheets(sheets) {
    this._sheets = Array.from(sheets || []);
    for (const sheet of this._sheets) sheet._adopt?.();
  }
}
mix(Document, parentNodeMixin);
defineHandlers(Document.prototype, HANDLER_TYPES.concat(["readystatechange", "visibilitychange", "DOMContentLoaded", "selectionchange", "fullscreenchange"]));

export class HTMLDocument extends Document {}

let cookieHook = () => {};
let writeHook = () => {};
let createdHook = () => {};
export function onCookie(fn) {
  cookieHook = fn;
}
export function onWrite(fn) {
  writeHook = fn;
}
export function onCreated(fn) {
  createdHook = fn;
}

/** The page's document (made by `startDocument`). */
export let document = null;
export function startDocument() {
  document = make(HTMLDocument, E().root());
  return document;
}

// ------------------------------------------------------------------ event path and `on…` attributes

onEventParent((target) => {
  if (target === self) return null;
  if (target === document) return self;
  if (target instanceof ShadowRootLike) return target._host;
  if (target instanceof Node) {
    const p = E().parent(target[ID]);
    if (p < 0) return null;
    const parent = wrap(p);
    if (parent instanceof DocumentFragment && !(parent instanceof ShadowRootLike)) return null;
    return parent;
  }
  return null;
});

const ATTRIBUTE_TYPES = new Set(HANDLER_TYPES);
onAttributeHandler((target, type) => {
  if (!S.scripted || !(target instanceof Element) || !ATTRIBUTE_TYPES.has(type)) return;
  if (target[HANDLERS]?.[type]) return;
  const code = E().attr(target[ID], `on${type}`);
  if (code == null) return;
  let fn;
  try {
    fn = new Function("event", code);
  } catch (error) {
    report(error);
    return;
  }
  setHandler(target, type, fn);
  target[HANDLERS][type].fromAttribute = true;
});

// ------------------------------------------------------------------ helpers

export function cssEscape(value) {
  return String(value).replace(/([\0-\x1f\x7f]|^-?\d)|^-$|[^\w\-\u0080-￿]/g, (match, code) =>
    code ? `\\${code.charCodeAt(code.length - 1).toString(16)} ` : `\\${match}`,
  );
}

/** The page's `<base href>` or its address. */
export function documentBase() {
  try {
    const base = document && E().query(-1, "base[href]");
    if (base >= 0) return resolveURL(E().attr(base, "href"), S.url) || S.url;
  } catch {}
  return S.url;
}
