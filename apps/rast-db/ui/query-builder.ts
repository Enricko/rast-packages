// Pure Visual Query Builder state model, FK-based join suggestions, and
// dialect-aware SQL generator (PostgreSQL, MySQL/MariaDB, SQLite).

import type { SchemaMap } from "./api";
import type { Dialect } from "./sqltext";
import { quoteIdent, sqlLiteral, tableRef } from "./table-sql";

export type JoinType = "INNER" | "LEFT" | "RIGHT" | "FULL" | "CROSS";
export type AggregateFn = "" | "COUNT" | "COUNT_DISTINCT" | "SUM" | "AVG" | "MIN" | "MAX";
export type QbFilterOp =
  | "eq"
  | "neq"
  | "gt"
  | "gte"
  | "lt"
  | "lte"
  | "like"
  | "ilike"
  | "not_like"
  | "in"
  | "is_null"
  | "not_null";

export interface QbTableRef {
  schema: string;
  table: string;
  alias: string;
}

export interface QbJoin {
  id: string;
  type: JoinType;
  schema: string;
  table: string;
  alias: string;
  leftAlias: string;
  leftCol: string;
  rightCol: string;
}

export interface QbSelectCol {
  id: string;
  tableAlias: string;
  column: string;
  aggregate: AggregateFn;
  alias: string;
}

export interface QbFilter {
  id: string;
  conj: "AND" | "OR";
  tableAlias: string;
  column: string;
  op: QbFilterOp;
  value: string;
}

export interface QbOrder {
  id: string;
  tableAlias: string;
  column: string;
  dir: "ASC" | "DESC";
}

export interface QueryBuilderState {
  base: QbTableRef | null;
  joins: QbJoin[];
  distinct: boolean;
  select: QbSelectCol[];
  where: QbFilter[];
  groupBy: Array<{ tableAlias: string; column: string }>;
  having: QbFilter[];
  orderBy: QbOrder[];
  limit: number | null;
  offset: number | null;
}

export interface SuggestedJoin {
  label: string;
  type: JoinType;
  schema: string;
  table: string;
  leftAlias: string;
  leftCol: string;
  rightCol: string;
  fkName: string;
}

export const QB_FILTER_OPS: Array<{ op: QbFilterOp; label: string; needsValue: boolean }> = [
  { op: "eq", label: "=", needsValue: true },
  { op: "neq", label: "!=", needsValue: true },
  { op: "gt", label: ">", needsValue: true },
  { op: "gte", label: ">=", needsValue: true },
  { op: "lt", label: "<", needsValue: true },
  { op: "lte", label: "<=", needsValue: true },
  { op: "like", label: "LIKE", needsValue: true },
  { op: "ilike", label: "ILIKE", needsValue: true },
  { op: "not_like", label: "NOT LIKE", needsValue: true },
  { op: "in", label: "IN (a, b)", needsValue: true },
  { op: "is_null", label: "IS NULL", needsValue: false },
  { op: "not_null", label: "IS NOT NULL", needsValue: false },
];

export const QB_AGGREGATES: Array<[AggregateFn, string]> = [
  ["", "Value"],
  ["COUNT", "COUNT"],
  ["COUNT_DISTINCT", "COUNT DISTINCT"],
  ["SUM", "SUM"],
  ["AVG", "AVG"],
  ["MIN", "MIN"],
  ["MAX", "MAX"],
];

let seq = 0;
export function qbId(prefix = "q"): string {
  seq += 1;
  return `${prefix}${Date.now().toString(36)}_${seq}`;
}

export function nextAlias(used: ReadonlySet<string>, tableName: string): string {
  const clean = tableName.replace(/[^A-Za-z0-9_]/g, "");
  const parts = clean.split("_").filter(Boolean);
  let base =
    parts.length > 1
      ? parts.map((p) => p[0]!.toLowerCase()).join("").slice(0, 4)
      : (clean[0] ?? "t").toLowerCase();
  if (!/^[a-z]/.test(base)) base = `t${base}`;
  if (!used.has(base)) return base;
  for (let i = 2; i < 100; i += 1) {
    const cand = `${base}${i}`;
    if (!used.has(cand)) return cand;
  }
  return `t${used.size + 1}`;
}

export function emptyBuilderState(base?: { schema: string; table: string }): QueryBuilderState {
  const used = new Set<string>();
  const baseRef: QbTableRef | null = base
    ? { schema: base.schema, table: base.table, alias: nextAlias(used, base.table) }
    : null;
  return {
    base: baseRef,
    joins: [],
    distinct: false,
    select: [],
    where: [],
    groupBy: [],
    having: [],
    orderBy: [],
    limit: 100,
    offset: null,
  };
}

