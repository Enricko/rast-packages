// WebSockets: the protocol of RFC 6455, spoken here over a connection of
// ours. (libcurl speaks it too, but keeps to itself why a socket closed and
// which protocol the server chose, and looks for messages by the clock.)

import { header, type RawHeaders } from "./cors";

/** Bytes both ways over one connection. */
export interface Pipe {
  send(bytes: Uint8Array): void;
  close(): void;
  /** Bytes taken but not sent yet. */
  waiting(): number;
}

/** What a connection says, never while it is being made. */
export interface PipeEvents {
  opened(): void;
  data(bytes: Uint8Array): void;
  closed(): void;
}

export interface SocketEvents {
  /** It is open: the protocol the server chose, and its answer's headers. */
  open(protocol: string, headers: RawHeaders): void;
  message(data: string | Uint8Array): void;
  /** It did not open, or the server broke the protocol. */
  error(): void;
  /** Always the last one. */
  close(code: number, reason: string, clean: boolean): void;
}

/** What a page holds of its socket. */
export interface OpenedSocket {
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
  waiting(): number;
}

const MORE = 0;
const TEXT = 1;
const BINARY = 2;
const CLOSE = 8;
const PING = 9;
const PONG = 10;

/** A longer message ends the socket. */
const LARGEST = 256 * 1024 * 1024;
const LARGEST_HEAD = 64 * 1024;
/** The server has this long to answer our goodbye. */
const GOODBYE = 3000;

/** Bytes as they come in, taken out in pieces of any size. */
class Bytes {
  private chunks: Uint8Array[] = [];
  length = 0;

  add(chunk: Uint8Array): void {
    if (chunk.length === 0) return;
    this.chunks.push(chunk);
    this.length += chunk.length;
  }

  /** The first `count` bytes (or all there are), which stay. */
  peek(count: number): Uint8Array {
    if (this.chunks.length === 0) return new Uint8Array(0);
    if (this.chunks[0].length >= count) return this.chunks[0].subarray(0, count);
    const out = new Uint8Array(Math.min(count, this.length));
    let at = 0;
    for (const chunk of this.chunks) {
      const part = chunk.subarray(0, out.length - at);
      out.set(part, at);
      at += part.length;
      if (at === out.length) break;
    }
    return out;
  }

  /** The next `count` bytes, which must be there. */
  take(count: number): Uint8Array {
    const out = this.peek(count);
    this.length -= count;
    let left = count;
    while (left > 0) {
      const [first] = this.chunks;
      if (first.length > left) {
        this.chunks[0] = first.subarray(left);
        break;
      }
      left -= first.length;
      this.chunks.shift();
    }
    return out;
  }
}

function base64(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes));
}

