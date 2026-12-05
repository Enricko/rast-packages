// The page's network: every request goes to the host (the window's worker),
// which applies the browser's rules (same-site cookies, CORS, preflights)
// and asks RAST Web's server program. `data:` and `blob:` addresses are read
// here. WebSockets and server-sent events are unavailable for now.

import { S, domException, native, resolveURL, toHost } from "./shared.js";
import { Event, EventTarget, ProgressEvent, CloseEvent, dispatch, defineHandlers } from "./events.js";

const pending = new Map();
let nextId = 1;

/** Asks the host for an address: `{ok, status, statusText, url, headers,
 *  body, type, redirected}`. */
export function hostFetch(request, transfer) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    toHost({ type: "fetch", id, ...request }, transfer);
  });
}

/** The host's answer to `hostFetch`. */
export function fetched(m) {
  const waiting = pending.get(m.id);
  if (!waiting) return;
  pending.delete(m.id);
  if (m.ok) waiting.resolve(m);
  else waiting.reject(new TypeError(m.error || "Failed to fetch"));
}

/** Blobs the page made addresses for (`URL.createObjectURL`). They are read
 *  from here: some browsers (Chrome 157 on a Mac) load no `blob:` address
 *  in a worker of no origin. */
const pageBlobs = new Map();
export function keepPageBlobs() {
  const create = URL.createObjectURL;
  const revoke = URL.revokeObjectURL;
  URL.createObjectURL = function createObjectURL(object) {
    const url = create.call(URL, object);
    if (object instanceof native.Blob) pageBlobs.set(url, object);
    return url;
  };
  URL.revokeObjectURL = function revokeObjectURL(url) {
    pageBlobs.delete(String(url));
    return revoke.call(URL, url);
  };
}

/** A `data:` or `blob:` address, read here. */
function readLocal(url, init) {
  const blob = pageBlobs.get(url.split("#")[0]);
  if (blob && (!init || !init.method || /^get$/i.test(init.method))) {
    return Promise.resolve(new Response(blob, { status: 200, headers: { "content-type": blob.type || "", "content-length": String(blob.size) } }));
  }
  return native.fetch(url, init);
}

/** A file for the engine or a preloaded image: `{ok, status, url, bytes}`. */
export async function fileFetch(url, kind = "resource") {
  if (/^(data|blob):/i.test(url)) {
    const response = await readLocal(url);
    return { ok: response.ok, status: response.status, url, bytes: new Uint8Array(await response.arrayBuffer()) };
  }
  const got = await hostFetch({ kind, url, method: "GET" });
  return { ok: got.status >= 200 && got.status < 300, status: got.status, url: got.url, bytes: new Uint8Array(got.body || new ArrayBuffer(0)), headers: got.headers };
}

/** A request body as bytes, with the content type it implies. */
async function bodyBytes(body) {
  if (body == null) return { bytes: null, type: null };
  if (typeof body === "string") return { bytes: new TextEncoder().encode(body), type: "text/plain;charset=UTF-8" };
  if (body instanceof URLSearchParams) return { bytes: new TextEncoder().encode(body.toString()), type: "application/x-www-form-urlencoded;charset=UTF-8" };
  if (body instanceof ArrayBuffer) return { bytes: new Uint8Array(body.slice(0)), type: null };
  if (ArrayBuffer.isView(body)) return { bytes: new Uint8Array(body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength)), type: null };
  if (body instanceof Blob) return { bytes: new Uint8Array(await body.arrayBuffer()), type: body.type || null };
  if (body instanceof native.FormData || body instanceof ReadableStream) {
    // The browser's own encoding (multipart with its boundary).
    const request = new Request("https://rast.invalid/", { method: "POST", body, duplex: "half" });
    return { bytes: new Uint8Array(await request.arrayBuffer()), type: request.headers.get("content-type") };
  }
  return { bytes: new TextEncoder().encode(String(body)), type: "text/plain;charset=UTF-8" };
}

const NULL_BODY = new Set([101, 103, 204, 205, 304]);

