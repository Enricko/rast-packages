// A table's tab: its rows (sorted, filtered, searched, paged, live-watched and
// edited in place), live editable structure (columns, indexes, foreign keys),
// and syntax-highlighted DDL — with DBeaver-style right-click menus throughout.

import type { AppContext } from "../../core/app";
import { h } from "../../core/dom";
import { formatCount } from "../../core/format";
import { confirmDialog, contextMenu, modal, promptDialog, type ContextMenuItem } from "../../core/ui";
import type { ColumnFilter, ColumnInfo, Connection, DbApi, FilterOp, NewColumn, RowsPage, TableStructure } from "./api";
import { cellContent, cellText, chevron, downloadUrl, ENGINES, errorText, field, icon, input, isFigure, select, tabStrip, toTsv } from "./common";
import { tokenize } from "./sqltext";
import {
  FILTER_OPS,
  formatFilterLabel,
  generateDeleteSql,
  generateInsertSql,
  generateSelectSql,
  generateUpdateSql,
  prettyJson,
  tableRef,
  toMarkdownTable,
  upsertFilter,
  whereClause,
} from "./table-sql";
import { computeColumnStats, parseJsonSafe } from "./workbench-utils";

export type TableSubTab = "data" | "structure" | "ddl";

export interface TableViewOptions {
  ctx: AppContext;
  api: DbApi;
  conn: Connection;
  database: string;
  schema: string;
  table: string;
  kind: string;
  initialTab?: TableSubTab;
  initialFilters?: ColumnFilter[];
  onImport: () => void;
  onDropped: () => void;
  /** Called when the table is renamed in place. */
  onRenamed?: (newName: string) => void;
  /** Called when the table is duplicated. */
  onDuplicated?: (newName: string) => void;
  /** Open another table (e.g. following a foreign key), optionally filtered. */
  onOpenTable?: (schema: string, table: string, filters?: ColumnFilter[]) => void;
  /** Open a SQL editor on this table's database with `text`. */
  onSql?: (text: string) => void;
}

export interface TableView {
  el: HTMLElement;
  refresh(): Promise<void>;
  showTab(tab: TableSubTab): void;
  applyFilter(filter: ColumnFilter): void;
  openAddColumn(): void;
  openCreateIndex(column?: string): void;
  openRenameTable(): void;
  openDuplicateTable(): void;
  destroy(): void;
}

const PAGE_SIZES = [50, 100, 200, 500];
const LIVE_INTERVALS: Array<[string, string]> = [
  ["0", "Live: off"],
  ["2000", "Live: 2s"],
  ["5000", "Live: 5s"],
  ["10000", "Live: 10s"],
  ["30000", "Live: 30s"],
];

