// The tabs of one RAST Browser window at one of its addresses, and
// everything their pages ask for. Every request of a website's page comes
// here (through the service worker), is checked by the rules a browser
// keeps between websites, and leaves through the relay.
//
// Parts of this file follow scramjet-controller 0.1.0 by Mercury Workshop
// (AGPL-3.0-only), which this one replaces.

import {
  defaultConfig,
  Plugin,
  rewriteUrl,
  ScramjetFetchHandler,
  ScramjetHeaders,
  setWasm,
  type FetchHooks,
  type ScramjetClient,
  type ScramjetConfig,
  type ScramjetContext,
  type ScramjetFetchParsed,
  type ScramjetFetchRequest,
  type CookieJar,
} from "@mercuryworkshop/scramjet";
import { BareResponse, type ProxyTransport } from "@mercuryworkshop/proxy-transports";
import { getDomain } from "tldts";
import { DiskShelf, HttpCache, type Way } from "./cache";
import { BLIND, TAB, XHR } from "./controller-names";
import { SiteJar } from "./cookies";
import { addedHeaders, asksFirst, header, mayAsk, mayRead, preflightAge, readable, type RawHeaders } from "./cors";
import { mayFrame } from "./framing";
import { isLocalhost, type FromPage, type Place, type TabState } from "./messages";
import { refreshes } from "./moving";
import { Unreachable, type Network } from "./network";
import { notice, reason } from "./notices";
import { FAILED, pour, type Asked, type Head } from "./pour";
import { attachment, fileName, isAttached, isShown } from "./saving";
import { pageInterface, PREFIX, WORKER_WASM } from "./scripts";
import type { OpenedSocket, SocketEvents } from "./sockets";
import { End } from "./wire";
import { originOf } from "./walls";
import { answerWorkers } from "./worker-line";

/**
 * What a website's page may do for real, in the browser that draws it:
 * everything it loads has an address here, so scripts and their requests
 * have no reason to leave. (Pictures, styles, fonts and films may name
 * their own address: the service worker leads them here.) index.html says
 * the same, for the windows that websites open.
 */
const WALL = [
  "default-src 'self' blob: data: 'unsafe-inline' 'unsafe-eval'",
  "connect-src 'self' blob: data:",
  "style-src * blob: data: 'unsafe-inline'",
  "img-src * blob: data:",
  "font-src * blob: data:",
  "media-src * blob: data: mediastream:",
  "frame-src 'self' blob: data:",
  "form-action 'self' javascript:",
  "base-uri 'self'",
].join("; ");
/**
 * Pictures and data shown as a page run no scripts: ours are not in them.
 * (`unsafe-eval` starts none of theirs. The page layer needs it to make
 * such a page's window ready for the page around it.)
 */
const NO_SCRIPTS = `${WALL}; script-src 'unsafe-eval'; object-src 'none'`;

/**
 * What an answer that becomes a page (or a worker) may tell the browser.
 * The others are policies for a site's own address, and here all sites
 * share one: `Document-Isolation-Policy`, say, would shut a page off from
 * its own tab.
 */
const TOLD = new Set([
  "cache-control",
  "content-disposition",
  "content-language",
  "content-type",
  "last-modified",
  "link",
  "referrer-policy",
  "refresh",
  "server-timing",
  "x-content-type-options",
]);

/** Answers that name another address to go on to. */
const MOVED = new Set([301, 302, 303, 307, 308]);
/** So many of them in a row go round in circles. (Browsers give up after 20, and not all of them say so.) */
const STEPS = 18;

/** `Accept-Language` as browsers write it. */
const LANGUAGES = navigator.languages
  .map((one, at) => (at === 0 ? one : `${one};q=${Math.max(0.1, 1 - at / 10).toFixed(1)}`))
  .join(",");

/** Says what else is known of a request on its way through the page layer; it goes no further than the cache. */
const WAY = "x-rast-way";

/** A request the rules between websites refuse; the page hears of a network error. */
class Refused extends Error {}

/** An address without the part of the page it names. */
const plain = (address: string): string => address.split("#")[0];

/** A page in a tab (or in a frame of it), while it is open. */
export interface Page {
  window: Window;
  client: ScramjetClient;
  jar: CookieJar;
  tab: Tab;
  /** The tab's own page, not one in a frame. */
  top: boolean;
  /** Its open WebSockets end with it. */
  sockets: Set<() => void>;
}

/** What a page's script asks another site for. */
interface Ask {
  origin: string;
  mode: "cors" | "no-cors" | "same-origin";
  credentials: boolean;
}

/** How a page opened a tab. */
interface Opened {
  /** The page's window, when the new page is to know it. */
  opener: Window | null;
  /** The name it gave the tab's window. */
  name: string;
  /** The site a blank page in the tab belongs to. */
  origin: string;
  /** A small window of a program on localhost: a website it leads to opens here, so that it can answer (a sign-in). */
  stays: boolean;
}

/** Where a tab, or a frame in it, is about to go. */
interface Coming {
  framed: boolean;
  /** Set for what is to be saved: the name to save it under (its own, when this one is empty). */
  save: string | null;
  /** The address that answered with the way here, when one did, and how many there were. */
  led?: string;
  steps?: number;
}

/** One place in a tab's history. */
interface Visit {
  url: string;
  /** The person did something there; a page they were only led through is left out of Back. */
  touched: boolean;
}

export type Say = (message: FromPage) => void;

/** The site a host belongs to, as cookies see it. */
export function siteOf(host: string): string {
  return getDomain(host, { allowPrivateDomains: true }) ?? host;
}

