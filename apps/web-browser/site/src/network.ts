// The way out: HTTP, TLS and WebSockets run here in the page (libcurl as
// WebAssembly), and only their connections go through the relay on the
// server. What a website sends is therefore opened on this device alone.

import type { ProxyTransport, TransferrableResponse } from "@mercuryworkshop/proxy-transports";
import { libcurl } from "libcurl.js";
import type { RawHeaders } from "./cors";
import { isLocalhost, type Place } from "./messages";
import type { Why } from "./notices";
import { Socket, type OpenedSocket, type Pipe, type PipeEvents, type SocketEvents } from "./sockets";
import { End, Wire, type Line } from "./wire";

/** Set for builds that tests look into (`--open`), never for a package. */
declare const OPEN: boolean;

/** Why a website could not be reached. */
export class Unreachable extends Error {
  constructor(readonly end: Why) {
    super("the website could not be reached");
  }
}

/** The relays now, and those who wait for one. */
class Relays {
  private wires = new Map<Place, Wire>();
  private waiting = new Set<() => void>();
  /** How the last try to reach a host ended, for its error page. */
  readonly ends = new Map<string, End>();

  set(place: Place, port: MessagePort): void {
    this.wires.get(place)?.drop();
    this.wires.set(place, new Wire(port));
    for (const go of this.waiting) go();
    this.waiting.clear();
  }

  drop(place: Place): void {
    this.wires.get(place)?.drop();
    this.wires.delete(place);
  }

  get(host: string): Wire | undefined {
    return this.wires.get(isLocalhost(host) ? "local" : "web");
  }

  /** Wait a moment for a relay that is coming back. */
  async ready(host: string): Promise<void> {
    const until = Date.now() + 10_000;
    while (!this.get(host) && Date.now() < until) {
      await new Promise<void>((resolve) => {
        this.waiting.add(resolve);
        setTimeout(resolve, 1000);
      });
    }
  }
}

export const relays = new Relays();

/** What libcurl does next, for each part of it that has work. */
const turns = new Set<() => void>();
let soon = false;
const bell = new MessageChannel();
bell.port1.onmessage = () => {
  soon = false;
  for (const turn of [...turns]) turn();
};
/**
 * Something came for libcurl: let it go on at once. (By itself it looks
 * every few milliseconds, and once a second in a tab nobody sees.)
 */
function step(): void {
  if (soon) return;
  soon = true;
  bell.port2.postMessage(null);
}

/** A connection as libcurl takes one: like a WebSocket that carries bytes. */
class RelaySocket {
  readonly CONNECTING = 0;
  readonly OPEN = 1;
  readonly CLOSING = 2;
  readonly CLOSED = 3;
  readyState = 0;
  binaryType = "arraybuffer";
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: ArrayBuffer }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  private line: Line | null = null;

  /** `url` ends in `/<host>:<port>`. */
  constructor(url: string) {
    const [, name, number] = /([^/]*):(\d+)$/.exec(url)!;
    // libcurl turns every localhost name into 127.0.0.1; a program may
    // listen on ::1 alone, so the relay hears the name and tries both.
    const host = isLocalhost(name) ? "localhost" : name;
    const port = Number(number);
    const target = `${host}:${port}`;
    const wire = relays.get(host);
    if (!wire) {
      queueMicrotask(() => this.fail(target, End.Closed));
      return;
    }
    this.line = wire.open(host, port, {
      opened: () => {
        this.readyState = this.OPEN;
        relays.ends.delete(target);
        this.onopen?.();
        step();
      },
      data: (bytes) => {
        this.onmessage?.({ data: bytes.slice().buffer as ArrayBuffer });
        step();
      },
      closed: (end) => {
        if (this.readyState === this.CONNECTING || end === End.Closed) this.fail(target, end);
        else this.end();
        step();
      },
    });
  }

  private fail(target: string, end: End): void {
    relays.ends.set(target, end);
    this.readyState = this.CLOSED;
    this.onerror?.();
    this.onclose?.();
  }

  private end(): void {
    if (this.readyState === this.CLOSED) return;
    this.readyState = this.CLOSED;
    this.onclose?.();
  }

  get bufferedAmount(): number {
    return this.line?.waiting ?? 0;
  }

  send(data: ArrayBuffer | ArrayBufferView | string): void {
    const bytes =
      typeof data === "string"
        ? new TextEncoder().encode(data)
        : data instanceof ArrayBuffer
          ? new Uint8Array(data)
          : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    this.line?.send(bytes);
  }

  close(): void {
    this.line?.close();
    this.end();
  }
}

/** libcurl's numbers for "the certificate or the encryption is wrong". */
const NOT_SECURE = new Set([35, 51, 53, 54, 58, 59, 60, 64, 66, 77, 80, 82, 83, 90, 91]);

function target(url: URL): string {
  const host = isLocalhost(url.hostname) ? "localhost" : url.hostname;
  return `${host}:${url.port || (url.protocol === "https:" ? 443 : 80)}`;
}

function asObject(headers: RawHeaders): Record<string, string> {
  return Object.fromEntries(headers);
}

/** Answers that carry no body, whatever they say. */
const BARE = new Set([204, 205, 304]);

