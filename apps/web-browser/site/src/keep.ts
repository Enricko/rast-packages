// Where the cookies stay between visits: this browser's own database, one
// record for each. Several windows of RAST Browser share it, and tell each
// other what changed.

import type { JarChange, SiteJar } from "./cookies";

const NAME = "rast-browser";
const STORE = "cookies";

function done<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function open(): Promise<IDBDatabase> {
  const request = indexedDB.open(NAME, 1);
  request.onupgradeneeded = () => request.result.createObjectStore(STORE);
  return done(request);
}

/** Fill the jar with what was kept, and keep what changes from now on. */
export async function keepCookies(jar: SiteJar, changed: (hosts: string[]) => void): Promise<() => Promise<void>> {
  const db = await open();
  const channel = new BroadcastChannel(NAME);
  const read = db.transaction(STORE).objectStore(STORE);
  const [ids, cookies] = await Promise.all([done(read.getAllKeys()), done(read.getAll())]);
  const now = Date.now();
  ids.forEach((id, at) => {
    const cookie = cookies[at];
    if (cookie.expires === undefined || cookie.expires > now) jar.apply({ id: String(id), cookie });
  });

  let waiting: Map<string, JarChange> | null = null;
  const write = (): void => {
    const changes = [...(waiting?.values() ?? [])];
    waiting = null;
    const store = db.transaction(STORE, "readwrite").objectStore(STORE);
    for (const { id, cookie } of changes) {
      if (cookie) store.put(cookie, id);
      else store.delete(id);
    }
    channel.postMessage(changes);
  };
  jar.onChange = (change) => {
    if (!waiting) {
      waiting = new Map();
      setTimeout(write, 100);
    }
    waiting.set(change.id, change);
  };
  channel.onmessage = (event: MessageEvent<JarChange[] | "forget">) => {
    if (event.data === "forget") {
      jar.clear();
      changed([]);
      return;
    }
    for (const change of event.data) jar.apply(change);
    changed(event.data.map(({ id }) => id.split("@")[0].slice(1)));
  };
  /** Forget them all, here and in the other windows. */
  return async () => {
    waiting = null;
    jar.clear();
    channel.postMessage("forget");
    await done(db.transaction(STORE, "readwrite").objectStore(STORE).clear());
  };
}