function makeResponse(answer, method) {
  const status = answer.responseType === "opaque" ? 200 : answer.status;
  const body = NULL_BODY.has(status) || method === "HEAD" || answer.responseType === "opaque" ? null : answer.body;
  const response = new Response(body, { status: status >= 200 && status <= 599 ? status : 200, statusText: answer.statusText || "", headers: answer.headers || [] });
  const props = {
    url: { value: answer.responseType === "opaque" ? "" : answer.url },
    redirected: { value: !!answer.redirected },
    type: { value: answer.responseType || "basic" },
  };
  if (answer.responseType === "opaque") {
    props.status = { value: 0 };
    props.ok = { value: false };
  } else if (status < 200 || status > 599) {
    props.status = { value: status };
    props.ok = { value: false };
  }
  Object.defineProperties(response, props);
  return response;
}

/** The page's `fetch`. */
export async function fetch(input, init = {}) {
  let url;
  let method = "GET";
  let headers = new Headers();
  let body = null;
  let mode = "cors";
  let credentials = "same-origin";
  let signal = null;
  let keepalive = false;
  if (input instanceof Request) {
    url = input.url;
    method = input.method;
    headers = new Headers(input.headers);
    mode = input.mode === "navigate" ? "same-origin" : input.mode;
    credentials = input.credentials;
    signal = input.signal;
    if (method !== "GET" && method !== "HEAD") body = await input.clone().arrayBuffer();
  } else {
    url = String(input);
  }
  init = init || {};
  if (init.method) method = String(init.method).toUpperCase();
  if (init.headers) headers = new Headers(init.headers);
  if (init.body !== undefined) body = init.body;
  if (init.mode) mode = init.mode;
  if (init.credentials) credentials = init.credentials;
  if (init.signal) signal = init.signal;
  if (init.keepalive) keepalive = true;
  const target = resolveURL(url);
  if (!target) throw new TypeError(`Failed to execute 'fetch': Invalid URL '${url}'.`);
  if (signal && signal.aborted) throw signal.reason ?? domException("The operation was aborted.", "AbortError");
  if (/^(data|blob):/i.test(target)) return readLocal(target, { method, headers, body });
  if (!/^https?:/i.test(target)) throw new TypeError("Failed to fetch");
  if ((method === "GET" || method === "HEAD") && body != null) throw new TypeError("Request with GET/HEAD method cannot have body.");
  const encoded = await bodyBytes(body);
  if (encoded.type && !headers.has("content-type")) headers.set("content-type", encoded.type);
  const request = {
    kind: "fetch",
    url: target,
    method,
    headers: Array.from(headers.entries()),
    body: encoded.bytes ? encoded.bytes.buffer : null,
    mode,
    credentials,
    keepalive,
  };
  const answer = hostFetch(request, encoded.bytes ? [encoded.bytes.buffer] : []);
  const got = signal
    ? await Promise.race([
        answer,
        new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason ?? domException("The operation was aborted.", "AbortError")), { once: true })),
      ])
    : await answer;
  return makeResponse(got, method);
}

/** `navigator.sendBeacon`. */
export function beacon(url, data) {
  const target = resolveURL(url);
  if (!target || !/^https?:/i.test(target)) return;
  bodyBytes(data).then(({ bytes, type }) => {
    hostFetch(
      {
        kind: "fetch",
        url: target,
        method: "POST",
        headers: type ? [["content-type", type]] : [],
        body: bytes ? bytes.buffer : null,
        mode: "no-cors",
        credentials: "include",
        keepalive: true,
      },
      bytes ? [bytes.buffer] : [],
    ).catch(() => {});
  });
}

// ------------------------------------------------------------------ XMLHttpRequest

const STATES = { UNSENT: 0, OPENED: 1, HEADERS_RECEIVED: 2, LOADING: 3, DONE: 4 };

export class XMLHttpRequestEventTarget extends EventTarget {}
defineHandlers(XMLHttpRequestEventTarget.prototype, ["loadstart", "progress", "abort", "error", "load", "timeout", "loadend"]);

