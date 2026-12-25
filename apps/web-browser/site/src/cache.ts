// The browser's cache. What the service worker hands to a page the browser
// itself does not keep; so it is kept here, by the rules of RFC 9111.
// Without it every frame of a page would fetch the same script again, and
// every visit would begin from nothing.

import type { TransferrableResponse } from "@mercuryworkshop/proxy-transports";
import { header, type RawHeaders } from "./cors";

type Ask = (
  url: URL,
  method: string,
  body: BodyInit | null,
  headers: RawHeaders,
  signal?: AbortSignal,
) => Promise<TransferrableResponse>;

/** An answer that is kept. */
export interface Kept {
  status: number;
  statusText: string;
  headers: RawHeaders;
  /** What the request said where the answer depends on it (`Vary`). */
  varies: RawHeaders;
  /** When it was made, and for how long it is good; in milliseconds. */
  since: number;
  fresh: number;
  body: Blob;
}

/** Where answers stay between visits. */
export interface Shelf {
  get(key: string): Promise<Kept | null>;
  put(key: string, kept: Kept): void;
  drop(key: string): void;
}

/** What is known of a request besides what is sent. */
export interface Way {
  /** The site of the tab: what one site's pages fetched, another's cannot find out. */
  site: string;
  mode: RequestCache;
  destination: RequestDestination;
}

const DAY = 86_400_000;
/** Largest answer that is kept, and most of them in memory. */
const LARGEST = 16 * 1024 * 1024;
const MEMORY = 64 * 1024 * 1024;
/** A request waits this long for the same one before it. */
const PATIENCE = 10_000;
/** With one of these the page asks for something of its own. */
const OWN = ["range", "if-none-match", "if-modified-since", "if-match", "if-unmodified-since", "if-range"];
/** What is worth a place on the shelf: parts of pages, not what they say. */
const PARTS = new Set<RequestDestination>(["script", "style", "font", "image", "worker", "sharedworker"]);

