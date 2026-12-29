// VS Code (code-server) as a RAST window: the account's own code-server,
// which RAST starts in a container of the account's (its home folder at
// /home/<name>, the shared folders it may use at /shared/<name>) and serves at
// /code/ behind RAST's sign-in. The window asks RAST to start it
// (`POST /api/code/start`), waits while the server prepares it, then shows it
// in a frame. Inside it runs RAST's own small extension
// (../extension): VS Code asks RAST AI about a file, and files RAST AI or File
// Station open here open in the VS Code that already runs (see bridge.ts).
// What VS Code keeps in the browser (its layout, trusted folders, profiles)
// is saved to RAST for the account and put back before it loads (state.ts),
// so signing out and in, or another device, shows the same VS Code.

import type { AppContext, AppInstance } from "../../core/app";
import { h } from "../../core/dom";
import { errorMessage, pickFiles, pickFolder, pickSave } from "../../core/ui";
import { createBridge, type PickAsk } from "./bridge";
import { browserState } from "./state";
import { AGAIN_AFTER_MS, editorUrl, folderOf, isGone, lineOf, placeOf, rastPath, targetOf, workspacePath, workspaceUrl } from "./paths";

interface Started {
  state: "running" | "preparing";
  url?: string;
  home?: string;
  version?: string;
  message?: string;
  /** The shared folders it shows, with the person's access to each. */
  shares?: Array<{ name: string; path: string; write: boolean }>;
  /** The workspace file that shows the home and shared folders side by side. */
  workspace?: string | null;
  /** Shared folders were given since it started: they show once it starts again. */
  restartForShares?: boolean;
}

/** How long to wait before asking again while the server prepares VS Code. */
const PREPARING_RETRY_MS = 5000;
/** How often VS Code's browser state is saved to RAST while it runs (when it changed). */
const SAVE_STATE_MS = 60_000;

