// RAST Browser's window: tabs, an address bar and a start page around the
// browser's pages. The person's own browser draws the websites; this server
// passes their connections on (relay.ts).

import { apiErrorMessage } from "../../core/api";
import type { AppContext, AppInstance } from "../../core/app";
import { clear, h } from "../../core/dom";
import { iconEl } from "../../core/icons";
import { getRealtime } from "../../core/realtime";
import { confirmDialog, contextMenu, copyText, modal, promptDialog, type ContextMenuItem } from "../../core/ui";
import { destination, SEARCHES, shown, type Search } from "./address";
import * as api from "./api";
import { placeOf, type FromPage, type Place } from "./messages";
import { PlacePage } from "./place";
import { Relay } from "./relay";
import { chooseAddresses, lookAtAddresses } from "./setup";
import { startPage } from "./start";
import { suggest, Visits, type Suggestion } from "./suggest";
import { isWeb, Tabs, type Tab, type TabView } from "./tabs";

/** Programs on localhost are looked for this often while the start page shows. */
const LOOK_AGAIN = 5000;

type PlaceState = "starting" | "ready" | "silent" | { unable: string };

const SOURCE = "https://github.com/Enricko/rast-packages/tree/main/apps/web-browser";
const OUTSIDE = "Open in your own browser";
/** Whether the person's own browser can open an address, too: it does not see this server's localhost. */
const goesOutside = (url: string): boolean => isWeb(url) && placeOf(new URL(url)) === "web";
/** Whoever did something at this device is here for this long. */
const STAYS = 10_000;

/**
 * Whether somebody is at this device. RAST opens an account's windows on
 * all of its devices at once; only the one in use loads the pages (and is
 * heard).
 */
class Presence {
  private seen = navigator.userActivation?.isActive ? Date.now() : 0;
  private static readonly SIGNS = ["pointermove", "pointerdown", "keydown", "wheel", "touchstart"];

  constructor(private readonly came: () => void) {
    for (const sign of Presence.SIGNS) window.addEventListener(sign, this.sign, { capture: true, passive: true });
  }

  readonly sign = (): void => {
    this.seen = Date.now();
    this.came();
  };

  get here(): boolean {
    return Date.now() - this.seen < STAYS;
  }

  end(): void {
    for (const sign of Presence.SIGNS) window.removeEventListener(sign, this.sign, true);
  }
}

