// Pure Schema Diff & Migration SQL Generator:
// Compares a Source schema (desired) against a Target schema (current) and
// produces structured table/column/FK diffs plus dialect-correct migration SQL.

import type { Engine, SchemaMap } from "./api";
import type { ForeignKey } from "./erd";
import type { MapColumn, MapTable } from "./sqltext";
import { quoteIdent, tableRef } from "./table-sql";

export interface ColumnDiff {
  name: string;
  /** What it is in the target, and what it becomes: the source's. */
  from: MapColumn;
  to: MapColumn;
}

export interface TableSchemaDiff {
  kind: "added" | "removed" | "changed";
  table: string;
  schema: string;
  source?: MapTable;
  target?: MapTable;
  addedColumns: MapColumn[];
  removedColumns: MapColumn[];
  changedColumns: ColumnDiff[];
  addedFks: ForeignKey[];
  removedFks: ForeignKey[];
}

export interface SchemaDiffResult {
  tables: TableSchemaDiff[];
  addedCount: number;
  changedCount: number;
  removedCount: number;
  identicalCount: number;
}

export interface MigrationOptions {
  includeDrops?: boolean;
  targetSchema?: string;
}

function normType(t: string): string {
  return t.trim().toLowerCase().replace(/\s+/g, " ");
}

/** The column whole when the server told, else its type. */
export function columnText(c: MapColumn): string {
  return c.definition ?? c.dataType;
}

function sameColumn(a: MapColumn, b: MapColumn): boolean {
  // Defaults have capitals that count.
  if (a.definition !== undefined && b.definition !== undefined) return a.definition === b.definition;
  return normType(a.dataType) === normType(b.dataType);
}

/** ` ON DELETE CASCADE`, or nothing for what goes without saying. */
export function fkRules(fk: ForeignKey): string {
  const rule = (word: string, action = ""): string => (action && action !== "NO ACTION" ? ` ON ${word} ${action}` : "");
  return `${rule("DELETE", fk.onDelete)}${rule("UPDATE", fk.onUpdate)}`;
}

function fkSig(fk: ForeignKey): string {
  return `${fk.columns.join(",")}=>${fk.refTable}(${fk.refColumns.join(",")})${fkRules(fk)}`;
}

/**
 * Diff `source` (desired schema) against `target` (current schema).
 * Applying the generated migration to `target` brings it toward `source`.
 */