export class Controller {
  readonly id = crypto.randomUUID().replace(/-/g, "").slice(0, 12);
  readonly config: ScramjetConfig;
  readonly jar = new SiteJar();
  readonly cache: HttpCache;
  readonly tabs = new Map<string, Tab>();
  /** Closed a moment ago: the last word of their pages may still be on its way. */
  private readonly closed = new Set<Tab>();
  readonly pages = new Set<Page>();
  /** Every window a website's page runs in. */
  readonly windows = new WeakSet<object>();
  private preflights = new Map<string, number>();
  private wasmScript: string | null = null;
  private shown: string | null = null;

  constructor(
    readonly place: Place,
    readonly network: Network,
    readonly wasm: Uint8Array,
    readonly say: Say,
    private readonly space: HTMLElement,
  ) {
    setWasm(wasm);
    // What programs on localhost serve stays in memory: it changes often.
    this.cache = new HttpCache((...asked) => network.request(...asked), place === "web" ? new DiskShelf() : null);
    this.config = structuredClone(defaultConfig);
    // A page goes on where the page layer stumbles, as in its own shell.
    this.config.flags.allowFailedIntercepts = true;
    this.config.maskedfiles = ["inject.js", "scramjet.js", WORKER_WASM];
    answerWorkers(this.id, (from, ...rest) => this.socket(from, ...rest));
    setInterval(() => {
      for (const tab of this.tabs.values()) tab.look();
    }, 700);
  }

  /** Answer the requests the service worker hands over. */
  answerTo(worker: ServiceWorker): void {
    const channel = new MessageChannel();
    channel.port1.onmessage = (event: MessageEvent<Asked>) => void this.answer(event.data, event.ports[0]);
    worker.postMessage({ hello: this.id }, [channel.port2]);
  }

  private async answer(asked: Asked, port: MessagePort): Promise<void> {
    const [, name, ...rest] = new URL(asked.url).pathname.slice(PREFIX.length).split("/");
    const tab = [...this.tabs.values(), ...this.closed].find((one) => one.name === name);
    if (!tab || (asked.opens && this.closed.has(tab))) {
      port.postMessage(FAILED);
      return;
    }
    if (rest.join("/") === WORKER_WASM) {
      port.postMessage(this.workerWasm());
      return;
    }
    const answer = await tab.fetch(asked);
    if (answer === FAILED) {
      port.postMessage(FAILED);
      return;
    }
    const { body, ...head } = answer;
    if (body instanceof ReadableStream) {
      port.postMessage({ ...head, body: null, follows: true } satisfies Head);
      await pour(body, port);
    } else {
      port.postMessage({ ...head, body, follows: false } satisfies Head);
    }
  }

  /** The page layer's WebAssembly for workers, which take scripts only. */
  private workerWasm(): Head {
    if (!this.wasmScript) {
      let text = "";
      for (let at = 0; at < this.wasm.length; at += 0x8000) {
        text += String.fromCharCode(...this.wasm.subarray(at, at + 0x8000));
      }
      this.wasmScript = `self.WASM='${btoa(text)}';`;
    }
    const headers: RawHeaders = [["content-type", "text/javascript"]];
    return { status: 200, statusText: "", headers, body: this.wasmScript, follows: false };
  }

  // ---------------------------------------------------------------- tabs

  open(id: string, url: string): void {
    const tab = this.tabs.get(id) ?? this.add(id, null);
    tab.touched(); // the person goes on from here: Back leads to it
    tab.mayReach(new URL(url).origin);
    tab.go(url);
  }

  private add(id: string, opened: Opened | null): Tab {
    const tab = new Tab(this, id, opened);
    this.tabs.set(id, tab);
    this.space.append(tab.element);
    return tab;
  }

  /** A page opens a tab of its own. `opener` is the page's window, when the new page is to know it. */
  popup(from: Tab, opener: Window | null, name: string, front = true, small = false): Tab {
    const origin = opener ? originOf(opener) : "null";
    const stays = this.place === "local" && opener !== null && small;
    const tab = this.add(`${from.id}-${crypto.randomUUID().slice(0, 8)}`, { opener, name, origin, stays });
    if (stays) tab.mayReach(origin);
    this.say({ is: "opened", tab: tab.id, from: from.id, front });
    tab.tell();
    return tab;
  }

  /** The window of a tab that pages opened under this name. */
  namedTab(name: string): Window | null {
    for (const tab of this.tabs.values()) if (tab.opened?.name === name) return tab.element.contentWindow;
    return null;
  }

  /** Send a window of ours to an address, for a page that may not do it itself. */
  send(to: Window, url: string, from?: URL): void {
    for (const tab of this.tabs.values()) {
      if (tab.element.contentWindow !== to) continue;
      tab.go(url, from);
      return;
    }
    for (const page of this.pages) {
      if (page.window !== to) continue;
      const address = page.tab.addressOf(url, from, true);
      page.tab.expect(address, true, null, from);
      to.location.href = address;
      return;
    }
  }

