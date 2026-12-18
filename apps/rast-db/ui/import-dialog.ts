// Unified Data & SQL Dump Import dialog:
// * CSV / TSV: delimiter, header row, NULL handling, column mapping, conflict mode
// * JSON / NDJSON: array of objects, wrapped objects, or JSONL with type inference
// * SQL Dump (.sql): statement analyzer, destructive warnings, atomic or continue-on-error execution

import type { AppContext } from "../../core/app";
import { h } from "../../core/dom";
import { formatBytes, formatCount } from "../../core/format";
import { confirmDialog, modal, pickUploads } from "../../core/ui";
import type { ConflictMode, Connection, DbApi, SqlImportError } from "./api";
import { errorText, field, icon, input, select } from "./common";
import { cellValue, columnName, detectDelimiter, guessType, parseCsv } from "./csv";
import {
  analyzeSqlDump,
  detectImportFormat,
  jsonSqlType,
  parseJsonImport,
  stripTransactionWrappers,
  type ImportFormat,
  type JsonGuess,
  type SqlDumpAnalysis,
} from "./import-data";

const MAX_FILE = 256 * 1024 * 1024;
const BATCH_CELLS = 20_000;
const BATCH_ROWS = 2000;
const SQL_CHUNK = 500;

export interface ImportOptions {
  ctx: AppContext;
  api: DbApi;
  conn: Connection;
  database: string;
  schema: string;
  /** The table to fill; empty to allow SQL dump or creating a new table. */
  table: string;
  /** Restrict accepted formats (defaults to all when database-scoped, tabular when table-scoped). */
  allowSql?: boolean;
  onDone: (table: string) => void;
}

export async function importData(o: ImportOptions): Promise<void> {
  const { ctx, conn } = o;
  if (conn.readOnly) {
    ctx.toast.error(`${conn.name} is read-only`);
    return;
  }
  const allowSql = o.allowSql ?? !o.table;
  const accept = allowSql
    ? [".csv", ".tsv", ".txt", ".json", ".jsonl", ".ndjson", ".sql"]
    : [".csv", ".tsv", ".txt", ".json", ".jsonl", ".ndjson"];
  const title = allowSql ? "Choose a CSV, JSON, or SQL file" : "Choose a CSV or JSON file";
  const files = await pickUploads(ctx, { title, accept });
  const file = files[0];
  if (!file) return;
  if (file.size > MAX_FILE) {
    ctx.toast.error(
      `${file.name} is ${formatBytes(file.size)}; import takes files up to ${formatBytes(MAX_FILE)}. For bigger files use COPY, LOAD DATA, or Backups → Restore.`,
    );
    return;
  }
  const text = await file.text();
  const detected = detectImportFormat(file.name, text);
  if (detected === "sql" && allowSql) {
    openSqlImportModal(o, file, text);
  } else {
    openTabularImportModal(o, file, text, detected === "json" ? "json" : "csv");
  }
}

/** Backwards-compatible alias for CSV/JSON/SQL import. */
export const importCsv = importData;