export function parseBuilderState(raw: string): QueryBuilderState {
  if (!raw || !raw.trim()) return emptyBuilderState();
  try {
    const parsed = JSON.parse(raw) as Partial<QueryBuilderState> | null;
    if (!parsed || typeof parsed !== "object") return emptyBuilderState();
    return {
      base:
        parsed.base && typeof parsed.base.table === "string"
          ? {
              schema: typeof parsed.base.schema === "string" ? parsed.base.schema : "",
              table: parsed.base.table,
              alias: typeof parsed.base.alias === "string" && parsed.base.alias ? parsed.base.alias : "t1",
            }
          : null,
      joins: Array.isArray(parsed.joins) ? parsed.joins : [],
      distinct: Boolean(parsed.distinct),
      select: Array.isArray(parsed.select) ? parsed.select : [],
      where: Array.isArray(parsed.where) ? parsed.where : [],
      groupBy: Array.isArray(parsed.groupBy) ? parsed.groupBy : [],
      having: Array.isArray(parsed.having) ? parsed.having : [],
      orderBy: Array.isArray(parsed.orderBy) ? parsed.orderBy : [],
      limit: typeof parsed.limit === "number" && parsed.limit >= 0 ? parsed.limit : null,
      offset: typeof parsed.offset === "number" && parsed.offset >= 0 ? parsed.offset : null,
    };
  } catch {
    return emptyBuilderState();
  }
}

export function allBuilderTables(state: QueryBuilderState): QbTableRef[] {
  const out: QbTableRef[] = [];
  if (state.base) out.push(state.base);
  for (const j of state.joins) {
    out.push({ schema: j.schema, table: j.table, alias: j.alias });
  }
  return out;
}

/** Suggest foreign-key joins from the tables already in the query. */
export function suggestJoins(map: SchemaMap, activeTables: readonly QbTableRef[]): SuggestedJoin[] {
  if (activeTables.length === 0) return [];
  const out: SuggestedJoin[] = [];
  const seen = new Set<string>();
  const matches = (schema: string, table: string, ref: QbTableRef): boolean =>
    ref.table === table && (!schema || !ref.schema || ref.schema === schema);

  for (const fk of map.foreignKeys) {
    const leftCol = fk.columns[0];
    const rightCol = fk.refColumns[0];
    if (!leftCol || !rightCol) continue;

    for (const ref of activeTables) {
      // Child -> Parent (e.g. orders.user_id -> users.id)
      if (matches(fk.schema, fk.table, ref)) {
        const key = `${ref.alias}.${leftCol}->${fk.refSchema}.${fk.refTable}.${rightCol}`;
        if (!seen.has(key)) {
          seen.add(key);
          out.push({
            label: `${fk.refTable} (${ref.alias}.${leftCol} = ${fk.refTable}.${rightCol})`,
            type: "LEFT",
            schema: fk.refSchema,
            table: fk.refTable,
            leftAlias: ref.alias,
            leftCol,
            rightCol,
            fkName: fk.name,
          });
        }
      }
      // Parent -> Child (e.g. users.id <- orders.user_id)
      if (matches(fk.refSchema, fk.refTable, ref)) {
        const key = `${ref.alias}.${rightCol}->${fk.schema}.${fk.table}.${leftCol}`;
        if (!seen.has(key)) {
          seen.add(key);
          out.push({
            label: `${fk.table} (${ref.alias}.${rightCol} = ${fk.table}.${leftCol})`,
            type: "LEFT",
            schema: fk.schema,
            table: fk.table,
            leftAlias: ref.alias,
            leftCol: rightCol,
            rightCol: leftCol,
            fkName: fk.name,
          });
        }
      }
    }
  }
  return out;
}

function colRef(dialect: Dialect, tableAlias: string, column: string): string {
  if (column === "*") return tableAlias ? `${quoteIdent(dialect, tableAlias)}.*` : "*";
  const qCol = quoteIdent(dialect, column);
  return tableAlias ? `${quoteIdent(dialect, tableAlias)}.${qCol}` : qCol;
}

function smartLiteral(raw: string): string {
  const trimmed = raw.trim();
  if (/^-?\d+(\.\d+)?$/.test(trimmed)) return trimmed;
  if (/^(true|false)$/i.test(trimmed)) return trimmed.toUpperCase();
  return sqlLiteral(raw);
}

