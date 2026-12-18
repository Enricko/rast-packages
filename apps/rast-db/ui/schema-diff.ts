// Pure Schema Diff & Migration SQL Generator:
// Compares a Source schema (desired) against a Target schema (current) and
// produces structured table/column/FK diffs plus dialect-correct migration SQL.

import type { Engine, SchemaMap } from "./api";
import type { ForeignKey } from "./erd";
import type { MapColumn, MapTable } from "./sqltext";
import { quoteIdent, tableRef } from "./table-sql";

export interface ColumnTypeDiff {
  name: string;
  fromType: string;
  toType: string;
}

export interface TableSchemaDiff {
  kind: "added" | "removed" | "changed";
  table: string;
  schema: string;
  source?: MapTable;
  target?: MapTable;
  addedColumns: MapColumn[];
  removedColumns: MapColumn[];
  changedColumns: ColumnTypeDiff[];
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

function fkSig(fk: ForeignKey): string {
  return `${fk.columns.join(",")}=>${fk.refTable}(${fk.refColumns.join(",")})`;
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
    const changedColumns: ColumnTypeDiff[] = [];
    for (const sc of s.columns) {
      const tc = tCols.get(sc.name);
      if (tc && normType(sc.dataType) !== normType(tc.dataType)) {
        changedColumns.push({ name: sc.name, fromType: tc.dataType, toType: sc.dataType });
      }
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

    if (d.kind === "added" && d.source) {
      const pks = d.source.columns.filter((c) => c.primaryKey).map((c) => quoteIdent(engine, c.name));
      const defs = d.source.columns.map(
        (c) => `  ${quoteIdent(engine, c.name)} ${c.dataType || (engine === "sqlite" ? "TEXT" : "VARCHAR(255)")}`,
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
      stmts.push(`ALTER TABLE ${tbl} ADD COLUMN ${quoteIdent(engine, col.name)} ${col.dataType || "TEXT"};`);
    }

    for (const col of d.changedColumns) {
      if (engine === "postgres") {
        stmts.push(`ALTER TABLE ${tbl} ALTER COLUMN ${quoteIdent(engine, col.name)} TYPE ${col.toType};`);
      } else if (engine === "mysql") {
        stmts.push(`ALTER TABLE ${tbl} MODIFY COLUMN ${quoteIdent(engine, col.name)} ${col.toType};`);
      } else {
        stmts.push(`-- SQLite: recreate table ${d.table} to change column ${col.name} from ${col.fromType} to ${col.toType}`);
      }
    }

    if (includeDrops) {
      for (const fk of d.removedFks) {
        if (engine === "postgres") {
          stmts.push(`ALTER TABLE ${tbl} DROP CONSTRAINT ${quoteIdent(engine, fk.name)};`);
        } else if (engine === "mysql") {
          stmts.push(`ALTER TABLE ${tbl} DROP FOREIGN KEY ${quoteIdent(engine, fk.name)};`);
        }
      }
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
        stmts.push(`-- SQLite: add FK ${fk.name} (${fk.columns.join(", ")} -> ${fk.refTable}.${fk.refColumns.join(", ")}) in table DDL`);
        continue;
      }
      const refTbl = tableRef(engine, options.targetSchema ?? fk.refSchema, fk.refTable);
      const cols = fk.columns.map((c) => quoteIdent(engine, c)).join(", ");
      const refCols = fk.refColumns.map((c) => quoteIdent(engine, c)).join(", ");
      const fkName = fk.name || `fk_${d.table}_${fk.columns[0] ?? "ref"}`;
      stmts.push(
        `ALTER TABLE ${tbl} ADD CONSTRAINT ${quoteIdent(engine, fkName)} FOREIGN KEY (${cols}) REFERENCES ${refTbl} (${refCols});`,
      );
    }
  }

  if (stmts.length === 0) {
    return "-- Schemas are identical. No migration needed.\n";
  }
  return `${stmts.join("\n\n")}\n`;
}