function openTabularImportModal(o: ImportOptions, file: File, text: string, initialFormat: Extract<ImportFormat, "csv" | "json">): void {
  const { ctx, api, conn } = o;
  const formatPick = select(
    [
      ["csv", "CSV / TSV"],
      ["json", "JSON / NDJSON"],
    ],
    initialFormat,
  );
  const delimiter = select(
    [
      [",", "Comma ,"],
      [";", "Semicolon ;"],
      ["\t", "Tab"],
      ["|", "Bar |"],
    ],
    detectDelimiter(text),
  );
  const header = h("input", { type: "checkbox" });
  header.checked = true;
  const emptyNull = h("input", { type: "checkbox" });
  emptyNull.checked = true;
  const mode = select(
    [
      ["existing", "An existing table"],
      ["new", "A new table"],
    ],
    o.table ? "existing" : "new",
  );
  const conflict = select(
    [
      ["error", "Stop on duplicate / error"],
      ["skip", "Skip duplicate rows"],
      ["replace", conn.engine === "postgres" ? "Upsert (by primary key)" : "Replace duplicate rows"],
    ],
    "error",
  );
  const tablePick = h("select", { class: "input" });
  const newName = input({
    value:
      file.name
        .replace(/\.[^.]+$/, "")
        .replace(/[^A-Za-z0-9_]+/g, "_")
        .toLowerCase()
        .slice(0, 60) || "imported",
  });
  const csvControls = h(
    "div",
    { class: "rdb-toolbar" },
    h("label", { class: "rdb-check" }, header, h("span", {}, "First row holds the column names")),
    h("label", { class: "rdb-check" }, emptyNull, h("span", {}, "Empty cells are NULL")),
  );
  const delimField = field("Delimiter", delimiter);
  const mapping = h("div", { class: "rdb-mapping" });
  const preview = h("div", { class: "rdb-grid-wrap rdb-preview" });
  const status = h("div", { class: "rdb-test-status" });
  const progress = h("progress", { class: "rdb-progress", hidden: true });

  let rows: Array<Array<string | null>> = [];
  let sourceColumns: string[] = [];
  let guesses: JsonGuess[] = [];
  let tableColumns: Array<{ name: string; dataType: string }> = [];
  let selects: Array<{ target: string; pick: HTMLSelectElement }> = [];
  let parseError = "";
  let stopped = false;

  const parse = (): void => {
    const isJson = formatPick.value === "json";
    delimField.hidden = isJson;
    csvControls.hidden = isJson;
    parseError = "";

    try {
      if (isJson) {
        const parsed = parseJsonImport(text);
        sourceColumns = parsed.columns;
        rows = parsed.rows;
        guesses = parsed.guesses;
        status.className = "rdb-test-status";
        status.textContent = `${parsed.format.toUpperCase()} · ${formatCount(rows.length)} rows, ${sourceColumns.length} columns`;
      } else {
        const all = parseCsv(text, delimiter.value);
        const width = Math.max(0, ...all.slice(0, 50).map((r) => r.length));
        const head = header.checked ? (all[0] ?? []) : [];
        sourceColumns = Array.from({ length: width }, (_, i) => columnName(header.checked ? (head[i] ?? "") : "", i));
        const rawRows = (header.checked ? all.slice(1) : all).filter((r) => !(r.length === 1 && r[0] === ""));
        guesses = sourceColumns.map((_, i) => guessType(rawRows.slice(0, 2000).map((r) => r[i] ?? "")));
        rows = rawRows.map((r) => sourceColumns.map((_, i) => r[i] ?? ""));
        status.className = "rdb-test-status";
        status.textContent = `CSV · ${formatCount(rows.length)} rows, ${sourceColumns.length} columns`;
      }
    } catch (err) {
      parseError = errorText(err);
      sourceColumns = [];
      rows = [];
      guesses = [];
      preview.replaceChildren(h("pre", { class: "rdb-error-box" }, parseError));
      mapping.replaceChildren();
      status.className = "rdb-test-status bad";
      status.textContent = parseError;
      return;
    }

    const shown = rows.slice(0, 8);
    preview.replaceChildren(
      h(
        "table",
        { class: "rdb-grid" },
        h("thead", {}, h("tr", {}, ...sourceColumns.map((c, i) => h("th", { title: guesses[i] }, c)))),
        h(
          "tbody",
          {},
          ...shown.map((r) =>
            h(
              "tr",
              {},
              ...sourceColumns.map((_, i) => {
                const v = r[i];
                return v === null || v === undefined ? h("td", { class: "rdb-null" }, "NULL") : h("td", {}, v.length > 120 ? `${v.slice(0, 120)}…` : v);
              }),
            ),
          ),
        ),
      ),
    );
    void drawMapping();
  };

  const drawMapping = async (): Promise<void> => {
    tablePick.hidden = mode.value !== "existing";
    newName.hidden = mode.value !== "new";
    if (parseError) return;
    if (mode.value === "new") {
      selects = [];
      mapping.replaceChildren(
        h("p", { class: "rdb-muted" }, "Columns of the new table, inferred from values:"),
        h(
          "ul",
          { class: "rdb-facts" },
          ...sourceColumns.map((c, i) => h("li", {}, h("code", {}, c), ` ${jsonSqlType(guesses[i] ?? "text", conn.engine)}`)),
        ),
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
    const options: Array<[string, string]> = [
      ["", "(leave out)"],
      ...sourceColumns.map((c, i): [string, string] => [String(i), c]),
    ];
    selects = tableColumns.map((c) => {
      const match = sourceColumns.findIndex((x) => x.toLowerCase() === c.name.toLowerCase());
      return { target: c.name, pick: select(options, match >= 0 ? String(match) : "") };
    });
    mapping.replaceChildren(
      h("p", { class: "rdb-muted" }, "Map source fields to table columns (left out uses column default):"),
      h("div", { class: "rdb-map-grid" }, ...selects.flatMap((s) => [h("span", { class: "rdb-mono" }, s.target), s.pick])),
    );
  };

  const fillTables = async (): Promise<void> => {
    try {
      const tables = (await api.tables(conn.id, o.database)).filter(
        (t) => (!o.schema || t.schema === o.schema) && (t.kind === "table" || t.kind === "BASE TABLE"),
      );
      tablePick.replaceChildren(...tables.map((t) => h("option", { value: t.name }, t.name)));
      if (o.table) tablePick.value = o.table;
    } catch {
      tablePick.replaceChildren();
    }
    await drawMapping();
  };

  formatPick.addEventListener("change", parse);
  delimiter.addEventListener("change", parse);
  header.addEventListener("change", parse);
  mode.addEventListener("change", () => void drawMapping());
  tablePick.addEventListener("change", () => void drawMapping());

  const run = async (close: () => void): Promise<void> => {
    if (parseError) return;
    stopped = false;
    const isJson = formatPick.value === "json";
    let target = tablePick.value;
    let pairs: Array<{ column: string; index: number; guess: JsonGuess | null }> = [];
    try {
      if (mode.value === "new") {
        target = newName.value.trim();
        if (!target) throw new Error("Name the new table");
        await api.createTable(
          conn.id,
          o.database,
          o.schema,
          target,
          sourceColumns.map((c, i) => ({
            name: c,
            dataType: jsonSqlType(guesses[i] ?? "text", conn.engine),
            nullable: true,
            primaryKey: false,
            autoIncrement: false,
            defaultValue: "",
          })),
        );
        pairs = sourceColumns.map((c, i) => ({ column: c, index: i, guess: guesses[i] ?? null }));
      } else {
        pairs = selects
          .filter((s) => s.pick.value !== "")
          .map((s) => ({
            column: s.target,
            index: Number(s.pick.value),
            guess: guesses[Number(s.pick.value)] ?? null,
          }));
        if (!target) throw new Error("Choose a table");
        if (pairs.length === 0) throw new Error("Match at least one column");
      }
    } catch (error) {
      status.className = "rdb-test-status bad";
      status.textContent = errorText(error);
      return;
    }

    const onConflict = conflict.value as ConflictMode;
    const perBatch = Math.max(1, Math.min(BATCH_ROWS, Math.floor(BATCH_CELLS / pairs.length)));
    progress.hidden = false;
    progress.max = rows.length || 1;
    let done = 0;
    for (let start = 0; start < rows.length; start += perBatch) {
      if (stopped) break;
      const batch = rows.slice(start, start + perBatch).map((r) =>
        pairs.map((p) => {
          const raw = r[p.index];
          if (isJson) {
            if (raw === null || raw === undefined) return null;
            if (p.guess === "json") return raw;
            return cellValue(raw, false, p.guess, conn.engine);
          }
          return cellValue(raw ?? "", emptyNull.checked, p.guess === "json" ? "text" : p.guess, conn.engine);
        }),
      );
      try {
        done += await api.importRows(conn.id, {
          database: o.database,
          schema: o.schema,
          table: target,
          columns: pairs.map((p) => p.column),
          rows: batch,
          onConflict,
        });
      } catch (error) {
        status.className = "rdb-test-status bad";
        status.textContent = `Rows ${formatCount(start + 1)}–${formatCount(start + batch.length)}: ${errorText(error)} ${formatCount(done)} rows before them are in.`;
        return;
      }
      progress.value = start + batch.length;
      status.className = "rdb-test-status";
      status.textContent = `${formatCount(done)} of ${formatCount(rows.length)} rows imported`;
    }
    close();
    ctx.toast.success(`${formatCount(done)} rows imported into ${target}${stopped ? " (stopped)" : ""}`);
    o.onDone(target);
  };

  modal({
    title: `Import ${file.name}`,
    within: ctx.root,
    wide: true,
    body: h(
      "div",
      { class: "rdb-form" },
      h(
        "div",
        { class: "rdb-form-grid" },
        field("Format", formatPick),
        delimField,
        field("Into", mode),
        field("Table", h("div", {}, tablePick, newName)),
        field("Duplicates", conflict),
      ),
      csvControls,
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

function openSqlImportModal(o: ImportOptions, file: File, text: string): void {
  const { ctx, api, conn } = o;
  const analysis: SqlDumpAnalysis = analyzeSqlDump(text, conn.engine);
  const totalStmts = analysis.statements.length;

  const execMode = select(
    [
      ["atomic", "Single transaction (rollback all on error)"],
      ["stop", "Statement-by-statement (stop on first error)"],
      ["continue", "Continue on error (log failures)"],
    ],
    totalStmts <= 5000 ? "atomic" : "stop",
  );
  const stripTx = h("input", { type: "checkbox" });
  stripTx.checked = true;
  const stripTxRow = h(
    "label",
    { class: "rdb-check" },
    stripTx,
    h("span", {}, "Ignore BEGIN/COMMIT lines in file when using Single transaction mode"),
  );
  stripTxRow.hidden = !analysis.hasExplicitTx;

  const updateModeUi = (): void => {
    stripTxRow.hidden = !analysis.hasExplicitTx || execMode.value !== "atomic";
  };
  execMode.addEventListener("change", updateModeUi);

  const badges: HTMLElement[] = [
    h("span", { class: "rdb-tag" }, `${formatCount(totalStmts)} statements`),
  ];
  if (analysis.counts.ddl > 0) badges.push(h("span", { class: "rdb-tag" }, `${formatCount(analysis.counts.ddl)} DDL`));
  if (analysis.counts.insert > 0) badges.push(h("span", { class: "rdb-tag" }, `${formatCount(analysis.counts.insert)} INSERT`));
  if (analysis.counts.dml > 0) badges.push(h("span", { class: "rdb-tag" }, `${formatCount(analysis.counts.dml)} UPDATE/DELETE`));
  if (analysis.destructiveCount > 0) {
    badges.push(h("span", { class: "rdb-tag rdb-tag-danger" }, `${formatCount(analysis.destructiveCount)} DROP/TRUNCATE`));
  }

  const warningBanner =
    analysis.destructiveCount > 0 || conn.kind === "production"
      ? h(
          "div",
          { class: "rdb-prod-banner" },
          icon("warning", 14),
          analysis.destructiveCount > 0
            ? `This SQL file contains ${formatCount(analysis.destructiveCount)} destructive statement(s) (DROP or TRUNCATE). Review carefully before importing into ${o.database}.`
            : `Production connection · ${conn.name} (${o.database})`,
        )
      : null;

  const previewList = h(
    "div",
    { class: "rdb-sql-import-list" },
    ...(totalStmts === 0
      ? [h("div", { class: "rdb-empty-note" }, "No executable SQL statements found in this file.")]
      : analysis.statements.slice(0, 100).map((s) =>
          h(
            "div",
            { class: `rdb-sql-import-item${s.kind === "destructive" ? " is-danger" : ""}` },
            h("span", { class: "rdb-sql-import-num" }, `#${s.index + 1}`),
            h("span", { class: "rdb-tag" }, s.kind.toUpperCase()),
            h("code", { class: "rdb-sql-import-code" }, s.preview),
          ),
        )),
    ...(totalStmts > 100
      ? [h("div", { class: "rdb-muted rdb-sql-import-more" }, `…and ${formatCount(totalStmts - 100)} more statements`)]
      : []),
  );

  const progress = h("progress", { class: "rdb-progress", hidden: true });
  const status = h("div", { class: "rdb-test-status" }, `${formatBytes(file.size)} · target: ${conn.name} / ${o.database}`);
  const errorBox = h("div", { class: "rdb-sql-import-errors", hidden: true });

  let stopped = false;

  const run = async (close: () => void): Promise<void> => {
    if (totalStmts === 0) return;
    if (analysis.destructiveCount > 0 || conn.kind === "production") {
      const ok = await confirmDialog({
        title: `Run SQL dump on ${o.database}?`,
        message:
          analysis.destructiveCount > 0
            ? `This file contains ${analysis.destructiveCount} DROP/TRUNCATE statement(s). Proceed on ${conn.name} / ${o.database}?`
            : `Run ${formatCount(totalStmts)} statements on production connection ${conn.name} / ${o.database}?`,
        confirmLabel: "Run SQL import",
        danger: analysis.destructiveCount > 0,
        within: ctx.root,
      });
      if (!ok) return;
    }

    stopped = false;
    const mode = execMode.value;
    const transactional = mode === "atomic";
    const continueOnError = mode === "continue";
    const stmts =
      transactional && stripTx.checked
        ? stripTransactionWrappers(analysis.statements)
        : analysis.statements.map((s) => s.text);

    if (transactional && stmts.length > 5000) {
      status.className = "rdb-test-status bad";
      status.textContent = "Single-transaction mode supports up to 5,000 statements at once. Choose Statement-by-statement for larger dumps.";
      return;
    }

    progress.hidden = false;
    progress.max = stmts.length || 1;
    progress.value = 0;
    errorBox.hidden = true;
    errorBox.replaceChildren();

    let totalExecuted = 0;
    let totalFailed = 0;
    let totalRows = 0;
    let rolledBack = false;
    const allErrors: SqlImportError[] = [];

    const chunkSize = transactional ? stmts.length : SQL_CHUNK;
    for (let start = 0; start < stmts.length; start += chunkSize) {
      if (stopped) break;
      const chunk = stmts.slice(start, start + chunkSize);
      try {
        const res = await api.importSql(conn.id, {
          database: o.database,
          statements: chunk,
          transactional,
          continueOnError,
        });
        totalExecuted += res.executed;
        totalFailed += res.failed;
        totalRows += res.rowsAffected;
        if (res.rolledBack) rolledBack = true;
        for (const err of res.errors) {
          allErrors.push({ ...err, index: start + err.index });
        }
        progress.value = Math.min(stmts.length, start + chunk.length);
        status.className = totalFailed > 0 ? "rdb-test-status bad" : "rdb-test-status";
        status.textContent = `${formatCount(totalExecuted)} executed · ${formatCount(totalFailed)} failed · ${formatCount(totalRows)} rows affected`;
        if (res.failed > 0 && !continueOnError) break;
      } catch (err) {
        status.className = "rdb-test-status bad";
        status.textContent = errorText(err);
        return;
      }
    }

    if (allErrors.length > 0) {
      errorBox.hidden = false;
      errorBox.replaceChildren(
        h(
          "div",
          { class: "rdb-muted" },
          rolledBack
            ? "Transaction rolled back — no changes were applied."
            : `${formatCount(allErrors.length)} statement(s) failed:`,
        ),
        ...allErrors.slice(0, 30).map((err) =>
          h(
            "div",
            { class: "rdb-sql-import-err" },
            h("strong", {}, `#${err.index + 1}`),
            h("code", {}, err.sqlPreview),
            h("div", { class: "rdb-bad" }, err.message),
          ),
        ),
      );
      if (!rolledBack && totalExecuted > 0) o.onDone("");
      return;
    }

    close();
    ctx.toast.success(
      `Imported ${formatCount(totalExecuted)} statements into ${o.database}${stopped ? " (stopped)" : ""}`,
    );
    o.onDone("");
  };

  modal({
    title: `Import SQL dump · ${file.name}`,
    within: ctx.root,
    wide: true,
    body: h(
      "div",
      { class: "rdb-form" },
      warningBanner ?? "",
      h("div", { class: "rdb-qb-chips" }, ...badges),
      field("Execution mode", execMode),
      stripTxRow,
      previewList,
      progress,
      status,
      errorBox,
    ),
    onClose: () => {
      stopped = true;
    },
    actions: [
      { label: "Cancel", variant: "ghost", onClick: (close) => close() },
      { label: "Run SQL import", variant: "primary", keepOpen: true, onClick: (close) => void run(close) },
    ],
  });
}
