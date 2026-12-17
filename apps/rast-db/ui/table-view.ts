// A table's tab: its rows (sorted, searched and paged) and its structure.
//
// The rows are the tab: a bar with the table's name, Rows / Structure, SQL
// and More; a toolbar to search, add, import and export, with the page on
// the right; then the grid. One cell is the current one (click, or the arrow
// keys once the grid has focus): Enter or a double-click changes it in place
// (Enter keeps, Tab keeps and moves on, Escape leaves it), Ctrl+C copies it.
// Rows change by their primary key.

import type { AppContext } from "../../core/app";
import { h } from "../../core/dom";
import { formatCount } from "../../core/format";
import { confirmDialog, contextMenu, modal } from "../../core/ui";
import type { Connection, DbApi, RowsPage, TableStructure } from "./api";
import { cellContent, cellText, chevron, downloadUrl, errorText, field, icon, input, isFigure, tabStrip, toTsv } from "./common";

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
  /** Open a SQL editor on this table's database with `text`. */
  onSql?: (text: string) => void;
}

export interface TableView {
  el: HTMLElement;
  refresh(): Promise<void>;
}

const PAGE_SIZES = [50, 100, 200, 500];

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
  /** The current cell: row and column of the page shown. */
  let at = { r: 0, c: 0 };

  const isView = o.kind !== "table" && o.kind !== "BASE TABLE";
  const quote = (name: string): string => (conn.engine === "mysql" ? `\`${name.replace(/`/g, "``")}\`` : `"${name.replace(/"/g, '""')}"`);
  const ref = conn.engine === "postgres" && o.schema && o.schema !== "public" ? `${quote(o.schema)}.${quote(o.table)}` : quote(o.table);
  const guard = async (what: string): Promise<boolean> => {
    if (conn.readOnly) {
      ctx.toast.info(`${conn.name} is open to read`);
      return false;
    }
    if (conn.kind !== "production") return true;
    return confirmDialog({ title: `${what} on production?`, message: `${conn.name} is a production database.`, confirmLabel: what, danger: true, within: ctx.root });
  };

  // --- Head: name, Rows / Structure, SQL, More
  const where = conn.engine === "sqlite" ? conn.name : `${o.database} · ${conn.name}`;
  const moreButton = h("button", { class: "btn btn-sm btn-ghost rdb-icon-button", type: "button", title: "More", ariaLabel: `More for ${o.table}` }, icon("more", 16));
  moreButton.addEventListener("click", () => {
    const rect = moreButton.getBoundingClientRect();
    contextMenu(rect.right - 200, rect.bottom + 4, [
      ...(o.onSql ? [{ label: "SELECT in a SQL editor", icon: "terminal", onClick: () => o.onSql?.(`SELECT *\nFROM ${ref}\nLIMIT 100;\n`) }] : []),
      { label: "Copy name", icon: "copy", onClick: () => void navigator.clipboard?.writeText(o.table) },
      ...(isView ? [] : [{ label: "Empty table…", icon: "trash", disabled: conn.readOnly, onClick: () => void truncate() }]),
      { label: isView ? "Drop view…" : "Drop table…", icon: "trash", danger: true, disabled: conn.readOnly, onClick: () => void drop() },
    ], { anchor: moreButton });
  });

  // --- Rows
  const searchBox = h("input", { class: "input rdb-search-input", type: "search", placeholder: "Search rows", ariaLabel: "Search rows" });
  const searchField = h("label", { class: "rdb-search" }, icon("search", 14), searchBox);
  let searchTimer = 0;
  searchBox.addEventListener("input", () => {
    window.clearTimeout(searchTimer);
    searchTimer = window.setTimeout(() => {
      search = searchBox.value.trim();
      offset = 0;
      void loadRows();
    }, 300);
  });
  searchBox.addEventListener("keydown", (event) => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      focusGrid();
    }
  });
  const addButton = h("button", { class: "btn btn-sm", type: "button", disabled: conn.readOnly, onClick: () => void addRow() }, icon("plus"), "Add row");
  const importButton = h("button", { class: "btn btn-sm btn-ghost", type: "button", disabled: conn.readOnly, onClick: () => o.onImport() }, "Import CSV");
  const exportButton = h("button", { class: "btn btn-sm btn-ghost", type: "button" }, "Export");
  exportButton.addEventListener("click", () => {
    const rect = exportButton.getBoundingClientRect();
    const go = (format: string) => () => downloadUrl(api.exportUrl(conn.id, o.database, o.schema, o.table, format));
    contextMenu(rect.left, rect.bottom + 4, [
      { label: "CSV", onClick: go("csv") },
      { label: "JSON", onClick: go("json") },
      { label: "SQL INSERTs", onClick: go("sql") },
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
  const dataBar = h("div", { class: "rdb-toolbar" }, searchField, ...(isView ? [] : [addButton, importButton]), exportButton, h("span", { class: "rdb-grow" }), pageInfo, prev, next, size);
  const gridHolder = h("div", { class: "rdb-grid-holder" });
  const note = h("div", { class: "rdb-note" });
  const dataPane = h("div", { class: "rdb-pane" }, dataBar, gridHolder, note);

  // --- Structure
  const structureBody = h("div", { class: "rdb-structure" });
  const structurePane = h("div", { class: "rdb-pane rdb-pane-scroll" }, structureBody);

  const tabs = tabStrip(
    [
      { id: "data", label: "Rows", pane: dataPane },
      { id: "structure", label: "Structure", pane: structurePane },
    ],
    (id) => {
      if (id === "structure" && !structure) void loadStructure();
    },
  );
  const head = h("div", { class: "rdb-view-head" },
    h("div", { class: "rdb-view-title" }, h("h2", {}, o.table), h("span", { class: "rdb-muted" }, isView ? `view · ${where}` : where)),
    tabs.el,
    h("span", { class: "rdb-grow" }),
    moreButton,
  );
  const el = h("div", { class: "rdb-table-view" }, head, dataPane, structurePane);

  async function loadRows(): Promise<void> {
    if (editing) return;
    gridHolder.classList.add("rdb-loading");
    gridHolder.setAttribute("aria-busy", "true");
    try {
      page = await api.rows(conn.id, { database: o.database, schema: o.schema, table: o.table, limit, offset, orderBy: orderBy || undefined, orderDir, search: search || undefined });
      renderRows();
    } catch (error) {
      gridHolder.replaceChildren(h("pre", { class: "rdb-error-box" }, errorText(error)));
    } finally {
      gridHolder.classList.remove("rdb-loading");
      gridHolder.removeAttribute("aria-busy");
    }
  }

  function pkOf(row: Record<string, unknown>): Record<string, unknown> | null {
    if (!page || page.primaryKeys.length === 0) return null;
    return Object.fromEntries(page.primaryKeys.map((k) => [k, row[k]]));
  }

  const editable = (): boolean => !isView && !!page && page.primaryKeys.length > 0;

  function renderRows(): void {
    if (!page) return;
    const p = page;
    const end = Math.min(p.offset + p.rows.length, p.total);
    pageInfo.textContent = p.total ? `${formatCount(p.offset + 1)}–${formatCount(end)} of ${formatCount(p.total)}` : "";
    prev.disabled = p.offset === 0;
    next.disabled = end >= p.total;
    const onePage = p.total <= (PAGE_SIZES[0] ?? 50) && p.offset === 0;
    prev.hidden = onePage;
    next.hidden = onePage;
    size.hidden = onePage;
    note.textContent = isView || p.primaryKeys.length || p.rows.length === 0 ? "" : "Rows change by their primary key: this table shows its rows to read.";
    note.hidden = !note.textContent;

    if (p.rows.length === 0) {
      at = { r: 0, c: 0 };
      gridHolder.replaceChildren(h("div", { class: "rdb-first rdb-grid-empty" },
        search ? h("p", {}, `0 rows match “${search}”.`) : h("p", {}, isView ? "This view shows 0 rows." : "Ready for its first row."),
        h("div", { class: "rdb-actions" },
          search
            ? h("button", { class: "btn btn-sm", type: "button", onClick: () => { searchBox.value = ""; search = ""; void loadRows(); } }, "Show every row")
            : isView ? "" : h("button", { class: "btn btn-sm btn-primary", type: "button", disabled: conn.readOnly, onClick: () => void addRow() }, icon("plus"), "Add row"),
        ),
      ));
      return;
    }
    at = { r: Math.min(at.r, p.rows.length - 1), c: Math.min(at.c, p.columns.length - 1) };

    const headRow = h("tr", {}, h("th", { class: "rdb-rownum", ariaHidden: true }, ""), ...p.columns.map((c) => {
      const pk = p.primaryKeys.includes(c);
      const sorted = orderBy === c;
      const th = h("th", { class: `${pk ? "rdb-pk " : ""}${sorted ? "is-sorted" : ""}`, title: pk ? `${c} · primary key` : c },
        h("button", {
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
        }, pk ? icon("key", 11) : "", h("span", { class: "rdb-th-name" }, c), sorted ? h("span", { class: `rdb-sort-mark ${orderDir}` }, chevron(11)) : ""));
      th.setAttribute("aria-sort", sorted ? (orderDir === "asc" ? "ascending" : "descending") : "none");
      return th;
    }), h("th", { class: "rdb-fill", ariaHidden: true }));
    const body = h("tbody");
    p.rows.forEach((row, r) => {
      const tr = h("tr", {}, h("td", { class: "rdb-rownum", ariaHidden: true }, formatCount(p.offset + r + 1)));
      p.columns.forEach((c, ci) => {
        const value = row[c];
        const text = cellText(value);
        const td = h("td", { class: isFigure(value) ? "num" : "", title: text.length > 60 ? text.slice(0, 2000) : "" }, cellContent(value));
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
        rowMenu(event.clientX, event.clientY, row);
      });
      body.append(tr);
    });
    const table = h("table", { class: `rdb-grid rdb-grid-data${editable() ? " is-editable" : ""}`, tabIndex: 0, ariaLabel: `Rows of ${o.table}` }, h("thead", {}, headRow), body);
    table.addEventListener("keydown", gridKeys);
    const hadFocus = gridHolder.contains(document.activeElement);
    gridHolder.replaceChildren(h("div", { class: "rdb-grid-wrap" }, table));
    mark();
    if (hadFocus) table.focus({ preventScroll: true });
  }

  function cellAt(r: number, c: number): HTMLElement | null {
    return gridHolder.querySelector<HTMLElement>(`td[data-r="${r}"][data-c="${c}"]`);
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
    at = { r: Math.max(0, Math.min(page.rows.length - 1, r)), c: Math.max(0, Math.min(page.columns.length - 1, c)) };
    mark();
    if (scroll) cellAt(at.r, at.c)?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }

  function focusGrid(): void {
    gridHolder.querySelector<HTMLElement>(".rdb-grid-data")?.focus();
    mark();
  }

  function gridKeys(event: KeyboardEvent): void {
    if (!page || editing) return;
    const p = page;
    const mod = event.ctrlKey || event.metaKey;
    const step: Record<string, [number, number]> = { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] };
    const move = step[event.key];
    if (move) {
      event.preventDefault();
      if (mod) moveTo(move[0] ? (move[0] < 0 ? 0 : p.rows.length - 1) : at.r, move[1] ? (move[1] < 0 ? 0 : p.columns.length - 1) : at.c);
      else if (event.key === "ArrowUp" && at.r === 0) searchBox.focus();
      else moveTo(at.r + move[0], at.c + move[1]);
    } else if (event.key === "Home") {
      event.preventDefault();
      moveTo(mod ? 0 : at.r, 0);
    } else if (event.key === "End") {
      event.preventDefault();
      moveTo(mod ? p.rows.length - 1 : at.r, p.columns.length - 1);
    } else if (event.key === "PageDown" || event.key === "PageUp") {
      event.preventDefault();
      moveTo(at.r + (event.key === "PageDown" ? 15 : -15), at.c);
    } else if (event.key === "Enter" || event.key === "F2") {
      event.preventDefault();
      const row = p.rows[at.r];
      const column = p.columns[at.c];
      const td = cellAt(at.r, at.c);
      if (row && column && td) editCell(td, row, column);
    } else if (mod && (event.key === "c" || event.key === "C")) {
      const row = p.rows[at.r];
      const column = p.columns[at.c];
      if (!row || !column || window.getSelection()?.toString()) return;
      event.preventDefault();
      void navigator.clipboard?.writeText(row[column] === null ? "" : cellText(row[column]));
    } else if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
      event.preventDefault();
      const td = cellAt(at.r, at.c);
      const row = p.rows[at.r];
      if (!td || !row) return;
      const rect = td.getBoundingClientRect();
      rowMenu(rect.left + 12, rect.bottom, row);
    }
  }

  function rowMenu(x: number, y: number, row: Record<string, unknown>): void {
    if (!page) return;
    const cols = page.columns;
    const pk = pkOf(row);
    const column = cols[at.c];
    contextMenu(x, y, [
      ...(column ? [{ label: "Copy value", icon: "copy", onClick: () => void navigator.clipboard?.writeText(row[column] === null ? "" : cellText(row[column])) }] : []),
      { label: "Copy row", onClick: () => void navigator.clipboard?.writeText(toTsv(cols, [cols.map((c) => row[c])])) },
      { label: "Copy as JSON", onClick: () => void navigator.clipboard?.writeText(JSON.stringify(row, null, 2)) },
      ...(pk && !isView
        ? (["separator", { label: "Edit row…", icon: "edit", disabled: conn.readOnly, onClick: () => void editRow(row) }, { label: "Delete row…", icon: "trash", danger: true, disabled: conn.readOnly, onClick: () => void deleteRow(pk) }] as const)
        : []),
    ]);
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
    const finish = async (save: boolean, value: unknown = box.value, then: "stay" | "right" = "stay"): Promise<void> => {
      if (done) return;
      done = true;
      editing = false;
      td.classList.remove("rdb-editing");
      const goOn = (): void => {
        table?.isConnected ? table.focus({ preventScroll: true }) : focusGrid();
        if (then === "right") moveTo(at.r, at.c + 1);
        else mark();
      };
      const same = value === null ? before === null : before !== null && value === cellText(before);
      if (!save || same) {
        td.replaceChildren(...original);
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
        await api.updateRow(conn.id, o.database, o.schema, o.table, pk, { [column]: value });
        await loadRows();
        goOn();
        const fresh = cellAt(at.r, then === "right" ? Math.max(0, at.c - 1) : at.c);
        fresh?.classList.add("rdb-saved");
        window.setTimeout(() => fresh?.classList.remove("rdb-saved"), 900);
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
        void finish(true, box.value, "right");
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
      return field(c, h("div", { class: "rdb-row-input" }, box, h("label", { class: "rdb-check" }, nul, h("span", {}, "NULL"))));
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
    if (!(await guard("Delete"))) return;
    const ok = await confirmDialog({ title: "Delete this row?", message: Object.entries(pk).map(([k, v]) => `${k} = ${cellText(v)}`).join(", "), confirmLabel: "Delete", danger: true, within: ctx.root });
    if (!ok) return;
    try {
      await api.deleteRow(conn.id, o.database, o.schema, o.table, pk);
      await loadRows();
    } catch (error) {
      ctx.toast.error(errorText(error));
    }
  }

  function section(title: string, count: number, content: HTMLElement): HTMLElement {
    return h("section", { class: "rdb-section" },
      h("div", { class: "rdb-section-title" }, h("h3", {}, title), h("span", { class: "rdb-muted rdb-count" }, formatCount(count))),
      content);
  }

  async function loadStructure(): Promise<void> {
    structureBody.replaceChildren(h("div", { class: "rdb-skeleton" }, h("span"), h("span"), h("span")));
    try {
      structure = await api.structure(conn.id, o.database, o.schema, o.table);
      const s = structure;
      const cols = h("table", { class: "rdb-list" },
        h("thead", {}, h("tr", {}, h("th", {}, "Column"), h("th", {}, "Type"), h("th", {}, "Null"), h("th", {}, "Default"), h("th", {}, "Extra"))),
        h("tbody", {}, ...s.columns.map((c) => h("tr", {},
          h("td", {}, h("span", { class: `rdb-list-name${c.primaryKey ? " rdb-pk" : ""}` }, c.primaryKey ? icon("key", 12) : "", c.name)),
          h("td", { class: "rdb-mono" }, c.dataType),
          h("td", { class: "rdb-muted" }, c.nullable ? "NULL" : "NOT NULL"),
          h("td", { class: "rdb-mono" }, c.defaultValue ?? ""),
          h("td", { class: "rdb-mono rdb-muted" }, c.extra),
        ))),
      );
      const indexes = s.indexes.length
        ? h("table", { class: "rdb-list" },
            h("thead", {}, h("tr", {}, h("th", {}, "Index"), h("th", {}, "Kind"), h("th", {}, "Columns"))),
            h("tbody", {}, ...s.indexes.map((i) => h("tr", {}, h("td", {}, h("span", { class: "rdb-list-name" }, i.name)), h("td", { class: "rdb-muted" }, i.unique ? "unique" : "index"), h("td", { class: "rdb-mono" }, i.definition)))))
        : h("p", { class: "rdb-muted rdb-section-empty" }, "Rows are found by reading the table: a SQL editor adds an index.");
      const keys = s.foreignKeys.length
        ? h("table", { class: "rdb-list" },
            h("thead", {}, h("tr", {}, h("th", {}, "Key"), h("th", {}, "Column"), h("th", {}, "Refers to"))),
            h("tbody", {}, ...s.foreignKeys.map((k) => h("tr", {}, h("td", {}, h("span", { class: "rdb-list-name" }, k.name)), h("td", { class: "rdb-mono" }, k.column), h("td", { class: "rdb-mono" }, `${k.refTable}.${k.refColumn}`)))))
        : h("p", { class: "rdb-muted rdb-section-empty" }, "This table stands on its own.");
      structureBody.replaceChildren(
        section("Columns", s.columns.length, h("div", { class: "rdb-section-body" }, cols)),
        section("Indexes", s.indexes.length, h("div", { class: "rdb-section-body" }, indexes)),
        section("Foreign keys", s.foreignKeys.length, h("div", { class: "rdb-section-body" }, keys)),
      );
    } catch (error) {
      structureBody.replaceChildren(h("pre", { class: "rdb-error-box" }, errorText(error)));
    }
  }

  async function truncate(): Promise<void> {
    if (!(await guard("Empty"))) return;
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
    if (!(await guard("Drop"))) return;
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
