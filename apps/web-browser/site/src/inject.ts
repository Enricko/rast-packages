// This browser's part in every website's page: it starts the page layer
// there, ties the page to its tab, and does what the frame around the page
// keeps the browser from doing itself: new tabs, closing them, and the keys
// of a browser.
//
// Parts of this file follow scramjet-controller 0.1.0 by Mercury Workshop
// (AGPL-3.0-only), which this one replaces.

import {
  CookieJar,
  ScramjetClient,
  setWasm,
  type ScramjetContext,
  type TrackedHistoryState,
} from "@mercuryworkshop/scramjet";
import type { ProxyTransport } from "@mercuryworkshop/proxy-transports";
import type { Page, Tab } from "./controller";
import { TAB } from "./controller-names";
import { completeLooks } from "./looks";
import type { FromPage } from "./messages";
import { giveSockets } from "./page-socket";
import { pageInterface, type PageStart } from "./scripts";
import { CLIENT, clientOf, frameOf, isScript, Neighbours, originOf, wallStorage, wallWindows } from "./walls";

type AnyWindow = Window & typeof globalThis & Record<PropertyKey, unknown>;

const HOLDER = "$rastBrowser";

function tabOf(target: Window): { tab: Tab; top: boolean } | null {
  try {
    for (let current = target; ; current = current.parent) {
      const tab = frameOf(current)?.[TAB] as Tab | undefined;
      if (tab) return { tab, top: current === target };
      if (current.parent === current) return null;
    }
  } catch {
    return null; // past the browser's own page
  }
}

/** How the tab's page came to be: a step on, a page in place of another, or a step through the history. */
function arrival(own: AnyWindow): "new" | "same" | "moved" {
  const navigation = (own as { navigation?: { activation?: { navigationType?: string } } }).navigation;
  const [entry] = own.performance.getEntriesByType("navigation") as PerformanceNavigationTiming[];
  switch (navigation?.activation?.navigationType ?? entry?.type) {
    case "replace":
    case "reload":
      return "same";
    case "traverse":
    case "back_forward":
      return "moved";
    default:
      return "new";
  }
}

