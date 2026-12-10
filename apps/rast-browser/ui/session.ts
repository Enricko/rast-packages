// The window's view of a browser session: the messages the server program
// sends (PROTOCOL.md) and the state they add up to. Pure, so the tests run
// without a DOM.

import { parseDownload, type DownloadItem } from "./files";

export interface Tab {
  id: string;
  title: string;
  url: string;
}

export type Phase = "connecting" | "starting" | "running" | "ended";

export interface SessionState {
  phase: Phase;
  sessionId: string;
  browser: string;
  tabs: Tab[];
  active: string;
  canGoBack: boolean;
  canGoForward: boolean;
  /** Why the session ended (RAST's reason). */
  reason: string;
  detail: string;
  /** The last refusal the server sent, in words for people. */
  notice: string;
  /** The last refusal's code. */
  noticeCode: string;
  /** Whether this window gets the picture (another window of the account
   * may have it). */
  viewer: boolean;
  /** The screen's size in pixels, from `ready`. */
  width: number;
  height: number;
}

export function initialState(): SessionState {
  return { phase: "connecting", sessionId: "", browser: "", tabs: [], active: "", canGoBack: false, canGoForward: false, reason: "", detail: "", notice: "", noticeCode: "", viewer: true, width: 0, height: 0 };
}

export type ServerMessage =
  | { type: "starting" }
  | { type: "ready"; sessionId: string; browser: { name: string; version: string | null }; width: number; height: number; scale: number; audio: boolean }
  | { type: "tabs"; tabs: Tab[]; active: string | null }
  | { type: "nav"; tabId: string; canGoBack: boolean; canGoForward: boolean }
  | { type: "ended"; reason: string; detail?: string }
  | { type: "error"; code: string; message: string }
  | { type: "viewer"; active: boolean }
  | { type: "cursor"; serial: number; width?: number; height?: number; xhot?: number; yhot?: number; rgba?: string }
  | { type: "clipboard"; text: string }
  | ({ type: "download" } & DownloadItem)
  | { type: "chooser"; id: number; multiple: boolean; accept: string }
  | { type: "chooser.closed"; id: number; done: boolean; code: string }
  | { type: "upload.progress"; id: number; received: number; total: number };

const str = (v: unknown, max = 4096): string => (typeof v === "string" ? v.slice(0, max) : "");
const chooserId = (v: unknown): boolean => typeof v === "number" && Number.isInteger(v) && v > 0 && v < 2 ** 32;

/** One server message, or null when the text is not one we know. */
export function parseServerMessage(text: string): ServerMessage | null {
  let v: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    v = parsed as Record<string, unknown>;
  } catch {
    return null;
  }
  switch (v.type) {
    case "starting":
      return { type: "starting" };
    case "ready": {
      const b = (v.browser ?? {}) as Record<string, unknown>;
      return {
        type: "ready",
        sessionId: str(v.sessionId, 32),
        browser: { name: str(b.name, 80), version: typeof b.version === "string" ? b.version.slice(0, 40) : null },
        width: Number(v.width) || 0,
        height: Number(v.height) || 0,
        scale: Number(v.scale) || 1,
        audio: v.audio === true,
      };
    }
    case "tabs": {
      const list = Array.isArray(v.tabs) ? v.tabs : [];
      const tabs = list
        .map((t): Tab | null => {
          const o = (t ?? {}) as Record<string, unknown>;
          return typeof o.id === "string" ? { id: o.id.slice(0, 64), title: str(o.title, 300), url: str(o.url) } : null;
        })
        .filter((t): t is Tab => t !== null)
        .slice(0, 10);
      return { type: "tabs", tabs, active: typeof v.active === "string" ? v.active : null };
    }
    case "nav":
      return { type: "nav", tabId: str(v.tabId, 64), canGoBack: v.canGoBack === true, canGoForward: v.canGoForward === true };
    case "ended":
      return { type: "ended", reason: str(v.reason, 40), detail: typeof v.detail === "string" ? v.detail.slice(0, 40) : undefined };
    case "error":
      return { type: "error", code: str(v.code, 40), message: str(v.message, 400) };
    case "viewer":
      return { type: "viewer", active: v.active === true };
    case "cursor": {
      const serial = Number(v.serial);
      if (!Number.isSafeInteger(serial) || serial < 0) return null;
      const n = (x: unknown): number | undefined => (Number.isInteger(x) && (x as number) >= 0 && (x as number) <= 128 ? (x as number) : undefined);
      const rgba = typeof v.rgba === "string" && v.rgba.length <= 90_000 ? v.rgba : undefined;
      return { type: "cursor", serial, width: n(v.width), height: n(v.height), xhot: n(v.xhot), yhot: n(v.yhot), rgba };
    }
    case "download": {
      const item = parseDownload(v);
      return item ? { type: "download", ...item } : null;
    }
    case "chooser":
      return chooserId(v.id) ? { type: "chooser", id: v.id as number, multiple: v.multiple === true, accept: str(v.accept, 1024) } : null;
    case "chooser.closed":
      return chooserId(v.id) ? { type: "chooser.closed", id: v.id as number, done: v.done === true, code: str(v.code, 32) } : null;
    case "upload.progress":
      return chooserId(v.id) ? { type: "upload.progress", id: v.id as number, received: Math.max(0, Number(v.received) || 0), total: Math.max(0, Number(v.total) || 0) } : null;
    case "clipboard":
      // The page's copied text: at most 1 MiB from the server.
      return typeof v.text === "string" && v.text.length > 0 && v.text.length <= 1024 * 1024 ? { type: "clipboard", text: v.text } : null;
    default:
      return null;
  }
}