  /** Send a page's form to another of our windows, as the browser would. */
  submit(form: HTMLFormElement, button: HTMLElement | null, into: Tab | Window): void {
    const read = (element: Element, name: string): string | null =>
      Element.prototype.getAttribute.call(element, name) as string | null;
    const said = (name: string): string | null => (button && read(button, `form${name}`)) ?? read(form, name);
    const inner = form.ownerDocument.defaultView as Window & typeof globalThis;
    const from = [...this.pages].find((page) => page.window === inner);
    if (!from) return;
    const to = into instanceof Tab ? into.element.contentWindow! : into;
    const tab = [...this.tabs.values()].find((one) => one.element.contentWindow === to);
    const { prefix } = tab ?? from.tab;
    const action = new URL(said("action") || inner.location.href, location.href).href.replace(from.tab.prefix.href, prefix.href);
    const copy = document.createElement("form");
    copy.action = action;
    copy.method = said("method") ?? "get";
    copy.enctype = said("enctype") ?? "application/x-www-form-urlencoded";
    copy.hidden = true;
    const fields = [...new inner.FormData(form, button)];
    for (const [name, value] of fields) {
      if (typeof value === "string") {
        const field = document.createElement("textarea");
        field.name = name;
        field.value = value;
        copy.append(field);
      } else {
        const field = document.createElement("input");
        field.type = "file";
        field.name = name;
        const files = new DataTransfer();
        if (value.name || value.size > 0) files.items.add(value);
        field.files = files.files;
        copy.append(field);
      }
    }
    document.body.append(copy);
    // The answer's address: a form that asks puts its fields there.
    const address = new URL(action);
    if (copy.method === "get" && /^https?:$/.test(address.protocol)) {
      address.search = new URLSearchParams(fields.map(([name, value]) => [name, typeof value === "string" ? value : value.name])).toString();
    }
    (tab ?? from.tab).expect(address.href, !tab, null, from.client.url);
    // Pages have names of their own for their windows, or none: this one is
    // real, and for a moment.
    const { get, set } = Object.getOwnPropertyDescriptor(window, "name")!;
    const before = get!.call(to) as string;
    copy.target = `rast-${crypto.randomUUID()}`;
    set!.call(to, copy.target);
    HTMLFormElement.prototype.submit.call(copy);
    set!.call(to, before);
    copy.remove();
  }

  /** Give a link or a form another target than its page did. What it gives puts the page's back. */
  retarget(element: Element, name: "target" | "formtarget", target: string): () => void {
    const { getAttribute, setAttribute, removeAttribute } = Element.prototype;
    const before = getAttribute.call(element, name);
    setAttribute.call(element, name, target);
    return () => {
      if (getAttribute.call(element, name) !== target) return; // the page chose another meanwhile
      if (before === null) removeAttribute.call(element, name);
      else setAttribute.call(element, name, before);
    };
  }

  /** Keep the browser from following a link by itself while its click is heard. What it gives puts the link back. */
  disarm(link: Element): () => void {
    const { getAttribute, setAttribute, removeAttribute } = Element.prototype;
    const name = getAttribute.call(link, "download");
    removeAttribute.call(link, "download");
    // The frame around the page lets no window open: so nothing happens.
    const restore = this.retarget(link, "target", "_blank");
    return () => {
      restore();
      if (name !== null && getAttribute.call(link, "download") === null) setAttribute.call(link, "download", name);
    };
  }

  /** Save on this device what a page's link leads to. The browser would ask the server for it, past our service worker. */
  save(tab: Tab, url: string, name: string, from: URL): void {
    if (/^(blob|data):/i.test(url)) {
      const link = document.createElement("a");
      // The page knows its blobs by its own site's name.
      link.href = /^blob:/i.test(url) ? `blob:${location.origin}${new URL(url.slice(5)).pathname}` : url;
      link.download = name || fileName(new URL(url));
      link.click();
      return;
    }
    // A frame nobody sees asks for it, and the browser saves what comes.
    const frame = document.createElement("iframe");
    frame.hidden = true;
    frame.src = tab.saves(url, name, from);
    document.body.append(frame);
    setTimeout(() => frame.remove(), 600_000);
  }

  /** A page closed the window it is in: its tab goes. */
  closedByPage(tab: Tab): void {
    setTimeout(() => {
      if (!this.tabs.has(tab.id)) return;
      this.close(tab.id);
      this.say({ is: "closed", tab: tab.id });
    }, 0);
  }

  show(id: string | null): void {
    this.shown = id;
    for (const tab of this.tabs.values()) tab.element.classList.toggle("shown", tab.id === id);
    const tab = id ? this.tabs.get(id) : undefined;
    tab?.element.focus();
  }

  close(id: string): void {
    const tab = this.tabs.get(id);
    if (!tab) return;
    this.tabs.delete(id);
    for (const page of [...this.pages]) if (page.tab === tab) this.leave(page);
    this.closed.add(tab);
    setTimeout(() => this.closed.delete(tab), 10_000);
    tab.element.remove();
    if (this.shown === id) this.shown = null;
  }

  // --------------------------------------------------------------- pages

  enter(page: Page): void {
    this.pages.add(page);
    this.windows.add(page.window);
    page.window.addEventListener("pagehide", () => this.leave(page));
  }

  private leave(page: Page): void {
    this.pages.delete(page);
    for (const close of page.sockets) close();
    page.sockets.clear();
  }

  /** Give a page the cookies its scripts may read now. */
  refresh(page: Page): void {
    let host = "";
    try {
      host = page.client.url.hostname;
    } catch {
      return; // it is on its way out
    }
    page.jar.load(this.jar.forPage(host));
  }

  /** Forget the cookies of one site. */
  forgetSite(site: string): void {
    this.jar.forgetWhere((domain) => siteOf(domain) === site);
    this.cookiesChanged([site]);
  }

  /** Cookies of these hosts changed (none named: all of them). */
  cookiesChanged(hosts: string[]): void {
    const sites = new Set(hosts.map(siteOf));
    for (const page of this.pages) {
      if (hosts.length === 0 || sites.has(siteOf(page.client.url.hostname))) this.refresh(page);
    }
  }