export class XMLHttpRequest extends XMLHttpRequestEventTarget {
  constructor() {
    super();
    this._reset();
    this.upload = new XMLHttpRequestEventTarget();
    this.timeout = 0;
    this.withCredentials = false;
    this.responseType = "";
  }
  _reset() {
    this._state = 0;
    this._method = "GET";
    this._url = "";
    this._headers = new Headers();
    this._answer = null;
    this._sent = false;
    this._aborted = false;
    this._mime = null;
  }
  get readyState() {
    return this._state;
  }
  get status() {
    return this._answer && this._state >= 2 ? this._answer.status : 0;
  }
  get statusText() {
    return this._answer && this._state >= 2 ? this._answer.statusText || "" : "";
  }
  get responseURL() {
    return this._answer ? this._answer.url : "";
  }
  get responseText() {
    if (this.responseType !== "" && this.responseType !== "text") throw domException("The value is only accessible if the object's 'responseType' is '' or 'text'.", "InvalidStateError");
    if (!this._answer || this._state < 3) return "";
    return (this._text ??= new TextDecoder().decode(this._answer.body || new ArrayBuffer(0)));
  }
  get responseXML() {
    return null;
  }
  get response() {
    if (!this._answer || this._state < 4) return this.responseType === "" || this.responseType === "text" ? this.responseText : null;
    const bytes = this._answer.body || new ArrayBuffer(0);
    switch (this.responseType) {
      case "arraybuffer":
        return bytes;
      case "blob":
        return new Blob([bytes], { type: this.getResponseHeader("content-type") || "" });
      case "json":
        try {
          return JSON.parse(new TextDecoder().decode(bytes));
        } catch {
          return null;
        }
      case "document":
        return null;
      default:
        return this.responseText;
    }
  }
  open(method, url, async = true) {
    if (async === false) throw domException("Synchronous requests are unavailable in RAST Web.", "InvalidAccessError");
    const target = resolveURL(url);
    if (!target) throw domException(`'${url}' is not a valid URL.`, "SyntaxError");
    this._reset();
    this._method = String(method).toUpperCase();
    this._url = target;
    this._state = 1;
    this._fire("readystatechange");
  }
  setRequestHeader(name, value) {
    if (this._state !== 1 || this._sent) throw domException("The object's state must be OPENED.", "InvalidStateError");
    const had = this._headers.get(name);
    this._headers.set(name, had ? `${had}, ${value}` : String(value));
  }
  overrideMimeType(mime) {
    this._mime = String(mime);
  }
  getResponseHeader(name) {
    if (!this._answer || this._state < 2) return null;
    const lower = String(name).toLowerCase();
    const values = (this._answer.headers || []).filter(([n]) => n.toLowerCase() === lower).map(([, v]) => v);
    return values.length ? values.join(", ") : null;
  }
  getAllResponseHeaders() {
    if (!this._answer || this._state < 2) return "";
    return (this._answer.headers || []).map(([n, v]) => `${n.toLowerCase()}: ${v}`).join("\r\n") + ((this._answer.headers || []).length ? "\r\n" : "");
  }
  abort() {
    if (this._state === 0 || this._state === 4 || !this._sent) {
      this._state = 0;
      return;
    }
    this._aborted = true;
    this._state = 4;
    this._fire("readystatechange");
    this._progress("abort");
    this._progress("loadend");
    this._state = 0;
  }
  send(body = null) {
    if (this._state !== 1 || this._sent) throw domException("The object's state must be OPENED.", "InvalidStateError");
    this._sent = true;
    const method = this._method;
    const run = async () => {
      this._progress("loadstart");
      let timer = 0;
      try {
        const encoded = await bodyBytes(method === "GET" || method === "HEAD" ? null : body);
        if (encoded.type && !this._headers.has("content-type")) this._headers.set("content-type", encoded.type);
        const request = hostFetch(
          {
            kind: "fetch",
            url: this._url,
            method,
            headers: Array.from(this._headers.entries()),
            body: encoded.bytes ? encoded.bytes.buffer : null,
            mode: "cors",
            credentials: this.withCredentials ? "include" : "same-origin",
          },
          encoded.bytes ? [encoded.bytes.buffer] : [],
        );
        const answer = this.timeout > 0 ? await Promise.race([request, new Promise((_, reject) => (timer = setTimeout(() => reject(new Error("timeout")), this.timeout)))]) : await request;
        clearTimeout(timer);
        if (this._aborted) return;
        if (answer.responseType === "opaque") throw new TypeError("Failed to fetch");
        this._answer = answer;
        this._text = undefined;
        this._state = 2;
        this._fire("readystatechange");
        this._state = 3;
        this._fire("readystatechange");
        const size = answer.body ? answer.body.byteLength : 0;
        this._progress("progress", size, size);
        this._state = 4;
        this._fire("readystatechange");
        this._progress("load", size, size);
        this._progress("loadend", size, size);
      } catch (error) {
        clearTimeout(timer);
        if (this._aborted) return;
        this._state = 4;
        this._answer = null;
        this._fire("readystatechange");
        this._progress(error && error.message === "timeout" ? "timeout" : "error");
        this._progress("loadend");
      }
    };
    void run();
  }
  _fire(type) {
    dispatch(this, new Event(type));
  }
  _progress(type, loaded = 0, total = 0) {
    dispatch(this, new ProgressEvent(type, { lengthComputable: total > 0, loaded, total }));
  }
}
defineHandlers(XMLHttpRequest.prototype, ["readystatechange"]);
for (const [name, value] of Object.entries(STATES)) {
  Object.defineProperty(XMLHttpRequest, name, { value });
  Object.defineProperty(XMLHttpRequest.prototype, name, { value });
}

