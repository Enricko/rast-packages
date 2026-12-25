// The walls between websites inside a page. The page layer gives every
// website one real address, this browser's, so the browser that draws them
// takes them for one site and lets them reach each other. These put back
// what separates them: a page sees another site's window only from outside,
// a message arrives only where it was sent, and what a site stores is its
// own. They hold for pages as they are written for the web; a page made to
// break the page layer itself is held by the content policy
// (`controller.ts`) and by the relay's rules.

import type { ScramjetClient } from "@mercuryworkshop/scramjet";
import type { Tab } from "./controller";
import { BLIND, TAB, XHR } from "./controller-names";

/** The global names the page layer gives its helpers (`defaultConfig.globals`). */
const PROPERTY = "$scramjet__";
const POLLUTANT = Symbol.for("scramjet realm pollutant");
export const CLIENT = Symbol.for("scramjet client global");

type AnyWindow = Window & typeof globalThis & Record<PropertyKey, unknown>;

/** What a window seen from outside answers itself, even while its page is of the same site. */
const SELF = new Set<PropertyKey>(["window", "self", "frames", "globalThis", "postMessage", "closed"]);

export function clientOf(target: unknown): ScramjetClient | undefined {
  try {
    return (target as Record<symbol, ScramjetClient | undefined> | null | undefined)?.[CLIENT];
  } catch {
    return undefined; // a window the browser itself keeps apart
  }
}

/** The frame a window is in, asked past the page layer. */
export function frameOf(target: Window): (Element & Record<symbol, unknown>) | null {
  const client = clientOf(target);
  const frame = client ? client.descriptors.get("window.frameElement", target) : target.frameElement;
  return frame as (Element & Record<symbol, unknown>) | null;
}

/** Whether an address is a script (`javascript:…`). */
export function isScript(address: string): boolean {
  return URL.canParse(address) && new URL(address).protocol === "javascript:";
}

/** The origin a window's page has among websites. */
export function originOf(target: Window): string {
  let current = target;
  for (let depth = 0; depth < 20; depth++) {
    const client = clientOf(current);
    if (!client) return "null";
    const { href } = client.url;
    if (href.startsWith("blob:")) return new URL(href.slice(5)).origin;
    // A blank page belongs to the one that made it.
    if (!href.startsWith("about:")) return client.url.origin;
    const tab = frameOf(current)?.[TAB] as Tab | undefined;
    if (tab) return tab.opened?.origin ?? "null";
    if (current.parent === current) return "null";
    current = current.parent;
  }
  return "null";
}

/**
 * How one page sees the windows of others. `known` has every window a
 * website's page runs in.
 */
export class Neighbours {
  private readonly far = new WeakMap<object, object>();

  constructor(
    private readonly client: ScramjetClient,
    private readonly own: AnyWindow,
    private readonly known: WeakSet<object>,
    /** Sends another site's window to an address. */
    private readonly send: (to: Window, address: string) => void,
  ) {}

  near(other: Window): boolean {
    try {
      return other === this.own || (clientOf(other) !== undefined && originOf(other) === originOf(this.own));
    } catch {
      return false; // its window is closed
    }
  }

  /**
   * A value the page is about to get: another site's window only from
   * outside. A window it knows from outside stays the same one to it,
   * wherever that goes: pages compare the window that answers them with the
   * one they opened.
   */
  guard<T>(value: T): T {
    if (value === null || typeof value !== "object" || value === (this.own as unknown)) return value;
    if (!this.known.has(value)) return value;
    const given = this.far.get(value);
    if (given) return given as unknown as T;
    return this.near(value as unknown as Window) ? value : (this.outside(value as unknown as Window) as unknown as T);
  }

  /** Whether it is a window with a website's page in it, or a blank one of such a page. */
  knows(value: unknown): value is Window {
    return typeof value === "object" && value !== null && this.known.has(value);
  }

  /** A window that is about to go to another site, or may: from outside at once. */
  leaving(other: Window): Window {
    return this.outside(other) as Window;
  }

  /** The same for a value that is a window, if anything: one the page layer is not in, such as a notice of ours, belongs to no site. */
  guardWindow<T>(value: T): T {
    if (value === null || typeof value !== "object" || this.known.has(value)) return this.guard(value);
    try {
      const { window, document } = value as unknown as AnyWindow;
      if (window !== (value as unknown) || !document) return value;
    } catch {
      return value; // the browser itself keeps it apart
    }
    return this.outside(value as unknown as Window) as unknown as T;
  }