export function tableView(o: TableViewOptions): TableView {
  const { ctx, api, conn } = o;
  let tableName = o.table;
  let page: RowsPage | null = null;
  let structure: TableStructure | null = null;
  let ddlText = "";
  let limit = 100;
  let offset = 0;
  let orderBy = "";
  let orderDir: "asc" | "desc" = "asc";
  let search = "";
  let filters: ColumnFilter[] = o.initialFilters ? [...o.initialFilters] : [];
  const hiddenCols = new Set<string>();
  const colWidths = new Map<string, number>();
  const selectedRows = new Set<number>();
  let lastSelectedRow: number | null = null;
  let editing = false;
  let valuePanelOpen = false;
  let inspectorTab: "cell" | "row" = "cell";
  let jsonTreeMode = false;
  let transposed = false;
  let batchMode = false;
  let findOpen = false;
  let findQuery = "";
  let findMatches: Array<{ r: number; c: number }> = [];
  let findIndex = 0;
  /** Staged cell edits in batch mode: key = `${rowIndex}\0${col}`. */
  const pendingEdits = new Map<string, { rowIndex: number; pk: Record<string, unknown>; column: string; value: unknown; before: unknown }>();
  let liveMs = 0;
  let liveTimer = 0;
  let activeSubTab: TableSubTab = o.initialTab ?? "data";
  let disposed = false;
  /** The current cell: row and visible-column index of the page shown. */
  let at = { r: 0, c: 0 };

  const isView = o.kind !== "table" && o.kind !== "BASE TABLE";
  const ref = (): string => tableRef(conn.engine, o.schema, tableName);
  const visibleColumns = (): string[] => (page ? page.columns.filter((c) => !hiddenCols.has(c)) : []);
  const colInfo = (name: string): ColumnInfo | undefined => structure?.columns.find((c) => c.name === name);
  const fkFor = (col: string) => structure?.foreignKeys.find((fk) => fk.column === col);

  const guard = async (what: string): Promise<boolean> => {
    if (conn.readOnly) {
      ctx.toast.info(`${conn.name} is open to read`);
      return false;
    }
    if (conn.kind !== "production") return true;
    return confirmDialog({ title: `${what} on production?`, message: `${conn.name} is a production database.`, confirmLabel: what, danger: true, within: ctx.root });
  };

  // --- Head: title, Rows / Structure / DDL, Value panel, Live watch, Refresh, More
  const where = conn.engine === "sqlite" ? conn.name : `${o.database} · ${conn.name}`;
  const titleHeading = h("h2", {}, tableName);
  const titleSub = h("span", { class: "rdb-muted" }, isView ? `view · ${where}` : where);

  const valuePanelButton = h(
    "button",
    {
      class: "btn btn-sm btn-ghost rdb-icon-button",
      type: "button",
      title: "Toggle value inspector",
      ariaLabel: "Toggle value inspector",
      onClick: () => toggleValuePanel(!valuePanelOpen),
    },
    icon("pane", 15),
  );

  const liveDot = h("span", { class: "rdb-live-dot", ariaHidden: true });
  const liveSelect = h(
    "select",
    { class: "input rdb-live-select", ariaLabel: "Auto-refresh interval", title: "Auto-refresh rows" },
    ...LIVE_INTERVALS.map(([v, label]) => h("option", { value: v }, label)),
  );
  liveSelect.value = "0";
  const liveWrap = h("label", { class: "rdb-live-wrap" }, liveDot, liveSelect);
  liveSelect.addEventListener("change", () => setLiveInterval(Number(liveSelect.value)));

  const refreshButton = h(
    "button",
    {
      class: "btn btn-sm btn-ghost rdb-icon-button",
      type: "button",
      title: "Refresh (F5)",
      ariaLabel: "Refresh",
      onClick: () => void refreshAll(),
    },
    icon("refresh", 15),
  );

  const moreButton = h("button", { class: "btn btn-sm btn-ghost rdb-icon-button", type: "button", title: "More", ariaLabel: `More for ${tableName}` }, icon("more", 16));
  moreButton.addEventListener("click", () => {
    const rect = moreButton.getBoundingClientRect();
    const cols = structure?.columns.map((c) => c.name) ?? page?.columns ?? [];
    const pkCols = structure?.columns.filter((c) => c.primaryKey).map((c) => c.name) ?? page?.primaryKeys ?? [];
    const samplePk = Object.fromEntries(pkCols.map((k) => [k, null]));
    contextMenu(rect.right - 220, rect.bottom + 4, [
      ...(o.onSql
        ? [
            { label: "Generate SELECT", icon: "terminal", onClick: () => o.onSql?.(generateSelectSql(conn.engine, o.schema, tableName, cols)) },
            ...(isView
              ? []
              : [
                  { label: "Generate INSERT", icon: "terminal", onClick: () => o.onSql?.(generateInsertSql(conn.engine, o.schema, tableName, cols)) },
                  { label: "Generate UPDATE", icon: "terminal", onClick: () => o.onSql?.(generateUpdateSql(conn.engine, o.schema, tableName, cols, samplePk)) },
                  { label: "Generate DELETE", icon: "terminal", onClick: () => o.onSql?.(generateDeleteSql(conn.engine, o.schema, tableName, samplePk)) },
                ]),
            "separator" as const,
          ]
        : []),
      ...(isView
        ? []
        : [
            { label: "Add column…", icon: "plus", disabled: conn.readOnly, onClick: () => void openAddColumn() },
            { label: "Create index…", icon: "key", disabled: conn.readOnly, onClick: () => void openCreateIndex() },
            { label: "Rename table…", icon: "rename", disabled: conn.readOnly, onClick: () => void openRenameTable() },
            { label: "Duplicate table…", icon: "copy", disabled: conn.readOnly, onClick: () => void openDuplicateTable() },
            "separator" as const,
          ]),
      { label: "Copy name", icon: "copy", onClick: () => void navigator.clipboard?.writeText(tableName).then(() => ctx.toast.success("Copied")) },
      { label: "Copy qualified name", icon: "copy", onClick: () => void navigator.clipboard?.writeText(ref()).then(() => ctx.toast.success("Copied")) },
      "separator",
      ...(isView ? [] : [{ label: "Empty table…", icon: "trash", disabled: conn.readOnly, onClick: () => void truncate() }]),
      { label: isView ? "Drop view…" : "Drop table…", icon: "trash", danger: true, disabled: conn.readOnly, onClick: () => void drop() },
    ], { anchor: moreButton });
  });

  // --- Data toolbar
  const searchBox = h("input", { class: "input rdb-search-input", type: "search", placeholder: "Search rows", ariaLabel: "Search rows" });
  const searchField = h("label", { class: "rdb-search" }, icon("search", 14), searchBox);
  let searchTimer = 0;
  searchBox.addEventListener("input", () => {
    window.clearTimeout(searchTimer);
    searchTimer = window.setTimeout(() => {
      search = searchBox.value.trim();
      offset = 0;
      void loadRows();
    }, 280);
  });
  searchBox.addEventListener("keydown", (event) => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      focusGrid();
    }
  });

  const filterButton = h("button", { class: "btn btn-sm btn-ghost", type: "button", title: "Add column filter", onClick: () => openFilterDialog() }, icon("filter", 14), "Filter");
  const columnsButton = h("button", { class: "btn btn-sm btn-ghost", type: "button", title: "Show or hide columns", onClick: () => openColumnsModal() }, icon("list", 14), "Columns");
  const transposeButton = h(
    "button",
    {
      class: "btn btn-sm btn-ghost",
      type: "button",
      title: "Transpose rows and columns",
      onClick: () => {
        transposed = !transposed;
        transposeButton.classList.toggle("is-on", transposed);
        renderRows();
      },
    },
    "Transpose",
  );
  const findButton = h(
    "button",
    {
      class: "btn btn-sm btn-ghost rdb-icon-button",
      type: "button",
      title: "Find in page (Ctrl+F)",
      ariaLabel: "Find in page",
      onClick: () => toggleFindBar(!findOpen),
    },
    icon("search", 14),
  );
  const batchButton = isView
    ? null
    : h(
        "button",
        {
          class: "btn btn-sm btn-ghost",
          type: "button",
          title: "Toggle staged batch edits (preview SQL before committing) vs instant live save",
          onClick: () => {
            batchMode = !batchMode;
            batchButton?.classList.toggle("is-on", batchMode);
            if (batchButton) batchButton.textContent = batchMode ? "Batch: on" : "Batch";
            updatePendingBar();
            updateStatusBar();
          },
        },
        "Batch",
      );
  const addButton = h("button", { class: "btn btn-sm", type: "button", disabled: conn.readOnly, onClick: () => void addRow() }, icon("plus"), "Add row");
  const importButton = h("button", { class: "btn btn-sm btn-ghost", type: "button", disabled: conn.readOnly, onClick: () => o.onImport() }, "Import");
  const exportButton = h("button", { class: "btn btn-sm btn-ghost", type: "button" }, "Export");
  exportButton.addEventListener("click", () => {
    const rect = exportButton.getBoundingClientRect();
    const go = (format: string) => () => downloadUrl(api.exportUrl(conn.id, o.database, o.schema, tableName, format));
    contextMenu(rect.left, rect.bottom + 4, [
      { label: "Download CSV", icon: "download", onClick: go("csv") },
      { label: "Download JSON", icon: "download", onClick: go("json") },
      { label: "Download SQL INSERTs", icon: "download", onClick: go("sql") },
      "separator",
      {
        label: "Copy page as Markdown",
        icon: "copy",
        disabled: !page || page.rows.length === 0,
        onClick: () => {
          if (!page) return;
          void navigator.clipboard?.writeText(toMarkdownTable(visibleColumns(), page.rows)).then(() => ctx.toast.success("Copied Markdown"));
        },
      },
      {
        label: "Copy page as SQL INSERTs",
        icon: "copy",
        disabled: !page || page.rows.length === 0,
        onClick: () => {
          if (!page) return;
          const cols = page.columns;
          const text = page.rows.map((r) => generateInsertSql(conn.engine, o.schema, tableName, cols, r)).join("");
          void navigator.clipboard?.writeText(text).then(() => ctx.toast.success("Copied SQL"));
        },
      },
    ], { anchor: exportButton });
  });

  const pageInfo = h("span", { class: "rdb-page-info" });
  const prev = h("button", { class: "btn btn-sm btn-ghost rdb-icon-button rdb-flip", type: "button", ariaLabel: "Previous page", title: "Previous page", onClick: () => { offset = Math.max(0, offset - limit); void loadRows(); } }, chevron(14));
  const next = h("button", { class: "btn btn-sm btn-ghost rdb-icon-button", type: "button", ariaLabel: "Next page", title: "Next page", onClick: () => { offset += limit; void loadRows(); } }, chevron(14));
  const size = h("select", { class: "input rdb-page-size", ariaLabel: "Rows per page", title: "Rows per page" }, ...PAGE_SIZES.map((n) => h("option", { value: String(n) }, `${n} a page`)));
  size.value = String(limit);
  size.addEventListener("change", () => {
    limit = Number(size.value);
    offset = 0;
    void loadRows();
  });

  const dataBar = h(
    "div",
    { class: "rdb-toolbar rdb-data-bar" },
    searchField,
    h("span", { class: "rdb-sep", ariaHidden: true }),
    filterButton,
    columnsButton,
    transposeButton,
    findButton,
    ...(isView ? [] : [batchButton ?? ""]),
    h("span", { class: "rdb-grow" }),
    ...(isView ? [] : [addButton, importButton]),
    exportButton,
  );
  const chipsBar = h("div", { class: "rdb-chips", hidden: true });

  // --- In-grid Find bar (Ctrl+F)
  const findInput = h("input", { class: "input rdb-find-input", type: "search", placeholder: "Find in loaded rows… (Enter next, Esc close)", ariaLabel: "Find in loaded rows" });
  const findCount = h("span", { class: "rdb-muted rdb-find-count" });
  const findPrevBtn = h("button", { class: "btn btn-sm btn-ghost rdb-icon-button", type: "button", title: "Previous match", onClick: () => stepFind(-1) }, icon("arrowUp", 13));
  const findNextBtn = h("button", { class: "btn btn-sm btn-ghost rdb-icon-button", type: "button", title: "Next match", onClick: () => stepFind(1) }, icon("arrowDown", 13));
  const findCloseBtn = h("button", { class: "btn btn-sm btn-ghost rdb-icon-button", type: "button", ariaLabel: "Close find", onClick: () => toggleFindBar(false) }, icon("close", 13));
  const findBar = h("div", { class: "rdb-find-bar", hidden: true }, icon("search", 13), findInput, findCount, findPrevBtn, findNextBtn, findCloseBtn);
  findInput.addEventListener("input", () => {
    findQuery = findInput.value;
    applyFindHighlights(true);
  });
  findInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      stepFind(event.shiftKey ? -1 : 1);
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      toggleFindBar(false);
    }
  });

  // --- Staged pending changes bar (Tabularis batch edit workflow)
  const pendingLabel = h("span", { class: "rdb-pending-label" });
  const pendingPreviewBtn = h("button", { class: "btn btn-sm", type: "button", onClick: () => previewPendingSql() }, "Preview SQL");
  const pendingCommitBtn = h("button", { class: "btn btn-sm btn-primary", type: "button", onClick: () => void commitPendingEdits() }, "Commit changes");
  const pendingDiscardBtn = h("button", { class: "btn btn-sm btn-ghost", type: "button", onClick: () => discardPendingEdits() }, "Discard");
  const pendingBar = h("div", { class: "rdb-pending-bar", hidden: true }, pendingLabel, h("span", { class: "rdb-grow" }), pendingPreviewBtn, pendingDiscardBtn, pendingCommitBtn);

  const gridHolder = h("div", { class: "rdb-grid-holder" });

  // --- Right Inspector Drawer (Tabularis Row & Cell Inspector)
  const valColName = h("span", { class: "rdb-val-col" });
  const valColMeta = h("span", { class: "rdb-muted rdb-val-meta" });
  const valClose = h("button", { class: "btn btn-sm btn-ghost rdb-icon-button", type: "button", ariaLabel: "Close inspector", onClick: () => toggleValuePanel(false) }, icon("close", 14));
  const inspCellTabBtn = h("button", { class: "rdb-strip-tab active", type: "button", onClick: () => setInspectorTab("cell") }, "Cell");
  const inspRowTabBtn = h("button", { class: "rdb-strip-tab", type: "button", onClick: () => setInspectorTab("row") }, "Row");
  const inspModeStrip = h("div", { class: "rdb-strip" }, inspCellTabBtn, inspRowTabBtn);

  const valInput = h("textarea", { class: "input rdb-val-editor rdb-mono", spellcheck: false, ariaLabel: "Cell value" });
  const valJsonTree = h("div", { class: "rdb-json-tree", hidden: true });
  const valTreeToggle = h(
    "button",
    {
      class: "btn btn-sm btn-ghost",
      type: "button",
      hidden: true,
      onClick: () => {
        jsonTreeMode = !jsonTreeMode;
        syncValuePanel();
      },
    },
    "Tree",
  );
  const valFormatBtn = h("button", { class: "btn btn-sm btn-ghost", type: "button", onClick: () => { const pretty = prettyJson(valInput.value); if (pretty !== null) valInput.value = pretty; } }, "Format");
  const valCopyBtn = h("button", { class: "btn btn-sm btn-ghost", type: "button", onClick: () => void navigator.clipboard?.writeText(valInput.value).then(() => ctx.toast.success("Copied")) }, "Copy");
  const valNullBtn = h("button", { class: "btn btn-sm btn-ghost", type: "button", onClick: () => void saveInspectorValue(null) }, "NULL");
  const valSaveBtn = h("button", { class: "btn btn-sm btn-primary", type: "button", title: "Apply (Ctrl+Enter)", onClick: () => void saveInspectorValue(valInput.value) }, "Apply");
  valInput.addEventListener("keydown", (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
      event.preventDefault();
      void saveInspectorValue(valInput.value);
    }
  });
  const cellInspectorBody = h(
    "div",
    { class: "rdb-val-body" },
    valInput,
    valJsonTree,
    h("div", { class: "rdb-val-actions" }, valTreeToggle, valFormatBtn, valCopyBtn, h("span", { class: "rdb-grow" }), valNullBtn, valSaveBtn),
  );
  const rowInspectorBody = h("div", { class: "rdb-row-inspector", hidden: true });

  const valResizer = h("div", { class: "rdb-val-resize", role: "separator", title: "Drag to resize inspector" });
  const valuePanel = h(
    "aside",
    { class: "rdb-val-panel", hidden: true, ariaLabel: "Row and cell inspector" },
    valResizer,
    h("div", { class: "rdb-val-head" }, h("div", { class: "rdb-val-title" }, valColName, valColMeta), valClose),
    inspModeStrip,
    cellInspectorBody,
    rowInspectorBody,
  );
  valResizer.addEventListener("pointerdown", (event) => {
    event.preventDefault();
    valResizer.setPointerCapture(event.pointerId);
    const startX = event.clientX;
    const startW = valuePanel.getBoundingClientRect().width;
    const move = (e: PointerEvent): void => {
      const nextW = Math.max(240, Math.min(620, Math.round(startW - (e.clientX - startX))));
      valuePanel.style.flex = `0 0 ${nextW}px`;
    };
    const up = (): void => {
      valResizer.removeEventListener("pointermove", move);
      valResizer.removeEventListener("pointerup", up);
    };
    valResizer.addEventListener("pointermove", move);
    valResizer.addEventListener("pointerup", up);
  });

  const dataSplit = h("div", { class: "rdb-data-split" }, gridHolder, valuePanel);
  const statusLeft = h("span", { class: "rdb-status-left" });
  const statusActions = h("div", { class: "rdb-status-actions" });
  const pager = h("div", { class: "rdb-pager" }, pageInfo, prev, next, size);
  const statusBar = h("div", { class: "rdb-status-bar" }, statusLeft, statusActions, pager);
  const prodBanner =
    conn.kind === "production"
      ? h("div", { class: "rdb-prod-banner" }, h("span", { class: "rdb-dot rdb-kind-production" }), `Production · ${conn.name}${conn.readOnly ? " (read-only)" : ""}`)
      : null;
  const dataPane = h("div", { class: "rdb-pane" }, dataBar, findBar, chipsBar, pendingBar, dataSplit, statusBar);

  // --- Structure pane (live interactive!)
  const structureActions = h(
    "div",
    { class: "rdb-toolbar" },
    ...(isView
      ? []
      : [
          h("button", { class: "btn btn-sm btn-primary", type: "button", disabled: conn.readOnly, onClick: () => void openAddColumn() }, icon("plus"), "Add column"),
          h("button", { class: "btn btn-sm", type: "button", disabled: conn.readOnly, onClick: () => void openCreateIndex() }, icon("key", 13), "Add index"),
          ...(conn.engine !== "sqlite"
            ? [h("button", { class: "btn btn-sm", type: "button", disabled: conn.readOnly, onClick: () => void openCreateForeignKey() }, icon("link", 13), "Add FK")]
            : []),
          h("button", { class: "btn btn-sm btn-ghost", type: "button", disabled: conn.readOnly, onClick: () => void openRenameTable() }, icon("rename", 14), "Rename"),
          h("button", { class: "btn btn-sm btn-ghost", type: "button", disabled: conn.readOnly, onClick: () => void openDuplicateTable() }, icon("copy", 14), "Duplicate"),
        ]),
    h("span", { class: "rdb-grow" }),
    h("button", { class: "btn btn-sm btn-ghost", type: "button", onClick: () => void loadStructure() }, icon("refresh", 14), "Refresh"),
  );
  const structureBody = h("div", { class: "rdb-structure" });
  const structurePane = h("div", { class: "rdb-pane rdb-pane-scroll" }, structureActions, structureBody);

  // --- DDL pane
  const ddlBody = h("div", { class: "rdb-ddl-body" });
  const ddlBar = h(
    "div",
    { class: "rdb-toolbar" },
    h("button", { class: "btn btn-sm", type: "button", onClick: () => void navigator.clipboard?.writeText(ddlText).then(() => ctx.toast.success("Copied DDL")) }, icon("copy", 14), "Copy DDL"),
    ...(o.onSql ? [h("button", { class: "btn btn-sm btn-ghost", type: "button", onClick: () => o.onSql?.(ddlText ? `${ddlText}\n` : "") }, icon("terminal", 14), "Open in SQL editor")] : []),
    h("span", { class: "rdb-grow" }),
    h("button", { class: "btn btn-sm btn-ghost", type: "button", onClick: () => void loadDdl() }, icon("refresh", 14), "Refresh"),
  );
  const ddlPane = h("div", { class: "rdb-pane rdb-pane-scroll" }, ddlBar, ddlBody);

  const tabs = tabStrip(
    [
      { id: "data", label: "Rows", pane: dataPane },
      { id: "structure", label: "Structure", pane: structurePane },
      { id: "ddl", label: "DDL", pane: ddlPane },
    ],
    (id) => {
      activeSubTab = id as TableSubTab;
      if (id === "structure" && !structure) void loadStructure();
      if (id === "ddl" && !ddlText) void loadDdl();
    },
  );
  const head = h(
    "div",
    { class: "rdb-view-head" },
    h("div", { class: "rdb-view-title" }, titleHeading, titleSub),
    tabs.el,
    h("span", { class: "rdb-grow" }),
    valuePanelButton,
    liveWrap,
    refreshButton,
    moreButton,
  );
  const el = h("div", { class: "rdb-table-view" }, prodBanner ?? "", head, dataPane, structurePane, ddlPane);

  // --- Inspector tab switcher + JSON tree + Row Form inspector
  function setInspectorTab(tab: "cell" | "row"): void {
    inspectorTab = tab;
    inspCellTabBtn.classList.toggle("active", tab === "cell");
    inspRowTabBtn.classList.toggle("active", tab === "row");
    cellInspectorBody.hidden = tab !== "cell";
    rowInspectorBody.hidden = tab !== "row";
    syncValuePanel();
  }

  function renderJsonNode(key: string | null, value: unknown, depth = 0): HTMLElement {
    if (value === null || value === undefined) {
      return h("div", { class: "rdb-jt-leaf", style: `padding-left:${depth * 12}px` }, key !== null ? h("span", { class: "rdb-jt-key" }, `${key}: `) : "", h("span", { class: "rdb-null" }, "null"));
    }
    if (typeof value !== "object") {
      const cls = typeof value === "number" ? "rdb-t-number" : typeof value === "boolean" ? "rdb-t-keyword" : "rdb-t-string";
      const text = typeof value === "string" ? JSON.stringify(value) : String(value);
      return h("div", { class: "rdb-jt-leaf", style: `padding-left:${depth * 12}px` }, key !== null ? h("span", { class: "rdb-jt-key" }, `${key}: `) : "", h("span", { class: cls }, text));
    }
    const entries: Array<[string, unknown]> = Array.isArray(value)
      ? value.map((v, i) => [String(i), v])
      : Object.entries(value as Record<string, unknown>);
    const summaryText = Array.isArray(value) ? `[${entries.length}]` : `{${entries.length}}`;
    const details = h(
      "details",
      { class: "rdb-jt-branch", style: `padding-left:${depth * 12}px` },
      h("summary", {}, key !== null ? h("span", { class: "rdb-jt-key" }, `${key}: `) : "", h("span", { class: "rdb-muted" }, summaryText)),
      ...entries.slice(0, 200).map(([k, v]) => renderJsonNode(k, v, depth + 1)),
    );
    if (depth < 2) (details as HTMLDetailsElement).open = true;
    return details;
  }

  function renderRowInspector(row: Record<string, unknown>): void {
    if (!page) return;
    const p = page;
    const canEdit = editable() && !conn.readOnly;
    const pk = pkOf(row);
    const fields = new Map<string, { box: HTMLInputElement | HTMLTextAreaElement; nul: HTMLInputElement }>();

    const rowsEl = h(
      "div",
      { class: "rdb-row-insp-list" },
      ...p.columns.map((c) => {
        const info = colInfo(c);
        const fk = fkFor(c);
        const pendingKey = `${at.r}\0${c}`;
        const v = pendingEdits.has(pendingKey) ? pendingEdits.get(pendingKey)?.value : row[c];
        const isNull = v === null || v === undefined;
        const textVal = isNull ? "" : cellText(v);
        const longText = textVal.length > 80 || textVal.includes("\n");
        const box = longText
          ? h("textarea", { class: "input rdb-mono rdb-row-insp-ta", spellcheck: false })
          : input({ value: textVal, placeholder: isNull ? "NULL" : "" });
        if (longText) (box as HTMLTextAreaElement).value = textVal;
        else box.classList.add("rdb-mono");
        const nul = h("input", { type: "checkbox", ariaLabel: `${c} is NULL` });
        nul.checked = isNull;
        box.disabled = !canEdit || isNull;
        nul.disabled = !canEdit;
        nul.addEventListener("change", () => {
          box.disabled = !canEdit || nul.checked;
        });
        fields.set(c, { box, nul });

        const fkJump =
          fk && !isNull && o.onOpenTable
            ? h(
                "button",
                {
                  class: "btn btn-sm btn-ghost rdb-fk-btn",
                  type: "button",
                  title: `Go to ${fk.refTable}.${fk.refColumn}`,
                  onClick: () => o.onOpenTable?.(o.schema, fk.refTable, [{ column: fk.refColumn, op: "eq", value: textVal }]),
                },
                "↗",
              )
            : null;
        return h(
          "div",
          { class: "rdb-row-insp-field" },
          h(
            "div",
            { class: "rdb-row-insp-label" },
            h("span", { class: `rdb-ellipsis${info?.primaryKey ? " rdb-pk-text" : ""}` }, c),
            info?.primaryKey ? h("span", { class: "rdb-tag" }, "PK") : "",
            fk ? h("span", { class: "rdb-tag" }, `→ ${fk.refTable}`) : "",
            info?.dataType ? h("span", { class: "rdb-tree-type" }, info.dataType) : "",
            fkJump ?? "",
          ),
          h("div", { class: "rdb-row-input" }, box, h("label", { class: "rdb-check rdb-null-check" }, nul, h("span", {}, "NULL"))),
        );
      }),
    );

    const saveRowBtn = h(
      "button",
      {
        class: "btn btn-sm btn-primary",
        type: "button",
        disabled: !canEdit || !pk,
        onClick: async () => {
          if (!pk || !(await guard("Change"))) return;
          const patch: Record<string, unknown> = {};
          for (const [c, { box, nul }] of fields) {
            const nextV = nul.checked ? null : box.value;
            const orig = row[c];
            const same = nextV === null ? orig === null || orig === undefined : orig !== null && orig !== undefined && nextV === cellText(orig);
            if (!same) patch[c] = nextV;
          }
          if (Object.keys(patch).length === 0) {
            ctx.toast.info("No changes to save");
            return;
          }
          if (batchMode) {
            for (const [c, nextV] of Object.entries(patch)) {
              stageEdit(at.r, pk, c, nextV, row[c]);
            }
            renderRows();
            return;
          }
          try {
            await api.updateRow(conn.id, o.database, o.schema, tableName, pk, patch);
            ctx.toast.success("Row saved");
            await loadRows(true);
            syncValuePanel();
          } catch (err) {
            ctx.toast.error(errorText(err));
          }
        },
      },
      batchMode ? "Stage row" : "Save row",
    );

    const dupBtn = h("button", { class: "btn btn-sm btn-ghost", type: "button", disabled: conn.readOnly || isView, onClick: () => void duplicateRow(row) }, "Duplicate");
    const delBtn = h("button", { class: "btn btn-sm btn-danger", type: "button", disabled: !canEdit || !pk, onClick: () => pk && void deleteRow(pk) }, "Delete");

    rowInspectorBody.replaceChildren(rowsEl, h("div", { class: "rdb-val-actions" }, dupBtn, delBtn, h("span", { class: "rdb-grow" }), saveRowBtn));
  }

  // --- In-grid Find (Ctrl+F)
  function toggleFindBar(on: boolean): void {
    findOpen = on;
    findBar.hidden = !on;
    findButton.classList.toggle("is-on", on);
    if (on) {
      findInput.focus();
      findInput.select();
      applyFindHighlights(false);
    } else {
      findQuery = "";
      findMatches = [];
      findIndex = 0;
      gridHolder.querySelectorAll(".is-find-match, .is-find-active").forEach((el) => el.classList.remove("is-find-match", "is-find-active"));
      focusGrid();
    }
  }

  function applyFindHighlights(jumpFirst: boolean): void {
    gridHolder.querySelectorAll(".is-find-match, .is-find-active").forEach((el) => el.classList.remove("is-find-match", "is-find-active"));
    findMatches = [];
    findIndex = 0;
    const q = findQuery.trim().toLowerCase();
    if (!q || !page) {
      findCount.textContent = "";
      return;
    }
    const cols = visibleColumns();
    page.rows.forEach((row, r) => {
      cols.forEach((col, c) => {
        const val = row[col];
        if (val !== null && val !== undefined && cellText(val).toLowerCase().includes(q)) {
          findMatches.push({ r, c });
          cellAt(r, c)?.classList.add("is-find-match");
        }
      });
    });
    if (findMatches.length === 0) {
      findCount.textContent = "0 matches";
      return;
    }
    findCount.textContent = `1 / ${formatCount(findMatches.length)}`;
    if (jumpFirst) highlightActiveFind();
  }

  function highlightActiveFind(): void {
    gridHolder.querySelectorAll(".is-find-active").forEach((el) => el.classList.remove("is-find-active"));
    const m = findMatches[findIndex];
    if (!m) return;
    findCount.textContent = `${formatCount(findIndex + 1)} / ${formatCount(findMatches.length)}`;
    const cell = cellAt(m.r, m.c);
    cell?.classList.add("is-find-active");
    cell?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }

  function stepFind(delta: 1 | -1): void {
    if (!findMatches.length) return;
    findIndex = (findIndex + delta + findMatches.length) % findMatches.length;
    highlightActiveFind();
  }

  // --- Column Visibility Popover/Modal
  function openColumnsModal(): void {
    const allCols = page?.columns ?? structure?.columns.map((c) => c.name) ?? [];
    if (!allCols.length) return;
    const qBox = input({ placeholder: "Filter columns…" });
    const list = h("div", { class: "rdb-col-vis-list" });
    const draw = (): void => {
      const q = qBox.value.trim().toLowerCase();
      const shown = allCols.filter((c) => !q || c.toLowerCase().includes(q));
      list.replaceChildren(
        ...shown.map((c) => {
          const info = colInfo(c);
          const cb = h("input", { type: "checkbox" });
          cb.checked = !hiddenCols.has(c);
          cb.addEventListener("change", () => {
            if (cb.checked) hiddenCols.delete(c);
            else if (visibleColumns().length > 1) hiddenCols.add(c);
            else cb.checked = true;
            renderChips();
            renderRows();
          });
          return h(
            "label",
            { class: "rdb-col-vis-row" },
            cb,
            h("span", { class: "rdb-ellipsis" }, c),
            info?.dataType ? h("span", { class: "rdb-tree-type" }, info.dataType) : "",
          );
        }),
      );
    };
    qBox.addEventListener("input", draw);
    draw();
    modal({
      title: `Visible columns (${allCols.length - hiddenCols.size}/${allCols.length})`,
      within: ctx.root,
      body: h("div", { class: "rdb-form" }, qBox, list),
      actions: [
        {
          label: "Show all",
          variant: "ghost",
          keepOpen: true,
          onClick: () => {
            hiddenCols.clear();
            draw();
            renderChips();
            renderRows();
          },
        },
        { label: "Done", variant: "primary", onClick: (close) => close() },
      ],
    });
    setTimeout(() => qBox.focus(), 40);
  }

  // --- Column Statistics Modal (Tabularis ColumnStatsPopover)
  function openColumnStats(column: string): void {
    if (!page) return;
    const st = computeColumnStats(page.rows, column);
    const kpis = h(
      "div",
      { class: "rdb-stats-grid" },
      h("div", { class: "rdb-stat-card" }, h("span", { class: "rdb-muted" }, "Rows (page)"), h("strong", {}, formatCount(st.total))),
      h("div", { class: "rdb-stat-card" }, h("span", { class: "rdb-muted" }, "Distinct"), h("strong", {}, formatCount(st.distinct))),
      h("div", { class: "rdb-stat-card" }, h("span", { class: "rdb-muted" }, "Non-null"), h("strong", {}, formatCount(st.nonNull))),
      h("div", { class: "rdb-stat-card" }, h("span", { class: "rdb-muted" }, "NULL"), h("strong", {}, `${formatCount(st.nulls)} (${st.nullPct}%)`)),
      ...(st.min !== null ? [h("div", { class: "rdb-stat-card" }, h("span", { class: "rdb-muted" }, "Min"), h("strong", { class: "rdb-mono" }, String(st.min)))] : []),
      ...(st.max !== null ? [h("div", { class: "rdb-stat-card" }, h("span", { class: "rdb-muted" }, "Max"), h("strong", { class: "rdb-mono" }, String(st.max)))] : []),
      ...(st.avg !== null ? [h("div", { class: "rdb-stat-card" }, h("span", { class: "rdb-muted" }, "Avg"), h("strong", { class: "rdb-mono" }, String(st.avg)))] : []),
    );
    const dist = st.topValues.length
      ? h(
          "div",
          { class: "rdb-stats-dist" },
          h("h4", {}, "Top values on this page"),
          ...st.topValues.map((tv) =>
            h(
              "div",
              { class: "rdb-stat-bar-row" },
              h("span", { class: "rdb-ellipsis rdb-mono", title: tv.label }, tv.label || "(empty)"),
              h("div", { class: "rdb-stat-bar-track" }, h("div", { class: "rdb-stat-bar-fill", style: `width:${Math.max(4, tv.pct)}%` })),
              h("span", { class: "rdb-muted rdb-count" }, `${formatCount(tv.count)} (${tv.pct}%)`),
            ),
          ),
        )
      : h("p", { class: "rdb-muted" }, "No non-null values on this page.");

    modal({
      title: `Column stats · ${column}`,
      within: ctx.root,
      body: h("div", { class: "rdb-form" }, kpis, dist),
      actions: [{ label: "Close", variant: "primary", onClick: (close) => close() }],
    });
  }

  // --- Staged Pending Changes (Batch mode)
  function stageEdit(rowIndex: number, pk: Record<string, unknown>, column: string, value: unknown, before: unknown): void {
    const key = `${rowIndex}\0${column}`;
    const sameAsOriginal = value === null ? before === null || before === undefined : before !== null && before !== undefined && String(value) === cellText(before);
    if (sameAsOriginal) pendingEdits.delete(key);
    else pendingEdits.set(key, { rowIndex, pk, column, value, before });
    updatePendingBar();
  }

  function updatePendingBar(): void {
    const n = pendingEdits.size;
    pendingBar.hidden = n === 0;
    if (n > 0) {
      pendingLabel.textContent = `${formatCount(n)} staged ${n === 1 ? "change" : "changes"} (not yet saved to database)`;
    }
  }

  function buildPendingSql(): string {
    const grouped = new Map<number, { pk: Record<string, unknown>; changes: Record<string, unknown> }>();
    for (const edit of pendingEdits.values()) {
      const g = grouped.get(edit.rowIndex) ?? { pk: edit.pk, changes: {} };
      g.changes[edit.column] = edit.value;
      grouped.set(edit.rowIndex, g);
    }
    const statements: string[] = [];
    for (const { pk, changes } of grouped.values()) {
      statements.push(generateUpdateSql(conn.engine, o.schema, tableName, Object.keys(changes), pk, changes));
    }
    return statements.join("\n");
  }

  function previewPendingSql(): void {
    const sql = buildPendingSql();
    modal({
      title: `Pending SQL (${pendingEdits.size} ${pendingEdits.size === 1 ? "edit" : "edits"})`,
      within: ctx.root,
      wide: true,
      body: h("pre", { class: "rdb-ddl-code" }, sql),
      actions: [
        { label: "Copy SQL", variant: "ghost", onClick: () => void navigator.clipboard?.writeText(sql).then(() => ctx.toast.success("Copied SQL")) },
        { label: "Close", variant: "primary", onClick: (close) => close() },
      ],
    });
  }

  function discardPendingEdits(): void {
    pendingEdits.clear();
    updatePendingBar();
    renderRows();
  }

  async function commitPendingEdits(): Promise<void> {
    if (pendingEdits.size === 0) return;
    if (!(await guard(`Commit ${pendingEdits.size} changes`))) return;
    const grouped = new Map<number, { pk: Record<string, unknown>; changes: Record<string, unknown> }>();
    for (const edit of pendingEdits.values()) {
      const g = grouped.get(edit.rowIndex) ?? { pk: edit.pk, changes: {} };
      g.changes[edit.column] = edit.value;
      grouped.set(edit.rowIndex, g);
    }
    pendingCommitBtn.disabled = true;
    try {
      for (const { pk, changes } of grouped.values()) {
        await api.updateRow(conn.id, o.database, o.schema, tableName, pk, changes);
      }
      const count = pendingEdits.size;
      pendingEdits.clear();
      updatePendingBar();
      ctx.toast.success(`Committed ${formatCount(count)} ${count === 1 ? "change" : "changes"}`);
      await loadRows(true);
    } catch (err) {
      ctx.toast.error(errorText(err));
    } finally {
      pendingCommitBtn.disabled = false;
    }
  }

  // --- Live auto-refresh
  function setLiveInterval(ms: number): void {
    liveMs = ms;
    window.clearInterval(liveTimer);
    liveTimer = 0;
    liveWrap.classList.toggle("is-live", ms > 0);
    if (ms > 0) {
      liveTimer = window.setInterval(() => {
        if (disposed || editing || document.hidden || !el.isConnected || activeSubTab !== "data") return;
        void loadRows(true);
      }, ms);
    }
    updateStatusBar();
  }

  function toggleValuePanel(on: boolean): void {
    valuePanelOpen = on;
    valuePanel.hidden = !on;
    valuePanelButton.classList.toggle("is-on", on);
    valuePanelButton.setAttribute("aria-pressed", String(on));
    if (on) syncValuePanel();
  }

  function syncValuePanel(): void {
    if (!valuePanelOpen || !page) return;
    const cols = visibleColumns();
    const row = page.rows[at.r];
    const col = cols[at.c];
    if (!row || !col) {
      valColName.textContent = "Inspector";
      valColMeta.textContent = "";
      valInput.value = "";
      valInput.disabled = true;
      valSaveBtn.disabled = true;
      valNullBtn.disabled = true;
      valFormatBtn.disabled = true;
      valTreeToggle.hidden = true;
      valJsonTree.hidden = true;
      rowInspectorBody.replaceChildren(h("div", { class: "rdb-empty-note" }, "Select a row to inspect."));
      return;
    }
    if (inspectorTab === "row") {
      valColName.textContent = `Row ${formatCount(page.offset + at.r + 1)}`;
      valColMeta.textContent = `${page.columns.length} columns · ${tableName}`;
      renderRowInspector(row);
      return;
    }
    const info = colInfo(col);
    const pendingKey = `${at.r}\0${col}`;
    const val = pendingEdits.has(pendingKey) ? pendingEdits.get(pendingKey)?.value : row[col];
    valColName.textContent = col;
    valColMeta.textContent = [info?.dataType ?? "", info?.primaryKey ? "PK" : "", fkFor(col) ? `→ ${fkFor(col)?.refTable}` : ""].filter(Boolean).join(" · ");
    const raw = val === null || val === undefined ? "" : cellText(val);
    valInput.value = raw;
    valInput.placeholder = val === null || val === undefined ? "NULL" : "";
    const parsedJson = parseJsonSafe(val);
    valTreeToggle.hidden = parsedJson === null;
    if (parsedJson !== null && jsonTreeMode) {
      valInput.hidden = true;
      valJsonTree.hidden = false;
      valTreeToggle.textContent = "Raw";
      valJsonTree.replaceChildren(renderJsonNode(null, parsedJson));
    } else {
      valInput.hidden = false;
      valJsonTree.hidden = true;
      valTreeToggle.textContent = "Tree";
    }
    const canEdit = editable() && !conn.readOnly;
    valInput.disabled = !canEdit;
    valSaveBtn.disabled = !canEdit;
    valNullBtn.disabled = !canEdit;
    valFormatBtn.disabled = prettyJson(raw) === null;
  }

  async function saveInspectorValue(nextValue: string | null): Promise<void> {
    if (!page) return;
    const cols = visibleColumns();
    const row = page.rows[at.r];
    const col = cols[at.c];
    if (!row || !col) return;
    const pk = pkOf(row);
    if (!pk) return;
    if (batchMode) {
      stageEdit(at.r, pk, col, nextValue, row[col]);
      renderRows();
      return;
    }
    if (!(await guard("Change"))) return;
    valSaveBtn.disabled = true;
    valNullBtn.disabled = true;
    try {
      await api.updateRow(conn.id, o.database, o.schema, tableName, pk, { [col]: nextValue });
      await loadRows(true);
      flashCell(at.r, at.c);
      syncValuePanel();
    } catch (error) {
      ctx.toast.error(errorText(error));
      syncValuePanel();
    }
  }

  // --- Chips bar (active filters + hidden columns)
  function renderChips(): void {
    const nodes: HTMLElement[] = [];
    filters.forEach((f, idx) => {
      const chip = h(
        "span",
        { class: "rdb-chip" },
        h("button", { class: "rdb-chip-label", type: "button", title: "Edit filter", onClick: () => openFilterDialog(f, idx) }, icon("filter", 11), formatFilterLabel(f)),
        h("button", { class: "rdb-chip-x", type: "button", ariaLabel: `Remove filter ${formatFilterLabel(f)}`, onClick: () => { filters.splice(idx, 1); offset = 0; renderChips(); void loadRows(); } }, icon("close", 11)),
      );
      nodes.push(chip);
    });
    if (filters.length > 0) {
      nodes.push(h("button", { class: "btn btn-sm btn-ghost", type: "button", onClick: () => { filters = []; offset = 0; renderChips(); void loadRows(); } }, "Clear filters"));
    }
    if (hiddenCols.size > 0) {
      nodes.push(
        h(
          "button",
          { class: "rdb-chip rdb-chip-action", type: "button", onClick: () => { hiddenCols.clear(); renderChips(); renderRows(); } },
          `${formatCount(hiddenCols.size)} hidden ${hiddenCols.size === 1 ? "column" : "columns"} · Show all`,
        ),
      );
    }
    chipsBar.replaceChildren(...nodes);
    chipsBar.hidden = nodes.length === 0;
  }

  function applyFilter(filter: ColumnFilter): void {
    filters = upsertFilter(filters, filter);
    offset = 0;
    tabs.show("data");
    renderChips();
    void loadRows();
  }

  function openFilterDialog(existing?: ColumnFilter, editIndex?: number): void {
    const cols = structure?.columns.map((c) => c.name) ?? page?.columns ?? [];
    if (cols.length === 0) {
      ctx.toast.info("Columns are still loading");
      return;
    }
    const colSel = select(cols.map((c) => [c, c]), existing?.column ?? cols[at.c] ?? cols[0] ?? "");
    const opSel = select(FILTER_OPS.map((x) => [x.op, `${x.label} (${x.symbol})`]), existing?.op ?? "eq");
    const valBox = input({ value: existing?.value ?? "", placeholder: "Value" });
    valBox.classList.add("rdb-mono");
    const syncOp = (): void => {
      const meta = FILTER_OPS.find((x) => x.op === opSel.value);
      valBox.disabled = !meta?.needsValue;
    };
    opSel.addEventListener("change", syncOp);
    syncOp();

    modal({
      title: editIndex !== undefined ? "Edit filter" : `Filter ${tableName}`,
      within: ctx.root,
      body: h("div", { class: "rdb-form" }, h("div", { class: "rdb-form-grid" }, field("Column", colSel), field("Condition", opSel)), field("Value", valBox)),
      actions: [
        { label: "Cancel", variant: "ghost", onClick: (close) => close() },
        {
          label: "Apply filter",
          variant: "primary",
          onClick: (close) => {
            const nextFilter: ColumnFilter = {
              column: colSel.value,
              op: opSel.value as FilterOp,
              value: valBox.disabled ? "" : valBox.value,
            };
            if (editIndex !== undefined) {
              filters[editIndex] = nextFilter;
            } else {
              filters = upsertFilter(filters, nextFilter);
            }
            offset = 0;
            close();
            renderChips();
            void loadRows();
          },
        },
      ],
    });
    setTimeout(() => (valBox.disabled ? opSel.focus() : valBox.focus()), 40);
  }

  // --- Data loading & rendering
  async function loadRows(silent = false): Promise<void> {
    if (editing || disposed) return;
    if (!silent) {
      gridHolder.classList.add("rdb-loading");
      gridHolder.setAttribute("aria-busy", "true");
    }
    try {
      page = await api.rows(conn.id, {
        database: o.database,
        schema: o.schema,
        table: tableName,
        limit,
        offset,
        orderBy: orderBy || undefined,
        orderDir,
        search: search || undefined,
        filters: filters.length ? JSON.stringify(filters) : undefined,
      });
      selectedRows.clear();
      lastSelectedRow = null;
      pendingEdits.clear();
      updatePendingBar();
      renderRows();
    } catch (error) {
      if (!silent) gridHolder.replaceChildren(h("pre", { class: "rdb-error-box" }, errorText(error)));
    } finally {
      if (!silent) {
        gridHolder.classList.remove("rdb-loading");
        gridHolder.removeAttribute("aria-busy");
      }
    }
  }

  function pkOf(row: Record<string, unknown>): Record<string, unknown> | null {
    if (!page || page.primaryKeys.length === 0) return null;
    return Object.fromEntries(page.primaryKeys.map((k) => [k, row[k]]));
  }

  const editable = (): boolean => !isView && !!page && page.primaryKeys.length > 0;

  function updateStatusBar(): void {
    const bits: string[] = [];
    if (page) {
      bits.push(`${formatCount(page.total)} ${page.total === 1 ? "row" : "rows"}`);
      if (page.elapsedMs > 0) bits.push(`${page.elapsedMs} ms`);
      if (filters.length > 0 || search) bits.push("filtered");
    }
    if (liveMs > 0) bits.push(`live · ${liveMs / 1000}s`);
    if (batchMode) bits.push("batch edits");
    if (transposed) bits.push("transposed");
    if (page && !isView && page.primaryKeys.length === 0 && page.rows.length > 0) {
      bits.push("Read-only view (table has primary key columns to edit in place)");
    }
    statusLeft.textContent = bits.join(" · ");

    const selCount = selectedRows.size;
    if (selCount > 0 && page) {
      const p = page;
      const picked = [...selectedRows].sort((a, b) => a - b).map((i) => p.rows[i]).filter((x): x is Record<string, unknown> => !!x);
      const cols = visibleColumns();
      statusActions.replaceChildren(
        h("span", { class: "rdb-tag rdb-sel-count" }, `${formatCount(selCount)} selected`),
        h("button", { class: "btn btn-sm btn-ghost", type: "button", onClick: () => void navigator.clipboard?.writeText(toTsv(cols, picked.map((r) => cols.map((c) => r[c])))).then(() => ctx.toast.success("Copied TSV")) }, "Copy TSV"),
        h("button", { class: "btn btn-sm btn-ghost", type: "button", onClick: () => void navigator.clipboard?.writeText(picked.map((r) => generateInsertSql(conn.engine, o.schema, tableName, p.columns, r)).join("")).then(() => ctx.toast.success("Copied SQL")) }, "Copy SQL"),
        ...(editable() && !conn.readOnly
          ? [h("button", { class: "btn btn-sm btn-danger", type: "button", onClick: () => void deleteSelectedRows() }, icon("trash", 13), `Delete (${selCount})`)]
          : []),
      );
    } else {
      statusActions.replaceChildren();
    }
  }

  function renderRows(): void {
    if (!page) return;
    const p = page;
    const cols = visibleColumns();
    const end = Math.min(p.offset + p.rows.length, p.total);
    pageInfo.textContent = p.total ? `${formatCount(p.offset + 1)}–${formatCount(end)} of ${formatCount(p.total)}` : "";
    prev.disabled = p.offset === 0;
    next.disabled = end >= p.total;
    const onePage = p.total <= (PAGE_SIZES[0] ?? 50) && p.offset === 0;
    prev.hidden = onePage;
    next.hidden = onePage;
    size.hidden = onePage;
    updateStatusBar();

    if (p.rows.length === 0) {
      at = { r: 0, c: 0 };
      const filtered = !!search || filters.length > 0;
      gridHolder.replaceChildren(h("div", { class: "rdb-first rdb-grid-empty" },
        filtered ? h("p", {}, "0 rows match the active filter.") : h("p", {}, isView ? "This view shows 0 rows." : "Ready for its first row."),
        h("div", { class: "rdb-actions" },
          filtered
            ? h("button", { class: "btn btn-sm", type: "button", onClick: () => { searchBox.value = ""; search = ""; filters = []; renderChips(); void loadRows(); } }, "Show every row")
            : isView ? "" : h("button", { class: "btn btn-sm btn-primary", type: "button", disabled: conn.readOnly, onClick: () => void addRow() }, icon("plus"), "Add row"),
        ),
      ));
      syncValuePanel();
      return;
    }
    at = { r: Math.min(at.r, p.rows.length - 1), c: Math.min(at.c, Math.max(0, cols.length - 1)) };

    // Transposed view (columns as rows, records as columns — great for wide tables)
    if (transposed) {
      const tHead = h(
        "tr",
        {},
        h("th", { class: "rdb-rownum" }, "Column"),
        ...p.rows.map((_, r) => h("th", {}, `#${formatCount(p.offset + r + 1)}`)),
        h("th", { class: "rdb-fill", ariaHidden: true }),
      );
      const tBody = h(
        "tbody",
        {},
        ...cols.map((c, ci) => {
          const info = colInfo(c);
          const pk = p.primaryKeys.includes(c);
          return h(
            "tr",
            {},
            h("td", { class: `rdb-rownum rdb-t-colhead${pk ? " rdb-pk-text" : ""}`, title: info?.dataType ?? "" }, c),
            ...p.rows.map((row, r) => {
              const pKey = `${r}\0${c}`;
              const val = pendingEdits.has(pKey) ? pendingEdits.get(pKey)?.value : row[c];
              const td = h(
                "td",
                { class: `${isFigure(val) ? "num " : ""}${pendingEdits.has(pKey) ? "is-pending" : ""}` },
                cellContent(val),
              );
              td.dataset.r = String(r);
              td.dataset.c = String(ci);
              td.addEventListener("mousedown", () => moveTo(r, ci, false));
              td.addEventListener("dblclick", () => editCell(td, row, c));
              return td;
            }),
            h("td", { class: "rdb-fill", ariaHidden: true }),
          );
        }),
      );
      const table = h("table", { class: `rdb-grid rdb-grid-data rdb-grid-transposed${editable() ? " is-editable" : ""}`, tabIndex: 0 }, h("thead", {}, tHead), tBody);
      table.addEventListener("keydown", gridKeys);
      gridHolder.replaceChildren(h("div", { class: "rdb-grid-wrap" }, table));
      mark();
      syncValuePanel();
      if (findOpen && findQuery) applyFindHighlights(false);
      return;
    }

    const headRow = h(
      "tr",
      {},
      h("th", { class: "rdb-rownum", ariaHidden: true }, ""),
      ...cols.map((c) => {
        const pk = p.primaryKeys.includes(c);
        const fk = fkFor(c);
        const sorted = orderBy === c;
        const info = colInfo(c);
        const w = colWidths.get(c);
        const thTitle = [c, info?.dataType ?? "", pk ? "primary key" : "", fk ? `→ ${fk.refTable}.${fk.refColumn}` : ""].filter(Boolean).join(" · ");
        const resizer = h("span", { class: "rdb-col-resize", ariaHidden: true });
        const th = h(
          "th",
          {
            class: `${pk ? "rdb-pk " : ""}${fk ? "rdb-fk " : ""}${sorted ? "is-sorted" : ""}`,
            title: thTitle,
            style: w ? `width:${w}px;min-width:${w}px;max-width:${w}px` : "",
          },
          h(
            "button",
            {
              class: "rdb-sort",
              type: "button",
              tabIndex: -1,
              onClick: () => {
                if (orderBy === c) orderDir = orderDir === "asc" ? "desc" : "asc";
                else {
                  orderBy = c;
                  orderDir = "asc";
                }
                void loadRows();
              },
            },
            pk ? icon("key", 11) : fk ? icon("link", 11) : "",
            h(
              "span",
              { class: "rdb-th-stack" },
              h("span", { class: "rdb-th-name" }, c),
              info?.dataType ? h("span", { class: "rdb-th-type" }, info.dataType) : "",
            ),
            sorted ? h("span", { class: `rdb-sort-mark ${orderDir}` }, chevron(11)) : "",
          ),
          resizer,
        );
        th.setAttribute("aria-sort", sorted ? (orderDir === "asc" ? "ascending" : "descending") : "none");
        th.addEventListener("contextmenu", (event) => {
          event.preventDefault();
          columnMenu(event.clientX, event.clientY, c);
        });
        resizer.addEventListener("pointerdown", (event) => {
          event.preventDefault();
          event.stopPropagation();
          resizer.setPointerCapture(event.pointerId);
          const startX = event.clientX;
          const startW = th.getBoundingClientRect().width;
          const move = (e: PointerEvent): void => {
            const nextW = Math.max(64, Math.min(800, Math.round(startW + e.clientX - startX)));
            colWidths.set(c, nextW);
            th.style.width = `${nextW}px`;
            th.style.minWidth = `${nextW}px`;
            th.style.maxWidth = `${nextW}px`;
          };
          const up = (): void => {
            resizer.removeEventListener("pointermove", move);
            resizer.removeEventListener("pointerup", up);
          };
          resizer.addEventListener("pointermove", move);
          resizer.addEventListener("pointerup", up);
        });
        return th;
      }),
      h("th", { class: "rdb-fill", ariaHidden: true }),
    );

    const body = h("tbody");
    p.rows.forEach((row, r) => {
      const rownum = h("td", { class: "rdb-rownum", title: "Click to select row (Shift/Ctrl for multiple)" }, formatCount(p.offset + r + 1));
      const tr = h("tr", { class: selectedRows.has(r) ? "is-selected-row" : "" }, rownum);
      rownum.addEventListener("click", (event) => {
        event.stopPropagation();
        if (event.shiftKey && lastSelectedRow !== null) {
          const lo = Math.min(lastSelectedRow, r);
          const hi = Math.max(lastSelectedRow, r);
          for (let i = lo; i <= hi; i++) selectedRows.add(i);
        } else if (event.ctrlKey || event.metaKey) {
          if (selectedRows.has(r)) selectedRows.delete(r);
          else selectedRows.add(r);
          lastSelectedRow = r;
        } else {
          if (selectedRows.size === 1 && selectedRows.has(r)) selectedRows.clear();
          else {
            selectedRows.clear();
            selectedRows.add(r);
          }
          lastSelectedRow = r;
        }
        syncSelectionClasses();
        updateStatusBar();
      });
      cols.forEach((c, ci) => {
        const pKey = `${r}\0${c}`;
        const isPending = pendingEdits.has(pKey);
        const value = isPending ? pendingEdits.get(pKey)?.value : row[c];
        const text = cellText(value);
        const w = colWidths.get(c);
        const fk = fkFor(c);
        const isBool = typeof value === "boolean";
        const isJson = !isBool && value !== null && value !== undefined && parseJsonSafe(value) !== null;
        const inner = isBool
          ? h("span", { class: `rdb-bool ${value ? "rdb-bool-true" : "rdb-bool-false"}` }, value ? "true" : "false")
          : isJson
            ? h("span", { class: "rdb-cell-inner" }, h("span", { class: "rdb-json-pill" }, "JSON"), h("span", { class: "rdb-ellipsis" }, cellContent(value)))
            : fk && value !== null && value !== undefined && o.onOpenTable
              ? h(
                  "span",
                  { class: "rdb-cell-inner" },
                  h("span", { class: "rdb-ellipsis" }, cellContent(value)),
                  h(
                    "button",
                    {
                      class: "rdb-fk-jump",
                      type: "button",
                      tabIndex: -1,
                      title: `Go to ${fk.refTable}.${fk.refColumn} = ${text}`,
                      onClick: (ev: MouseEvent) => {
                        ev.stopPropagation();
                        o.onOpenTable?.(o.schema, fk.refTable, [{ column: fk.refColumn, op: "eq", value: text }]);
                      },
                    },
                    "↗",
                  ),
                )
              : cellContent(value);
        const td = h(
          "td",
          {
            class: `${isFigure(value) ? "num " : ""}${isPending ? "is-pending" : ""}`,
            title: text.length > 60 ? text.slice(0, 2000) : "",
            style: w ? `max-width:${w}px` : "",
          },
          inner,
        );
        td.dataset.r = String(r);
        td.dataset.c = String(ci);
        td.addEventListener("mousedown", () => moveTo(r, ci, false));
        td.addEventListener("dblclick", () => editCell(td, row, c));
        tr.append(td);
      });
      tr.append(h("td", { class: "rdb-fill", ariaHidden: true }));
      tr.addEventListener("contextmenu", (event) => {
        event.preventDefault();
        const cell = (event.target as HTMLElement).closest("td");
        if (cell?.dataset.c) moveTo(r, Number(cell.dataset.c), false);
        rowMenu(event.clientX, event.clientY, row, r);
      });
      body.append(tr);
    });

    const table = h("table", { class: `rdb-grid rdb-grid-data${editable() ? " is-editable" : ""}`, tabIndex: 0, ariaLabel: `Rows of ${tableName}` }, h("thead", {}, headRow), body);
    table.addEventListener("keydown", gridKeys);
    const hadFocus = gridHolder.contains(document.activeElement);
    gridHolder.replaceChildren(h("div", { class: "rdb-grid-wrap" }, table));
    mark();
    syncValuePanel();
    if (findOpen && findQuery) applyFindHighlights(false);
    if (hadFocus) table.focus({ preventScroll: true });
  }

  function syncSelectionClasses(): void {
    const trs = gridHolder.querySelectorAll<HTMLElement>("tbody > tr");
    trs.forEach((tr, i) => tr.classList.toggle("is-selected-row", selectedRows.has(i)));
  }

  function cellAt(r: number, c: number): HTMLElement | null {
    return gridHolder.querySelector<HTMLElement>(`td[data-r="${r}"][data-c="${c}"]`);
  }

  function flashCell(r: number, c: number): void {
    const fresh = cellAt(r, c);
    fresh?.classList.add("rdb-saved");
    window.setTimeout(() => fresh?.classList.remove("rdb-saved"), 900);
  }

  function mark(): void {
    gridHolder.querySelector(".is-current")?.classList.remove("is-current");
    gridHolder.querySelector("tr.is-current-row")?.classList.remove("is-current-row");
    const td = cellAt(at.r, at.c);
    if (!td) return;
    td.classList.add("is-current");
    td.parentElement?.classList.add("is-current-row");
  }

  function moveTo(r: number, c: number, scroll = true): void {
    if (!page || editing) return;
    const cols = visibleColumns();
    at = { r: Math.max(0, Math.min(page.rows.length - 1, r)), c: Math.max(0, Math.min(Math.max(0, cols.length - 1), c)) };
    mark();
    syncValuePanel();
    if (scroll) cellAt(at.r, at.c)?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }

  function focusGrid(): void {
    gridHolder.querySelector<HTMLElement>(".rdb-grid-data")?.focus();
    mark();
  }

  function gridKeys(event: KeyboardEvent): void {
    if (!page || editing) return;
    const p = page;
    const cols = visibleColumns();
    const mod = event.ctrlKey || event.metaKey;
    const step: Record<string, [number, number]> = { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] };
    const move = step[event.key];
    if (move) {
      event.preventDefault();
      if (mod) moveTo(move[0] ? (move[0] < 0 ? 0 : p.rows.length - 1) : at.r, move[1] ? (move[1] < 0 ? 0 : cols.length - 1) : at.c);
      else if (event.key === "ArrowUp" && at.r === 0) searchBox.focus();
      else moveTo(at.r + move[0], at.c + move[1]);
    } else if (event.key === "Home") {
      event.preventDefault();
      moveTo(mod ? 0 : at.r, 0);
    } else if (event.key === "End") {
      event.preventDefault();
      moveTo(mod ? p.rows.length - 1 : at.r, cols.length - 1);
    } else if (event.key === "PageDown" || event.key === "PageUp") {
      event.preventDefault();
      moveTo(at.r + (event.key === "PageDown" ? 15 : -15), at.c);
    } else if (event.key === "Enter" || event.key === "F2") {
      event.preventDefault();
      const row = p.rows[at.r];
      const column = cols[at.c];
      const td = cellAt(at.r, at.c);
      if (row && column && td) editCell(td, row, column);
    } else if (event.key === "F5") {
      event.preventDefault();
      void refreshAll();
    } else if (event.key === "Delete" && editable() && !conn.readOnly) {
      event.preventDefault();
      if (selectedRows.size > 0) void deleteSelectedRows();
      else {
        const row = p.rows[at.r];
        const pk = row ? pkOf(row) : null;
        if (pk) void deleteRow(pk);
      }
    } else if (mod && (event.key === "f" || event.key === "F")) {
      event.preventDefault();
      toggleFindBar(true);
    } else if (mod && (event.key === "c" || event.key === "C")) {
      const row = p.rows[at.r];
      const column = cols[at.c];
      if (!row || !column || window.getSelection()?.toString()) return;
      event.preventDefault();
      void navigator.clipboard?.writeText(row[column] === null ? "" : cellText(row[column]));
    } else if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
      event.preventDefault();
      const td = cellAt(at.r, at.c);
      const row = p.rows[at.r];
      if (!td || !row) return;
      const rect = td.getBoundingClientRect();
      rowMenu(rect.left + 12, rect.bottom, row, at.r);
    }
  }

  // --- Right-click context menu: Column header
  function columnMenu(x: number, y: number, column: string): void {
    const info = colInfo(column);
    const items: Array<ContextMenuItem | "separator"> = [
      { label: "Sort ascending", icon: "arrowUp", checked: orderBy === column && orderDir === "asc", onClick: () => { orderBy = column; orderDir = "asc"; void loadRows(); } },
      { label: "Sort descending", icon: "arrowDown", checked: orderBy === column && orderDir === "desc", onClick: () => { orderBy = column; orderDir = "desc"; void loadRows(); } },
      ...(orderBy === column ? [{ label: "Clear sort", onClick: () => { orderBy = ""; void loadRows(); } }] : []),
      "separator",
      { label: `Filter by ${column}…`, icon: "filter", onClick: () => openFilterDialog({ column, op: "eq", value: "" }) },
      { label: `${column} IS NULL`, onClick: () => applyFilter({ column, op: "is_null", value: "" }) },
      { label: `${column} IS NOT NULL`, onClick: () => applyFilter({ column, op: "not_null", value: "" }) },
      { label: "Column statistics…", icon: "activity", onClick: () => openColumnStats(column) },
      "separator",
      ...(isView
        ? []
        : [
            { label: "Add column…", icon: "plus", disabled: conn.readOnly, onClick: () => void openAddColumn() },
            ...(info ? [{ label: "Edit column…", icon: "edit", disabled: conn.readOnly, onClick: () => void openEditColumn(info) }] : []),
            { label: "Rename column…", icon: "rename", disabled: conn.readOnly, onClick: () => void openRenameColumn(column) },
            { label: `Create index on ${column}…`, icon: "key", disabled: conn.readOnly, onClick: () => void openCreateIndex(column) },
            "separator" as const,
          ]),
      { label: "Hide column", icon: "eye", disabled: visibleColumns().length <= 1, onClick: () => { hiddenCols.add(column); renderChips(); renderRows(); } },
      { label: "Copy column name", icon: "copy", onClick: () => void navigator.clipboard?.writeText(column).then(() => ctx.toast.success("Copied")) },
      ...(!isView
        ? [
            "separator" as const,
            { label: `Drop column ${column}…`, icon: "trash", danger: true, disabled: conn.readOnly, onClick: () => void dropColumn(column) },
          ]
        : []),
    ];
    contextMenu(x, y, items);
  }

  // --- Right-click context menu: Data cell / row
  function rowMenu(x: number, y: number, row: Record<string, unknown>, rowIndex: number): void {
    if (!page) return;
    const p = page;
    const cols = visibleColumns();
    const pk = pkOf(row);
    const column = cols[at.c];
    const cellVal = column ? row[column] : undefined;
    const isNull = cellVal === null || cellVal === undefined;
    const cellStr = isNull ? "" : cellText(cellVal);
    const shortVal = cellStr.length > 26 ? `${cellStr.slice(0, 26)}…` : cellStr;
    const fk = column ? fkFor(column) : undefined;
    const multiSelected = selectedRows.size > 1 && selectedRows.has(rowIndex);

    const items: Array<ContextMenuItem | "separator"> = [];
    if (column && pk && !isView) {
      items.push(
        {
          label: "Edit cell",
          icon: "edit",
          shortcut: "F2",
          disabled: conn.readOnly,
          onClick: () => {
            const td = cellAt(at.r, at.c);
            if (td) editCell(td, row, column);
          },
        },
        {
          label: "Inspect / edit value",
          icon: "pane",
          onClick: () => {
            toggleValuePanel(true);
            setTimeout(() => valInput.focus(), 30);
          },
        },
        {
          label: "Set NULL",
          disabled: conn.readOnly || isNull,
          onClick: () => void setCellNull(row, column),
        },
      );
    } else if (column) {
      items.push({
        label: "Inspect value",
        icon: "pane",
        onClick: () => toggleValuePanel(true),
      });
    }

    if (fk && !isNull && o.onOpenTable) {
      items.push({
        label: `Go to ${fk.refTable}.${fk.refColumn}`,
        icon: "link",
        onClick: () => o.onOpenTable?.(o.schema, fk.refTable, [{ column: fk.refColumn, op: "eq", value: cellStr }]),
      });
    }

    if (column) {
      items.push(
        "separator",
        {
          label: isNull ? `Filter: ${column} IS NULL` : `Filter: ${column} = ${shortVal}`,
          icon: "filter",
          onClick: () => applyFilter(isNull ? { column, op: "is_null", value: "" } : { column, op: "eq", value: cellStr }),
        },
        {
          label: isNull ? `Exclude NULL (${column})` : `Exclude: ${column} ≠ ${shortVal}`,
          onClick: () => applyFilter(isNull ? { column, op: "not_null", value: "" } : { column, op: "neq", value: cellStr }),
        },
      );
      if (filters.length > 0) {
        items.push({ label: "Clear filters", onClick: () => { filters = []; offset = 0; renderChips(); void loadRows(); } });
      }
    }

    items.push(
      "separator",
      ...(column ? [{ label: "Copy value", icon: "copy", shortcut: "Ctrl+C", onClick: () => void navigator.clipboard?.writeText(isNull ? "" : cellStr) }] : []),
      { label: "Copy row (TSV)", onClick: () => void navigator.clipboard?.writeText(toTsv(cols, [cols.map((c) => row[c])])) },
      { label: "Copy as JSON", onClick: () => void navigator.clipboard?.writeText(JSON.stringify(row, null, 2)) },
      { label: "Copy as SQL INSERT", onClick: () => void navigator.clipboard?.writeText(generateInsertSql(conn.engine, o.schema, tableName, p.columns, row)) },
      { label: "Copy as Markdown", onClick: () => void navigator.clipboard?.writeText(toMarkdownTable(cols, [row])) },
      ...(column
        ? [{ label: "Copy WHERE clause", onClick: () => void navigator.clipboard?.writeText(whereClause(conn.engine, pk ?? { [column]: cellVal })) }]
        : []),
    );

    if (!isView) {
      items.push(
        "separator",
        { label: "Duplicate row…", icon: "copy", disabled: conn.readOnly, onClick: () => void duplicateRow(row) },
        ...(pk ? [{ label: "Edit row…", icon: "edit", disabled: conn.readOnly, onClick: () => void editRow(row) }] : []),
        { label: "Add row…", icon: "plus", disabled: conn.readOnly, onClick: () => void addRow() },
      );
      if (o.onSql && pk) {
        items.push(
          { label: "Generate UPDATE SQL", icon: "terminal", onClick: () => o.onSql?.(generateUpdateSql(conn.engine, o.schema, tableName, p.columns, pk, row)) },
          { label: "Generate DELETE SQL", icon: "terminal", onClick: () => o.onSql?.(generateDeleteSql(conn.engine, o.schema, tableName, pk)) },
        );
      }
      if (pk) {
        items.push(
          "separator",
          multiSelected
            ? { label: `Delete ${formatCount(selectedRows.size)} selected rows…`, icon: "trash", danger: true, disabled: conn.readOnly, onClick: () => void deleteSelectedRows() }
            : { label: "Delete row…", icon: "trash", danger: true, disabled: conn.readOnly, onClick: () => void deleteRow(pk) },
        );
      }
    }
    contextMenu(x, y, items);
  }

  async function setCellNull(row: Record<string, unknown>, column: string): Promise<void> {
    const pk = pkOf(row);
    if (!pk || !(await guard("Change"))) return;
    try {
      await api.updateRow(conn.id, o.database, o.schema, tableName, pk, { [column]: null });
      await loadRows(true);
      flashCell(at.r, at.c);
    } catch (error) {
      ctx.toast.error(errorText(error));
    }
  }

  function editCell(td: HTMLElement, row: Record<string, unknown>, column: string): void {
    if (isView || editing) return;
    const pk = pkOf(row);
    if (!pk) {
      ctx.toast.info("Rows change by their primary key: this table shows its rows to read");
      return;
    }
    if (conn.readOnly) {
      ctx.toast.info(`${conn.name} is open to read`);
      return;
    }
    editing = true;
    const before = row[column];
    const box = h("input", { class: "rdb-cell-input", value: before === null || before === undefined ? "" : cellText(before), spellcheck: false, ariaLabel: `${column}: Enter keeps it, Escape leaves it` });
    const original = [...td.childNodes];
    td.replaceChildren(box);
    td.classList.add("rdb-editing");
    box.focus();
    box.select();
    let done = false;
    const table = td.closest("table") as HTMLElement | null;
    const finish = async (save: boolean, value: unknown = box.value, then: "stay" | "right" | "left" = "stay"): Promise<void> => {
      if (done) return;
      done = true;
      editing = false;
      td.classList.remove("rdb-editing");
      const goOn = (): void => {
        table?.isConnected ? table.focus({ preventScroll: true }) : focusGrid();
        if (then === "right") moveTo(at.r, at.c + 1);
        else if (then === "left") moveTo(at.r, at.c - 1);
        else mark();
      };
      const same = value === null ? before === null : before !== null && value === cellText(before);
      if (!save || same) {
        td.replaceChildren(...original);
        goOn();
        return;
      }
      if (batchMode) {
        const rowIdx = Number(td.dataset.r ?? at.r);
        stageEdit(rowIdx, pk, column, value, before);
        td.classList.add("is-pending");
        td.replaceChildren(value === null ? h("span", { class: "rdb-null" }, "NULL") : cellText(value));
        syncValuePanel();
        goOn();
        return;
      }
      if (!(await guard("Change"))) {
        td.replaceChildren(...original);
        goOn();
        return;
      }
      td.classList.add("rdb-saving");
      td.replaceChildren(value === null ? h("span", { class: "rdb-null" }, "NULL") : cellText(value));
      try {
        await api.updateRow(conn.id, o.database, o.schema, tableName, pk, { [column]: value });
        await loadRows(true);
        goOn();
        const flashCol = then === "right" ? Math.max(0, at.c - 1) : then === "left" ? at.c + 1 : at.c;
        flashCell(at.r, flashCol);
      } catch (error) {
        td.classList.remove("rdb-saving");
        td.replaceChildren(...original);
        ctx.toast.error(errorText(error));
        goOn();
      }
    };
    box.addEventListener("keydown", (event) => {
      event.stopPropagation();
      if (event.key === "Enter") {
        event.preventDefault();
        void finish(true);
      } else if (event.key === "Tab") {
        event.preventDefault();
        void finish(true, box.value, event.shiftKey ? "left" : "right");
      } else if (event.key === "Escape") {
        event.preventDefault();
        void finish(false);
      }
    });
    box.addEventListener("contextmenu", (event) => {
      event.preventDefault();
      event.stopPropagation();
      contextMenu(event.clientX, event.clientY, [{ label: "Set NULL", onClick: () => void finish(true, null) }]);
    });
    box.addEventListener("blur", () => setTimeout(() => void finish(false), 150));
  }

  function rowForm(title: string, values: Record<string, unknown>, onSave: (values: Record<string, unknown>) => Promise<void>): void {
    if (!page) return;
    const inputs = new Map<string, { box: HTMLInputElement; nul: HTMLInputElement }>();
    const rows = page.columns.map((c) => {
      const v = values[c];
      const box = input({ value: v === null || v === undefined ? "" : cellText(v), placeholder: v === undefined ? "default" : "" });
      box.classList.add("rdb-mono");
      const nul = h("input", { type: "checkbox", ariaLabel: `${c} is NULL` });
      nul.checked = v === null;
      nul.addEventListener("change", () => (box.disabled = nul.checked));
      box.disabled = nul.checked;
      inputs.set(c, { box, nul });
      const info = colInfo(c);
      return field(info ? `${c} (${info.dataType})` : c, h("div", { class: "rdb-row-input" }, box, h("label", { class: "rdb-check" }, nul, h("span", {}, "NULL"))));
    });
    const error = h("div", { class: "rdb-test-status bad", role: "alert" });
    modal({
      title,
      within: ctx.root,
      wide: true,
      body: h("div", { class: "rdb-form rdb-row-form" }, ...rows, error),
      actions: [
        { label: "Cancel", variant: "ghost", onClick: (close) => close() },
        {
          label: "Save",
          variant: "primary",
          keepOpen: true,
          onClick: async (close) => {
            const out: Record<string, unknown> = {};
            for (const [c, { box, nul }] of inputs) {
              if (nul.checked) out[c] = null;
              else if (box.value !== "" || values[c] !== undefined) out[c] = box.value;
            }
            try {
              await onSave(out);
              close();
              await loadRows();
            } catch (err) {
              error.textContent = errorText(err);
            }
          },
        },
      ],
    });
  }

  async function addRow(): Promise<void> {
    if (!(await guard("Add"))) return;
    rowForm(`New row in ${tableName}`, {}, async (values) => {
      await api.insertRow(conn.id, o.database, o.schema, tableName, values);
    });
  }

  async function duplicateRow(row: Record<string, unknown>): Promise<void> {
    if (!(await guard("Add"))) return;
    const copy: Record<string, unknown> = { ...row };
    // Omit auto-increment or single-column numeric PK so the database assigns a fresh id.
    if (structure) {
      for (const c of structure.columns) {
        if (c.primaryKey && (c.extra.toLowerCase().includes("auto") || c.defaultValue?.includes("nextval") || (conn.engine === "sqlite" && c.dataType.toUpperCase().includes("INT")))) {
          delete copy[c.name];
        }
      }
    }
    rowForm(`Duplicate row in ${tableName}`, copy, async (values) => {
      await api.insertRow(conn.id, o.database, o.schema, tableName, values);
    });
  }

  async function editRow(row: Record<string, unknown>): Promise<void> {
    const pk = pkOf(row);
    if (!pk || !(await guard("Change"))) return;
    rowForm(`Row of ${tableName}`, row, async (values) => {
      const changed = Object.fromEntries(Object.entries(values).filter(([k, v]) => cellText(v) !== cellText(row[k]) || (v === null) !== (row[k] === null)));
      if (Object.keys(changed).length) await api.updateRow(conn.id, o.database, o.schema, tableName, pk, changed);
    });
  }

  async function deleteRow(pk: Record<string, unknown>): Promise<void> {
    if (!(await guard("Delete"))) return;
    const ok = await confirmDialog({ title: "Delete this row?", message: Object.entries(pk).map(([k, v]) => `${k} = ${cellText(v)}`).join(", "), confirmLabel: "Delete", danger: true, within: ctx.root });
    if (!ok) return;
    try {
      await api.deleteRow(conn.id, o.database, o.schema, tableName, pk);
      await loadRows();
    } catch (error) {
      ctx.toast.error(errorText(error));
    }
  }

  async function deleteSelectedRows(): Promise<void> {
    if (!page || selectedRows.size === 0) return;
    if (!(await guard("Delete"))) return;
    const pks: Array<Record<string, unknown>> = [];
    for (const idx of [...selectedRows].sort((a, b) => a - b)) {
      const row = page.rows[idx];
      const pk = row ? pkOf(row) : null;
      if (pk) pks.push(pk);
    }
    if (pks.length === 0) return;
    const ok = await confirmDialog({
      title: `Delete ${formatCount(pks.length)} ${pks.length === 1 ? "row" : "rows"}?`,
      message: `The selected rows are deleted from ${tableName}.`,
      confirmLabel: "Delete",
      danger: true,
      within: ctx.root,
    });
    if (!ok) return;
    try {
      await api.deleteRowsBatch(conn.id, o.database, o.schema, tableName, pks);
      ctx.toast.success(`Deleted ${formatCount(pks.length)} ${pks.length === 1 ? "row" : "rows"}`);
      await loadRows();
    } catch (error) {
      ctx.toast.error(errorText(error));
    }
  }

  // --- Live Schema Editing (Add/Edit/Rename/Drop Column, Create/Drop Index, Rename/Duplicate Table)
  async function openAddColumn(): Promise<void> {
    if (isView || !(await guard("Add column"))) return;
    const meta = ENGINES[conn.engine];
    const nameBox = input({ placeholder: "notes" });
    const typeBox = input({ value: conn.engine === "sqlite" ? "TEXT" : "VARCHAR(255)" });
    const dlId = `rdb-addcol-types-${conn.engine}`;
    typeBox.setAttribute("list", dlId);
    const defaultBox = input({ placeholder: "optional default" });
    const nullableBox = h("input", { type: "checkbox" });
    nullableBox.checked = true;
    const err = h("div", { class: "rdb-test-status bad", role: "alert" });

    modal({
      title: `Add column to ${tableName}`,
      within: ctx.root,
      body: h(
        "div",
        { class: "rdb-form" },
        h(
          "div",
          { class: "rdb-form-grid" },
          field("Column name", nameBox),
          field("Type", h("div", {}, typeBox, h("datalist", { id: dlId }, ...meta.types.map((t) => h("option", { value: t }))))),
        ),
        field("Default value", defaultBox),
        h("label", { class: "rdb-check" }, nullableBox, h("span", {}, "Allow NULL")),
        err,
      ),
      actions: [
        { label: "Cancel", variant: "ghost", onClick: (close) => close() },
        {
          label: "Add column",
          variant: "primary",
          keepOpen: true,
          onClick: async (close) => {
            const col: NewColumn = {
              name: nameBox.value.trim(),
              dataType: typeBox.value.trim(),
              nullable: nullableBox.checked,
              primaryKey: false,
              autoIncrement: false,
              defaultValue: defaultBox.value.trim(),
            };
            if (!col.name) {
              err.textContent = "Name the column";
              return;
            }
            try {
              await api.addColumn(conn.id, o.database, o.schema, tableName, col);
              close();
              ctx.toast.success(`Added column ${col.name}`);
              await refreshAll();
            } catch (error) {
              err.textContent = errorText(error);
            }
          },
        },
      ],
    });
    setTimeout(() => nameBox.focus(), 40);
  }

  async function openEditColumn(col: ColumnInfo): Promise<void> {
    if (isView || !(await guard("Edit column"))) return;
    const meta = ENGINES[conn.engine];
    const nameBox = input({ value: col.name });
    const typeBox = input({ value: col.dataType });
    const dlId = `rdb-editcol-types-${conn.engine}`;
    typeBox.setAttribute("list", dlId);
    const defaultBox = input({ value: col.defaultValue ?? "" });
    const nullableBox = h("input", { type: "checkbox" });
    nullableBox.checked = col.nullable;
    if (conn.engine === "sqlite") {
      typeBox.disabled = true;
      defaultBox.disabled = true;
      nullableBox.disabled = true;
    }
    const err = h("div", { class: "rdb-test-status bad", role: "alert" });

    modal({
      title: `Edit column ${col.name}`,
      within: ctx.root,
      body: h(
        "div",
        { class: "rdb-form" },
        h(
          "div",
          { class: "rdb-form-grid" },
          field("Column name", nameBox),
          field("Type", h("div", {}, typeBox, h("datalist", { id: dlId }, ...meta.types.map((t) => h("option", { value: t }))))),
        ),
        field("Default value", defaultBox, conn.engine === "sqlite" ? "SQLite renames columns in place; type and defaults change via SQL." : undefined),
        h("label", { class: "rdb-check" }, nullableBox, h("span", {}, "Allow NULL")),
        err,
      ),
      actions: [
        { label: "Cancel", variant: "ghost", onClick: (close) => close() },
        {
          label: "Save column",
          variant: "primary",
          keepOpen: true,
          onClick: async (close) => {
            const nextName = nameBox.value.trim();
            if (!nextName) {
              err.textContent = "Name the column";
              return;
            }
            try {
              await api.alterColumn(conn.id, o.database, o.schema, tableName, {
                oldName: col.name,
                name: nextName,
                dataType: typeBox.value.trim(),
                nullable: nullableBox.checked,
                defaultValue: defaultBox.value.trim(),
              });
              close();
              ctx.toast.success(`Updated column ${nextName}`);
              await refreshAll();
            } catch (error) {
              err.textContent = errorText(error);
            }
          },
        },
      ],
    });
    setTimeout(() => { nameBox.focus(); nameBox.select(); }, 40);
  }

  async function openRenameColumn(oldName: string): Promise<void> {
    if (isView || !(await guard("Rename column"))) return;
    const info = colInfo(oldName) ?? (await api.structure(conn.id, o.database, o.schema, tableName)).columns.find((c) => c.name === oldName);
    if (!info) return;
    const nextName = await promptDialog({
      title: `Rename column ${oldName}`,
      label: "New name",
      value: oldName,
      confirmLabel: "Rename",
      within: ctx.root,
      validate: (v) => (/^[A-Za-z_][A-Za-z0-9_$]{0,62}$/.test(v.trim()) ? null : "Start with a letter or _, then letters, digits, _ or $"),
    });
    if (!nextName || nextName.trim() === oldName) return;
    try {
      await api.alterColumn(conn.id, o.database, o.schema, tableName, {
        oldName,
        name: nextName.trim(),
        dataType: info.dataType,
        nullable: info.nullable,
        defaultValue: info.defaultValue ?? "",
      });
      ctx.toast.success(`Renamed column to ${nextName.trim()}`);
      await refreshAll();
    } catch (error) {
      ctx.toast.error(errorText(error));
    }
  }

  async function dropColumn(column: string): Promise<void> {
    if (isView || !(await guard("Drop column"))) return;
    const ok = await confirmDialog({
      title: `Drop column ${column}?`,
      message: `The column and its data are removed from ${tableName}.`,
      confirmLabel: "Drop column",
      danger: true,
      requireTyped: column,
      within: ctx.root,
    });
    if (!ok) return;
    try {
      await api.dropColumn(conn.id, o.database, o.schema, tableName, column);
      hiddenCols.delete(column);
      filters = filters.filter((f) => f.column !== column);
      if (orderBy === column) orderBy = "";
      renderChips();
      ctx.toast.success(`Dropped column ${column}`);
      await refreshAll();
    } catch (error) {
      ctx.toast.error(errorText(error));
    }
  }

  async function openCreateIndex(preselectColumn?: string): Promise<void> {
    if (isView || !(await guard("Create index"))) return;
    if (!structure) await loadStructure();
    const cols = structure?.columns.map((c) => c.name) ?? page?.columns ?? [];
    if (cols.length === 0) return;
    const picked = new Set<string>(preselectColumn ? [preselectColumn] : [cols[0] as string]);
    const nameBox = input({ value: `idx_${tableName}_${preselectColumn ?? cols[0] ?? "col"}` });
    const uniqueBox = h("input", { type: "checkbox" });
    const err = h("div", { class: "rdb-test-status bad", role: "alert" });
    const checks = cols.map((c) => {
      const cb = h("input", { type: "checkbox" });
      cb.checked = picked.has(c);
      cb.addEventListener("change", () => {
        if (cb.checked) picked.add(c);
        else picked.delete(c);
      });
      return h("label", { class: "rdb-check" }, cb, h("span", { class: "rdb-mono" }, c));
    });
    modal({
      title: `Create index on ${tableName}`,
      within: ctx.root,
      body: h(
        "div",
        { class: "rdb-form" },
        field("Index name", nameBox),
        field("Columns", h("div", { class: "rdb-check-grid" }, ...checks)),
        h("label", { class: "rdb-check" }, uniqueBox, h("span", {}, "Unique index")),
        err,
      ),
      actions: [
        { label: "Cancel", variant: "ghost", onClick: (close) => close() },
        {
          label: "Create index",
          variant: "primary",
          keepOpen: true,
          onClick: async (close) => {
            const idxName = nameBox.value.trim();
            const chosenCols = cols.filter((c) => picked.has(c));
            if (!idxName) {
              err.textContent = "Name the index";
              return;
            }
            if (chosenCols.length === 0) {
              err.textContent = "Choose at least one column";
              return;
            }
            try {
              await api.createIndex(conn.id, o.database, o.schema, tableName, idxName, chosenCols, uniqueBox.checked);
              close();
              ctx.toast.success(`Created index ${idxName}`);
              await refreshAll();
            } catch (error) {
              err.textContent = errorText(error);
            }
          },
        },
      ],
    });
    setTimeout(() => nameBox.focus(), 40);
  }

  async function dropIndex(name: string): Promise<void> {
    if (isView || !(await guard("Drop index"))) return;
    const ok = await confirmDialog({
      title: `Drop index ${name}?`,
      message: `The index is removed from ${tableName}. Rows stay untouched.`,
      confirmLabel: "Drop index",
      danger: true,
      within: ctx.root,
    });
    if (!ok) return;
    try {
      await api.dropIndex(conn.id, o.database, o.schema, tableName, name);
      ctx.toast.success(`Dropped index ${name}`);
      await refreshAll();
    } catch (error) {
      ctx.toast.error(errorText(error));
    }
  }

  async function openCreateForeignKey(): Promise<void> {
    if (isView || !(await guard("Add foreign key"))) return;
    if (conn.engine === "sqlite") {
      ctx.toast.error("SQLite requires defining foreign keys when creating the table.");
      return;
    }
    if (!structure) await loadStructure();
    const localCols = structure?.columns.map((c) => c.name) ?? [];
    if (localCols.length === 0) {
      ctx.toast.error("This table has no columns.");
      return;
    }
    let map;
    try {
      map = await api.schemaMap(conn.id, o.database);
    } catch (err) {
      ctx.toast.error(errorText(err));
      return;
    }
    const targetTables = map.tables.filter((t) => t.kind !== "view");
    if (targetTables.length === 0) {
      ctx.toast.error("No target tables found.");
      return;
    }

    const colSel = h("select", { class: "input" }, ...localCols.map((c) => h("option", { value: c }, c)));
    const refTableSel = h(
      "select",
      { class: "input" },
      ...targetTables.map((t) =>
        h("option", { value: `${t.schema}\0${t.name}` }, conn.engine === "postgres" && t.schema && t.schema !== "public" ? `${t.schema}.${t.name}` : t.name),
      ),
    );
    const refColSel = h("select", { class: "input" });
    const rules = ["NO ACTION", "RESTRICT", "CASCADE", "SET NULL", "SET DEFAULT"];
    const onDeleteSel = h("select", { class: "input" }, ...rules.map((r) => h("option", { value: r }, r)));
    const onUpdateSel = h("select", { class: "input" }, ...rules.map((r) => h("option", { value: r }, r)));
    const nameBox = input({ value: `fk_${tableName}_${localCols[0]}` });
    const status = h("div", { class: "rdb-test-status bad" });

    const syncRefCols = (): void => {
      const [rs = "", rt = ""] = refTableSel.value.split("\0");
      const found = targetTables.find((t) => t.schema === rs && t.name === rt);
      const cols = found?.columns ?? [];
      refColSel.replaceChildren(...cols.map((c) => h("option", { value: c.name }, `${c.name}${c.primaryKey ? " (PK)" : ""}`)));
      const pk = cols.find((c) => c.primaryKey);
      if (pk) refColSel.value = pk.name;
    };
    colSel.addEventListener("change", () => {
      nameBox.value = `fk_${tableName}_${colSel.value}`;
    });
    refTableSel.addEventListener("change", syncRefCols);
    syncRefCols();

    modal({
      title: `Add foreign key on ${tableName}`,
      within: ctx.root,
      body: h(
        "div",
        { class: "rdb-form" },
        field("Constraint name", nameBox),
        h("div", { class: "rdb-form-grid" }, field("Column", colSel), field("References table", refTableSel), field("References column", refColSel)),
        h("div", { class: "rdb-form-grid" }, field("ON DELETE", onDeleteSel), field("ON UPDATE", onUpdateSel)),
        status,
      ),
      actions: [
        { label: "Cancel", variant: "ghost", onClick: (close) => close() },
        {
          label: "Create foreign key",
          variant: "primary",
          keepOpen: true,
          onClick: async (close) => {
            const fkName = nameBox.value.trim();
            const [refSchema = "", refTable = ""] = refTableSel.value.split("\0");
            if (!fkName || !colSel.value || !refTable || !refColSel.value) {
              status.textContent = "Fill in constraint name, column, and referenced table/column.";
              return;
            }
            try {
              await api.createForeignKey(conn.id, o.database, o.schema, tableName, {
                name: fkName,
                column: colSel.value,
                refSchema,
                refTable,
                refColumn: refColSel.value,
                onDelete: onDeleteSel.value,
                onUpdate: onUpdateSel.value,
              });
              close();
              ctx.toast.success(`Created foreign key ${fkName}`);
              await refreshAll();
            } catch (error) {
              status.textContent = errorText(error);
            }
          },
        },
      ],
    });
  }

  async function dropForeignKey(name: string): Promise<void> {
    if (isView || !(await guard("Drop foreign key"))) return;
    const ok = await confirmDialog({
      title: `Drop foreign key ${name}?`,
      message: `The foreign key constraint is removed from ${tableName}.`,
      confirmLabel: "Drop",
      danger: true,
      within: ctx.root,
    });
    if (!ok) return;
    try {
      await api.dropForeignKey(conn.id, o.database, o.schema, tableName, name);
      ctx.toast.success(`Dropped foreign key ${name}`);
      await refreshAll();
    } catch (error) {
      ctx.toast.error(errorText(error));
    }
  }

  async function openRenameTable(): Promise<void> {
    if (isView || !(await guard("Rename table"))) return;
    const nextName = await promptDialog({
      title: `Rename ${tableName}`,
      label: "New table name",
      value: tableName,
      confirmLabel: "Rename",
      within: ctx.root,
      validate: (v) => (/^[A-Za-z_][A-Za-z0-9_$]{0,62}$/.test(v.trim()) ? null : "Start with a letter or _, then letters, digits, _ or $"),
    });
    if (!nextName || nextName.trim() === tableName) return;
    const trimmed = nextName.trim();
    try {
      await api.renameTable(conn.id, o.database, o.schema, tableName, trimmed);
      tableName = trimmed;
      titleHeading.textContent = trimmed;
      o.onRenamed?.(trimmed);
      ctx.toast.success(`Renamed to ${trimmed}`);
      await refreshAll();
    } catch (error) {
      ctx.toast.error(errorText(error));
    }
  }

  async function openDuplicateTable(): Promise<void> {
    if (isView || !(await guard("Duplicate table"))) return;
    const nameBox = input({ value: `${tableName}_copy` });
    const dataBox = h("input", { type: "checkbox" });
    dataBox.checked = true;
    const err = h("div", { class: "rdb-test-status bad", role: "alert" });
    modal({
      title: `Duplicate ${tableName}`,
      within: ctx.root,
      body: h(
        "div",
        { class: "rdb-form" },
        field("New table name", nameBox),
        h("label", { class: "rdb-check" }, dataBox, h("span", {}, "Copy rows too")),
        err,
      ),
      actions: [
        { label: "Cancel", variant: "ghost", onClick: (close) => close() },
        {
          label: "Duplicate",
          variant: "primary",
          keepOpen: true,
          onClick: async (close) => {
            const target = nameBox.value.trim();
            if (!target) {
              err.textContent = "Name the new table";
              return;
            }
            try {
              await api.duplicateTable(conn.id, o.database, o.schema, tableName, target, dataBox.checked);
              close();
              ctx.toast.success(`Created ${target}`);
              o.onDuplicated?.(target);
            } catch (error) {
              err.textContent = errorText(error);
            }
          },
        },
      ],
    });
    setTimeout(() => { nameBox.focus(); nameBox.select(); }, 40);
  }

  // --- Structure rendering
  function section(title: string, count: number, content: HTMLElement): HTMLElement {
    return h("section", { class: "rdb-section" },
      h("div", { class: "rdb-section-title" }, h("h3", {}, title), h("span", { class: "rdb-muted rdb-count" }, formatCount(count))),
      content);
  }

  async function loadStructure(): Promise<void> {
    if (disposed) return;
    if (!structure) structureBody.replaceChildren(h("div", { class: "rdb-skeleton" }, h("span"), h("span"), h("span")));
    try {
      structure = await api.structure(conn.id, o.database, o.schema, tableName);
      const s = structure;
      const cols = h("table", { class: "rdb-list rdb-list-interactive" },
        h("thead", {}, h("tr", {}, h("th", {}, "Column"), h("th", {}, "Type"), h("th", {}, "Null"), h("th", {}, "Default"), h("th", {}, "Extra"))),
        h("tbody", {}, ...s.columns.map((c) => {
          const fk = s.foreignKeys.find((k) => k.column === c.name);
          const tr = h("tr", { title: isView ? c.name : "Double-click or right-click to edit" },
            h("td", {}, h("span", { class: `rdb-list-name${c.primaryKey ? " rdb-pk" : ""}` }, c.primaryKey ? icon("key", 12) : fk ? icon("link", 12) : "", c.name)),
            h("td", { class: "rdb-mono" }, c.dataType),
            h("td", { class: "rdb-muted" }, c.nullable ? "NULL" : "NOT NULL"),
            h("td", { class: "rdb-mono" }, c.defaultValue ?? ""),
            h("td", { class: "rdb-mono rdb-muted" }, c.extra),
          );
          if (!isView) {
            tr.addEventListener("dblclick", () => void openEditColumn(c));
          }
          tr.addEventListener("contextmenu", (event) => {
            event.preventDefault();
            contextMenu(event.clientX, event.clientY, [
              ...(isView
                ? []
                : [
                    { label: "Edit column…", icon: "edit", disabled: conn.readOnly, onClick: () => void openEditColumn(c) },
                    { label: "Rename column…", icon: "rename", disabled: conn.readOnly, onClick: () => void openRenameColumn(c.name) },
                    { label: `Create index on ${c.name}…`, icon: "key", disabled: conn.readOnly, onClick: () => void openCreateIndex(c.name) },
                    "separator" as const,
                  ]),
              { label: `Filter rows by ${c.name}…`, icon: "filter", onClick: () => { tabs.show("data"); openFilterDialog({ column: c.name, op: "eq", value: "" }); } },
              { label: "Copy column name", icon: "copy", onClick: () => void navigator.clipboard?.writeText(c.name).then(() => ctx.toast.success("Copied")) },
              ...(!isView
                ? ["separator" as const, { label: `Drop column ${c.name}…`, icon: "trash", danger: true, disabled: conn.readOnly, onClick: () => void dropColumn(c.name) }]
                : []),
            ]);
          });
          return tr;
        })),
      );
      const indexes = s.indexes.length
        ? h("table", { class: "rdb-list rdb-list-interactive" },
            h("thead", {}, h("tr", {}, h("th", {}, "Index"), h("th", {}, "Kind"), h("th", {}, "Definition"))),
            h("tbody", {}, ...s.indexes.map((i) => {
              const tr = h("tr", {}, h("td", {}, h("span", { class: "rdb-list-name" }, i.name)), h("td", { class: "rdb-muted" }, i.unique ? "unique" : "index"), h("td", { class: "rdb-mono" }, i.definition));
              tr.addEventListener("contextmenu", (event) => {
                event.preventDefault();
                contextMenu(event.clientX, event.clientY, [
                  { label: "Copy name", icon: "copy", onClick: () => void navigator.clipboard?.writeText(i.name).then(() => ctx.toast.success("Copied")) },
                  { label: "Copy definition", icon: "copy", onClick: () => void navigator.clipboard?.writeText(i.definition).then(() => ctx.toast.success("Copied")) },
                  ...(!isView ? ["separator" as const, { label: `Drop index ${i.name}…`, icon: "trash", danger: true, disabled: conn.readOnly, onClick: () => void dropIndex(i.name) }] : []),
                ]);
              });
              return tr;
            })))
        : h("p", { class: "rdb-muted rdb-section-empty" }, "Add an index above to speed up lookups.");
      const keys = s.foreignKeys.length
        ? h("table", { class: "rdb-list rdb-list-interactive" },
            h("thead", {}, h("tr", {}, h("th", {}, "Key"), h("th", {}, "Column"), h("th", {}, "Refers to"))),
            h("tbody", {}, ...s.foreignKeys.map((k) => {
              const tr = h("tr", {},
                h("td", {}, h("span", { class: "rdb-list-name" }, icon("link", 12), k.name)),
                h("td", { class: "rdb-mono" }, k.column),
                h("td", { class: "rdb-mono" }, `${k.refTable}.${k.refColumn}`),
              );
              if (o.onOpenTable) tr.addEventListener("dblclick", () => o.onOpenTable?.(o.schema, k.refTable));
              tr.addEventListener("contextmenu", (event) => {
                event.preventDefault();
                contextMenu(event.clientX, event.clientY, [
                  ...(o.onOpenTable ? [{ label: `Open ${k.refTable}`, icon: "grid", onClick: () => o.onOpenTable?.(o.schema, k.refTable) }] : []),
                  { label: "Copy constraint name", icon: "copy", onClick: () => void navigator.clipboard?.writeText(k.name).then(() => ctx.toast.success("Copied")) },
                  ...(!isView && conn.engine !== "sqlite"
                    ? ["separator" as const, { label: `Drop foreign key ${k.name}…`, icon: "trash", danger: true, disabled: conn.readOnly, onClick: () => void dropForeignKey(k.name) }]
                    : []),
                ]);
              });
              return tr;
            })))
        : h("p", { class: "rdb-muted rdb-section-empty" }, "This table stands on its own.");
      structureBody.replaceChildren(
        section("Columns", s.columns.length, h("div", { class: "rdb-section-body" }, cols)),
        section("Indexes", s.indexes.length, h("div", { class: "rdb-section-body" }, indexes)),
        section("Foreign keys", s.foreignKeys.length, h("div", { class: "rdb-section-body" }, keys)),
      );
      if (page) renderRows();
    } catch (error) {
      structureBody.replaceChildren(h("pre", { class: "rdb-error-box" }, errorText(error)));
    }
  }

  async function loadDdl(): Promise<void> {
    if (disposed) return;
    ddlBody.replaceChildren(h("div", { class: "rdb-skeleton" }, h("span"), h("span"), h("span")));
    try {
      ddlText = await api.ddl(conn.id, o.database, o.schema, tableName);
      const spans = tokenize(ddlText, conn.engine).map((t) =>
        t.kind === "space" || t.kind === "op" || t.kind === "ident" ? t.text : h("span", { class: `rdb-t-${t.kind}` }, t.text),
      );
      ddlBody.replaceChildren(h("pre", { class: "rdb-ddl-code" }, ...spans));
    } catch (error) {
      ddlBody.replaceChildren(h("pre", { class: "rdb-error-box" }, errorText(error)));
    }
  }

  async function truncate(): Promise<void> {
    if (!(await guard("Empty"))) return;
    const ok = await confirmDialog({ title: `Empty ${tableName}?`, message: "Every row of the table is deleted. The table stays.", confirmLabel: "Empty table", danger: true, requireTyped: tableName, within: ctx.root });
    if (!ok) return;
    try {
      await api.truncateTable(conn.id, o.database, o.schema, tableName);
      offset = 0;
      await loadRows();
    } catch (error) {
      ctx.toast.error(errorText(error));
    }
  }

  async function drop(): Promise<void> {
    if (!(await guard("Drop"))) return;
    const ok = await confirmDialog({ title: `Drop ${tableName}?`, message: "The table and all its rows are deleted.", confirmLabel: "Drop", danger: true, requireTyped: tableName, within: ctx.root });
    if (!ok) return;
    try {
      await api.dropTable(conn.id, o.database, o.schema, tableName);
      o.onDropped();
    } catch (error) {
      ctx.toast.error(errorText(error));
    }
  }

  async function refreshAll(): Promise<void> {
    await Promise.all([
      loadRows(false),
      loadStructure(),
      activeSubTab === "ddl" || ddlText ? loadDdl() : Promise.resolve(),
    ]);
  }

  renderChips();
  if (o.initialTab && o.initialTab !== "data") {
    tabs.show(o.initialTab);
  }
  void loadRows();
  void loadStructure();

  return {
    el,
    refresh: refreshAll,
    showTab: (tab) => tabs.show(tab),
    applyFilter,
    openAddColumn: () => void openAddColumn(),
    openCreateIndex: (col) => void openCreateIndex(col),
    openRenameTable: () => void openRenameTable(),
    openDuplicateTable: () => void openDuplicateTable(),
    destroy: () => {
      disposed = true;
      window.clearInterval(liveTimer);
      window.clearTimeout(searchTimer);
    },
  };
}
