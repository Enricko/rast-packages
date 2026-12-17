// CSV for importing: read a file's text into rows (RFC 4180: quoted cells,
// "" inside quotes, line breaks inside quotes, CRLF), guess its delimiter,
// and guess column types for a new table. Pure functions.

import type { Dialect } from "./sqltext";

const DELIMITERS = [",", ";", "\t", "|"];

/** The delimiter that splits the first lines into the same number of cells. */
export function detectDelimiter(text: string): string {
  const sample = text.slice(0, 64 * 1024);
  let best = ",";
  let bestScore = -1;
  for (const d of DELIMITERS) {
    const rows = parseCsv(sample, d, 20).filter((r) => r.length > 1 || r[0] !== "");
    if (rows.length === 0) continue;
    const width = rows[0]?.length ?? 0;
    if (width < 2) continue;
    const same = rows.filter((r) => r.length === width).length;
    const score = same * 100 + width;
    if (score > bestScore) {
      bestScore = score;
      best = d;
    }
  }
  return best;
}

/** Rows of cells; at most `limit` rows when given. */
export function parseCsv(text: string, delimiter = ",", limit = Number.POSITIVE_INFINITY): string[][] {
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  let i = 0;
  const endRow = (): void => {
    row.push(cell);
    rows.push(row);
    row = [];
    cell = "";
  };
  while (i < text.length && rows.length < limit) {
    const c = text.charAt(i);
    if (quoted) {
      if (c === '"') {
        if (text.charAt(i + 1) === '"') {
          cell += '"';
          i += 2;
          continue;
        }
        quoted = false;
        i += 1;
        continue;
      }
      cell += c;
      i += 1;
      continue;
    }
    if (c === '"' && cell === "") {
      quoted = true;
      i += 1;
    } else if (c === delimiter) {
      row.push(cell);
      cell = "";
      i += 1;
    } else if (c === "\r" || c === "\n") {
      endRow();
      i += c === "\r" && text.charAt(i + 1) === "\n" ? 2 : 1;
    } else {
      cell += c;
      i += 1;
    }
  }
  if (rows.length < limit && (cell !== "" || row.length > 0)) endRow();
  return rows;
}

/** A header cell as a column name: trimmed, at most 63 characters. */
export function columnName(header: string, index: number): string {
  const name = header.trim().replace(/[\u0000-\u001f]/g, "").slice(0, 63);
  return name || `column_${index + 1}`;
}

export type Guess = "integer" | "decimal" | "boolean" | "date" | "timestamp" | "text";

const INT = /^[+-]?\d{1,18}$/;
const DEC = /^[+-]?(\d+\.\d*|\.\d+|\d+)([eE][+-]?\d+)?$/;
const BOOL = /^(true|false|t|f|yes|no)$/i;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const STAMP = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/;

/** The narrowest type every non-empty value fits. */
export function guessType(values: string[]): Guess {
  const filled = values.map((v) => v.trim()).filter((v) => v !== "");
  if (filled.length === 0) return "text";
  // Leading zeros (codes, phone numbers) stay text: a number would drop them.
  const numeric = filled.every((v) => !/^[+-]?0\d/.test(v));
  if (numeric && filled.every((v) => INT.test(v))) return "integer";
  if (numeric && filled.every((v) => DEC.test(v))) return "decimal";
  if (filled.every((v) => BOOL.test(v))) return "boolean";
  if (filled.every((v) => DATE.test(v))) return "date";
  if (filled.every((v) => STAMP.test(v) || DATE.test(v))) return "timestamp";
  return "text";
}

/** The engine's type for a guess. */
export function sqlType(guess: Guess, dialect: Dialect): string {
  const types: Record<Dialect, Record<Guess, string>> = {
    postgres: { integer: "BIGINT", decimal: "NUMERIC", boolean: "BOOLEAN", date: "DATE", timestamp: "TIMESTAMPTZ", text: "TEXT" },
    mysql: { integer: "BIGINT", decimal: "DECIMAL(30,10)", boolean: "TINYINT(1)", date: "DATE", timestamp: "DATETIME(6)", text: "TEXT" },
    sqlite: { integer: "INTEGER", decimal: "REAL", boolean: "INTEGER", date: "TEXT", timestamp: "TEXT", text: "TEXT" },
  };
  return types[dialect][guess];
}

/** A cell as the import sends it: empty cells are NULL when asked. */
export function cellValue(raw: string, emptyIsNull: boolean, guess: Guess | null, dialect: Dialect): string | null {
  if (raw === "" && emptyIsNull) return null;
  if (guess === "boolean" && dialect !== "postgres") {
    if (/^(true|t|yes)$/i.test(raw.trim())) return "1";
    if (/^(false|f|no)$/i.test(raw.trim())) return "0";
  }
  return raw;
}
