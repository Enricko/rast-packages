// The window's tabs. Websites and this server's localhost have an address of
// the browser each, so a tab that goes from one to the other goes on in the
// other page: it is a trail of steps, each a tab of one of the two pages,
// and Back leads through a step's own history first and then to the step
// before.

import { nameOf } from "./address";
import { placeOf, type FromPage, type Place, type TabState, type ToPage } from "./messages";

interface Step {
  place: Place;
  /** The tab in that place's page. */
  tab: string;
  state: TabState;
  /** Back or Forward was pressed and the step has not moved yet. */
  moving: boolean;
  /** A page opened it. At localhost's place such a window shows websites, too: a program there signs somebody in. */
  opened?: boolean;
}

export interface Tab {
  readonly id: string;
  trail: Step[];
  at: number;
  /** A tab from last time: it opens when it is first shown. */
  asleep: { url: string; title: string } | null;
  /** The tab whose page opened it: the person goes back there when it closes. */
  from?: string;
}

/** What the window draws of a tab. */
export interface TabView {
  id: string;
  /** Empty for the start page, and for a blank page that a website made. */
  url: string;
  /** Where its pages are drawn; nowhere for the start page. */
  place: Place | null;
  title: string;
  icon: string | null;
  loading: boolean;
  back: boolean;
  forward: boolean;
}

export interface Outlet {
  /** Tell the page at a place something (it starts when it is first needed). */
  tell(place: Place, message: ToPage): void;
  /** Something to draw or to remember changed. */
  changed(): void;
  /** A website leads to an address of this server: whether the person lets it. */
  letLocal(from: string, url: string): Promise<boolean>;
  /** Whether somebody is at this device now. */
  here(): boolean;
}

const EMPTY: TabState = { url: "", title: "", icon: null, loading: false, back: false, forward: false };
/** What is remembered of the window, at most (RAST keeps 4 KiB). */
const KEPT = 3500;
/** Tabs a window holds at most, when pages open them. */
const MOST = 60;
/** Closed tabs that can be opened again. */
const CLOSED = 10;

export class Tabs {
  list: Tab[] = [];
  active = "";
  /** The tabs closed last, the latest at the end. */
  closed: Array<{ url: string; title: string; at: number }> = [];
  private next = 1;
  /** Shown now at each place, so that nothing is said twice. */
  private shown: Record<Place, string | null> = { web: null, local: null };

  constructor(private readonly outlet: Outlet) {}

  private get(id: string): Tab | undefined {
    return this.list.find((tab) => tab.id === id);
  }

  private step(tab: Tab): Step | undefined {
    return tab.trail[tab.at];
  }

  private holding(place: Place, inner: string): [Tab, Step] | null {
    for (const tab of this.list) {
      const step = tab.trail.find((one) => one.place === place && one.tab === inner);
      if (step) return [tab, step];
    }
    return null;
  }

  view(tab: Tab): TabView {
    const step = this.step(tab);
    const url = tab.asleep?.url ?? step?.state.url ?? "";
    const title = tab.asleep?.title || step?.state.title || (url ? nameOf(url) : "New tab");
    return {
      id: tab.id,
      url,
      place: tab.asleep ? placeOf(new URL(url)) : (step?.place ?? null),
      title,
      icon: step?.state.icon ?? null,
      loading: step?.state.loading ?? false,
      back: tab.at > 0 || (step?.state.back ?? false),
      forward: tab.at < tab.trail.length - 1 || (step?.state.forward ?? false),
    };
  }

  /** The tab in front. */
  get front(): Tab | undefined {
    return this.get(this.active);
  }

  /** A new tab: at an address, or at the start page. */
  open(url: string | null, after?: Tab): Tab {
    const tab: Tab = { id: `w${this.next++}`, trail: [], at: -1, asleep: null };
    const beside = after ? this.list.indexOf(after) + 1 : this.list.length;
    this.list.splice(beside, 0, tab);
    this.active = tab.id;
    if (url) this.go(tab, url);
    else this.show();
    return tab;
  }

  /** A link from elsewhere in RAST: in a tab of its own, or in the empty one in front. */
  visit(url: string): void {
    const { front } = this;
    const empty = front && !front.asleep && front.trail.length === 0;
    const tab: Tab = empty ? front : { id: `w${this.next++}`, trail: [], at: -1, asleep: null };
    if (!empty) this.list.push(tab);
    // It opens as soon as the browser can show it.
    tab.asleep = { url, title: "" };
    this.choose(tab.id);
  }

  /** Lead a tab to an address, as typed or chosen by the person. */
  go(tab: Tab, url: string): void {
    tab.asleep = null;
    const place = placeOf(new URL(url));
    const step = this.step(tab);
    if (step?.place === place) {
      this.cut(tab);
      this.outlet.tell(place, { do: "open", tab: step.tab, url });
      step.state = { ...step.state, loading: true };
    } else {
      this.cross(tab, place, url);
    }
    this.show();
  }