  /** Send a message to a window as the page of `own`, to `target`'s origin alone. */
  post(to: Window, args: unknown[]): void {
    const options = args[1];
    const wanted =
      typeof options === "string"
        ? options
        : ((options as { targetOrigin?: string } | undefined)?.targetOrigin ?? "/");
    if (wanted === "/") {
      if (!this.near(to)) return;
    } else if (wanted !== "*") {
      let origin: string;
      try {
        origin = new URL(wanted).origin;
      } catch {
        throw new this.own.DOMException(`Invalid target origin '${wanted}'`, "SyntaxError");
      }
      if (origin !== originOf(to)) return;
    }
    // The page layer finds out who sends by an object of the sender's.
    Object.defineProperty(to, POLLUTANT, {
      value: new this.own.Object(),
      configurable: true,
      enumerable: false,
      writable: false,
    });
    (to as unknown as { postMessage(...all: unknown[]): void }).postMessage(...args);
  }

  /** The other site's window as browsers show it to strangers. */
  private outside(other: Window): object {
    const made = this.far.get(other);
    if (made) return made;
    const refuse = (): never => {
      throw new this.own.DOMException(
        `Blocked a frame with origin "${originOf(this.own)}" from accessing a cross-origin frame.`,
        "SecurityError",
      );
    };
    const go = (url: unknown): void => {
      const { href } = new URL(String(url), this.client.meta.base);
      if (!isScript(href)) this.send(other, href);
    };
    const place = new this.own.Proxy(
      {},
      {
        get: (_target, name) => (name === "replace" ? go : typeof name === "symbol" ? undefined : refuse()),
        set: (_target, name, value) => (name === "href" ? (go(value), true) : refuse()),
      },
    );
    const plain = (name: PropertyKey): PropertyKey =>
      typeof name === "string" && name.startsWith(PROPERTY) ? name.slice(PROPERTY.length) : name;
    const real = other as unknown as Record<PropertyKey, unknown>;
    const read = (name: PropertyKey): unknown => {
      switch (name) {
        case "window":
        case "self":
        case "frames":
        case "globalThis":
          return outside;
        case "location":
          return place;
        case "parent":
        case "top":
          return this.around(other, name);
        case "opener":
          return null;
        case "closed":
        case "length":
          return real[name];
        case "postMessage":
          return (...args: unknown[]) => this.post(other, args);
        case "close":
        case "focus":
        case "blur":
          return () => (real[name] as () => void).call(other);
        case "then":
        case Symbol.toStringTag:
        case Symbol.hasInstance:
        case Symbol.isConcatSpreadable:
        case Symbol.toPrimitive:
          return undefined;
      }
      if (typeof name === "string" && /^\d+$/.test(name)) return this.guard(real[name]);
      return refuse();
    };
    // The same window may have moved to a page of the same site meanwhile.
    const outside: object = new this.own.Proxy(
      {},
      {
        get: (_target, name) => {
          if (!this.near(other) || SELF.has(plain(name))) return read(plain(name));
          const value = real[name];
          return typeof value === "function" && !("prototype" in value && value.prototype)
            ? (value as (...args: unknown[]) => unknown).bind(other)
            : value;
        },
        set: (_target, name, value) => {
          if (this.near(other)) real[name] = value;
          else if (plain(name) === "location") go(value);
          else refuse();
          return true;
        },
        has: (_target, name) => (this.near(other) ? name in real : ["window", "location", "postMessage"].includes(String(name))),
        getPrototypeOf: () => (this.near(other) ? Object.getPrototypeOf(real) as object : null),
        ownKeys: () => (this.near(other) ? Reflect.ownKeys(real) : []),
        getOwnPropertyDescriptor: (_target, name) => {
          const found = this.near(other) ? Object.getOwnPropertyDescriptor(real, name) : undefined;
          return found && { ...found, configurable: true };
        },
        defineProperty: () => refuse(),
        deleteProperty: () => refuse(),
      },
    );
    this.far.set(other, outside);
    return outside;
  }

