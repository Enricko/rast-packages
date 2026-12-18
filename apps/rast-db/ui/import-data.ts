// Pure parsers and analyzers for Unified Data & SQL Dump Import:
// CSV/TSV, JSON arrays / wrapped objects, NDJSON/JSONL, and .sql dump files.

import type { Engine } from "./api";
import { columnName, guessType, sqlType, type Guess } from "./csv";
import { splitStatements, stripComments, type Dialect } from "./sqltext";

export type ImportFormat = "csv" | "json" | "sql";
export type ConflictMode = "error" | "skip" | "replace";
export type JsonGuess = Guess | "json";

export interface ParsedJsonTable {
  format: "json" | "ndjson";
  columns: string[];
  rows: Array<Array<string | null>>;
  guesses: JsonGuess[];
}

export type SqlStmtKind = "ddl" | "insert" | "dml" | "destructive" | "tx" | "other";

export interface AnalyzedSqlStatement {
  index: number;
  text: string;
  preview: string;
  kind: SqlStmtKind;
}

export interface SqlDumpAnalysis {
  statements: AnalyzedSqlStatement[];
  counts: Record<SqlStmtKind, number>;
  destructiveCount: number;
  hasExplicitTx: boolean;
}

export function detectImportFormat(filename: string, text: string): ImportFormat {
  const lower = filename.toLowerCase();
  if (lower.endsWith(".sql")) return "sql";
  if (lower.endsWith(".json") || lower.endsWith(".jsonl") || lower.endsWith(".ndjson")) return "json";
  if (lower.endsWith(".csv") || lower.endsWith(".tsv")) return "csv";

  const head = text.trimStart().slice(0, 256);
  if (head.startsWith("{") || head.startsWith("[")) return "json";
  if (/^(--|\/\*|CREATE\b|INSERT\b|DROP\b|ALTER\b|BEGIN\b|SET\b|PRAGMA\b|USE\b|TRUNCATE\b)/i.test(head)) {
    return "sql";
  }
  return "csv";
}

export function jsonSqlType(guess: JsonGuess, engine: Engine): string {
  if (guess === "json") {
    if (engine === "postgres") return "jsonb";
    if (engine === "mysql") return "json";
    return "TEXT";
  }
  return sqlType(guess, engine);
}

function extractRecords(parsed: unknown): unknown[] {
  if (Array.isArray(parsed)) return parsed;
  if (parsed && typeof parsed === "object") {
    const obj = parsed as Record<string, unknown>;
    for (const key of ["data", "rows", "items", "records", "results"]) {
      if (Array.isArray(obj[key])) return obj[key] as unknown[];
    }
    for (const v of Object.values(obj)) {
      if (Array.isArray(v) && v.length > 0 && typeof v[0] === "object") return v;
    }
    return [obj];
  }
  throw new Error("JSON must be an array of objects, a wrapped object, or NDJSON lines.");
}

export function parseJsonImport(text: string): ParsedJsonTable {
  const trimmed = text.trim();
  if (!trimmed) throw new Error("The JSON file is empty.");

  let records: unknown[];
  let format: "json" | "ndjson" = "json";
  try {
    records = extractRecords(JSON.parse(trimmed));
  } catch {
    // Try NDJSON / JSONL (one JSON value per line).
    const lines = trimmed
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
    if (lines.length === 0) throw new Error("The JSON file is empty.");
    records = lines.map((line, i) => {
      try {
        return JSON.parse(line);
      } catch (err) {
        throw new Error(`Invalid JSON on line ${i + 1}: ${err instanceof Error ? err.message : String(err)}`);
      }
    });
    format = "ndjson";
  }

  if (records.length === 0) {
    return { format, columns: [], rows: [], guesses: [] };
  }

  // Handle array of arrays vs array of objects/primitives
  const firstObj = records.find((r) => r !== null && typeof r === "object" && !Array.isArray(r));
  if (!firstObj && Array.isArray(records[0])) {
    const width = Math.max(0, ...records.slice(0, 100).map((r) => (Array.isArray(r) ? r.length : 1)));
    const columns = Array.from({ length: width }, (_, i) => columnName("", i));
    const rows = records.map((r) => {
      const arr = Array.isArray(r) ? r : [r];
      return columns.map((_, i) => serializeCell(arr[i]));
    });
    const guesses = columns.map((_, i) => guessColumnFromCells(rows.slice(0, 2000).map((r) => r[i] ?? null)));
    return { format, columns, rows, guesses };
  }

  const keyOrder: string[] = [];
  const seen = new Set<string>();
  const normalized: Array<Record<string, unknown>> = records.map((rec) => {
    if (rec && typeof rec === "object" && !Array.isArray(rec)) {
      const obj = rec as Record<string, unknown>;
      for (const k of Object.keys(obj)) {
        if (!seen.has(k)) {
          seen.add(k);
          keyOrder.push(k);
        }
      }
      return obj;
    }
    if (!seen.has("value")) {
      seen.add("value");
      keyOrder.push("value");
    }
    return { value: rec };
  });

  const columns = keyOrder.map((k, i) => columnName(k, i));
  const rawObjectHits = keyOrder.map(() => false);
  const rows: Array<Array<string | null>> = normalized.map((obj) =>
    keyOrder.map((k, idx) => {
      const v = obj[k];
      if (v !== null && v !== undefined && typeof v === "object") {
        rawObjectHits[idx] = true;
      }
      return serializeCell(v);
    }),
  );

  const guesses: JsonGuess[] = keyOrder.map((_, idx) => {
    if (rawObjectHits[idx]) return "json";
    return guessColumnFromCells(rows.slice(0, 2000).map((r) => r[idx] ?? null));
  });

  return { format, columns, rows, guesses };
}

