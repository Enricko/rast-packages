// phpMyAdmin as a RAST window: phpMyAdmin for the account's own MySQL server
// (RAST's MySQL app) or, for administrators, for the MySQL the whole server
// uses. RAST runs it in a container of the account's while a window of it is
// open, signed in already, and serves it at /phpmyadmin/ behind RAST's
// sign-in. The window asks RAST to start it (`POST /api/phpmyadmin/start`,
// which switches the account's MySQL on too), waits while MySQL or the server
// prepares, then shows it in a frame. With two servers to choose from, a
// switch above it says which one is open.

import type { AppContext, AppInstance } from "../../core/app";
import { segmented } from "../../core/components";
import { h } from "../../core/dom";
import { errorMessage } from "../../core/ui";
import { AGAIN_AFTER_MS, afterFailure, afterStart, asked, choices, isGone, pageBefore, phpMyAdminVersion, pickServer, type MysqlStatus, type Next, type ServerId, type Started, type Status } from "./start";

/** The server shown last, in this browser. */
const LAST = "rast.phpmyadmin.server";

function lastServer(): string | null {
  try {
    return window.localStorage.getItem(LAST);
  } catch {
    return null;
  }
}

function keepServer(server: ServerId): void {
  try {
    window.localStorage.setItem(LAST, server);
  } catch {
    // The window's own state still keeps it while it is open.
  }
}

export function mountPhpMyAdmin(ctx: AppContext): AppInstance {
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let tries = 0;
  /** Counts what was opened: answers about an earlier one are dropped. */
  let turn = 0;
  let server: ServerId | null = null;
  let database: string | undefined;
  /** phpMyAdmin ended while its window was open: when it was started again,
   * and the page to go back to. */
  let startedAgain = -AGAIN_AFTER_MS;
  let before: string | null = null;

  ctx.root.classList.add("pma");
  const bar = h("div", { class: "pma-bar", hidden: true });
  const text = h("p", { class: "pma-text" }, "Starting phpMyAdmin…");
  const spinner = h("div", { class: "pma-spinner" });
  const retry = h("button", { class: "btn pma-retry", type: "button", hidden: true }, "Try again");
  const store = h("button", { class: "btn btn-primary pma-store", type: "button", hidden: true }, "Open App Center");
  const status = h("div", { class: "pma-status" }, spinner, text, h("div", { class: "pma-actions" }, store, retry));
  const frame = h("iframe", { class: "pma-frame", title: "phpMyAdmin", hidden: true }) as HTMLIFrameElement;
  frame.allow = "clipboard-read; clipboard-write";
  ctx.root.append(bar, status, frame);

  function busy(message: string): void {
    status.hidden = false;
    frame.hidden = true;
    status.classList.add("pma-busy");
    text.textContent = message;
    retry.hidden = true;
    store.hidden = true;
  }

  function follow(next: Next, mine: number): void {
    if (disposed || mine !== turn) return;
    if (next.kind === "show") {
      status.hidden = true;
      frame.hidden = false;
      frame.src = before ?? next.url;
      before = null;
      return;
    }
    if (next.kind === "wait") {
      busy(next.message);
      timer = setTimeout(() => void start(mine), next.ms);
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

  /** The switch between the servers, once there are two. */
  function showChoices(status: Status | null): void {
    const servers = choices(status?.servers, server);
    bar.hidden = servers.length < 2 || !server;
    if (bar.hidden || !server) return;
    const control = segmented<ServerId>({
      ariaLabel: "MySQL server",
      value: server,
      items: servers.map((one) => ({ value: one.id, label: one.name })),
      onChange: (id) => {
        if (id === server && !frame.hidden) return;
        keepServer(id);
        void open({ server: id });
      },
    });
    const version = servers.find((one) => one.id === server)?.version;
    const note = server === "server" ? "The databases of the whole server" : "The databases of your account";
    bar.replaceChildren(control.el, h("span", { class: "pma-note" }, version ? `${note} · ${version}` : note));
  }

  // After a restart of the server, or a long pause, RAST answers in its place.
  frame.addEventListener("load", () => {
    const page = frame.hidden ? null : frame.contentDocument;
    if (!isGone(page?.title)) return;
    const at = frame.contentWindow?.location;
    before = at ? pageBefore(at.pathname, at.search) : null;
    if (performance.now() - startedAgain < AGAIN_AFTER_MS) {
      follow({ kind: "stop", message: "phpMyAdmin stopped.", appCenter: false }, turn);
      frame.hidden = true;
      status.hidden = false;
      return;
    }
    startedAgain = performance.now();
    void open({ server: server ?? undefined, database }, true);
  });

  async function open(wanted: { server?: ServerId; database?: string }, back = false): Promise<void> {
    if (!back) before = null;
    const mine = ++turn;
    if (timer) clearTimeout(timer);
    timer = null;
    tries = 0;
    busy(back ? "phpMyAdmin stopped. Starting it again…" : "Starting phpMyAdmin…");
    const status = await ctx.api.get<Status>("/api/phpmyadmin/status").catch(() => null);
    if (disposed || mine !== turn) return;
    server = pickServer(status?.servers, wanted.server, lastServer());
    database = wanted.database;
    showChoices(status);
    if (server) ctx.saveState({ server });
    await start(mine);
  }

  async function start(mine: number): Promise<void> {
    timer = null;
    tries += 1;
    try {
      const started = await ctx.api.post<Started>("/api/phpmyadmin/start", server ? { server } : undefined);
      if (disposed || mine !== turn) return;
      if (started.state === "running") {
        const version = phpMyAdminVersion(started.version);
        ctx.setTitle(version ? `phpMyAdmin ${version}` : "phpMyAdmin");
      }
      follow(afterStart(started, database), mine);
    } catch (error) {
      if (disposed || mine !== turn) return;
      // Only the account's own MySQL is started for the window.
      const mysql = server === "server" ? null : await mysqlStatus();
      follow(afterFailure(errorMessage(error), mysql, tries), mine);
    }
  }

  retry.addEventListener("click", () => void open({ server: server ?? undefined, database }));
  store.addEventListener("click", () => ctx.openApp("packages"));
  // Another app asks for a database in a window that is open already.
  ctx.onReopen((params) => {
    const wanted = asked(params);
    if (wanted.server || wanted.database) void open({ server: wanted.server ?? server ?? undefined, database: wanted.database });
  });
  // The account's other pages (a tab, another device) show the same server.
  ctx.onPlace((params) => {
    const wanted = asked(params);
    if (wanted.server && wanted.server !== server) void open({ server: wanted.server });
  });
  ctx.onDispose(() => {
    disposed = true;
    if (timer) clearTimeout(timer);
  });
  void open(asked(ctx.params));

  return {
    destroy() {
      disposed = true;
      if (timer) clearTimeout(timer);
    },
  };
}
