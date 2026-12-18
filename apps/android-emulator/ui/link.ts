// The connection to the account's phone program (bin/rast-android): requests
// and answers as JSON, the screen as video. It comes back by itself after a
// break (a closed laptop, a network change).

export interface PhoneState {
  state: "connecting" | "starting" | "licence" | "installing" | "booting" | "ready" | "off" | "failed";
  width: number;
  height: number;
  message?: string;
  /** Why the phone is starting again by itself. */
  note?: string;
  step?: string;
  done?: number;
  total?: number;
}

export interface PhoneLink {
  ask<T = unknown>(type: string, params?: Record<string, unknown>): Promise<T>;
  /** Fire and forget: touches, in order. */
  touch(x: number, y: number, down: boolean): void;
  close(): void;
}

const RETRY_MS = [500, 1000, 2000, 4000, 8000];
const ANSWER_LIMIT_MS = 320_000;

export function linkUrl(location: Pick<Location, "protocol" | "host">, video: boolean): string {
  return `${location.protocol === "https:" ? "wss:" : "ws:"}//${location.host}/api/android/phone/ws${video ? "" : "?video=0"}`;
}

export function connectPhone(options: {
  video: boolean;
  state(state: PhoneState): void;
  frame(key: boolean, unit: Uint8Array): void;
  /** The connection broke for long: the phone may have been turned off. */
  lost(): void;
}): PhoneLink {
  let socket: WebSocket | null = null;
  let closed = false;
  let attempts = 0;
  let retry = 0;
  let next = 1;
  const waiting = new Map<number, { done(value: unknown): void; failed(error: Error): void; timer: number }>();

  function connect(): void {
    if (closed) return;
    const ws = new WebSocket(linkUrl(window.location, options.video));
    ws.binaryType = "arraybuffer";
    socket = ws;
    ws.addEventListener("message", (event) => {
      if (socket !== ws) return;
      if (typeof event.data !== "string") {
        const data = new Uint8Array(event.data as ArrayBuffer);
        options.frame(data[0] === 1, data.subarray(1));
        return;
      }
      const message = JSON.parse(event.data) as { type?: string; id?: number; result?: unknown; error?: string };
      if (message.type === "state") {
        attempts = 0;
        options.state(message as unknown as PhoneState);
      } else if (message.type === "answer" && typeof message.id === "number") {
        const waiter = waiting.get(message.id);
        waiting.delete(message.id);
        if (!waiter) return;
        window.clearTimeout(waiter.timer);
        if (message.error === undefined) waiter.done(message.result);
        else waiter.failed(new Error(message.error));
      }
    });
    ws.addEventListener("close", () => {
      if (socket !== ws) return;
      socket = null;
      for (const waiter of waiting.values()) {
        window.clearTimeout(waiter.timer);
        waiter.failed(new Error("The connection to the phone broke; try again."));
      }
      waiting.clear();
      if (closed) return;
      if (attempts >= RETRY_MS.length) {
        options.lost();
        return;
      }
      retry = window.setTimeout(connect, RETRY_MS[attempts]);
      attempts += 1;
    });
  }
  connect();

  const open = (): WebSocket | null => (socket?.readyState === WebSocket.OPEN ? socket : null);

  return {
    ask<T>(type: string, params: Record<string, unknown> = {}): Promise<T> {
      return new Promise<T>((resolve, reject) => {
        const ws = open();
        if (!ws) {
          reject(new Error("The phone is still starting."));
          return;
        }
        const id = next;
        next += 1;
        const timer = window.setTimeout(() => {
          waiting.delete(id);
          reject(new Error("The phone did not answer in time."));
        }, ANSWER_LIMIT_MS);
        waiting.set(id, { done: (value) => resolve(value as T), failed: reject, timer });
        ws.send(JSON.stringify({ ...params, type, id }));
      });
    },
    touch(x, y, down) {
      // The phone program keeps messages that begin like this in order.
      open()?.send(`{"type":"touch","x":${x},"y":${y},"down":${down}}`);
    },
    close() {
      closed = true;
      window.clearTimeout(retry);
      socket?.close();
    },
  };
}
