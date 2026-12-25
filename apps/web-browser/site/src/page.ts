// The page at the browser's own address, in a frame of RAST Browser's
// window. Without that window around it, it does nothing: the window alone
// gives it a way out (the relay) and says what to open.

import { Controller } from "./controller";
import { keepCookies } from "./keep";
import { HELLO, START, type FromPage, type Start, type ToPage } from "./messages";
import { Network, relays } from "./network";
import { file } from "./scripts";

declare const VERSION: string;
/** Set for builds that tests look into (`--open`), never for a package. */
declare const OPEN: boolean;

/** The service worker of this build, once it answers for this page. */
async function worker(): Promise<ServiceWorker> {
  const registration = await navigator.serviceWorker.register(`/sw.js?v=${VERSION}`, { updateViaCache: "none" });
  const running = registration.installing ?? registration.waiting ?? registration.active!;
  if (running.state !== "activated") {
    await new Promise<void>((resolve, reject) => {
      running.addEventListener("statechange", () => {
        if (running.state === "activated") resolve();
        if (running.state === "redundant") reject(new Error("the service worker did not start"));
      });
    });
  }
  return running;
}

/** The window's first message, with the port for everything after it. */
function started(): Promise<{ start: Start; port: MessagePort }> {
  return new Promise((resolve) => {
    addEventListener("message", function hear(event: MessageEvent) {
      const start = event.data as Partial<Start> | null;
      if (event.source !== parent || start?.type !== START || !event.ports[0]) return;
      removeEventListener("message", hear);
      resolve({ start: start as Start, port: event.ports[0] });
    });
    parent.postMessage({ type: HELLO }, "*");
  });
}

/** Forget everything websites keep here. */
async function forget(cookies: () => Promise<void>): Promise<void> {
  await cookies();
  localStorage.clear();
  sessionStorage.clear();
  for (const name of await caches.keys()) await caches.delete(name);
  const databases = (await indexedDB.databases?.()) ?? [];
  await Promise.all(
    databases
      .filter(({ name }) => name && name !== "rast-browser")
      .map(
        ({ name }) =>
          new Promise<void>((resolve) => {
            const request = indexedDB.deleteDatabase(name!);
            request.onsuccess = request.onerror = request.onblocked = () => resolve();
          }),
      ),
  );
  try {
    const root = await navigator.storage.getDirectory();
    for await (const name of (root as unknown as { keys(): AsyncIterable<string> }).keys()) {
      await root.removeEntry(name, { recursive: true });
    }
  } catch {
    // This browser keeps no files for pages.
  }
}

async function run(): Promise<void> {
  if (parent === window) return; // opened by itself: the text on it says so
  document.body.className = "framed";
  const { start, port } = await started();
  const say = (message: FromPage): void => port.postMessage(message);
  try {
    if (!("serviceWorker" in navigator)) throw new Error("this browser keeps service workers from pages in frames");
    const network = new Network(file("libcurl.wasm"));
    const [service, code] = await Promise.all([
      worker(),
      fetch(file("scramjet.wasm")).then((answer) => answer.arrayBuffer()),
      network.init(),
    ]);
    const controller = new Controller(start.place, network, new Uint8Array(code), say, document.body);
    const forgetCookies = await keepCookies(controller.jar, (hosts) => controller.cookiesChanged(hosts));
    if (OPEN) Object.assign(globalThis, { rastBrowser: { controller, network, relays } });
    controller.answerTo(service);
    navigator.serviceWorker.addEventListener("message", (event) => {
      const { who } = (event.data ?? {}) as { who?: string };
      if (who === controller.id) controller.answerTo(event.source as ServiceWorker);
    });
    navigator.serviceWorker.startMessages();
    addEventListener("pagehide", () => navigator.serviceWorker.controller?.postMessage({ bye: controller.id }));

    port.onmessage = ({ data, ports }: MessageEvent<ToPage>) => {
      switch (data.do) {
        case "open":
          controller.open(data.tab, data.url);
          break;
        case "show":
          controller.show(data.tab);
          break;
        case "close":
          controller.close(data.tab);
          break;
        case "back":
        case "forward":
        case "reload":
        case "stop":
          controller.tabs.get(data.tab)?.[data.do]();
          break;
        case "relay":
          relays.set(data.place, ports[0]);
          break;
        case "relay-gone":
          relays.drop(data.place);
          break;
        case "forget":
          for (const id of [...controller.tabs.keys()]) controller.close(id);
          controller.cache.clear();
          void forget(forgetCookies).then(() => say({ is: "forgotten" }));
          break;
      }
    };
    say({ is: "ready" });
  } catch (error) {
    say({ is: "unable", message: error instanceof Error ? error.message : String(error) });
  }
}

void run();