export function mountVsCode(ctx: AppContext): AppInstance {
  let disposed = false;
  let retry: ReturnType<typeof setTimeout> | null = null;
  let place = "/";
  /** VS Code's home folder, and whether its frame shows it. */
  let home = "/";
  /** The shared folders it shows, by name. */
  let shared: string[] = [];
  /** Its workspace file, when it shows shared folders. */
  let workspace: string | null = null;
  let running = false;
  /** When VS Code was started again after it had ended. */
  let startedAgain = -AGAIN_AFTER_MS;
  /** A file to show when VS Code is there. */
  let file: { path: string; line?: number } | null = null;
  const state = browserState(
    ctx.api,
    typeof indexedDB === "undefined" ? undefined : indexedDB,
    typeof localStorage === "undefined" ? undefined : localStorage,
  );
  let saving: ReturnType<typeof setInterval> | null = null;
  const saveWhenHidden = (): void => {
    if (document.visibilityState === "hidden" && running) void state.save();
  };
  document.addEventListener("visibilitychange", saveWhenHidden);

  ctx.root.classList.add("vsc");
  const text = h("p", { class: "vsc-text" }, "Starting VS Code…");
  const button = h("button", { class: "btn vsc-retry", type: "button", hidden: true }, "Try again");
  const status = h("div", { class: "vsc-status" }, h("div", { class: "vsc-spinner" }), text, button);
  const frame = h("iframe", { class: "vsc-frame", title: "VS Code", hidden: true }) as HTMLIFrameElement;
  frame.allow = "clipboard-read; clipboard-write";
  ctx.root.append(status, frame);

  const bridge = createBridge({
    frame,
    home: () => home,
    shared: () => shared,
    canAsk: () => ctx.desktop.apps().some((app) => app.id === "agent"),
    ask: (text) => ctx.openApp("agent", { ask: text }),
    failed: (message) => ctx.toast.error(message),
    // An older RAST has no dialog for folders: VS Code keeps its own.
    pick: typeof pickFolder === "function" ? pick : undefined,
  });

  /** VS Code's Open Folder, Open File and Save As: File Station's dialog. */
  async function pick(wanted: PickAsk): Promise<string[] | null> {
    const inside = (path: string | undefined): string | null => (path === undefined ? null : rastPath(home, path, shared));
    const folder = inside(wanted.folder) ?? "/";
    const file = inside(wanted.file);
    const startPath = file === null ? folder : folderOf(file);
    const allows = (path: string): boolean => workspacePath(home, path, shared) !== null;
    let chosen: string[];
    if (wanted.kind === "files") {
      chosen = (await pickFiles(ctx, { title: "Open File", confirmLabel: "Open", multiple: true, startPath, allows })).map((one) => one.path);
    } else if (wanted.kind === "save") {
      const path = await pickSave(ctx, { title: "Save As", name: wanted.name ?? "", startPath, allows });
      chosen = path === null ? [] : [path];
    } else {
      const add = wanted.kind === "add";
      const path = await pickFolder(ctx, {
        title: add ? "Add Folder to Workspace" : "Open Folder",
        confirmLabel: add ? "Add" : "Open folder",
        startPath: folder,
        allows,
      });
      chosen = path === null ? [] : [path];
      if (path !== null && !add) ctx.saveState({ root: path });
    }
    const paths = chosen.map((path) => workspacePath(home, path, shared)).filter((path): path is string => path !== null);
    return paths.length > 0 ? paths : null;
  }

  /** The folder VS Code shows now (the person may have opened another in it). */
  function current(): string {
    try {
      const search = new URLSearchParams(frame.contentWindow?.location.search ?? "");
      if (search.get("workspace")) return "/";
      const folder = search.get("folder");
      return (folder && rastPath(home, folder, shared)) || place;
    } catch {
      return place;
    }
  }

  /**
   * Go where `params` say. A file opens in the VS Code that runs, whatever
   * its folder: its terminals and editors stay. A VS Code not started yet
   * starts on the file's folder.
   */
  async function go(params: unknown): Promise<void> {
    const target = targetOf(params);
    if (target !== null && running && workspacePath(home, target, shared) === null) {
      ctx.toast.info(
        "VS Code opens what is in your home folder and the shared folders you can use. Notepad opens the other files.",
      );
      return;
    }
    if (target !== null) {
      let folder = true;
      try {
        const entry = await ctx.api.get<{ kind?: string }>(`/api/files/stat?path=${encodeURIComponent(target)}`);
        folder = entry.kind === "dir";
      } catch (error) {
        if (disposed) return;
        ctx.toast.error(errorMessage(error));
        if (!running) await open();
        return;
      }
      if (disposed) return;
      if (!folder) {
        const line = lineOf(params);
        file = { path: target, ...(line === undefined ? {} : { line }) };
        if (!running) {
          place = folderOf(target);
          await open();
        } else showFile();
        return;
      }
    }
    const next = placeOf(params);
    // Another page of the account saved the place this one already shows.
    if (running && next === current()) return;
    place = next;
    await open();
  }

  function showFile(): void {
    if (!file) return;
    const { path, line } = file;
    file = null;
    const inside = workspacePath(home, path, shared);
    if (inside === null) {
      ctx.toast.info("VS Code opens what is in your home folder and the shared folders you can use.");
      return;
    }
    bridge.open(inside, line);
    // The place is the folder: a reload shows what VS Code had open.
    ctx.saveState({ root: current() });
  }

  function show(message: string, canRetry: boolean, busy: boolean): void {
    status.hidden = false;
    status.classList.toggle("vsc-busy", busy);
    text.textContent = message;
    button.hidden = !canRetry;
  }

  // After a restart of the server VS Code asks to reload its page, where RAST
  // answers in its place as long as VS Code does not run.
  frame.addEventListener("load", () => {
    if (disposed || frame.hidden || !isGone(frame.contentDocument?.title)) return;
    place = current();
    frame.hidden = true;
    if (performance.now() - startedAgain < AGAIN_AFTER_MS) {
      show("VS Code stopped.", true, false);
      return;
    }
    startedAgain = performance.now();
    void open("VS Code stopped. Starting it again…");
  });

  async function open(message = "Starting VS Code…"): Promise<void> {
    if (retry) clearTimeout(retry);
    retry = null;
    show(message, false, true);
    let started: Started;
    try {
      started = await ctx.api.post<Started>("/api/code/start");
    } catch (error) {
      if (!disposed) show(errorMessage(error), true, false);
      return;
    }
    if (disposed) return;
    if (started.state === "preparing") {
      show(started.message ?? "VS Code is being set up on this server…", false, true);
      retry = setTimeout(() => void open(), PREPARING_RETRY_MS);
      return;
    }
    home = started.home ?? "/";
    shared = (started.shares ?? []).map((share) => share.name);
    workspace = started.workspace ?? null;
    let folder = workspacePath(home, place, shared);
    if (folder === null) {
      ctx.toast.info("VS Code opens what is in your home folder and the shared folders you can use.");
      folder = home;
      place = "/";
    }
    if (started.restartForShares) {
      ctx.toast.info("You were given shared folders since VS Code started. They show the next time VS Code starts.");
    }
    ctx.setTitle(started.version ? `VS Code ${started.version.split(".").slice(0, 3).join(".")}` : "VS Code");
    ctx.saveState({ root: place });
    // The account's own VS Code state, before VS Code loads and reads it.
    if (!running) {
      await state.prepare();
      if (disposed) return;
      saving ??= setInterval(() => void state.save(), SAVE_STATE_MS);
    }
    // The home folder with the shared folders beside it, or the folder asked for.
    frame.src = workspace && place === "/" ? workspaceUrl(workspace) : editorUrl(folder);
    running = true;
    frame.hidden = false;
    status.hidden = true;
    showFile();
  }

  button.addEventListener("click", () => void open());
  ctx.onReopen((params) => {
    if (params !== undefined) void go(params);
  });
  ctx.onPlace((params) => void go(params));
  /** VS Code saves its state as it unloads: save it to RAST after that. */
  function stopSaving(): void {
    if (saving) clearInterval(saving);
    saving = null;
    document.removeEventListener("visibilitychange", saveWhenHidden);
    if (running) {
      running = false;
      setTimeout(() => void state.save(), 1000);
    }
  }
  ctx.onDispose(() => {
    disposed = true;
    if (retry) clearTimeout(retry);
    bridge.dispose();
    frame.src = "about:blank";
    stopSaving();
  });
  void go(ctx.params);

  return {
    destroy() {
      disposed = true;
      if (retry) clearTimeout(retry);
      frame.src = "about:blank";
      stopSaving();
    },
  };
}
