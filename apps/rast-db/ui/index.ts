// RAST DB Studio's window. Two parts, each with its own connections:
//
// * My databases: the account's own (its MySQL, SQLite files in its home
//   folder, servers it connects to), served by RAST DB Studio running for
//   the account alone (`/api/dbstudio/mine`), for everyone given the app;
// * This server: the package's app server (`/api/db`), administrators only.
//
// A bar along the top: the tree (a drawer), the part shown, "Go to a table"
// (Ctrl+K: every table of both parts, by name), a SQL editor and the rest in
// More. Tabs below it hold tables, SQL editors, a connection's databases, a
// database's tables, diagrams, users, backups and the SQL history; with no
// tab open, the part's home: recent tables and its connections. Changes
// anywhere show at once (`db.changed` from RAST for This server, the
// account's own event stream for My databases), and the open tabs are kept
// with the window.

import type { AppContext, AppInstance } from "../../core/app";
import { h } from "../../core/dom";
import { formatBytes, formatCount, formatDateTime } from "../../core/format";
import { confirmDialog, contextMenu, modal, promptDialog, type ContextMenuItem } from "../../core/ui";
import { API, dbApi, MINE, SHARED, type ColumnFilter, type Connection, type DatabaseInfo, type DbApi, type HistoryEntry, type MyPostgresStatus, type NewColumn, type SharedDbGrant, type TableInfo, type TableStructure } from "./api";
import { backupsView } from "./backups-view";
import { chevron, downloadUrl, ENGINES, engineBadge, errorText, field, icon as iconEl, input, kindDot } from "./common";
import { connectionDialog } from "./connection-form";
import { erdView } from "./erd-view";
import { importData } from "./import-dialog";
import { jumpMatches, type JumpEntry } from "./jump";
import { emptyBuilderState } from "./query-builder";
import { queryBuilderView } from "./query-builder-view";
import { schemaDiffView } from "./schema-diff-view";
import { sessionsView } from "./sessions-view";
import { forgetMaps, sqlEditor, type SqlEditor } from "./sql-editor";
import { generateDeleteSql, generateInsertSql, generateSelectSql, generateUpdateSql, tableRef } from "./table-sql";
import { tableView, type TableSubTab, type TableView } from "./table-view";
import { usersView } from "./users-view";
import { loadSavedQueries, persistSavedQueries, type SavedQuery } from "./workbench-utils";
import type { DbDeepLink } from "./web-app-tab";

type PlaceId = "mine" | "shared" | "server";
type TabKind = "sql" | "builder" | "table" | "erd" | "server" | "database" | "users" | "sessions" | "diff" | "backups" | "history";

const PLACE_LABEL: Record<PlaceId, string> = { mine: "My databases", shared: "Shared with me", server: "This server" };

/** What a tab is about: kept with the window. */
interface TabSpec {
  place: PlaceId;
  kind: TabKind;
  connId: string;
  database: string;
  schema: string;
  table: string;
  tableKind: string;
  text: string;
}

interface Tab extends TabSpec {
  key: string;
  el: HTMLElement | null;
  refresh: (() => Promise<void>) | null;
  editor: SqlEditor | null;
  tableView: TableView | null;
  backUp: (() => void) | null;
  refreshRestores?: () => Promise<void>;
  destroy: (() => void) | null;
}

/** A table opened lately, for the home page and "Go to a table". */
interface Recent {
  place: PlaceId;
  connId: string;
  database: string;
  schema: string;
  table: string;
  kind: string;
  at: number;
}

interface SavedState {
  tabs: TabSpec[];
  active: number;
  open: string[];
  place?: PlaceId;
  tree?: boolean;
  recent?: Recent[];
  split?: { secondary: number; ratio: number };
}

/** The account's own MySQL server (RAST's MySQL app), as RAST tells it. */
interface MyMysql {
  installed: boolean;
  allowed: boolean;
  on: boolean;
}

interface Place {
  id: PlaceId;
  api: DbApi;
  connections: Connection[];
  dbs: Map<string, DatabaseInfo[] | string>;
  tables: Map<string, TableInfo[] | string>;
  structures: Map<string, TableStructure | string>;
  /** `starting` until its server answers; `failed` with `message`. */
  status: "starting" | "ready" | "failed";
  message: string;
}

const MAX_SAVED_TEXT = 200_000;
const MAX_TREE_TABLES = 400;
const MAX_RECENT = 10;
/** Databases "Go to a table" reads the tables of, per part. */
const MAX_JUMP_DATABASES = 40;
const UI_VERSION = "0.5.0";

