// RAST Web: a browser written in Rust. Pages are drawn on the person's own
// device by Blitz (HTML and CSS in Rust, compiled to WebAssembly) in a
// worker (worker.js), so scrolling and typing need no round trip to the
// server. The package's server program fetches pages (public addresses
// only, the account's own cookies). Pages run no JavaScript: sites that
// need it open in the Browser app (Chrome on the server) from the menu.

import type { AppContext, AppInstance } from "../../core/app";
import { h } from "../../core/dom";
import { iconEl } from "../../core/icons";
import { confirmDialog, contextMenu, errorMessage } from "../../core/ui";
import { SEARCHES, addressFor, modifierBits, pageName, search, sizeText, typedText, wheelPixels, type SearchId } from "./address";

const API = "/api/rastweb";
const SEARCH_KEY = "rast.web.search";
const HOME = "rast.web.home";

const FONTS = [
  { file: "fonts/LiberationSans-Regular.ttf", generic: "sans" },
  { file: "fonts/LiberationSans-Bold.ttf", generic: "sans" },
  { file: "fonts/LiberationSans-Italic.ttf", generic: "sans" },
  { file: "fonts/LiberationSans-BoldItalic.ttf", generic: "sans" },
  { file: "fonts/LiberationSerif-Regular.ttf", generic: "serif" },
  { file: "fonts/LiberationSerif-Bold.ttf", generic: "serif" },
  { file: "fonts/LiberationSerif-Italic.ttf", generic: "serif" },
  { file: "fonts/LiberationMono-Regular.ttf", generic: "mono" },
  { file: "fonts/LiberationMono-Bold.ttf", generic: "mono" },
];

interface PageState {
  url: string;
  title: string;
  loading: boolean;
  error: string;
  back: boolean;
  forward: boolean;
  cursor: string;
  link: string;
  waiting: number;
}

interface Offer {
  url: string;
  request: { url: string; method: string; form: Array<[string, string]> };
  name: string;
  size: number;
  contentType: string;
}

