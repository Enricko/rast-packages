// RAST DB Studio's window: the connections as a tree on the left
// (connection → database → schema → table), and tabs on the right: SQL
// editors, tables, ER diagrams, a server's databases and users, backups and
// the SQL history. Every change made anywhere shows here live (`db.changed`
// events), and the open tabs are kept with the window.

import type { AppContext, AppInstance } from "../../core/app";
import { h } from "../../core/dom";
import { formatBytes, formatCount, formatDateTime } from "../../core/format";
import { iconEl as sdkIcon } from "../../core/icons";
import { confirmDialog, contextMenu, modal, promptDialog, type ContextMenuItem } from "../../core/ui";
import { dbApi, type Connection, type DatabaseInfo, type HistoryEntry, type NewColumn, type TableInfo } from "./api";
import { backupsView } from "./backups-view";
import { ENGINES, engineBadge, errorText, field, input, kindDot } from "./common";
import { connectionDialog } from "./connection-form";
import { erdView } from "./erd-view";
import { importCsv } from "./import-dialog";
import { forgetMaps, sqlEditor, type SqlEditor } from "./sql-editor";
import { tableView } from "./table-view";
import { usersView } from "./users-view";

type TabKind = "sql" | "table" | "erd" | "server" | "users" | "backups" | "history";

/** What a tab is about: kept with the window. */
interface TabSpec {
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
  backUp: (() => void) | null;
}

interface SavedState {
  tabs: TabSpec[];
  active: number;
  open: string[];
}

const MAX_SAVED_TEXT = 200_000;
const MAX_TREE_TABLES = 400;