function enter(own: AnyWindow, start: PageStart): ScramjetClient {
  const found = tabOf(own);
  if (!found) throw new Error("this page belongs to no tab");
  const { tab, top } = found;
  const { controller } = tab;
  setWasm(controller.wasm);

  // Kept before the page layer puts its own in their place.
  const kept: { local?: Storage; session?: Storage } = {};
  try {
    kept.local = own.localStorage;
    kept.session = own.sessionStorage;
  } catch {
    // This browser keeps nothing for pages in frames.
  }

  saysWhereItGoes(own, tab, top);
  const came = arrival(own);
  const go = own === (globalThis as unknown) ? null : ownWay(own); // before the page layer has its say on such functions

  const jar = new CookieJar();
  const { config } = controller;
  const context: ScramjetContext = {
    config,
    prefix: tab.prefix,
    cookieJar: jar,
    interface: pageInterface(tab.prefix, config),
  };
  let page: Page;
  const transport: ProxyTransport = {
    ready: true,
    init: async () => {},
    request: (url, method, body, headers) => controller.network.request(url, method, body, headers),
    connect: () => {
      throw new Error("WebSockets go another way");
    },
  };
  const client = new ScramjetClient(own, {
    context,
    transport,
    sendSetCookie: async (cookies) => {
      for (const { cookie } of cookies) controller.setFromPage(page, cookie);
    },
    shouldBlockMessageEvent: () => false,
    hookSubcontext: (inner) => enter(inner as unknown as AnyWindow, { headers: [], history: [] as TrackedHistoryState[] }),
    initHeaders: start.headers,
    history: start.history,
  });
  belongsTo(client, tab, clientOf(top ? tab.opened?.opener : own.parent));
  if (go) leadsItself(client, go);
  page = { window: own, client, jar, tab, top, sockets: new Set() };
  controller.enter(page);
  controller.refresh(page);

  const neighbours = new Neighbours(client, own, controller.windows, (to, address) => controller.send(to, address, client.url));
  const wrap = client.wrapfn;
  client.wrapfn = (value: unknown) => neighbours.guard(wrap(value) as unknown);
  // Two functions of ours in place of the page layer's. Messages say who
  // sends them: it takes the receiver for the sender when a message is a text.
  const { wrappostmessagefn: name, trysetfn } = config.globals;
  config.globals.wrappostmessagefn = `${name}$unused`;
  config.globals.trysetfn = `${trysetfn}$unused`;
  try {
    client.hook();
  } finally {
    Object.assign(config.globals, { wrappostmessagefn: name, trysetfn });
  }
  // And `location = "…"` leads to a website's address: it hands the browser what the page wrote.
  Object.defineProperty(own, trysetfn, {
    value: (left: unknown, sign: string, right: unknown) => {
      if (left !== own.location) return false;
      client.url = sign === "=" ? String(right) : `${client.url.href}${right}`;
      return true;
    },
  });
  Object.defineProperty(own, name, {
    value: (target: { postMessage?: unknown } | null | undefined) => {
      if (!target || typeof target.postMessage !== "function") return target;
      if (controller.windows.has(target)) {
        return { postMessage: (...args: unknown[]) => neighbours.post(target as unknown as Window, args) };
      }
      return { postMessage: (target.postMessage as (...args: unknown[]) => unknown).bind(target) };
    },
  });
  // Scripts in addresses begin with the site that wrote them
  // (`scripts/build-site.mjs`): they run in pages of that site alone.
  Object.defineProperty(own, "$rast$from", {
    value: (origin: string) => {
      if (origin === originOf(own)) return;
      throw new own.DOMException("This script is of another site", "SecurityError");
    },
  });
  giveSockets(own, () => client.url.href, (url, protocols, events) => {
    const socket = controller.socket(new URL(originOf(own)), url, protocols, {
      ...events,
      close: (...why) => {
        page.sockets.delete(end);
        events.close(...why);
      },
    });
    const end = (): void => socket.close(1001);
    page.sockets.add(end);
    return socket;
  });
  wallWindows(client, own, neighbours);
  wallStorage(client, own, kept);
  completeLooks(client, own);
  steadyVideo(client, own);
  storageAccess(own);
  signsInByItself(own);
  opensTabs(client, own, page, neighbours);
  keys(own, tab, controller.say);
  if (top) tabsOwnPage(client, own, page, neighbours, came);
  return client;
}

type Go = (how: "assign" | "replace" | "hash", to: string) => void;

/** A function by which another window leads itself; none where scripts are off (a picture, a text). */
function ownWay(own: AnyWindow): Go | null {
  try {
    return new own.Function("how", "to", "if (how === 'hash') location.hash = to; else location[how](to);") as Go;
  } catch {
    return null;
  }
}

/**
 * A window that another page's scripts made ready: for the browser it would
 * be that page which leads this one, and the frame around the pages lets
 * none lead another's tab. So it goes by a function of its own.
 */
function leadsItself(client: ScramjetClient, go: Go): void {
  const { get } = Object.getOwnPropertyDescriptor(ScramjetClient.prototype, "url")!;
  Object.defineProperty(client, "url", {
    get: () => get!.call(client) as URL,
    set: (to: string | URL) => go("assign", client.rewriteUrl(to)),
  });
  const shown = client.locationProxy as Location;
  client.locationProxy = Object.create(shown, {
    assign: { value: (to: string) => go("assign", client.rewriteUrl(to)) },
    replace: { value: (to: string) => go("replace", client.rewriteUrl(to)) },
    hash: { get: () => shown.hash, set: (to: string) => go("hash", String(to)) },
  });
}

/** A blank page is of the page that made it: what it names is looked for from there. */
function belongsTo(client: ScramjetClient, tab: Tab, maker: ScramjetClient | undefined): void {
  // Once its opener writes in it, it goes by the opener's address, which is of another tab.
  const { unrewriteUrl } = client;
  client.unrewriteUrl = (url) => unrewriteUrl.call(client, tab.mine(String(url)));
  if (!maker) return;
  const { meta } = client;
  const [origin, base] = [new URL(maker.meta.origin), new URL(maker.meta.base)];
  const unlessBlank = (own: URL, made: URL): URL => (own.protocol === "about:" ? made : own);
  client.meta = Object.defineProperties({} as typeof meta, {
    ...Object.getOwnPropertyDescriptors(meta),
    origin: { get: () => unlessBlank(meta.origin, origin) },
    base: { get: () => unlessBlank(meta.base, base) },
  });
}

