// What VS Code keeps in the browser rather than in the account's home
// folder: its layout, trusted folders, disabled extensions, profiles,
// recently opened folders and terminal history. The browser keeps it per
// address, not per account, so on its own it is lost on another browser or
// device, and two accounts that use one browser would see each other's. The
// window saves it to RAST for the account (`/api/code/browser-state`) and
// puts the account's back before VS Code loads.

/** VS Code's databases that hold its state: the account's and each folder's. */
export const STATE_PREFIX = "vscode-web-state-db";
/** VS Code's own keys of the page's local storage: its profiles. */
export const LOCAL_KEYS = ["userDataProfiles", "profileAssociations"] as const;
/** The table of each database, keys and values as text. */
const TABLE = "ItemTable";
/** Which account's state the browser holds, and as of which save. */
export const MARKER = "rast.vscode.browserState";
/** RAST keeps up to 4 MB: folders' databases go first when there is more. */
const MAX_BYTES = 3.5 * 1024 * 1024;
/** How long to wait for VS Code's database when another tab holds it. */
const WAIT_MS = 3000;

export interface BrowserState {
  version: 1;
  databases: Record<string, Record<string, string>>;
  local: Record<string, string>;
}

/** What RAST answers: the account and its saved state. */
export interface Saved {
  account: number;
  state: BrowserState | null;
  updatedAt: number | null;
}

/** What the browser holds: whose state, as of which save of RAST's. */
export interface Marker {
  account: number;
  updatedAt: number;
}

/**
 * What to do before VS Code loads: put the account's saved state back,
 * clear another account's, or keep what the browser has (its own, as new
 * as RAST's, or the state of a browser that used VS Code before RAST kept
 * it, which becomes the account's).
 */
export function decide(marker: Marker | null, saved: Saved): "restore" | "clear" | "keep" {
  const mine = marker !== null && marker.account === saved.account;
  if (saved.state === null) return marker !== null && !mine ? "clear" : "keep";
  if (!mine) return "restore";
  return (saved.updatedAt ?? 0) > marker.updatedAt ? "restore" : "keep";
}

export function readMarker(storage: Storage): Marker | null {
  try {
    const value = JSON.parse(storage.getItem(MARKER) ?? "null") as Partial<Marker> | null;
    if (!value || typeof value.account !== "number" || typeof value.updatedAt !== "number") return null;
    return { account: value.account, updatedAt: value.updatedAt };
  } catch {
    return null;
  }
}

export function writeMarker(storage: Storage, marker: Marker): void {
  try {
    storage.setItem(MARKER, JSON.stringify(marker));
  } catch {
    /* storage full or off: the next open decides again */
  }
}

/**
 * Keep a state within what RAST keeps: the folders' databases go, largest
 * first, until it fits; the account's own (`-global…`) stay.
 */
export function fit(state: BrowserState, max = MAX_BYTES): BrowserState {
  const databases = { ...state.databases };
  const size = (): number => JSON.stringify({ ...state, databases }).length;
  const folders = Object.keys(databases)
    .filter((name) => !name.startsWith(`${STATE_PREFIX}-global`))
    .sort((a, b) => JSON.stringify(databases[b]).length - JSON.stringify(databases[a]).length);
  while (size() > max && folders.length > 0) delete databases[folders.shift()!];
  return { ...state, databases };
}

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function timeout<T>(promise: Promise<T>): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error("VS Code's storage is busy")), WAIT_MS)),
  ]);
}

function openDatabase(idb: IDBFactory, name: string): Promise<IDBDatabase> {
  return timeout(
    new Promise((resolve, reject) => {
      const req = idb.open(name);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains(TABLE)) req.result.createObjectStore(TABLE);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    }),
  );
}

/** VS Code's state databases in this browser. */
async function stateDatabases(idb: IDBFactory): Promise<string[]> {
  const listed = typeof idb.databases === "function" ? await idb.databases() : [];
  const names = listed.map((db) => db.name ?? "").filter((name) => name.startsWith(STATE_PREFIX));
  // A browser that cannot list them: the account's own at least.
  return names.length > 0 || typeof idb.databases === "function"
    ? names
    : [`${STATE_PREFIX}-global`, `${STATE_PREFIX}-global-shared`];
}