export function mountWeb(ctx: AppContext): AppInstance {
  const mac = /Mac|iPhone|iPad/.test(navigator.platform);
  const params = (ctx.params ?? {}) as { url?: string };
  let state: PageState = { url: "", title: "", loading: false, error: "", back: false, forward: false, cursor: "default", link: "", waiting: 0 };
  let engineName = (localStorage.getItem(SEARCH_KEY) as SearchId | null) ?? "bing";
  let disposed = false;

  // ------------------------------------------------------------- layout
  const button = (icon: string, label: string, onClick: () => void) =>
    h("button", { class: "rweb-icon-btn", type: "button", title: label, ariaLabel: label, onClick }, iconEl(icon, 18));
  const backButton = button("chevron-left", "Back", () => send({ type: "back" }));
  const forwardButton = button("chevron-right", "Forward", () => send({ type: "forward" }));
  const reloadButton = button("refresh", "Reload", () => send({ type: state.loading ? "stop" : "reload" }));
  const secure = h("span", { class: "rweb-secure" }, iconEl("search", 14));
  const address = h("input", {
    class: "rweb-address",
    type: "text",
    spellcheck: false,
    autocomplete: "off",
    placeholder: `Search with ${search(engineName).label} or type an address`,
    ariaLabel: "Address",
  }) as HTMLInputElement;
  const addressBox = h("div", { class: "rweb-address-box" }, secure, address);
  const menuButton = button("more", "More", () => openMenu());
  const toolbar = h("div", { class: "rweb-toolbar" }, backButton, forwardButton, reloadButton, addressBox, menuButton);
  const bar = h("div", { class: "rweb-progress", hidden: true });

  const canvas = h("canvas", { class: "rweb-canvas", ariaLabel: "Web page" }) as HTMLCanvasElement;
  const keys = h("textarea", { class: "rweb-keys", ariaLabel: "Type into the page", tabIndex: -1 }) as HTMLTextAreaElement;
  keys.setAttribute("autocapitalize", "off");
  keys.setAttribute("autocorrect", "off");
  const status = h("div", { class: "rweb-status", hidden: true });
  const notice = h("div", { class: "rweb-notice", hidden: true });
  const page = h("div", { class: "rweb-page" }, canvas, keys, status, notice);
  const root = h("div", { class: "app-rweb" }, toolbar, bar, page);
  ctx.root.replaceChildren(root);
  ctx.root.dataset.sync = "off";

  // ------------------------------------------------------------- worker
  const worker = new Worker(new URL("worker.js", import.meta.url), { type: "module" });
  const send = (message: Record<string, unknown>) => worker.postMessage(message);
  const size = () => {
    const rect = page.getBoundingClientRect();
    return { width: Math.max(1, Math.round(rect.width)), height: Math.max(1, Math.round(rect.height)), scale: window.devicePixelRatio || 1 };
  };
  const offscreen = canvas.transferControlToOffscreen();
  const first = size();
  worker.postMessage(
    {
      type: "init",
      canvas: offscreen,
      ...first,
      csrf: ctx.api.getCsrfToken(),
      api: API,
      language: navigator.languages?.join(",") || navigator.language,
      fonts: FONTS,
      url: params.url || localStorage.getItem(HOME) || "",
    },
    [offscreen],
  );
  worker.onerror = (event) => showNotice(`RAST Web stopped while starting: ${event.message || "the engine failed to load"}.`);
  worker.onmessage = (event) => {
    const m = event.data as { type: string } & Record<string, unknown>;
    if (m.type === "state") {
      render(m as unknown as PageState);
      for (const done of stateWaiters.splice(0)) done();
    }
    else if (m.type === "offer") offer(m as unknown as Offer);
    else if (m.type === "clipboard") void navigator.clipboard?.writeText(String(m.text)).catch(() => undefined);
    else if (m.type === "failed") showNotice(String(m.message));
  };
  // The CSRF token changes after signing in again.
  const csrfTimer = window.setInterval(() => send({ type: "csrf", csrf: ctx.api.getCsrfToken() }), 60_000);

  // ------------------------------------------------------------- state
  function render(next: PageState): void {
    const moved = next.url !== state.url;
    state = next;
    backButton.disabled = !next.back;
    forwardButton.disabled = !next.forward;
    reloadButton.replaceChildren(iconEl(next.loading ? "close" : "refresh", 18));
    reloadButton.title = next.loading ? "Stop" : "Reload";
    bar.hidden = !(next.loading || next.waiting > 0);
    bar.classList.toggle("is-page", next.loading);
    // What was typed stays in the bar while it loads, and after an error
    // (to be corrected); the bar shows the page's address once it opens.
    if (moved || (!next.error && !next.loading && document.activeElement !== address)) address.value = next.url;
    secure.replaceChildren(iconEl(next.url.startsWith("https://") ? "lock" : "search", 14));
    canvas.style.cursor = next.cursor || "default";
    status.hidden = !next.link;
    status.textContent = next.link;
    if (next.error) showNotice(next.error);
    else if (moved) notice.hidden = true;
    const name = pageName(next.title, next.url);
    ctx.setTitle(name ? `${name} – RAST Web` : "RAST Web");
    if (moved && next.url) ctx.saveState({ url: next.url });
  }

  function showNotice(text: string): void {
    notice.replaceChildren(
      h("span", {}, text),
      h("button", { class: "rweb-text-btn", type: "button", onClick: () => (notice.hidden = true) }, "OK"),
    );
    notice.hidden = false;
  }

  function offer(file: Offer): void {
    notice.replaceChildren(
      h("span", {}, `${file.name} (${sizeText(file.size)}) is a file.`),
      h("button", {
        class: "rweb-text-btn is-primary",
        type: "button",
        onClick: async () => {
          notice.replaceChildren(h("span", {}, `Saving ${file.name}…`));
          try {
            const saved = await ctx.api.post<{ path: string; name: string }>(`${API}/download`, { url: file.request.url, method: file.request.method, form: file.request.form });
            notice.replaceChildren(
              h("span", {}, `Saved to Home → Downloads as ${saved.name}.`),
              h("button", { class: "rweb-text-btn", type: "button", onClick: () => ctx.openApp("files", { path: "/Downloads" }) }, "Show"),
              h("button", { class: "rweb-text-btn", type: "button", onClick: () => (notice.hidden = true) }, "OK"),
            );
          } catch (error) {
            showNotice(errorMessage(error));
          }
        },
      }, "Save to Downloads"),
      h("button", { class: "rweb-text-btn", type: "button", onClick: () => (notice.hidden = true) }, "Cancel"),
    );
    notice.hidden = false;
  }

  function openMenu(): void {
    const rect = menuButton.getBoundingClientRect();
    contextMenu(rect.right, rect.bottom, [
      { label: "Open in Browser", icon: "browser", hint: "Chrome on the server, for sites that need JavaScript", disabled: !state.url, onClick: () => ctx.openApp("browser", { url: state.url }) },
      { label: "New window", icon: "plus", onClick: () => ctx.openApp("rastweb", {}) },
      { label: "Copy address", icon: "copy", disabled: !state.url, onClick: () => void navigator.clipboard?.writeText(state.url) },
      { label: "Use this page as start page", icon: "home", disabled: !state.url, onClick: () => localStorage.setItem(HOME, state.url) },
      "separator",
      ...SEARCHES.map((s) => ({
        label: `Search with ${s.label}`,
        checked: s.id === engineName,
        onClick: () => {
          engineName = s.id;
          localStorage.setItem(SEARCH_KEY, s.id);
          address.placeholder = `Search with ${s.label} or type an address`;
        },
      })),
      "separator",
      {
        label: "Clear cookies and sign-ins…",
        icon: "trash",
        danger: true,
        onClick: async () => {
          const ok = await confirmDialog({
            title: "Clear cookies and sign-ins?",
            message: "RAST Web forgets the cookies it keeps for your account on the server, so every site signs you out.",
            confirmLabel: "Clear",
            danger: true,
            within: ctx.root,
          });
          if (!ok) return;
          try {
            await ctx.api.post(`${API}/clear`, {});
            showNotice("Cookies and sign-ins are cleared.");
          } catch (error) {
            showNotice(errorMessage(error));
          }
        },
      },
    ], { anchor: menuButton, ariaLabel: "RAST Web menu" });
  }

  // ------------------------------------------------------------- address
  address.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      const url = addressFor(address.value, engineName);
      if (!url) return;
      notice.hidden = true;
      send({ type: "open", url });
      keys.focus({ preventScroll: true });
    } else if (event.key === "Escape") {
      address.value = state.url;
      keys.focus({ preventScroll: true });
    }
  });
  address.addEventListener("focus", () => address.select());

  // ------------------------------------------------------------- pointer
  /** Resolves at the worker's next page report, or after `ms` without one. */
  const stateWaiters: Array<() => void> = [];
  const nextState = (ms: number) =>
    new Promise<void>((resolve) => {
      stateWaiters.push(resolve);
      setTimeout(resolve, ms);
    });
  const point = (event: { clientX: number; clientY: number }) => {
    const rect = canvas.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  };
  let touch: { id: number; x: number; y: number; lastX: number; lastY: number; scrolled: boolean } | null = null;
  let move: { x: number; y: number; mods: number } | null = null;
  let moveFrame = 0;

  canvas.addEventListener("pointerdown", (event) => {
    keys.focus({ preventScroll: true });
    event.preventDefault();
    const at = point(event);
    if (event.pointerType === "touch") {
      touch = { id: event.pointerId, x: event.clientX, y: event.clientY, lastX: event.clientX, lastY: event.clientY, scrolled: false };
      return;
    }
    // A middle click, or Ctrl/Cmd and a click, opens a link in a new window.
    if (state.link && (event.button === 1 || (event.button === 0 && (mac ? event.metaKey : event.ctrlKey)))) {
      ctx.openApp("rastweb", { url: state.link });
      return;
    }
    canvas.setPointerCapture(event.pointerId);
    send({ type: "pointer", kind: 1, ...at, button: event.button, mods: modifierBits(event, mac) });
  });
  canvas.addEventListener("pointermove", (event) => {
    if (event.pointerType === "touch") {
      if (!touch || touch.id !== event.pointerId) return;
      if (!touch.scrolled && Math.hypot(event.clientX - touch.x, event.clientY - touch.y) > 8) touch.scrolled = true;
      if (touch.scrolled) {
        send({ type: "wheel", dx: touch.lastX - event.clientX, dy: touch.lastY - event.clientY, mods: 0 });
        touch.lastX = event.clientX;
        touch.lastY = event.clientY;
      }
      return;
    }
    move = { ...point(event), mods: modifierBits(event, mac) };
    if (!moveFrame) {
      moveFrame = requestAnimationFrame(() => {
        moveFrame = 0;
        if (move) send({ type: "pointer", kind: 0, x: move.x, y: move.y, button: 0, mods: move.mods });
        move = null;
      });
    }
  });
  canvas.addEventListener("pointerup", (event) => {
    const at = point(event);
    if (event.pointerType === "touch") {
      if (touch && touch.id === event.pointerId && !touch.scrolled) {
        send({ type: "pointer", kind: 0, ...at, button: 0, mods: 0 });
        send({ type: "pointer", kind: 1, ...at, button: 0, mods: 0 });
        send({ type: "pointer", kind: 2, ...at, button: 0, mods: 0 });
      }
      touch = null;
      return;
    }
    send({ type: "pointer", kind: 2, ...at, button: event.button, mods: modifierBits(event, mac) });
  });
  canvas.addEventListener("pointerleave", (event) => {
    if (event.pointerType !== "touch") send({ type: "pointer", kind: 3, ...point(event), button: 0, mods: 0 });
  });
  canvas.addEventListener("pointercancel", () => (touch = null));
  canvas.addEventListener(
    "wheel",
    (event) => {
      event.preventDefault();
      const height = canvas.getBoundingClientRect().height;
      send({ type: "wheel", dx: wheelPixels(event.deltaX, event.deltaMode, height), dy: wheelPixels(event.deltaY, event.deltaMode, height), mods: modifierBits(event, mac) });
    },
    { passive: false },
  );
  canvas.addEventListener("contextmenu", (event) => {
    event.preventDefault();
    // The link under the pointer comes from the worker: point there and take
    // its next report (or the current one, when nothing changed).
    send({ type: "pointer", kind: 0, ...point(event), button: 0, mods: 0 });
    const { clientX, clientY } = event;
    void nextState(150).then(() => linkMenu(clientX, clientY));
  });
  function linkMenu(clientX: number, clientY: number): void {
    const link = state.link;
    if (!link) return;
    contextMenu(clientX, clientY, [
      { label: "Open link in new window", icon: "plus", onClick: () => ctx.openApp("rastweb", { url: link }) },
      { label: "Open link in Browser", icon: "browser", onClick: () => ctx.openApp("browser", { url: link }) },
      { label: "Copy link address", icon: "copy", onClick: () => void navigator.clipboard?.writeText(link) },
    ]);
  }

  // ------------------------------------------------------------- keys
  const key = (down: boolean, event: KeyboardEvent) =>
    send({
      type: "key",
      down,
      key: event.key,
      code: event.code,
      mods: modifierBits(event, mac),
      repeat: event.repeat,
      location: event.location,
      text: down ? (typedText(event, mac) ?? null) : null,
    });
  keys.addEventListener("keydown", (event) => {
    if (event.isComposing || event.keyCode === 229) return;
    const command = mac ? event.metaKey : event.ctrlKey;
    const letter = event.key.toLowerCase();
    if (command && letter === "v") return; // the paste event brings the text
    if (command && letter === "l") {
      event.preventDefault();
      address.focus();
      return;
    }
    if (event.altKey && (event.key === "ArrowLeft" || event.key === "ArrowRight")) {
      event.preventDefault();
      send({ type: event.key === "ArrowLeft" ? "back" : "forward" });
      return;
    }
    if (command && letter === "r") {
      event.preventDefault();
      send({ type: "reload" });
      return;
    }
    event.preventDefault();
    key(true, event);
  });
  keys.addEventListener("keyup", (event) => {
    if (event.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    key(false, event);
  });
  keys.addEventListener("paste", (event) => {
    event.preventDefault();
    const text = event.clipboardData?.getData("text/plain") ?? "";
    if (text) send({ type: "paste", text });
  });
  keys.addEventListener("compositionend", (event) => {
    if (event.data) send({ type: "text", text: event.data });
    keys.value = "";
  });
  keys.addEventListener("input", (event) => {
    const input = event as InputEvent;
    if (input.isComposing) return;
    const typed = keys.value;
    keys.value = "";
    if (typed) send({ type: "text", text: typed });
  });

  // ------------------------------------------------------------- size
  let resizeTimer = 0;
  const observer = new ResizeObserver(() => {
    window.clearTimeout(resizeTimer);
    resizeTimer = window.setTimeout(() => send({ type: "resize", ...size() }), 60);
  });
  observer.observe(page);

  ctx.onReopen((next) => {
    const url = (next as { url?: string } | null)?.url;
    if (url) send({ type: "open", url });
  });
  ctx.onPlace((next) => {
    const url = (next as { url?: string } | null)?.url;
    if (url && url !== state.url) send({ type: "open", url });
  });

  if (!params.url && !localStorage.getItem(HOME)) setTimeout(() => !disposed && address.focus(), 0);

  return {
    destroy() {
      disposed = true;
      observer.disconnect();
      window.clearInterval(csrfTimer);
      worker.terminate();
    },
  };
}