/**
 * YouTube's page in a frame crashed Chrome 158: its scroll bar, together
 * with a rounded frame that hides what overflows, trips Chrome's drawing.
 * The page scrolls the same way without asking for the bar.
 */
function steadyVideo(client: ScramjetClient, own: AnyWindow): void {
  if (!/(^|\.)youtube\.com$/.test(client.url.hostname)) return;
  const style = own.document.createElement("style");
  style.textContent = "body{overflow-y:auto!important}";
  (own.document.head ?? own.document.documentElement)?.append(style);
}

/** Cookies of a site in a frame are ours to hand out: it has what it asks for here. */
function storageAccess(own: AnyWindow): void {
  const { prototype } = own.Document;
  for (const [name, answer] of [["requestStorageAccess", undefined], ["hasStorageAccess", true]] as const) {
    Object.defineProperty(prototype, name, {
      value: () => own.Promise.resolve(answer),
      configurable: true,
      enumerable: true,
      writable: true,
    });
  }
}

/**
 * The browser's own ways to sign in go by a page's real address, which is
 * ours: passkeys, its account picker, its kept passwords. A website that
 * finds none of them offers its other ways.
 */
function signsInByItself(own: AnyWindow): void {
  for (const name of Object.getOwnPropertyNames(own)) {
    if (/^(PublicKey|Identity|Password|Federated|Digital|OTP)Credential|^IdentityProvider$|^Authenticator\w*Response$/.test(name)) {
      Reflect.deleteProperty(own, name);
    }
  }
}

/** Tell the tab where its page, or a frame in it, is about to go. (The page layer takes the navigation API away from pages.) */
function saysWhereItGoes(own: AnyWindow, tab: Tab, top: boolean): void {
  const { navigation } = own as { navigation?: EventTarget };
  navigation?.addEventListener("navigate", (event) => {
    const { url } = (event as Event & { destination: { url: string } }).destination;
    if (url.startsWith(tab.prefix.href)) tab.hears(url, !top);
  });
}

/** A window of the tab's page by its name, when there is one. */
function named(root: Window, name: string): Window | null {
  for (let at = 0; at < root.length; at++) {
    const inner = (root as unknown as Window[])[at];
    try {
      if (inner.name === name) return inner;
      const deeper = named(inner, name);
      if (deeper) return deeper;
    } catch {
      // Not one of ours.
    }
  }
  return null;
}

/** Whether a page asks for a small window of its own, as for a sign-in, and not for a tab. */
function isSmall(features: string): boolean {
  const said = features.toLowerCase().split(/[\s,]+/).filter((one) => one && !/^no(opener|referrer)/.test(one));
  return said.length > 0 && !said.some((one) => /^popup=(0|no|false)$/.test(one));
}