  /** The window around another, as far as websites reach. */
  private around(other: Window, name: "parent" | "top"): unknown {
    let current = other;
    for (;;) {
      const up = current.parent;
      if (up === current || !this.known.has(up)) break;
      current = up;
      if (name === "parent") break;
    }
    return this.guard(current);
  }
}

/** Put the walls up between other windows and this page. */
export function wallWindows(client: ScramjetClient, own: AnyWindow, neighbours: Neighbours): void {
  const guarded = { get: (context: { get(): unknown }) => neighbours.guardWindow(context.get()) };
  for (const name of ["HTMLIFrameElement", "HTMLFrameElement", "HTMLObjectElement", "HTMLEmbedElement"] as const) {
    const prototype = (own[name] as { prototype?: object } | undefined)?.prototype;
    if (!prototype) continue;
    const window = Object.getOwnPropertyDescriptor(prototype, "contentWindow")?.get;
    client.RawTrap(prototype, "contentWindow", {
      get(context: { this: Element & { src?: string; data?: string }; get(): unknown }) {
        const other = context.get();
        // The blank page of a frame is there before the site it leads to.
        const { src, data } = context.this;
        const address = src || data || "";
        const leaves = /^https?:/i.test(address) && new URL(address).origin !== originOf(own);
        return leaves && neighbours.knows(other) ? neighbours.leaving(other) : neighbours.guardWindow(other);
      },
    });
    client.RawTrap(prototype, "contentDocument", {
      get(context: { this: object; get(): unknown }) {
        const other: unknown = window?.call(context.this);
        return neighbours.guardWindow(other) === other ? context.get() : null;
      },
    });
  }
  client.RawTrap(own.MessageEvent.prototype, "source", guarded);
  client.RawTrap(own, "frameElement", {
    get: (context: { get(): unknown }) => (neighbours.guard(own.parent) === own.parent ? context.get() : null),
  });
  const around: string[] = [];
  for (let at: Window = own; at.parent !== at && clientOf(at.parent); at = at.parent) around.push(originOf(at.parent));
  Object.defineProperty(client.locationProxy, "ancestorOrigins", {
    value: Object.assign(own.Array.from(around), {
      item: (at: number) => around[at] ?? null,
      contains: (origin: string) => around.includes(origin),
    }),
    configurable: true,
    enumerable: true,
  });
}