export function mountDb(ctx: AppContext): AppInstance {
  const api = dbApi(ctx.api);
  let disposed = false;
  let connections: Connection[] = [];
  const dbs = new Map<string, DatabaseInfo[] | string>();
  const tables = new Map<string, TableInfo[] | string>();
  const open = new Set<string>();
  const tabs: Tab[] = [];
  let active = "";
  let filter = "";
  let tabSeq = 0;
  let loaded = false;

  ctx.root.classList.add("rdb");

  // --- Layout
  const filterBox = h("input", { class: "input rdb-filter", type: "search", placeholder: "Filter", ariaLabel: "Filter connections and tables" });
  const tree = h("div", { class: "rdb-tree", role: "tree" });
  const side = h("aside", { class: "rdb-side" },
    h("div", { class: "rdb-side-bar" },
      h("button", { class: "btn btn-sm btn-primary", type: "button", title: "New connection", onClick: () => newConnection() }, iconEl("plus"), "Connect"),
      h("button", { class: "btn btn-sm", type: "button", title: "Add this server's own MySQL and PostgreSQL", onClick: () => void localServers(false) }, "This server"),
    ),
    filterBox,
    tree,
  );
  const tabBar = h("div", { class: "rdb-tabs", role: "tablist" });
  const tabTools = h("div", { class: "rdb-tab-tools" },
    h("button", { class: "btn btn-sm btn-ghost", type: "button", title: "New SQL editor (Ctrl+])", onClick: () => newEditor() }, "SQL"),
    h("button", { class: "btn btn-sm btn-ghost", type: "button", onClick: () => openTab({ kind: "backups" }) }, "Backups"),
    h("button", { class: "btn btn-sm btn-ghost", type: "button", onClick: () => openTab({ kind: "history" }) }, "History"),
  );
  const body = h("div", { class: "rdb-body" });
  const main = h("section", { class: "rdb-main" }, h("div", { class: "rdb-tab-row" }, tabBar, tabTools), body);
  const splitter = h("div", { class: "rdb-splitter", role: "separator", ariaLabel: "Resize the tree" });
  ctx.root.append(h("div", { class: "rdb-layout" }, side, splitter, main));

  // The tree's width follows the splitter.
  splitter.addEventListener("pointerdown", (event) => {
    splitter.setPointerCapture(event.pointerId);
    const startX = event.clientX;
    const startW = side.getBoundingClientRect().width;
    const move = (e: PointerEvent): void => {
      side.style.width = `${Math.min(520, Math.max(180, startW + e.clientX - startX))}px`;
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
    if ((event.ctrlKey || event.metaKey) && event.key === "]") {
      event.preventDefault();
      newEditor();
    }
  });

  // --- Helpers
  const conn = (id: string): Connection | undefined => connections.find((c) => c.id === id);
  const tkey = (id: string, db: string): string => `${id}\u0000${db}`;
  const databaseNames = async (c: Connection): Promise<string[]> => {
    if (c.engine === "sqlite") return ["main"];
    let list = dbs.get(c.id);
    if (!Array.isArray(list)) {
      await loadDatabases(c.id);
      list = dbs.get(c.id);
    }
    if (!Array.isArray(list)) throw new Error(typeof list === "string" ? list : "The list of databases is on its way; try again in a moment");
    return list.map((d) => d.name);
  };
  /** Where a new editor or backup starts: the active tab's place, else the first connection. */
  const place = (): { connId: string; database: string } => {
    const t = tabs.find((x) => x.key === active);
    if (t && t.connId) return { connId: t.connId, database: t.database };
    const first = connections[0];
    return { connId: first?.id ?? "", database: first?.database ?? "" };
  };

  function iconEl(name: string): HTMLElement {
    const span = sdkIcon(name, 14);
    span.classList.add("rdb-icon");
    span.setAttribute("aria-hidden", "true");
    return span;
  }

  // --- Loading
  async function loadConnections(): Promise<void> {
    try {
      connections = await api.connections();
    } catch (error) {
      tree.replaceChildren(h("pre", { class: "rdb-error-box" }, errorText(error)));
      return;
    }
    for (const id of [...dbs.keys()]) if (!conn(id)) dbs.delete(id);
    renderTree();
    renderTabs();
  }

  async function loadDatabases(id: string): Promise<void> {
    const c = conn(id);
    if (!c) return;
    if (c.engine === "sqlite") {
      dbs.set(id, [{ name: "main", sizeBytes: null, protected: false }]);
      return;
    }
    try {
      dbs.set(id, await api.databases(id));
    } catch (error) {
      dbs.set(id, errorText(error));
    }
  }

  async function loadTables(id: string, db: string): Promise<void> {
    try {
      tables.set(tkey(id, db), await api.tables(id, db));
    } catch (error) {
      tables.set(tkey(id, db), errorText(error));
    }
  }

  async function localServers(silent: boolean): Promise<void> {
    try {
      const answer = await api.autoconnect();
      connections = answer.items;
      if (!silent) ctx.toast.success(answer.added ? `Added ${answer.added} of this server's databases` : "This server's databases are in the list");
      for (const c of connections.filter((x) => x.local)) open.add(`c:${c.id}`);
      await Promise.all(connections.filter((x) => x.local).map((c) => loadDatabases(c.id)));
      renderTree();
    } catch (error) {
      if (!silent) ctx.toast.error(errorText(error));
    }
  }

  // --- Tree
  function node(depth: number, label: Node | string, options: {
    key?: string;
    icon?: string;
    extra?: Node | null;
    title?: string;
    onClick?: () => void;
    onDblClick?: () => void;
    menu?: () => Array<ContextMenuItem | "separator">;
    active?: boolean;
  }): HTMLElement {
    const expandable = options.key !== undefined;
    const isOpen = expandable && open.has(options.key as string);
    const twisty = h("span", { class: `rdb-twisty${expandable ? "" : " leaf"}`, ariaHidden: true }, expandable ? (isOpen ? "▾" : "▸") : "");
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
      if (open.has(key)) open.delete(key);
      else open.add(key);
      saveSoon();
      renderTree();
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
      if (event.key === "Enter") (options.onDblClick ?? options.onClick ?? toggle)();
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

  function renderTree(): void {
    if (disposed) return;
    const rows: HTMLElement[] = [];
    if (loaded && connections.length === 0) {
      tree.replaceChildren(h("div", { class: "rdb-tree-empty" },
        h("p", {}, "Connect to PostgreSQL, MySQL, MariaDB or SQLite, here or on another server."),
        h("button", { class: "btn btn-sm btn-primary", type: "button", onClick: () => newConnection() }, "New connection"),
      ));
      return;
    }
    const folders = new Map<string, Connection[]>();
    for (const c of connections) {
      const f = c.folder || "";
      if (!folders.has(f)) folders.set(f, []);
      folders.get(f)?.push(c);
    }
    const names = [...folders.keys()].sort((a, b) => (a === "" ? -1 : b === "" ? 1 : a.localeCompare(b)));
    for (const f of names) {
      let depth = 0;
      if (f) {
        const fkey = `f:${f}`;
        if (!open.has(fkey) && !filter && !open.has(`f-closed:${f}`)) open.add(fkey);
        rows.push(node(0, f, { key: fkey, icon: "folder" }));
        if (!open.has(fkey) && !filter) continue;
        depth = 1;
      }
      for (const c of folders.get(f) ?? []) connectionRows(c, depth, rows);
    }
    tree.replaceChildren(...rows);
  }

  function connectionRows(c: Connection, depth: number, rows: HTMLElement[]): void {
    const ckey = `c:${c.id}`;
    const list = dbs.get(c.id);
    const childMatch = filter && Array.isArray(list) && list.some((d) => matches(d.name) || (tablesOf(c.id, d.name) ?? []).some((t) => matches(t.name)));
    if (!matches(c.name) && !childMatch) return;
    const label = h("span", { class: "rdb-conn-label" }, kindDot(c), engineBadge(c.engine), h("span", {}, c.name), c.readOnly ? h("span", { class: "rdb-tag" }, "read-only") : "");
    rows.push(node(depth, label, {
      key: ckey,
      title: c.engine === "sqlite" ? c.filePath : `${c.username}@${c.host}:${c.port}${c.ssh.enabled ? ` via ${c.ssh.host}` : ""}`,
      onClick: () => {
        toggleOpen(ckey);
        if (open.has(ckey) && !dbs.has(c.id)) void loadDatabases(c.id).then(renderTree);
      },
      onDblClick: () => openTab({ kind: "server", connId: c.id }),
      menu: () => connectionMenu(c),
    }));
    if (!open.has(ckey) && !filter) return;
    if (filter && !open.has(ckey) && !childMatch) return;
    if (list === undefined) {
      rows.push(h("div", { class: "rdb-node rdb-muted", style: `padding-left:${26 + depth * 14}px` }, "Loading…"));
      void loadDatabases(c.id).then(renderTree);
      return;
    }
    if (typeof list === "string") {
      rows.push(h("div", { class: "rdb-node rdb-node-error", style: `padding-left:${26 + depth * 14}px`, title: list }, list.length > 90 ? `${list.slice(0, 90)}…` : list));
      return;
    }
    if (c.engine === "sqlite") {
      tableRows(c, "main", depth + 1, rows);
      return;
    }
    for (const d of list) {
      const dkey = `d:${c.id}:${d.name}`;
      const ts = tablesOf(c.id, d.name);
      const inner = filter && (ts ?? []).some((t) => matches(t.name));
      if (filter && !matches(d.name) && !inner && !matches(c.name)) continue;
      rows.push(node(depth + 1, d.name, {
        key: dkey,
        icon: "database",
        title: d.sizeBytes ? formatBytes(d.sizeBytes) : "",
        extra: d.protected ? h("span", { class: "rdb-tag" }, "system") : null,
        onClick: () => {
          toggleOpen(dkey);
          if (open.has(dkey) && !tables.has(tkey(c.id, d.name))) void loadTables(c.id, d.name).then(renderTree);
        },
        onDblClick: () => newEditor(c.id, d.name),
        menu: () => databaseMenu(c, d.name, d.protected),
      }));
      if (open.has(dkey) || inner) tableRows(c, d.name, depth + 2, rows);
    }
  }

  function tablesOf(id: string, db: string): TableInfo[] | null {
    const t = tables.get(tkey(id, db));
    return Array.isArray(t) ? t : null;
  }

  function tableRows(c: Connection, db: string, depth: number, rows: HTMLElement[]): void {
    const list = tables.get(tkey(c.id, db));
    if (list === undefined) {
      rows.push(h("div", { class: "rdb-node rdb-muted", style: `padding-left:${20 + depth * 14}px` }, "Loading…"));
      void loadTables(c.id, db).then(renderTree);
      return;
    }
    if (typeof list === "string") {
      rows.push(h("div", { class: "rdb-node rdb-node-error", style: `padding-left:${20 + depth * 14}px`, title: list }, list.length > 90 ? `${list.slice(0, 90)}…` : list));
      return;
    }
    const shown = list.filter((t) => !filter || matches(t.name) || matches(db) || matches(c.name));
    if (shown.length === 0) {
      if (!filter) rows.push(h("div", { class: "rdb-node rdb-muted", style: `padding-left:${20 + depth * 14}px` }, "Empty database"));
      return;
    }
    const schemas = [...new Set(shown.map((t) => t.schema))];
    const grouped = c.engine === "postgres" && schemas.length > 1;
    for (const s of grouped ? schemas : [""]) {
      let d = depth;
      if (grouped) {
        const skey = `s:${c.id}:${db}:${s}`;
        if (!open.has(skey) && s === "public" && !open.has(`s-closed:${c.id}:${db}:${s}`)) open.add(skey);
        rows.push(node(depth, s, { key: skey, icon: "folder", onClick: () => toggleOpen(skey) }));
        if (!open.has(skey) && !filter) continue;
        d = depth + 1;
      }
      const items = grouped ? shown.filter((t) => t.schema === s) : shown;
      for (const t of items.slice(0, MAX_TREE_TABLES)) {
        const isActive = tabs.some((x) => x.key === active && x.kind === "table" && x.connId === c.id && x.database === db && x.table === t.name && x.schema === t.schema);
        rows.push(node(d, t.name, {
          icon: t.kind === "view" ? "eye" : "grid",
          active: isActive,
          title: [t.kind, t.rowCount !== null ? `${formatCount(t.rowCount)} rows` : "", t.sizeBytes ? formatBytes(t.sizeBytes) : ""].filter(Boolean).join(" · "),
          onClick: () => openTab({ kind: "table", connId: c.id, database: db, schema: t.schema, table: t.name, tableKind: t.kind }),
          menu: () => tableMenu(c, db, t),
        }));
      }
      if (items.length > MAX_TREE_TABLES) {
        rows.push(h("div", { class: "rdb-node rdb-muted", style: `padding-left:${20 + d * 14}px` }, `${formatCount(items.length - MAX_TREE_TABLES)} more: type in Filter`));
      }
    }
  }

  function toggleOpen(key: string): void {
    if (open.has(key)) {
      open.delete(key);
      if (key.startsWith("f:")) open.add(`f-closed:${key.slice(2)}`);
      if (key.startsWith("s:")) open.add(`s-closed:${key.slice(2)}`);
    } else {
      open.add(key);
      open.delete(`f-closed:${key.slice(2)}`);
      open.delete(`s-closed:${key.slice(2)}`);
    }
    saveSoon();
    renderTree();
  }

  // --- Menus
  function connectionMenu(c: Connection): Array<ContextMenuItem | "separator"> {
    const sql = c.engine !== "sqlite";
    return [
      { label: "New SQL editor", icon: "terminal", onClick: () => newEditor(c.id, c.engine === "sqlite" ? "main" : c.database) },
      ...(sql ? [{ label: "Databases", icon: "database", onClick: () => openTab({ kind: "server", connId: c.id }) }] : [{ label: "ER diagram", icon: "network", onClick: () => openTab({ kind: "erd", connId: c.id, database: "main" }) }]),
      ...(sql ? [{ label: "Users", icon: "users", onClick: () => openTab({ kind: "users", connId: c.id }) }] : []),
      { label: "Back up", icon: "backup", onClick: () => backUpFrom(c.id, c.engine === "sqlite" ? "main" : c.database) },
      "separator",
      ...(sql ? [{ label: "New database…", icon: "plus", disabled: c.readOnly, onClick: () => void newDatabase(c) }] : []),
      { label: "Refresh", icon: "refresh", onClick: () => void refreshConnection(c.id) },
      { label: "Test connection", icon: "check", onClick: () => void testConnection(c) },
      "separator",
      { label: "Edit connection…", icon: "edit", onClick: () => connectionDialog(ctx, api, c, () => void afterSave(c.id)) },
      { label: "Duplicate", icon: "copy", onClick: () => void duplicate(c) },
      { label: "Remove connection", icon: "trash", danger: true, onClick: () => void removeConnection(c) },
    ];
  }

  function databaseMenu(c: Connection, db: string, isProtected: boolean): Array<ContextMenuItem | "separator"> {
    return [
      { label: "New SQL editor", icon: "terminal", onClick: () => newEditor(c.id, db) },
      { label: "ER diagram", icon: "network", onClick: () => openTab({ kind: "erd", connId: c.id, database: db }) },
      { label: "New table…", icon: "plus", disabled: c.readOnly, onClick: () => newTable(c, db) },
      { label: "Import CSV as a table…", icon: "upload", disabled: c.readOnly, onClick: () => void importInto(c, db, defaultSchema(c), "") },
      { label: "Back up", icon: "backup", onClick: () => backUpFrom(c.id, db) },
      { label: "Refresh", icon: "refresh", onClick: () => void refreshTables(c.id, db) },
      "separator",
      { label: "Drop database…", icon: "trash", danger: true, disabled: isProtected || c.readOnly, onClick: () => void dropDatabase(c, db) },
    ];
  }

  function tableMenu(c: Connection, db: string, t: TableInfo): Array<ContextMenuItem | "separator"> {
    const q = (name: string): string => (c.engine === "mysql" ? `\`${name.replace(/`/g, "``")}\`` : `"${name.replace(/"/g, '""')}"`);
    const ref = c.engine === "postgres" && t.schema && t.schema !== "public" ? `${q(t.schema)}.${q(t.name)}` : q(t.name);
    return [
      { label: "Open", icon: "grid", onClick: () => openTab({ kind: "table", connId: c.id, database: db, schema: t.schema, table: t.name, tableKind: t.kind }) },
      { label: "SELECT in a SQL editor", icon: "terminal", onClick: () => newEditor(c.id, db, `SELECT *\nFROM ${ref}\nLIMIT 100;\n`) },
      ...(t.kind === "table" ? [{ label: "Import CSV…", icon: "upload", disabled: c.readOnly, onClick: () => void importInto(c, db, t.schema, t.name) }] : []),
      { label: "Copy name", icon: "copy", onClick: () => void navigator.clipboard?.writeText(t.name) },
    ];
  }

  const defaultSchema = (c: Connection): string => (c.engine === "postgres" ? "public" : c.engine === "sqlite" ? "main" : "");

  // --- Actions
  function newConnection(): void {
    connectionDialog(ctx, api, null, (saved) => {
      open.add(`c:${saved.id}`);
      void afterSave(saved.id);
    });
  }

  async function afterSave(id: string): Promise<void> {
    dbs.delete(id);
    for (const k of [...tables.keys()]) if (k.startsWith(`${id}\u0000`)) tables.delete(k);
    forgetMaps(`${id}:`);
    await loadConnections();
    await loadDatabases(id);
    renderTree();
  }

  async function refreshConnection(id: string): Promise<void> {
    await afterSave(id);
    for (const t of tabs.filter((x) => x.connId === id)) void t.refresh?.();
  }

  async function refreshTables(id: string, db: string): Promise<void> {
    forgetMaps(`${id}:${db}`);
    await loadTables(id, db);
    renderTree();
  }

  async function testConnection(c: Connection): Promise<void> {
    try {
      const answer = await api.test(c.id);
      ctx.toast.success(`${c.name}: ${answer.version} (${answer.elapsedMs} ms)`);
    } catch (error) {
      ctx.toast.error(`${c.name}: ${errorText(error)}`);
    }
  }

  async function duplicate(c: Connection): Promise<void> {
    try {
      const copy = await api.duplicateConnection(c.id);
      await loadConnections();
      connectionDialog(ctx, api, copy, () => void afterSave(copy.id));
    } catch (error) {
      ctx.toast.error(errorText(error));
    }
  }

  async function removeConnection(c: Connection): Promise<void> {
    const ok = await confirmDialog({ title: `Remove ${c.name}?`, message: "The saved connection goes from the list. The database itself stays as it is.", confirmLabel: "Remove", danger: true, within: ctx.root });
    if (!ok) return;
    try {
      await api.deleteConnection(c.id);
      for (const t of tabs.filter((x) => x.connId === c.id)) closeTab(t.key);
      await loadConnections();
    } catch (error) {
      ctx.toast.error(errorText(error));
    }
  }

  async function newDatabase(c: Connection): Promise<void> {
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
      dbs.set(c.id, await api.createDatabase(c.id, name.trim()));
      open.add(`c:${c.id}`);
      renderTree();
      ctx.toast.success(`Created ${name.trim()}`);
    } catch (error) {
      ctx.toast.error(errorText(error));
    }
  }

  async function dropDatabase(c: Connection, db: string): Promise<void> {
    const ok = await confirmDialog({ title: `Drop ${db}?`, message: `The database and everything in it are deleted from ${c.name}. A backup first keeps a copy.`, confirmLabel: "Drop database", danger: true, requireTyped: db, within: ctx.root });
    if (!ok) return;
    try {
      dbs.set(c.id, await api.dropDatabase(c.id, db));
      for (const t of tabs.filter((x) => x.connId === c.id && x.database === db)) closeTab(t.key);
      renderTree();
    } catch (error) {
      ctx.toast.error(errorText(error));
    }
  }

  function newTable(c: Connection, db: string): void {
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
          const rm = h("button", { class: "btn btn-sm btn-ghost", type: "button", ariaLabel: "Remove column", disabled: columns.length <= 1, onClick: () => { columns.splice(i, 1); draw(); } }, "×");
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
        h("div", {}, h("button", { class: "btn btn-sm", type: "button", onClick: () => { columns.push({ name: "", dataType: c.engine === "sqlite" ? "TEXT" : "VARCHAR(255)", primaryKey: false, nullable: true, autoIncrement: false, defaultValue: "" }); draw(); } }, "Add column")),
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
              await api.createTable(c.id, db, c.engine === "postgres" ? schema.value.trim() || "public" : defaultSchema(c), table, columns.filter((x) => x.name.trim()));
              close();
              await refreshTables(c.id, db);
              open.add(`d:${c.id}:${db}`);
              openTab({ kind: "table", connId: c.id, database: db, schema: c.engine === "postgres" ? schema.value.trim() || "public" : c.engine === "mysql" ? db : "main", table, tableKind: "table" });
            } catch (error) {
              status.textContent = errorText(error);
            }
          },
        },
      ],
    });
    setTimeout(() => name.focus(), 50);
  }

  async function importInto(c: Connection, db: string, schema: string, table: string): Promise<void> {
    await importCsv({
      ctx,
      api,
      conn: c,
      database: db,
      schema: c.engine === "mysql" ? db : schema,
      table,
      onDone: (target) => {
        void refreshTables(c.id, db);
        openTab({ kind: "table", connId: c.id, database: db, schema: c.engine === "mysql" ? db : schema || defaultSchema(c), table: target, tableKind: "table" });
      },
    });
  }

  function backUpFrom(connId: string, database: string): void {
    backupPreset = { connId, database };
    const t = openTab({ kind: "backups" });
    t.backUp?.();
  }
  let backupPreset: { connId: string; database: string } | null = null;

  function newEditor(connId?: string, database?: string, text = ""): void {
    const at = place();
    const id = connId ?? at.connId;
    const c = conn(id);
    if (!c) {
      ctx.toast.info("Add a connection first");
      return;
    }
    openTab({ kind: "sql", connId: id, database: database ?? (connId ? c.database : at.database) ?? "", text }, true);
  }

  // --- Tabs
  function title(t: TabSpec): string {
    const c = conn(t.connId);
    switch (t.kind) {
      case "sql": return `SQL · ${c?.name ?? ""}${t.database && c?.engine !== "sqlite" ? ` · ${t.database}` : ""}`;
      case "table": return t.table;
      case "erd": return `Diagram · ${t.database}`;
      case "server": return c?.name ?? "Server";
      case "users": return `Users · ${c?.name ?? ""}`;
      case "backups": return "Backups";
      case "history": return "History";
    }
  }

  const same = (a: TabSpec, b: Partial<TabSpec>): boolean =>
    a.kind === b.kind && a.connId === (b.connId ?? "") && a.database === (b.database ?? "") && a.schema === (b.schema ?? "") && a.table === (b.table ?? "");

  function openTab(spec: Partial<TabSpec> & { kind: TabKind }, fresh = false): Tab {
    if (!fresh) {
      const known = tabs.find((t) => same(t, spec));
      if (known) {
        activate(known.key);
        return known;
      }
    }
    const t: Tab = {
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
      backUp: null,
    };
    tabs.push(t);
    build(t);
    activate(t.key);
    return t;
  }

  function build(t: Tab): void {
    const c = conn(t.connId);
    if (t.kind !== "backups" && t.kind !== "history" && !c) {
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
          databases: () => databaseNames(cc),
          text: t.text,
          onChange: (text, database) => {
            t.text = text;
            if (t.database !== database) {
              t.database = database;
              renderTabs();
            }
            saveSoon();
          },
        });
        t.editor = editor;
        t.el = editor.el;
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
          onImport: () => void importInto(cc, t.database, t.schema, t.table),
          onDropped: () => {
            closeTab(t.key);
            void refreshTables(cc.id, t.database);
          },
        });
        t.el = view.el;
        t.refresh = view.refresh;
        break;
      }
      case "erd": {
        const view = erdView({ ctx, api, conn: cc, database: t.database, onOpenTable: (schema, table, kind) => openTab({ kind: "table", connId: cc.id, database: t.database, schema, table, tableKind: kind }) });
        t.el = view.el;
        t.refresh = view.refresh;
        break;
      }
      case "users": {
        const view = usersView(ctx, api, cc, () => databaseNames(cc));
        t.el = view.el;
        t.refresh = view.refresh;
        break;
      }
      case "server": {
        const view = serverView(cc);
        t.el = view.el;
        t.refresh = view.refresh;
        break;
      }
      case "backups": {
        const view = backupsView({
          ctx,
          api,
          connections: () => connections,
          databases: databaseNames,
          preset: () => {
            const p = backupPreset ?? { connId: place().connId, database: place().database };
            backupPreset = null;
            return { connectionId: p.connId, database: p.database };
          },
        });
        t.el = view.el;
        t.refresh = view.refresh;
        t.backUp = view.backUp;
        break;
      }
      case "history": {
        const view = historyView();
        t.el = view.el;
        t.refresh = view.refresh;
        break;
      }
    }
  }

  function activate(key: string): void {
    active = key;
    const t = tabs.find((x) => x.key === key);
    body.replaceChildren(t?.el ?? welcome());
    renderTabs();
    renderTree();
    ctx.setTitle(t ? `${title(t)} · RAST DB Studio` : "RAST DB Studio");
    if (t?.editor) setTimeout(() => t.editor?.focus(), 0);
    saveSoon();
  }

  function closeTab(key: string): void {
    const i = tabs.findIndex((x) => x.key === key);
    if (i < 0) return;
    tabs.splice(i, 1);
    if (active === key) {
      const next = tabs[Math.min(i, tabs.length - 1)];
      activate(next?.key ?? "");
    } else {
      renderTabs();
      saveSoon();
    }
  }

  function renderTabs(): void {
    tabBar.replaceChildren(
      ...tabs.map((t) => {
        const c = conn(t.connId);
        const close = h("button", { class: "rdb-tab-close", type: "button", ariaLabel: `Close ${title(t)}`, onClick: (e) => { e.stopPropagation(); closeTab(t.key); } }, "×");
        const tab = h("div", {
          class: `rdb-tab${t.key === active ? " active" : ""}${c?.kind ? ` rdb-tab-${c.kind}` : ""}`,
          role: "tab",
          tabIndex: 0,
          ariaSelected: t.key === active,
          title: title(t),
          onClick: () => activate(t.key),
        }, ...(c ? [kindDot(c)] : []), h("span", { class: "rdb-tab-label" }, title(t)), close);
        tab.addEventListener("auxclick", (e) => {
          if (e.button === 1) closeTab(t.key);
        });
        tab.addEventListener("keydown", (e) => {
          if (e.key === "Enter") activate(t.key);
        });
        tab.addEventListener("contextmenu", (e) => {
          e.preventDefault();
          contextMenu(e.clientX, e.clientY, [
            { label: "Close", onClick: () => closeTab(t.key) },
            { label: "Close others", onClick: () => { for (const x of tabs.filter((y) => y.key !== t.key)) closeTab(x.key); } },
            { label: "Close all", onClick: () => { for (const x of [...tabs]) closeTab(x.key); } },
          ]);
        });
        return tab;
      }),
    );
  }

  function welcome(): HTMLElement {
    return h("div", { class: "rdb-welcome" },
      h("h2", {}, "RAST DB Studio"),
      h("p", { class: "rdb-muted" }, "PostgreSQL, MySQL, MariaDB and SQLite: on this server, or on another one through SSH or TLS."),
      h("div", { class: "rdb-toolbar" },
        h("button", { class: "btn btn-primary", type: "button", onClick: () => newConnection() }, "New connection"),
        h("button", { class: "btn", type: "button", onClick: () => newEditor() }, "SQL editor"),
        h("button", { class: "btn", type: "button", onClick: () => openTab({ kind: "backups" }) }, "Backups"),
      ),
      h("ul", { class: "rdb-facts rdb-muted" },
        h("li", {}, "Ctrl+Enter runs the statement at the cursor; Ctrl+Shift+Enter runs the whole script."),
        h("li", {}, "Ctrl+Space lists tables and columns; Ctrl+Shift+E shows a statement's plan."),
        h("li", {}, "Right-click a connection, database or table for everything else."),
      ),
    );
  }

  // --- Server tab: its databases
  function serverView(c: Connection): { el: HTMLElement; refresh: () => Promise<void> } {
    const info = h("div", { class: "rdb-muted" }, "…");
    const listBody = h("tbody");
    const el = h("div", { class: "rdb-pane" },
      h("div", { class: "rdb-toolbar" },
        h("div", { class: "rdb-grow" }, h("h3", {}, c.name), info),
        h("button", { class: "btn btn-sm btn-primary", type: "button", disabled: c.readOnly, onClick: () => void newDatabase(c) }, "New database"),
        h("button", { class: "btn btn-sm", type: "button", onClick: () => openTab({ kind: "users", connId: c.id }) }, "Users"),
        h("button", { class: "btn btn-sm", type: "button", onClick: () => backUpFrom(c.id, c.database) }, "Back up"),
      ),
      h("div", { class: "rdb-grid-wrap rdb-grid-auto" }, h("table", { class: "rdb-grid" }, h("thead", {}, h("tr", {}, h("th", {}, "Database"), h("th", {}, "Size"), h("th", {}))), listBody)),
    );
    const refresh = async (): Promise<void> => {
      void api.test(c.id).then((a) => (info.textContent = `${a.version} · ${c.ssh.enabled ? `through ${c.ssh.host}` : `${c.host}:${c.port}`}`)).catch((e) => (info.textContent = errorText(e)));
      await loadDatabases(c.id);
      const list = dbs.get(c.id);
      if (!Array.isArray(list)) {
        listBody.replaceChildren(h("tr", {}, h("td", { colspan: 3 }, typeof list === "string" ? list : "")));
        return;
      }
      listBody.replaceChildren(...list.map((d) => h("tr", {},
        h("td", {}, d.name, d.protected ? h("span", { class: "rdb-tag" }, "system") : ""),
        h("td", {}, d.sizeBytes ? formatBytes(d.sizeBytes) : ""),
        h("td", {}, h("div", { class: "rdb-row-actions" },
          h("button", { class: "btn btn-sm", type: "button", onClick: () => newEditor(c.id, d.name) }, "SQL"),
          h("button", { class: "btn btn-sm", type: "button", onClick: () => openTab({ kind: "erd", connId: c.id, database: d.name }) }, "Diagram"),
          h("button", { class: "btn btn-sm btn-ghost", type: "button", disabled: d.protected || c.readOnly, onClick: () => void dropDatabase(c, d.name) }, "Drop"),
        )),
      )));
      renderTree();
    };
    void refresh();
    return { el, refresh };
  }

  // --- History tab
  function historyView(): { el: HTMLElement; refresh: () => Promise<void> } {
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
          h("span", {}, x.user),
          h("span", {}, x.ok ? `${x.elapsedMs} ms` : "failed"),
          h("span", { class: "rdb-grow" }),
          h("button", { class: "btn btn-sm", type: "button", disabled: !conn(x.connectionId), onClick: () => newEditor(x.connectionId, x.database, x.sql) }, "Open in editor"),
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
    const el = h("div", { class: "rdb-pane" }, h("div", { class: "rdb-toolbar" }, search, h("span", { class: "rdb-grow" }), clear), listBody);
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

  // --- Saved state
  let saveTimer = 0;
  function saveSoon(): void {
    if (!loaded) return;
    window.clearTimeout(saveTimer);
    saveTimer = window.setTimeout(save, 500);
  }
  function save(): void {
    const state: SavedState = {
      tabs: tabs.map((t) => ({ kind: t.kind, connId: t.connId, database: t.database, schema: t.schema, table: t.table, tableKind: t.tableKind, text: t.text.slice(0, MAX_SAVED_TEXT) })),
      active: tabs.findIndex((t) => t.key === active),
      open: [...open].slice(0, 300),
    };
    ctx.saveState(state);
  }

  function restore(params: unknown): void {
    const state = params as Partial<SavedState> | null;
    if (!state || !Array.isArray(state.tabs)) return;
    tabs.splice(0, tabs.length);
    if (Array.isArray(state.open)) for (const k of state.open) if (typeof k === "string") open.add(k);
    for (const spec of state.tabs.slice(0, 30)) {
      if (!spec || typeof spec !== "object" || typeof spec.kind !== "string") continue;
      if (spec.kind !== "backups" && spec.kind !== "history" && !conn(spec.connId)) continue;
      const t: Tab = { ...spec, key: `t${++tabSeq}`, el: null, refresh: null, editor: null, backUp: null };
      tabs.push(t);
      build(t);
    }
    const pick = tabs[typeof state.active === "number" && state.active >= 0 ? Math.min(state.active, tabs.length - 1) : 0];
    activate(pick?.key ?? "");
  }

  ctx.onPlace((params) => restore(params));

  // --- Live changes
  const pending = new Set<string>();
  let flushTimer = 0;
  const flush = async (): Promise<void> => {
    const what = [...pending];
    pending.clear();
    for (const w of what) {
      const [kind, id = "", db = "", table = ""] = w.split(":");
      if (kind === "connections") await loadConnections();
      else if (kind === "databases") {
        if (dbs.has(id)) await loadDatabases(id);
        for (const t of tabs.filter((x) => x.kind === "server" && x.connId === id)) void t.refresh?.();
      } else if (kind === "tables") {
        forgetMaps(`${id}:${db}`);
        if (tables.has(tkey(id, db))) await loadTables(id, db);
        for (const t of tabs.filter((x) => x.kind === "erd" && x.connId === id && x.database === db)) void t.refresh?.();
      } else if (kind === "rows") {
        for (const t of tabs.filter((x) => x.kind === "table" && x.connId === id && x.database === db && x.table === table)) void t.refresh?.();
      } else if (kind === "users") {
        for (const t of tabs.filter((x) => x.kind === "users" && x.connId === id)) void t.refresh?.();
      } else if (kind === "backups") {
        for (const t of tabs.filter((x) => x.kind === "backups")) void t.refresh?.();
      } else if (kind === "history") {
        for (const t of tabs.filter((x) => x.kind === "history")) void t.refresh?.();
      }
    }
    renderTree();
  };
  const offChanged = ctx.events.on("db.changed", (event) => {
    const what = (event.data as { what?: unknown } | null)?.what;
    if (typeof what !== "string") return;
    pending.add(what);
    window.clearTimeout(flushTimer);
    flushTimer = window.setTimeout(() => void flush(), 250);
  });
  const offResync = ctx.events.onResync(() => {
    void loadConnections().then(() => {
      for (const id of [...dbs.keys()]) void loadDatabases(id).then(renderTree);
      for (const t of tabs) if (t.kind !== "table") void t.refresh?.();
    });
  });

  // --- Start
  void (async () => {
    tree.replaceChildren(h("div", { class: "rdb-muted rdb-tree-empty" }, "Loading…"));
    await loadConnections();
    if (disposed) return;
    if (connections.length === 0 || !connections.some((c) => c.local)) {
      try {
        const found = await api.discover();
        if (found.postgresListening || found.mysqlListening) await localServers(true);
      } catch {
        // The list stays as it is; "This server" tries again.
      }
    }
    loaded = true;
    if (open.size === 0) for (const c of connections) if (c.local) open.add(`c:${c.id}`);
    restore(ctx.params);
    if (tabs.length === 0) activate("");
    renderTree();
  })();

  return {
    destroy: () => {
      disposed = true;
      offChanged();
      offResync();
      window.clearTimeout(saveTimer);
      window.clearTimeout(flushTimer);
    },
  };
}

