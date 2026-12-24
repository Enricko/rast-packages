// The way out for the browser's pages: a WebSocket through RAST to the relay
// on this server (PROTOCOL.md). Only this window can open it, with the
// person's sign-in; the pages get no more than a port each.

import type { Place } from "./messages";

/** RAST passes on a page's first message of this kind, and answers when the way is open. */
const START = (csrf: string): string => JSON.stringify({ type: "rast.start", csrf });
const READY = '{"type":"rast.ready"}';

/** Two pages may share a relay: the connections of the second carry this bit. */
const SECOND = 0x80;

/** Milliseconds to wait before the `attempt`th try after a break. */
export function delay(attempt: number): number {
  return attempt <= 0 ? 0 : Math.min(8000, 250 * 2 ** (attempt - 1));
}

/** Mark a frame's connection as the second page's, or read whose it is and take the mark off. */
export function mark(frame: ArrayBuffer): void {
  if (frame.byteLength < 5) return;
  // The number's highest byte: a frame begins with its kind, then the number.
  const view = new DataView(frame);
  view.setUint8(4, view.getUint8(4) | SECOND);
}
export function unmark(frame: ArrayBuffer): 0 | 1 {
  if (frame.byteLength < 5) return 0;
  const view = new DataView(frame);
  const highest = view.getUint8(4);
  view.setUint8(4, highest & ~SECOND);
  return highest & SECOND ? 1 : 0;
}

interface Taker {
  /** A new port to the relay, or null while it is away. */
  give(port: MessagePort | null): void;
  port: MessagePort | null;
}

export class Relay {
  private socket: WebSocket | null = null;
  private open = false;
  private attempts = 0;
  private timer = 0;
  private readonly takers: (Taker | null)[] = [null, null];
  private ended = false;

  constructor(
    private readonly place: Place,
    private readonly csrf: () => string,
  ) {
    window.addEventListener("online", this.soon);
    document.addEventListener("visibilitychange", this.soon);
  }

  /** Lead a page to the relay. `which` tells the two pages apart. */
  attach(which: 0 | 1, give: (port: MessagePort | null) => void): void {
    this.takers[which]?.port?.close();
    const taker: Taker = { give, port: null };
    this.takers[which] = taker;
    if (this.open) this.hand(which, taker);
    else if (!this.socket && !this.timer) this.connect();
  }

  private hand(which: 0 | 1, taker: Taker): void {
    const { port1, port2 } = new MessageChannel();
    taker.port = port1;
    port1.onmessage = ({ data }: MessageEvent) => {
      if (!(data instanceof ArrayBuffer) || this.socket?.readyState !== WebSocket.OPEN) return;
      if (which === 1) mark(data);
      this.socket.send(data);
    };
    taker.give(port2);
  }

  private connect(): void {
    if (this.ended) return;
    const { protocol, host } = window.location;
    const socket = new WebSocket(`${protocol === "https:" ? "wss:" : "ws:"}//${host}/api/webbrowser/${this.place}`);
    socket.binaryType = "arraybuffer";
    this.socket = socket;
    socket.onopen = () => socket.send(START(this.csrf()));
    socket.onmessage = ({ data }: MessageEvent<string | ArrayBuffer>) => {
      if (typeof data === "string") {
        if (data !== READY && !data.includes('"rast.ready"')) return;
        this.open = true;
        this.attempts = 0;
        this.takers.forEach((taker, which) => taker && this.hand(which as 0 | 1, taker));
        return;
      }
      const which = unmark(data);
      this.takers[which]?.port?.postMessage(data, [data]);
    };
    socket.onclose = () => {
      if (this.socket !== socket) return;
      this.socket = null;
      const was = this.open;
      this.open = false;
      for (const taker of this.takers) {
        if (!taker) continue;
        taker.port?.close();
        taker.port = null;
        if (was) taker.give(null);
      }
      if (this.ended) return;
      this.timer = window.setTimeout(() => {
        this.timer = 0;
        this.connect();
      }, delay(this.attempts++));
    };
  }

  /** The network is back, or the person: the next try is now. */
  private readonly soon = (): void => {
    if (!this.timer || document.hidden) return;
    window.clearTimeout(this.timer);
    this.timer = 0;
    this.connect();
  };

  end(): void {
    this.ended = true;
    window.clearTimeout(this.timer);
    window.removeEventListener("online", this.soon);
    document.removeEventListener("visibilitychange", this.soon);
    this.socket?.close();
    for (const taker of this.takers) taker?.port?.close();
  }
}
