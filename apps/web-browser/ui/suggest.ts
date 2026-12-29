// What the address bar offers while somebody types: tabs that are open,
// favorites, programs on this server and the pages visited on this device.
// Those are kept in this browser, for the account, until browsing data is
// forgotten; the server is not told of them.

import { shown } from "./address";

export interface Visit {
  url: string;
  title: string;
  /** How often, and when last. */
  times: number;
  at: number;
}

export interface Suggestion {
  kind: "tab" | "favorite" | "local" | "visited";
  title: string;
  url: string;
  /** The open tab to go to. */
  tab?: string;
}

/** Pages remembered at most, and the longest address of one. */
const MOST = 400;
const LONGEST = 600;
/** Suggestions shown at most. */
export const OFFERED = 7;

type Store = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export class Visits {
  list: Visit[];

  constructor(
    private readonly key: string,
    private readonly store: Store | null,
  ) {
    this.list = this.read();
  }

  private read(): Visit[] {
    try {
      const kept: unknown = JSON.parse(this.store?.getItem(this.key) ?? "[]");
      if (!Array.isArray(kept)) return [];
      return kept.filter((one): one is Visit => typeof one?.url === "string" && /^https?:\/\//.test(one.url) && typeof one.title === "string" && Number.isFinite(one.times) && Number.isFinite(one.at)).slice(0, MOST);
    } catch {
      return [];
    }
  }

  private keep(): void {
    try {
      this.store?.setItem(this.key, JSON.stringify(this.list));
    } catch {
      // Full, or not allowed here: they are known until the window closes.
    }
  }

  /** A page was opened, or (`again` false) said its title only now. */
  note(url: string, title: string, now: number, again = true): void {
    if (url.length > LONGEST) return;
    // Another window of the account may have noted some since.
    this.list = this.read().length ? this.read() : this.list;
    const known = this.list.find((one) => one.url === url);
    const visit: Visit = { url, title: title.slice(0, 120), times: (known?.times ?? 0) + (again || !known ? 1 : 0), at: now };
    this.list = [visit, ...this.list.filter((one) => one !== known)].slice(0, MOST);
    this.keep();
  }

  forget(url?: string): void {
    this.list = url === undefined ? [] : this.read().filter((one) => one.url !== url);
    if (this.list.length) this.keep();
    else this.store?.removeItem(this.key);
  }
}

/** Without accents and capitals: "cafe" finds "Café". */
const plain = (text: string): string => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

/** How well a page fits what is typed; 0: not at all. */
function fit(words: string[], address: string, title: string): number {
  let points = 0;
  for (const word of words) {
    if (address.startsWith(word)) points += 6;
    else if (new RegExp(`(^|[^\\p{L}\\p{N}])${word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "u").test(title)) points += 4;
    else if (address.includes(word)) points += word.length > 1 ? 2 : 0;
    else if (title.includes(word)) points += word.length > 1 ? 1 : 0;
    else return 0;
  }
  return points;
}

const WEIGHT: Record<Suggestion["kind"], number> = { tab: 3, favorite: 3, local: 2, visited: 0 };

/** What fits the typed text, best first, each address once. */
export function suggest(typed: string, from: { tabs: Suggestion[]; favorites: Array<{ title: string; url: string }>; ports: Array<{ port: number; title: string | null }>; visits: Visit[] }, now: number): Suggestion[] {
  const words = plain(typed.trim().replace(/^https?:\/\/(www\.)?/i, "")).split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];
  const all: Array<Suggestion & { more: number }> = [
    ...from.tabs.map((one) => ({ ...one, more: 0 })),
    ...from.favorites.map(({ title, url }) => ({ kind: "favorite" as const, title, url, more: 0 })),
    ...from.ports.map(({ port, title }) => ({ kind: "local" as const, title: title ?? `localhost:${port}`, url: `http://localhost:${port}/`, more: 0 })),
    // Often and lately: at most as much as a favorite.
    ...from.visits.map(({ title, url, times, at }) => ({ kind: "visited" as const, title, url, more: Math.min(2, Math.log2(times + 1) / 2) + (now - at < 7 * 86_400_000 ? 0.5 : 0) })),
  ];
  const best = new Map<string, { one: Suggestion; points: number }>();
  for (const { more, ...one } of all) {
    const points = fit(words, plain(shown(one.url)), plain(one.title));
    if (!points) continue;
    const total = points + WEIGHT[one.kind] + more;
    const known = best.get(one.url);
    if (!known || known.points < total) best.set(one.url, { one, points: total });
  }
  return [...best.values()]
    .sort((a, b) => b.points - a.points || a.one.url.length - b.one.url.length)
    .slice(0, OFFERED)
    .map(({ one }) => one);
}