function opensTabs(client: ScramjetClient, own: AnyWindow, page: Page, neighbours: Neighbours): void {
  const { tab } = page;
  const { controller } = tab;

  /** This page, for the site a link of it leads to; none when the page wants it so. */
  const from = (rel: string): URL | undefined =>
    /\bnoreferrer\b/i.test(rel) || client.meta.referrerPolicy === "no-referrer" ? undefined : client.url;
  /** A tab for an address; its window when the page is to know it. */
  const open = (address: string | null, name: string, knows: boolean, by: URL | undefined, front = true, small = false): Window | null => {
    const inner = controller.popup(tab, knows ? own : null, name, front, small);
    const target = inner.element.contentWindow!;
    if (knows) client.init.hookSubcontext(target as unknown as Parameters<typeof client.init.hookSubcontext>[0]);
    if (address !== null) inner.go(address, by);
    return knows ? target : null;
  };
  /**
   * Where a link or form with this target leads: where the browser takes it
   * by itself, this window under a name the browser has for another one, a
   * window we send there, or a new tab.
   */
  const lead = (target: string): "here" | "self" | "new" | Window => {
    const word = target.toLowerCase();
    if (word === "" || word === "_self") return "here";
    if (word === "_blank") return "new";
    const outermost = tab.element.contentWindow!;
    if (target === tab.name || word === "_top" || word === "_unfencedtop") return own === outermost ? "self" : outermost;
    if (word === "_parent") return own === outermost ? "self" : own.parent;
    if (named(own, target)) return "here";
    const found = named(outermost, target) ?? controller.namedTab(target);
    return found === own ? "self" : (found ?? "new");
  };
  const targetOf = (element: Element | null): string =>
    (element?.getAttribute("target") ?? own.document.querySelector("base[target]")?.getAttribute("target") ?? "").trim();

  /** A script in an address runs in a window of its own site, and in no other. */
  const runIn = (to: Window | "new" | "self", script: string): void => {
    if (typeof to !== "string" && neighbours.near(to)) clientOf(to)!.url = script;
  };

  const linkOf = (event: Event): HTMLAnchorElement | undefined =>
    event
      .composedPath()
      .find((one) => one instanceof own.Element && /^(a|area)$/i.test(one.localName) && one.hasAttribute("href")) as
      | HTMLAnchorElement
      | undefined;

  /** What we do once the page let a click or a form go on, and how to put back what kept the browser from it. */
  interface Plan {
    restore(): void;
    act(): void;
  }
  const plans = new WeakMap<Event, Plan>();
  /** Plan for an event as its page's scripts hear it, and again when they are done: they may choose otherwise. */
  const plan = (event: Event, make: () => Plan | null): void => {
    const before = plans.get(event);
    before?.restore();
    const next = make() ?? { restore() {}, act() {} };
    plans.set(event, next);
    if (before) return;
    own.setTimeout(() => {
      const { restore, act } = plans.get(event)!;
      restore();
      if (!event.defaultPrevented) act();
    }, 0);
  };

  const followed = (event: MouseEvent): void => {
    const link = linkOf(event);
    if (!link || event.button > 1) return;
    plan(event, () => {
      if (event.button === 0 && link.hasAttribute("download")) return null;
      const { href } = link; // as the page sees it
      const script = isScript(link.getAttribute("href") ?? "");
      if (!script && !/^(https?|blob):/i.test(href)) return null;
      const aside = event.button === 1 || event.metaKey || event.ctrlKey || event.shiftKey;
      const target = targetOf(link);
      const to = aside ? "new" : lead(target);
      if (to === "here") return null;
      if (to === "self") return { restore: controller.retarget(link, "target", "_self"), act() {} };
      const knows = !aside && /\bopener\b/i.test(link.rel) && !/\bno(opener|referrer)\b/i.test(link.rel);
      const by = from(link.rel);
      return {
        // The frame around the page lets the browser open no window by itself.
        restore: controller.retarget(link, "target", "_blank"),
        act: () => {
          if (script) runIn(to, link.getAttribute("href")!);
          else if (to !== "new") controller.send(to, href, by);
          else if (event.isTrusted || own.navigator.userActivation?.isActive) {
            open(href, target.startsWith("_") ? "" : target, knows, by, !aside || event.shiftKey);
          }
        },
      };
    });
  };

  /** Where a form is about to go, unless the browser takes it there by itself. */
  const sent = (form: HTMLFormElement, button: HTMLElement | null): Plan | null => {
    const read = (name: string): string | null => button?.getAttribute(`form${name}`) ?? form.getAttribute(name);
    const target = button?.getAttribute("formtarget") ?? targetOf(form);
    const to = /^dialog$/i.test(read("method") ?? "") ? "here" : lead(target);
    if (to === "here") return null;
    const instead = to === "self" ? "_self" : "_blank";
    const restore = button?.hasAttribute("formtarget")
      ? controller.retarget(button, "formtarget", instead)
      : controller.retarget(form, "target", instead);
    const act = (): void => {
      const action = read("action") ?? "";
      if (isScript(action)) runIn(to, action);
      if (isScript(action) || to === "self" || (to === "new" && !own.navigator.userActivation?.isActive)) return;
      controller.submit(form, button, to === "new" ? controller.popup(tab, null, target.startsWith("_") ? "" : target) : to);
    };
    return { restore, act };
  };
  const submitted = (event: SubmitEvent): void =>
    plan(event, () => sent(event.target as HTMLFormElement, event.submitter));

  // What a link saves the browser would ask the server for, past our service
  // worker: it is ours to do, once the page's own scripts have heard the click.
  const armed = new WeakMap<Event, () => void>();
  const save = (event: Event, link: HTMLAnchorElement): void => {
    const restore = armed.get(event);
    if (!restore) return;
    armed.delete(event);
    restore();
    if (event.defaultPrevented) return;
    event.preventDefault();
    const { href } = link;
    const near = /^data:/i.test(href) || new URL(href).origin === originOf(own);
    // Browsers save from the page's own site; elsewhere it is a link as any other.
    if (near) controller.save(tab, href, link.download, client.url);
    else controller.send(own, href, from(link.rel));
  };
  const saves = (event: MouseEvent): void => {
    const link = linkOf(event);
    if (!link || event.button !== 0 || !/^(https?|blob|data):/i.test(link.href)) return;
    const last = event.eventPhase === own.Event.BUBBLING_PHASE;
    if (!armed.has(event) && link.hasAttribute("download") && !event.defaultPrevented) {
      armed.set(event, last ? () => {} : controller.disarm(link));
      if (!last) own.setTimeout(() => save(event, link), 0); // when the page keeps the click from coming up here
    }
    if (last) save(event, link);
  };
  own.addEventListener("click", saves, true);
  own.addEventListener("click", saves);
  // A link outside the page's document is clicked by scripts alone, and no click of it passes here.
  const loose = (target: unknown): void => {
    if (!(target instanceof own.HTMLAnchorElement) || target.isConnected) return;
    for (const heard of [saves, followed]) target.addEventListener("click", heard, { capture: true, once: true });
  };
  client.RawProxy(own.HTMLElement.prototype, "click", {
    apply(context) {
      loose(context.this);
    },
  });
  client.RawProxy(own.EventTarget.prototype, "dispatchEvent", {
    apply(context) {
      if ((context.args[0] as Event | undefined)?.type === "click") loose(context.this);
    },
  });
  for (const capture of [true, false]) {
    own.addEventListener("click", followed, capture);
    own.addEventListener("auxclick", followed, capture);
    own.addEventListener("submit", submitted, capture);
  }
  // A form that a script sends says nothing before.
  client.RawProxy(own.HTMLFormElement.prototype, "submit", {
    apply(context) {
      const next = sent(context.this as HTMLFormElement, null);
      if (!next) return;
      context.call();
      next.restore();
      next.act();
    },
  });

  /** An address as the page means it. */
  const full = (address: string): string => {
    try {
      return new URL(address, client.meta.base).href;
    } catch {
      throw new own.DOMException(`Unable to open a window with invalid URL '${address}'.`, "SyntaxError");
    }
  };
  client.RawProxy(own, "open", {
    apply(context) {
      const [address, target, features] = context.args as [unknown, unknown, unknown];
      const name = target === undefined || target === null ? "_blank" : String(target);
      const blank = address === undefined || address === null || /^(about:blank)?$/.test(String(address));
      const url = blank ? null : full(String(address));
      const script = url !== null && isScript(url);
      const where = named(own, name) ?? lead(name);
      if (where === "here" || where === "self") {
        if (url !== null) client.url = url;
        context.return(own);
        return;
      }
      if (where !== "new") {
        if (script) runIn(where, url);
        else if (url !== null) controller.send(where, url, from(String(features ?? "")));
        context.return(neighbours.guard(where));
        return;
      }
      // As browsers do: a tab opens for something the person did.
      if (!own.navigator.userActivation?.isActive) {
        context.return(null);
        return;
      }
      const said = String(features ?? "");
      const knows = !/\bno(opener|referrer)\b/i.test(said);
      const inner = open(script ? null : url, name.startsWith("_") ? "" : name, knows, from(said), true, isSmall(said));
      context.return(inner && (neighbours.knows(inner) ? neighbours.leaving(inner) : neighbours.guard(inner)));
    },
  });
}