/** The state after a message. */
export function reduce(state: SessionState, m: ServerMessage): SessionState {
  switch (m.type) {
    case "starting":
      return { ...state, phase: "starting", notice: "", noticeCode: "" };
    case "ready": {
      const name = [m.browser.name, m.browser.version?.split(".")[0]].filter(Boolean).join(" ");
      return { ...state, phase: "running", sessionId: m.sessionId, browser: name, reason: "", detail: "", notice: "", noticeCode: "", width: m.width, height: m.height };
    }
    case "tabs": {
      const active = m.active && m.tabs.some((t) => t.id === m.active) ? m.active : (m.tabs[0]?.id ?? "");
      // What Back and Forward offer belongs to the tab that was in front.
      const sameTab = active === state.active;
      return { ...state, tabs: m.tabs, active, canGoBack: sameTab && state.canGoBack, canGoForward: sameTab && state.canGoForward };
    }
    case "nav":
      return m.tabId === state.active ? { ...state, canGoBack: m.canGoBack, canGoForward: m.canGoForward } : state;
    case "ended":
      return { ...state, phase: "ended", reason: m.reason, detail: m.detail ?? "" };
    case "viewer":
      return { ...state, viewer: m.active };
    case "cursor":
    case "clipboard":
    case "download":
    case "chooser":
    case "chooser.closed":
    case "upload.progress":
      return state;
    case "error": {
      // A start that failed leaves the window waiting to try again.
      const failedStart = state.phase === "starting" || state.phase === "connecting";
      return { ...state, phase: failedStart ? "ended" : state.phase, reason: failedStart ? "refused" : state.reason, notice: m.message, noticeCode: m.code };
    }
  }
}

/** What an end means, in plain words. */
export function endedText(reason: string, detail = ""): string {
  switch (reason) {
    case "stopped":
      return "The browser was stopped.";
    case "idle":
      return "The browser stopped after 30 minutes without a window.";
    case "revoked":
      return "An administrator switched browser sessions off.";
    case "ended-by-admin":
      return "An administrator ended the browser.";
    case "access-lost":
      return "Your account lost access to RAST Browser.";
    case "device-gone":
      return "The video encoder left the server.";
    case "server-stopped":
      return "RAST Browser restarted. Start the browser again to continue.";
    case "rast-stopped":
      return "RAST stopped, and the browser with it.";
    case "exited":
      switch (detail) {
        case "sandbox":
          return "Chrome's sandbox check failed, so RAST stopped the browser.";
        case "uplink":
          return "The browser's network connection ended.";
        case "display":
          return "The browser's display ended.";
        case "crashed":
          return "Chrome stopped unexpectedly.";
        case "disk":
          return "The browser used up its disk allowance.";
        default:
          return "The browser stopped responding.";
      }
    case "refused":
      return "The browser did not start.";
    default:
      return "The browser ended.";
  }
}

/** A short label for a tab. */
export function tabLabel(tab: Tab): string {
  const title = tab.title.trim();
  // Chrome names a blank page after its address.
  if (!tab.url || tab.url === "about:blank") return title && title !== "about:blank" ? title : "New tab";
  if (title) return title;
  try {
    return new URL(tab.url).host || tab.url;
  } catch {
    return tab.url;
  }
}

/** The WebSocket's address on this page's server. */
export function socketUrl(location: { protocol: string; host: string }): string {
  return `${location.protocol === "https:" ? "wss:" : "ws:"}//${location.host}/api/browser/ws`;
}

/** The message a window sends first (RAST's `rast.start`). */
export function rastStart(csrf: string): string {
  return JSON.stringify({ type: "rast.start", csrf });
}

export function startMessage(size: { width: number; height: number }, scale = 1, audio = false): string {
  return JSON.stringify({
    type: "start",
    width: Math.max(320, Math.round(size.width)),
    height: Math.max(240, Math.round(size.height)),
    scale,
    audio,
    locale: typeof navigator !== "undefined" ? navigator.language : undefined,
    timezone: typeof Intl !== "undefined" ? Intl.DateTimeFormat().resolvedOptions().timeZone : undefined,
  });
}

/** Seconds to wait before reconnecting after the `attempt`th drop. */
export function retryDelay(attempt: number): number {
  return Math.min(10, 1 + attempt * 2);
}