/** The answer that shows a server took the key for what it is. */
async function acceptFor(key: string): Promise<string> {
  const text = new TextEncoder().encode(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`);
  return base64(new Uint8Array(await crypto.subtle.digest("SHA-1", text)));
}

export class Socket implements OpenedSocket {
  private state: "opening" | "greeting" | "open" | "closing" | "closed" = "opening";
  private readonly pipe: Pipe;
  private readonly bytes = new Bytes();
  private readonly key = base64(crypto.getRandomValues(new Uint8Array(16)));
  /** A message that comes in several frames. */
  private parts: Uint8Array[] = [];
  private kind = MORE;

  constructor(
    url: URL,
    private readonly protocols: string[],
    headers: RawHeaders,
    private readonly events: SocketEvents,
    connect: (events: PipeEvents) => Pipe,
  ) {
    const lines: RawHeaders = [
      ["Host", url.host],
      ["Connection", "Upgrade"],
      ["Pragma", "no-cache"],
      ["Cache-Control", "no-cache"],
      ["Upgrade", "websocket"],
      ["Sec-WebSocket-Version", "13"],
      ["Sec-WebSocket-Key", this.key],
      ...headers,
    ];
    if (protocols.length > 0) lines.push(["Sec-WebSocket-Protocol", protocols.join(", ")]);
    const head = lines.map(([name, value]) => `${name}: ${value.replace(/[\r\n]/g, "")}\r\n`).join("");
    this.pipe = connect({
      opened: () => this.pipe.send(new TextEncoder().encode(`GET ${url.pathname}${url.search} HTTP/1.1\r\n${head}\r\n`)),
      data: (bytes) => {
        if (this.state === "closed") return;
        this.bytes.add(bytes);
        if (this.state === "opening") void this.greet();
        else if (this.state !== "greeting") this.read();
      },
      closed: () => this.finish(1006, "", false),
    });
  }

  waiting(): number {
    return this.pipe.waiting();
  }

  send(data: string | Uint8Array): void {
    if (this.state !== "open") return;
    if (typeof data === "string") this.frame(TEXT, new TextEncoder().encode(data));
    else this.frame(BINARY, data);
  }

  close(code?: number, reason = ""): void {
    if (this.state === "opening" || this.state === "greeting") {
      queueMicrotask(() => this.finish(1006, "", false));
    } else if (this.state === "open") {
      this.state = "closing";
      this.goodbye(code, reason);
      setTimeout(() => this.finish(1006, "", false), GOODBYE);
    }
  }

  /** The server's answer to our request to open. */
  private async greet(): Promise<void> {
    const text = String.fromCharCode(...this.bytes.peek(LARGEST_HEAD));
    const end = text.indexOf("\r\n\r\n");
    if (end < 0) {
      if (this.bytes.length >= LARGEST_HEAD) this.finish(1006, "", false);
      return;
    }
    this.state = "greeting";
    this.bytes.take(end + 4);
    const [first, ...lines] = text.slice(0, end).split("\r\n");
    const headers = lines.map((line): [string, string] => {
      const at = line.indexOf(":");
      return [line.slice(0, at).trim(), line.slice(at + 1).trim()];
    });
    const protocol = header(headers, "sec-websocket-protocol") ?? "";
    const good =
      /^HTTP\/1\.1 101\b/.test(first) &&
      header(headers, "upgrade")?.toLowerCase() === "websocket" &&
      header(headers, "sec-websocket-extensions") === null &&
      header(headers, "sec-websocket-accept") === (await acceptFor(this.key)) &&
      (protocol === "" || this.protocols.includes(protocol));
    if (this.state !== "greeting") return; // it ended meanwhile
    if (!good) {
      this.finish(1006, "", false);
      return;
    }
    this.state = "open";
    this.events.open(protocol, headers);
    this.read();
  }

  /** Take every whole frame there is. */
  private read(): void {
    while (this.state === "open" || this.state === "closing") {
      const head = this.bytes.peek(10);
      if (head.length < 2) return;
      let length = head[1] & 127;
      let size = 2;
      if (length === 126) {
        if (head.length < 4) return;
        length = (head[2] << 8) | head[3];
        size = 4;
      } else if (length === 127) {
        if (head.length < 10) return;
        const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
        length = view.getUint32(2) * 2 ** 32 + view.getUint32(6);
        size = 10;
      }
      const first = head[0];
      // No extension is agreed, and servers do not mask.
      if ((first & 0x70) !== 0 || (head[1] & 0x80) !== 0) return this.broken(1002);
      if (length > LARGEST) return this.broken(1009);
      if (this.bytes.length < size + length) return;
      this.bytes.take(size);
      this.heard(first & 15, (first & 0x80) !== 0, this.bytes.take(length));
    }
  }

  private heard(kind: number, final: boolean, payload: Uint8Array): void {
    if (kind >= CLOSE) {
      if (!final || payload.length > 125) return this.broken(1002);
      if (kind === PING) this.frame(PONG, payload);
      else if (kind === CLOSE) this.closedBy(payload);
      else if (kind !== PONG) this.broken(1002);
      return;
    }
    if (kind > BINARY || (kind === MORE) !== this.parts.length > 0) return this.broken(1002);
    if (kind !== MORE) this.kind = kind;
    this.parts.push(payload);
    if (!final) {
      if (this.parts.reduce((all, part) => all + part.length, 0) > LARGEST) this.broken(1009);
      return;
    }
    const whole = new Uint8Array(this.parts.reduce((all, part) => all + part.length, 0));
    let at = 0;
    for (const part of this.parts) {
      whole.set(part, at);
      at += part.length;
    }
    this.parts = [];
    if (this.kind === BINARY) {
      this.events.message(whole);
      return;
    }
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(whole);
    } catch {
      return this.broken(1007);
    }
    this.events.message(text);
  }

  private closedBy(payload: Uint8Array): void {
    const code = payload.length >= 2 ? (payload[0] << 8) | payload[1] : 1005;
    const reason = new TextDecoder().decode(payload.subarray(2));
    if (this.state === "open") this.goodbye(payload.length >= 2 ? code : undefined, reason);
    this.finish(code, reason, true);
  }

  private broken(code: number): void {
    this.goodbye(code, "");
    this.events.error();
    this.finish(1006, "", false);
  }

  private goodbye(code: number | undefined, reason: string): void {
    const text = new TextEncoder().encode(reason).subarray(0, 123);
    const payload = new Uint8Array(code === undefined ? 0 : 2 + text.length);
    if (code !== undefined) {
      payload[0] = code >> 8;
      payload[1] = code & 255;
      payload.set(text, 2);
    }
    this.frame(CLOSE, payload);
  }

  /** What a page sends goes out masked, as the protocol asks. */
  private frame(kind: number, payload: Uint8Array): void {
    const size = payload.length < 126 ? 2 : payload.length < 65_536 ? 4 : 10;
    const out = new Uint8Array(size + 4 + payload.length);
    const view = new DataView(out.buffer);
    out[0] = 0x80 | kind;
    if (size === 2) {
      out[1] = 0x80 | payload.length;
    } else if (size === 4) {
      out[1] = 0x80 | 126;
      view.setUint16(2, payload.length);
    } else {
      out[1] = 0x80 | 127;
      view.setUint32(2, Math.floor(payload.length / 2 ** 32));
      view.setUint32(6, payload.length % 2 ** 32);
    }
    const mask = crypto.getRandomValues(out.subarray(size, size + 4));
    for (let at = 0; at < payload.length; at++) out[size + 4 + at] = payload[at] ^ mask[at & 3];
    this.pipe.send(out);
  }

  private finish(code: number, reason: string, clean: boolean): void {
    if (this.state === "closed") return;
    const opened = this.state === "open" || this.state === "closing";
    this.state = "closed";
    this.pipe.close();
    if (!opened) this.events.error();
    this.events.close(code, reason, clean);
  }
}
