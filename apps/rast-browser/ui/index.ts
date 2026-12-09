// RAST Browser's window: a tab strip, an address bar with Back, Forward and
// Reload, and the session's state. The server program (bin/rast-browser)
// starts the person's browser through RAST and controls its tabs over one
// WebSocket (PROTOCOL.md). The page's picture arrives as video on the same
// socket and the person's pointer and keys go back on it (picture.ts).

import type { AppContext, AppInstance } from "../../core/app";
import { h } from "../../core/dom";
import { iconEl } from "../../core/icons";
import { audioSupported, createAudio, isAudioFrame } from "./audio";
import { canDecode, createPicture } from "./picture";
import { createRtc, type RtcLink, type RtcMessage } from "./rtc";
import { createClipboardWriter, GESTURE_MS, pasteMessage } from "./clipboard";
import { endedText, initialState, parseServerMessage, reduce, retryDelay, rastStart, socketUrl, startMessage, tabLabel, type SessionState } from "./session";
import type { WindowCommand } from "./video";

const SESSION_KEY = "rast.browser.session";

/** How long a command's error stays over the page. */
const NOTICE_MS = 8000;

export function mountBrowser(ctx: AppContext): AppInstance {
  let state: SessionState = initialState();
  let socket: WebSocket | null = null;
  let disposed = false;
  let attempts = 0;
  let retryTimer = 0;
  /** A command's error shows over the page for a while. */
  let noticeOpen = false;
  let noticeTimer = 0;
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
  const showHere = h("button", { class: "btn primary", type: "button", hidden: true }, "Show it here");
  showHere.addEventListener("click", () => send({ type: "resume" }));
  const stage = h("div", { class: "rbr-stage", ariaLive: "polite" }, titleLine, detailLine, action, showHere);
  const noticeText = h("span", { class: "rbr-notice-text" });
  const noticeClose = h("button", { class: "rbr-tab-close", type: "button", title: "Dismiss", ariaLabel: "Dismiss", onClick: () => closeNotice() }, iconEl("close", 12));
  const noticeBar = h("div", { class: "rbr-notice", role: "status", hidden: true }, noticeText, noticeClose);
  // Input goes over R while the window uses it, else over the socket.
  let rtc: RtcLink | null = null;
  // The page's copied text goes to the device's clipboard, right after the
  // person's own click or key here (or on the next one).
  let lastGesture = -Infinity;
  const copier = createClipboardWriter(navigator.clipboard?.writeText ? (text) => navigator.clipboard.writeText(text) : null, () => {
    const activation = (navigator as Navigator & { userActivation?: { isActive: boolean } }).userActivation;
    return performance.now() - lastGesture < GESTURE_MS && activation?.isActive !== false;
  });
  const picture = createPicture((message) => {
    if (message.type === "input" && rtc?.input(message)) return;
    send(message);
  }, {
    onPaste: (text) => {
      const message = pasteMessage(text);
      if (message) {
        send(message);
        return;
      }
      state = { ...state, notice: "The copied text is too long to paste here (over 1 MB).", noticeCode: "clipboard_too_long" };
      openNotice();
      render();
    },
    onDrawn: () => {
      render();
      // The keys come to the page only when this window has them already:
      // focus in another window stays there until a click on the page.
      const active = document.activeElement;
      const here = active !== null && active !== address && ctx.root.contains(active);
      const nowhere = (active === null || active === document.body) && ctx.root.closest(".is-focused") !== null;
      if (here || nowhere) picture.focus();
    },
    onCommand: (command) => windowCommand(command),
  });
  const view = h("div", { class: "rbr-view" }, picture.element, stage);
  const root = h("div", { class: "app-rbr" }, tabStrip, toolbar, noticeBar, view);
  rtc = createRtc((message) => send(message), picture.video, (on) => picture.useVideo(on));
  /** Whether this window asked for R (it is the shown viewer). */
  let rtcWanted = false;
  // Sound starts with the first click or key in the window.
  const audio = createAudio();
  const unlockAudio = () => {
    lastGesture = performance.now();
    audio.unlock();
    rtc?.unlock();
    copier.gesture();
  };
  root.addEventListener("pointerdown", unlockAudio, { capture: true });
  root.addEventListener("keydown", unlockAudio, { capture: true });
  ctx.root.replaceChildren(root);
  ctx.root.dataset.sync = "off";
  ctx.setTitle("RAST Browser");

  // ------------------------------------------------------------- socket
  function send(message: Record<string, unknown>): void {
    if (socket?.readyState === WebSocket.OPEN && state.phase !== "connecting") socket.send(JSON.stringify(message));
  }

  function size(): { width: number; height: number } {
    const rect = view.getBoundingClientRect();
    return { width: rect.width, height: rect.height };
  }

  /** A shortcut of the window itself (Cmd+L, Cmd+T and the like on a Mac). */
  function windowCommand(command: WindowCommand): void {
    switch (command) {
      case "focusAddress":
        address.focus();
        break;
      case "tab.close":
        if (state.active) send({ type: "tab.close", tabId: state.active });
        break;
      default:
        send({ type: command });
    }
  }

  // A hidden window pauses its picture; shown again, it goes on.
  function onVisibility(): void {
    if (state.phase !== "running" || !state.viewer) return;
    send({ type: document.visibilityState === "hidden" ? "pause" : "resume" });
    syncRtc();
  }
  document.addEventListener("visibilitychange", onVisibility);

  function connect(): void {
    if (disposed) return;
    window.clearTimeout(retryTimer);
    const ws = new WebSocket(socketUrl(window.location));
    ws.binaryType = "arraybuffer";
    socket = ws;
    let ready = false;
    ws.addEventListener("open", () => {
      if (socket === ws) ws.send(rastStart(ctx.api.getCsrfToken()));
    });
    ws.addEventListener("message", (event) => {
      if (socket !== ws) return;
      if (event.data instanceof ArrayBuffer) {
        if (ready && state.phase === "running" && state.viewer) {
          if (isAudioFrame(event.data)) audio.packet(event.data);
          else picture.frame(event.data);
        }
        return;
      }
      if (typeof event.data !== "string") return;
      if (!ready) {
        // RAST's `rast.ready` opens the conversation.
        if (event.data.includes("rast.ready")) {
          ready = true;
          attempts = 0;
          begin();
        }
        return;
      }
      if (event.data.includes('"type":"rtc.') || event.data.includes('"type":"pong"')) {
        try {
          const raw = JSON.parse(event.data) as RtcMessage;
          if (typeof raw.type === "string" && (raw.type.startsWith("rtc.") || raw.type === "pong")) {
            rtc?.message(raw);
            return;
          }
        } catch {
          return;
        }
      }
      const message = parseServerMessage(event.data);
      if (!message) return;
      if (message.type === "error" && message.code === "no_session" && known) {
        // The browser this window knew has ended: start a new one.
        known = "";
        sessionStorage.removeItem(SESSION_KEY);
        ws.send(startMessage(size(), 1, audioSupported()));
        return;
      }
      if (message.type === "cursor") {
        picture.cursor(message);
        return;
      }
      if (message.type === "clipboard") {
        copier.write(message.text);
        return;
      }
      state = reduce(state, message);
      if (message.type === "error" && state.phase === "running") openNotice();
      if (message.type === "ready") {
        // A new session: its WebRTC starts afresh.
        rtc?.stop();
        rtcWanted = false;
        known = message.sessionId;
        sessionStorage.setItem(SESSION_KEY, known);
        picture.reset();
        picture.setScreen(message.width, message.height);
      }
      if (message.type === "viewer" && !message.active) picture.reset();
      if (message.type === "ended") {
        known = "";
        sessionStorage.removeItem(SESSION_KEY);
      }
      render();
    });
    ws.addEventListener("close", () => {
      if (socket !== ws || disposed) return;
      socket = null;
      rtc?.stop();
      rtcWanted = false;
      picture.reset();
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
    else socket?.send(startMessage(size(), 1, audioSupported()));
    render();
  }

  function startAgain(): void {
    picture.reset();
    state = { ...initialState(), phase: "starting" };
    known = "";
    sessionStorage.removeItem(SESSION_KEY);
    if (socket?.readyState === WebSocket.OPEN) socket.send(startMessage(size(), 1, audioSupported()));
    else connect();
    render();
  }

  function openNotice(): void {
    noticeOpen = true;
    window.clearTimeout(noticeTimer);
    noticeTimer = window.setTimeout(closeNotice, NOTICE_MS);
  }

  function closeNotice(): void {
    noticeOpen = false;
    window.clearTimeout(noticeTimer);
    render();
  }

  // ------------------------------------------------------------- drawing
  /** R runs while this window is the shown viewer of a running browser. */
  function syncRtc(): void {
    const want = state.phase === "running" && state.viewer && document.visibilityState !== "hidden" && socket?.readyState === WebSocket.OPEN;
    if (want && !rtcWanted) rtc?.start();
    if (!want && rtcWanted) rtc?.stop();
    rtcWanted = want;
  }

  function render(): void {
    syncRtc();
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

    // Errors of commands show here: the stage is under the picture.
    noticeBar.hidden = !(running && noticeOpen && state.notice);
    noticeText.textContent = state.notice;
    action.hidden = state.phase !== "ended";
    showHere.hidden = !(state.phase === "running" && !state.viewer);
    // The picture covers the stage once a frame is drawn.
    const showing = state.phase === "running" && state.viewer && picture.drawn;
    stage.hidden = showing;
    view.classList.toggle("showing", showing);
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
        if (!state.viewer) {
          titleLine.textContent = "Your browser is showing in another window";
          detailLine.textContent = "One window at a time shows the browser.";
        } else if (!canDecode()) {
          titleLine.textContent = "This web browser cannot show the page";
          detailLine.textContent = "RAST Browser needs video decoding (WebCodecs). Open RAST in a recent Chrome, Edge, Safari or Firefox.";
        } else {
          titleLine.textContent = front ? tabLabel(front) : "Your browser is running";
          detailLine.textContent = state.notice || `Loading the picture from ${state.browser || "Chrome"}…`;
        }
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
  function destroy(): void {
    if (disposed) return;
    disposed = true;
    window.clearTimeout(retryTimer);
    window.clearTimeout(noticeTimer);
    document.removeEventListener("visibilitychange", onVisibility);
    picture.destroy();
    audio.destroy();
    rtc?.destroy();
    socket?.close();
    socket = null;
  }
  // RAST ends a window through `onDispose` (what `mount` gives back is not
  // kept): its socket, sound and WebRTC end with it.
  ctx.onDispose(destroy);
  if (ctx.window.isClosed()) destroy();
  return { destroy };
}