export function mountDb(ctx: AppContext): AppInstance {
  let disposed = false;
  const places = new Map<PlaceId, Place>();
  const makePlace = (id: PlaceId): Place => ({
    id,
    api: dbApi(ctx.api, id === "mine" ? MINE : id === "shared" ? SHARED : API),
    connections: [],
    dbs: new Map(),
    tables: new Map(),
    structures: new Map(),
    status: "starting",
    message: "",
  });
  places.set("mine", makePlace("mine"));
  places.set("shared", makePlace("shared"));
  let admin = false;
  let current: PlaceId = "mine";
  let myMysql: MyMysql | null = null;
  let myPostgres: MyPostgresStatus | null = null;
  const open = new Set<string>();
  const tabs: Tab[] = [];
  let recent: Recent[] = [];
  let active = "";
  let split: { secondary: string; ratio: number; focus: "primary" | "secondary" } | null = null;
  let filter = "";
  let tabSeq = 0;
  let loaded = false;
  let treeShown = true;
  let savedQueries: SavedQuery[] = loadSavedQueries();
  let savedOpen = true;

  ctx.root.classList.add("rdb");
  ctx.root.tabIndex = -1;

  // --- Layout
  const placeSwitch = h("div", { class: "rdb-places", role: "tablist", ariaLabel: "Databases" });
  const jumpBox = h("input", { class: "rdb-jump-input", type: "search", placeholder: "Go to a table", ariaLabel: "Go to a table", autocomplete: "off", spellcheck: false });
  jumpBox.setAttribute("role", "combobox");
  jumpBox.setAttribute("aria-expanded", "false");
  jumpBox.setAttribute("aria-controls", "rdb-jump-list");
  const jumpList = h("div", { class: "rdb-jump-list", id: "rdb-jump-list", role: "listbox", hidden: true });
  const jump = h("div", { class: "rdb-jump" }, h("span", { class: "rdb-jump-icon", ariaHidden: true }, iconEl("search", 15)), jumpBox, h("kbd", { class: "rdb-jump-key" }, "Ctrl K"), jumpList);
  const sqlButton = h("button", { class: "btn btn-sm btn-primary", type: "button", title: "New SQL editor (Ctrl+])", onClick: () => newEditor() }, iconEl("terminal", 13), "New SQL");
  const moreButton = h("button", { class: "btn btn-sm btn-ghost rdb-bar-icon", type: "button", title: "More", ariaLabel: "More", onClick: () => moreMenu() }, iconEl("more", 16));
  const bar = h("header", { class: "rdb-bar" }, h("div", { class: "rdb-bar-start" }, placeSwitch), jump, h("div", { class: "rdb-bar-end" }, sqlButton, moreButton));

  const filterBox = h("input", { class: "input rdb-filter", type: "search", placeholder: "Filter tables & connections…", ariaLabel: "Filter connections and tables" });
  const filterWrap = h("label", { class: "rdb-side-search" }, iconEl("search", 13), filterBox);
  const sideHeader = h(
    "div",
    { class: "rdb-side-head" },
    h("span", { class: "rdb-side-title" }, "Explorer"),
    h("span", { class: "rdb-grow" }),
    h("button", { class: "btn btn-sm btn-ghost rdb-icon-button", type: "button", title: "New connection", ariaLabel: "New connection", onClick: () => newConnection(current) }, iconEl("plus", 14)),
    h("button", { class: "btn btn-sm btn-ghost rdb-icon-button", type: "button", title: "Refresh connections", ariaLabel: "Refresh connections", onClick: () => void resync(current) }, iconEl("refresh", 13)),
    h(
      "button",
      {
        class: "btn btn-sm btn-ghost rdb-icon-button",
        type: "button",
        title: "Collapse all",
        ariaLabel: "Collapse all",
        onClick: () => {
          open.clear();
          renderTree();
          saveSoon();
        },
      },
      iconEl("minimize", 13),
    ),
  );
  const tree = h("div", { class: "rdb-tree", role: "tree" });
  const savedQueriesEl = h("div", { class: "rdb-saved-queries" });
  const side = h("aside", { class: "rdb-side", ariaLabel: "Connections" }, sideHeader, filterWrap, tree, savedQueriesEl);
  const splitter = h("div", { class: "rdb-splitter", role: "separator", ariaLabel: "Resize the tree" });
  const tabBar = h("div", { class: "rdb-tabs", role: "tablist" });
  const addTabBtn = h("button", { class: "rdb-tab-add", type: "button", title: "New SQL editor (Ctrl+])", ariaLabel: "New SQL editor", onClick: () => newEditor() }, iconEl("plus", 14));
  const splitTabBtn = h("button", { class: "rdb-tab-add rdb-tab-split", type: "button", title: "Toggle split view (Ctrl+\\)", ariaLabel: "Toggle split view", onClick: () => toggleSplit() }, iconEl("pane", 14));
  const tabRow = h("div", { class: "rdb-tab-row" }, tabBar, addTabBtn, splitTabBtn);
  const body = h("div", { class: "rdb-body" });
  const main = h("section", { class: "rdb-main" }, tabRow, body);
  const railExplorer = h("button", { class: "rdb-rail-btn is-on", type: "button", title: "Explorer (Ctrl+B)", ariaLabel: "Toggle Explorer", onClick: () => showTree(!treeShown) }, iconEl("layers", 17));
  const railSql = h("button", { class: "rdb-rail-btn", type: "button", title: "New SQL editor (Ctrl+])", ariaLabel: "New SQL editor", onClick: () => newEditor() }, iconEl("terminal", 17));
  const railBuilder = h("button", { class: "rdb-rail-btn", type: "button", title: "Visual Query Builder", ariaLabel: "Visual Query Builder", onClick: () => newQueryBuilder() }, iconEl("filter", 17));
  const railSearch = h(
    "button",
    {
      class: "rdb-rail-btn",
      type: "button",
      title: "Go to a table (Ctrl+K)",
      ariaLabel: "Go to a table",
      onClick: () => {
        jumpBox.focus();
        jumpBox.select();
        openJump();
      },
    },
    iconEl("search", 17),
  );
  const railHistory = h("button", { class: "rdb-rail-btn", type: "button", title: "SQL history", ariaLabel: "SQL history", onClick: () => openTab({ place: current, kind: "history" }) }, iconEl("clock", 17));
  const railDiff = h("button", { class: "rdb-rail-btn", type: "button", title: "Schema Diff & Migration", ariaLabel: "Schema Diff", onClick: () => openSchemaDiff() }, iconEl("properties", 17));
  const railBackups = h("button", { class: "rdb-rail-btn", type: "button", title: "Backups", ariaLabel: "Backups", onClick: () => openTab({ place: current, kind: "backups" }) }, iconEl("backup", 17));
  const railAddConn = h("button", { class: "rdb-rail-btn", type: "button", title: "New connection", ariaLabel: "New connection", onClick: () => newConnection(current) }, iconEl("plus", 17));
  const rail = h("nav", { class: "rdb-rail", ariaLabel: "Workbench navigation" }, railExplorer, railSql, railBuilder, railSearch, railDiff, railHistory, railBackups, h("span", { class: "rdb-grow" }), railAddConn);
  const frame = h("div", { class: "rdb-frame tree-shown" }, rail, side, splitter, main);
  const statusContext = h("span", { class: "rdb-statusbar-ctx" }, PLACE_LABEL[current]);
  const statusSplit = h("span", { class: "rdb-tag rdb-statusbar-split", hidden: true }, "Split view");
  const versionTag = h(
    "button",
    {
      class: "rdb-version-tag",
      type: "button",
      title: `RAST DB Studio v${UI_VERSION}`,
      onClick: () => {
        if (versionTag.dataset.action === "reload") {
          window.location.reload();
        } else if (versionTag.dataset.action === "update") {
          ctx.openApp("packages", { packageId: "rast-db" });
        }
      },
    },
    h("span", { class: "rdb-version-dot", ariaHidden: true }),
    `v${UI_VERSION}`,
  );
  const statusBar = h("footer", { class: "rdb-statusbar", ariaLabel: "Workbench status" }, statusContext, statusSplit, h("span", { class: "rdb-grow" }), versionTag);
  railExplorer.setAttribute("aria-pressed", "true");
  ctx.root.append(bar, frame, statusBar);

  function updateStatusBar(): void {
    const t = tabs.find((x) => x.key === active);
    if (t) {
      const c = conn(t.place, t.connId);
      const parts = [PLACE_LABEL[t.place]];
      if (c) parts.push(c.name);
      if (t.database && c?.engine !== "sqlite") parts.push(t.database);
      if (t.table) parts.push(t.table);
      statusContext.textContent = parts.join(" · ");
    } else {
      statusContext.textContent = `${PLACE_LABEL[current]} · Home`;
    }
    statusSplit.hidden = !split;
  }

  function compareVer(a: string, b: string): number {
    const parse = (v: string): [number[], boolean] => {
      const [core = "", pre = ""] = v.replace(/^v/i, "").split("-", 2);
      return [core.split(".").map((n) => Number.parseInt(n, 10) || 0), pre.length > 0];
    };
    const [an, aPre] = parse(a);
    const [bn, bPre] = parse(b);
    const len = Math.max(an.length, bn.length);
    for (let i = 0; i < len; i += 1) {
      const diff = (an[i] ?? 0) - (bn[i] ?? 0);
      if (diff !== 0) return diff;
    }
    if (aPre !== bPre) return aPre ? -1 : 1;
    return 0;
  }

  let detectedServerVer = "";
  let detectedCatalogUpdate = "";

  function renderVersionTag(): void {
    const mismatch = Boolean(detectedServerVer && detectedServerVer !== UI_VERSION);
    const hasUpdate = Boolean(detectedCatalogUpdate && compareVer(detectedCatalogUpdate, UI_VERSION) > 0);
    versionTag.classList.toggle("is-mismatch", mismatch);
    versionTag.classList.toggle("is-update", !mismatch && hasUpdate);
    if (mismatch) {
      versionTag.dataset.action = "reload";
      versionTag.replaceChildren(
        h("span", { class: "rdb-version-dot", ariaHidden: true }),
        `UI v${UI_VERSION} · Server v${detectedServerVer} · Reload`,
      );
      versionTag.title = `UI v${UI_VERSION} differs from backend v${detectedServerVer} — click to reload`;
    } else if (hasUpdate) {
      versionTag.dataset.action = "update";
      versionTag.replaceChildren(
        h("span", { class: "rdb-version-dot", ariaHidden: true }),
        `v${UI_VERSION} · Update v${detectedCatalogUpdate}`,
      );
      versionTag.title = `Newer RAST DB Studio v${detectedCatalogUpdate} available in App Center — click to update`;
    } else {
      versionTag.dataset.action = "";
      versionTag.replaceChildren(h("span", { class: "rdb-version-dot", ariaHidden: true }), `v${UI_VERSION}`);
      versionTag.title = `RAST DB Studio v${UI_VERSION} (up to date)`;
    }
  }

  function checkServerVersion(p: PlaceId): void {
    void at(p)
      .api.version()
      .then((serverVer) => {
        if (disposed || !serverVer) return;
        detectedServerVer = serverVer;
        renderVersionTag();
      })
      .catch(() => {
        // Older backend without /version keeps showing UI version.
      });
    if (admin) {
      void ctx.api
        .get<{ packages?: Array<{ id?: string; latest?: { version?: string } | null; updates?: Array<{ to?: string }> }> }>("/api/packages")
        .then((res) => {
          if (disposed) return;
          const pkg = res.packages?.find((x) => x.id === "rast-db");
          const candidate = pkg?.updates?.[0]?.to ?? pkg?.latest?.version ?? "";
          if (candidate && compareVer(candidate, UI_VERSION) > 0) {
            detectedCatalogUpdate = candidate;
            renderVersionTag();
          }
        })
        .catch(() => {
          // App Center unavailable or non-admin.
        });
    }
  }

  function addSavedQuery(name: string, sql: string, connId: string, database: string): void {
    const item: SavedQuery = {
      id: `sq-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      name,
      sql,
      connId,
      database,
      updatedAt: Date.now(),
    };
    savedQueries = [item, ...savedQueries.filter((q) => q.name !== name)].slice(0, 100);
    persistSavedQueries(savedQueries);
    renderSavedQueries();
  }

  function renderSavedQueries(): void {
    const twisty = h("span", { class: `rdb-twisty${savedOpen ? " open" : ""}` }, chevron(11));
    const head = h(
      "div",
      {
        class: "rdb-saved-head",
        onClick: () => {
          savedOpen = !savedOpen;
          renderSavedQueries();
        },
      },
      twisty,
      h("span", { class: "rdb-side-title" }, "Saved queries"),
      h("span", { class: "rdb-tag" }, formatCount(savedQueries.length)),
    );
    if (!savedOpen) {
      savedQueriesEl.replaceChildren(head);
      return;
    }
    const items = savedQueries.length
      ? savedQueries.map((q) => {
          const row = h(
            "div",
            {
              class: "rdb-node rdb-saved-item",
              title: q.sql.slice(0, 200),
              onClick: () => {
                const targetConn = conn(current, q.connId) ? q.connId : undefined;
                newEditor(current, targetConn, targetConn ? q.database : undefined, q.sql);
              },
            },
            iconEl("terminal", 12),
            h("span", { class: "rdb-node-label" }, q.name),
          );
          row.addEventListener("contextmenu", (ev) => {
            ev.preventDefault();
            contextMenu(ev.clientX, ev.clientY, [
              { label: "Open in SQL editor", icon: "terminal", onClick: () => newEditor(current, conn(current, q.connId) ? q.connId : undefined, q.database, q.sql) },
              { label: "Copy SQL", icon: "copy", onClick: () => void navigator.clipboard?.writeText(q.sql).then(() => ctx.toast.success("Copied")) },
              "separator",
              {
                label: "Rename…",
                icon: "rename",
                onClick: async () => {
                  const nextName = await promptDialog({ title: "Rename saved query", label: "Name", value: q.name, confirmLabel: "Rename", within: ctx.root });
                  if (!nextName?.trim()) return;
                  savedQueries = savedQueries.map((x) => (x.id === q.id ? { ...x, name: nextName.trim() } : x));
                  persistSavedQueries(savedQueries);
                  renderSavedQueries();
                },
              },
              {
                label: "Delete",
                icon: "trash",
                danger: true,
                onClick: () => {
                  savedQueries = savedQueries.filter((x) => x.id !== q.id);
                  persistSavedQueries(savedQueries);
                  renderSavedQueries();
                },
              },
            ]);
          });
          return row;
        })
      : [h("div", { class: "rdb-saved-empty" }, "Click Save in a SQL editor to bookmark queries here.")];
    savedQueriesEl.replaceChildren(head, h("div", { class: "rdb-saved-list" }, ...items));
  }
  renderSavedQueries();

  // The tree's width follows the splitter.
  splitter.addEventListener("pointerdown", (event) => {
    splitter.setPointerCapture(event.pointerId);
    const startX = event.clientX;
    const startW = side.getBoundingClientRect().width;
    const move = (e: PointerEvent): void => {
      side.style.width = `${Math.min(520, Math.max(200, startW + e.clientX - startX))}px`;
    };
    const up = (): void => {
      splitter.removeEventListener("pointermove", move);
      splitter.removeEventListener("pointerup", up);
    };
    splitter.addEventListener("pointermove", move);
    splitter.addEventListener("pointerup", up);
  });

  let filterTimer = 0;
  filterBox.addEventListener("input", () => {
    window.clearTimeout(filterTimer);
    filterTimer = window.setTimeout(() => {
      filter = filterBox.value.trim().toLowerCase();
      renderTree();
    }, 150);
  });

  ctx.root.addEventListener("keydown", (event) => {
    const mod = event.ctrlKey || event.metaKey;
    if (mod && event.key === "]") {
      event.preventDefault();
      newEditor();
    } else if (mod && (event.key === "k" || event.key === "K")) {
      event.preventDefault();
      jumpBox.focus();
      jumpBox.select();
      openJump();
    } else if (mod && (event.key === "b" || event.key === "B") && !(event.target instanceof HTMLTextAreaElement)) {
      event.preventDefault();
      showTree(!treeShown);
    } else if (mod && event.key === "\\") {
      event.preventDefault();
      toggleSplit();
    } else if (mod && split && (event.key === "1" || event.key === "2")) {
      event.preventDefault();
      split.focus = event.key === "1" ? "primary" : "secondary";
      renderBody();
      renderTabs();
    }
  });

  // --- Helpers
  const at = (id: PlaceId): Place => places.get(id) ?? (places.get("mine") as Place);
  const here = (): Place => at(current);
  const conn = (p: PlaceId, id: string): Connection | undefined => at(p).connections.find((c) => c.id === id);
  const tkey = (id: string, db: string): string => `${id}\u0000${db}`;
  const skeyOf = (id: string, db: string, schema: string, table: string): string => `${id}\u0000${db}\u0000${schema}\u0000${table}`;
  const okey = (p: PlaceId, rest: string): string => `${p}|${rest}`;
  const sleep = (ms: number): Promise<void> => new Promise((r) => window.setTimeout(r, ms));
  const databaseNames = async (p: PlaceId, c: Connection): Promise<string[]> => {
    if (c.engine === "sqlite") return ["main"];
    const place = at(p);
    let list = place.dbs.get(c.id);
    if (!Array.isArray(list)) {
      await loadDatabases(p, c.id);
      list = place.dbs.get(c.id);
    }
    if (!Array.isArray(list)) throw new Error(typeof list === "string" ? list : "The list of databases is on its way; try again in a moment");
    return list.map((d) => d.name);
  };
  /** Where a new editor or backup starts: the active tab's place, else the part's first connection. */
  const spot = (): { place: PlaceId; connId: string; database: string } => {
    const t = tabs.find((x) => x.key === active);
    if (t && t.connId) return { place: t.place, connId: t.connId, database: t.database };
    const first = here().connections[0];
    return { place: current, connId: first?.id ?? "", database: first?.database ?? "" };
  };

  // --- Parts
  function renderPlaces(): void {
    const hasShared = (places.get("shared")?.connections.length ?? 0) > 0;
    const ids: PlaceId[] = [
      "mine",
      ...(hasShared ? (["shared"] as PlaceId[]) : []),
      ...(admin ? (["server"] as PlaceId[]) : []),
    ];
    placeSwitch.hidden = ids.length < 2;
    placeSwitch.replaceChildren(...ids.map((id) => {
      const on = id === current;
      const b = h("button", { class: `rdb-place${on ? " is-active" : ""}`, type: "button", role: "tab", ariaSelected: on, tabIndex: on ? 0 : -1, onClick: () => choosePlace(id) }, PLACE_LABEL[id]);
      b.addEventListener("keydown", (e) => {
        if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
        e.preventDefault();
        const next = ids[(ids.indexOf(id) + 1) % ids.length] as PlaceId;
        choosePlace(next);
        (placeSwitch.querySelector(".is-active") as HTMLElement | null)?.focus();
      });
      return b;
    }));
  }

  /** The tab each part showed last, to go back to it. */
  const lastTab = new Map<PlaceId, string>();

  function choosePlace(id: PlaceId): void {
    if (!places.has(id) || id === current) return;
    current = id;
    renderPlaces();
    const back = tabs.find((t) => t.key === lastTab.get(id) && t.place === id);
    active = "";
    activate(back?.key ?? "");
  }

  // --- Loading
  async function loadConnections(p: PlaceId): Promise<void> {
    const place = at(p);
    try {
      place.connections = await place.api.connections();
    } catch (error) {
      if (p === current) tree.replaceChildren(h("pre", { class: "rdb-error-box" }, errorText(error)));
      return;
    }
    for (const id of [...place.dbs.keys()]) if (!conn(p, id)) place.dbs.delete(id);
    renderTree();
    renderTabs();
    if (!active) showHome();
  }

  async function loadDatabases(p: PlaceId, id: string): Promise<void> {
    const place = at(p);
    const c = conn(p, id);
    if (!c) return;
    if (c.engine === "sqlite") {
      place.dbs.set(id, [{ name: "main", sizeBytes: null, protected: false }]);
      return;
    }
    try {
      place.dbs.set(id, await place.api.databases(id));
    } catch (error) {
      place.dbs.set(id, errorText(error));
    }
  }

  async function loadTables(p: PlaceId, id: string, db: string): Promise<void> {
    const place = at(p);
    try {
      place.tables.set(tkey(id, db), await place.api.tables(id, db));
    } catch (error) {
      place.tables.set(tkey(id, db), errorText(error));
    }
  }

  async function loadTableStructure(p: PlaceId, id: string, db: string, schema: string, table: string): Promise<TableStructure | null> {
    const place = at(p);
    const key = skeyOf(id, db, schema, table);
    try {
      const st = await place.api.structure(id, db, schema, table);
      place.structures.set(key, st);
      return st;
    } catch (error) {
      place.structures.set(key, errorText(error));
      return null;
    }
  }

  /** This server's own MySQL and PostgreSQL, or the account's own MySQL. */
  async function localServers(p: PlaceId, silent: boolean): Promise<void> {
    const place = at(p);
    try {
      const answer = await place.api.autoconnect();
      place.connections = answer.items;
      if (!silent) ctx.toast.success(answer.added ? `Added ${answer.added} of this server's databases` : "This server's databases are in the list");
      for (const c of place.connections.filter((x) => x.local)) open.add(okey(p, `c:${c.id}`));
      await Promise.all(place.connections.filter((x) => x.local).map((c) => loadDatabases(p, c.id)));
      renderTree();
      if (!active) showHome();
    } catch (error) {
      if (!silent) ctx.toast.error(errorText(error));
    }
  }

  /** The account's own part: RAST starts it for this account, and says when it runs. */
  async function startMine(): Promise<boolean> {
    const mine = at("mine");
    for (let i = 0; i < 80 && !disposed; i++) {
      try {
        const answer = await ctx.api.post<{ state: string; message?: string }>("/api/dbstudio/start", {});
        if (answer.state === "running") {
          mine.status = "ready";
          mine.message = "";
          return true;
        }
        mine.message = answer.message ?? "";
      } catch (error) {
        mine.status = "failed";
        mine.message = errorText(error);
        if (!active && current === "mine") showHome();
        return false;
      }
      if (!active && current === "mine") showHome();
      await sleep(3000);
    }
    return false;
  }

  async function readMyMysql(): Promise<void> {
    try {
      const status = await ctx.api.get<{ mysql: MyMysql }>("/api/dbstudio/status");
      myMysql = status.mysql;
    } catch {
      myMysql = null;
    }
  }

  async function startMyMysql(button: HTMLButtonElement | null): Promise<void> {
    if (button) button.disabled = true;
    try {
      for (let i = 0; i < 60 && !disposed; i++) {
        const answer = await ctx.api.post<{ state: string; message?: string }>("/api/mysql/start", {});
        if (answer.state === "running") break;
        if (button) button.textContent = "Starting…";
        await sleep(3000);
      }
      await readMyMysql();
      await localServers("mine", true);
      showHome();
    } catch (error) {
      ctx.toast.error(errorText(error));
      if (button) button.disabled = false;
    }
  }

  async function readMyPostgres(): Promise<void> {
    try {
      myPostgres = await at("mine").api.myPostgresStatus();
    } catch {
      myPostgres = null;
    }
  }

  async function startMyPostgres(button: HTMLButtonElement | null): Promise<void> {
    if (button) {
      button.disabled = true;
      button.textContent = "Starting…";
    }
    try {
      await at("mine").api.startMyPostgres();
      await readMyPostgres();
      await localServers("mine", true);
      ctx.toast.success("My PostgreSQL started");
      showHome();
    } catch (error) {
      ctx.toast.error(errorText(error));
      if (button) {
        button.disabled = false;
        button.textContent = "Start";
      }
    }
  }

  async function stopMyPostgres(): Promise<void> {
    try {
      await at("mine").api.stopMyPostgres();
      await readMyPostgres();
      ctx.toast.success("My PostgreSQL stopped");
      if (!active && current === "mine") showHome();
    } catch (error) {
      ctx.toast.error(errorText(error));
    }
  }

  function openShareDialog(c: Connection, db: string): void {
    const userInput = input({ placeholder: "RAST username (e.g. alice)" });
    const accessPick = h(
      "select",
      { class: "input" },
      h("option", { value: "read" }, "Read-only (browse & SELECT)"),
      h("option", { value: "write" }, "Read & Write (edit rows & run writes)"),
    );
    const listEl = h("div", { class: "rdb-rows" }, h("div", { class: "rdb-muted" }, "Loading grants…"));
    const statusEl = h("div", { class: "rdb-test-status" });

    const loadGrants = async (): Promise<void> => {
      try {
        const all: SharedDbGrant[] = await at("server").api.shares();
        const mine = all.filter((g) => g.connectionId === c.id && g.database === db);
        if (mine.length === 0) {
          listEl.replaceChildren(h("div", { class: "rdb-muted" }, "Not shared with any account yet."));
          return;
        }
        listEl.replaceChildren(
          ...mine.map((g) =>
            row({
              icon: "user",
              name: g.username,
              detail: `${g.access === "write" ? "Read & Write" : "Read-only"} · shared by ${g.grantedBy || "admin"}`,
              end: h(
                "button",
                {
                  class: "btn btn-sm btn-ghost rdb-bad",
                  type: "button",
                  onClick: async () => {
                    try {
                      await at("server").api.deleteShare(g.id);
                      ctx.toast.success(`Revoked ${g.username}'s access to ${db}`);
                      void loadGrants();
                    } catch (err) {
                      ctx.toast.error(errorText(err));
                    }
                  },
                },
                "Revoke",
              ),
            }),
          ),
        );
      } catch (err) {
        listEl.replaceChildren(h("pre", { class: "rdb-error-box" }, errorText(err)));
      }
    };

    modal({
      title: `Share ${db} (${c.name})`,
      within: ctx.root,
      body: h(
        "div",
        { class: "rdb-form" },
        h("p", { class: "rdb-muted" }, "Grant a non-admin RAST account isolated access to this database under their “Shared with me” tab."),
        h("div", { class: "rdb-form-grid" }, field("RAST username", userInput), field("Access", accessPick)),
        statusEl,
        h("h4", {}, "Current access"),
        listEl,
      ),
      actions: [
        { label: "Close", variant: "ghost", onClick: (close) => close() },
        {
          label: "Grant access",
          variant: "primary",
          keepOpen: true,
          onClick: async () => {
            const u = userInput.value.trim();
            if (!u) {
              statusEl.className = "rdb-test-status bad";
              statusEl.textContent = "Enter a RAST username";
              return;
            }
            try {
              await at("server").api.createShare(c.id, db, u, accessPick.value as "read" | "write");
              userInput.value = "";
              statusEl.className = "rdb-test-status";
              statusEl.textContent = `Shared ${db} with ${u}`;
              void loadGrants();
              void bootShared();
            } catch (err) {
              statusEl.className = "rdb-test-status bad";
              statusEl.textContent = errorText(err);
            }
          },
        },
      ],
    });
    void loadGrants();
  }

  // --- Live changes
  let mineEvents: EventSource | null = null;
  let mineRetry = 0;
  function listenMine(): void {
    mineEvents?.close();
    const source = new EventSource(`${MINE}/events`);
    mineEvents = source;
    let opened = false;
    source.onopen = () => {
      if (opened) return;
      opened = true;
      if (mineRetry > 0) resync("mine");
      mineRetry = 0;
    };
    source.onmessage = (event) => {
      try {
        const what = (JSON.parse(event.data) as { what?: unknown }).what;
        if (typeof what === "string") changed("mine", what);
      } catch {
        // A line it did not mean for this window.
      }
    };
    source.onerror = () => {
      if (disposed || source.readyState !== EventSource.CLOSED) return;
      // Stopped (RAST restarted, the window was away): start it again.
      mineEvents = null;
      mineRetry += 1;
      window.setTimeout(() => {
        if (disposed) return;
        void startMine().then((ok) => {
          if (ok) listenMine();
        });
      }, Math.min(30_000, 2000 * mineRetry));
    };
  }

  const pending = new Map<PlaceId, Set<string>>();
  let flushTimer = 0;
  function changed(p: PlaceId, what: string): void {
    if (!pending.has(p)) pending.set(p, new Set());
    pending.get(p)?.add(what);
    window.clearTimeout(flushTimer);
    flushTimer = window.setTimeout(() => void flush(), 250);
  }

  async function flush(): Promise<void> {
    const all = [...pending.entries()];
    pending.clear();
    for (const [p, set] of all) {
      const place = at(p);
      for (const w of set) {
        if (w === "*") {
          resync(p);
          continue;
        }
        const [kind, id = "", db = "", table = ""] = w.split(":");
        const mine = (t: Tab): boolean => t.place === p;
        if (kind === "connections") await loadConnections(p);
        else if (kind === "databases") {
          if (place.dbs.has(id)) await loadDatabases(p, id);
          for (const t of tabs.filter((x) => mine(x) && x.kind === "server" && x.connId === id)) void t.refresh?.();
        } else if (kind === "tables") {
          forgetMaps(`${id}:${db}`);
          const prefix = `${id}\u0000${db}\u0000`;
          for (const k of [...place.structures.keys()]) if (k.startsWith(prefix)) place.structures.delete(k);
          if (place.tables.has(tkey(id, db))) await loadTables(p, id, db);
          // Tables, or the rows in them, changed (a SQL run that writes says so too).
          for (const t of tabs.filter((x) => mine(x) && (x.kind === "erd" || x.kind === "database" || x.kind === "table") && x.connId === id && x.database === db)) void t.refresh?.();
        } else if (kind === "rows") {
          for (const t of tabs.filter((x) => mine(x) && x.kind === "table" && x.connId === id && x.database === db && x.table === table)) void t.refresh?.();
        } else if (kind === "users") {
          for (const t of tabs.filter((x) => mine(x) && x.kind === "users" && x.connId === id)) void t.refresh?.();
        } else if (kind === "backups") {
          for (const t of tabs.filter((x) => mine(x) && x.kind === "backups")) void t.refresh?.();
        } else if (kind === "restores") {
          for (const t of tabs.filter((x) => mine(x) && x.kind === "backups")) void t.refreshRestores?.();
        } else if (kind === "history") {
          for (const t of tabs.filter((x) => mine(x) && x.kind === "history")) void t.refresh?.();
        }
      }
    }
    renderTree();
    if (!active) showHome();
  }

  function resync(p: PlaceId): void {
    void loadConnections(p).then(() => {
      const place = at(p);
      for (const id of [...place.dbs.keys()]) void loadDatabases(p, id).then(renderTree);
      for (const t of tabs) if (t.place === p && t.kind !== "table") void t.refresh?.();
    });
  }

  // --- Tree
  function node(depth: number, label: Node | string, options: {
    key?: string;
    icon?: string;
    extra?: Node | null;
    title?: string;
    onClick?: () => void;
    onDblClick?: () => void;
    onToggle?: (isNowOpen: boolean) => void;
    menu?: () => Array<ContextMenuItem | "separator">;
    active?: boolean;
  }): HTMLElement {
    const expandable = options.key !== undefined;
    const isOpen = expandable && open.has(options.key as string);
    const twisty = h(
      "span",
      {
        class: `rdb-twisty${expandable ? "" : " leaf"}${isOpen ? " open" : ""}`,
        ariaHidden: true,
        title: expandable ? (isOpen ? "Collapse" : "Expand") : "",
      },
      expandable ? chevron(12) : "",
    );
    const row = h("div", {
      class: `rdb-node${options.active ? " active" : ""}`,
      role: "treeitem",
      tabIndex: 0,
      title: options.title ?? "",
      style: `padding-left:${6 + depth * 14}px`,
    }, twisty, ...(options.icon ? [iconEl(options.icon)] : []), h("span", { class: "rdb-node-label" }, label), options.extra ?? "");
    if (expandable) row.setAttribute("aria-expanded", String(isOpen));
    const toggle = (): void => {
      if (!expandable) return;
      const key = options.key as string;
      toggleOpen(key);
      options.onToggle?.(open.has(key));
    };
    row.addEventListener("click", () => {
      if (options.onClick) options.onClick();
      else toggle();
    });
    twisty.addEventListener("click", (event) => {
      event.stopPropagation();
      toggle();
    });
    if (options.onDblClick) row.addEventListener("dblclick", options.onDblClick);
    row.addEventListener("keydown", (event) => {
      if (event.key === "Enter") (options.onClick ?? options.onDblClick ?? toggle)();
      else if (event.key === "ArrowRight" && expandable && !isOpen) toggle();
      else if (event.key === "ArrowLeft" && expandable && isOpen) toggle();
      else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const rows = [...tree.querySelectorAll<HTMLElement>(".rdb-node")];
        const i = rows.indexOf(row);
        rows[i + (event.key === "ArrowDown" ? 1 : -1)]?.focus();
      } else if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
        event.preventDefault();
        const rect = row.getBoundingClientRect();
        if (options.menu) contextMenu(rect.left + 24, rect.bottom, options.menu());
      }
    });
    if (options.menu) {
      row.addEventListener("contextmenu", (event) => {
        event.preventDefault();
        contextMenu(event.clientX, event.clientY, (options.menu as () => Array<ContextMenuItem | "separator">)());
      });
    }
    return row;
  }

  function matches(text: string): boolean {
    return !filter || text.toLowerCase().includes(filter);
  }

  function showTree(on: boolean): void {
    treeShown = on;
    frame.classList.toggle("tree-shown", on);
    railExplorer.classList.toggle("is-on", on);
    railExplorer.setAttribute("aria-pressed", String(on));
    if (on) renderTree();
    saveSoon();
  }

  function renderTree(): void {
    if (disposed || !treeShown) return;
    const p = current;
    const place = here();
    const rows: HTMLElement[] = [];
    if (place.status !== "ready" && place.connections.length === 0) {
      tree.replaceChildren(h("div", { class: "rdb-tree-empty" }, place.status === "failed" ? place.message : "Starting…"));
      return;
    }
    if (place.connections.length === 0) {
      tree.replaceChildren(h("div", { class: "rdb-tree-note" }, "Connections show here."));
      return;
    }
    const folders = new Map<string, Connection[]>();
    for (const c of place.connections) {
      const f = c.folder || "";
      if (!folders.has(f)) folders.set(f, []);
      folders.get(f)?.push(c);
    }
    const names = [...folders.keys()].sort((a, b) => (a === "" ? -1 : b === "" ? 1 : a.localeCompare(b)));
    for (const f of names) {
      let depth = 0;
      if (f) {
        const fkey = okey(p, `f:${f}`);
        if (!open.has(fkey) && !filter && !open.has(okey(p, `f-closed:${f}`))) open.add(fkey);
        rows.push(node(0, f, { key: fkey, icon: "folder" }));
        if (!open.has(fkey) && !filter) continue;
        depth = 1;
      }
      for (const c of folders.get(f) ?? []) connectionRows(p, c, depth, rows);
    }
    tree.replaceChildren(...rows);
  }

  function connectionRows(p: PlaceId, c: Connection, depth: number, rows: HTMLElement[]): void {
    const place = at(p);
    const ckey = okey(p, `c:${c.id}`);
    const list = place.dbs.get(c.id);
    const childMatch = filter && Array.isArray(list) && list.some((d) => matches(d.name) || (tablesOf(p, c.id, d.name) ?? []).some((t) => matches(t.name)));
    if (!matches(c.name) && !childMatch) return;
    const label = h("span", { class: "rdb-conn-label" }, engineBadge(c.engine), h("span", { class: "rdb-ellipsis" }, c.name), kindDot(c), c.readOnly ? h("span", { class: "rdb-tag" }, "read-only") : "");
    const connActive = tabs.some((x) =>
      x.key === active &&
      x.place === p &&
      x.connId === c.id &&
      (c.engine === "sqlite" ? x.kind === "database" && x.database === "main" : x.kind === "server"),
    );
    rows.push(node(depth, label, {
      key: ckey,
      title: describe(c),
      active: connActive,
      onClick: () => openTab(c.engine === "sqlite" ? { place: p, kind: "database", connId: c.id, database: "main" } : { place: p, kind: "server", connId: c.id }),
      onToggle: (isNowOpen) => {
        if (isNowOpen && !place.dbs.has(c.id)) void loadDatabases(p, c.id).then(renderTree);
      },
      menu: () => connectionMenu(p, c),
    }));
    if (!open.has(ckey) && !filter) return;
    if (filter && !open.has(ckey) && !childMatch) return;
    if (list === undefined) {
      rows.push(h("div", { class: "rdb-node rdb-muted", style: `padding-left:${30 + depth * 14}px` }, "Loading…"));
      void loadDatabases(p, c.id).then(renderTree);
      return;
    }
    if (typeof list === "string") {
      rows.push(h("div", { class: "rdb-node rdb-node-error", style: `padding-left:${30 + depth * 14}px`, title: list }, list.length > 90 ? `${list.slice(0, 90)}…` : list));
      return;
    }
    if (c.engine === "sqlite") {
      tableRows(p, c, "main", depth + 1, rows);
      return;
    }
    const own = list.filter((d) => !d.protected);
    const system = list.filter((d) => d.protected);
    const skey = okey(p, `sys:${c.id}`);
    const systemShown = open.has(skey) || (!!filter && system.some((d) => matches(d.name)));
    const databaseRow = (d: DatabaseInfo, depthHere: number): void => {
      const dkey = okey(p, `d:${c.id}:${d.name}`);
      const ts = tablesOf(p, c.id, d.name);
      const inner = filter && (ts ?? []).some((t) => matches(t.name));
      if (filter && !matches(d.name) && !inner && !matches(c.name)) return;
      const dbActive = tabs.some((x) => x.key === active && x.place === p && x.kind === "database" && x.connId === c.id && x.database === d.name);
      rows.push(node(depthHere, d.name, {
        key: dkey,
        icon: "database",
        active: dbActive,
        title: d.sizeBytes ? formatBytes(d.sizeBytes) : "",
        onClick: () => openTab({ place: p, kind: "database", connId: c.id, database: d.name }),
        onToggle: (isNowOpen) => {
          if (isNowOpen && !place.tables.has(tkey(c.id, d.name))) void loadTables(p, c.id, d.name).then(renderTree);
        },
        menu: () => databaseMenu(p, c, d.name, d.protected),
      }));
      if (open.has(dkey) || inner) tableRows(p, c, d.name, depthHere + 1, rows);
    };
    for (const d of own) databaseRow(d, depth + 1);
    if (system.length && (!filter || systemShown)) {
      rows.push(node(depth + 1, "System databases", { key: skey, icon: "folder", extra: h("span", { class: "rdb-tag" }, formatCount(system.length)) }));
      if (systemShown) for (const d of system) databaseRow(d, depth + 2);
    }
  }

  function tablesOf(p: PlaceId, id: string, db: string): TableInfo[] | null {
    const t = at(p).tables.get(tkey(id, db));
    return Array.isArray(t) ? t : null;
  }

  function tableRows(p: PlaceId, c: Connection, db: string, depth: number, rows: HTMLElement[]): void {
    const list = at(p).tables.get(tkey(c.id, db));
    if (list === undefined) {
      rows.push(h("div", { class: "rdb-node rdb-muted", style: `padding-left:${24 + depth * 14}px` }, "Loading…"));
      void loadTables(p, c.id, db).then(renderTree);
      return;
    }
    if (typeof list === "string") {
      rows.push(h("div", { class: "rdb-node rdb-node-error", style: `padding-left:${24 + depth * 14}px`, title: list }, list.length > 90 ? `${list.slice(0, 90)}…` : list));
      return;
    }
    const shown = list.filter((t) => !filter || matches(t.name) || matches(db) || matches(c.name));
    if (shown.length === 0) {
      if (!filter) rows.push(h("div", { class: "rdb-node rdb-muted", style: `padding-left:${24 + depth * 14}px` }, "Ready for its first table"));
      return;
    }
    const schemas = [...new Set(shown.map((t) => t.schema))];
    const grouped = c.engine === "postgres" && schemas.length > 1;
    for (const s of grouped ? schemas : [""]) {
      let d = depth;
      if (grouped) {
        const skey = okey(p, `s:${c.id}:${db}:${s}`);
        if (!open.has(skey) && s === "public" && !open.has(okey(p, `s-closed:${c.id}:${db}:${s}`))) open.add(skey);
        rows.push(node(depth, s, { key: skey, icon: "folder", onClick: () => toggleOpen(skey) }));
        if (!open.has(skey) && !filter) continue;
        d = depth + 1;
      }
      const items = grouped ? shown.filter((t) => t.schema === s) : shown;
      for (const t of items.slice(0, MAX_TREE_TABLES)) {
        const isActive = tabs.some((x) => x.key === active && x.place === p && x.kind === "table" && x.connId === c.id && x.database === db && x.table === t.name && x.schema === t.schema);
        const tbKey = okey(p, `t:${c.id}:${db}:${t.schema}:${t.name}`);
        rows.push(node(d, t.name, {
          key: tbKey,
          icon: t.kind === "view" ? "eye" : "grid",
          active: isActive,
          extra: t.rowCount !== null ? h("span", { class: "rdb-tree-count" }, formatCount(t.rowCount)) : null,
          title: [t.kind, t.rowCount !== null ? `${formatCount(t.rowCount)} rows` : "", t.sizeBytes ? formatBytes(t.sizeBytes) : ""].filter(Boolean).join(" · "),
          onClick: () => openTable(p, c.id, db, t),
          menu: () => tableMenu(p, c, db, t),
        }));
        if (open.has(tbKey)) {
          tableChildrenRows(p, c, db, t, d + 1, rows);
        }
      }
      if (items.length > MAX_TREE_TABLES) {
        rows.push(h("div", { class: "rdb-node rdb-muted", style: `padding-left:${24 + d * 14}px` }, `${formatCount(items.length - MAX_TREE_TABLES)} more: type in Filter`));
      }
    }
  }

  function tableChildrenRows(p: PlaceId, c: Connection, db: string, t: TableInfo, depth: number, rows: HTMLElement[]): void {
    const place = at(p);
    const key = skeyOf(c.id, db, t.schema, t.name);
    const st = place.structures.get(key);
    if (st === undefined) {
      rows.push(h("div", { class: "rdb-node rdb-muted", style: `padding-left:${24 + depth * 14}px` }, "Loading columns…"));
      void loadTableStructure(p, c.id, db, t.schema, t.name).then(renderTree);
      return;
    }
    if (typeof st === "string") {
      rows.push(h("div", { class: "rdb-node rdb-node-error", style: `padding-left:${24 + depth * 14}px`, title: st }, st.length > 90 ? `${st.slice(0, 90)}…` : st));
      return;
    }
    const isView = t.kind !== "table" && t.kind !== "BASE TABLE";
    for (const col of st.columns) {
      const fk = st.foreignKeys.find((k) => k.column === col.name);
      const label = h(
        "span",
        { class: `rdb-tree-col${col.primaryKey ? " rdb-pk" : ""}` },
        h("span", { class: "rdb-ellipsis" }, col.name),
        h("span", { class: "rdb-tree-type" }, col.dataType),
      );
      rows.push(node(depth, label, {
        icon: col.primaryKey ? "key" : fk ? "link" : "list",
        title: `${col.name} · ${col.dataType}${col.nullable ? " · NULL" : " · NOT NULL"}${fk ? ` · → ${fk.refTable}.${fk.refColumn}` : ""}`,
        onClick: () => openTable(p, c.id, db, t, { tab: "structure" }),
        menu: () => [
          {
            label: `Filter rows by ${col.name} = …`,
            icon: "filter",
            onClick: async () => {
              const val = await promptDialog({ title: `Filter ${t.name}.${col.name}`, label: "Value", confirmLabel: "Filter", within: ctx.root });
              if (val === null) return;
              openTable(p, c.id, db, t, { tab: "data", filters: [{ column: col.name, op: "eq", value: val }] });
            },
          },
          { label: `${col.name} IS NULL`, onClick: () => openTable(p, c.id, db, t, { tab: "data", filters: [{ column: col.name, op: "is_null", value: "" }] }) },
          "separator",
          ...(isView
            ? []
            : [
                { label: "Edit in Structure", icon: "edit", disabled: c.readOnly, onClick: () => openTable(p, c.id, db, t, { tab: "structure" }) },
                { label: `Create index on ${col.name}…`, icon: "key", disabled: c.readOnly, onClick: () => openTable(p, c.id, db, t)?.tableView?.openCreateIndex(col.name) },
              ]),
          { label: "Copy column name", icon: "copy", onClick: () => void navigator.clipboard?.writeText(col.name).then(() => ctx.toast.success("Copied")) },
          ...(!isView
            ? [
                "separator" as const,
                {
                  label: `Drop column ${col.name}…`,
                  icon: "trash",
                  danger: true,
                  disabled: c.readOnly,
                  onClick: async () => {
                    const ok = await confirmDialog({ title: `Drop column ${col.name}?`, message: `Removed from ${t.name}.`, confirmLabel: "Drop column", danger: true, requireTyped: col.name, within: ctx.root });
                    if (!ok) return;
                    try {
                      await at(p).api.dropColumn(c.id, db, t.schema, t.name, col.name);
                      ctx.toast.success(`Dropped column ${col.name}`);
                      void refreshTables(p, c.id, db);
                    } catch (err) {
                      ctx.toast.error(errorText(err));
                    }
                  },
                },
              ]
            : []),
        ],
      }));
    }
    if (st.indexes.length > 0) {
      const idxKey = okey(p, `idx:${c.id}:${db}:${t.schema}:${t.name}`);
      rows.push(node(depth, "Indexes", { key: idxKey, icon: "folder", extra: h("span", { class: "rdb-tag" }, formatCount(st.indexes.length)) }));
      if (open.has(idxKey)) {
        for (const idx of st.indexes) {
          rows.push(node(depth + 1, idx.name, {
            icon: "key",
            title: idx.definition,
            onClick: () => openTable(p, c.id, db, t, { tab: "structure" }),
            menu: () => [
              { label: "Copy name", icon: "copy", onClick: () => void navigator.clipboard?.writeText(idx.name).then(() => ctx.toast.success("Copied")) },
              { label: "Copy definition", icon: "copy", onClick: () => void navigator.clipboard?.writeText(idx.definition).then(() => ctx.toast.success("Copied")) },
              ...(!isView
                ? [
                    "separator" as const,
                    {
                      label: `Drop index ${idx.name}…`,
                      icon: "trash",
                      danger: true,
                      disabled: c.readOnly,
                      onClick: async () => {
                        const ok = await confirmDialog({ title: `Drop index ${idx.name}?`, message: `Removed from ${t.name}.`, confirmLabel: "Drop index", danger: true, within: ctx.root });
                        if (!ok) return;
                        try {
                          await at(p).api.dropIndex(c.id, db, t.schema, t.name, idx.name);
                          ctx.toast.success(`Dropped index ${idx.name}`);
                          void refreshTables(p, c.id, db);
                        } catch (err) {
                          ctx.toast.error(errorText(err));
                        }
                      },
                    },
                  ]
                : []),
            ],
          }));
        }
      }
    }
  }

  function toggleOpen(key: string): void {
    const [p, rest = ""] = key.split("|");
    const closed = (kind: string): string => `${p}|${kind}-closed:${rest.slice(2)}`;
    if (open.has(key)) {
      open.delete(key);
      if (rest.startsWith("f:")) open.add(closed("f"));
      if (rest.startsWith("s:")) open.add(closed("s"));
    } else {
      open.add(key);
      open.delete(closed("f"));
      open.delete(closed("s"));
    }
    saveSoon();
    renderTree();
  }

  function describe(c: Connection): string {
    if (c.engine === "sqlite") return c.filePath;
    if (c.host.startsWith("/")) return `${c.username} on this computer`;
    return `${c.username}@${c.host}:${c.port}${c.ssh.enabled ? ` through ${c.ssh.host}` : ""}`;
  }

  // --- Menus
  function connectionMenu(p: PlaceId, c: Connection): Array<ContextMenuItem | "separator"> {
    const sql = c.engine !== "sqlite";
    return [
      { label: "New SQL editor", icon: "terminal", onClick: () => newEditor(p, c.id, c.engine === "sqlite" ? "main" : c.database) },
      ...(sql ? [{ label: "Databases", icon: "database", onClick: () => openTab({ place: p, kind: "server", connId: c.id }) }] : [{ label: "Tables", icon: "grid", onClick: () => openTab({ place: p, kind: "database", connId: c.id, database: "main" }) }, { label: "ER diagram", icon: "network", onClick: () => openTab({ place: p, kind: "erd", connId: c.id, database: "main" }) }]),
      ...(sql ? [{ label: "Users", icon: "users", onClick: () => openTab({ place: p, kind: "users", connId: c.id }) }] : []),
      ...(sql ? [{ label: "Active sessions", icon: "activity", onClick: () => openTab({ place: p, kind: "sessions", connId: c.id }) }] : []),
      ...(p === "mine" && c.id === "my-postgres" ? [{ label: "Stop My PostgreSQL", icon: "stop", onClick: () => void stopMyPostgres() }] : []),
      ...(p === "shared" ? [] : [{ label: "Back up", icon: "backup", onClick: () => backUpFrom(p, c.id, c.engine === "sqlite" ? "main" : c.database) }]),
      "separator",
      ...(sql ? [{ label: "New database…", icon: "plus", disabled: c.readOnly, onClick: () => void newDatabase(p, c) }] : []),
      { label: "Refresh", icon: "refresh", onClick: () => void refreshConnection(p, c.id) },
      { label: "Test connection", icon: "check", onClick: () => void testConnection(p, c) },
      "separator",
      { label: "Edit connection…", icon: "edit", onClick: () => connectionDialog(ctx, at(p).api, c, () => void afterSave(p, c.id)) },
      { label: "Duplicate", icon: "copy", onClick: () => void duplicate(p, c) },
      { label: "Remove connection", icon: "trash", danger: true, onClick: () => void removeConnection(p, c) },
    ];
  }

  function databaseMenu(p: PlaceId, c: Connection, db: string, isProtected: boolean): Array<ContextMenuItem | "separator"> {
    return [
      { label: "Tables", icon: "grid", onClick: () => openTab({ place: p, kind: "database", connId: c.id, database: db }) },
      { label: "New SQL editor", icon: "terminal", onClick: () => newEditor(p, c.id, db) },
      { label: "Visual Query Builder", icon: "filter", onClick: () => newQueryBuilder(p, c.id, db) },
      { label: "ER diagram", icon: "network", onClick: () => openTab({ place: p, kind: "erd", connId: c.id, database: db }) },
      { label: "Compare schema (Diff)…", icon: "properties", onClick: () => openSchemaDiff(p, c.id, db) },
      ...(p === "server" && admin ? [{ label: "Share with account…", icon: "share", onClick: () => openShareDialog(c, db) }] : []),
      { label: "New table…", icon: "plus", disabled: c.readOnly, onClick: () => newTable(p, c, db) },
      { label: "Import CSV / JSON / SQL…", icon: "upload", disabled: c.readOnly, onClick: () => void importInto(p, c, db, defaultSchema(c), "") },
      { label: "Back up", icon: "backup", onClick: () => backUpFrom(p, c.id, db) },
      { label: "Refresh", icon: "refresh", onClick: () => void refreshTables(p, c.id, db) },
      "separator",
      { label: "Drop database…", icon: "trash", danger: true, disabled: isProtected || c.readOnly, onClick: () => void dropDatabase(p, c, db) },
    ];
  }

  async function generateTableSql(p: PlaceId, c: Connection, db: string, t: TableInfo, kind: "select" | "insert" | "update" | "delete"): Promise<void> {
    const place = at(p);
    const key = skeyOf(c.id, db, t.schema, t.name);
    let st = place.structures.get(key);
    if (!st || typeof st === "string") {
      const fetched = await loadTableStructure(p, c.id, db, t.schema, t.name);
      if (fetched) st = fetched;
    }
    const cols = typeof st === "object" && st ? st.columns.map((x) => x.name) : [];
    const pks = typeof st === "object" && st ? st.columns.filter((x) => x.primaryKey).map((x) => x.name) : [];
    const pkMap = Object.fromEntries(pks.map((k) => [k, null]));
    const sql =
      kind === "select"
        ? generateSelectSql(c.engine, t.schema, t.name, cols)
        : kind === "insert"
          ? generateInsertSql(c.engine, t.schema, t.name, cols)
          : kind === "update"
            ? generateUpdateSql(c.engine, t.schema, t.name, cols, pkMap)
            : generateDeleteSql(c.engine, t.schema, t.name, pkMap);
    newEditor(p, c.id, db, sql);
  }

  async function truncateTableFromMenu(p: PlaceId, c: Connection, db: string, t: TableInfo): Promise<void> {
    if (c.readOnly) return;
    const ok = await confirmDialog({ title: `Empty ${t.name}?`, message: "Every row of the table is deleted. The table stays.", confirmLabel: "Empty table", danger: true, requireTyped: t.name, within: ctx.root });
    if (!ok) return;
    try {
      await at(p).api.truncateTable(c.id, db, t.schema, t.name);
      ctx.toast.success(`Emptied ${t.name}`);
      void refreshTables(p, c.id, db);
      for (const tab of tabs.filter((x) => x.place === p && x.kind === "table" && x.connId === c.id && x.database === db && x.table === t.name)) void tab.refresh?.();
    } catch (error) {
      ctx.toast.error(errorText(error));
    }
  }

  async function dropTableFromMenu(p: PlaceId, c: Connection, db: string, t: TableInfo): Promise<void> {
    if (c.readOnly) return;
    const isView = t.kind !== "table" && t.kind !== "BASE TABLE";
    const ok = await confirmDialog({ title: `Drop ${t.name}?`, message: isView ? "The view is deleted." : "The table and all its rows are deleted.", confirmLabel: "Drop", danger: true, requireTyped: t.name, within: ctx.root });
    if (!ok) return;
    try {
      await at(p).api.dropTable(c.id, db, t.schema, t.name);
      for (const tab of tabs.filter((x) => x.place === p && x.kind === "table" && x.connId === c.id && x.database === db && x.table === t.name)) closeTab(tab.key);
      recent = recent.filter((r) => !(r.place === p && r.connId === c.id && r.database === db && r.table === t.name));
      ctx.toast.success(`Dropped ${t.name}`);
      void refreshTables(p, c.id, db);
    } catch (error) {
      ctx.toast.error(errorText(error));
    }
  }

  function tableMenu(p: PlaceId, c: Connection, db: string, t: TableInfo): Array<ContextMenuItem | "separator"> {
    const isView = t.kind !== "table" && t.kind !== "BASE TABLE";
    const api = at(p).api;
    const ref = tableRef(c.engine, t.schema, t.name);
    return [
      { label: "View data", icon: "grid", onClick: () => openTable(p, c.id, db, t, { tab: "data" }) },
      { label: "Open in split pane", icon: "pane", onClick: () => openTable(p, c.id, db, t, { tab: "data", inSplit: true }) },
      { label: "Edit structure", icon: "properties", onClick: () => openTable(p, c.id, db, t, { tab: "structure" }) },
      { label: "View DDL", icon: "logs", onClick: () => openTable(p, c.id, db, t, { tab: "ddl" }) },
      "separator",
      { label: "Build query from table…", icon: "filter", onClick: () => newQueryBuilder(p, c.id, db, { schema: t.schema, table: t.name }) },
      { label: "Generate SELECT", icon: "terminal", onClick: () => void generateTableSql(p, c, db, t, "select") },
      ...(!isView
        ? [
            { label: "Generate INSERT", icon: "terminal", onClick: () => void generateTableSql(p, c, db, t, "insert") },
            { label: "Generate UPDATE", icon: "terminal", onClick: () => void generateTableSql(p, c, db, t, "update") },
            { label: "Generate DELETE", icon: "terminal", onClick: () => void generateTableSql(p, c, db, t, "delete") },
          ]
        : []),
      "separator",
      ...(!isView
        ? [
            { label: "Add column…", icon: "plus", disabled: c.readOnly, onClick: () => openTable(p, c.id, db, t, { tab: "structure" })?.tableView?.openAddColumn() },
            { label: "Create index…", icon: "key", disabled: c.readOnly, onClick: () => openTable(p, c.id, db, t, { tab: "structure" })?.tableView?.openCreateIndex() },
            { label: "Rename table…", icon: "rename", disabled: c.readOnly, onClick: () => openTable(p, c.id, db, t)?.tableView?.openRenameTable() },
            { label: "Duplicate table…", icon: "copy", disabled: c.readOnly, onClick: () => openTable(p, c.id, db, t)?.tableView?.openDuplicateTable() },
            "separator" as const,
            { label: "Import CSV / JSON…", icon: "upload", disabled: c.readOnly, onClick: () => void importInto(p, c, db, t.schema, t.name) },
          ]
        : []),
      { label: "Export CSV", icon: "download", onClick: () => downloadUrl(api.exportUrl(c.id, db, t.schema, t.name, "csv")) },
      { label: "Export JSON", icon: "download", onClick: () => downloadUrl(api.exportUrl(c.id, db, t.schema, t.name, "json")) },
      { label: "Export SQL INSERTs", icon: "download", onClick: () => downloadUrl(api.exportUrl(c.id, db, t.schema, t.name, "sql")) },
      "separator",
      { label: "Copy name", icon: "copy", onClick: () => void navigator.clipboard?.writeText(t.name).then(() => ctx.toast.success("Copied")) },
      { label: "Copy qualified name", icon: "copy", onClick: () => void navigator.clipboard?.writeText(ref).then(() => ctx.toast.success("Copied")) },
      {
        label: "Refresh",
        icon: "refresh",
        onClick: () => {
          at(p).structures.delete(skeyOf(c.id, db, t.schema, t.name));
          void refreshTables(p, c.id, db);
          for (const tab of tabs.filter((x) => x.place === p && x.kind === "table" && x.connId === c.id && x.database === db && x.table === t.name)) void tab.refresh?.();
        },
      },
      "separator",
      ...(!isView ? [{ label: "Empty table…", icon: "trash", disabled: c.readOnly, onClick: () => void truncateTableFromMenu(p, c, db, t) }] : []),
      { label: isView ? "Drop view…" : "Drop table…", icon: "trash", danger: true, disabled: c.readOnly, onClick: () => void dropTableFromMenu(p, c, db, t) },
    ];
  }

  function moreMenu(): void {
    const p = current;
    const rect = moreButton.getBoundingClientRect();
    contextMenu(rect.right - 220, rect.bottom + 4, [
      { label: "New connection…", icon: "plus", onClick: () => newConnection(p) },
      ...(p === "server" ? [{ label: "Add this server's databases", icon: "database", onClick: () => void localServers("server", false) }] : []),
      "separator",
      { label: "Backups", icon: "backup", onClick: () => openTab({ place: p, kind: "backups" }) },
      { label: "SQL history", icon: "clock", onClick: () => openTab({ place: p, kind: "history" }) },
      { label: treeShown ? "Hide the tree" : "Show the tree", icon: "layers", onClick: () => showTree(!treeShown) },
      "separator",
      { label: "Refresh", icon: "refresh", onClick: () => resync(p) },
    ], { anchor: moreButton });
  }

  const defaultSchema = (c: Connection): string => (c.engine === "postgres" ? "public" : c.engine === "sqlite" ? "main" : "");

  // --- Actions
  function newConnection(p: PlaceId): void {
    connectionDialog(ctx, at(p).api, null, (saved) => {
      open.add(okey(p, `c:${saved.id}`));
      void afterSave(p, saved.id);
    });
  }

  async function afterSave(p: PlaceId, id: string): Promise<void> {
    const place = at(p);
    place.dbs.delete(id);
    for (const k of [...place.tables.keys()]) if (k.startsWith(`${id}\u0000`)) place.tables.delete(k);
    forgetMaps(`${id}:`);
    await loadConnections(p);
    await loadDatabases(p, id);
    renderTree();
    if (!active) showHome();
  }

  async function refreshConnection(p: PlaceId, id: string): Promise<void> {
    await afterSave(p, id);
    for (const t of tabs.filter((x) => x.place === p && x.connId === id)) void t.refresh?.();
  }

  async function refreshTables(p: PlaceId, id: string, db: string): Promise<void> {
    forgetMaps(`${id}:${db}`);
    const prefix = `${id}\u0000${db}\u0000`;
    for (const k of [...at(p).structures.keys()]) if (k.startsWith(prefix)) at(p).structures.delete(k);
    await loadTables(p, id, db);
    renderTree();
    for (const t of tabs.filter((x) => x.place === p && x.kind === "database" && x.connId === id && x.database === db)) void t.refresh?.();
  }

  async function testConnection(p: PlaceId, c: Connection): Promise<void> {
    try {
      const answer = await at(p).api.test(c.id);
      ctx.toast.success(`${c.name}: ${answer.version} (${answer.elapsedMs} ms)`);
    } catch (error) {
      ctx.toast.error(`${c.name}: ${errorText(error)}`);
    }
  }

  async function duplicate(p: PlaceId, c: Connection): Promise<void> {
    try {
      const copy = await at(p).api.duplicateConnection(c.id);
      await loadConnections(p);
      connectionDialog(ctx, at(p).api, copy, () => void afterSave(p, copy.id));
    } catch (error) {
      ctx.toast.error(errorText(error));
    }
  }

  async function removeConnection(p: PlaceId, c: Connection): Promise<void> {
    const ok = await confirmDialog({ title: `Remove ${c.name}?`, message: "The saved connection goes from the list. The database itself stays as it is.", confirmLabel: "Remove", danger: true, within: ctx.root });
    if (!ok) return;
    try {
      await at(p).api.deleteConnection(c.id);
      for (const t of tabs.filter((x) => x.place === p && x.connId === c.id)) closeTab(t.key);
      recent = recent.filter((r) => !(r.place === p && r.connId === c.id));
      await loadConnections(p);
    } catch (error) {
      ctx.toast.error(errorText(error));
    }
  }

  async function newDatabase(p: PlaceId, c: Connection): Promise<void> {
    const name = await promptDialog({
      title: `New database on ${c.name}`,
      label: "Name",
      placeholder: "shop",
      confirmLabel: "Create",
      within: ctx.root,
      validate: (v) => (/^[A-Za-z0-9_$-]{1,63}$/.test(v.trim()) ? null : "Letters, digits, _ $ and -, up to 63"),
    });
    if (!name) return;
    try {
      at(p).dbs.set(c.id, await at(p).api.createDatabase(c.id, name.trim()));
      open.add(okey(p, `c:${c.id}`));
      renderTree();
      for (const t of tabs.filter((x) => x.place === p && x.kind === "server" && x.connId === c.id)) void t.refresh?.();
      openTab({ place: p, kind: "database", connId: c.id, database: name.trim() });
    } catch (error) {
      ctx.toast.error(errorText(error));
    }
  }

  async function dropDatabase(p: PlaceId, c: Connection, db: string): Promise<void> {
    const ok = await confirmDialog({ title: `Drop ${db}?`, message: `The database and everything in it are deleted from ${c.name}. A backup first keeps a copy.`, confirmLabel: "Drop database", danger: true, requireTyped: db, within: ctx.root });
    if (!ok) return;
    try {
      at(p).dbs.set(c.id, await at(p).api.dropDatabase(c.id, db));
      for (const t of tabs.filter((x) => x.place === p && x.connId === c.id && x.database === db)) closeTab(t.key);
      recent = recent.filter((r) => !(r.place === p && r.connId === c.id && r.database === db));
      renderTree();
      for (const t of tabs.filter((x) => x.place === p && x.kind === "server" && x.connId === c.id)) void t.refresh?.();
    } catch (error) {
      ctx.toast.error(errorText(error));
    }
  }

  function newTable(p: PlaceId, c: Connection, db: string): void {
    const meta = ENGINES[c.engine];
    const name = input({ placeholder: "customers" });
    const schema = input({ value: defaultSchema(c) });
    const columns: NewColumn[] = [
      { name: "id", dataType: c.engine === "sqlite" ? "INTEGER" : "BIGINT", primaryKey: true, nullable: false, autoIncrement: true, defaultValue: "" },
      { name: "name", dataType: c.engine === "sqlite" ? "TEXT" : "VARCHAR(255)", primaryKey: false, nullable: false, autoIncrement: false, defaultValue: "" },
      { name: "created_at", dataType: c.engine === "postgres" ? "TIMESTAMPTZ" : c.engine === "mysql" ? "TIMESTAMP" : "TEXT", primaryKey: false, nullable: false, autoIncrement: false, defaultValue: "CURRENT_TIMESTAMP" },
    ];
    const list = h("div", { class: "rdb-col-designer" });
    const status = h("div", { class: "rdb-test-status bad" });
    const draw = (): void => {
      list.replaceChildren(
        h("div", { class: "rdb-col-head" }, h("span", {}, "Column"), h("span", {}, "Type"), h("span", {}, "Key"), h("span", {}, "Auto"), h("span", {}, "Null"), h("span", {}, "Default"), h("span", {})),
        ...columns.map((col, i) => {
          const n = input({ value: col.name, placeholder: "column" });
          n.addEventListener("input", () => (col.name = n.value));
          const types = meta.types.includes(col.dataType) ? meta.types : [col.dataType, ...meta.types];
          const t = h("input", { class: "input", value: col.dataType, spellcheck: false });
          const dl = `rdb-types-${c.engine}`;
          t.setAttribute("list", dl);
          t.addEventListener("input", () => (col.dataType = t.value));
          const box = (on: boolean, set: (v: boolean) => void): HTMLInputElement => {
            const b = h("input", { type: "checkbox" });
            b.checked = on;
            b.addEventListener("change", () => set(b.checked));
            return b;
          };
          const d = input({ value: col.defaultValue, placeholder: "" });
          d.addEventListener("input", () => (col.defaultValue = d.value));
          const rm = h("button", { class: "btn btn-sm btn-ghost", type: "button", ariaLabel: "Remove column", disabled: columns.length <= 1, onClick: () => { columns.splice(i, 1); draw(); } }, iconEl("close"));
          return h("div", { class: "rdb-col-row" }, n, h("div", {}, t, i === 0 ? h("datalist", { id: dl }, ...types.map((x) => h("option", { value: x }))) : ""),
            box(col.primaryKey, (v) => (col.primaryKey = v)), box(col.autoIncrement, (v) => (col.autoIncrement = v)), box(col.nullable, (v) => (col.nullable = v)), d, rm);
        }),
      );
    };
    draw();
    modal({
      title: `New table in ${db}`,
      within: ctx.root,
      wide: true,
      body: h("div", { class: "rdb-form" },
        h("div", { class: "rdb-form-grid" }, field("Name", name), ...(c.engine === "postgres" ? [field("Schema", schema)] : [])),
        list,
        h("div", {}, h("button", { class: "btn btn-sm", type: "button", onClick: () => { columns.push({ name: "", dataType: c.engine === "sqlite" ? "TEXT" : "VARCHAR(255)", primaryKey: false, nullable: true, autoIncrement: false, defaultValue: "" }); draw(); } }, iconEl("plus"), "Add column")),
        status,
      ),
      actions: [
        { label: "Cancel", variant: "ghost", onClick: (close) => close() },
        {
          label: "Create table",
          variant: "primary",
          keepOpen: true,
          onClick: async (close) => {
            const table = name.value.trim();
            if (!table) {
              status.textContent = "Name the table";
              return;
            }
            try {
              const sch = c.engine === "postgres" ? schema.value.trim() || "public" : defaultSchema(c);
              await at(p).api.createTable(c.id, db, sch, table, columns.filter((x) => x.name.trim()));
              close();
              await refreshTables(p, c.id, db);
              open.add(okey(p, `d:${c.id}:${db}`));
              openTab({ place: p, kind: "table", connId: c.id, database: db, schema: c.engine === "postgres" ? sch : c.engine === "mysql" ? db : "main", table, tableKind: "table" });
            } catch (error) {
              status.textContent = errorText(error);
            }
          },
        },
      ],
    });
    setTimeout(() => name.focus(), 50);
  }

  async function importInto(p: PlaceId, c: Connection, db: string, schema: string, table: string): Promise<void> {
    await importData({
      ctx,
      api: at(p).api,
      conn: c,
      database: db,
      schema: c.engine === "mysql" ? db : schema,
      table,
      onDone: (target) => {
        void refreshTables(p, c.id, db);
        if (target) {
          openTab({ place: p, kind: "table", connId: c.id, database: db, schema: c.engine === "mysql" ? db : schema || defaultSchema(c), table: target, tableKind: "table" });
        }
      },
    });
  }

  let backupPreset: { connId: string; database: string } | null = null;
  function backUpFrom(p: PlaceId, connId: string, database: string): void {
    backupPreset = { connId, database };
    const t = openTab({ place: p, kind: "backups" });
    t.backUp?.();
  }

  function newEditor(p?: PlaceId, connId?: string, database?: string, text = "", inSplit = false): void {
    const where = spot();
    const placeId = p ?? where.place;
    const id = connId ?? (placeId === where.place ? where.connId : at(placeId).connections[0]?.id ?? "");
    const c = conn(placeId, id);
    if (!c) {
      ctx.toast.info("Add a connection first");
      return;
    }
    openTab({ place: placeId, kind: "sql", connId: id, database: database ?? (connId ? c.database : where.database) ?? "", text }, true, undefined, inSplit);
  }

  function newQueryBuilder(p?: PlaceId, connId?: string, database?: string, baseTable?: { schema: string; table: string }): void {
    const where = spot();
    const placeId = p ?? where.place;
    const id = connId ?? (placeId === where.place ? where.connId : at(placeId).connections[0]?.id ?? "");
    const c = conn(placeId, id);
    if (!c) {
      ctx.toast.info("Add a connection first");
      return;
    }
    const db = database ?? (connId ? c.database : where.database) ?? (c.engine === "sqlite" ? "main" : "");
    const initial = JSON.stringify(emptyBuilderState(baseTable));
    openTab({ place: placeId, kind: "builder", connId: id, database: db, text: initial }, true);
  }

  function openSchemaDiff(p?: PlaceId, connId?: string, database?: string): void {
    const where = spot();
    const placeId = p ?? where.place;
    openTab({
      place: placeId,
      kind: "diff",
      connId: connId ?? (placeId === where.place ? where.connId : ""),
      database: database ?? (placeId === where.place ? where.database : ""),
    });
  }

  function openTable(
    p: PlaceId,
    connId: string,
    database: string,
    t: { schema: string; name: string; kind: string },
    opts?: { tab?: TableSubTab; filters?: ColumnFilter[]; inSplit?: boolean },
  ): Tab {
    const existing = tabs.find((x) => same(x, { place: p, kind: "table", connId, database, schema: t.schema, table: t.name }));
    if (existing) {
      if (opts?.inSplit) openInSplit(existing.key);
      else activate(existing.key);
      if (opts?.tab) existing.tableView?.showTab(opts.tab);
      if (opts?.filters) for (const f of opts.filters) existing.tableView?.applyFilter(f);
      return existing;
    }
    const tab = openTab({ place: p, kind: "table", connId, database, schema: t.schema, table: t.name, tableKind: t.kind }, false, opts, opts?.inSplit);
    return tab;
  }

  function remember(t: TabSpec): void {
    if (t.kind !== "table") return;
    recent = [
      { place: t.place, connId: t.connId, database: t.database, schema: t.schema, table: t.table, kind: t.tableKind, at: Date.now() },
      ...recent.filter((r) => !(r.place === t.place && r.connId === t.connId && r.database === t.database && r.schema === t.schema && r.table === t.table)),
    ].slice(0, MAX_RECENT);
  }

  // --- Tabs
  function title(t: TabSpec): string {
    const c = conn(t.place, t.connId);
    switch (t.kind) {
      case "sql": return `SQL · ${c?.name ?? ""}${t.database && c?.engine !== "sqlite" ? ` · ${t.database}` : ""}`;
      case "builder": return `Query Builder · ${t.database || c?.name || ""}`;
      case "table": return t.table;
      case "erd": return `Diagram · ${t.database}`;
      case "server": return c?.name ?? "Connection";
      case "database": return c?.engine === "sqlite" ? c.name : t.database;
      case "users": return `Users · ${c?.name ?? ""}`;
      case "sessions": return `Sessions · ${c?.name ?? ""}`;
      case "diff": return "Schema Diff";
      case "backups": return "Backups";
      case "history": return "SQL history";
    }
  }

  const tabIcon: Record<TabKind, string> = { sql: "terminal", builder: "filter", table: "grid", erd: "network", server: "database", database: "database", users: "users", sessions: "activity", diff: "properties", backups: "backup", history: "clock" };

  const same = (a: TabSpec, b: Partial<TabSpec>): boolean =>
    a.place === b.place && a.kind === b.kind && a.connId === (b.connId ?? "") && a.database === (b.database ?? "") && a.schema === (b.schema ?? "") && a.table === (b.table ?? "");

  function openTab(
    spec: Partial<TabSpec> & { kind: TabKind; place: PlaceId },
    fresh = false,
    tableOpts?: { tab?: TableSubTab; filters?: ColumnFilter[] },
    inSplit = false,
  ): Tab {
    if (!fresh) {
      const known = tabs.find((t) => same(t, spec));
      if (known) {
        if (inSplit) openInSplit(known.key);
        else activate(known.key);
        return known;
      }
    }
    const t: Tab = {
      place: spec.place,
      kind: spec.kind,
      connId: spec.connId ?? "",
      database: spec.database ?? "",
      schema: spec.schema ?? "",
      table: spec.table ?? "",
      tableKind: spec.tableKind ?? "",
      text: spec.text ?? "",
      key: `t${++tabSeq}`,
      el: null,
      refresh: null,
      editor: null,
      tableView: null,
      backUp: null,
      destroy: null,
    };
    tabs.push(t);
    build(t, tableOpts);
    if (inSplit && active && active !== t.key) {
      openInSplit(t.key);
    } else {
      activate(t.key);
    }
    return t;
  }

  function build(t: Tab, tableOpts?: { tab?: TableSubTab; filters?: ColumnFilter[] }): void {
    const p = t.place;
    const api = at(p).api;
    const c = conn(p, t.connId);
    if (t.kind !== "backups" && t.kind !== "history" && t.kind !== "diff" && !c) {
      t.el = h("div", { class: "rdb-empty-note" }, "This connection was removed.");
      return;
    }
    const cc = c as Connection;
    switch (t.kind) {
      case "sql": {
        const editor = sqlEditor({
          ctx,
          api,
          conn: cc,
          database: t.database,
          databases: () => databaseNames(p, cc),
          text: t.text,
          onChange: (text, database) => {
            t.text = text;
            if (t.database !== database) {
              t.database = database;
              renderTabs();
            }
            saveSoon();
          },
          onSaveQuery: (name, sql, cid, db) => addSavedQuery(name, sql, cid, db),
        });
        t.editor = editor;
        t.el = editor.el;
        break;
      }
      case "builder": {
        const view = queryBuilderView({
          ctx,
          api,
          conn: cc,
          database: t.database,
          databases: () => databaseNames(p, cc),
          initialState: t.text,
          onChange: (serialized, database) => {
            t.text = serialized;
            if (t.database !== database) {
              t.database = database;
              renderTabs();
            }
            saveSoon();
          },
          onOpenSql: (sql, db) => newEditor(p, cc.id, db, sql),
          onSaveQuery: (name, sql, cid, db) => addSavedQuery(name, sql, cid, db),
        });
        t.el = view.el;
        t.refresh = view.refresh;
        break;
      }
      case "table": {
        const view = tableView({
          ctx,
          api,
          conn: cc,
          database: t.database,
          schema: t.schema,
          table: t.table,
          kind: t.tableKind,
          initialTab: tableOpts?.tab,
          initialFilters: tableOpts?.filters,
          onImport: () => void importInto(p, cc, t.database, t.schema, t.table),
          onSql: (text) => newEditor(p, cc.id, t.database, text),
          onOpenTable: (schema, table, filters) => {
            const known = tablesOf(p, cc.id, t.database)?.find((x) => x.name === table && (!schema || x.schema === schema));
            openTable(p, cc.id, t.database, known ?? { schema: schema || defaultSchema(cc), name: table, kind: "table" }, { tab: "data", filters });
          },
          onRenamed: (newName) => {
            const oldName = t.table;
            t.table = newName;
            recent = recent.map((r) => (r.place === p && r.connId === cc.id && r.database === t.database && r.table === oldName ? { ...r, table: newName } : r));
            renderTabs();
            if (active === t.key) ctx.setTitle(`${title(t)} · RAST DB Studio`);
            void refreshTables(p, cc.id, t.database);
            saveSoon();
          },
          onDuplicated: (newName) => {
            void refreshTables(p, cc.id, t.database).then(() => {
              openTable(p, cc.id, t.database, { schema: t.schema, name: newName, kind: "table" });
            });
          },
          onDropped: () => {
            closeTab(t.key);
            recent = recent.filter((r) => !(r.place === p && r.connId === cc.id && r.database === t.database && r.table === t.table));
            void refreshTables(p, cc.id, t.database);
          },
        });
        t.el = view.el;
        t.refresh = view.refresh;
        t.tableView = view;
        t.destroy = view.destroy;
        break;
      }
      case "erd": {
        const view = erdView({
          ctx,
          api,
          conn: cc,
          database: t.database,
          onOpenTable: (schema, table, kind) => openTable(p, cc.id, t.database, { schema, name: table, kind }),
          onOpenTableSplit: (schema, table, kind) => openTable(p, cc.id, t.database, { schema, name: table, kind }, { inSplit: true }),
          onBuildQuery: (schema, table) => newQueryBuilder(p, cc.id, t.database, { schema, table }),
        });
        t.el = view.el;
        t.refresh = view.refresh;
        break;
      }
      case "users": {
        const view = usersView(ctx, api, cc, () => databaseNames(p, cc));
        t.el = view.el;
        t.refresh = view.refresh;
        break;
      }
      case "sessions": {
        const view = sessionsView({ ctx, api, conn: cc });
        t.el = view.el;
        t.refresh = view.refresh;
        t.destroy = view.destroy;
        break;
      }
      case "diff": {
        const view = schemaDiffView({
          ctx,
          api,
          connections: () => at(p).connections,
          databases: (x) => databaseNames(p, x),
          initialSourceConnId: t.connId || undefined,
          initialSourceDb: t.database || undefined,
          onOpenSql: (cid, db, sql) => newEditor(p, cid, db, sql),
        });
        t.el = view.el;
        t.refresh = view.refresh;
        break;
      }
      case "server": {
        const view = serverView(p, cc);
        t.el = view.el;
        t.refresh = view.refresh;
        break;
      }
      case "database": {
        const view = databaseView(p, cc, t.database);
        t.el = view.el;
        t.refresh = view.refresh;
        break;
      }
      case "backups": {
        const view = backupsView({
          ctx,
          api,
          connections: () => at(p).connections,
          databases: (x) => databaseNames(p, x),
          preset: () => {
            const where = spot();
            const preset = backupPreset ?? (where.place === p ? { connId: where.connId, database: where.database } : { connId: at(p).connections[0]?.id ?? "", database: "" });
            backupPreset = null;
            return { connectionId: preset.connId, database: preset.database };
          },
        });
        t.el = view.el;
        t.refresh = view.refresh;
        t.refreshRestores = view.refreshRestores;
        t.backUp = view.backUp;
        break;
      }
      case "history": {
        const view = historyView(p);
        t.el = view.el;
        t.refresh = view.refresh;
        break;
      }
    }
  }

  function renderBody(): void {
    const primary = tabs.find((x) => x.key === active);
    const secondary = split ? tabs.find((x) => x.key === split!.secondary) : undefined;
    if (split && (!primary || !secondary || primary.key === secondary.key)) {
      split = null;
    }
    splitTabBtn.classList.toggle("is-on", split !== null);
    if (!split) {
      if (primary) body.replaceChildren(primary.el ?? h("div"));
      else body.replaceChildren(home());
      return;
    }
    const pTab = primary as Tab;
    const sTab = secondary as Tab;
    const makePaneHead = (t: Tab, side: "primary" | "secondary"): HTMLElement =>
      h(
        "div",
        { class: "rdb-split-head" },
        iconEl(tabIcon[t.kind], 13),
        h("span", { class: "rdb-split-title" }, title(t)),
        h("span", { class: "rdb-grow" }),
        h(
          "button",
          {
            class: "btn btn-sm btn-ghost rdb-icon-button",
            type: "button",
            title: "Swap split panes",
            ariaLabel: "Swap split panes",
            onClick: (ev) => {
              ev.stopPropagation();
              swapSplit();
            },
          },
          iconEl("sort", 12),
        ),
        ...(side === "secondary"
          ? [
              h(
                "button",
                {
                  class: "btn btn-sm btn-ghost rdb-icon-button",
                  type: "button",
                  title: "Close split view",
                  ariaLabel: "Close split view",
                  onClick: (ev) => {
                    ev.stopPropagation();
                    split = null;
                    renderBody();
                    renderTabs();
                    saveSoon();
                  },
                },
                iconEl("close", 12),
              ),
            ]
          : []),
      );

    const leftBody = h("div", { class: "rdb-split-content" }, pTab.el ?? h("div"));
    const rightBody = h("div", { class: "rdb-split-content" }, sTab.el ?? h("div"));
    const leftPane = h(
      "div",
      { class: `rdb-split-pane${split.focus === "primary" ? " is-focused" : ""}` },
      makePaneHead(pTab, "primary"),
      leftBody,
    );
    const rightPane = h(
      "div",
      { class: `rdb-split-pane${split.focus === "secondary" ? " is-focused" : ""}` },
      makePaneHead(sTab, "secondary"),
      rightBody,
    );
    const paneSplitter = h("div", {
      class: "rdb-pane-splitter",
      role: "separator",
      title: "Drag to resize split panes (double-click to reset)",
    });

    const applyRatio = (): void => {
      if (!split) return;
      leftPane.style.flex = `0 0 ${Math.round(split.ratio * 1000) / 10}%`;
    };
    applyRatio();

    const setFocus = (side: "primary" | "secondary"): void => {
      if (!split || split.focus === side) return;
      split.focus = side;
      leftPane.classList.toggle("is-focused", side === "primary");
      rightPane.classList.toggle("is-focused", side === "secondary");
    };
    leftPane.addEventListener("pointerdown", () => setFocus("primary"));
    rightPane.addEventListener("pointerdown", () => setFocus("secondary"));

    paneSplitter.addEventListener("dblclick", () => {
      if (!split) return;
      split.ratio = 0.5;
      applyRatio();
      saveSoon();
    });
    paneSplitter.addEventListener("pointerdown", (ev) => {
      if (!split) return;
      ev.preventDefault();
      paneSplitter.setPointerCapture(ev.pointerId);
      const total = Math.max(320, body.clientWidth);
      const startX = ev.clientX;
      const startW = leftPane.getBoundingClientRect().width;
      const move = (m: PointerEvent): void => {
        if (!split) return;
        split.ratio = Math.min(0.75, Math.max(0.25, (startW + (m.clientX - startX)) / total));
        applyRatio();
      };
      const up = (): void => {
        paneSplitter.removeEventListener("pointermove", move);
        paneSplitter.removeEventListener("pointerup", up);
        saveSoon();
      };
      paneSplitter.addEventListener("pointermove", move);
      paneSplitter.addEventListener("pointerup", up);
    });

    body.replaceChildren(h("div", { class: "rdb-split-panes" }, leftPane, paneSplitter, rightPane));
  }

  function openInSplit(key: string): void {
    const t = tabs.find((x) => x.key === key);
    if (!t) return;
    if (!active || active === key) {
      activate(key);
      return;
    }
    split = { secondary: key, ratio: split?.ratio ?? 0.5, focus: "secondary" };
    renderBody();
    renderTabs();
    saveSoon();
  }

  function swapSplit(): void {
    if (!split) return;
    const prevPrimary = active;
    active = split.secondary;
    split.secondary = prevPrimary;
    renderBody();
    renderTabs();
    const t = tabs.find((x) => x.key === active);
    ctx.setTitle(t ? `${title(t)} · RAST DB Studio` : "RAST DB Studio");
    saveSoon();
  }

  function toggleSplit(): void {
    if (split) {
      split = null;
      renderBody();
      renderTabs();
      saveSoon();
      return;
    }
    const other = tabs.find((t) => t.key !== active);
    if (active && other) {
      openInSplit(other.key);
      return;
    }
    if (active) {
      newEditor(undefined, undefined, undefined, "", true);
      return;
    }
    ctx.toast.info("Open a tab first to use split view");
  }

  /** Show tab `key`, or with "" the active one again (the part's home when none). */
  function activate(key: string): void {
    if (key && split) {
      if (key === split.secondary) {
        split.focus = "secondary";
        renderBody();
        renderTabs();
        return;
      }
      if (key === active) {
        split.focus = "primary";
        renderBody();
        renderTabs();
        return;
      }
      if (split.focus === "secondary" && active) {
        split.secondary = key;
        const st = tabs.find((x) => x.key === key);
        if (st) remember(st);
        renderBody();
        renderTabs();
        if (st?.editor) setTimeout(() => st.editor?.focus(), 0);
        saveSoon();
        return;
      }
    }
    if (key) active = key;
    const t = tabs.find((x) => x.key === active);
    if (!t) {
      active = "";
      split = null;
    }
    if (t) {
      remember(t);
      lastTab.set(t.place, t.key);
      if (t.place !== current && places.has(t.place)) {
        current = t.place;
        renderPlaces();
      }
      renderBody();
    } else {
      showHome();
    }
    renderTabs();
    renderTree();
    ctx.setTitle(t ? `${title(t)} · RAST DB Studio` : "RAST DB Studio");
    if (t?.editor) setTimeout(() => t.editor?.focus(), 0);
    saveSoon();
  }

  function closeTab(key: string): void {
    const i = tabs.findIndex((x) => x.key === key);
    if (i < 0) return;
    const [gone] = tabs.splice(i, 1);
    gone?.destroy?.();
    if (split && split.secondary === key) {
      const replacement = tabs.find((t) => t.key !== active);
      if (replacement) split.secondary = replacement.key;
      else split = null;
      renderBody();
      renderTabs();
      saveSoon();
      return;
    }
    if (active === key) {
      active = "";
      if (split) {
        active = split.secondary;
        const another = tabs.find((t) => t.key !== active);
        if (another) split.secondary = another.key;
        else split = null;
        activate(active);
        return;
      }
      // The next tab of the same part, else its home.
      const same = tabs.filter((t) => t.place === gone?.place);
      const next = same.find((t) => tabs.indexOf(t) >= i) ?? same[same.length - 1];
      activate(next?.key ?? "");
    } else {
      renderTabs();
      saveSoon();
    }
  }

  function renderTabs(): void {
    tabRow.hidden = tabs.length === 0;
    const both = admin;
    splitTabBtn.classList.toggle("is-on", split !== null);
    tabBar.replaceChildren(
      h("button", { class: `rdb-tab rdb-home-tab${active ? "" : " active"}`, type: "button", role: "tab", ariaSelected: !active, title: PLACE_LABEL[current], ariaLabel: PLACE_LABEL[current], onClick: () => { lastTab.delete(current); active = ""; split = null; activate(""); } }, iconEl("home")),
      ...tabs.map((t) => {
        const c = conn(t.place, t.connId);
        const isPrimary = t.key === active;
        const isSecondary = split?.secondary === t.key;
        const close = h("button", { class: "rdb-tab-close", type: "button", ariaLabel: `Close ${title(t)}`, tabIndex: -1, onClick: (e) => { e.stopPropagation(); closeTab(t.key); } }, iconEl("close", 12));
        const tab = h("div", {
          class: `rdb-tab${isPrimary ? " active" : ""}${isSecondary ? " is-split-secondary" : ""}${c?.kind ? ` rdb-tab-${c.kind}` : ""}`,
          role: "tab",
          tabIndex: 0,
          ariaSelected: isPrimary || isSecondary,
          title: both ? `${title(t)} · ${PLACE_LABEL[t.place]}` : title(t),
          onClick: () => activate(t.key),
        }, iconEl(tabIcon[t.kind], 13), h("span", { class: "rdb-tab-label" }, title(t)), ...(isSecondary ? [h("span", { class: "rdb-tag rdb-tab-split-tag" }, "2")] : []), ...(both && t.place === "server" ? [h("span", { class: "rdb-tab-place", title: PLACE_LABEL.server }, iconEl("monitor", 12))] : []), close);
        tab.addEventListener("auxclick", (e) => {
          if (e.button === 1) closeTab(t.key);
        });
        tab.addEventListener("keydown", (e) => {
          if (e.key === "Enter") activate(t.key);
          else if (e.key === "Delete") closeTab(t.key);
        });
        tab.addEventListener("contextmenu", (e) => {
          e.preventDefault();
          const idx = tabs.indexOf(t);
          contextMenu(e.clientX, e.clientY, [
            ...(!isSecondary && active && active !== t.key
              ? [{ label: "Open in split pane", icon: "pane", onClick: () => openInSplit(t.key) }]
              : []),
            ...(split
              ? [
                  { label: "Swap split panes", icon: "sort", onClick: () => swapSplit() },
                  {
                    label: "Close split view",
                    icon: "close",
                    onClick: () => {
                      split = null;
                      renderBody();
                      renderTabs();
                      saveSoon();
                    },
                  },
                ]
              : []),
            ...((!isSecondary && active && active !== t.key) || split ? ["separator" as const] : []),
            { label: "Close", onClick: () => closeTab(t.key) },
            { label: "Close others", onClick: () => { for (const x of tabs.filter((y) => y.key !== t.key)) closeTab(x.key); } },
            ...(idx >= 0 && idx < tabs.length - 1
              ? [{ label: "Close tabs to the right", onClick: () => { for (const x of tabs.slice(idx + 1)) closeTab(x.key); } }]
              : []),
            { label: "Close all", onClick: () => { for (const x of [...tabs]) closeTab(x.key); } },
          ]);
        });
        return tab;
      }),
    );
    tabBar.querySelector(".rdb-tab.active")?.scrollIntoView({ block: "nearest", inline: "nearest" });
    updateStatusBar();
  }

  // --- Home: recent tables and the part's connections
  function showHome(): void {
    if (disposed || active) return;
    split = null;
    body.replaceChildren(home());
    renderTabs();
  }

  function sectionTitle(text: string, ...aside: Array<Node | string>): HTMLElement {
    return h("div", { class: "rdb-section-title" }, h("h3", {}, text), ...(aside.length ? [h("div", { class: "rdb-section-aside" }, ...aside)] : []));
  }

  function home(): HTMLElement {
    const p = current;
    const place = here();
    const sections: HTMLElement[] = [];
    const head = h("div", { class: "rdb-home-head" },
      h("div", { class: "rdb-grow" }, h("h2", {}, PLACE_LABEL[p]), h("p", { class: "rdb-muted" }, p === "server" ? "This server's databases, and other servers RAST reaches." : p === "shared" ? "Server databases an administrator shared with your account." : admin ? "Yours alone: your MySQL, PostgreSQL, SQLite files in your home folder, and servers you connect to." : "Yours alone: your MySQL, PostgreSQL, and SQLite files in your home folder.")),
      h("button", { class: "btn btn-primary", type: "button", disabled: place.status !== "ready", onClick: () => newConnection(p) }, iconEl("plus"), "New connection"),
    );

    if (place.status !== "ready" && place.connections.length === 0) {
      const failed = place.status === "failed";
      if (!failed) {
        return h("div", { class: "rdb-home" }, head,
          h("div", { class: "rdb-starting" },
            h("span", { class: "rdb-spinner", ariaHidden: true }),
            h("span", { class: "rdb-muted" }, place.message || "Connecting…"),
          ),
        );
      }
      return h("div", { class: "rdb-home" }, head,
        h("div", { class: "rdb-starting failed" },
          h("p", {}, place.message),
          h("button", { class: "btn btn-sm", type: "button", onClick: () => void bootMine() }, "Try again"),
        ),
      );
    }

    const recents = recent.filter((r) => r.place === p && conn(p, r.connId));
    if (recents.length) {
      sections.push(h("section", { class: "rdb-section" },
        sectionTitle("Recent tables"),
        h("div", { class: "rdb-rows" }, ...recents.slice(0, 6).map((r) => {
          const c = conn(p, r.connId) as Connection;
          const info = tablesOf(p, r.connId, r.database)?.find((x) => x.name === r.table && x.schema === r.schema);
          return row({
            icon: r.kind === "view" ? "eye" : "grid",
            name: r.table,
            detail: c.engine === "sqlite" ? c.name : `${r.database} · ${c.name}`,
            end: info?.rowCount != null ? `${formatCount(info.rowCount)} rows` : formatDateTime(r.at),
            onOpen: () => openTable(p, r.connId, r.database, { schema: r.schema, name: r.table, kind: r.kind }),
            menu: () => tableMenu(p, c, r.database, info ?? { schema: r.schema, name: r.table, kind: r.kind, rowCount: null, sizeBytes: null }),
          });
        })),
      ));
    }

    // Each server's own databases, the way in to their tables.
    const dbRows: HTMLElement[] = [];
    for (const c of place.connections) {
      if (c.engine === "sqlite") continue;
      const list = place.dbs.get(c.id);
      if (!Array.isArray(list)) continue;
      for (const d of list.filter((x) => !x.protected)) {
        const ts = tablesOf(p, c.id, d.name);
        if (!ts && !place.tables.has(tkey(c.id, d.name))) void loadTables(p, c.id, d.name).then(() => showHome());
        dbRows.push(row({
          icon: "database",
          name: d.name,
          detail: c.name,
          end: ts ? `${formatCount(ts.length)} ${ts.length === 1 ? "table" : "tables"}` : d.sizeBytes ? formatBytes(d.sizeBytes) : "",
          onOpen: () => openTab({ place: p, kind: "database", connId: c.id, database: d.name }),
          menu: () => databaseMenu(p, c, d.name, false),
        }));
      }
    }
    if (dbRows.length) {
      sections.push(h("section", { class: "rdb-section" }, sectionTitle("Databases"), h("div", { class: "rdb-rows" }, ...dbRows.slice(0, 12))));
    }

    const extra: HTMLElement[] = [];
    if (p === "mine" && myMysql && !place.connections.some((c) => c.id === "my-mysql")) {
      if (myMysql.installed && myMysql.allowed) {
        const start = h("button", { class: "btn btn-sm", type: "button" }, "Start");
        start.addEventListener("click", () => void startMyMysql(start));
        extra.push(row({ badge: engineBadge("mysql"), name: "My MySQL", detail: "A MySQL server of your own, in your home folder", end: start }));
      } else if (!myMysql.installed && admin) {
        extra.push(row({ badge: engineBadge("mysql"), name: "MySQL", detail: "A MySQL server for each account, from App Center", end: h("button", { class: "btn btn-sm", type: "button", onClick: () => ctx.openApp("packages") }, "App Center") }));
      }
    }
    if (p === "mine" && myPostgres && (!myPostgres.running || !place.connections.some((c) => c.id === "my-postgres"))) {
      if (myPostgres.installed) {
        const start = h("button", { class: "btn btn-sm", type: "button" }, "Start");
        start.addEventListener("click", () => void startMyPostgres(start));
        extra.push(row({ badge: engineBadge("postgres"), name: "My PostgreSQL", detail: "A private PostgreSQL server in your home folder (Unix socket only)", end: start }));
      } else if (admin) {
        extra.push(row({ badge: engineBadge("postgres"), name: "PostgreSQL", detail: "Install PostgreSQL from App Center → Developer tools for per-account Postgres", end: h("button", { class: "btn btn-sm", type: "button", onClick: () => ctx.openApp("packages") }, "App Center") }));
      }
    }

    if (place.connections.length || extra.length) {
      sections.push(h("section", { class: "rdb-section" },
        sectionTitle("Connections", ...(p === "server" ? [h("button", { class: "btn btn-sm btn-ghost", type: "button", onClick: () => void localServers("server", false) }, "Add this server's databases")] : [])),
        h("div", { class: "rdb-rows" }, ...place.connections.map((c) => {
          const list = place.dbs.get(c.id);
          const own = Array.isArray(list) ? list.filter((d) => !d.protected).length : 0;
          const count = Array.isArray(list) && c.engine !== "sqlite" ? `${formatCount(own)} ${own === 1 ? "database" : "databases"}` : "";
          if (list === undefined && c.engine !== "sqlite") void loadDatabases(p, c.id).then(() => showHome());
          return row({
            badge: engineBadge(c.engine),
            name: c.name,
            dot: c.kind ? kindDot(c) : undefined,
            detail: describe(c),
            end: typeof list === "string" ? h("span", { class: "rdb-bad", title: list }, "Unreachable") : count,
            onOpen: () => openTab(c.engine === "sqlite" ? { place: p, kind: "database", connId: c.id, database: "main" } : { place: p, kind: "server", connId: c.id }),
            menu: () => connectionMenu(p, c),
          });
        }), ...extra),
      ));
    } else {
      sections.push(h("section", { class: "rdb-section rdb-first" },
        h("p", {}, p === "server" ? "Add this server's own MySQL and PostgreSQL, or connect to another server." : admin ? "Open a SQLite file from your home folder, or connect to a server." : "Open a SQLite file from your home folder, or make a new one."),
        h("div", { class: "rdb-actions" },
          ...(p === "server" ? [h("button", { class: "btn btn-primary", type: "button", onClick: () => void localServers("server", false) }, "Add this server's databases")] : []),
          h("button", { class: `btn${p === "server" ? "" : " btn-primary"}`, type: "button", onClick: () => newConnection(p) }, iconEl("plus"), "New connection"),
        ),
      ));
    }

    sections.push(h("p", { class: "rdb-keys rdb-muted" },
      h("kbd", {}, "Ctrl K"), " go to a table   ", h("kbd", {}, "Ctrl ]"), " new SQL editor   ", h("kbd", {}, "Ctrl \\"), " split panes   ", h("kbd", {}, "Ctrl B"), " tree"));
    head.querySelector<HTMLButtonElement>(".btn-primary")?.toggleAttribute("hidden", place.connections.length === 0 && !extra.length);
    return h("div", { class: "rdb-home" }, head, ...sections);
  }

  function row(o: { icon?: string; badge?: HTMLElement; dot?: HTMLElement; name: string; detail?: string; end?: Node | string; onOpen?: () => void; menu?: () => Array<ContextMenuItem | "separator"> }): HTMLElement {
    const el = h(o.onOpen ? "button" : "div", { class: `rdb-row${o.onOpen ? " is-link" : ""}`, ...(o.onOpen ? { type: "button", onClick: o.onOpen } : {}) } as never,
      h("span", { class: "rdb-row-lead" }, o.badge ?? iconEl(o.icon ?? "grid", 15)),
      h("span", { class: "rdb-row-main" }, h("span", { class: "rdb-row-name" }, o.name, o.dot ?? ""), o.detail ? h("span", { class: "rdb-row-detail" }, o.detail) : ""),
      h("span", { class: "rdb-row-end" }, o.end ?? ""),
    ) as HTMLElement;
    if (o.menu) {
      el.addEventListener("contextmenu", (e) => {
        e.preventDefault();
        contextMenu(e.clientX, e.clientY, (o.menu as () => Array<ContextMenuItem | "separator">)());
      });
    }
    return el;
  }

  // --- A connection's databases
  function serverView(p: PlaceId, c: Connection): { el: HTMLElement; refresh: () => Promise<void> } {
    const info = h("span", { class: "rdb-muted" }, describe(c));
    const listBody = h("div", { class: "rdb-rows" });
    const el = h("div", { class: "rdb-page" },
      h("div", { class: "rdb-page-head" },
        h("div", { class: "rdb-grow" }, h("h2", {}, engineBadge(c.engine), c.name, kindDot(c)), info),
        h("button", { class: "btn btn-sm btn-primary", type: "button", disabled: c.readOnly, onClick: () => void newDatabase(p, c) }, iconEl("plus"), "New database"),
        h("button", { class: "btn btn-sm", type: "button", onClick: () => newEditor(p, c.id, c.database) }, "SQL"),
        h("button", { class: "btn btn-sm", type: "button", onClick: () => openTab({ place: p, kind: "users", connId: c.id }) }, "Users"),
        h("button", { class: "btn btn-sm", type: "button", onClick: () => openTab({ place: p, kind: "sessions", connId: c.id }) }, "Sessions"),
        h("button", { class: "btn btn-sm", type: "button", onClick: () => backUpFrom(p, c.id, c.database) }, "Back up"),
      ),
      listBody,
    );
    const refresh = async (): Promise<void> => {
      void at(p).api.test(c.id).then((a) => (info.textContent = `${a.version} · ${describe(c)}`)).catch((e) => (info.textContent = errorText(e)));
      await loadDatabases(p, c.id);
      const list = at(p).dbs.get(c.id);
      if (!Array.isArray(list)) {
        listBody.replaceChildren(h("pre", { class: "rdb-error-box" }, typeof list === "string" ? list : ""));
        return;
      }
      const sorted = [...list].sort((a, b) => Number(a.protected) - Number(b.protected) || a.name.localeCompare(b.name));
      listBody.replaceChildren(...sorted.map((d) => row({
        icon: "database",
        name: d.name,
        detail: d.protected ? "system" : "",
        end: d.sizeBytes ? formatBytes(d.sizeBytes) : "",
        onOpen: () => openTab({ place: p, kind: "database", connId: c.id, database: d.name }),
        menu: () => databaseMenu(p, c, d.name, d.protected),
      })));
      renderTree();
    };
    void refresh();
    return { el, refresh };
  }

  // --- A database's tables
  function databaseView(p: PlaceId, c: Connection, db: string): { el: HTMLElement; refresh: () => Promise<void> } {
    const search = h("input", { class: "input rdb-search", type: "search", placeholder: "Find a table", ariaLabel: "Find a table" });
    const listBody = h("div", { class: "rdb-table-list" });
    const count = h("span", { class: "rdb-muted" });
    const sqlite = c.engine === "sqlite";
    const el = h("div", { class: "rdb-page" },
      h("div", { class: "rdb-page-head" },
        h("div", { class: "rdb-grow" }, h("h2", {}, iconEl("database", 16), sqlite ? c.name : db), h("span", { class: "rdb-muted" }, sqlite ? c.filePath : c.name, " · ", count)),
        h("button", { class: "btn btn-sm btn-primary", type: "button", disabled: c.readOnly, onClick: () => newTable(p, c, db) }, iconEl("plus"), "New table"),
        h("button", { class: "btn btn-sm", type: "button", disabled: c.readOnly, onClick: () => void importInto(p, c, db, defaultSchema(c), "") }, "Import…"),
        h("button", { class: "btn btn-sm", type: "button", onClick: () => newQueryBuilder(p, c.id, db) }, "Query Builder"),
        h("button", { class: "btn btn-sm", type: "button", onClick: () => newEditor(p, c.id, db) }, "SQL"),
        h("button", { class: "btn btn-sm", type: "button", onClick: () => openTab({ place: p, kind: "erd", connId: c.id, database: db }) }, "Diagram"),
        h("button", { class: "btn btn-sm", type: "button", onClick: () => backUpFrom(p, c.id, db) }, "Back up"),
      ),
      h("div", { class: "rdb-toolbar" }, search),
      listBody,
    );
    let items: TableInfo[] = [];
    const draw = (): void => {
      const q = search.value.trim().toLowerCase();
      const shown = items.filter((t) => !q || t.name.toLowerCase().includes(q) || t.schema.toLowerCase().includes(q));
      count.textContent = `${formatCount(items.length)} ${items.length === 1 ? "table" : "tables"}`;
      if (!items.length) {
        listBody.replaceChildren(h("div", { class: "rdb-first" },
          h("p", {}, "Ready for its first table."),
          h("div", { class: "rdb-actions" },
            h("button", { class: "btn btn-primary", type: "button", disabled: c.readOnly, onClick: () => newTable(p, c, db) }, iconEl("plus"), "New table"),
            h("button", { class: "btn", type: "button", disabled: c.readOnly, onClick: () => void importInto(p, c, db, defaultSchema(c), "") }, "Import CSV / JSON / SQL"),
          )));
        return;
      }
      const showSchema = new Set(items.map((t) => t.schema)).size > 1;
      listBody.replaceChildren(h("table", { class: "rdb-list" },
        h("thead", {}, h("tr", {}, h("th", {}, "Table"), h("th", { class: "num" }, "Rows"), h("th", { class: "num" }, "Size"))),
        h("tbody", {}, ...shown.map((t) => {
          const tr = h("tr", { tabIndex: 0, onClick: () => openTable(p, c.id, db, t) },
            h("td", {}, h("span", { class: "rdb-list-name" }, iconEl(t.kind === "view" ? "eye" : "grid"), showSchema ? h("span", { class: "rdb-muted" }, `${t.schema}.`) : "", t.name, t.kind === "view" ? h("span", { class: "rdb-tag" }, "view") : "")),
            h("td", { class: "num" }, t.rowCount !== null ? formatCount(t.rowCount) : ""),
            h("td", { class: "num" }, t.sizeBytes ? formatBytes(t.sizeBytes) : ""),
          );
          tr.addEventListener("keydown", (e) => {
            if (e.key === "Enter") openTable(p, c.id, db, t);
          });
          tr.addEventListener("contextmenu", (e) => {
            e.preventDefault();
            contextMenu(e.clientX, e.clientY, tableMenu(p, c, db, t));
          });
          return tr;
        })),
      ));
    };
    search.addEventListener("input", draw);
    const refresh = async (): Promise<void> => {
      await loadTables(p, c.id, db);
      const list = at(p).tables.get(tkey(c.id, db));
      if (typeof list === "string") {
        listBody.replaceChildren(h("pre", { class: "rdb-error-box" }, list));
        return;
      }
      items = list ?? [];
      draw();
    };
    void refresh();
    return { el, refresh };
  }

  // --- History tab
  function historyView(p: PlaceId): { el: HTMLElement; refresh: () => Promise<void> } {
    const api = at(p).api;
    const search = h("input", { class: "input rdb-search", type: "search", placeholder: "Search history" });
    const listBody = h("div", { class: "rdb-history" });
    let items: HistoryEntry[] = [];
    const draw = (): void => {
      const q = search.value.trim().toLowerCase();
      const shown = items.filter((x) => !q || x.sql.toLowerCase().includes(q) || x.connectionName.toLowerCase().includes(q));
      listBody.replaceChildren(...(shown.length ? shown.slice(0, 500).map((x) => h("div", { class: `rdb-history-row${x.ok ? "" : " failed"}` },
        h("div", { class: "rdb-history-meta" },
          h("span", {}, formatDateTime(x.ranAt * 1000)),
          h("span", {}, `${x.connectionName}${x.database ? ` · ${x.database}` : ""}`),
          ...(p === "server" ? [h("span", {}, x.user)] : []),
          h("span", { class: x.ok ? "" : "rdb-bad" }, x.ok ? `${x.elapsedMs} ms` : "failed"),
          h("span", { class: "rdb-grow" }),
          h("button", { class: "btn btn-sm", type: "button", disabled: !conn(p, x.connectionId), onClick: () => newEditor(p, x.connectionId, x.database, x.sql) }, "Open in editor"),
          h("button", { class: "btn btn-sm btn-ghost", type: "button", onClick: () => void navigator.clipboard?.writeText(x.sql).then(() => ctx.toast.success("Copied")) }, "Copy"),
        ),
        h("pre", { class: "rdb-history-sql" }, x.sql.length > 1200 ? `${x.sql.slice(0, 1200)}…` : x.sql),
      )) : [h("div", { class: "rdb-empty-note" }, q ? "0 statements match." : "Statements run in SQL editors show here.")]));
    };
    search.addEventListener("input", draw);
    const clear = h("button", { class: "btn btn-sm btn-ghost", type: "button" }, "Clear history");
    clear.addEventListener("click", async () => {
      if (!(await confirmDialog({ title: "Clear the SQL history?", message: "Every saved statement goes from the list.", confirmLabel: "Clear", danger: true, within: ctx.root }))) return;
      try {
        await api.clearHistory();
        items = [];
        draw();
      } catch (error) {
        ctx.toast.error(errorText(error));
      }
    });
    const el = h("div", { class: "rdb-page" }, h("div", { class: "rdb-page-head" }, h("div", { class: "rdb-grow" }, h("h2", {}, "SQL history"), h("span", { class: "rdb-muted" }, PLACE_LABEL[p])), search, clear), listBody);
    const refresh = async (): Promise<void> => {
      try {
        items = await api.history();
        draw();
      } catch (error) {
        listBody.replaceChildren(h("pre", { class: "rdb-error-box" }, errorText(error)));
      }
    };
    void refresh();
    return { el, refresh };
  }

  // --- Go to a table
  let jumpItems: JumpEntry[] = [];
  let jumpIndex = 0;
  let jumpReading = false;

  function jumpEntries(): JumpEntry[] {
    const out: JumpEntry[] = [];
    const placeOrder = [current, ...([...places.keys()].filter((k) => k !== current))];
    for (const p of placeOrder) {
      const place = places.get(p);
      if (!place) continue;
      for (const c of place.connections) {
        out.push({ place: p, kind: "connection", name: c.name, path: describe(c), connId: c.id, database: "", schema: "", tableKind: "", rows: null, engine: c.engine });
        const list = place.dbs.get(c.id);
        if (!Array.isArray(list)) continue;
        for (const d of list) {
          if (c.engine !== "sqlite") out.push({ place: p, kind: "database", name: d.name, path: c.name, connId: c.id, database: d.name, schema: "", tableKind: "", rows: null, engine: c.engine });
          for (const t of tablesOf(p, c.id, d.name) ?? []) {
            out.push({ place: p, kind: "table", name: t.name, path: c.engine === "sqlite" ? c.name : `${d.name} · ${c.name}`, connId: c.id, database: d.name, schema: t.schema, tableKind: t.kind, rows: t.rowCount, engine: c.engine });
          }
        }
      }
    }
    return out;
  }

  /** Read the tables of every database (system ones aside), a few at a time. */
  async function readEverything(): Promise<void> {
    if (jumpReading) return;
    jumpReading = true;
    try {
      for (const p of admin ? (["mine", "server"] as PlaceId[]) : (["mine"] as PlaceId[])) {
        const place = places.get(p);
        if (!place || place.status !== "ready") continue;
        await Promise.all(place.connections.filter((c) => !place.dbs.has(c.id)).map((c) => loadDatabases(p, c.id)));
        const wanted: Array<[Connection, string]> = [];
        for (const c of place.connections) {
          const list = place.dbs.get(c.id);
          if (!Array.isArray(list)) continue;
          for (const d of list) if (!d.protected && !place.tables.has(tkey(c.id, d.name))) wanted.push([c, d.name]);
        }
        const queue = wanted.slice(0, MAX_JUMP_DATABASES);
        const worker = async (): Promise<void> => {
          for (let next = queue.shift(); next && !disposed; next = queue.shift()) {
            await loadTables(p, next[0].id, next[1]);
            if (!jumpList.hidden) drawJump();
          }
        };
        await Promise.all([worker(), worker(), worker()]);
      }
    } finally {
      jumpReading = false;
      if (!jumpList.hidden) drawJump();
    }
  }

  function openJump(): void {
    if (!jumpList.hidden) return;
    jumpList.hidden = false;
    jump.classList.add("is-open");
    jumpBox.setAttribute("aria-expanded", "true");
    jumpIndex = 0;
    drawJump();
    void readEverything();
  }

  function closeJump(): void {
    if (jumpList.hidden) return;
    jumpList.hidden = true;
    jump.classList.remove("is-open");
    jumpBox.setAttribute("aria-expanded", "false");
    jumpBox.removeAttribute("aria-activedescendant");
  }

  function drawJump(): void {
    const q = jumpBox.value.trim();
    const both = admin;
    if (!q) {
      // Recent tables first, then what the part has.
      const recents: JumpEntry[] = recent.filter((r) => places.get(r.place) && conn(r.place, r.connId)).map((r) => {
        const c = conn(r.place, r.connId) as Connection;
        const info = tablesOf(r.place, r.connId, r.database)?.find((x) => x.name === r.table && x.schema === r.schema);
        return { place: r.place, kind: "table", name: r.table, path: c.engine === "sqlite" ? c.name : `${r.database} · ${c.name}`, connId: r.connId, database: r.database, schema: r.schema, tableKind: r.kind, rows: info?.rowCount ?? null, engine: c.engine };
      });
      jumpItems = [...recents, ...jumpEntries().filter((e) => e.kind === "table" && !recents.some((r) => r.place === e.place && r.connId === e.connId && r.database === e.database && r.name === e.name))].slice(0, 12);
    } else {
      jumpItems = jumpMatches(jumpEntries(), q, 40);
    }
    jumpIndex = Math.min(jumpIndex, Math.max(0, jumpItems.length - 1));
    const rows: HTMLElement[] = [];
    let lastPlace: PlaceId | null = null;
    jumpItems.forEach((e, i) => {
      if (both && e.place !== lastPlace) {
        rows.push(h("div", { class: "rdb-jump-group", role: "presentation" }, PLACE_LABEL[e.place]));
        lastPlace = e.place;
      }
      const item = h("div", {
        class: `rdb-jump-item${i === jumpIndex ? " is-active" : ""}`,
        id: `rdb-jump-${i}`,
        role: "option",
        ariaSelected: i === jumpIndex,
      },
        h("span", { class: "rdb-jump-lead" }, e.kind === "connection" ? engineBadge(e.engine) : iconEl(e.kind === "database" ? "database" : e.tableKind === "view" ? "eye" : "grid", 15)),
        h("span", { class: "rdb-jump-name" }, ...highlight(e.name, q)),
        h("span", { class: "rdb-jump-path" }, e.path),
        h("span", { class: "rdb-jump-end" }, e.rows !== null ? `${formatCount(e.rows)} ${e.rows === 1 ? "row" : "rows"}` : e.kind === "database" ? "database" : e.kind === "connection" ? "connection" : ""),
      );
      // Pressed, not clicked: the field keeps focus until the tab opens.
      item.addEventListener("mousedown", (ev) => {
        ev.preventDefault();
        chooseJump(i);
      });
      item.addEventListener("mousemove", () => {
        if (jumpIndex === i) return;
        jumpIndex = i;
        markJump();
      });
      rows.push(item);
    });
    const known = places.size > 0 && [...places.values()].some((p) => p.connections.length);
    const status = jumpReading ? "Reading tables…" : !jumpItems.length ? (q ? `0 tables named like “${q}”` : known ? "Your tables show here" : "Add a connection to see its tables here") : "";
    jumpList.replaceChildren(...rows, ...(status ? [h("div", { class: "rdb-jump-status" }, status)] : []));
    markJump();
  }

  function markJump(): void {
    jumpList.querySelectorAll<HTMLElement>(".rdb-jump-item").forEach((el) => {
      const on = el.id === `rdb-jump-${jumpIndex}`;
      el.classList.toggle("is-active", on);
      el.setAttribute("aria-selected", String(on));
      if (on) {
        el.scrollIntoView({ block: "nearest" });
        jumpBox.setAttribute("aria-activedescendant", el.id);
      }
    });
  }

  function highlight(text: string, q: string): Array<Node | string> {
    const i = q ? text.toLowerCase().indexOf(q.toLowerCase()) : -1;
    if (i < 0) return [text];
    return [text.slice(0, i), h("mark", {}, text.slice(i, i + q.length)), text.slice(i + q.length)];
  }

  function chooseJump(i: number): void {
    const e = jumpItems[i];
    if (!e) return;
    closeJump();
    jumpBox.value = "";
    jumpBox.blur();
    if (e.kind === "table") openTable(e.place, e.connId, e.database, { schema: e.schema, name: e.name, kind: e.tableKind });
    else if (e.kind === "database") openTab({ place: e.place, kind: "database", connId: e.connId, database: e.database });
    else {
      const c = conn(e.place, e.connId);
      openTab(c?.engine === "sqlite" ? { place: e.place, kind: "database", connId: e.connId, database: "main" } : { place: e.place, kind: "server", connId: e.connId });
    }
  }

  jumpBox.addEventListener("focus", () => openJump());
  jumpBox.addEventListener("input", () => {
    jumpIndex = 0;
    openJump();
    drawJump();
  });
  jumpBox.addEventListener("blur", () => window.setTimeout(closeJump, 120));
  jumpBox.addEventListener("keydown", (event) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!jumpItems.length) return;
      jumpIndex = (jumpIndex + (event.key === "ArrowDown" ? 1 : -1) + jumpItems.length) % jumpItems.length;
      markJump();
    } else if (event.key === "Enter") {
      event.preventDefault();
      chooseJump(jumpIndex);
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      jumpBox.value = "";
      closeJump();
      jumpBox.blur();
    }
  });

  // --- Saved state
  let saveTimer = 0;
  function saveSoon(): void {
    if (!loaded) return;
    window.clearTimeout(saveTimer);
    saveTimer = window.setTimeout(save, 500);
  }
  function save(): void {
    const secondaryIdx = split ? tabs.findIndex((t) => t.key === split!.secondary) : -1;
    const state: SavedState = {
      tabs: tabs.map((t) => ({ place: t.place, kind: t.kind, connId: t.connId, database: t.database, schema: t.schema, table: t.table, tableKind: t.tableKind, text: t.text.slice(0, MAX_SAVED_TEXT) })),
      active: tabs.findIndex((t) => t.key === active),
      open: [...open].slice(0, 300),
      place: current,
      tree: treeShown,
      recent,
      ...(split && secondaryIdx >= 0 ? { split: { secondary: secondaryIdx, ratio: split.ratio } } : {}),
    };
    ctx.saveState(state);
  }

  function restore(params: unknown): void {
    const state = params as Partial<SavedState> | null;
    if (!state || !Array.isArray(state.tabs)) return;
    for (const old of tabs) old.destroy?.();
    tabs.splice(0, tabs.length);
    split = null;
    if (Array.isArray(state.open)) for (const k of state.open) if (typeof k === "string" && k.includes("|")) open.add(k);
    if (Array.isArray(state.recent)) recent = state.recent.filter((r) => r && typeof r.table === "string" && places.has(r.place)).slice(0, MAX_RECENT);
    if (state.place && places.has(state.place)) current = state.place;
    for (const spec of state.tabs.slice(0, 30)) {
      if (!spec || typeof spec !== "object" || typeof spec.kind !== "string") continue;
      // Tabs saved by 0.3.0 were this server's.
      const place: PlaceId = spec.place === "mine" || spec.place === "shared" || spec.place === "server" ? spec.place : "server";
      if (!places.has(place)) continue;
      if (spec.kind !== "backups" && spec.kind !== "history" && spec.kind !== "diff" && !conn(place, spec.connId)) continue;
      const t: Tab = { ...spec, place, key: `t${++tabSeq}`, el: null, refresh: null, editor: null, tableView: null, backUp: null, destroy: null };
      tabs.push(t);
      build(t);
    }
    const pick = tabs[typeof state.active === "number" && state.active >= 0 ? Math.min(state.active, tabs.length - 1) : -1];
    active = "";
    renderPlaces();
    activate(pick?.key ?? "");
    if (state.split && typeof state.split.secondary === "number" && pick) {
      const sec = tabs[state.split.secondary];
      if (sec && sec.key !== pick.key) {
        const ratio = typeof state.split.ratio === "number" ? Math.min(0.75, Math.max(0.25, state.split.ratio)) : 0.5;
        split = { secondary: sec.key, ratio, focus: "primary" };
        renderBody();
        renderTabs();
      }
    }
    showTree(state.tree !== false);
  }

  function applyDeepLink(raw: unknown): boolean {
    const dl = (raw as { deepLink?: DbDeepLink } | null)?.deepLink;
    if (!dl || typeof dl.database !== "string" || !dl.database) return false;
    const targetPlace: PlaceId = dl.place === "server" && places.has("server") ? "server" : "mine";
    current = targetPlace;
    renderPlaces();
    const list = at(targetPlace).connections;
    const c = list.find((x) => x.local && x.engine === "mysql") ?? list.find((x) => x.local) ?? list[0];
    if (!c) return false;
    open.add(okey(targetPlace, `c:${c.id}`));
    open.add(okey(targetPlace, `d:${c.id}:${dl.database}`));
    if (dl.action === "sql") {
      newEditor(targetPlace, c.id, dl.database);
    } else if (dl.action === "builder") {
      newQueryBuilder(targetPlace, c.id, dl.database);
    } else if (dl.action === "erd") {
      openTab({ place: targetPlace, kind: "erd", connId: c.id, database: dl.database });
    } else if (dl.action === "table" && dl.table) {
      openTable(targetPlace, c.id, dl.database, { schema: dl.schema || defaultSchema(c), name: dl.table, kind: "table" });
    } else {
      openTab({ place: targetPlace, kind: "database", connId: c.id, database: dl.database });
    }
    return true;
  }

  ctx.onPlace((params) => {
    if (!applyDeepLink(params)) restore(params);
  });
  ctx.onReopen((params) => {
    if (loaded) applyDeepLink(params);
  });

  const offChanged = ctx.events.on("db.changed", (event) => {
    const what = (event.data as { what?: unknown } | null)?.what;
    if (typeof what === "string" && places.has("server")) changed("server", what);
  });
  const offResync = ctx.events.onResync(() => {
    for (const p of places.keys()) resync(p);
  });

  // --- Start
  async function bootMine(): Promise<void> {
    const mine = at("mine");
    mine.status = "starting";
    mine.message = "";
    if (current === "mine" && !active) showHome();
    renderTree();
    const [ok] = await Promise.all([startMine(), readMyMysql()]);
    if (!ok || disposed) return;
    listenMine();
    checkServerVersion("mine");
    await readMyPostgres();
    await loadConnections("mine");
    await localServers("mine", true);
  }

  async function bootShared(): Promise<void> {
    const shared = at("shared");
    try {
      shared.connections = await shared.api.connections();
      shared.status = "ready";
      renderPlaces();
      if (current === "shared") {
        renderTree();
        if (!active) showHome();
      }
    } catch {
      shared.connections = [];
      shared.status = "ready";
      renderPlaces();
    }
  }

  async function bootServer(): Promise<void> {
    const server = at("server");
    checkServerVersion("server");
    await loadConnections("server");
    server.status = "ready";
    const hasLocalMy = server.connections.some((c) => c.local && c.engine === "mysql");
    const hasLocalPg = server.connections.some((c) => c.local && c.engine === "postgres");
    if (!hasLocalMy || !hasLocalPg) {
      try {
        const found = await server.api.discover();
        if ((found.postgresListening && !hasLocalPg) || (found.mysqlListening && !hasLocalMy)) {
          await localServers("server", true);
        }
      } catch {
        // The list stays as it is; "Add this server's databases" tries again.
      }
    }
  }

  void (async () => {
    const saved = ctx.params as Partial<SavedState> | null;
    try {
      const me = await ctx.api.get<{ user?: { role?: string } }>("/api/auth/me");
      admin = me.user?.role === "admin";
    } catch {
      admin = false;
    }
    if (disposed) return;
    if (admin) places.set("server", makePlace("server"));
    if (saved?.place && places.has(saved.place)) current = saved.place;
    else if (admin && (saved?.tabs ?? []).some((t) => t?.place === "server")) current = "server";
    renderPlaces();
    showTree(saved?.tree !== false);

    // Boot parts in parallel; do not block "This server" on "My databases" container startup.
    const mine = bootMine();
    void bootShared();
    const wantServerFirst = admin && (current === "server" || (saved?.tabs ?? []).some((t) => t?.place !== "mine"));
    if (admin) await bootServer();
    if (disposed) return;

    if (wantServerFirst) {
      loaded = true;
      if (open.size === 0) for (const p of places.values()) for (const c of p.connections) if (c.local) open.add(okey(p.id, `c:${c.id}`));
      restore(ctx.params);
      applyDeepLink(ctx.params);
      if (!tabs.length) activate("");
      renderTree();
      // Once "My databases" finishes booting in the background, refresh its tree/home/tabs quietly.
      void mine.then(() => {
        if (disposed) return;
        const minePlace = at("mine");
        for (const c of minePlace.connections) if (c.local) open.add(okey("mine", `c:${c.id}`));
        renderTree();
        if (!active && current === "mine") showHome();
      });
    } else {
      await mine;
      if (disposed) return;
      loaded = true;
      if (open.size === 0) for (const p of places.values()) for (const c of p.connections) if (c.local) open.add(okey(p.id, `c:${c.id}`));
      restore(ctx.params);
      applyDeepLink(ctx.params);
      if (!tabs.length) activate("");
      renderTree();
    }
    // A window just opened takes the keyboard, so Ctrl+K works at once.
    if (!ctx.params && !ctx.root.contains(document.activeElement)) ctx.root.focus({ preventScroll: true });
  })();

  return {
    destroy: () => {
      disposed = true;
      for (const t of tabs) t.destroy?.();
      mineEvents?.close();
      offChanged();
      offResync();
      window.clearTimeout(saveTimer);
      window.clearTimeout(flushTimer);
    },
  };
}
