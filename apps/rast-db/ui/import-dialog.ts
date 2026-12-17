// Import a CSV file into a table: an existing one (CSV columns matched to
// the table's by name) or a new one with types guessed from the values.
// Rows go in batches, each batch in one transaction.

import type { AppContext } from "../../core/app";
import { h } from "../../core/dom";
import { formatBytes, formatCount } from "../../core/format";
import { modal, pickUploads } from "../../core/ui";
import type { Connection, DbApi } from "./api";
import { errorText, field, input, select } from "./common";
import { cellValue, columnName, detectDelimiter, guessType, parseCsv, sqlType, type Guess } from "./csv";

const MAX_FILE = 256 * 1024 * 1024;
const BATCH_CELLS = 20_000;
const BATCH_ROWS = 2000;

export interface ImportOptions {
  ctx: AppContext;
  api: DbApi;
  conn: Connection;
  database: string;
  schema: string;
  /** The table to fill; empty to make a new one. */
  table: string;
  onDone: (table: string) => void;
}

export async function importCsv(o: ImportOptions): Promise<void> {
  const { ctx, api, conn } = o;
  if (conn.readOnly) {
    ctx.toast.error(`${conn.name} is read-only`);
    return;
  }
  const files = await pickUploads(ctx, { title: "Choose a CSV file", accept: [".csv", ".tsv", ".txt"] });
  const file = files[0];
  if (!file) return;
  if (file.size > MAX_FILE) {
    ctx.toast.error(`${file.name} is ${formatBytes(file.size)}; import takes files up to ${formatBytes(MAX_FILE)}. For bigger files use COPY or LOAD DATA in a SQL editor.`);
    return;
  }
  const text = await file.text();

  const delimiter = select([[",", "Comma ,"], [";", "Semicolon ;"], ["\t", "Tab"], ["|", "Bar |"]], detectDelimiter(text));
  const header = h("input", { type: "checkbox" });
  header.checked = true;
  const emptyNull = h("input", { type: "checkbox" });
  emptyNull.checked = true;
  const mode = select([["existing", "An existing table"], ["new", "A new table"]], o.table ? "existing" : "new");
  const tablePick = h("select", { class: "input" });
  const newName = input({ value: file.name.replace(/\.[^.]+$/, "").replace(/[^A-Za-z0-9_]+/g, "_").toLowerCase().slice(0, 60) || "imported" });
  const mapping = h("div", { class: "rdb-mapping" });
  const preview = h("div", { class: "rdb-grid-wrap rdb-preview" });
  const status = h("div", { class: "rdb-test-status" });
  const progress = h("progress", { class: "rdb-progress", hidden: true });

  let rows: string[][] = [];
  let csvColumns: string[] = [];
  let guesses: Guess[] = [];
  let tableColumns: Array<{ name: string; dataType: string }> = [];
  let selects: Array<{ target: string; pick: HTMLSelectElement }> = [];
  let stopped = false;

  const parse = (): void => {
    const all = parseCsv(text, delimiter.value);
    const width = Math.max(0, ...all.slice(0, 50).map((r) => r.length));
    const head = header.checked ? (all[0] ?? []) : [];
    csvColumns = Array.from({ length: width }, (_, i) => columnName(header.checked ? (head[i] ?? "") : "", i));
    rows = (header.checked ? all.slice(1) : all).filter((r) => !(r.length === 1 && r[0] === ""));
    guesses = csvColumns.map((_, i) => guessType(rows.slice(0, 2000).map((r) => r[i] ?? "")));
    const shown = rows.slice(0, 8);
    preview.replaceChildren(
      h("table", { class: "rdb-grid" },
        h("thead", {}, h("tr", {}, ...csvColumns.map((c, i) => h("th", { title: guesses[i] }, c)))),
        h("tbody", {}, ...shown.map((r) => h("tr", {}, ...csvColumns.map((_, i) => h("td", {}, r[i] ?? ""))))),
      ),
    );
    status.className = "rdb-test-status";
    status.textContent = `${formatCount(rows.length)} rows, ${csvColumns.length} columns`;
    void drawMapping();
  };

  const drawMapping = async (): Promise<void> => {
    tablePick.hidden = mode.value !== "existing";
    newName.hidden = mode.value !== "new";
    if (mode.value === "new") {
      selects = [];
      mapping.replaceChildren(
        h("p", { class: "rdb-muted" }, "Columns of the new table, with types from the values:"),
        h("ul", { class: "rdb-facts" }, ...csvColumns.map((c, i) => h("li", {}, h("code", {}, c), ` ${sqlType(guesses[i] ?? "text", conn.engine)}`))),
      );
      return;
    }
    if (!tablePick.value) {
      mapping.replaceChildren(h("p", { class: "rdb-muted" }, "Choose a table."));
      return;
    }
    try {
      const s = await api.structure(conn.id, o.database, o.schema, tablePick.value);
      tableColumns = s.columns.map((c) => ({ name: c.name, dataType: c.dataType }));
    } catch (error) {
      mapping.replaceChildren(h("pre", { class: "rdb-error-box" }, errorText(error)));
      return;
    }
    const options: Array<[string, string]> = [["", "(leave out)"], ...csvColumns.map((c, i): [string, string] => [String(i), c])];
    selects = tableColumns.map((c) => {
      const match = csvColumns.findIndex((x) => x.toLowerCase() === c.name.toLowerCase());
      return { target: c.name, pick: select(options, match >= 0 ? String(match) : "") };
    });
    mapping.replaceChildren(
      h("p", { class: "rdb-muted" }, "Which CSV column fills each column of the table (left out: its default):"),
      h("div", { class: "rdb-map-grid" }, ...selects.flatMap((s) => [h("span", { class: "rdb-mono" }, s.target), s.pick])),
    );
  };

  const fillTables = async (): Promise<void> => {
    try {
      const tables = (await api.tables(conn.id, o.database)).filter((t) => (!o.schema || t.schema === o.schema) && (t.kind === "table" || t.kind === "BASE TABLE"));
      tablePick.replaceChildren(...tables.map((t) => h("option", { value: t.name }, t.name)));
      if (o.table) tablePick.value = o.table;
    } catch {
      tablePick.replaceChildren();
    }
    await drawMapping();
  };

  delimiter.addEventListener("change", parse);
  header.addEventListener("change", parse);
  mode.addEventListener("change", () => void drawMapping());
  tablePick.addEventListener("change", () => void drawMapping());

  const run = async (close: () => void): Promise<void> => {
    stopped = false;
    let target = tablePick.value;
    let pairs: Array<{ column: string; index: number; guess: Guess | null }> = [];
    try {
      if (mode.value === "new") {
        target = newName.value.trim();
        if (!target) throw new Error("Name the new table");
        await api.createTable(conn.id, o.database, o.schema, target, csvColumns.map((c, i) => ({
          name: c,
          dataType: sqlType(guesses[i] ?? "text", conn.engine),
          nullable: true,
          primaryKey: false,
          autoIncrement: false,
          defaultValue: "",
        })));
        pairs = csvColumns.map((c, i) => ({ column: c, index: i, guess: guesses[i] ?? null }));
      } else {
        pairs = selects.filter((s) => s.pick.value !== "").map((s) => ({ column: s.target, index: Number(s.pick.value), guess: guesses[Number(s.pick.value)] ?? null }));
        if (!target) throw new Error("Choose a table");
        if (pairs.length === 0) throw new Error("Match at least one column");
      }
    } catch (error) {
      status.className = "rdb-test-status bad";
      status.textContent = errorText(error);
      return;
    }
    const perBatch = Math.max(1, Math.min(BATCH_ROWS, Math.floor(BATCH_CELLS / pairs.length)));
    progress.hidden = false;
    progress.max = rows.length || 1;
    let done = 0;
    for (let start = 0; start < rows.length; start += perBatch) {
      if (stopped) break;
      const batch = rows.slice(start, start + perBatch).map((r) => pairs.map((p) => cellValue(r[p.index] ?? "", emptyNull.checked, p.guess, conn.engine)));
      try {
        done += await api.importRows(conn.id, { database: o.database, schema: o.schema, table: target, columns: pairs.map((p) => p.column), rows: batch });
      } catch (error) {
        status.className = "rdb-test-status bad";
        status.textContent = `Rows ${formatCount(start + 1)}–${formatCount(start + batch.length)}: ${errorText(error)} ${formatCount(done)} rows before them are in.`;
        return;
      }
      progress.value = start + batch.length;
      status.className = "rdb-test-status";
      status.textContent = `${formatCount(done)} of ${formatCount(rows.length)} rows in`;
    }
    close();
    ctx.toast.success(`${formatCount(done)} rows imported into ${target}${stopped ? " (stopped)" : ""}`);
    o.onDone(target);
  };

  modal({
    title: `Import ${file.name}`,
    within: ctx.root,
    wide: true,
    body: h("div", { class: "rdb-form" },
      h("div", { class: "rdb-form-grid" },
        field("Delimiter", delimiter),
        field("Into", mode),
        field("Table", h("div", {}, tablePick, newName)),
      ),
      h("div", { class: "rdb-toolbar" },
        h("label", { class: "rdb-check" }, header, h("span", {}, "First row holds the column names")),
        h("label", { class: "rdb-check" }, emptyNull, h("span", {}, "Empty cells are NULL")),
      ),
      preview,
      mapping,
      progress,
      status,
    ),
    onClose: () => {
      stopped = true;
    },
    actions: [
      { label: "Cancel", variant: "ghost", onClick: (close) => close() },
      { label: "Import", variant: "primary", keepOpen: true, onClick: (close) => void run(close) },
    ],
  });
  parse();
  void fillTables();
}