// ------------------------------------------------------------------ unavailable connections

/** WebSockets: the connection closes at once (RAST Web relays none yet). */
export class WebSocket extends EventTarget {
  constructor(url, protocols) {
    super();
    const target = resolveURL(String(url).replace(/^http/i, "ws"));
    if (!target || !/^wss?:/i.test(target)) throw domException(`The URL '${url}' is invalid.`, "SyntaxError");
    this.url = target;
    this.protocol = "";
    this.extensions = "";
    this.binaryType = "blob";
    this.bufferedAmount = 0;
    this._state = 0;
    void protocols;
    setTimeout(() => {
      this._state = 3;
      dispatch(this, new Event("error"));
      dispatch(this, new CloseEvent("close", { wasClean: false, code: 1006, reason: "" }));
    }, 0);
  }
  get readyState() {
    return this._state;
  }
  send() {
    if (this._state === 0) throw domException("Still in CONNECTING state.", "InvalidStateError");
  }
  close() {
    this._state = 3;
  }
}
defineHandlers(WebSocket.prototype, ["open", "message", "error", "close"]);
Object.assign(WebSocket, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 });

export class EventSource extends EventTarget {
  constructor(url, init) {
    super();
    this.url = resolveURL(url) || String(url);
    this.withCredentials = !!(init && init.withCredentials);
    this._state = 0;
    setTimeout(() => {
      this._state = 2;
      dispatch(this, new Event("error"));
    }, 0);
  }
  get readyState() {
    return this._state;
  }
  close() {
    this._state = 2;
  }
}
defineHandlers(EventSource.prototype, ["open", "message", "error"]);
Object.assign(EventSource, { CONNECTING: 0, OPEN: 1, CLOSED: 2 });

/** Workers a page starts: they never answer (an `error` says so). */
export class Worker extends EventTarget {
  constructor() {
    super();
    setTimeout(() => dispatch(this, new Event("error")), 0);
  }
  postMessage() {}
  terminate() {}
}
defineHandlers(Worker.prototype, ["message", "messageerror", "error"]);
export class SharedWorker extends EventTarget {
  constructor() {
    super();
    this.port = { postMessage() {}, start() {}, close() {}, addEventListener() {}, removeEventListener() {}, onmessage: null };
    setTimeout(() => dispatch(this, new Event("error")), 0);
  }
}