function serializeCell(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  if (typeof v === "string") return v;
  if (typeof v === "boolean" || typeof v === "number") return String(v);
  return JSON.stringify(v);
}

function guessColumnFromCells(cells: Array<string | null>): JsonGuess {
  const nonNull = cells.filter((c): c is string => c !== null && c !== "");
  if (nonNull.length === 0) return "text";
  return guessType(nonNull);
}

/** Split MySQL DELIMITER directives first, then standard statements. */
function splitSqlWithDelimiters(text: string, dialect: Dialect): string[] {
  if (dialect !== "mysql" || !/^\s*DELIMITER\s+/im.test(text)) {
    return splitStatements(text, dialect).map((s) => s.text);
  }
  const lines = text.split(/\r?\n/);
  const out: string[] = [];
  let delim = ";";
  let buf: string[] = [];

  const flushStandard = (): void => {
    const chunk = buf.join("\n").trim();
    buf = [];
    if (!chunk) return;
    for (const s of splitStatements(chunk, dialect)) {
      if (s.text.trim()) out.push(s.text.trim());
    }
  };

  for (const line of lines) {
    const m = /^\s*DELIMITER\s+(\S+)\s*$/i.exec(line);
    if (m) {
      if (delim === ";") flushStandard();
      else {
        const rest = buf.join("\n").trim();
        buf = [];
        if (rest) out.push(rest);
      }
      delim = m[1]!;
      continue;
    }
    if (delim === ";") {
      buf.push(line);
    } else {
      const trimmedEnd = line.trimEnd();
      if (trimmedEnd.endsWith(delim)) {
        buf.push(trimmedEnd.slice(0, -delim.length));
        const stmt = buf.join("\n").trim();
        buf = [];
        if (stmt) out.push(stmt);
      } else {
        buf.push(line);
      }
    }
  }
  if (delim === ";") flushStandard();
  else {
    const rest = buf.join("\n").trim();
    if (rest) out.push(rest);
  }
  return out;
}

function classifyStatement(sql: string, dialect: Dialect): SqlStmtKind {
  const clean = stripComments(sql, dialect).trim();
  const first = clean.split(/\s+/)[0]?.toUpperCase() ?? "";
  if (first === "BEGIN" || first === "COMMIT" || first === "ROLLBACK" || (first === "START" && /^START\s+TRANSACTION\b/i.test(clean))) {
    return "tx";
  }
  if (first === "DROP" || first === "TRUNCATE") return "destructive";
  if (first === "CREATE" || first === "ALTER" || first === "RENAME" || first === "COMMENT") return "ddl";
  if (first === "INSERT" || first === "REPLACE" || first === "COPY" || first === "LOAD") return "insert";
  if (first === "UPDATE" || first === "DELETE" || first === "MERGE") return "dml";
  return "other";
}

function oneLinePreview(sql: string): string {
  const collapsed = sql.replace(/\s+/g, " ").trim();
  return collapsed.length > 140 ? `${collapsed.slice(0, 140)}…` : collapsed;
}

export function analyzeSqlDump(text: string, dialect: Dialect): SqlDumpAnalysis {
  const raw = splitSqlWithDelimiters(text, dialect);
  const counts: Record<SqlStmtKind, number> = {
    ddl: 0,
    insert: 0,
    dml: 0,
    destructive: 0,
    tx: 0,
    other: 0,
  };
  const statements: AnalyzedSqlStatement[] = raw.map((stmt, index) => {
    const kind = classifyStatement(stmt, dialect);
    counts[kind] += 1;
    return { index, text: stmt, preview: oneLinePreview(stmt), kind };
  });
  return {
    statements,
    counts,
    destructiveCount: counts.destructive,
    hasExplicitTx: counts.tx > 0,
  };
}

/** Drop explicit BEGIN/COMMIT/ROLLBACK lines when wrapping in a managed transaction. */
export function stripTransactionWrappers(statements: readonly AnalyzedSqlStatement[]): string[] {
  return statements.filter((s) => s.kind !== "tx").map((s) => s.text);
}
