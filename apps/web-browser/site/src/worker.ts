// This browser's part in a website's workers: the page layer, without a
// page. What a worker asks for goes through the service worker as a page's
// requests do.

import { CookieJar, ScramjetClient, setWasm, type ScramjetConfig } from "@mercuryworkshop/scramjet";
import { giveSockets } from "./page-socket";
import { pageInterface, PREFIX } from "./scripts";
import { wallStorage } from "./walls";
import { lineToPage } from "./worker-line";

interface WorkerStart {
  prefix: string;
  config: ScramjetConfig;
}

const own = globalThis as unknown as Record<string, unknown>;

own.$rastBrowser = ({ prefix, config }: WorkerStart): void => {
  delete own.$rastBrowser;
  setWasm(Uint8Array.from(atob(own.WASM as string), (one) => one.charCodeAt(0)));
  delete own.WASM;
  const address = new URL(prefix);
  const line = lineToPage(address.pathname.slice(PREFIX.length).split("/")[0], () => client.url.origin);
  const client = new ScramjetClient(globalThis, {
    context: {
      config,
      prefix: address,
      cookieJar: new CookieJar(),
      interface: pageInterface(address, config),
    },
    // Nothing leaves a worker but what the service worker sees.
    transport: null as never,
    sendSetCookie: async () => {},
    hookSubcontext: () => null as never,
    initHeaders: [],
    history: [],
  });
  client.hook();
  giveSockets(globalThis, () => client.url.href, line);
  wallStorage(client, globalThis as unknown as Parameters<typeof wallStorage>[1], {});
};