  setFromPage(page: Page, text: string): void {
    const url = page.client.url;
    this.jar.setFromPage(text, url);
    this.cookiesChanged([url.hostname]);
  }

  /** A WebSocket for a page at `from`, with the cookies of the site it goes to. */
  socket(from: URL, url: URL, protocols: string[], events: SocketEvents): OpenedSocket {
    if (isLocalhost(url.hostname) && !(this.place === "local" && isLocalhost(from.hostname))) {
      queueMicrotask(() => {
        events.error();
        events.close(1006, "", false);
      });
      return { send() {}, close() {}, waiting: () => 0 };
    }
    const target = new URL(url.href.replace(/^ws/, "http"));
    const near = siteOf(from.hostname) === siteOf(target.hostname);
    const cookies = this.jar.getCookies(target, false, near ? "strict" : "cross-site");
    const headers: RawHeaders = [
      ["Origin", from.origin],
      ["User-Agent", navigator.userAgent],
      ["Accept-Language", LANGUAGES],
    ];
    if (cookies) headers.push(["Cookie", cookies]);
    return this.network.socket(url, protocols, headers, {
      ...events,
      open: (protocol, answered) => {
        const set = answered.filter(([name]) => name.toLowerCase() === "set-cookie");
        for (const [, cookie] of set) this.jar.setCookies(cookie, target);
        if (set.length > 0) this.cookiesChanged([target.hostname]);
        events.open(protocol, answered);
      },
    });
  }

  /** Ask the other site before a request that may change something there. */
  async agreed(url: URL, ask: Ask, method: string, headers: RawHeaders): Promise<boolean> {
    const key = JSON.stringify([ask.origin, ask.credentials, url.href, method, addedHeaders(headers)]);
    if ((this.preflights.get(key) ?? 0) > Date.now()) return true;
    const added = addedHeaders(headers);
    const question: RawHeaders = [
      ["Accept", "*/*"],
      ["Origin", ask.origin],
      ["Access-Control-Request-Method", method],
    ];
    if (added.length > 0) question.push(["Access-Control-Request-Headers", added.join(",")]);
    const answer = await this.network.request(url, "OPTIONS", null, question);
    if (answer.body instanceof ReadableStream) void answer.body.cancel().catch(() => {});
    if (!mayAsk(answer, ask.origin, ask.credentials, method, headers)) return false;
    if (this.preflights.size > 500) this.preflights.clear();
    this.preflights.set(key, Date.now() + preflightAge(answer.headers) * 1000);
    return true;
  }
}

type Before<K extends keyof FetchHooks> = FetchHooks[K]["context"];
type Props<K extends keyof FetchHooks> = FetchHooks[K]["props"];
type Answer = Omit<Head, "body" | "follows"> & { body: ReadableStream<Uint8Array> | Head["body"] };

export class Tab {
  readonly element = document.createElement("iframe");
  /** In its addresses, and as its frame's name. */
  readonly name = crypto.randomUUID().replace(/-/g, "").slice(0, 12);
  readonly prefix: URL;
  /** `window.name` of the tab's page. */
  windowName: string;
  private readonly handler: ScramjetFetchHandler;
  /** Addresses the tab itself, or a frame in its page, said it goes to, from where and when. */
  private readonly expected = new Map<string, Coming & { from: URL | null; at: number }>();
  /** Pages on their way. */
  private readonly coming = new Map<string, Coming>();
  /** Pages to save as they are: the type they came with. */
  private readonly whole = new WeakMap<ScramjetFetchRequest, string>();
  private readonly asks = new WeakMap<ScramjetFetchRequest, Ask>();
  private readonly reached = new Set<string>();
  private visits: Visit[] = [];
  private at = -1;
  /** The place in the history the tab is on its way to. */
  private going: number | null = null;
  /** The site of the page in it, or of the one that comes. */
  private site = "";
  /** The next page is asked for anew, not taken from the cache. */
  private renew = false;
  private state: TabState = { url: "", title: "", icon: null, loading: false, back: false, forward: false };
  private said = "";
  private icons = new Map<string, string | null>();

  constructor(
    readonly controller: Controller,
    readonly id: string,
    /** Set when a page opened it. */
    readonly opened: Opened | null,
  ) {
    this.prefix = new URL(`${PREFIX}${controller.id}/${this.name}/`, location.href);
    this.windowName = opened?.name ?? "";
    this.element.name = this.name;
    this.element.allow = "autoplay; fullscreen; encrypted-media; picture-in-picture; clipboard-write";
    this.element.addEventListener("load", () => this.loaded());
    (this.element as unknown as Record<symbol, Tab>)[TAB] = this;
    this.handler = new ScramjetFetchHandler({
      context: this.context(),
      transport: this.transport(),
      crossOriginIsolated: self.crossOriginIsolated,
      sendSetCookie: async (cookies) => controller.cookiesChanged(cookies.map(({ url }) => url.hostname)),
      fetchBlobUrl: async (url) => BareResponse.fromNativeResponse(await fetch(url)),
      fetchDataUrl: async (url) => BareResponse.fromNativeResponse(await fetch(url)),
    });
    const { fetch: hooks } = this.handler.hooks;
    const plugin = new Plugin("rast-browser");
    plugin.tap(hooks.intercept, (context, props) => this.asked(context, props));
    plugin.tap(hooks.request, (context, props) => this.leaving(context, props));
    plugin.tap(hooks.preresponse, (context, props) => this.arrived(context, props));
    plugin.tap(hooks.response, (context, props) => this.ready(context, props));
  }

  private context(): ScramjetContext {
    const { config, jar } = this.controller;
    return { config, prefix: this.prefix, cookieJar: jar, interface: pageInterface(this.prefix, config) };
  }