function directives(headers: RawHeaders): Map<string, string> {
  const found = new Map<string, string>();
  for (const one of (header(headers, "cache-control") ?? "").split(",")) {
    const [name, value = ""] = one.trim().split("=");
    if (name) found.set(name.toLowerCase(), value.replace(/"/g, ""));
  }
  return found;
}

function time(value: string | null): number {
  return value === null ? Number.NaN : Date.parse(value);
}

/** For how long an answer is good without asking again. */
export function lifetime(headers: RawHeaders, now: number): number {
  const said = directives(headers);
  if (said.has("no-cache") || (said.size === 0 && header(headers, "pragma")?.includes("no-cache"))) return 0;
  const age = Number.parseInt(said.get("max-age") ?? "", 10);
  if (Number.isFinite(age)) return Math.max(0, age) * 1000;
  const date = time(header(headers, "date")) || now;
  const expires = header(headers, "expires");
  if (expires !== null) return Math.max(0, (time(expires) || 0) - date);
  const changed = time(header(headers, "last-modified"));
  // Browsers trust what has not changed for long a tenth of that time.
  return Number.isFinite(changed) ? Math.min(DAY, Math.max(0, (date - changed) / 10)) : 0;
}

/** Whether an answer to a plain request may be kept. */
export function mayKeep(status: number, headers: RawHeaders, now: number): boolean {
  const said = directives(headers);
  if (said.has("no-store") || header(headers, "vary")?.includes("*")) return false;
  const explicit = said.has("max-age") || header(headers, "expires") !== null;
  if (![200, 203].includes(status) && !([301, 308, 404, 410].includes(status) && explicit)) return false;
  return lifetime(headers, now) > 0 || header(headers, "etag") !== null || header(headers, "last-modified") !== null;
}

function varying(answer: RawHeaders, asked: RawHeaders): RawHeaders {
  const names = (header(answer, "vary") ?? "").split(",").map((one) => one.trim().toLowerCase());
  return names.filter(Boolean).map((name) => [name, header(asked, name) ?? ""]);
}

function answer(kept: Kept, now: number): TransferrableResponse {
  const age = String(Math.max(0, Math.floor((now - kept.since) / 1000)));
  const headers = kept.headers.filter(([name]) => name.toLowerCase() !== "age");
  return { status: kept.status, statusText: kept.statusText, headers: [...headers, ["age", age]], body: kept.body };
}

export class HttpCache {
  /** By key, the longest unused first. */
  private readonly memory = new Map<string, Kept>();
  private held = 0;
  /** Requests on their way that others of the same address wait for. */
  private readonly flights = new Map<string, Promise<void>>();
  /** Addresses whose answers are never kept: nobody waits for those. */
  private readonly passing = new Set<string>();

  constructor(
    private readonly ask: Ask,
    private readonly shelf: Shelf | null,
    private readonly now: () => number = Date.now,
  ) {}

  async request(
    way: Way,
    url: URL,
    method: string,
    body: BodyInit | null,
    headers: RawHeaders,
    signal?: AbortSignal,
  ): Promise<TransferrableResponse> {
    const key = `${way.site} ${url.href.split("#")[0]}`;
    if (method !== "GET" || way.mode === "no-store" || OWN.some((name) => header(headers, name) !== null)) {
      const given = await this.ask(url, method, body, headers, signal);
      // Something may have changed there.
      if (!["GET", "HEAD", "OPTIONS"].includes(method) && given.status < 400) this.drop(key);
      return given;
    }

    const before = this.passing.has(key) ? undefined : this.flights.get(key);
    if (before) await Promise.race([before, new Promise((go) => setTimeout(go, PATIENCE))]);
    // From here to the end of this turn nobody comes between.
    let land = (): void => {};
    const flight = new Promise<void>((resolve) => (land = resolve));
    if (!this.flights.has(key)) this.flights.set(key, flight);
    const landed = (): void => {
      if (this.flights.get(key) === flight) this.flights.delete(key);
      land();
    };
    const kept = way.mode === "reload" ? null : await this.find(key, headers, way);
    if (kept) {
      const fresh = way.mode !== "no-cache" && this.now() - kept.since < kept.fresh;
      if (fresh || way.mode === "force-cache" || way.mode === "only-if-cached") {
        landed();
        return answer(kept, this.now());
      }
    }

    try {
      const given = await this.ask(url, method, body, kept ? [...headers, ...this.conditions(kept)] : headers, signal);
      if (kept && given.status === 304) {
        const again = this.refreshed(kept, given.headers);
        this.keep(key, again, way);
        landed();
        const cookies = given.headers.filter(([name]) => name.toLowerCase() === "set-cookie");
        const whole = answer(again, this.now());
        return { ...whole, headers: [...whole.headers, ...cookies] };
      }
      const now = this.now();
      if (!mayKeep(given.status, given.headers, now) || !(given.body instanceof ReadableStream)) {
        if (this.passing.size > 1000) this.passing.clear();
        this.passing.add(key);
        if (kept) this.drop(key);
        landed();
        return given;
      }
      this.passing.delete(key);
      const age = Number.parseInt(header(given.headers, "age") ?? "", 10);
      const making = {
        status: given.status,
        statusText: given.statusText,
        headers: given.headers.filter(([name]) => name.toLowerCase() !== "set-cookie"),
        varies: varying(given.headers, headers),
        since: now - (Number.isFinite(age) ? Math.max(0, age) * 1000 : 0),
        fresh: lifetime(given.headers, now),
      };
      const copied = copying(given.body as ReadableStream<Uint8Array>, (whole) => {
        if (whole) this.keep(key, { ...making, body: whole }, way);
        landed();
      });
      return { ...given, body: copied };
    } catch (error) {
      landed();
      throw error;
    }
  }

  private conditions(kept: Kept): RawHeaders {
    const said: RawHeaders = [];
    const tag = header(kept.headers, "etag");
    const changed = header(kept.headers, "last-modified");
    if (tag !== null) said.push(["If-None-Match", tag]);
    if (changed !== null) said.push(["If-Modified-Since", changed]);
    return said;
  }

  private refreshed(kept: Kept, said: RawHeaders): Kept {
    const skip = new Set(["set-cookie", "content-length", "content-encoding", "content-type", "transfer-encoding"]);
    const news = said.filter(([name]) => !skip.has(name.toLowerCase()));
    const names = new Set(news.map(([name]) => name.toLowerCase()));
    const headers = [...kept.headers.filter(([name]) => !names.has(name.toLowerCase())), ...news];
    return { ...kept, headers, since: this.now(), fresh: lifetime(headers, this.now()) };
  }

  private async find(key: string, headers: RawHeaders, way: Way): Promise<Kept | null> {
    const near = this.memory.get(key);
    const kept = near ?? (PARTS.has(way.destination) ? await this.shelf?.get(key) : null);
    if (!kept || kept.varies.some(([name, value]) => (header(headers, name) ?? "") !== value)) return null;
    // It was used last now.
    this.remember(key, kept);
    return kept;
  }

  private keep(key: string, kept: Kept, way: Way): void {
    this.remember(key, kept);
    if (kept.fresh >= 600_000 && PARTS.has(way.destination)) this.shelf?.put(key, kept);
  }

  private remember(key: string, kept: Kept): void {
    this.held += kept.body.size - (this.memory.get(key)?.body.size ?? 0);
    this.memory.delete(key);
    this.memory.set(key, kept);
    for (const [oldest, { body }] of this.memory) {
      if (this.held <= MEMORY) break;
      this.memory.delete(oldest);
      this.held -= body.size;
    }
  }

  private drop(key: string): void {
    this.held -= this.memory.get(key)?.body.size ?? 0;
    this.memory.delete(key);
    this.shelf?.drop(key);
  }

  clear(): void {
    this.memory.clear();
    this.held = 0;
  }
}

/** The same bytes for the page, and at the end the whole for the cache (null when it did not come whole). */
function copying(body: ReadableStream<Uint8Array>, whole: (copy: Blob | null) => void): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let parts: Uint8Array<ArrayBuffer>[] | null = [];
  let size = 0;
  const give = (copy: Blob | null): void => {
    if (parts === null && copy === null) return; // said already
    parts = null;
    whole(copy);
  };
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (done) {
            controller.close();
            if (parts) give(new Blob(parts));
            return;
          }
          size += value.byteLength;
          if (size > LARGEST) give(null);
          parts?.push(value.slice());
          controller.enqueue(value);
        } catch (error) {
          give(null);
          controller.error(error);
        }
      },
      cancel(why) {
        give(null);
        return reader.cancel(why);
      },
    },
    { highWaterMark: 0 },
  );
}