  /** Go on at the other place. */
  private cross(tab: Tab, place: Place, url: string): void {
    this.cut(tab);
    const inner = `${tab.id}.${this.next++}`;
    tab.trail.push({ place, tab: inner, state: { ...EMPTY, url, loading: true }, moving: false });
    tab.at = tab.trail.length - 1;
    this.outlet.tell(place, { do: "open", tab: inner, url });
  }

  /** The steps ahead are gone once the tab goes somewhere new. */
  private cut(tab: Tab): void {
    for (const step of tab.trail.splice(tab.at + 1)) this.outlet.tell(step.place, { do: "close", tab: step.tab });
  }

  back(tab: Tab): void {
    const step = this.step(tab);
    if (step?.state.back) {
      step.moving = true;
      this.outlet.tell(step.place, { do: "back", tab: step.tab });
    } else if (tab.at > 0) {
      tab.at -= 1;
      this.show();
    }
  }

  forward(tab: Tab): void {
    const step = this.step(tab);
    if (step?.state.forward) {
      step.moving = true;
      this.outlet.tell(step.place, { do: "forward", tab: step.tab });
    } else if (tab.at < tab.trail.length - 1) {
      tab.at += 1;
      this.show();
    }
  }

  reload(tab: Tab): void {
    const step = this.step(tab);
    if (step) this.outlet.tell(step.place, { do: "reload", tab: step.tab });
  }

  stop(tab: Tab): void {
    const step = this.step(tab);
    if (step) this.outlet.tell(step.place, { do: "stop", tab: step.tab });
  }

  choose(id: string): void {
    if (!this.get(id)) return;
    this.active = id;
    this.show();
  }

  /** The tab before or after the one in front, around the end. */
  chooseNext(by: 1 | -1): void {
    const at = this.list.findIndex((tab) => tab.id === this.active);
    const next = this.list[(at + by + this.list.length) % this.list.length];
    if (next) this.choose(next.id);
  }

  close(id: string): void {
    const tab = this.get(id);
    if (!tab) return;
    const at = this.list.indexOf(tab);
    const { url, title } = this.view(tab);
    if (isWeb(url)) this.closed = [...this.closed, { url, title, at }].slice(-CLOSED);
    this.list.splice(at, 1);
    for (const step of tab.trail) this.outlet.tell(step.place, { do: "close", tab: step.tab });
    if (this.list.length === 0) {
      this.open(null);
      return;
    }
    const beside = (tab.from && this.get(tab.from)) || this.list[Math.min(at, this.list.length - 1)];
    if (this.active === id && beside) this.active = beside.id;
    this.show();
  }

  /** The tab closed last, back at its place. */
  reopen(): void {
    const last = this.closed.pop();
    if (!last) return;
    // The empty tab that took the last one's place goes for it.
    const [only] = this.list;
    if (this.list.length === 1 && only && !only.asleep && only.trail.length === 0) this.list = [];
    const tab: Tab = { id: `w${this.next++}`, trail: [], at: -1, asleep: { url: last.url, title: last.title } };
    this.list.splice(Math.min(last.at, this.list.length), 0, tab);
    this.choose(tab.id);
  }

  /** Somebody is here: the tab in front opens. */
  wake(): void {
    if (this.front?.asleep) this.show();
  }

  /** Bring the tab in front into view at its place, and none at the other. */
  show(): void {
    const tab = this.front;
    if (tab?.asleep && this.outlet.here()) {
      this.go(tab, tab.asleep.url);
      return;
    }
    const step = tab && this.step(tab);
    for (const place of ["web", "local"] as const) {
      const inner = step?.place === place ? step.tab : null;
      if (this.shown[place] === inner) continue;
      this.shown[place] = inner;
      this.outlet.tell(place, { do: "show", tab: inner });
    }
    this.outlet.changed();
  }