/** What only the tab's own page has: its place in the history, and a window that closes. */
function tabsOwnPage(
  client: ScramjetClient,
  own: AnyWindow,
  page: Page,
  neighbours: Neighbours,
  came: "new" | "same" | "moved",
): void {
  const { tab } = page;
  tab.visited(client.url.href, came);
  client.RawProxy(own.History.prototype, "pushState", {
    apply(context) {
      const result = context.call();
      tab.visited(client.url.href, "new");
      context.return(result);
    },
  });
  client.RawProxy(own.History.prototype, "replaceState", {
    apply(context) {
      const result = context.call();
      tab.visited(client.url.href, "same");
      context.return(result);
    },
  });
  own.addEventListener("popstate", () => tab.visited(client.url.href, "moved"), true);
  own.addEventListener("hashchange", () => tab.visited(client.url.href, "new"), true);

  // The frame's real name is ours.
  Object.defineProperty(own, "name", {
    get: () => tab.windowName,
    set: (value) => (tab.windowName = String(value)),
    configurable: true,
    enumerable: true,
  });
  const opener = tab.opened?.opener ?? null;
  let shown: unknown = opener;
  Object.defineProperty(own, "opener", {
    get: () => (shown === opener && opener ? neighbours.guard(opener) : shown),
    set: (value) => (shown = value),
    configurable: true,
    enumerable: true,
  });
  if (tab.opened) {
    Object.defineProperty(own, "close", {
      value: () => tab.controller.closedByPage(tab),
      configurable: true,
      enumerable: true,
      writable: true,
    });
  }
}

