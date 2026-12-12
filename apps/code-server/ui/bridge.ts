// What RAST's window and VS Code inside it say to each other (the extension
// in ../extension, built into the package): VS Code asks RAST AI about a
// file, and the window opens files in the VS Code that already runs.
//
// The channel is a BroadcastChannel of RAST's own address, so every tab of
// this browser hears it. An "Ask RAST AI" is taken by the tab the person is
// in; a file opens in the VS Code in front, or, when none is, in any.

import { askText, type AskAbout } from "./paths";

export const CHANNEL = "rast-vscode-1";
const RETRY_MS = 400;
/** After this long without the VS Code in front, any may open the file. */
const ANY_AFTER_MS = 4_000;
const GIVE_UP_MS = 45_000;
/** Two "Ask RAST AI" closer than this are one. */
const ASK_GAP_MS = 600;

export interface BridgeHost {
  frame: HTMLIFrameElement;
  /** The home folder inside VS Code (`/home/<name>`), once it started. */
  home(): string;
  /** The shared folders VS Code shows (at `/shared/<name>`), once it started. */
  shared(): readonly string[];
  canAsk(): boolean;
  ask(text: string): void;
  failed(message: string): void;
}

export interface Bridge {
  /** Show a file (its path inside VS Code), at a line. */
  open(path: string, line?: number): void;
  dispose(): void;
}

/** `message` as a question, or null for anything else. */
export function readAsk(message: unknown): AskAbout | null {
  if (!message || typeof message !== "object") return null;
  const raw = message as Record<string, unknown>;
  if (raw.to !== "window" || raw.type !== "ask") return null;
  const files = (Array.isArray(raw.files) ? raw.files : [])
    .filter((file): file is { path: string; folder?: unknown } => !!file && typeof file === "object" && typeof (file as { path?: unknown }).path === "string")
    .slice(0, 20)
    .map((file) => ({ path: file.path, folder: file.folder === true }));
  const about: AskAbout = { files, language: typeof raw.language === "string" ? raw.language : "", unsaved: raw.unsaved === true };
  const chosen = raw.selection as Record<string, unknown> | undefined;
  if (chosen && typeof chosen.text === "string" && typeof chosen.from === "number" && typeof chosen.to === "number") {
    about.selection = { text: chosen.text, from: chosen.from, to: chosen.to, cut: chosen.cut === true };
  }
  return about;
}

export function createBridge(host: BridgeHost): Bridge {
  const channel = new BroadcastChannel(CHANNEL);
  const post = (type: string, data: Record<string, unknown> = {}): void => channel.postMessage({ to: "code", type, ...data });
  let waiting: { id: string; timer: ReturnType<typeof setInterval> } | null = null;
  let lastAsk = 0;

  const hello = (): void => post("hello", { canAsk: host.canAsk() });
  const settle = (id: unknown): boolean => {
    if (!waiting || waiting.id !== id) return false;
    clearInterval(waiting.timer);
    waiting = null;
    return true;
  };

  // Each time the person goes into VS Code: an administrator may have
  // installed RAST AI or allowed it since.
  const entered = (): void => {
    if (document.activeElement === host.frame) hello();
  };
  window.addEventListener("blur", entered);

  channel.onmessage = ({ data }: MessageEvent<Record<string, unknown> | null>) => {
    if (!data || data.to !== "window") return;
    if (data.type === "ready") return hello();
    if (data.type === "opened") return void settle(data.id);
    if (data.type === "failed") {
      if (settle(data.id)) host.failed(typeof data.error === "string" ? data.error : "VS Code could not open the file.");
      return;
    }
    const about = readAsk(data);
    // Only for the person who is in this very VS Code, one at a time.
    if (!about || !document.hasFocus() || document.activeElement !== host.frame || !host.canAsk()) return;
    const now = Date.now();
    if (now - lastAsk < ASK_GAP_MS) return;
    lastAsk = now;
    host.ask(askText(host.home(), about, host.shared()));
  };

  return {
    open(path, line) {
      if (waiting) clearInterval(waiting.timer);
      const id = `${Date.now()}-${Math.random()}`;
      const started = Date.now();
      const ask = (): void => {
        const since = Date.now() - started;
        if (since > GIVE_UP_MS) {
          if (settle(id)) host.failed("VS Code did not open the file. Try again in a moment.");
          return;
        }
        post("open", { id, path, line, authority: location.host, any: since > ANY_AFTER_MS });
      };
      waiting = { id, timer: setInterval(ask, RETRY_MS) };
      host.frame.contentWindow?.focus();
      ask();
    },
    dispose() {
      if (waiting) clearInterval(waiting.timer);
      window.removeEventListener("blur", entered);
      channel.close();
    },
  };
}