  /** The page at a place says something about its tabs. */
  async heard(place: Place, message: FromPage): Promise<void> {
    switch (message.is) {
      case "tab": {
        const [tab, step] = this.holding(place, message.tab) ?? [];
        if (!tab || !step) return;
        const state = checked(message.state, place, step.opened);
        if (!state) return;
        const moved = state.url !== step.state.url;
        step.state = state;
        // It went on from here by itself: the steps ahead are of another way.
        if (moved && !step.moving && this.step(tab) === step && tab.at < tab.trail.length - 1) this.cut(tab);
        if (moved) step.moving = false;
        break;
      }
      case "opened": {
        if (this.list.length >= MOST) {
          this.outlet.tell(place, { do: "close", tab: message.tab });
          return;
        }
        const [from] = this.holding(place, message.from) ?? [];
        const step: Step = { place, tab: message.tab, state: { ...EMPTY, loading: true }, moving: false, opened: true };
        const tab: Tab = { id: `w${this.next++}`, trail: [step], at: 0, asleep: null, from: from?.id };
        const beside = from ? this.list.indexOf(from) + 1 : this.list.length;
        this.list.splice(beside, 0, tab);
        if (message.front) this.choose(tab.id);
        break;
      }
      case "closed": {
        const [tab, step] = this.holding(place, message.tab) ?? [];
        if (!tab || !step) return;
        if (this.shown[place] === step.tab) this.shown[place] = null;
        const at = tab.trail.indexOf(step);
        tab.trail.splice(at, 1);
        if (tab.trail.length === 0) {
          this.close(tab.id);
          return;
        }
        if (tab.at >= at) tab.at = Math.max(0, tab.at - 1);
        this.show();
        return;
      }
      case "elsewhere": {
        const [tab, step] = this.holding(place, message.tab) ?? [];
        if (!tab || !step || !isWeb(message.url)) return;
        const to = placeOf(new URL(message.url));
        const stays = to === place;
        // From a website in a window of localhost to another program there.
        if (stays && !(place === "local" && step.opened)) return;
        const from = isWeb(message.from) && (stays || placeOf(new URL(message.from)) === place) ? message.from : step.state.url;
        if (to === "local" && !(await this.outlet.letLocal(from, message.url))) return;
        if (!this.list.includes(tab) || this.step(tab) !== step) return;
        if (stays) {
          this.outlet.tell(place, { do: "open", tab: step.tab, url: message.url });
          return;
        }
        // A tab a page opened for this alone has nothing to go back to.
        const empty = step.state.url === "" ? step : null;
        this.cross(tab, to, message.url);
        if (empty) {
          tab.trail.shift();
          tab.at = 0;
          this.outlet.tell(place, { do: "close", tab: empty.tab });
          if (this.shown[place] === empty.tab) this.shown[place] = null;
        }
        this.show();
        return;
      }
      default:
        return;
    }
    this.outlet.changed();
  }

  /** The page at a place began anew: its tabs open again when they are shown. */
  lost(place: Place): void {
    this.shown[place] = null;
    for (const tab of this.list) {
      if (!tab.trail.some((step) => step.place === place)) continue;
      const { url, title } = this.view(tab);
      for (const step of tab.trail) {
        if (step.place !== place) this.outlet.tell(step.place, { do: "close", tab: step.tab });
      }
      tab.trail = [];
      tab.at = -1;
      tab.asleep = url ? { url, title } : null;
    }
    this.show();
  }

  /** The window's tabs for next time: addresses, titles and which one is in front. */
  kept(): { tabs: [string, string][]; active: number } {
    const all = this.list.map((tab) => this.view(tab)).filter(({ url }) => url.length > 0 && url.length < 1500);
    const active = Math.max(0, all.findIndex(({ id }) => id === this.active));
    const tabs: [string, string][] = [];
    let size = 0;
    for (const { url, title } of all) {
      const one: [string, string] = [url, title.slice(0, 60)];
      size += new TextEncoder().encode(JSON.stringify(one)).length + 1;
      if (size > KEPT) break;
      tabs.push(one);
    }
    return { tabs, active: Math.min(active, Math.max(0, tabs.length - 1)) };
  }

  /** The tabs of last time, or one at `url`, or a new one. */
  restore(params: unknown): void {
    const { tabs, active, url } = (params ?? {}) as { tabs?: unknown; active?: unknown; url?: unknown };
    const known: unknown[] = isWeb(url) ? [[url, ""]] : Array.isArray(tabs) ? tabs.slice(0, 100) : [];
    this.list = [];
    for (const one of known) {
      if (!Array.isArray(one) || !isWeb(one[0])) continue;
      this.list.push({ id: `w${this.next++}`, trail: [], at: -1, asleep: { url: one[0], title: String(one[1] ?? "") } });
    }
    const front = this.list[Number(active) || 0] ?? this.list[0];
    if (!front) this.open(null);
    else this.choose(front.id);
  }

  /** The window went on at another device: while nothing is open here, it shows the same. */
  follow(params: unknown): void {
    if (this.list.every((tab) => tab.trail.length === 0)) this.restore(params);
  }
}

/** What a page says of its tab, as far as it can be drawn here: websites run beside the one who says it. */
function checked(said: TabState, place: Place, opened = false): TabState | null {
  if (typeof said !== "object" || said === null) return null;
  const { url, title, icon } = said;
  if (url !== "" && !(isWeb(url) && (placeOf(new URL(url)) === place || (opened && place === "local")))) return null;
  return {
    url,
    title: String(title ?? "").slice(0, 200),
    icon: typeof icon === "string" && icon.startsWith("data:image/") ? icon : null,
    loading: said.loading === true,
    back: said.back === true,
    forward: said.forward === true,
  };
}

export function isWeb(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    return ["http:", "https:"].includes(new URL(value).protocol);
  } catch {
    return false;
  }
}