export function diffSchemas(
  source: SchemaMap,
  target: SchemaMap,
  sourceSchema = "",
  targetSchema = "",
): SchemaDiffResult {
  const srcTables = source.tables.filter((t) => (!sourceSchema || t.schema === sourceSchema) && t.kind !== "view");
  const tgtTables = target.tables.filter((t) => (!targetSchema || t.schema === targetSchema) && t.kind !== "view");

  const srcByName = new Map(srcTables.map((t) => [t.name, t]));
  const tgtByName = new Map(tgtTables.map((t) => [t.name, t]));

  const srcFksByTable = new Map<string, ForeignKey[]>();
  for (const fk of source.foreignKeys) {
    if (sourceSchema && fk.schema !== sourceSchema) continue;
    (srcFksByTable.get(fk.table) ?? srcFksByTable.set(fk.table, []).get(fk.table)!).push(fk);
  }
  const tgtFksByTable = new Map<string, ForeignKey[]>();
  for (const fk of target.foreignKeys) {
    if (targetSchema && fk.schema !== targetSchema) continue;
    (tgtFksByTable.get(fk.table) ?? tgtFksByTable.set(fk.table, []).get(fk.table)!).push(fk);
  }

  const diffs: TableSchemaDiff[] = [];
  let addedCount = 0;
  let changedCount = 0;
  let removedCount = 0;
  let identicalCount = 0;

  const allNames = [...new Set([...srcByName.keys(), ...tgtByName.keys()])].sort();

  for (const name of allNames) {
    const s = srcByName.get(name);
    const t = tgtByName.get(name);
    if (s && !t) {
      addedCount += 1;
      diffs.push({
        kind: "added",
        table: name,
        schema: targetSchema || s.schema,
        source: s,
        addedColumns: s.columns,
        removedColumns: [],
        changedColumns: [],
        addedFks: srcFksByTable.get(name) ?? [],
        removedFks: [],
      });
      continue;
    }
    if (!s && t) {
      removedCount += 1;
      diffs.push({
        kind: "removed",
        table: name,
        schema: t.schema,
        target: t,
        addedColumns: [],
        removedColumns: t.columns,
        changedColumns: [],
        addedFks: [],
        removedFks: tgtFksByTable.get(name) ?? [],
      });
      continue;
    }
    if (!s || !t) continue;

    const sCols = new Map(s.columns.map((c) => [c.name, c]));
    const tCols = new Map(t.columns.map((c) => [c.name, c]));

    const addedColumns = s.columns.filter((c) => !tCols.has(c.name));
    const removedColumns = t.columns.filter((c) => !sCols.has(c.name));
    const changedColumns: ColumnDiff[] = [];
    for (const sc of s.columns) {
      const tc = tCols.get(sc.name);
      if (tc && !sameColumn(sc, tc)) changedColumns.push({ name: sc.name, from: tc, to: sc });
    }

    const sFks = srcFksByTable.get(name) ?? [];
    const tFks = tgtFksByTable.get(name) ?? [];
    const tFkSigs = new Set(tFks.map(fkSig));
    const sFkSigs = new Set(sFks.map(fkSig));
    const addedFks = sFks.filter((fk) => !tFkSigs.has(fkSig(fk)));
    const removedFks = tFks.filter((fk) => !sFkSigs.has(fkSig(fk)));

    if (
      addedColumns.length === 0 &&
      removedColumns.length === 0 &&
      changedColumns.length === 0 &&
      addedFks.length === 0 &&
      removedFks.length === 0
    ) {
      identicalCount += 1;
      continue;
    }

    changedCount += 1;
    diffs.push({
      kind: "changed",
      table: name,
      schema: t.schema,
      source: s,
      target: t,
      addedColumns,
      removedColumns,
      changedColumns,
      addedFks,
      removedFks,
    });
  }

  return { tables: diffs, addedCount, changedCount, removedCount, identicalCount };
}

/** How PostgreSQL fills a column by itself: from a sequence of its own, as an identity, or computed. */
function filledBy(c: MapColumn): string {
  const text = columnText(c);
  if (/^(small|big)?serial\b/.test(text)) return "serial";
  return / GENERATED .*$/.exec(text)?.[0].replace(/ NOT NULL$/, "") ?? "";
}

/** PostgreSQL changes a column's type, default and NOT NULL one by one. */
function postgresColumn(tbl: string, { name, from, to }: ColumnDiff): string[] {
  const alter = `ALTER TABLE ${tbl} ALTER COLUMN ${quoteIdent("postgres", name)}`;
  if (filledBy(from) !== filledBy(to)) {
    return [`-- ${name} is "${columnText(from)}" and becomes "${columnText(to)}": change how it is filled by hand.`];
  }
  const out: string[] = [];
  const retyped = normType(from.dataType) !== normType(to.dataType);
  const before = from.defaultValue ?? "";
  const after = to.defaultValue ?? "";
  // The old default may not fit the new type.
  if (before && (retyped || !after)) out.push(`${alter} DROP DEFAULT;`);
  if (retyped) out.push(`${alter} TYPE ${to.dataType} USING ${quoteIdent("postgres", name)}::${to.dataType};`);
  if (after && (retyped || before !== after)) out.push(`${alter} SET DEFAULT ${after};`);
  if (from.definition !== undefined && to.definition !== undefined && from.nullable !== to.nullable) {
    out.push(`${alter} ${to.nullable ? "DROP" : "SET"} NOT NULL;`);
  }
  if (out.length === 0) out.push(`-- ${name} is "${columnText(from)}" and becomes "${columnText(to)}": change it by hand.`);
  return out;
}