/** What a site stores is its own: names carry its origin, and lists show only these. */
export function wallStorage(client: ScramjetClient, own: AnyWindow, kept: { local?: Storage; session?: Storage }): void {
  const origin = (): string => client.url.origin;
  // A blank frame has what the page around it has.
  const host = (): string => client.url.host || originOf(own).replace(/^\w+:\/\//, "");
  for (const [name, real] of [
    ["localStorage", kept.local],
    ["sessionStorage", kept.session],
  ] as const) {
    if (!real) continue;
    Object.defineProperty(own, name, {
      value: storageFor(real, () => `${host()}@`),
      configurable: true,
      enumerable: true,
      writable: false,
    });
  }
  client.RawTrap(own.StorageEvent?.prototype, "storageArea", {
    get(context: { get(): unknown }) {
      const area = context.get();
      return area === kept.local ? own.localStorage : area === kept.session ? own.sessionStorage : area;
    },
  });
  // The page layer names databases and caches by origin when they are
  // opened; these are the ways around that.
  client.RawProxy(own.IDBFactory?.prototype, "deleteDatabase", {
    apply(context) {
      context.args[0] = `${origin()}@${context.args[0]}`;
    },
  });
  const listed = <T>(names: Promise<T[]>, nameOf: (one: T) => string, named: (one: T, name: string) => T): Promise<T[]> =>
    names.then((all) =>
      all
        .filter((one) => nameOf(one).startsWith(`${origin()}@`))
        .map((one) => named(one, nameOf(one).slice(origin().length + 1))),
    );
  client.RawProxy(own.IDBFactory?.prototype, "databases", {
    apply(context) {
      const all = context.call() as Promise<IDBDatabaseInfo[]>;
      context.return(listed(all, (one) => one.name ?? "", (one, name) => ({ ...one, name })));
    },
  });
  client.RawProxy(own.CacheStorage?.prototype, "keys", {
    apply(context) {
      context.return(listed(context.call() as Promise<string[]>, (one) => one, (_one, name) => name));
    },
  });
  client.RawProxy(own, "BroadcastChannel", {
    construct(context) {
      context.args[0] = `${origin()}@${context.args[0]}`;
    },
  });
  if (own.BroadcastChannel) {
    client.RawTrap(own.BroadcastChannel.prototype, "name", {
      get(context) {
        const name = String(context.get());
        return name.slice(name.indexOf("@") + 1);
      },
    });
  }
  client.RawProxy(own.LockManager?.prototype, "request", {
    apply(context) {
      context.args[0] = `${origin()}@${context.args[0]}`;
    },
  });
  client.RawProxy(own.LockManager?.prototype, "query", {
    apply(context) {
      context.return(Promise.resolve({ held: [], pending: [] }));
    },
  });
  // Whether a request carries cookies is said on it: the page here cannot
  // see that by itself.
  blindAnswers(client, own);
  client.RawProxy(own.XMLHttpRequest?.prototype, "send", {
    apply(context) {
      const request = context.this as XMLHttpRequest;
      try {
        client.natives.call(
          "XMLHttpRequest.prototype.setRequestHeader",
          request,
          XHR,
          request.withCredentials ? "include" : "same-origin",
        );
      } catch {
        // Not open: the request itself says so.
      }
    },
  });
}

/** An answer of another site that a page may not read says no more of itself than in any browser. */
function blindAnswers(client: ScramjetClient, own: AnyWindow): void {
  const { prototype } = own.Response;
  const headers = (answer: Response): Headers => client.descriptors.get("Response.prototype.headers", answer) as Headers;
  const blind = (answer: Response): boolean => headers(answer).has(BLIND);
  client.RawTrap(prototype, "type", {
    get(context: { this: Response; get(): unknown }) {
      const type = context.get();
      if (blind(context.this)) return "opaque";
      if (type !== "basic") return type;
      const { url } = context.this;
      return !url || url.startsWith("data:") || new URL(url).origin === client.url.origin ? type : "cors";
    },
  });
  client.RawTrap(prototype, "status", {
    get: (context: { this: Response; get(): unknown }) => (blind(context.this) ? 0 : context.get()),
  });
  client.RawTrap(prototype, "ok", {
    get: (context: { this: Response; get(): unknown }) => !blind(context.this) && context.get(),
  });
}

/** One site's part of the browser's storage. */
export function storageFor(real: Storage, prefix: () => string): Storage {
  const keys = (): string[] => {
    const own = prefix();
    return Object.keys(real)
      .filter((key) => key.startsWith(own))
      .map((key) => key.slice(own.length));
  };
  const methods: Record<string, unknown> = {
    getItem: (key: string) => real.getItem(prefix() + String(key)),
    setItem: (key: string, value: string) => real.setItem(prefix() + String(key), String(value)),
    removeItem: (key: string) => real.removeItem(prefix() + String(key)),
    clear: () => {
      for (const key of keys()) real.removeItem(prefix() + key);
    },
    key: (at: number) => keys()[Number(at) || 0] ?? null,
  };
  const get = (name: PropertyKey): unknown => {
    if (typeof name === "symbol") return Reflect.get(real, name) as unknown;
    const key = String(name);
    if (key === "length") return keys().length;
    if (key in methods) return methods[key];
    const value = real.getItem(prefix() + key);
    if (value !== null) return value;
    return key in Object.prototype ? Reflect.get(Object.prototype, key) : undefined;
  };
  return new Proxy(real, {
    get: (_target, name) => get(name),
    set(_target, name, value) {
      real.setItem(prefix() + String(name), String(value));
      return true;
    },
    has: (_target, name) => typeof name === "string" && (name in methods || real.getItem(prefix() + name) !== null),
    deleteProperty(_target, name) {
      real.removeItem(prefix() + String(name));
      return true;
    },
    defineProperty(_target, name, { value }) {
      real.setItem(prefix() + String(name), String(value));
      return true;
    },
    ownKeys: () => keys(),
    getOwnPropertyDescriptor(_target, name) {
      const value = typeof name === "string" ? real.getItem(prefix() + name) : null;
      if (value === null) return undefined;
      return { value, enumerable: true, configurable: true, writable: true };
    },
  });
}