  /** The way out for this tab's pages: through the cache. */
  private transport(): ProxyTransport {
    const { cache, network } = this.controller;
    return {
      ready: true,
      init: async () => {},
      connect: () => network.connect(),
      request: (url, method, body, headers, signal) => {
        const said = headers.find(([name]) => name === WAY)?.[1] ?? "  ";
        const [site, mode, destination] = said.split(" ") as [string, RequestCache, RequestDestination];
        const way: Way = { site, mode, destination };
        return cache.request(way, url, method, body, headers.filter(([name]) => name !== WAY), signal);
      },
    };
  }

  // ------------------------------------------------------------- history

  /** An address of ours as one of this tab, where it is another's: a page written by its opener goes by the opener's. */
  mine(address: string): string {
    const all = `${location.origin}${PREFIX}${this.controller.id}/`;
    return address.startsWith(all) ? this.prefix.href + address.slice(all.length).replace(/^[^/]*\//, "") : address;
  }

  /** The address here of a website's address, for the tab or a frame in it; `from` is the page that leads there. */
  addressOf(url: string, from?: URL, framed = false): string {
    const here = from ?? new URL(location.href);
    // The page layer brands the addresses it made itself; ours is a plain one.
    const meta = { origin: here, base: here } as unknown as Parameters<typeof rewriteUrl>[2];
    return rewriteUrl(url, this.handler.context, meta, framed ? { isIframe: "1" } : undefined);
  }

  /** The website's address in one of this tab's, or null where it is no website's. */
  private website(address: string): URL | null {
    if (!address.startsWith(this.prefix.href)) return null;
    try {
      const url = new URL(decodeURIComponent(address.slice(this.prefix.href.length).split(/[?#]/)[0]));
      return url.protocol === "https:" || url.protocol === "http:" ? url : null;
    } catch {
      return null;
    }
  }

  /** Go to an address; `from` is the page that leads there. */
  go(url: string, from?: URL): void {
    this.set({ loading: true });
    const address = this.addressOf(url);
    this.expect(address, false, null, from);
    this.element.src = address;
  }

  /** Where to ask for something that is to be saved. */
  saves(url: string, name: string, from: URL): string {
    const address = this.addressOf(url);
    this.expect(address, true, name, from);
    return address;
  }

  /** The tab, or a frame in its page, is about to go to this address of ours. */
  expect(address: string, framed: boolean, save: string | null = null, from: URL | null = null): void {
    if (this.expected.size > 100) this.expected.clear();
    this.expected.set(plain(address), { framed, save, from, at: Date.now() });
  }

  /** The page in it, or a frame's, hears where it goes: who sent it there may have said more already. */
  hears(address: string, framed: boolean): void {
    const known = this.expected.get(plain(address));
    if (!known || Date.now() - known.at > 1000) this.expect(address, framed);
  }

  /** The tab's own page, when a website's script can run in it. */
  private get page(): Page | undefined {
    for (const page of this.controller.pages) if (page.tab === this && page.top) return page;
    return undefined;
  }

  private loaded(): void {
    this.set({ loading: false });
    if (this.page) return;
    // A picture, a text or a notice of ours: no script in it says where it is.
    try {
      const { href } = this.element.contentWindow!.location;
      if (!href.startsWith(this.prefix.href)) return;
      const [address, hash] = href.slice(this.prefix.href.length).split("#");
      this.visited(decodeURIComponent(address.split("?")[0]) + (hash ? `#${hash}` : ""), "new");
    } catch {
      // A page the browser itself shows.
    }
  }

  back(): void {
    this.move(this.at - 1);
  }

  forward(): void {
    this.move(this.at + 1);
  }

  private move(to: number): void {
    const visit = this.visits[to];
    if (!visit) return;
    this.going = to;
    this.go(visit.url);
  }

  reload(): void {
    this.set({ loading: true });
    this.renew = true;
    this.going = this.at;
    if (this.at < 0) this.element.contentWindow?.location.reload();
    else this.go(this.visits[this.at].url);
  }

  stop(): void {
    this.element.contentWindow?.stop();
    this.set({ loading: false });
  }

  /** The person did something in the page. */
  touched(): void {
    const visit = this.visits[this.at];
    if (visit) visit.touched = true;
  }

  /** The tab's page is at `url` now: a new page, or one that changed its own address. */
  visited(url: string, how: "new" | "same" | "moved"): void {
    if (url.startsWith("about:")) return;
    const here = this.visits[this.at];
    // Another site is not told what this one kept there.
    if (here && !this.opened && siteOf(new URL(url).hostname) !== siteOf(new URL(here.url).hostname)) this.windowName = "";
    if (this.going !== null) {
      this.at = this.going;
      this.going = null;
      this.visits[this.at].url = url;
    } else if (how === "moved" && this.visits[this.at - 1]?.url === url) {
      this.at -= 1; // the browser's own Back
    } else if (how === "moved" && this.visits[this.at + 1]?.url === url) {
      this.at += 1;
    } else if (here && (how === "same" || here.url === url || !here.touched)) {
      here.url = url;
    } else {
      this.visits = [...this.visits.slice(0, this.at + 1), { url, touched: false }].slice(-100);
      this.at = this.visits.length - 1;
    }
    this.set({ url, back: this.at > 0, forward: this.at < this.visits.length - 1 });
  }

  // --------------------------------------------------------------- state

  private set(change: Partial<TabState>): void {
    this.state = { ...this.state, ...change };
    if (JSON.stringify(this.state) !== this.said) this.tell();
  }

  /** Tell the window what the tab shows. */
  tell(): void {
    this.said = JSON.stringify(this.state);
    this.controller.say({ is: "tab", tab: this.id, state: this.state });
  }

  /** Look at the page's title and picture. */
  look(): void {
    let page: Document | null = null;
    try {
      page = this.element.contentDocument;
    } catch {
      return; // a page the browser itself shows
    }
    if (!page) return;
    this.set({ title: page.title.trim().slice(0, 200) });
    if (page.readyState === "loading" || !this.state.url) return;
    const links = [...page.querySelectorAll<HTMLLinkElement>('link[rel~="icon" i][href]')];
    const link = links.find((one) => /32|48|64/.test(one.getAttribute("sizes") ?? "")) ?? links[0];
    const raw = link?.getAttribute("href");
    const address = raw?.startsWith(this.prefix.href)
      ? decodeURIComponent(raw.slice(this.prefix.href.length).split("?")[0])
      : new URL("/favicon.ico", this.state.url).href;
    if (raw?.startsWith("data:image/")) this.set({ icon: raw.length < 40_000 ? raw : null });
    else if (this.icons.has(address)) this.set({ icon: this.icons.get(address)! });
    else void this.icon(address);
  }

  private async icon(address: string): Promise<void> {
    this.icons.set(address, null);
    try {
      let url = new URL(address);
      for (let hop = 0; hop < 4 && (url.protocol === "https:" || url.protocol === "http:"); hop++) {
        const way: Way = { site: this.site, mode: "default", destination: "image" };
        const answer = await this.controller.cache.request(way, url, "GET", null, [["Accept", "image/*"]]);
        const next = header(answer.headers, "location");
        const response = new Response(answer.body as BodyInit | null);
        if (answer.status >= 300 && answer.status < 400 && next) {
          void response.body?.cancel().catch(() => {});
          url = new URL(next, url);
          continue;
        }
        const type = header(answer.headers, "content-type")?.split(";")[0].trim() ?? "";
        const bytes = await response.arrayBuffer();
        if (answer.status !== 200 || !type.startsWith("image/") || bytes.byteLength > 30_000) return;
        let text = "";
        for (const byte of new Uint8Array(bytes)) text += String.fromCharCode(byte);
        this.icons.set(address, `data:${type};base64,${btoa(text)}`);
        return;
      }
    } catch {
      // A tab without a picture is fine.
    }
  }

  // ------------------------------------------------------------ requests

  async fetch(asked: Asked): Promise<Answer | typeof FAILED> {
    if (this.handler.trackedClients.size > 300) {
      for (const id of [...this.handler.trackedClients.keys()].slice(0, 100)) this.handler.trackedClients.delete(id);
    }
    const url = new URL(asked.url);
    // A page we lead somewhere for another one says so, as the browser would.
    const from = asked.opens ? this.expected.get(plain(url.href))?.from : null;
    try {
      const answer = await this.handler.handleFetch({
        rawUrl: url,
        rawReferrer: from ? this.addressOf(from.href) : asked.referrer ? this.mine(asked.referrer) : null,
        rawDestination: asked.destination,
        mode: asked.mode,
        referrer: asked.referrer,
        method: asked.method,
        body: asked.body,
        cache: asked.cache,
        initialHeaders: ScramjetHeaders.fromRawHeaders(asked.headers),
        rawClientUrl: asked.clientUrl && !from ? new URL(this.mine(asked.clientUrl)) : undefined,
        clientId: asked.client,
      });
      const inside = url.pathname.slice(this.prefix.pathname.length);
      if (/^(blob|data):/.test(inside)) {
        // What a page made itself passes by the hooks below.
        const worker = asked.destination === "worker" || asked.destination === "sharedworker";
        const coming = asked.opens ? this.comes(asked.client, url.href, url.searchParams.has("$iframe")) : null;
        if (coming || worker) this.dress(new URL(inside), answer.headers, answer.status, coming);
      }
      return {
        status: answer.status,
        statusText: answer.statusText,
        headers: answer.headers.toRawHeaders(),
        body: answer.body as Answer["body"],
      };
    } catch (error) {
      if (!asked.opens) return FAILED;
      const save = this.coming.get(asked.client)?.save ?? null;
      if (save !== null) this.controller.say({ is: "unsaved", name: save });
      return this.failed(url, error);
    }
  }

  /** A page that did not come: say why, in its place. */
  private failed(address: URL, error: unknown): Answer {
    const path = address.pathname.slice(this.prefix.pathname.length);
    let url: URL;
    try {
      url = new URL(decodeURIComponent(path));
    } catch {
      return this.notice(notice("This address does not open", "Check it for a typing mistake."), 400);
    }
    const end = error instanceof Unreachable ? error.end : End.Broken;
    const [title, text] = reason(url, end, isLocalhost(url.hostname));
    return this.notice(notice(title, text, address.href), 502);
  }

  private notice(html: string, status: number): Answer {
    const headers: RawHeaders = [
      ["content-type", "text/html; charset=utf-8"],
      ["content-security-policy", "default-src 'none'; style-src 'unsafe-inline'"],
    ];
    return { status, statusText: "", headers, body: html };
  }

  /** Where a page that is asked for goes: into the tab, or into a frame of its page. */
  private comes(client: string, address: string, isIframe: boolean): Coming {
    // It stays what it was through redirects.
    const known = this.coming.get(client);
    if (known) return known;
    const said = this.expected.get(plain(address));
    this.expected.delete(plain(address));
    const coming: Coming = { framed: isIframe, save: null };
    if (said && Date.now() - said.at < 10_000) {
      coming.framed ||= said.framed;
      coming.save = said.save;
    } else if (!isIframe) {
      // A page says where it goes, where browsers let it (the navigation
      // API); so this one is for a frame, such as a form's hidden one. The
      // blank page of a new window says nothing.
      const { page } = this;
      coming.framed = "navigation" in window && page !== undefined && !page.client.url.href.startsWith("about:");
    }
    if (this.coming.size > 300) this.coming.clear();
    this.coming.set(client, coming);
    return coming;
  }

  private comingOf({ request, parsed }: { request: ScramjetFetchRequest; parsed: ScramjetFetchParsed }): Coming {
    return this.comes(request.clientId, request.rawUrl.href, parsed.isIframe === true);
  }

  private inFrame(context: { request: ScramjetFetchRequest; parsed: ScramjetFetchParsed }): boolean {
    return this.comingOf(context).framed;
  }

  private static opens(parsed: ScramjetFetchParsed): boolean {
    return parsed.destination === "document" || parsed.destination === "iframe";
  }

  /** A request, before anything is done for it. */
  private asked(context: Before<"intercept">, props: Props<"intercept">): void {
    const { parsed } = context;
    if (!Tab.opens(parsed) || this.inFrame(context)) {
      if (isLocalhost(parsed.url.hostname) && !this.isHome(context)) throw new Refused();
      return;
    }
    const { place, say } = this.controller;
    const { led } = this.comingOf(context);
    const home = isLocalhost(parsed.url.hostname);
    if (this.opened?.stays ? !home || this.isReached(parsed.url, led) : home === (place === "local")) {
      this.set({ loading: true });
      return;
    }
    // Websites and localhost have an address each: the window goes on there.
    say({ is: "elsewhere", tab: this.id, url: parsed.url.href, ...(led && { from: led }) });
    this.going = null;
    this.set({ loading: false });
    props.response = { status: 204, statusText: "", headers: new ScramjetHeaders(), body: null as unknown as string };
  }

  /** A program on localhost that the pages of this tab may lead to without a question. */
  mayReach(origin: string): void {
    this.reached.add(origin);
  }

  /**
   * Whether a small window with websites in it may go to this program on
   * localhost: back to the one that opened it or that it came through, and
   * wherever such a program leads it. For others the window asks the person.
   */
  private isReached({ origin }: URL, led: string | undefined): boolean {
    // (A new window is empty: the page that opened it leads it.)
    const by = led ? new URL(led) : this.at < 0 ? null : this.page?.client.url;
    if (by === null || (by && isLocalhost(by.hostname))) this.mayReach(origin);
    return this.reached.has(origin);
  }

  /** Whether a page of localhost asks, and not a website in a frame of one. */
  private isHome({ request, parsed }: Before<"intercept">): boolean {
    const own = (url: URL): boolean => /^https?:$/.test(url.protocol);
    let from = parsed.fetchInitiatorOrigin ? new URL(parsed.fetchInitiatorOrigin) : parsed.clientUrl;
    if (from?.protocol === "blob:") from = new URL(from.origin);
    if (!from || !own(from)) {
      const referrer = request.rawReferrer?.startsWith(this.prefix.href)
        ? request.rawReferrer.slice(this.prefix.href.length).split(/[?#]/)[0]
        : null;
      from = referrer ? new URL(decodeURIComponent(referrer)) : undefined;
    }
    if (from && own(from)) return isLocalhost(from.hostname);
    // A blank frame says nothing: then everything in the tab has to be localhost's.
    return [...this.controller.pages].every(
      ({ tab, client }) => tab !== this || !own(client.url) || isLocalhost(client.url.hostname),
    );
  }

  /** What a page's script wants of another site, or null. */
  private ask({ request, parsed }: { request: ScramjetFetchRequest; parsed: ScramjetFetchParsed }): Ask | null {
    const known = this.asks.get(request);
    if (known) return known;
    if (parsed.destination !== "") return null;
    const origin = parsed.fetchInitiatorOrigin ?? parsed.clientUrl?.origin;
    if (origin && origin === parsed.url.origin && !parsed.crossSiteRedirect) return null;
    // `fetch()` says the mode in the address; the browser knows it of the rest.
    const mode = parsed.fetchMode ?? request.mode;
    const credentials = request.initialHeaders.get(XHR);
    const ask: Ask = {
      origin: origin ?? "null",
      mode: mode === "no-cors" || mode === "same-origin" ? mode : "cors",
      // A beacon always sends them; a script's request only when it says so.
      credentials: parsed.fetchCredentialsInclude || credentials === "include" || (!parsed.fetchMode && mode === "no-cors"),
    };
    this.asks.set(request, ask);
    return ask;
  }

  /** A request, just before it leaves. */
  private async leaving(context: Before<"request">, props: Props<"request">): Promise<void> {
    const ask = this.ask(context);
    let headers = (props.init.headers ?? []).filter(([name]) => name.toLowerCase() !== XHR);
    if (LANGUAGES && header(headers, "accept-language") === null) headers.push(["Accept-Language", LANGUAGES]);
    if (ask) {
      const method = props.init.method ?? "GET";
      if (ask.mode === "same-origin") throw new Refused();
      if (!ask.credentials) headers = headers.filter(([name]) => name.toLowerCase() !== "cookie");
      if (ask.mode === "cors" && asksFirst(method, headers)) {
        if (!(await this.controller.agreed(props.url, ask, method, headers))) throw new Refused();
      }
    }
    // A reload asks again for the page itself; the rest of it as always.
    const own = Tab.opens(context.parsed) && !this.inFrame(context);
    if (own) this.site = siteOf(context.parsed.url.hostname);
    const mode = own && this.renew ? "no-cache" : context.request.cache;
    if (own) this.renew = false;
    headers.push([WAY, `${this.site} ${mode} ${context.parsed.destination}`]);
    props.init.headers = headers;
  }

  /** An answer, before the page layer reads it. */
  private arrived(context: Before<"preresponse">, props: Props<"preresponse">): void {
    const { parsed } = context;
    const { response } = props;
    // Sites sign people out with this one.
    if (/\*|"cookies"/.test(header(response.rawHeaders, "clear-site-data") ?? "")) {
      this.controller.forgetSite(siteOf(parsed.url.hostname));
    }
    const ask = this.ask(context);
    if (ask?.mode === "cors" && !mayRead(response.rawHeaders, ask.origin, ask.credentials)) throw new Refused();
    if (ask?.mode === "cors") response.rawHeaders = readable(response.rawHeaders, ask.credentials);
    if (ask && !ask.credentials) {
      response.rawHeaders = response.rawHeaders.filter(([name]) => name.toLowerCase() !== "set-cookie");
    }
    if (!Tab.opens(parsed)) return;
    if (response.status >= 300 && response.status < 400) {
      // The page layer hands their texts on as they are: they are a way on, or nothing.
      if (!MOVED.has(response.status) || header(response.rawHeaders, "location") === null) throw new Unreachable("nowhere");
      return;
    }
    const { framed, save } = this.comingOf(context);
    const type = header(response.rawHeaders, "content-type") ?? "";
    if (/html/i.test(type) && (save !== null || isAttached(header(response.rawHeaders, "content-disposition")))) {
      // Saved as it is, without the page layer's part in it.
      this.whole.set(context.request, type);
      response.headers.set("content-type", "application/octet-stream");
    }
    const around = parsed.fetchInitiatorOrigin;
    if (framed && save === null && around && !mayFrame(response.rawHeaders, parsed.url, new URL(around))) {
      const text = notice(`${parsed.url.host} stays out of other websites`, "Open it in a tab of its own.");
      const refused = BareResponse.fromNativeResponse(
        new Response(text, { headers: { "content-type": "text/html; charset=utf-8" } }),
      );
      refused.url = parsed.url.href;
      props.response = refused;
    }
  }

  /** An answer, just before the page gets it. */
  private ready(context: Before<"response">, props: Props<"response">): void {
    const { parsed } = context;
    const { headers, status } = props.response;
    const ask = this.ask(context);
    if (parsed.destination === "" && status >= 300 && status < 400 && headers.has("location")) {
      // The next step of a redirect keeps the page's wishes.
      const next = new URL(headers.get("location")!);
      if (parsed.fetchMode) next.searchParams.set("$mode", parsed.fetchMode);
      if (parsed.fetchCredentialsInclude) next.searchParams.set("$cred", "include");
      headers.set("location", next.href);
      return;
    }
    if (ask?.mode === "no-cors") {
      // It may be asked for, not read: the page gets an empty answer.
      const nothing = new ScramjetHeaders();
      nothing.set(BLIND, "1");
      props.response = { status: 200, statusText: "", headers: nothing, body: null as unknown as string };
      return;
    }
    const worker = parsed.destination === "worker" || parsed.destination === "sharedworker";
    if (!worker && !Tab.opens(parsed)) return;
    if (MOVED.has(status) && headers.has("location")) {
      // The browser follows it, and asks here again for the next page.
      const next = this.website(headers.get("location")!);
      if (worker && next?.origin !== parsed.url.origin) throw new Refused();
      if (!next) throw new Unreachable("nowhere");
      if (!worker) {
        const coming = this.comingOf(context);
        coming.led = parsed.url.href;
        coming.steps = (coming.steps ?? 0) + 1;
        if (coming.steps > STEPS) throw new Unreachable("round");
      }
      for (const [name] of headers.toRawHeaders()) if (!/^(location|referrer-policy)$/i.test(name)) headers.delete(name);
      return;
    }
    const type = this.whole.get(context.request);
    if (type) headers.set("content-type", type);
    this.dress(parsed.url, headers, status, worker ? null : this.comingOf(context));
  }

  /** What a page to open (or a worker: `coming` is null) tells the browser that draws it. */
  private dress(url: URL, headers: ScramjetHeaders, status: number, coming: Coming | null): void {
    for (const [name] of headers.toRawHeaders()) if (!TOLD.has(name.toLowerCase())) headers.delete(name);
    if (!coming) {
      headers.set("content-security-policy", WALL);
      return;
    }
    const type = (headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
    headers.set("content-security-policy", type === "text/html" ? WALL : NO_SCRIPTS);
    const later = headers.has("refresh") ? refreshes(headers.get("refresh")!, url) : null;
    if (later?.url) headers.set("refresh", `${later.seconds};url=${this.addressOf(later.url.href, url, coming.framed)}`);
    else if (!later) headers.delete("refresh");
    const { framed, save } = coming;
    const said = headers.get("content-disposition") ?? null;
    const came = status >= 200 && status < 300;
    // (A PDF, too: the browser's own viewer stays away from pages like ours.)
    const file = came && (save !== null || isAttached(said) || (!isShown(type) && !(framed && type === "application/pdf")));
    if (file) headers.set("content-disposition", attachment(said, save || fileName(url)));
    else if (save !== null && status >= 400) this.controller.say({ is: "unsaved", name: save || fileName(url) });
    if (framed || !(file || status === 204 || status === 205)) return;
    this.going = null; // the tab stays where it is
    this.set({ loading: false });
  }
}
