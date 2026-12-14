// phpMyAdmin as a RAST window: phpMyAdmin for the account's own MySQL server
// (RAST's MySQL app). RAST runs it in a container of the account's while a
// window of it is open, signed in to that server as its root, and serves it
// at /phpmyadmin/ behind RAST's sign-in. The window asks RAST to start it
// (`POST /api/phpmyadmin/start`, which switches MySQL on too), waits while
// MySQL or the server prepares, then shows it in a frame.

import type { AppContext, AppInstance } from "../../core/app";
import { h } from "../../core/dom";
import { errorMessage } from "../../core/ui";
import { afterFailure, afterStart, phpMyAdminVersion, type MysqlStatus, type Next, type Started } from "./start";

export function mountPhpMyAdmin(ctx: AppContext): AppInstance {
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let tries = 0;

  ctx.root.classList.add("pma");
  const text = h("p", { class: "pma-text" }, "Starting phpMyAdmin…");
  const spinner = h("div", { class: "pma-spinner" });
  const retry = h("button", { class: "btn pma-retry", type: "button", hidden: true }, "Try again");
  const store = h("button", { class: "btn btn-primary pma-store", type: "button", hidden: true }, "Open App Center");
  const status = h("div", { class: "pma-status" }, spinner, text, h("div", { class: "pma-actions" }, store, retry));
  const frame = h("iframe", { class: "pma-frame", title: "phpMyAdmin", hidden: true }) as HTMLIFrameElement;
  frame.allow = "clipboard-read; clipboard-write";
  ctx.root.append(status, frame);

  function busy(message: string): void {
    status.hidden = false;
    frame.hidden = true;
    status.classList.add("pma-busy");
    text.textContent = message;
    retry.hidden = true;
    store.hidden = true;
  }

  function follow(next: Next): void {
    if (disposed) return;
    if (next.kind === "show") {
      status.hidden = true;
      frame.hidden = false;
      if (frame.getAttribute("src") !== next.url) frame.src = next.url;
      return;
    }
    if (next.kind === "wait") {
      busy(next.message);
      timer = setTimeout(() => void start(), next.ms);
      return;
    }
    status.classList.remove("pma-busy");
    text.textContent = next.message;
    retry.hidden = false;
    store.hidden = !next.appCenter || !ctx.desktop.apps().some((app) => app.id === "packages");
  }

  async function mysqlStatus(): Promise<MysqlStatus | null> {
    try {
      return await ctx.api.get<MysqlStatus>("/api/mysql/status");
    } catch {
      return null;
    }
  }

  async function start(): Promise<void> {
    timer = null;
    tries += 1;
    try {
      const started = await ctx.api.post<Started>("/api/phpmyadmin/start");
      if (started.state === "running") {
        const version = phpMyAdminVersion(started.version);
        ctx.setTitle(version ? `phpMyAdmin ${version}` : "phpMyAdmin");
      }
      follow(afterStart(started));
    } catch (error) {
      if (disposed) return;
      follow(afterFailure(errorMessage(error), await mysqlStatus(), tries));
    }
  }

  retry.addEventListener("click", () => {
    tries = 0;
    busy("Starting phpMyAdmin…");
    void start();
  });
  store.addEventListener("click", () => ctx.openApp("packages"));
  ctx.onDispose(() => {
    disposed = true;
    if (timer) clearTimeout(timer);
  });
  busy("Starting phpMyAdmin…");
  void start();

  return {
    destroy() {
      disposed = true;
      if (timer) clearTimeout(timer);
    },
  };
}