/** Where this device keeps the pages visited; none in a closed-off page. */
function deviceStore(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

/** Open a page in the person's own browser, which RAST is open in. The mark keeps the desktop from sending the link here. */
function openOutside(url: string): void {
  const link = h("a", { href: url, target: "_blank", rel: "noopener noreferrer", dataset: { browser: "own" } });
  document.body.append(link);
  link.click();
  link.remove();
}

export function mountBrowser(ctx: AppContext): AppInstance {
  const admin = ctx.store.isAdmin();
  const mac = /mac/i.test(navigator.platform);
  let gone = false;
  const people = new Presence(() => sites && tabs.wake());
  let settings: api.Settings = { search: "bing", favorites: [] };
  let sites: api.Addresses | null = null;
  let ports: api.LocalPage[] | null = admin ? [] : null;
  let trouble: string | null = null;
  let typing = false;
  let saved = JSON.stringify(ctx.params);
  let following = false;
  const pages: Partial<Record<Place, PlacePage>> = {};
  const states: Partial<Record<Place, PlaceState>> = {};
  const relays: Partial<Record<Place, Relay>> = {};
  const visits = new Visits(`rast.webbrowser.visits.${ctx.store.get().user?.id ?? 0}`, deviceStore());
  /** The page each tab was noted at, so that it counts once. */
  const noted = new Map<string, string>();

  // ------------------------------------------------------------- layout
  const iconButton = (icon: string, label: string, onClick: (event: MouseEvent) => void): HTMLButtonElement =>
    h("button", { class: "rwb-icon", type: "button", title: label, ariaLabel: label, onClick }, iconEl(icon, 17));
  const swap = (button: HTMLButtonElement, icon: string, label: string): void => {
    if (button.title === label) return;
    button.title = label;
    button.setAttribute("aria-label", label);
    button.replaceChildren(iconEl(icon, 17));
  };
  const withFront = (act: (tab: Tab) => void) => (): void => {
    if (tabs.front) act(tabs.front);
  };
  const back = iconButton("arrow-left", "Back", withFront((tab) => tabs.back(tab)));
  const forward = iconButton("arrow-left", "Forward", withFront((tab) => tabs.forward(tab)));
  forward.classList.add("rwb-turned");
  const reload = iconButton("refresh", "Reload", withFront((tab) => (tabs.view(tab).loading ? tabs.stop(tab) : tabs.reload(tab))));
  const kind = h("span", { class: "rwb-kind", ariaHidden: true });
  const address = h("input", {
    class: "rwb-address",
    type: "text",
    inputMode: "url",
    spellcheck: false,
    autocomplete: "off",
    placeholder: "Search or type an address",
    ariaLabel: "Address",
    role: "combobox",
  });
  address.setAttribute("aria-autocomplete", "list");
  address.setAttribute("aria-expanded", "false");
  const offers = h("div", { class: "rwb-offers", role: "listbox", ariaLabel: "Suggestions", hidden: true });
  const star = iconButton("star", "Add to favorites", withFront((tab) => void toggleFavorite(tabs.view(tab))));
  star.classList.add("rwb-star");
  const bar = h("form", { class: "rwb-bar", role: "search" }, kind, address, star, offers);
  const local = h(
    "button",
    { class: "rwb-local", type: "button", title: "Programs on this server's localhost", onClick: () => void showLocal() },
    iconEl("terminal", 16),
    h("span", {}, "Local"),
  );
  local.hidden = !admin;
  const more = iconButton("more", "More", () => showMore());
  const strip = h("div", { class: "rwb-tabs", role: "tablist", ariaLabel: "Tabs" });
  const plus = iconButton("plus", "New tab", () => newTab());
  const cover = h("div", { class: "rwb-cover" });
  const view = h("div", { class: "rwb-view" }, cover);
  const root = h(
    "div",
    { class: "app-rwb" },
    h("div", { class: "rwb-strip" }, strip, plus),
    h("div", { class: "rwb-toolbar" }, back, forward, reload, bar, local, more),
    view,
  );
  ctx.root.replaceChildren(root);
  ctx.root.dataset.sync = "off"; // the window's own places are kept by saveState

  // -------------------------------------------------------------- places
  const relay = (place: Place): Relay => (relays[place] ??= new Relay(place, () => ctx.api.getCsrfToken()));

  const page = (place: Place): PlacePage | null => {
    const known = pages[place];
    if (known) return known;
    const url = sites?.addresses.find(({ name }) => name === place)?.url;
    if (!url) return null;
    // Websites get the way to websites alone. Localhost pages use both:
    // many load a script or a font from the web.
    const ways = place === "web" ? { web: relay("web") } : { web: relay("web"), local: relay("local") };
    const made = new PlacePage(place, url, ways, {
      heard: (message) => heard(place, message),
      state: (state) => {
        states[place] = state;
        draw();
      },
      lost: () => tabs.lost(place),
    });
    pages[place] = made;
    view.append(made.element);
    made.start();
    return made;
  };

  const heard = (place: Place, message: FromPage): void => {
    if (message.is === "key") {
      act(message.key);
    } else if (message.is === "forgotten") {
      tabs.lost(place);
    } else if (message.is === "unsaved") {
      ctx.toast.error(message.name ? `${String(message.name).slice(0, 80)} was not saved: the website did not send it` : "The website did not send the file");
    } else {
      void tabs.heard(place, message);
    }
  };

  const tabs = new Tabs({
    tell: (place, message) => {
      // Nothing to show or close at a page that has not started.
      if (!pages[place] && message.do !== "open") return;
      page(place)?.tell(message);
    },
    changed: () => draw(),
    here: () => sites !== null && people.here,
    letLocal: async (from, url) => {
      const address = shown(url);
      if (!admin) {
        ctx.toast.info("localhost opens for administrators");
        return false;
      }
      return confirmDialog({
        title: "Open a program on this server?",
        message: `${from ? new URL(from).host : "A website"} leads to ${address.length > 160 ? `${address.slice(0, 160)}…` : address}`,
        confirmLabel: "Open",
        within: ctx.root,
      });
    },
  });

  // --------------------------------------------------------- suggestions
  let offered: Suggestion[] = [];
  /** The one the arrow keys are at; -1: what is typed. */
  let picked = -1;
  let typed = "";

  const OFFER_ICON: Record<Suggestion["kind"], string> = { tab: "layers", favorite: "star", local: "terminal", visited: "clock" };

  const pick = (at: number): void => {
    picked = at;
    [...offers.children].forEach((row, index) => {
      row.classList.toggle("on", index === at);
      row.setAttribute("aria-selected", String(index === at));
    });
    address.value = at < 0 ? typed : shown(offered[at]!.url);
    const row = offers.children[at];
    if (row) address.setAttribute("aria-activedescendant", row.id);
    else address.removeAttribute("aria-activedescendant");
  };

  const offer = (next: Suggestion[]): void => {
    offered = next;
    picked = -1;
    offers.hidden = next.length === 0;
    address.setAttribute("aria-expanded", String(next.length > 0));
    address.removeAttribute("aria-activedescendant");
    offers.replaceChildren(
      ...next.map((one, index) =>
        h(
          "div",
          {
            class: "rwb-offer",
            role: "option",
            id: `${ctx.window.id}-offer-${index}`,
            ariaSelected: false,
            // The address bar keeps the keyboard until the choice is made.
            onPointerDown: (event) => event.preventDefault(),
            onClick: () => choose(one),
          },
          iconEl(OFFER_ICON[one.kind], 14),
          h("span", { class: "rwb-offer-title" }, one.title || shown(one.url)),
          h("span", { class: "rwb-offer-url" }, one.kind === "tab" ? "Switch to this tab" : shown(one.url)),
        ),
      ),
    );
  };

  const choose = (one: Suggestion): void => {
    offer([]);
    if (one.tab && tabs.list.some((tab) => tab.id === one.tab)) {
      typing = false;
      address.blur();
      tabs.choose(one.tab);
    } else lead(one.url);
  };

  const lookUp = (): void => {
    typed = address.value;
    const open = tabs.list
      .filter((tab) => tab.id !== tabs.active)
      .map((tab) => tabs.view(tab))
      .filter(({ url }) => url)
      .map(({ id, title, url }): Suggestion => ({ kind: "tab", title, url, tab: id }));
    offer(suggest(typed, { tabs: open, favorites: settings.favorites, ports: admin ? (ports ?? []) : [], visits: visits.list }, Date.now()));
  };

  /** Pages that opened in a tab are offered another time. */
  const noteVisits = (): void => {
    for (const tab of tabs.list) {
      const { id, url, title, loading } = tabs.view(tab);
      if (!url || loading || tab.asleep || !isWeb(url)) continue;
      const now = `${url} ${title}`;
      const before = noted.get(id);
      if (before === now) continue;
      noted.set(id, now);
      visits.note(url, title, Date.now(), !before?.startsWith(`${url} `));
    }
  };

  /** Lead the tab in front to an address the person chose. */
  const lead = (url: string): void => {
    if (placeOf(new URL(url)) === "local" && !admin) {
      ctx.toast.info("localhost opens for administrators");
      return;
    }
    typing = false;
    address.blur();
    if (tabs.front) tabs.go(tabs.front, url);
  };

  const newTab = (): void => {
    tabs.open(null);
    address.focus();
  };

  // ------------------------------------------------------------- drawing
  const drawn = new Map<string, { el: HTMLElement; icon: HTMLElement; name: HTMLElement; said: string }>();

  const drawTabs = (): void => {
    const views = tabs.list.map((tab) => tabs.view(tab));
    for (const id of [...drawn.keys()]) {
      if (views.some((one) => one.id === id)) continue;
      drawn.get(id)?.el.remove();
      drawn.delete(id);
    }
    views.forEach((one, at) => {
      let known = drawn.get(one.id);
      if (!known) {
        const icon = h("span", { class: "rwb-tab-icon", ariaHidden: true });
        const name = h("span", { class: "rwb-tab-name" });
        const close = h(
          "button",
          {
            class: "rwb-tab-close",
            type: "button",
            tabIndex: -1,
            title: "Close tab",
            ariaLabel: "Close tab",
            onClick: (event) => {
              event.stopPropagation();
              tabs.close(one.id);
            },
          },
          iconEl("close", 12),
        );
        const el = h(
          "div",
          {
            class: "rwb-tab",
            role: "tab",
            onClick: () => tabs.choose(one.id),
            onContextMenu: (event) => {
              event.preventDefault();
              tabMenu(event, one.id);
            },
            onKeyDown: (event) => {
              if (event.key === "Enter" || event.key === " ") tabs.choose(one.id);
              else if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
                tabs.chooseNext(event.key === "ArrowRight" ? 1 : -1);
                drawn.get(tabs.active)?.el.focus();
              } else return;
              event.preventDefault();
            },
          },
          icon,
          name,
          close,
        );
        el.addEventListener("auxclick", (event) => {
          if (event.button === 1) tabs.close(one.id);
        });
        known = { el, icon, name, said: "" };
        drawn.set(one.id, known);
      }
      const active = one.id === tabs.active;
      const said = JSON.stringify([one.title, one.icon, one.loading, active]);
      if (known.said !== said) {
        known.said = said;
        known.name.textContent = one.title;
        known.el.title = one.title;
        known.el.classList.toggle("active", active);
        known.el.setAttribute("aria-selected", String(active));
        known.el.tabIndex = active ? 0 : -1;
        clear(known.icon);
        if (one.loading) {
          known.icon.append(h("span", { class: "spinner rwb-spinner" }));
        } else if (one.icon) {
          const picture = h("img", {});
          picture.src = one.icon;
          picture.alt = "";
          known.icon.append(picture);
        } else {
          known.icon.append(iconEl(!one.place ? "star" : one.place === "local" ? "terminal" : "network", 14));
        }
        if (active) known.el.scrollIntoView({ block: "nearest", inline: "nearest" });
      }
      if (strip.children[at] !== known.el) strip.insertBefore(known.el, strip.children[at] ?? null);
    });
  };

  const drawBar = (one: TabView): void => {
    back.disabled = !one.back;
    forward.disabled = !one.forward;
    reload.disabled = one.url === "";
    if (one.loading) swap(reload, "close", "Stop");
    else swap(reload, "refresh", "Reload");
    if (!typing) address.value = one.url ? shown(one.url) : one.place && !one.loading ? "about:blank" : "";
    const web = one.url !== "";
    const { place } = one;
    const icon = !web ? "search" : place === "local" ? "terminal" : one.url.startsWith("https:") ? "lock" : "info";
    const says = !web ? "" : place === "local" ? "A program on this server" : one.url.startsWith("https:") ? "Private connection" : "Open connection";
    if (kind.dataset.icon !== icon) {
      kind.dataset.icon = icon;
      kind.replaceChildren(iconEl(icon, 14));
    }
    kind.title = says;
    star.hidden = !web;
    const starred = settings.favorites.some(({ url }) => url === one.url);
    swap(star, starred ? "star-filled" : "star", starred ? "Remove from favorites" : "Add to favorites");
    star.classList.toggle("on", starred);
    local.classList.toggle("on", web && place === "local");
  };

  /** What lies over the pages: the start page, or why there is none to see. */
  const drawCover = (one: TabView): void => {
    const show = (what: string, make: () => HTMLElement | null): void => {
      const key = `${what} ${one.url}`;
      cover.hidden = false;
      if (cover.dataset.key === key) return;
      cover.dataset.key = key;
      cover.replaceChildren(make() ?? "");
    };
    const button = (label: string, act: () => void, main = false): HTMLElement =>
      h("button", { class: `btn ${main ? "btn-primary" : "btn-subtle"}`, type: "button", onClick: act }, label);
    // Whatever is wrong here, a page that waits opens in the person's own browser.
    const outside = goesOutside(one.url) ? [button(OUTSIDE, () => openOutside(one.url))] : [];
    const notice = (title: string, text: string, ...actions: HTMLElement[]): HTMLElement =>
      h("div", { class: "rwb-notice" }, h("h2", {}, title), h("p", {}, text), h("div", { class: "rwb-actions" }, ...actions, ...outside));

    if (trouble) {
      show(`trouble ${trouble}`, () => notice("The browser is not ready", trouble!, button("Try again", () => void begin(), true)));
      return;
    }
    if (!sites) {
      show("wait", () => null);
      return;
    }
    const needed = admin ? sites.addresses : sites.addresses.filter(({ name }) => name === "web");
    if (needed.some(({ url }) => !url)) {
      show(`setup ${admin}`, () =>
        admin
          ? notice(
              "Two addresses first",
              "Pages are drawn at addresses of their own, so that websites stay apart from RAST.",
              button("Choose them", () => changeAddresses(), true),
            )
          : notice("Almost ready", "An administrator chooses the browser's addresses first."),
      );
      return;
    }
    const { rast } = sites;
    if (rast && rast !== window.location.origin && needed.some(({ host }) => !host?.endsWith(".localhost"))) {
      const { host } = new URL(rast);
      show("elsewhere", () =>
        notice(`Open RAST at ${host}`, "The browser's pages show there.", button("Go there", () => window.location.assign(rast), true)),
      );
      return;
    }
    const { place } = one;
    if (!place) {
      const key = `start ${JSON.stringify([settings.favorites, ports])}`;
      show(key, () =>
        startPage(settings.favorites, ports, {
          open: lead,
          rename: (favorite) => void renameFavorite(favorite),
          remove: (favorite) => void keep({ ...settings, favorites: settings.favorites.filter((it) => it.url !== favorite.url) }),
        }),
      );
      return;
    }
    const state = states[place];
    if (state === "silent") {
      const host = sites.addresses.find(({ name }) => name === place)?.host ?? "";
      show(`silent ${place}`, () =>
        notice(
          `${host} has not answered`,
          "The browser draws its pages there.",
          button("Try again", () => restart(place), true),
          ...(admin ? [button("Look at the address", () => void lookAtAddresses(ctx, changeAddresses))] : []),
        ),
      );
    } else if (typeof state === "object") {
      show(`unable ${state.unable}`, () =>
        notice("This browser needs a newer one", `RAST Browser runs in current versions of Chrome, Edge and Firefox. (${state.unable})`),
      );
    } else if (state === "starting") {
      show("starting", () => h("div", { class: "rwb-starting" }, h("span", { class: "spinner" })));
    } else {
      cover.hidden = true;
      cover.dataset.key = "";
    }
  };

  const draw = (): void => {
    const front = tabs.front;
    if (gone || !front) return;
    const one = tabs.view(front);
    drawTabs();
    drawBar(one);
    drawCover(one);
    noteVisits();
    for (const place of ["web", "local"] as const) {
      const here = one.place === place && states[place] === "ready";
      pages[place]?.element.classList.toggle("shown", here);
    }
    ctx.setTitle(one.place ? `${one.title} – RAST Browser` : "RAST Browser");
    const state = tabs.kept();
    const text = JSON.stringify(state);
    if (text !== saved) {
      saved = text;
      if (!following) ctx.saveState(state);
    }
  };

  // ------------------------------------------------------------- actions
  const act = (what: Extract<FromPage, { is: "key" }>["key"]): void => {
    if (what === "address") address.focus();
    else if (what === "new") newTab();
    else if (what === "close") tabs.close(tabs.active);
    else tabs.chooseNext(what === "next" ? 1 : -1);
  };

  address.addEventListener("focus", () => {
    typing = true;
    const url = tabs.front ? tabs.view(tabs.front).url : "";
    if (url) address.value = url;
    address.select();
  });
  address.addEventListener("blur", () => {
    typing = false;
    offer([]);
    draw();
  });
  address.addEventListener("input", lookUp);
  address.addEventListener("keydown", (event) => {
    if ((event.key === "ArrowDown" || event.key === "ArrowUp") && offered.length > 0) {
      // Past the last one is what was typed.
      const places = offered.length + 1;
      pick(((picked + 1 + (event.key === "ArrowDown" ? 1 : -1) + places) % places) - 1);
      event.preventDefault();
    } else if (event.key === "Delete" && event.shiftKey && offered[picked]?.kind === "visited") {
      visits.forget(offered[picked]!.url);
      address.value = typed;
      lookUp();
      event.preventDefault();
    } else if (event.key === "Escape") {
      event.stopPropagation();
      if (offered.length > 0) {
        address.value = typed;
        offer([]);
      } else address.blur();
    }
  });
  bar.addEventListener("submit", (event) => {
    event.preventDefault();
    const one = offered[picked];
    if (one) choose(one);
    else if (address.value.trim()) lead(destination(address.value, settings.search));
  });
  root.addEventListener(
    "keydown",
    (event) => {
      const main = mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
      const key = event.key.toLowerCase();
      if (main && !event.altKey && !event.shiftKey && (key === "l" || key === "t" || key === "w")) {
        act(key === "l" ? "address" : key === "t" ? "new" : "close");
      } else if (main && !event.altKey && event.shiftKey && key === "t") {
        reopen();
      } else if (main && !event.altKey && key === "r") {
        if (tabs.front) tabs.reload(tabs.front);
      } else if (event.ctrlKey && key === "tab") {
        act(event.shiftKey ? "previous" : "next");
      } else return;
      event.preventDefault();
      event.stopPropagation();
    },
    true,
  );

  const reopen = (): void => tabs.reopen();
  const reopenItem = (): ContextMenuItem => {
    const last = tabs.closed.at(-1);
    return { label: "Reopen closed tab", icon: "restore", disabled: !last, hint: last ? (last.title || shown(last.url)).slice(0, 60) : undefined, onClick: reopen };
  };

  const keep = async (next: api.Settings): Promise<void> => {
    const before = settings;
    settings = next;
    draw();
    try {
      settings = await api.keepSettings(ctx.api, next);
    } catch (error) {
      settings = before;
      ctx.toast.error(apiErrorMessage(error));
    }
    draw();
  };

  const toggleFavorite = async (one: TabView): Promise<void> => {
    const rest = settings.favorites.filter(({ url }) => url !== one.url);
    const added = rest.length === settings.favorites.length;
    await keep({ ...settings, favorites: added ? [...rest, { title: one.title.slice(0, 80), url: one.url }] : rest });
  };

  const renameFavorite = async (favorite: api.Favorite): Promise<void> => {
    const title = await promptDialog({ title: "Rename", label: "Name", value: favorite.title, confirmLabel: "Rename", within: ctx.root });
    if (!title?.trim()) return;
    const favorites = settings.favorites.map((one) => (one.url === favorite.url ? { ...one, title: title.trim().slice(0, 80) } : one));
    await keep({ ...settings, favorites });
  };

  const tabMenu = (event: MouseEvent, id: string): void => {
    const tab = tabs.list.find((one) => one.id === id);
    if (!tab) return;
    const { url } = tabs.view(tab);
    contextMenu(event.clientX, event.clientY, [
      { label: "New tab", icon: "plus", onClick: newTab },
      reopenItem(),
      { label: "Reload", icon: "refresh", disabled: !url, onClick: () => tabs.reload(tab) },
      { label: "Duplicate", icon: "copy", disabled: !url, onClick: () => tabs.open(url, tab) },
      { label: OUTSIDE, icon: "external", disabled: !goesOutside(url), onClick: () => openOutside(url) },
      "separator",
      { label: "Close", icon: "close", onClick: () => tabs.close(id) },
      {
        label: "Close the others",
        disabled: tabs.list.length < 2,
        onClick: () => {
          for (const one of [...tabs.list]) if (one.id !== id) tabs.close(one.id);
        },
      },
    ]);
  };

  const showLocal = async (): Promise<void> => {
    // What answers now, or else what answered a moment ago.
    await Promise.race([lookForPorts(), new Promise((resolve) => window.setTimeout(resolve, 500))]);
    const items = (ports ?? []).map(({ port, title }) => ({
      label: title ?? "Untitled page",
      hint: `localhost:${port}`,
      onClick: () => lead(`http://localhost:${port}/`),
    }));
    contextMenu(0, 0, items.length > 0 ? items : [{ label: "Programs you start on localhost show up here.", disabled: true, onClick() {} }], {
      ariaLabel: "Programs on this server",
      anchor: local,
    });
  };

  const showMore = (): void => {
    const { url } = tabs.front ? tabs.view(tabs.front) : { url: "" };
    contextMenu(
      0,
      0,
      [
        { label: "New tab", icon: "plus", onClick: newTab },
        reopenItem(),
        { label: "Full screen", icon: "fullscreen", disabled: !url, onClick: () => void view.requestFullscreen?.() },
        {
          label: "Copy address",
          icon: "copy",
          disabled: !url,
          onClick: () => void copyText(url).then((done) => done && ctx.toast.success("Address copied")),
        },
        { label: OUTSIDE, icon: "external", disabled: !goesOutside(url), onClick: () => openOutside(url) },
        "separator",
        { label: "Settings", icon: "settings", onClick: showSettings },
      ],
      { ariaLabel: "More", anchor: more },
    );
  };

  const showSettings = (): void => {
    const search = h(
      "select",
      { class: "select", ariaLabel: "Search with" },
      ...Object.entries(SEARCHES).map(([value, { label }]) => h("option", { value, selected: value === settings.search }, label)),
    );
    search.addEventListener("change", () => void keep({ ...settings, search: search.value as Search }));
    const line = (label: string, text: string, control: HTMLElement): HTMLElement =>
      h("div", { class: "rwb-line" }, h("div", {}, h("strong", {}, label), h("span", {}, text)), control);
    const names = sites?.addresses.map(({ host }) => host).filter(Boolean).join(", ");
    const close = modal({
      title: "Browser settings",
      within: ctx.root,
      body: h(
        "div",
        { class: "rwb-lines" },
        line("Search with", "For words typed in the address bar", search),
        line(
          "Browsing data",
          "Sign-ins, cookies and files that websites keep in this browser, and the pages you visited",
          h("button", { class: "btn btn-danger", type: "button", onClick: () => void forget() }, "Forget"),
        ),
        admin
          ? line(
              "Addresses",
              names || "Where the browser draws its pages",
              h("button", { class: "btn btn-subtle", type: "button", onClick: () => (close(), changeAddresses()) }, "Change"),
            )
          : null,
        line(
          "About",
          "Free software under the AGPL-3.0, with Scramjet and libcurl inside",
          h("a", { class: "btn btn-subtle", href: SOURCE, target: "_blank", rel: "noopener noreferrer" }, "Source code"),
        ),
      ),
      actions: [{ label: "Done", variant: "primary", onClick: (done) => done() }],
    });
  };

  const forget = async (): Promise<void> => {
    const sure = await confirmDialog({
      title: "Forget browsing data?",
      message: "Websites sign you out in this browser, and open tabs load again. The pages you visited are no longer suggested. Favorites stay.",
      confirmLabel: "Forget",
      danger: true,
      within: ctx.root,
    });
    if (!sure) return;
    visits.forget();
    tabs.closed = [];
    for (const place of admin ? (["web", "local"] as const) : (["web"] as const)) page(place)?.tell({ do: "forget" });
  };

  const changeAddresses = (): void => {
    if (!sites) return;
    chooseAddresses(ctx, sites, (next) => useSites(next));
  };

  // ------------------------------------------------------------- loading
  const restart = (place: Place): void => {
    pages[place]?.end();
    delete pages[place];
    delete states[place];
    tabs.lost(place);
  };

  const useSites = (next: api.Addresses): void => {
    const before = sites;
    sites = next;
    for (const place of ["web", "local"] as const) {
      const url = (all: api.Addresses | null): string | null => all?.addresses.find(({ name }) => name === place)?.url ?? null;
      if (url(before) !== url(next)) restart(place);
    }
    draw();
  };

  const lookForPorts = async (): Promise<void> => {
    if (!admin) return;
    try {
      const found = await api.ports(ctx.api);
      if (JSON.stringify(found) === JSON.stringify(ports)) return;
      ports = found;
      draw();
    } catch {
      // The next look will tell.
    }
  };

  const begin = async (): Promise<void> => {
    trouble = null;
    try {
      const [known, all] = await Promise.all([api.addresses(ctx.api), api.settings(ctx.api)]);
      if (gone) return;
      settings = all;
      useSites(known);
      if (tabs.front && !tabs.view(tabs.front).url) address.focus();
    } catch (error) {
      trouble = apiErrorMessage(error);
      draw();
    }
  };

  const realtime = getRealtime(ctx.events);
  const stops = [
    realtime.on(api.SETTINGS_EVENT, () => {
      void api.settings(ctx.api).then((all) => {
        settings = all;
        draw();
      });
    }),
    realtime.on(api.SITE_EVENT, (data) => {
      if (api.isOurs(data)) void api.addresses(ctx.api).then(useSites);
    }),
  ];
  const looking = window.setInterval(() => {
    const start = tabs.front && tabs.view(tabs.front).url === "";
    if (start && !document.hidden) void lookForPorts();
  }, LOOK_AGAIN);
  ctx.onPlace((params) => {
    following = true; // what another device kept is not kept again
    tabs.follow(params);
    following = false;
  });
  // A link from elsewhere in RAST, while this window is open. (A new window
  // has it in its parameters.)
  ctx.onReopen((params) => {
    const { url } = (params ?? {}) as { url?: unknown };
    if (!isWeb(url)) return;
    people.sign(); // whoever clicked it is here, also when that was in a frame
    tabs.visit(url);
  });
  tabs.restore(ctx.params);
  void lookForPorts();
  void begin();

  return {
    destroy: () => {
      gone = true;
      people.end();
      window.clearInterval(looking);
      for (const stop of stops) stop();
      for (const one of Object.values(pages)) one.end();
      for (const one of Object.values(relays)) one.end();
    },
  };
}
