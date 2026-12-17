// Pure Tabularis-style workbench helpers: SQL formatting, column statistics,
// automatic chart series detection, JSON parsing, and saved query bookmarks.

export interface ColumnStats {
  column: string;
  total: number;
  nonNull: number;
  nulls: number;
  nullPct: number;
  distinct: number;
  numericCount: number;
  min: number | null;
  max: number | null;
  avg: number | null;
  topValues: Array<{ label: string; count: number; pct: number }>;
}

export interface ChartSeriesSpec {
  labelCol: number;
  numericCols: number[];
}

export interface SavedQuery {
  id: string;
  name: string;
  sql: string;
  connId: string;
  database: string;
  updatedAt: number;
}

const MAJOR_CLAUSES = [
  "SELECT",
  "FROM",
  "WHERE",
  "GROUP BY",
  "HAVING",
  "ORDER BY",
  "LIMIT",
  "OFFSET",
  "UNION ALL",
  "UNION",
  "INTERSECT",
  "EXCEPT",
  "LEFT OUTER JOIN",
  "RIGHT OUTER JOIN",
  "FULL OUTER JOIN",
  "LEFT JOIN",
  "RIGHT JOIN",
  "INNER JOIN",
  "FULL JOIN",
  "CROSS JOIN",
  "JOIN",
  "INSERT INTO",
  "VALUES",
  "UPDATE",
  "SET",
  "DELETE FROM",
  "RETURNING",
  "ON CONFLICT",
];

const INDENT_CLAUSES = ["AND", "OR"];

/**
 * Format SQL into clean, readable clauses while preserving strings, quoted
 * identifiers, and comments verbatim.
 */
export function formatSql(sql: string): string {
  const trimmed = sql.trim();
  if (!trimmed) return "";

  interface Tok {
    kind: "code" | "lit";
    text: string;
  }
  const toks: Tok[] = [];
  let i = 0;
  let buf = "";
  const flush = (): void => {
    if (buf) {
      toks.push({ kind: "code", text: buf });
      buf = "";
    }
  };

  while (i < trimmed.length) {
    const ch = trimmed[i]!;
    const next = trimmed[i + 1] ?? "";
    // Line comment
    if (ch === "-" && next === "-") {
      flush();
      const end = trimmed.indexOf("\n", i);
      const slice = end < 0 ? trimmed.slice(i) : trimmed.slice(i, end);
      toks.push({ kind: "lit", text: slice });
      i += slice.length;
      continue;
    }
    // Block comment
    if (ch === "/" && next === "*") {
      flush();
      const end = trimmed.indexOf("*/", i + 2);
      const slice = end < 0 ? trimmed.slice(i) : trimmed.slice(i, end + 2);
      toks.push({ kind: "lit", text: slice });
      i += slice.length;
      continue;
    }
    // Single/double/backtick quoted string or identifier
    if (ch === "'" || ch === '"' || ch === "`") {
      flush();
      const quote = ch;
      let j = i + 1;
      while (j < trimmed.length) {
        if (trimmed[j] === "\\" && quote !== '"' && j + 1 < trimmed.length) {
          j += 2;
          continue;
        }
        if (trimmed[j] === quote) {
          if (trimmed[j + 1] === quote) {
            j += 2;
            continue;
          }
          j += 1;
          break;
        }
        j += 1;
      }
      toks.push({ kind: "lit", text: trimmed.slice(i, j) });
      i = j;
      continue;
    }
    buf += ch;
    i += 1;
  }
  flush();

  const clausePattern = new RegExp(
    `\\b(${[...MAJOR_CLAUSES, ...INDENT_CLAUSES].map((c) => c.replace(/\s+/g, "\\s+")).join("|")})\\b`,
    "gi",
  );
  const majorSet = new Set(MAJOR_CLAUSES);

  let out = "";
  let depth = 0;
  for (const tok of toks) {
    if (tok.kind === "lit") {
      out += tok.text;
      continue;
    }
    // Collapse runs of whitespace in code segments.
    const compact = tok.text.replace(/\s+/g, " ");
    let last = 0;
    for (const match of compact.matchAll(clausePattern)) {
      const idx = match.index ?? 0;
      const before = compact.slice(last, idx);
      for (const c of before) {
        if (c === "(") depth += 1;
        else if (c === ")") depth = Math.max(0, depth - 1);
      }
      out += before;
      const norm = match[0].replace(/\s+/g, " ").toUpperCase();
      if (depth === 0) {
        const pad = majorSet.has(norm) ? "" : "  ";
        out = out.trimEnd();
        out += out ? `\n${pad}${norm}` : norm;
      } else {
        out += norm;
      }
      last = idx + match[0].length;
    }
    const tail = compact.slice(last);
    for (const c of tail) {
      if (c === "(") depth += 1;
      else if (c === ")") depth = Math.max(0, depth - 1);
    }
    out += tail;
  }

  return out
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/g, ""))
    .join("\n")
    .replace(/;\s*/g, ";\n\n")
    .trimEnd() + "\n";
}

