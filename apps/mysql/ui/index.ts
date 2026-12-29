// MySQL as a RAST window: the account's own MySQL server, which RAST runs in a
// container of the account's while it is switched on (its databases are files
// in the home folder; it listens on a socket there and on no port). The
// window switches it on and off (`POST /api/mysql/start`, `/api/mysql/stop`)
// and says how the account's programs connect, and opens phpMyAdmin.

import type { AppContext, AppInstance } from "../../core/app";
import { h } from "../../core/dom";
import { confirmDialog, copyText, errorMessage } from "../../core/ui";
import { examples, inHome, LABELS, mysqlVersion, shown, type Status } from "./connect";

/** How long to wait before asking again while the server prepares MySQL. */
const PREPARING_RETRY_MS = 5000;
/** How often the window looks again while MySQL starts. */
const STARTING_RETRY_MS = 3000;
/** And else: MySQL is switched in other windows too, and by a restart. */
const LOOK_AGAIN_MS = 15_000;

export function mountMysql(ctx: AppContext): AppInstance {
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let status: Status = {};
  /** The answer that is drawn: the same one again leaves marked text alone. */
  let drawn = "";

  ctx.root.classList.add("mysql");
  const pill = h("span", { class: "mysql-pill" }, "…");
  const title = h("h2", { class: "mysql-title" }, "MySQL");
  const toggle = h("button", { class: "btn mysql-toggle", type: "button", disabled: true }, "Switch on");
  const admin = h("button", { class: "btn mysql-admin", type: "button", hidden: true }, "Open phpMyAdmin");
  const studio = h("button", { class: "btn mysql-admin", type: "button", hidden: true }, "Open DB Studio");
  const note = h("p", { class: "mysql-note" });
  const details = h("div", { class: "mysql-details", hidden: true });
  ctx.root.append(
    h("header", { class: "mysql-head" }, h("div", {}, title, pill), h("div", { class: "mysql-actions" }, studio, admin, toggle)),
    note,
    details,
  );

  function later(ms: number): void {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => void (document.visibilityState === "visible" ? refresh() : later(ms)), ms);
  }

  function row(label: string, value: string, copy = true): HTMLElement {
    const code = h("code", {}, value);
    const button = h("button", { class: "btn btn-sm mysql-copy", type: "button", title: `Copy ${label.toLowerCase()}` }, "Copy");
    button.addEventListener("click", () => {
      void copyText(value).then((ok) => (ok ? ctx.toast.success("Copied") : ctx.toast.error("Could not copy")));
    });
    return h("div", { class: "mysql-row" }, h("span", { class: "mysql-label" }, label), code, ...(copy ? [button] : []));
  }

  function render(): void {
    const now = shown(status);
    pill.textContent = LABELS[now];
    pill.dataset.state = now;
    const version = mysqlVersion(status.version);
    title.textContent = version ? `MySQL ${version}` : "MySQL";
    toggle.disabled = !status.installed;
    toggle.textContent = status.on ? "Switch off" : "Switch on";
    toggle.classList.toggle("btn-primary", !status.on);
    const has = (id: string): boolean => ctx.desktop.apps().some((app) => app.id === id);
    admin.hidden = !has("phpmyadmin");
    studio.hidden = !has("db") || !status.installed;
    if (!status.installed) {
      note.textContent = "MySQL is not installed; install it from App Center.";
      details.hidden = true;
      return;
    }
    note.textContent = status.on
      ? "Your own MySQL server. It keeps running, also after this window is closed, until you switch it off."
      : "Your own MySQL server: its databases stay in your home folder while it is off.";
    const socket = status.socket ?? "";
    const clientFile = status.clientFile ?? "";
    const home = socket.split("/").slice(0, 3).join("/");
    details.replaceChildren(
      h("h3", {}, "Connect"),
      h(
        "p",
        { class: "mysql-hint" },
        "Your programs in Terminal and VS Code connect through this socket (there is no port). " +
          `User root; its password is in ${inHome(clientFile, home)}, readable by you only.`,
      ),
      row("Socket", socket),
      row("User", status.user ?? "root"),
      row("Options file", clientFile),
      h("h3", {}, "Examples"),
      ...examples(socket, clientFile).map((example) => row(example.label, example.code)),
      h("p", { class: "mysql-hint" }, `Databases: ${inHome(status.dataDir ?? "", home)}. Your own server options go in *.cnf files beside it, in conf.d.`),
    );
    details.hidden = false;
  }

  async function refresh(): Promise<void> {
    try {
      status = await ctx.api.get<Status>("/api/mysql/status");
    } catch (error) {
      if (disposed) return;
      drawn = "";
      note.textContent = errorMessage(error);
      later(LOOK_AGAIN_MS);
      return;
    }
    if (disposed) return;
    const now = JSON.stringify(status);
    if (now !== drawn || toggle.disabled) render();
    drawn = now;
    later(shown(status) === "starting" ? STARTING_RETRY_MS : LOOK_AGAIN_MS);
  }

  async function switchOn(): Promise<void> {
    if (timer) clearTimeout(timer);
    toggle.disabled = true;
    pill.textContent = LABELS.starting;
    pill.dataset.state = "starting";
    try {
      const started = await ctx.api.post<Status>("/api/mysql/start");
      if (disposed) return;
      if (started.state === "preparing") {
        note.textContent = started.message ?? "MySQL is being set up on this server…";
        later(PREPARING_RETRY_MS);
        return;
      }
    } catch (error) {
      if (disposed) return;
      // The first start creates the databases and may take longer than RAST
      // waits: it goes on, and the window looks again.
      ctx.toast.error(errorMessage(error));
    }
    await refresh();
  }

  async function switchOff(): Promise<void> {
    const ok = await confirmDialog({
      within: ctx.root,
      title: "Switch MySQL off?",
      message: "Programs that use your databases cannot reach them until you switch MySQL on again. Your databases stay.",
      confirmLabel: "Switch off",
    });
    if (!ok || disposed) return;
    toggle.disabled = true;
    try {
      await ctx.api.post("/api/mysql/stop");
    } catch (error) {
      if (!disposed) ctx.toast.error(errorMessage(error));
    }
    await refresh();
  }

  toggle.addEventListener("click", () => void (status.on ? switchOff() : switchOn()));
  admin.addEventListener("click", () => ctx.openApp("phpmyadmin"));
  studio.addEventListener("click", () => ctx.openApp("db"));
  ctx.onDispose(() => {
    disposed = true;
    if (timer) clearTimeout(timer);
  });
  void refresh();

  return {
    destroy() {
      disposed = true;
      if (timer) clearTimeout(timer);
    },
  };
}
