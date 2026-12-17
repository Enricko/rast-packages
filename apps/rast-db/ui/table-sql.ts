// Pure SQL generation, literal formatting, Markdown export and filter helpers
// for table right-click menus and DBeaver-style data actions.

import type { ColumnFilter, Engine, FilterOp } from "./api";

/** Quote an identifier for `engine`. */
export function quoteIdent(engine: Engine, name: string): string {
  return engine === "mysql" ? `\`${name.replace(/`/g, "``")}\`` : `"${name.replace(/"/g, '""')}"`;
}

/** Qualified table reference for SQL generation. */
export function tableRef(engine: Engine, schema: string, table: string): string {
  if (engine === "postgres" && schema && schema !== "public") {
    return `${quoteIdent(engine, schema)}.${quoteIdent(engine, table)}`;
  }
  return quoteIdent(engine, table);
}

/** Format a cell value as a SQL literal. */
export function sqlLiteral(value: unknown): string {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "boolean") return value ? "TRUE" : "FALSE";
  if (typeof value === "number" || typeof value === "bigint") return String(value);
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return `'${text.replace(/'/g, "''")}'`;
}

/** Format a WHERE condition matching `pk` (or a single column/value pair). */
export function whereClause(engine: Engine, pairs: Record<string, unknown>): string {
  const parts = Object.entries(pairs).map(([col, val]) => {
    const q = quoteIdent(engine, col);
    return val === null || val === undefined ? `${q} IS NULL` : `${q} = ${sqlLiteral(val)}`;
  });
  return parts.join(" AND ");
}

/** Generate a SELECT statement for a table (optionally filtered to `where`). */
export function generateSelectSql(
  engine: Engine,
  schema: string,
  table: string,
  columns: string[],
  where?: Record<string, unknown>,
  limit = 100,
): string {
  const ref = tableRef(engine, schema, table);
  const cols = columns.length ? columns.map((c) => quoteIdent(engine, c)).join(", ") : "*";
  const cond = where && Object.keys(where).length ? `\nWHERE ${whereClause(engine, where)}` : "";
  return `SELECT ${cols}\nFROM ${ref}${cond}\nLIMIT ${limit};\n`;
}

/** Generate an INSERT statement for one row (or template if `row` is omitted). */
export function generateInsertSql(
  engine: Engine,
  schema: string,
  table: string,
  columns: string[],
  row?: Record<string, unknown>,
): string {
  const ref = tableRef(engine, schema, table);
  const cols = columns.map((c) => quoteIdent(engine, c)).join(", ");
  const vals = row
    ? columns.map((c) => sqlLiteral(row[c])).join(", ")
    : columns.map(() => "NULL").join(", ");
  return `INSERT INTO ${ref} (${cols})\nVALUES (${vals});\n`;
}

/** Generate an UPDATE statement for a table or specific row. */
export function generateUpdateSql(
  engine: Engine,
  schema: string,
  table: string,
  columns: string[],
  pk: Record<string, unknown>,
  row?: Record<string, unknown>,
): string {
  const ref = tableRef(engine, schema, table);
  const pkSet = new Set(Object.keys(pk));
  const targetCols = columns.filter((c) => !pkSet.has(c));
  const cols = targetCols.length ? targetCols : columns;
  const sets = cols
    .map((c) => `  ${quoteIdent(engine, c)} = ${row ? sqlLiteral(row[c]) : "NULL"}`)
    .join(",\n");
  const cond = Object.keys(pk).length ? whereClause(engine, pk) : "1 = 0";
  return `UPDATE ${ref}\nSET\n${sets}\nWHERE ${cond};\n`;
}

/** Generate a DELETE statement for a table or specific row. */
export function generateDeleteSql(
  engine: Engine,
  schema: string,
  table: string,
  pk: Record<string, unknown>,
): string {
  const ref = tableRef(engine, schema, table);
  const cond = Object.keys(pk).length ? whereClause(engine, pk) : "1 = 0";
  return `DELETE FROM ${ref}\nWHERE ${cond};\n`;
}

/** Format rows as a GitHub-flavored Markdown table. */
export function toMarkdownTable(columns: string[], rows: Array<Record<string, unknown>>): string {
  const clean = (v: unknown): string => {
    if (v === null || v === undefined) return "NULL";
    const s = typeof v === "string" ? v : typeof v === "object" ? JSON.stringify(v) : String(v);
    return s.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
  };
  const header = `| ${columns.map(clean).join(" | ")} |`;
  const sep = `| ${columns.map(() => "---").join(" | ")} |`;
  const body = rows.map((r) => `| ${columns.map((c) => clean(r[c])).join(" | ")} |`);
  return [header, sep, ...body].join("\n") + "\n";
}

export const FILTER_OPS: Array<{ op: FilterOp; label: string; symbol: string; needsValue: boolean }> = [
  { op: "eq", label: "equals", symbol: "=", needsValue: true },
  { op: "neq", label: "does not equal", symbol: "≠", needsValue: true },
  { op: "like", label: "contains", symbol: "contains", needsValue: true },
  { op: "not_like", label: "does not contain", symbol: "!contains", needsValue: true },
  { op: "gt", label: "greater than", symbol: ">", needsValue: true },
  { op: "gte", label: "at least", symbol: "≥", needsValue: true },
  { op: "lt", label: "less than", symbol: "<", needsValue: true },
  { op: "lte", label: "at most", symbol: "≤", needsValue: true },
  { op: "is_null", label: "is NULL", symbol: "IS NULL", needsValue: false },
  { op: "not_null", label: "is not NULL", symbol: "IS NOT NULL", needsValue: false },
];

/** Human-readable chip label for a structured column filter. */
export function formatFilterLabel(filter: ColumnFilter): string {
  const meta = FILTER_OPS.find((x) => x.op === filter.op);
  if (!meta) return `${filter.column} ${filter.op} ${filter.value}`;
  if (!meta.needsValue) return `${filter.column} ${meta.symbol}`;
  const val = filter.value.length > 36 ? `${filter.value.slice(0, 36)}…` : filter.value;
  return `${filter.column} ${meta.symbol} ${val}`;
}

/** Add or replace a filter cleanly without duplicates. */
export function upsertFilter(existing: readonly ColumnFilter[], next: ColumnFilter): ColumnFilter[] {
  const same = existing.some(
    (f) => f.column === next.column && f.op === next.op && f.value === next.value,
  );
  if (same) return [...existing];
  // For exact equality / nullability on the same column, replace conflicting filters on that column.
  if (next.op === "eq" || next.op === "is_null" || next.op === "not_null") {
    return [...existing.filter((f) => !(f.column === next.column && (f.op === "eq" || f.op === "is_null" || f.op === "not_null"))), next];
  }
  return [...existing, next];
}

/** Pretty-print JSON strings for the cell value inspector, or return null if not JSON. */
export function prettyJson(text: string): string | null {
  const t = text.trim();
  if (!((t.startsWith("{") && t.endsWith("}")) || (t.startsWith("[") && t.endsWith("]")))) {
    return null;
  }
  try {
    return JSON.stringify(JSON.parse(t), null, 2);
  } catch {
    return null;
  }
}