/** Read VS Code's state from the browser. */
export async function snapshot(idb: IDBFactory, storage: Storage): Promise<BrowserState> {
  const databases: BrowserState["databases"] = {};
  for (const name of await stateDatabases(idb)) {
    const db = await openDatabase(idb, name);
    try {
      if (!db.objectStoreNames.contains(TABLE)) continue;
      const store = db.transaction(TABLE, "readonly").objectStore(TABLE);
      const [keys, values] = await Promise.all([request(store.getAllKeys()), request(store.getAll())]);
      const items: Record<string, string> = {};
      keys.forEach((key, i) => {
        if (typeof key === "string" && typeof values[i] === "string") items[key] = values[i] as string;
      });
      databases[name] = items;
    } finally {
      db.close();
    }
  }
  const local: Record<string, string> = {};
  for (const key of LOCAL_KEYS) {
    const value = storage.getItem(key);
    if (value !== null) local[key] = value;
  }
  return fit({ version: 1, databases, local });
}

/** Put a state in the browser in place of VS Code's own (none: clear it). */
export async function restore(idb: IDBFactory, storage: Storage, state: BrowserState | null): Promise<void> {
  const wanted = state?.databases ?? {};
  for (const name of await stateDatabases(idb)) {
    if (!(name in wanted)) {
      await timeout(
        new Promise<void>((resolve, reject) => {
          const req = idb.deleteDatabase(name);
          req.onsuccess = () => resolve();
          req.onerror = () => reject(req.error);
        }),
      );
    }
  }
  for (const [name, items] of Object.entries(wanted)) {
    if (!name.startsWith(STATE_PREFIX)) continue;
    const db = await openDatabase(idb, name);
    try {
      const tx = db.transaction(TABLE, "readwrite");
      const store = tx.objectStore(TABLE);
      store.clear();
      for (const [key, value] of Object.entries(items)) store.put(value, key);
      await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
  }
  for (const key of LOCAL_KEYS) {
    const value = state?.local[key];
    if (value === undefined) storage.removeItem(key);
    else storage.setItem(key, value);
  }
}

interface Api {
  get<T>(path: string): Promise<T>;
  put<T>(path: string, body?: unknown): Promise<T>;
}

const PATH = "/api/code/browser-state";

/**
 * The window's side: `prepare()` before VS Code loads, `save()` while and
 * after it runs. Failing either leaves VS Code as the browser has it.
 */
export function browserState(api: Api, idb: IDBFactory | undefined, storage: Storage | undefined) {
  let account: number | null = null;
  let last = "";

  async function prepare(): Promise<void> {
    if (!idb || !storage) return;
    try {
      const saved = await api.get<Saved>(PATH);
      account = saved.account;
      const marker = readMarker(storage);
      const action = decide(marker, saved);
      if (action === "keep") return;
      await restore(idb, storage, action === "restore" ? saved.state : null);
      last = action === "restore" ? JSON.stringify(saved.state) : "";
      writeMarker(storage, { account: saved.account, updatedAt: action === "restore" ? (saved.updatedAt ?? 0) : 0 });
    } catch {
      /* RAST or the browser cannot: VS Code as the browser has it */
    }
  }

  async function save(): Promise<void> {
    if (!idb || !storage || account === null) return;
    const marker = readMarker(storage);
    // Another account signed in in this browser since: not this one's.
    if (marker !== null && marker.account !== account) return;
    try {
      const state = await snapshot(idb, storage);
      const text = JSON.stringify(state);
      if (text === last) return;
      const answer = await api.put<{ updatedAt: number }>(PATH, { state });
      last = text;
      writeMarker(storage, { account, updatedAt: answer.updatedAt });
    } catch {
      /* the next save tries again */
    }
  }

  return { prepare, save };
}
