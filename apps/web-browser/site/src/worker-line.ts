// WebSockets of a website's workers. A worker reaches the browser's page
// over a channel of the browser's own address; websites' channels carry
// their site's name (`walls.ts`), so none of them hears this one.

import type { OpenSocket } from "./page-socket";
import type { OpenedSocket, SocketEvents } from "./sockets";

const channelOf = (controller: string): string => `rast-browser-sockets-${controller}`;
const lockOf = (worker: string): string => `rast-browser-worker-${worker}`;

type FromWorker = { worker: string; socket: number } & (
  | { do: "open"; from: string; url: string; protocols: string[] }
  | { do: "send"; data: string | Uint8Array }
  | { do: "close"; code?: number; reason?: string }
);
type News =
  | { is: "open"; protocol: string }
  | { is: "message"; data: string | Uint8Array }
  | { is: "error" }
  | { is: "close"; code: number; reason: string; clean: boolean };
type ToWorker = { to: string; socket: number } & News;

/** Worker side. Call it before the page layer takes the worker over: this keeps the browser's own functions. */
export function lineToPage(controller: string, from: () => string): OpenSocket {
  const { BroadcastChannel, navigator } = globalThis;
  const { postMessage } = BroadcastChannel.prototype;
  const { addEventListener } = EventTarget.prototype;
  const lock = navigator.locks?.request.bind(navigator.locks);
  const worker = crypto.randomUUID();
  const sockets = new Map<number, SocketEvents>();
  let line: Promise<BroadcastChannel> | null = null;
  let next = 1;
  const start = async (): Promise<BroadcastChannel> => {
    // The page gets this lock when the worker is gone.
    await new Promise<void>((held) => {
      if (!lock) held();
      void lock?.(lockOf(worker), () => {
        held();
        return new Promise(() => {});
      });
    });
    const made = new BroadcastChannel(channelOf(controller));
    addEventListener.call(made, "message", ((event: MessageEvent<ToWorker>) => {
      const { data } = event;
      const events = data.to === worker ? sockets.get(data.socket) : undefined;
      if (!events) return;
      if (data.is === "open") events.open(data.protocol, []);
      else if (data.is === "message") events.message(data.data);
      else if (data.is === "error") events.error();
      else if (data.is === "close") {
        sockets.delete(data.socket);
        events.close(data.code, data.reason, data.clean);
      }
    }) as EventListener);
    return made;
  };
  return (url, protocols, events): OpenedSocket => {
    const channel = (line ??= start());
    const socket = next++;
    sockets.set(socket, events);
    const say = (message: FromWorker): void => void channel.then((open) => postMessage.call(open, message));
    say({ worker, socket, do: "open", from: from(), url: url.href, protocols });
    return {
      send: (data) => say({ worker, socket, do: "send", data }),
      close: (code, reason) => say({ worker, socket, do: "close", code, reason }),
      waiting: () => 0,
    };
  };
}

/** Page side: open the sockets that workers ask for. */
export function answerWorkers(controller: string, open: (from: URL, ...rest: Parameters<OpenSocket>) => OpenedSocket): void {
  const channel = new BroadcastChannel(channelOf(controller));
  const workers = new Map<string, Map<number, OpenedSocket>>();
  channel.onmessage = ({ data }: MessageEvent<FromWorker>) => {
    if (!("worker" in data)) return;
    const { worker, socket } = data;
    let sockets = workers.get(worker);
    if (!sockets) {
      if (data.do !== "open") return;
      sockets = new Map();
      workers.set(worker, sockets);
      const opened = sockets;
      void navigator.locks?.request(lockOf(worker), () => {
        for (const one of opened.values()) one.close(1001);
        workers.delete(worker);
      });
    }
    const say = (news: News): void => channel.postMessage({ to: worker, socket, ...news });
    if (data.do === "open") {
      sockets.set(
        socket,
        open(new URL(data.from), new URL(data.url), data.protocols, {
          open: (protocol) => say({ is: "open", protocol }),
          message: (given) => say({ is: "message", data: given }),
          error: () => say({ is: "error" }),
          close: (code, reason, clean) => {
            sockets.delete(socket);
            say({ is: "close", code, reason, clean });
          },
        }),
      );
    } else if (data.do === "send") {
      sockets.get(socket)?.send(data.data);
    } else {
      sockets.get(socket)?.close(data.code, data.reason);
    }
  };
}
