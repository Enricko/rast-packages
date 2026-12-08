// RAST Browser's window: a tab strip, an address bar with Back, Forward and
// Reload, and the session's state. The server program (bin/rast-browser)
// starts the person's browser through RAST and controls its tabs over one
// WebSocket (PROTOCOL.md). The browser's picture arrives with the video
// (tasks 17 and 18).

import type { AppContext, AppInstance } from "../../core/app";
import { h } from "../../core/dom";
import { iconEl } from "../../core/icons";
import { endedText, initialState, parseServerMessage, reduce, retryDelay, rastStart, socketUrl, startMessage, tabLabel, type SessionState } from "./session";

const SESSION_KEY = "rast.browser.session";

export function mountBrowser(ctx: AppContext): AppInstance {
  let state: SessionState = initialState();
  let socket: WebSocket | null = null;
  let disposed = false;
  let attempts = 0;
  let retryTimer = 0;
  /** The session this window knew, for picking it up again after a drop. */
  let known = sessionStorage.getItem(SESSION_KEY) ?? "";

  // ------------------------------------------------------------- layout
  const button = (icon: string, label: string, onClick: () => void) =>
    h("button", { class: "rbr-icon-btn", type: "button", title: label, ariaLabel: label, onClick }, iconEl(icon, 18));
  const backButton = button("chevron-left", "Back", () => send({ type: "back" }));
  const forwardButton = button("chevron-right", "Forward", () => send({ type: "forward" }));
  const reloadButton = button("refresh", "Reload", () => send({ type: "reload" }));
  const stopButton = button("power", "Stop the browser", () => send({ type: "close" }));
  const address = h("input", {
    class: "rbr-address",
    type: "text",
    spellcheck: false,
    autocomplete: "off",
    placeholder: "Search or type an address",
    ariaLabel: "Address",
  }) as HTMLInputElement;
  address.addEventListener("keydown", (event) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    const text = address.value.trim();
    if (text) send({ type: "navigate", url: text });
  });
  address.addEventListener("focus", () => address.select());
  const addressBox = h("form", { class: "rbr-address-box" }, address);
  addressBox.addEventListener("submit", (event) => event.preventDefault());
  const toolbar = h("div", { class: "rbr-toolbar" }, backButton, forwardButton, reloadButton, addressBox, stopButton);
  const tabStrip = h("div", { class: "rbr-tabs", role: "tablist" });
  const titleLine = h("div", { class: "rbr-title" });
  const detailLine = h("div", { class: "rbr-detail" });
  const action = h("button", { class: "btn primary", type: "button", hidden: true }, "Start the browser");
  action.addEventListener("click", () => startAgain());
  const stage = h("div", { class: "rbr-stage", ariaLive: "polite" }, titleLine, detailLine, action);
  const root = h("div", { class: "app-rbr" }, tabStrip, toolbar, stage);
  ctx.root.replaceChildren(root);
  ctx.root.dataset.sync = "off";
  ctx.setTitle("RAST Browser");

  // ------------------------------------------------------------- socket
  function send(message: Record<string, unknown>): void {
    if (socket?.readyState === WebSocket.OPEN && state.phase !== "connecting") socket.send(JSON.stringify(message));
  }

  function size(): { width: number; height: number } {
    const rect = stage.getBoundingClientRect();
    return { width: rect.width, height: rect.height };
  }

  function connect(): void {
    if (disposed) return;
    window.clearTimeout(retryTimer);
    const ws = new WebSocket(socketUrl(window.location));
    socket = ws;
    let ready = false;
    ws.addEventListener("open", () => {
      if (socket === ws) ws.send(rastStart(ctx.api.getCsrfToken()));
    });
    ws.addEventListener("message", (event) => {
      if (socket !== ws || typeof event.data !== "string") return;
      if (!ready) {
        // RAST's `rast.ready` opens the conversation.
        if (event.data.includes("rast.ready")) {
          ready = true;
          attempts = 0;
          begin();
        }
        return;
      }
      const message = parseServerMessage(event.data);
      if (!message) return;
      if (message.type === "error" && message.code === "no_session" && known) {
        // The browser this window knew has ended: start a new one.
        known = "";
        sessionStorage.removeItem(SESSION_KEY);
        ws.send(startMessage(size()));
        return;
      }
      state = reduce(state, message);
      if (message.type === "ready") {
        known = message.sessionId;
        sessionStorage.setItem(SESSION_KEY, known);
      }
      if (message.type === "ended") {
        known = "";
        sessionStorage.removeItem(SESSION_KEY);
      }
      render();
    });
    ws.addEventListener("close", () => {
      if (socket !== ws || disposed) return;
      socket = null;
      if (state.phase === "ended") return;
      state = { ...state, phase: "connecting" };
      render();
      retryTimer = window.setTimeout(connect, retryDelay(attempts++) * 1000);
    });
  }

  /** Picks up the browser this window knew, or starts one. */
  function begin(): void {
    state = { ...state, phase: "starting" };
    if (known) socket?.send(JSON.stringify({ type: "attach", sessionId: known }));
    else socket?.send(startMessage(size()));
    render();
  }

  function startAgain(): void {
    state = { ...initialState(), phase: "starting" };
    known = "";
    sessionStorage.removeItem(SESSION_KEY);
    if (socket?.readyState === WebSocket.OPEN) socket.send(startMessage(size()));
    else connect();
    render();
  }

  // ------------------------------------------------------------- drawing
  function render(): void {
    const running = state.phase === "running";
    backButton.disabled = !running || !state.canGoBack;
    forwardButton.disabled = !running || !state.canGoForward;
    reloadButton.disabled = !running || state.tabs.length === 0;
    stopButton.disabled = !running;
    address.disabled = !running;
    drawTabs();
    const front = state.tabs.find((t) => t.id === state.active);
    if (front && document.activeElement !== address) address.value = front.url === "about:blank" ? "" : front.url;
    ctx.setTitle(front && tabLabel(front) !== "New tab" ? `${tabLabel(front)} — RAST Browser` : "RAST Browser");

    action.hidden = state.phase !== "ended";
    switch (state.phase) {
      case "connecting":
        titleLine.textContent = "Connecting…";
        detailLine.textContent = "";
        break;
      case "starting":
        titleLine.textContent = "Starting your browser…";
        detailLine.textContent = "This takes a few seconds.";
        break;
      case "running":
        titleLine.textContent = front ? tabLabel(front) : "Your browser is running";
        detailLine.textContent = `${state.browser || "Chrome"} runs on the server. Type an address above to open a page. The picture of the page arrives in a coming version.${state.notice ? " " + state.notice : ""}`;
        break;
      case "ended":
        titleLine.textContent = state.reason === "refused" ? "RAST Browser did not start" : "The browser ended";
        detailLine.textContent = state.reason === "refused" ? state.notice || endedText("refused") : endedText(state.reason, state.detail);
        break;
    }
  }

  function drawTabs(): void {
    const items = state.tabs.map((tab) => {
      const label = h("span", { class: "rbr-tab-label" }, tabLabel(tab));
      const close = h("button", { class: "rbr-tab-close", type: "button", title: "Close tab", ariaLabel: `Close ${tabLabel(tab)}`, onClick: (e: MouseEvent) => { e.stopPropagation(); send({ type: "tab.close", tabId: tab.id }); } }, iconEl("close", 12));
      return h("div", { class: `rbr-tab${tab.id === state.active ? " active" : ""}`, role: "tab", ariaSelected: tab.id === state.active, title: tabLabel(tab), onClick: () => send({ type: "tab.activate", tabId: tab.id }) }, label, close);
    });
    const add = button("plus", "New tab", () => send({ type: "tab.new" }));
    add.disabled = state.phase !== "running" || state.tabs.length >= 10;
    tabStrip.replaceChildren(...items, add);
  }

  render();
  connect();
  return {
    destroy() {
      disposed = true;
      window.clearTimeout(retryTimer);
      socket?.close();
      socket = null;
    },
  };
}