function renderFilter(f: QbFilter, dialect: Dialect): string {
  const lhs = colRef(dialect, f.tableAlias, f.column);
  switch (f.op) {
    case "is_null":
      return `${lhs} IS NULL`;
    case "not_null":
      return `${lhs} IS NOT NULL`;
    case "eq":
      return `${lhs} = ${smartLiteral(f.value)}`;
    case "neq":
      return `${lhs} != ${smartLiteral(f.value)}`;
    case "gt":
      return `${lhs} > ${smartLiteral(f.value)}`;
    case "gte":
      return `${lhs} >= ${smartLiteral(f.value)}`;
    case "lt":
      return `${lhs} < ${smartLiteral(f.value)}`;
    case "lte":
      return `${lhs} <= ${smartLiteral(f.value)}`;
    case "like":
      return `${lhs} LIKE ${sqlLiteral(f.value)}`;
    case "not_like":
      return `${lhs} NOT LIKE ${sqlLiteral(f.value)}`;
    case "ilike":
      return dialect === "postgres"
        ? `${lhs} ILIKE ${sqlLiteral(f.value)}`
        : `LOWER(${lhs}) LIKE LOWER(${sqlLiteral(f.value)})`;
    case "in": {
      const items = f.value
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      if (items.length === 0) return `${lhs} IN (NULL)`;
      return `${lhs} IN (${items.map(smartLiteral).join(", ")})`;
    }
  }
}

function renderSelectExpr(c: QbSelectCol, dialect: Dialect): string {
  const ref = colRef(dialect, c.tableAlias, c.column);
  let expr = ref;
  if (c.aggregate === "COUNT_DISTINCT") {
    expr = `COUNT(DISTINCT ${ref})`;
  } else if (c.aggregate) {
    expr = `${c.aggregate}(${ref})`;
  }
  const alias = c.alias.trim();
  return alias ? `${expr} AS ${quoteIdent(dialect, alias)}` : expr;
}

/** Generate clean, formatted, dialect-correct SQL from `QueryBuilderState`. */
export function buildSelectSql(state: QueryBuilderState, dialect: Dialect): string {
  if (!state.base) return "";
  const lines: string[] = [];

  const selectCols =
    state.select.length > 0
      ? state.select.map((c) => renderSelectExpr(c, dialect))
      : [`${quoteIdent(dialect, state.base.alias)}.*`];

  const distinct = state.distinct ? "DISTINCT " : "";
  if (selectCols.length <= 3) {
    lines.push(`SELECT ${distinct}${selectCols.join(", ")}`);
  } else {
    lines.push(`SELECT ${distinct}`);
    selectCols.forEach((col, idx) => {
      lines.push(`  ${col}${idx < selectCols.length - 1 ? "," : ""}`);
    });
  }

  lines.push(
    `FROM ${tableRef(dialect, state.base.schema, state.base.table)} AS ${quoteIdent(dialect, state.base.alias)}`,
  );

  for (const j of state.joins) {
    const target = `${tableRef(dialect, j.schema, j.table)} AS ${quoteIdent(dialect, j.alias)}`;
    if (j.type === "CROSS") {
      lines.push(`CROSS JOIN ${target}`);
    } else {
      const onClause =
        j.leftAlias && j.leftCol && j.rightCol
          ? ` ON ${colRef(dialect, j.leftAlias, j.leftCol)} = ${colRef(dialect, j.alias, j.rightCol)}`
          : "";
      lines.push(`${j.type} JOIN ${target}${onClause}`);
    }
  }

  const validWhere = state.where.filter((f) => f.column);
  if (validWhere.length > 0) {
    validWhere.forEach((f, idx) => {
      const prefix = idx === 0 ? "WHERE " : `  ${f.conj} `;
      lines.push(`${prefix}${renderFilter(f, dialect)}`);
    });
  }

  if (state.groupBy.length > 0) {
    lines.push(`GROUP BY ${state.groupBy.map((g) => colRef(dialect, g.tableAlias, g.column)).join(", ")}`);
  }

  const validHaving = state.having.filter((f) => f.column);
  if (validHaving.length > 0) {
    validHaving.forEach((f, idx) => {
      const prefix = idx === 0 ? "HAVING " : `  ${f.conj} `;
      lines.push(`${prefix}${renderFilter(f, dialect)}`);
    });
  }

  const validOrder = state.orderBy.filter((o) => o.column);
  if (validOrder.length > 0) {
    lines.push(
      `ORDER BY ${validOrder.map((o) => `${colRef(dialect, o.tableAlias, o.column)} ${o.dir}`).join(", ")}`,
    );
  }

  if (state.limit !== null && Number.isFinite(state.limit) && state.limit >= 0) {
    lines.push(`LIMIT ${Math.floor(state.limit)}`);
    if (state.offset !== null && Number.isFinite(state.offset) && state.offset > 0) {
      lines.push(`OFFSET ${Math.floor(state.offset)}`);
    }
  }

  return `${lines.join("\n")};\n`;
}
