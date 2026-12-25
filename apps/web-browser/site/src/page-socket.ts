// `WebSocket` as a page or a worker knows it, on top of a socket of ours.
// It takes the place of the page layer's own one, which tells neither the
// protocol a server chose nor how much is still to be sent.

import type { OpenedSocket, SocketEvents } from "./sockets";

type AnyGlobal = typeof globalThis;

/** Opens a socket for the page whose class this is. */
export type OpenSocket = (url: URL, protocols: string[], events: SocketEvents) => OpenedSocket;

interface Inside {
  url: string;
  state: number;
  protocol: string;
  binaryType: BinaryType;
  socket: OpenedSocket | null;
  /** Set while a Blob is being read: what follows waits for it. */
  before: Promise<void> | null;
  handlers: Map<string, ((event: Event) => unknown) | null>;
}

const EVENTS = ["open", "message", "error", "close"] as const;
const [CONNECTING, OPEN, CLOSING, CLOSED] = [0, 1, 2, 3];

/** A `WebSocket` class of the realm `own`. `base` gives the page's address. */
export function socketClass(own: AnyGlobal, base: () => string, open: OpenSocket): typeof WebSocket {
  const insides = new WeakMap<object, Inside>();
  const inside = (socket: object): Inside => {
    const found = insides.get(socket);
    if (!found) throw new own.TypeError("Illegal invocation");
    return found;
  };
  const refuse = (text: string, name: string): never => {
    throw new own.DOMException(text, name);
  };
  /** Bytes in the page's own kind of buffer. */
  const buffer = (bytes: Uint8Array): ArrayBuffer => {
    const copy = new own.Uint8Array(bytes.length);
    copy.set(bytes);
    return copy.buffer;
  };

  class PageSocket extends own.EventTarget {
    constructor(address: string | URL, wanted?: string | string[]) {
      super();
      let url: URL;
      try {
        url = new URL(String(address), base());
      } catch {
        return refuse(`Failed to construct 'WebSocket': The URL '${address}' is invalid.`, "SyntaxError");
      }
      if (url.protocol === "http:") url.protocol = "ws:";
      if (url.protocol === "https:") url.protocol = "wss:";
      if (url.protocol !== "ws:" && url.protocol !== "wss:") {
        refuse(`Failed to construct 'WebSocket': The URL's scheme must be 'ws' or 'wss'.`, "SyntaxError");
      }
      url.hash = "";
      const protocols = wanted === undefined ? [] : typeof wanted === "string" ? [wanted] : [...wanted].map(String);
      if (new Set(protocols).size !== protocols.length || protocols.some((one) => !/^[!#-'*+.0-9A-Z^_`a-z|~-]+$/.test(one))) {
        refuse("Failed to construct 'WebSocket': The subprotocol is invalid.", "SyntaxError");
      }
      const self: Inside = {
        url: url.href,
        state: CONNECTING,
        protocol: "",
        binaryType: "blob",
        socket: null,
        before: null,
        handlers: new Map(),
      };
      insides.set(this, self);
      const { origin } = url;
      self.socket = open(url, protocols, {
        open: (protocol) => {
          if (self.state !== CONNECTING) return;
          self.state = OPEN;
          self.protocol = protocol;
          this.dispatchEvent(new own.Event("open"));
        },
        message: (data) => {
          if (self.state !== OPEN && self.state !== CLOSING) return;
          const given =
            typeof data === "string" ? data : self.binaryType === "blob" ? new own.Blob([buffer(data)]) : buffer(data);
          this.dispatchEvent(new own.MessageEvent("message", { data: given, origin }));
        },
        error: () => {
          this.dispatchEvent(new own.Event("error"));
        },
        close: (code, reason, wasClean) => {
          self.state = CLOSED;
          this.dispatchEvent(new own.CloseEvent("close", { code, reason, wasClean }));
        },
      });
    }

    get url(): string {
      return inside(this).url;
    }
    get readyState(): number {
      return inside(this).state;
    }
    get protocol(): string {
      return inside(this).protocol;
    }
    get extensions(): string {
      return "";
    }
    get bufferedAmount(): number {
      return inside(this).socket?.waiting() ?? 0;
    }
    get binaryType(): BinaryType {
      return inside(this).binaryType;
    }
    set binaryType(kind: BinaryType) {
      if (kind === "blob" || kind === "arraybuffer") inside(this).binaryType = kind;
    }

    send(data: string | Blob | ArrayBuffer | ArrayBufferView): void {
      const self = inside(this);
      if (self.state === CONNECTING) {
        refuse("Failed to execute 'send' on 'WebSocket': Still in CONNECTING state.", "InvalidStateError");
      }
      if (self.state !== OPEN) return;
      const bytes = (): string | Uint8Array | Promise<ArrayBuffer> => {
        if (typeof data !== "object" || data === null) return String(data);
        if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
        if ("arrayBuffer" in data) return data.arrayBuffer();
        if ("byteLength" in data) return new Uint8Array(data);
        return String(data);
      };
      const ready = bytes();
      if (self.before === null && (typeof ready === "string" || "length" in ready)) {
        self.socket?.send(ready as string | Uint8Array);
        return;
      }
      // In the order they were sent.
      const kept = ready instanceof Uint8Array ? ready.slice() : ready;
      const turn: Promise<void> = (self.before ?? Promise.resolve()).then(async () => {
        const given = await kept;
        self.socket?.send(typeof given === "string" ? given : new Uint8Array(given as ArrayBuffer));
        if (self.before === turn) self.before = null;
      });
      self.before = turn;
    }

    close(code?: number, reason?: string): void {
      const self = inside(this);
      if (code !== undefined && code !== 1000 && !(code >= 3000 && code <= 4999)) {
        refuse(
          `Failed to execute 'close' on 'WebSocket': The close code must be either 1000, or between 3000 and 4999. ${code} is neither.`,
          "InvalidAccessError",
        );
      }
      if (reason !== undefined && new TextEncoder().encode(String(reason)).length > 123) {
        refuse("Failed to execute 'close' on 'WebSocket': The message must not be greater than 123 bytes.", "SyntaxError");
      }
      if (self.state === CLOSING || self.state === CLOSED) return;
      self.state = CLOSING;
      const given = code ?? (reason === undefined ? undefined : 1000);
      const leave = (): void => self.socket?.close(given, reason === undefined ? "" : String(reason));
      if (self.before) void self.before.then(leave);
      else leave();
    }
  }

  const { prototype } = PageSocket;
  for (const type of EVENTS) {
    Object.defineProperty(prototype, `on${type}`, {
      configurable: true,
      enumerable: true,
      get(this: PageSocket) {
        return inside(this).handlers.get(type) ?? null;
      },
      set(this: PageSocket, handler: unknown) {
        const { handlers } = inside(this);
        const known = handlers.has(type);
        handlers.set(type, typeof handler === "function" ? (handler as (event: Event) => unknown) : null);
        if (!known) this.addEventListener(type, (event) => handlers.get(type)?.call(this, event));
      },
    });
  }
  for (const [name, value] of Object.entries({ CONNECTING, OPEN, CLOSING, CLOSED })) {
    Object.defineProperty(PageSocket, name, { value, enumerable: true });
    Object.defineProperty(prototype, name, { value, enumerable: true });
  }
  Object.defineProperty(prototype, Symbol.toStringTag, { value: "WebSocket", configurable: true });
  Object.defineProperty(PageSocket, "name", { value: "WebSocket", configurable: true });
  return PageSocket as unknown as typeof WebSocket;
}

/** Put the class in its place. */
export function giveSockets(own: AnyGlobal, base: () => string, open: OpenSocket): void {
  Object.defineProperty(own, "WebSocket", {
    value: socketClass(own, base, open),
    configurable: true,
    enumerable: false,
    writable: true,
  });
  // The page layer's version of this one goes ways of its own.
  delete (own as unknown as Record<string, unknown>).WebSocketStream;
}
