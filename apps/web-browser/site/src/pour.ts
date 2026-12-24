// The page answers the service worker over a port of its own for each
// request: first the head, then the bytes, as many as the browser asked
// for. (Streams themselves can only be handed over in some browsers.)

import type { RawHeaders } from "./cors";

/** A request, as the service worker hands it to the page. */
export interface Asked {
  url: string;
  method: string;
  mode: RequestMode;
  cache: RequestCache;
  destination: RequestDestination;
  referrer: string;
  headers: RawHeaders;
  body: ArrayBuffer | null;
  /** The page that asks, or for a page to open, the one it becomes. */
  client: string;
  /** Set for a page to open. */
  opens: boolean;
  clientUrl: string | null;
}

/** The first message back. */
export interface Head {
  status: number;
  statusText: string;
  headers: RawHeaders;
  body: string | ArrayBuffer | Blob | null;
  /** The bytes follow. */
  follows: boolean;
}
/** Instead of a head: the request failed as a network failure does. */
export const FAILED = "failed";
const STOP = "stop";
const END = "end";
/** Bytes on the way to the browser at most. */
const AHEAD = 1024 * 1024;

/** Page side: send what a stream gives, as it is asked for. */
export async function pour(body: ReadableStream<Uint8Array>, port: MessagePort): Promise<void> {
  const reader = body.getReader();
  let wanted = 0;
  let stopped = false;
  let wake = (): void => {};
  port.onmessage = ({ data }: MessageEvent<number | typeof STOP>) => {
    if (data === STOP) {
      stopped = true;
      void reader.cancel().catch(() => {});
    } else {
      wanted += data;
    }
    wake();
  };
  try {
    while (!stopped) {
      if (wanted <= 0) {
        await new Promise<void>((resolve) => (wake = resolve));
        continue;
      }
      const { done, value } = await reader.read();
      if (done) break;
      const whole = value.byteLength === value.buffer.byteLength;
      const bytes = whole ? value : value.slice();
      wanted -= bytes.byteLength;
      port.postMessage(bytes, [bytes.buffer]);
    }
    port.postMessage(END);
  } catch {
    port.postMessage(FAILED);
  } finally {
    // The last message still arrives; the port goes with this function.
    setTimeout(() => port.close(), 1000);
  }
}

/** Service worker side: the bytes as a stream. */
export function poured(port: MessagePort): ReadableStream<Uint8Array> {
  let asked = 0;
  const ask = (controller: ReadableStreamDefaultController<Uint8Array>): void => {
    const more = (controller.desiredSize ?? 0) - asked;
    if (more <= 0) return;
    asked += more;
    port.postMessage(more);
  };
  return new ReadableStream<Uint8Array>(
    {
      start(controller) {
        port.onmessage = ({ data }: MessageEvent<Uint8Array | typeof END | typeof FAILED>) => {
          try {
            if (data === END) {
              controller.close();
            } else if (data === FAILED) {
              controller.error(new TypeError("the connection broke off"));
            } else {
              asked = Math.max(0, asked - (data as Uint8Array).byteLength);
              controller.enqueue(data as Uint8Array);
              ask(controller);
            }
          } catch {
            // The browser stopped reading meanwhile.
          }
        };
      },
      pull: ask,
      cancel() {
        port.postMessage(STOP);
      },
    },
    { highWaterMark: AHEAD, size: (chunk) => chunk?.byteLength ?? 0 },
  );
}