/** Parse a value if it represents a JSON object or array, else null. */
export function parseJsonSafe(value: unknown): Record<string, unknown> | unknown[] | null {
  if (value && typeof value === "object") {
    return value as Record<string, unknown> | unknown[];
  }
  if (typeof value !== "string") return null;
  const t = value.trim();
  if (!((t.startsWith("{") && t.endsWith("}")) || (t.startsWith("[") && t.endsWith("]")))) {
    return null;
  }
  try {
    const parsed = JSON.parse(t);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown> | unknown[]) : null;
  } catch {
    return null;
  }
}

/** Compute quick column statistics on the loaded rows of a page. */
export function computeColumnStats(rows: ReadonlyArray<Record<string, unknown>>, column: string): ColumnStats {
  const total = rows.length;
  let nulls = 0;
  let numericCount = 0;
  let sum = 0;
  let min: number | null = null;
  let max: number | null = null;
  const freq = new Map<string, number>();

  for (const row of rows) {
    const v = row[column];
    if (v === null || v === undefined) {
      nulls += 1;
      continue;
    }
    const label = typeof v === "string" ? v : typeof v === "object" ? JSON.stringify(v) : String(v);
    freq.set(label, (freq.get(label) ?? 0) + 1);
    const num = typeof v === "number" ? v : typeof v === "string" && /^-?\d+(\.\d+)?$/.test(v.trim()) ? Number(v) : NaN;
    if (Number.isFinite(num)) {
      numericCount += 1;
      sum += num;
      if (min === null || num < min) min = num;
      if (max === null || num > max) max = num;
    }
  }

  const nonNull = total - nulls;
  const topValues = [...freq.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 6)
    .map(([label, count]) => ({
      label: label.length > 60 ? `${label.slice(0, 60)}…` : label,
      count,
      pct: nonNull > 0 ? Math.round((count / nonNull) * 100) : 0,
    }));

  return {
    column,
    total,
    nonNull,
    nulls,
    nullPct: total > 0 ? Math.round((nulls / total) * 100) : 0,
    distinct: freq.size,
    numericCount,
    min,
    max,
    avg: numericCount > 0 ? Number((sum / numericCount).toFixed(4)) : null,
    topValues,
  };
}

/** Detect chartable label + numeric columns in a SQL query result set. */
export function detectChartSpec(columns: readonly string[], rows: readonly unknown[][]): ChartSeriesSpec | null {
  if (columns.length < 2 || rows.length === 0) return null;
  const sample = rows.slice(0, 50);
  const numericCols: number[] = [];
  let labelCol = -1;

  for (let c = 0; c < columns.length; c += 1) {
    let seen = 0;
    let numeric = 0;
    for (const r of sample) {
      const v = r[c];
      if (v === null || v === undefined || v === "") continue;
      seen += 1;
      const n = typeof v === "number" ? v : typeof v === "string" && /^-?\d+(\.\d+)?$/.test(v.trim()) ? Number(v) : NaN;
      if (Number.isFinite(n)) numeric += 1;
    }
    if (seen > 0 && numeric / seen >= 0.8) {
      numericCols.push(c);
    } else if (labelCol < 0 && seen > 0) {
      labelCol = c;
    }
  }

  if (numericCols.length === 0) return null;
  if (labelCol < 0) {
    labelCol = 0;
    const filtered = numericCols.filter((c) => c !== 0);
    if (filtered.length === 0) return null;
    return { labelCol, numericCols: filtered };
  }
  return { labelCol, numericCols };
}

const SAVED_QUERIES_KEY = "rast.dbstudio.savedQueries.v1";

export function loadSavedQueries(): SavedQuery[] {
  try {
    const raw = window.localStorage.getItem(SAVED_QUERIES_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((x): x is SavedQuery => !!x && typeof x.id === "string" && typeof x.name === "string" && typeof x.sql === "string");
  } catch {
    return [];
  }
}

export function persistSavedQueries(items: readonly SavedQuery[]): void {
  try {
    window.localStorage.setItem(SAVED_QUERIES_KEY, JSON.stringify(items.slice(0, 100)));
  } catch {
    /* ignore storage quota errors */
  }
}
