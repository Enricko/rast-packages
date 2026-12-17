// A table's tab: its rows (sorted, searched and paged; a double-click edits
// a cell of a table with a primary key) and its structure.

import type { AppContext } from "../../core/app";
import { h } from "../../core/dom";
import { formatCount } from "../../core/format";
import { confirmDialog, contextMenu, modal } from "../../core/ui";
import type { Connection, DbApi, RowsPage, TableStructure } from "./api";
import { cellText, downloadUrl, errorText, field, input, tabStrip, toTsv } from "./common";

export interface TableViewOptions {
  ctx: AppContext;
  api: DbApi;
  conn: Connection;
  database: string;
  schema: string;
  table: string;
  kind: string;
  onImport: () => void;
  onDropped: () => void;
}

export interface TableView {
  el: HTMLElement;
  refresh(): Promise<void>;
}

export function tableView(o: TableViewOptions): TableView {
  const { ctx, api, conn } = o;
  let page: RowsPage | null = null;
  let structure: TableStructure | null = null;
  let limit = 100;
  let offset = 0;
  let orderBy = "";
  let orderDir: "asc" | "desc" = "asc";
  let search = "";
  let editing = false;

  const isView = o.kind !== "table" && o.kind !== "BASE TABLE";
  const guard = async (what: string): Promise<boolean> => {
    if (conn.readOnly) {
      ctx.toast.error(`${conn.name} is read-only`);
      return false;
    }
    if (conn.kind !== "production") return true;
    return confirmDialog({ title: `${what} on production?`, message: `${conn.name} is a production database.`, confirmLabel: what, danger: true, within: ctx.root });
  };

  // --- Data
  const searchBox = h("input", { class: "input rdb-search", type: "search", placeholder: "Search rows", ariaLabel: "Search rows" });
  let searchTimer = 0;
  searchBox.addEventListener("input", () => {
    window.clearTimeout(searchTimer);
    searchTimer = window.setTimeout(() => {
      search = searchBox.value.trim();
      offset = 0;
      void loadRows();
    }, 350);
  });
  const addButton = h("button", { class: "btn btn-sm", type: "button", onClick: () => void addRow() }, "Add row");
  const importButton = h("button", { class: "btn btn-sm", type: "button", onClick: () => o.onImport() }, "Import CSV");
  const exportButton = h("button", { class: "btn btn-sm", type: "button" }, "Export");
  exportButton.addEventListener("click", () => {
    const rect = exportButton.getBoundingClientRect();
    const go = (format: string) => () => downloadUrl(api.exportUrl(conn.id, o.database, o.schema, o.table, format));
    contextMenu(rect.left, rect.bottom, [
      { label: "CSV", onClick: go("csv") },
      { label: "JSON", onClick: go("json") },
      { label: "SQL INSERTs", onClick: go("sql") },
    ], { anchor: exportButton });
  });
  const refreshButton = h("button", { class: "btn btn-sm", type: "button", onClick: () => void loadRows() }, "Refresh");
  const pageInfo = h("span", { class: "rdb-muted" });
  const prev = h("button", { class: "btn btn-sm", type: "button", ariaLabel: "Previous page", onClick: () => { offset = Math.max(0, offset - limit); void loadRows(); } }, "‹");
  const next = h("button", { class: "btn btn-sm", type: "button", ariaLabel: "Next page", onClick: () => { offset += limit; void loadRows(); } }, "›");
  const size = h("select", { class: "input rdb-page-size", ariaLabel: "Rows per page" }, ...[50, 100, 200, 500].map((n) => h("option", { value: String(n) }, String(n))));
  size.value = String(limit);
  size.addEventListener("change", () => {
    limit = Number(size.value);
    offset = 0;
    void loadRows();
  });
  const dataBar = h("div", { class: "rdb-toolbar" }, searchBox, refreshButton, ...(isView ? [] : [addButton, importButton]), exportButton, h("span", { class: "rdb-grow" }), pageInfo, prev, next, size);
  const gridHolder = h("div", { class: "rdb-grid-holder" });
  const note = h("div", { class: "rdb-muted rdb-note" });
  const dataPane = h("div", { class: "rdb-pane" }, dataBar, gridHolder, note);

  // --- Structure
  const structureBody = h("div", { class: "rdb-structure" });
  const truncateButton = h("button", { class: "btn btn-sm", type: "button", onClick: () => void truncate() }, "Empty table");
  const dropButton = h("button", { class: "btn btn-sm btn-danger", type: "button", onClick: () => void drop() }, isView ? "Drop view" : "Drop table");
  const structurePane = h("div", { class: "rdb-pane" }, h("div", { class: "rdb-toolbar" }, h("span", { class: "rdb-grow" }), ...(isView ? [] : [truncateButton]), dropButton), structureBody);

  const tabs = tabStrip(
    [
      { id: "data", label: "Data", pane: dataPane },
      { id: "structure", label: "Structure", pane: structurePane },
    ],
    (id) => {
      if (id === "structure" && !structure) void loadStructure();
    },
  );
  const el = h("div", { class: "rdb-table-view" }, tabs.el, dataPane, structurePane);

  async function loadRows(): Promise<void> {
    if (editing) return;
    gridHolder.classList.add("rdb-loading");
    try {
      page = await api.rows(conn.id, { database: o.database, schema: o.schema, table: o.table, limit, offset, orderBy: orderBy || undefined, orderDir, search: search || undefined });
      renderRows();
    } catch (error) {
      gridHolder.replaceChildren(h("pre", { class: "rdb-error-box" }, errorText(error)));
    } finally {
      gridHolder.classList.remove("rdb-loading");
    }
  }

  function pkOf(row: Record<string, unknown>): Record<string, unknown> | null {
    if (!page || page.primaryKeys.length === 0) return null;
    return Object.fromEntries(page.primaryKeys.map((k) => [k, row[k]]));
  }

  function renderRows(): void {
    if (!page) return;
    const p = page;
    const end = Math.min(p.offset + p.rows.length, p.total);
    pageInfo.textContent = p.total ? `${formatCount(p.offset + 1)}–${formatCount(end)} of ${formatCount(p.total)}` : "0 rows";
    prev.disabled = p.offset === 0;
    next.disabled = end >= p.total;
    note.textContent = isView ? "" : p.primaryKeys.length ? "Double-click a cell to change it." : "Rows are edited by their primary key; this table shows its rows read-only.";
    const head = h("tr", {}, ...p.columns.map((c) => {
      const pk = p.primaryKeys.includes(c);
      const arrow = orderBy === c ? (orderDir === "asc" ? " ▲" : " ▼") : "";
      return h("th", {
        class: pk ? "rdb-pk" : "",
        title: pk ? `${c} (primary key)` : c,
        onClick: () => {
          if (orderBy === c) orderDir = orderDir === "asc" ? "desc" : "asc";
          else {
            orderBy = c;
            orderDir = "asc";
          }
          void loadRows();
        },
      }, `${c}${arrow}`);
    }));
    const body = h("tbody");
    for (const row of p.rows) {
      const tr = h("tr");
      for (const c of p.columns) {
        const value = row[c];
        const text = cellText(value);
        const td = h("td", { title: text.length > 60 ? text.slice(0, 2000) : "" }, value === null || value === undefined ? h("span", { class: "rdb-null" }, "NULL") : text.length > 300 ? `${text.slice(0, 300)}…` : text);
        if (!isView && p.primaryKeys.length) td.addEventListener("dblclick", () => editCell(td, row, c));
        tr.append(td);
      }
      tr.addEventListener("contextmenu", (event) => {
        event.preventDefault();
        rowMenu(event.clientX, event.clientY, row);
      });
      body.append(tr);
    }
    gridHolder.replaceChildren(h("div", { class: "rdb-grid-wrap" }, h("table", { class: "rdb-grid rdb-grid-data" }, h("thead", {}, head), body)));
  }

  function rowMenu(x: number, y: number, row: Record<string, unknown>): void {
    if (!page) return;
    const cols = page.columns;
    const pk = pkOf(row);
    contextMenu(x, y, [
      { label: "Copy row", onClick: () => void navigator.clipboard?.writeText(toTsv(cols, [cols.map((c) => row[c])])) },
      { label: "Copy as JSON", onClick: () => void navigator.clipboard?.writeText(JSON.stringify(row, null, 2)) },
      ...(pk && !isView
        ? (["separator", { label: "Edit row…", onClick: () => void editRow(row) }, { label: "Delete row", danger: true, onClick: () => void deleteRow(pk) }] as const)
        : []),
    ]);
  }

  function editCell(td: HTMLElement, row: Record<string, unknown>, column: string): void {
    const pk = pkOf(row);
    if (!pk || editing) return;
    editing = true;
    const before = row[column];
    const box = h("input", { class: "rdb-cell-input", value: before === null || before === undefined ? "" : cellText(before), spellcheck: false });
    const original = [...td.childNodes];
    td.replaceChildren(box);
    td.classList.add("rdb-editing");
    box.focus();
    box.select();
    let done = false;
    const finish = async (save: boolean, value: unknown = box.value): Promise<void> => {
      if (done) return;
      done = true;
      editing = false;
      td.classList.remove("rdb-editing");
      if (!save || value === cellText(before)) {
        td.replaceChildren(...original);
        return;
      }
      if (!(await guard("Change"))) {
        td.replaceChildren(...original);
        return;
      }
      try {
        await api.updateRow(conn.id, o.database, o.schema, o.table, pk, { [column]: value });
        await loadRows();
      } catch (error) {
        td.replaceChildren(...original);
        ctx.toast.error(errorText(error));
      }
    };
    box.addEventListener("keydown", (event) => {
      if (event.key === "Enter") void finish(true);
      else if (event.key === "Escape") {
        event.stopPropagation();
        void finish(false);
      }
    });
    box.addEventListener("contextmenu", (event) => {
      event.preventDefault();
      contextMenu(event.clientX, event.clientY, [{ label: "Set NULL", onClick: () => void finish(true, null) }]);
    });
    box.addEventListener("blur", () => setTimeout(() => void finish(false), 120));
  }

  function rowForm(title: string, values: Record<string, unknown>, onSave: (values: Record<string, unknown>) => Promise<void>): void {
    if (!page) return;
    const inputs = new Map<string, { box: HTMLInputElement; nul: HTMLInputElement }>();
    const rows = page.columns.map((c) => {
      const v = values[c];
      const box = input({ value: v === null || v === undefined ? "" : cellText(v), placeholder: v === undefined ? "default" : "" });
      const nul = h("input", { type: "checkbox", title: "NULL" });
      nul.checked = v === null;
      nul.addEventListener("change", () => (box.disabled = nul.checked));
      box.disabled = nul.checked;
      inputs.set(c, { box, nul });
      return field(c, h("div", { class: "rdb-row-input" }, box, h("label", { class: "rdb-check" }, nul, h("span", {}, "NULL"))));
    });
    const error = h("div", { class: "rdb-test-status bad" });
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
    rowForm(`New row in ${o.table}`, {}, async (values) => {
      await api.insertRow(conn.id, o.database, o.schema, o.table, values);
    });
  }

  async function editRow(row: Record<string, unknown>): Promise<void> {
    const pk = pkOf(row);
    if (!pk || !(await guard("Change"))) return;
    rowForm(`Row of ${o.table}`, row, async (values) => {
      const changed = Object.fromEntries(Object.entries(values).filter(([k, v]) => cellText(v) !== cellText(row[k]) || (v === null) !== (row[k] === null)));
      if (Object.keys(changed).length) await api.updateRow(conn.id, o.database, o.schema, o.table, pk, changed);
    });
  }

  async function deleteRow(pk: Record<string, unknown>): Promise<void> {
    if (conn.readOnly) return void ctx.toast.error(`${conn.name} is read-only`);
    const ok = await confirmDialog({ title: "Delete this row?", message: Object.entries(pk).map(([k, v]) => `${k} = ${cellText(v)}`).join(", "), confirmLabel: "Delete", danger: true, within: ctx.root });
    if (!ok) return;
    try {
      await api.deleteRow(conn.id, o.database, o.schema, o.table, pk);
      await loadRows();
    } catch (error) {
      ctx.toast.error(errorText(error));
    }
  }

  async function loadStructure(): Promise<void> {
    structureBody.replaceChildren(h("div", { class: "rdb-muted" }, "Loading…"));
    try {
      structure = await api.structure(conn.id, o.database, o.schema, o.table);
      const s = structure;
      const cols = h("table", { class: "rdb-grid" },
        h("thead", {}, h("tr", {}, h("th", {}, "Column"), h("th", {}, "Type"), h("th", {}, "Nullable"), h("th", {}, "Default"), h("th", {}, "Key"), h("th", {}, "Extra"))),
        h("tbody", {}, ...s.columns.map((c) => h("tr", {},
          h("td", { class: c.primaryKey ? "rdb-pk" : "" }, c.name),
          h("td", { class: "rdb-mono" }, c.dataType),
          h("td", {}, c.nullable ? "NULL" : "NOT NULL"),
          h("td", { class: "rdb-mono" }, c.defaultValue ?? ""),
          h("td", {}, c.primaryKey ? "primary" : ""),
          h("td", { class: "rdb-mono" }, c.extra),
        ))),
      );
      const indexes = s.indexes.length
        ? h("table", { class: "rdb-grid" }, h("tbody", {}, ...s.indexes.map((i) => h("tr", {}, h("td", {}, i.name), h("td", {}, i.unique ? "unique" : ""), h("td", { class: "rdb-mono" }, i.definition)))))
        : h("p", { class: "rdb-muted" }, "0 indexes.");
      const keys = s.foreignKeys.length
        ? h("table", { class: "rdb-grid" }, h("tbody", {}, ...s.foreignKeys.map((k) => h("tr", {}, h("td", {}, k.name), h("td", { class: "rdb-mono" }, `${k.column} → ${k.refTable}.${k.refColumn}`)))))
        : h("p", { class: "rdb-muted" }, "0 foreign keys.");
      structureBody.replaceChildren(
        h("h3", {}, "Columns"), h("div", { class: "rdb-grid-wrap rdb-grid-auto" }, cols),
        h("h3", {}, "Indexes"), h("div", { class: "rdb-grid-wrap rdb-grid-auto" }, indexes),
        h("h3", {}, "Foreign keys"), h("div", { class: "rdb-grid-wrap rdb-grid-auto" }, keys),
      );
    } catch (error) {
      structureBody.replaceChildren(h("pre", { class: "rdb-error-box" }, errorText(error)));
    }
  }

  async function truncate(): Promise<void> {
    if (conn.readOnly) return void ctx.toast.error(`${conn.name} is read-only`);
    const ok = await confirmDialog({ title: `Empty ${o.table}?`, message: "Every row of the table is deleted. The table stays.", confirmLabel: "Empty table", danger: true, requireTyped: o.table, within: ctx.root });
    if (!ok) return;
    try {
      await api.truncateTable(conn.id, o.database, o.schema, o.table);
      offset = 0;
      await loadRows();
    } catch (error) {
      ctx.toast.error(errorText(error));
    }
  }

  async function drop(): Promise<void> {
    if (conn.readOnly) return void ctx.toast.error(`${conn.name} is read-only`);
    const ok = await confirmDialog({ title: `Drop ${o.table}?`, message: "The table and all its rows are deleted.", confirmLabel: "Drop", danger: true, requireTyped: o.table, within: ctx.root });
    if (!ok) return;
    try {
      await api.dropTable(conn.id, o.database, o.schema, o.table);
      o.onDropped();
    } catch (error) {
      ctx.toast.error(errorText(error));
    }
  }

  void loadRows();
  return {
    el,
    refresh: async () => {
      await loadRows();
      if (structure) await loadStructure();
    },
  };
}