/** Generate runnable migration SQL targeting `engine`. */
export function generateMigrationSql(
  diff: SchemaDiffResult,
  engine: Engine,
  options: MigrationOptions = {},
): string {
  const includeDrops = Boolean(options.includeDrops);
  const stmts: string[] = [];

  for (const d of diff.tables) {
    const schema = options.targetSchema ?? d.schema;
    const tbl = tableRef(engine, schema, d.table);

    if (d.kind === "added" && d.source?.create) {
      stmts.push(d.source.create);
      continue;
    }
    if (d.kind === "added" && d.source) {
      const pks = d.source.columns.filter((c) => c.primaryKey).map((c) => quoteIdent(engine, c.name));
      const defs = d.source.columns.map(
        (c) => `  ${quoteIdent(engine, c.name)} ${columnText(c) || (engine === "sqlite" ? "TEXT" : "VARCHAR(255)")}`,
      );
      if (pks.length > 0) defs.push(`  PRIMARY KEY (${pks.join(", ")})`);
      stmts.push(`CREATE TABLE ${tbl} (\n${defs.join(",\n")}\n);`);
      continue;
    }

    if (d.kind === "removed") {
      if (includeDrops) {
        stmts.push(`DROP TABLE ${tbl};`);
      } else {
        stmts.push(`-- Table ${d.table} exists only in target (enable "Include DROP statements" to drop it)`);
      }
      continue;
    }

    for (const col of d.addedColumns) {
      stmts.push(`ALTER TABLE ${tbl} ADD COLUMN ${quoteIdent(engine, col.name)} ${columnText(col) || "TEXT"};`);
    }

    for (const col of d.changedColumns) {
      if (engine === "postgres") {
        stmts.push(...postgresColumn(tbl, col));
      } else if (engine === "mysql") {
        // MODIFY takes away what it leaves out: NOT NULL, the default, AUTO_INCREMENT.
        stmts.push(`ALTER TABLE ${tbl} MODIFY COLUMN ${quoteIdent(engine, col.name)} ${columnText(col.to)};`);
      } else {
        stmts.push(`-- SQLite: recreate table ${d.table} to change column ${col.name} from ${columnText(col.from)} to ${columnText(col.to)}`);
      }
    }

    // One that comes back under its name with other rules has to go first.
    const back = new Set(d.addedFks.map((fk) => fk.name));
    for (const fk of d.removedFks) {
      if (!includeDrops && !back.has(fk.name)) continue;
      if (engine === "postgres") {
        stmts.push(`ALTER TABLE ${tbl} DROP CONSTRAINT ${quoteIdent(engine, fk.name)};`);
      } else if (engine === "mysql") {
        stmts.push(`ALTER TABLE ${tbl} DROP FOREIGN KEY ${quoteIdent(engine, fk.name)};`);
      }
    }
    if (includeDrops) {
      for (const col of d.removedColumns) {
        stmts.push(`ALTER TABLE ${tbl} DROP COLUMN ${quoteIdent(engine, col.name)};`);
      }
    }
  }

  // Add foreign keys after all tables/columns exist.
  for (const d of diff.tables) {
    if (d.addedFks.length === 0) continue;
    const schema = options.targetSchema ?? d.schema;
    const tbl = tableRef(engine, schema, d.table);
    for (const fk of d.addedFks) {
      if (engine === "sqlite") {
        if (d.kind === "added" && d.source?.create) continue; // It is in there.
        stmts.push(`-- SQLite: add FK ${fk.name} (${fk.columns.join(", ")} -> ${fk.refTable}.${fk.refColumns.join(", ")}) in table DDL`);
        continue;
      }
      const refTbl = tableRef(engine, options.targetSchema ?? fk.refSchema, fk.refTable);
      const cols = fk.columns.map((c) => quoteIdent(engine, c)).join(", ");
      const refCols = fk.refColumns.map((c) => quoteIdent(engine, c)).join(", ");
      const fkName = fk.name || `fk_${d.table}_${fk.columns[0] ?? "ref"}`;
      stmts.push(
        `ALTER TABLE ${tbl} ADD CONSTRAINT ${quoteIdent(engine, fkName)} FOREIGN KEY (${cols}) REFERENCES ${refTbl} (${refCols})${fkRules(fk)};`,
      );
    }
  }

  if (stmts.length === 0) {
    return "-- Schemas are identical. No migration needed.\n";
  }
  return `${stmts.join("\n\n")}\n`;
}
