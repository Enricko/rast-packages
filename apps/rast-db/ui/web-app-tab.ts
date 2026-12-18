// Web Apps ↔ RAST DB Studio integration tab (`app.window.webAppTabs`):
// Mounted on every Web App's page in RAST Web Apps when RAST DB Studio is
// installed and allowed for the account. Reads the web app's managed database
// (`/api/studio/projects/{id}`), previews live tables and row counts, and
// provides 1-click deep links into RAST DB Studio (Tables, SQL, Query Builder,
// ER Diagram).

import type { ApiClient } from "../../core/api";
import { h } from "../../core/dom";
import { formatBytes, formatCount } from "../../core/format";
import type { ToastCenter } from "../../core/toast";
import { API, dbApi, MINE, type Connection, type TableInfo } from "./api";
import { engineBadge, errorText, icon } from "./common";

/** Structural match for RAST 0.15+ WebAppTabContext (builds on 0.14.x too). */
export interface WebAppTabCtx {
  api: ApiClient;
  toast: ToastCenter;
  webApp: { id: string; name: string };
  root: HTMLElement;
  openApp(id: string, params?: unknown): void;
  onDispose(callback: () => void): void;
}

interface StudioDbShown {
  server: "own" | "account" | "server";
  name: string;
  user?: string;
}

interface StudioProjectDetail {
  id: string;
  name: string;
  database?: StudioDbShown | null;
  nextDatabase?: StudioDbShown | null;
}

export interface DbDeepLink {
  place?: "mine" | "server";
  database: string;
  action?: "database" | "sql" | "builder" | "erd" | "table";
  table?: string;
  schema?: string;
}

export function mountWebAppDbTab(ctx: WebAppTabCtx): { destroy: () => void } {
  let disposed = false;
  ctx.onDispose(() => {
    disposed = true;
  });

  const wrap = h("div", { class: "rdb-webapp-tab" }, h("div", { class: "rdb-empty-note" }, "Checking this web app's database…"));
  ctx.root.replaceChildren(wrap);

  const openStudio = (deepLink?: DbDeepLink): void => {
    ctx.openApp("db", deepLink ? { deepLink } : undefined);
  };

  async function load(): Promise<void> {
    let project: StudioProjectDetail | null = null;
    try {
      const res = await ctx.api.get<{ project?: StudioProjectDetail } & Partial<StudioProjectDetail>>(
        `/api/studio/projects/${encodeURIComponent(ctx.webApp.id)}`,
      );
      project = res.project ?? (res.id ? (res as StudioProjectDetail) : null);
    } catch {
      project = null;
    }
    if (disposed) return;

    const activeDb = project?.database ?? project?.nextDatabase ?? null;
    if (!activeDb || !activeDb.name) {
      wrap.replaceChildren(
        h(
          "div",
          { class: "rdb-webapp-card" },
          h(
            "div",
            { class: "rdb-webapp-head" },
            h("div", { class: "rdb-grow" }, h("h3", {}, icon("database", 16), ` ${ctx.webApp.name}`), h("p", { class: "rdb-muted" }, "This web app does not have a managed RAST database attached yet. Enable a database in Settings or inspect any server/account database directly in RAST DB Studio.")),
            h("button", { class: "btn btn-primary btn-sm", type: "button", onClick: () => openStudio() }, icon("external", 13), "Open RAST DB Studio"),
          ),
        ),
      );
      return;
    }

    const place: "mine" | "server" = activeDb.server === "server" ? "server" : "mine";
    const api = dbApi(ctx.api, place === "server" ? API : MINE);

    const actions = h(
      "div",
      { class: "rdb-actions" },
      h("button", { class: "btn btn-sm btn-primary", type: "button", onClick: () => openStudio({ place, database: activeDb.name, action: "database" }) }, icon("grid", 13), "Open in DB Studio"),
      h("button", { class: "btn btn-sm", type: "button", onClick: () => openStudio({ place, database: activeDb.name, action: "sql" }) }, icon("terminal", 13), "SQL Editor"),
      h("button", { class: "btn btn-sm", type: "button", onClick: () => openStudio({ place, database: activeDb.name, action: "builder" }) }, icon("filter", 13), "Query Builder"),
      h("button", { class: "btn btn-sm", type: "button", onClick: () => openStudio({ place, database: activeDb.name, action: "erd" }) }, icon("network", 13), "ER Diagram"),
    );

    const tablesBox = h("div", { class: "rdb-webapp-tables" }, h("div", { class: "rdb-muted" }, "Loading tables…"));
    const header = h(
      "div",
      { class: "rdb-webapp-head" },
      h(
        "div",
        { class: "rdb-grow" },
        h("h3", {}, engineBadge("mysql"), " ", activeDb.name),
        h(
          "p",
          { class: "rdb-muted" },
          `${place === "server" ? "This server's database" : "Your account's database"}${activeDb.user ? ` · user ${activeDb.user}` : ""}${!project?.database && project?.nextDatabase ? " · ready on next deploy" : ""}`,
        ),
      ),
      actions,
    );
    wrap.replaceChildren(h("div", { class: "rdb-webapp-card" }, header, tablesBox));

    try {
      if (place === "mine") {
        await ctx.api.post("/api/dbstudio/start", {}).catch(() => {});
      }
      const conns: Connection[] = await api.connections();
      const targetConn = conns.find((c) => c.local && c.engine === "mysql") ?? conns.find((c) => c.local) ?? conns[0];
      if (!targetConn) {
        tablesBox.replaceChildren(h("p", { class: "rdb-muted" }, "Open RAST DB Studio to finish connecting to this database."));
        return;
      }
      const tables: TableInfo[] = await api.tables(targetConn.id, activeDb.name);
      if (disposed) return;
      if (tables.length === 0) {
        tablesBox.replaceChildren(h("p", { class: "rdb-muted" }, "Connected — this database has 0 tables yet."));
        return;
      }
      tablesBox.replaceChildren(
        h(
          "table",
          { class: "rdb-list" },
          h("thead", {}, h("tr", {}, h("th", {}, `Tables (${formatCount(tables.length)})`), h("th", { class: "num" }, "Rows"), h("th", { class: "num" }, "Size"))),
          h(
            "tbody",
            {},
            ...tables.slice(0, 40).map((t) =>
              h(
                "tr",
                {
                  tabIndex: 0,
                  onClick: () => openStudio({ place, database: activeDb.name, action: "table", table: t.name, schema: t.schema }),
                },
                h("td", {}, h("span", { class: "rdb-list-name" }, icon(t.kind === "view" ? "eye" : "grid", 14), t.name)),
                h("td", { class: "num" }, t.rowCount !== null ? formatCount(t.rowCount) : "—"),
                h("td", { class: "num" }, t.sizeBytes ? formatBytes(t.sizeBytes) : "—"),
              ),
            ),
          ),
        ),
      );
    } catch (err) {
      if (!disposed) {
        tablesBox.replaceChildren(h("p", { class: "rdb-muted" }, `Preview unavailable (${errorText(err)}). Use Open in DB Studio above.`));
      }
    }
  }

  void load();
  return {
    destroy: () => {
      disposed = true;
    },
  };
}
