// VS Code (code-server) as a RAST window: the account's own code-server,
// which RAST starts in a container of the account's (its home folder at
// /home/<name>) and serves at /code/ behind RAST's sign-in. The window asks
// RAST to start it (`POST /api/code/start`), waits while the server prepares
// it, then shows it in a frame.

import type { AppContext, AppInstance } from "../../core/app";
import { h } from "../../core/dom";
import { errorMessage } from "../../core/ui";
import { editorUrl, placeOf, workspacePath } from "./paths";

interface Started {
  state: "running" | "preparing";
  url?: string;
  home?: string;
  version?: string;
  message?: string;
}

/** How long to wait before asking again while the server prepares VS Code. */
const PREPARING_RETRY_MS = 5000;

export function mountVsCode(ctx: AppContext): AppInstance {
  let disposed = false;
  let retry: ReturnType<typeof setTimeout> | null = null;
  let place = placeOf(ctx.params);

  ctx.root.classList.add("vsc");
  const text = h("p", { class: "vsc-text" }, "Starting VS Code…");
  const button = h("button", { class: "vsc-retry", type: "button", hidden: true }, "Try again");
  const status = h("div", { class: "vsc-status" }, h("div", { class: "vsc-spinner" }), text, button);
  const frame = h("iframe", { class: "vsc-frame", title: "VS Code", hidden: true }) as HTMLIFrameElement;
  frame.allow = "clipboard-read; clipboard-write";
  ctx.root.append(status, frame);

  function show(message: string, canRetry: boolean, busy: boolean): void {
    status.hidden = false;
    status.classList.toggle("vsc-busy", busy);
    text.textContent = message;
    button.hidden = !canRetry;
  }

  async function open(): Promise<void> {
    if (retry) clearTimeout(retry);
    retry = null;
    show("Starting VS Code…", false, true);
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
    const home = started.home ?? "/";
    let folder = workspacePath(home, place);
    if (folder === null) {
      ctx.toast.info("Only your home folder is in VS Code; shared folders are not.");
      folder = home;
      place = "/";
    }
    ctx.setTitle(started.version ? `VS Code ${started.version}` : "VS Code");
    ctx.saveState({ root: place });
    frame.src = editorUrl(folder);
    frame.hidden = false;
    status.hidden = true;
  }

  button.addEventListener("click", () => void open());
  ctx.onReopen((params) => {
    place = placeOf(params);
    void open();
  });
  ctx.onPlace((params) => {
    place = placeOf(params);
    void open();
  });
  ctx.onDispose(() => {
    disposed = true;
    if (retry) clearTimeout(retry);
  });
  void open();

  return {
    destroy() {
      disposed = true;
      if (retry) clearTimeout(retry);
      frame.src = "about:blank";
    },
  };
}