/**
 * libcurl's session with three things set right: an answer that breaks off
 * says so (it would end as if it were whole), one that is not wanted any
 * more is let go of at once, and an answer without a body has none.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function soundSession(): any {
  return class extends libcurl.HTTPSession {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    static create_response(body: ReadableStream<Uint8Array>, info: any): object {
      const { statusText } = super.create_response(null, { ...info, headers: [] });
      return { status: info.status, statusText, raw_headers: info.headers, body: BARE.has(info.status) ? null : body };
    }

    stream_response(
      url: string,
      answered: (body: ReadableStream<Uint8Array>) => void,
      ended: (error: number) => void,
      signal?: AbortSignal,
    ): number {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const session = this as any;
      const id = session.last_request_id;
      let into!: ReadableStreamDefaultController<Uint8Array>;
      let told = false;
      let over = false;
      const leave = (): void => {
        if (over) return;
        over = true;
        ended(-1); // libcurl drops it a moment later
        setTimeout(() => {
          // Unless it ended meanwhile, it still counts as running.
          if (!session.request_callbacks[id]) return;
          delete session.request_callbacks[id];
          session.active_requests -= 1;
        }, 1);
      };
      const body = new ReadableStream<Uint8Array>({
        start: (controller) => void (into = controller),
        cancel: leave,
      });
      const tell = (): void => {
        if (told) return;
        told = true;
        answered(body);
      };
      signal?.addEventListener("abort", () => {
        if (told && !over) into.error(new DOMException("The operation was aborted.", "AbortError"));
        leave();
      });
      return session.create_request(
        url,
        (bytes: Uint8Array) => {
          if (over) return;
          tell();
          into.enqueue(bytes);
        },
        (error: number) => {
          if (over) return;
          over = true;
          if (error === 0) {
            tell();
            into.close();
          } else if (told) {
            into.error(new TypeError("the connection broke off"));
          }
          ended(error);
        },
        () => {},
      );
    }
  };
}

export class Network implements ProxyTransport {
  ready = false;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private session: any;

  constructor(private wasm: string) {}

  async init(): Promise<void> {
    libcurl.logger = () => {}; // addresses stay out of the console
    libcurl.transport = RelaySocket;
    libcurl.set_websocket("wss://relay.invalid/");
    await libcurl.load_wasm(this.wasm);
    this.session = new (soundSession())();
    // At once, kept open, and for one host (as browsers do).
    this.session.set_connections(64, 48, 6);
    turns.add(() => {
      if (this.session.event_loop) this.session.event_loop_func();
    });
    this.ready = true;
  }

  async request(
    url: URL,
    method: string,
    body: BodyInit | null,
    headers: RawHeaders,
    signal?: AbortSignal,
  ): Promise<TransferrableResponse> {
    await relays.ready(url.hostname);
    try {
      const answer = await this.session.fetch(url.href, {
        method,
        headers: asObject(headers),
        body,
        redirect: "manual",
        signal,
        // Without TLS a server may not know HTTP/2, nor the question whether
        // it does (development servers close the connection).
        ...(url.protocol === "http:" ? { _libcurl_http_version: 1.1 } : {}),
      });
      return {
        body: answer.body,
        headers: answer.raw_headers,
        status: answer.status,
        statusText: answer.statusText,
      };
    } catch (error) {
      const code = Number(/error code (\d+)/.exec(String(error))?.[1]);
      if (OPEN) (this as unknown as { last: string }).last = String(error);
      const end = relays.ends.get(target(url));
      if (end !== undefined) throw new Unreachable(end);
      throw new Unreachable(NOT_SECURE.has(code) ? "secure" : "other");
    }
  }

  /** The page layer's way to WebSockets; pages get ours (`page-socket.ts`). */
  connect(): never {
    throw new Error("WebSockets go another way");
  }

  socket(url: URL, protocols: string[], headers: RawHeaders, events: SocketEvents): OpenedSocket {
    const secure = url.protocol === "wss:";
    const port = Number(url.port) || (secure ? 443 : 80);
    return new Socket(url, protocols, headers, events, (pipe) => (secure ? tls : plain)(url.hostname, port, pipe));
  }
}

/** A connection as it is. */
function plain(host: string, port: number, events: PipeEvents): Pipe {
  let line: Line | null = null;
  let over = false;
  void relays.ready(host).then(() => {
    if (over) return;
    const wire = relays.get(host);
    if (wire) line = wire.open(host, port, events);
    else events.closed();
  });
  return {
    send: (bytes) => line?.send(bytes),
    close: () => {
      over = true;
      line?.close();
    },
    waiting: () => line?.waiting ?? 0,
  };
}

/** What one step of the encryption takes at once. */
const RECORD = 16 * 1024;

/** A connection with TLS in it, by libcurl. */
function tls(host: string, port: number, events: PipeEvents): Pipe {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let socket: any = null;
  let over = false;
  let heard = false;
  const turn = (): void => {
    if (!socket.connected) {
      if (socket.event_loop) socket.event_loop_func();
      return;
    }
    do {
      heard = false;
      socket.recv();
    } while (heard && socket.connected);
  };
  const end = (): void => {
    turns.delete(turn);
    if (over) return;
    over = true;
    events.closed();
  };
  void relays.ready(host).then(() => {
    if (over) return;
    socket = new libcurl.TLSSocket(host, port);
    socket.onopen = () => {
      // From here on it is looked at when something comes.
      clearInterval(socket.recv_loop);
      clearInterval(socket.event_loop);
      socket.event_loop = null;
      events.opened();
    };
    socket.onmessage = (bytes: Uint8Array) => {
      heard = true;
      if (!over) events.data(bytes);
    };
    socket.onclose = end;
    socket.onerror = end;
    turns.add(turn);
  });
  return {
    send: (bytes) => {
      for (let at = 0; at < bytes.length; at += RECORD) socket?.send(bytes.subarray(at, at + RECORD));
    },
    close: () => {
      if (over) return;
      over = true;
      turns.delete(turn);
      socket?.close();
    },
    waiting: () => 0,
  };
}