/** The keys of a browser, pressed while a page has the keyboard. */
function keys(own: AnyWindow, tab: Tab, say: (message: FromPage) => void): void {
  const mac = /mac|iphone|ipad/i.test(own.navigator.platform);
  own.addEventListener(
    "keydown",
    (event) => {
      if (!event.isTrusted) return;
      tab.touched();
      const main = mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
      const key = event.key.toLowerCase();
      const plain = !event.altKey && !event.shiftKey;
      let act: (() => void) | null = null;
      if ((main && !event.altKey && key === "r") || (key === "f5" && plain && !main)) act = () => tab.reload();
      else if (main && plain && key === "l") act = () => say({ is: "key", key: "address" });
      else if (main && plain && key === "t") act = () => say({ is: "key", key: "new" });
      else if (main && plain && key === "w") act = () => say({ is: "key", key: "close" });
      else if (event.ctrlKey && !event.altKey && key === "tab") {
        act = () => say({ is: "key", key: event.shiftKey ? "previous" : "next" });
      } else if (mac ? main && plain && key === "[" : event.altKey && key === "arrowleft") act = () => tab.back();
      else if (mac ? main && plain && key === "]" : event.altKey && key === "arrowright") act = () => tab.forward();
      if (!act) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      act();
    },
    true,
  );
  own.addEventListener("pointerdown", () => tab.touched(), { capture: true, passive: true });
}

/** The page's first script (`scripts.ts`) calls this once. */
(globalThis as Record<string, unknown>)[HOLDER] = (start: PageStart): void => {
  delete (globalThis as Record<string, unknown>)[HOLDER];
  for (const script of document.querySelectorAll("script[scramjet-injected]")) script.remove();
  const own = globalThis as unknown as AnyWindow;
  const known = (own as unknown as Record<symbol, ScramjetClient | undefined>)[CLIENT];
  if (known) {
    // The page that opened this window was here before its document.
    known.syncDocumentInit({ initHeaders: start.headers, history: start.history });
    const found = tabOf(own);
    for (const page of found?.tab.controller.pages ?? []) {
      if (page.window !== own) continue;
      found!.tab.controller.refresh(page);
      if (page.top) found!.tab.visited(known.url.href, "new");
    }
    return;
  }
  enter(own, start);
};
