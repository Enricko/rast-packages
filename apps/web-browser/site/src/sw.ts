/// <reference lib="webworker" />
// The service worker of the browser's own address. A website's page and
// everything in it have addresses below `/~/sj/<window>/<tab>/`; this hands
// their requests to the page that runs in that window, and gives the
// answers to the browser. It keeps nothing of them.

import type { RawHeaders } from "./cors";
import { notice } from "./notices";
import { FAILED, poured, type Asked, type Head } from "./pour";

declare const self: ServiceWorkerGlobalScope;
const PREFIX = "/~/sj/";
/** A page that lost its port to this worker has this long to send another. */
const COMES_BACK = 5000;

/** The pages that answer, by the number in their addresses. */
const pages = new Map<string, MessagePort>();
const waiting = new Map<string, Set<() => void>>();

self.addEventListener("install", () => void self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("message", (event) => {
  const { hello, bye } = (event.data ?? {}) as { hello?: string; bye?: string };
  if (typeof bye === "string") pages.delete(bye);
  if (typeof hello !== "string" || !event.ports[0]) return;
  pages.set(hello, event.ports[0]);
  for (const go of waiting.get(hello) ?? []) go();
  waiting.delete(hello);
});

/** The page's port. The browser stops this worker when nothing happens for a while: then it asks for the port again. */
async function portOf(id: string): Promise<MessagePort | undefined> {
  if (pages.has(id)) return pages.get(id);
  const back = new Promise<void>((resolve) => {
    const all = waiting.get(id) ?? new Set();
    all.add(resolve);
    waiting.set(id, all);
    setTimeout(resolve, COMES_BACK);
  });
  for (const client of await self.clients.matchAll({ type: "window", includeUncontrolled: true })) {
    client.postMessage({ who: id });
  }
  await back;
  return pages.get(id);
}

/**
 * The addresses of workers, from when they began. Firefox has no answer to
 * `clients.get()` while a worker waits for a script it imports, and the
 * worker would wait for that answer.
 */
const workers = new Map<string, string>();

async function addressOf(client: string): Promise<string | null> {
  if (!client) return null;
  const known = workers.get(client);
  if (known) return known;
  const late = new Promise<undefined>((resolve) => setTimeout(resolve, 500));
  return (await Promise.race([self.clients.get(client), late]))?.url ?? null;
}

function page(html: string, status: number): Response {
  return new Response(html, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'",
    },
  });
}

/** Statuses whose answers carry nothing. */
const EMPTY = new Set([101, 204, 205, 304]);

async function route(event: FetchEvent, url: URL): Promise<Response> {
  const { request } = event;
  if (request.destination === "document") {
    return page(notice("This page opens in RAST", "Open RAST Browser in RAST to go on here."), 200);
  }
  const port = await portOf(url.pathname.slice(PREFIX.length).split("/")[0]);
  if (!port) return Response.error();
  const opens = request.mode === "navigate";
  if (/worker$/.test(request.destination) && event.resultingClientId) {
    if (workers.size > 500) workers.clear();
    workers.set(event.resultingClientId, url.href);
  }
  const body = request.method === "GET" || request.method === "HEAD" ? null : await request.arrayBuffer();
  const asked: Asked = {
    url: url.href,
    method: request.method,
    mode: request.mode,
    cache: request.cache,
    // A frame of a frameset is one like any other.
    destination: request.destination === "frame" ? "iframe" : request.destination,
    referrer: request.referrer,
    headers: [...request.headers] as RawHeaders,
    body: body && body.byteLength > 0 ? body : null,
    client: opens ? event.resultingClientId : event.clientId,
    opens,
    clientUrl: await addressOf(event.clientId),
  };
  const channel = new MessageChannel();
  const head = await new Promise<Head | typeof FAILED>((resolve) => {
    channel.port1.onmessage = ({ data }: MessageEvent<Head | typeof FAILED>) => resolve(data);
    port.postMessage(asked, asked.body ? [channel.port2, asked.body] : [channel.port2]);
  });
  if (head === FAILED) return Response.error();
  const content = EMPTY.has(head.status) ? null : head.follows ? poured(channel.port1) : head.body;
  if (!head.follows) channel.port1.close();
  return new Response(content, { status: head.status, statusText: head.statusText, headers: head.headers });
}

/**
 * A request that went past the page layer, such as a picture named in a
 * style that a script put together: it goes the way of all the others.
 */
async function astray(event: FetchEvent): Promise<Response> {
  const { request } = event;
  const client = await addressOf(event.clientId);
  const from = client ? new URL(client) : null;
  if (request.mode === "navigate" || from?.origin !== self.location.origin || !from.pathname.startsWith(PREFIX)) {
    return Response.error();
  }
  const [id, tab] = from.pathname.slice(PREFIX.length).split("/");
  return route(event, new URL(`${PREFIX}${id}/${tab}/${encodeURIComponent(request.url)}`, from));
}

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (url.protocol !== "https:" && url.protocol !== "http:") return; // the person's own extensions
  if (url.origin !== self.location.origin) {
    event.respondWith(astray(event));
  } else if (url.pathname.startsWith(PREFIX)) {
    event.respondWith(route(event, url));
  }
  // Our own files the browser asks for itself: their addresses carry the
  // build's number, so it keeps them, where no website's script can put others.
});