/** Two boxes of the browser's own storage: when the newer one is full, the older one goes. */
const BOXES = ["rast-http-a", "rast-http-b"] as const;
const BOX = 150 * 1024 * 1024;
const NOTE = "rast-http";
const ABOUT = "x-rast-kept";

export class DiskShelf implements Shelf {
  private at: { box: 0 | 1; size: number };

  constructor() {
    // "<box> <bytes in it>"
    const [box, size] = (localStorage.getItem(NOTE) ?? "").split(" ");
    this.at = { box: box === "1" ? 1 : 0, size: Number(size) || 0 };
  }

  private static address(key: string): string {
    return `/~/kept/${encodeURIComponent(key)}`;
  }

  async get(key: string): Promise<Kept | null> {
    try {
      for (const box of [this.at.box, 1 - this.at.box]) {
        const found = await (await caches.open(BOXES[box])).match(DiskShelf.address(key));
        if (!found) continue;
        const about = JSON.parse(decodeURIComponent(found.headers.get(ABOUT)!)) as Omit<Kept, "body">;
        const kept = { ...about, body: await found.blob() };
        if (box !== this.at.box) this.put(key, kept); // it is still in use
        return kept;
      }
    } catch {
      // Not here, then.
    }
    return null;
  }

  put(key: string, { body, ...about }: Kept): void {
    void (async () => {
      if (this.at.size > BOX) {
        this.at = { box: this.at.box === 0 ? 1 : 0, size: 0 };
        await caches.delete(BOXES[this.at.box]);
      }
      this.at.size += body.size;
      localStorage.setItem(NOTE, `${this.at.box} ${this.at.size}`);
      const headers = { [ABOUT]: encodeURIComponent(JSON.stringify(about)) };
      await (await caches.open(BOXES[this.at.box])).put(DiskShelf.address(key), new Response(body, { headers }));
    })().catch(() => {}); // no room left: it is fetched again next time
  }

  drop(key: string): void {
    for (const box of BOXES) void caches.open(box).then((one) => one.delete(DiskShelf.address(key))).catch(() => {});
  }
}
