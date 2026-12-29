// SQL text without a database: splitting a script into statements, finding
// the statement under the cursor, colouring tokens, and completing names
// from the database's map. Pure functions, tested in ui-tests.

export type Dialect = "postgres" | "mysql" | "sqlite";

export interface Statement {
  text: string;
  /** Offsets in the script: [start, end). */
  start: number;
  end: number;
}

export type TokenKind = "keyword" | "string" | "number" | "comment" | "ident" | "quoted" | "param" | "op" | "space";

export interface Token {
  kind: TokenKind;
  text: string;
}

export const KEYWORDS = new Set(
  (
    "ADD ALL ALTER ANALYZE AND ANY ARRAY AS ASC BEGIN BETWEEN BIGINT BOOLEAN BOTH BY CASCADE CASE CAST CHECK " +
    "COLLATE COLUMN COMMIT CONSTRAINT CONFLICT CREATE CROSS CURRENT_DATE CURRENT_TIMESTAMP DATABASE DATE " +
    "DEFAULT DELETE DESC DISTINCT DO DROP ELSE END ESCAPE EXCEPT EXISTS EXPLAIN FALSE FETCH FILTER FIRST FOR " +
    "FOREIGN FROM FULL FUNCTION GRANT GROUP HAVING IF ILIKE IN INDEX INNER INSERT INTEGER INTERSECT INTERVAL " +
    "INTO IS JOIN JSON JSONB KEY LAST LATERAL LEFT LIKE LIMIT LOCK NATURAL NOT NOTHING NULL NULLS NUMERIC " +
    "OFFSET ON ONLY OR ORDER OUTER OVER PARTITION PRIMARY PROCEDURE RECURSIVE REFERENCES RENAME REPLACE " +
    "RETURNING REVOKE RIGHT ROLLBACK ROW ROWS SCHEMA SELECT SEQUENCE SET SHOW SOME TABLE TEMPORARY TEXT THEN " +
    "TIMESTAMP TO TRANSACTION TRIGGER TRUE TRUNCATE UNION UNIQUE UPDATE USE USING VACUUM VALUES VARCHAR VIEW " +
    "WHEN WHERE WINDOW WITH"
  ).split(" "),
);

/** Where a quoted part that starts at `i` ends (just after it). */
function skipQuoted(sql: string, i: number, dialect: Dialect): number {
  const quote = sql.charAt(i);
  let j = i + 1;
  while (j < sql.length) {
    const c = sql.charAt(j);
    if (c === "\\" && dialect === "mysql" && quote !== "`") {
      j += 2;
      continue;
    }
    if (c === quote) {
      if (sql.charAt(j + 1) === quote) {
        j += 2;
        continue;
      }
      return j + 1;
    }
    j += 1;
  }
  return sql.length;
}

/** A PostgreSQL dollar quote's tag at `i` (`$$` or `$tag$`), if one starts there. */
function dollarTag(sql: string, i: number): string | null {
  const match = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i, i + 64));
  return match ? match[0] : null;
}

/** Where a comment that starts at `i` ends, or -1 when none starts there. */
function skipComment(sql: string, i: number, dialect: Dialect): number {
  const two = sql.slice(i, i + 2);
  if (two === "--" || (dialect === "mysql" && sql.charAt(i) === "#")) {
    const nl = sql.indexOf("\n", i);
    return nl < 0 ? sql.length : nl + 1;
  }
  if (two === "/*") {
    const close = sql.indexOf("*/", i + 2);
    return close < 0 ? sql.length : close + 2;
  }
  return -1;
}

/** Split a script at its semicolons (not those in strings or comments). */
export function splitStatements(sql: string, dialect: Dialect): Statement[] {
  const out: Statement[] = [];
  let start = 0;
  let i = 0;
  const push = (end: number): void => {
    const raw = sql.slice(start, end);
    if (stripComments(raw, dialect).trim()) {
      const lead = raw.length - raw.trimStart().length;
      const text = raw.trim();
      out.push({ text, start: start + lead, end: start + lead + text.length });
    }
  };
  while (i < sql.length) {
    const c = sql.charAt(i);
    const comment = skipComment(sql, i, dialect);
    if (comment >= 0) {
      i = comment;
    } else if (c === "'" || c === '"' || (c === "`" && dialect === "mysql")) {
      i = skipQuoted(sql, i, dialect);
    } else if (c === "$" && dialect === "postgres" && dollarTag(sql, i)) {
      const tag = dollarTag(sql, i) as string;
      const close = sql.indexOf(tag, i + tag.length);
      i = close < 0 ? sql.length : close + tag.length;
    } else if (c === ";") {
      push(i);
      start = i + 1;
      i += 1;
    } else {
      i += 1;
    }
  }
  push(sql.length);
  return out;
}

/** The text without comments (strings kept). */
export function stripComments(sql: string, dialect: Dialect): string {
  let out = "";
  let i = 0;
  while (i < sql.length) {
    const comment = skipComment(sql, i, dialect);
    if (comment >= 0) {
      out += " ";
      i = comment;
      continue;
    }
    const c = sql.charAt(i);
    if (c === "'" || c === '"' || (c === "`" && dialect === "mysql")) {
      const end = skipQuoted(sql, i, dialect);
      out += sql.slice(i, end);
      i = end;
      continue;
    }
    out += c;
    i += 1;
  }
  return out;
}

/**
 * The statement the cursor is in. In the space after a statement's `;` it
 * is that statement (as DBeaver's Ctrl+Enter does).
 */
export function statementAt(sql: string, cursor: number, dialect: Dialect): Statement | null {
  const all = splitStatements(sql, dialect);
  if (all.length === 0) return null;
  for (const s of all) {
    if (cursor >= s.start && cursor <= s.end) return s;
  }
  let best: Statement | null = null;
  for (const s of all) {
    if (s.end <= cursor) best = s;
  }
  return best ?? all[0] ?? null;
}

/** Colour a script: every character belongs to exactly one token. */
export function tokenize(sql: string, dialect: Dialect): Token[] {
  const out: Token[] = [];
  let i = 0;
  const push = (kind: TokenKind, end: number): void => {
    out.push({ kind, text: sql.slice(i, end) });
    i = end;
  };
  while (i < sql.length) {
    const c = sql.charAt(i);
    const comment = skipComment(sql, i, dialect);
    if (comment >= 0) {
      push("comment", comment);
    } else if (/\s/.test(c)) {
      let j = i + 1;
      while (j < sql.length && /\s/.test(sql.charAt(j))) j += 1;
      push("space", j);
    } else if (c === "'") {
      push("string", skipQuoted(sql, i, dialect));
    } else if (c === '"' || (c === "`" && dialect === "mysql")) {
      push("quoted", skipQuoted(sql, i, dialect));
    } else if (c === "$" && dialect === "postgres" && dollarTag(sql, i)) {
      const tag = dollarTag(sql, i) as string;
      const close = sql.indexOf(tag, i + tag.length);
      push("string", close < 0 ? sql.length : close + tag.length);
    } else if ((c === "$" && /[0-9]/.test(sql.charAt(i + 1))) || c === "?") {
      let j = i + 1;
      while (j < sql.length && /[0-9]/.test(sql.charAt(j))) j += 1;
      push("param", j);
    } else if (/[0-9]/.test(c) || (c === "." && /[0-9]/.test(sql.charAt(i + 1)))) {
      const match = /^(?:0x[0-9a-fA-F]+|\d*\.?\d+(?:[eE][+-]?\d+)?)/.exec(sql.slice(i));
      push("number", i + (match ? match[0].length : 1));
    } else if (/[A-Za-z_\u0080-\uffff]/.test(c)) {
      let j = i + 1;
      while (j < sql.length && /[A-Za-z0-9_$\u0080-\uffff]/.test(sql.charAt(j))) j += 1;
      const word = sql.slice(i, j);
      push(KEYWORDS.has(word.toUpperCase()) ? "keyword" : "ident", j);
    } else {
      push("op", i + 1);
    }
  }
  return out;
}

// --- Completion -------------------------------------------------------------

export interface MapColumn {
  name: string;
  dataType: string;
  nullable: boolean;
  primaryKey: boolean;
  /** All of it as its database writes it after the name (asked for with `definitions`). */
  definition?: string;
  /** PostgreSQL's and SQLite's default by itself (asked for with `definitions`). */
  defaultValue?: string;
}

export interface MapTable {
  schema: string;
  name: string;
  kind: string;
  columns: MapColumn[];
  /** The statements that make it, without its foreign keys except in SQLite (asked for with `definitions`). */
  create?: string;
}

export interface Suggestion {
  /** What goes in. */
  insert: string;
  /** What the list shows. */
  label: string;
  /** keyword, table, view, column, schema. */
  kind: string;
  detail: string;
}

export interface CompletionPlace {
  /** The word typed so far. */
  prefix: string;
  /** Where that word starts. */
  start: number;
  /** The name before a dot (`u` in `u.na`), when there is one. */
  qualifier: string;
}

/** The word being typed at `cursor`, and what is before its dot. */
export function completionPlace(sql: string, cursor: number): CompletionPlace {
  let start = cursor;
  while (start > 0 && /[A-Za-z0-9_$]/.test(sql.charAt(start - 1))) start -= 1;
  const prefix = sql.slice(start, cursor);
  let qualifier = "";
  if (sql.charAt(start - 1) === ".") {
    let q = start - 1;
    const end = q;
    if (sql.charAt(q - 1) === '"' || sql.charAt(q - 1) === "`") {
      const quote = sql.charAt(q - 1);
      const open = sql.lastIndexOf(quote, q - 2);
      qualifier = open >= 0 ? sql.slice(open + 1, q - 1) : "";
    } else {
      while (q > 0 && /[A-Za-z0-9_$]/.test(sql.charAt(q - 1))) q -= 1;
      qualifier = sql.slice(q, end);
    }
  }
  return { prefix, start, qualifier };
}

/** Table names and their aliases in a statement's FROM, JOIN, UPDATE and INTO. */
export function tableAliases(statement: string): Map<string, string> {
  const out = new Map<string, string>();
  const name = String.raw`(?:"[^"]+"|\x60[^\x60]+\x60|[A-Za-z_][A-Za-z0-9_$]*)`;
  const re = new RegExp(
    String.raw`\b(?:FROM|JOIN|UPDATE|INTO)\s+((?:${name}\s*\.\s*)?${name})(?:\s+(?:AS\s+)?(${name}))?`,
    "gi",
  );
  const bare = (s: string): string => s.replace(/^["\x60]|["\x60]$/g, "");
  const reserved = /^(WHERE|ON|USING|JOIN|LEFT|RIGHT|INNER|OUTER|FULL|CROSS|NATURAL|SET|VALUES|GROUP|ORDER|LIMIT|HAVING|UNION|SELECT|AS|WINDOW|RETURNING)$/i;
  for (const match of statement.matchAll(re)) {
    const parts = (match[1] ?? "").split(/\s*\.\s*/).map(bare);
    const table = parts[parts.length - 1] ?? "";
    if (!table) continue;
    out.set(table.toLowerCase(), table);
    const alias = match[2] ? bare(match[2]) : "";
    if (alias && !reserved.test(alias)) out.set(alias.toLowerCase(), table);
  }
  return out;
}

function rank(label: string, prefix: string): number {
  if (!prefix) return 1;
  const l = label.toLowerCase();
  const p = prefix.toLowerCase();
  if (l === p) return 0;
  if (l.startsWith(p)) return 1;
  if (l.includes(`_${p}`)) return 2;
  if (l.includes(p)) return 3;
  return -1;
}

function quoteIfNeeded(name: string, dialect: Dialect): string {
  if (/^[a-z_][a-z0-9_$]*$/.test(name) && !KEYWORDS.has(name.toUpperCase())) return name;
  if (dialect !== "postgres" && /^[A-Za-z_][A-Za-z0-9_$]*$/.test(name) && !KEYWORDS.has(name.toUpperCase())) return name;
  return dialect === "mysql" ? `\`${name.replace(/`/g, "``")}\`` : `"${name.replace(/"/g, '""')}"`;
}

/** What may come at `place`, best first (at most 60). */
export function suggest(
  tables: MapTable[],
  statement: string,
  place: CompletionPlace,
  dialect: Dialect,
): Suggestion[] {
  const found: Array<Suggestion & { score: number }> = [];
  const add = (s: Suggestion, boost = 0): void => {
    const r = rank(s.label, place.prefix);
    if (r >= 0) found.push({ ...s, score: r * 10 - boost });
  };
  const byName = (n: string): MapTable | undefined =>
    tables.find((t) => t.name.toLowerCase() === n.toLowerCase());

  if (place.qualifier) {
    const aliases = tableAliases(statement);
    const target = aliases.get(place.qualifier.toLowerCase()) ?? place.qualifier;
    const table = byName(target);
    if (table) {
      for (const c of table.columns) {
        add({ insert: quoteIfNeeded(c.name, dialect), label: c.name, kind: "column", detail: c.dataType });
      }
    } else {
      // A schema: its tables.
      for (const t of tables.filter((t) => t.schema.toLowerCase() === place.qualifier.toLowerCase())) {
        add({ insert: quoteIfNeeded(t.name, dialect), label: t.name, kind: t.kind, detail: t.schema });
      }
    }
  } else {
    const inUse = new Set([...tableAliases(statement).values()].map((n) => n.toLowerCase()));
    for (const t of tables) {
      for (const c of inUse.has(t.name.toLowerCase()) ? t.columns : []) {
        add({ insert: quoteIfNeeded(c.name, dialect), label: c.name, kind: "column", detail: `${t.name} · ${c.dataType}` }, 3);
      }
    }
    for (const t of tables) {
      add({ insert: quoteIfNeeded(t.name, dialect), label: t.name, kind: t.kind, detail: t.schema }, 1);
    }
    const schemas = new Set(tables.map((t) => t.schema));
    if (schemas.size > 1) {
      for (const s of schemas) add({ insert: quoteIfNeeded(s, dialect), label: s, kind: "schema", detail: "" });
    }
    if (place.prefix.length > 0) {
      for (const k of KEYWORDS) add({ insert: k, label: k, kind: "keyword", detail: "" }, -1);
    }
  }
  const seen = new Set<string>();
  return found
    .sort((a, b) => a.score - b.score || a.label.length - b.label.length || a.label.localeCompare(b.label))
    .filter((s) => {
      const key = `${s.kind}:${s.label}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, 60)
    .map(({ score: _score, ...s }) => s);
}

/** Does this statement change data or structure (to ask first on production)? */
export function changesData(statement: string, dialect: Dialect): boolean {
  const text = stripComments(statement, dialect).trim();
  const first = text.split(/\s+/)[0]?.toUpperCase() ?? "";
  const reads = ["SELECT", "WITH", "SHOW", "EXPLAIN", "DESCRIBE", "DESC", "PRAGMA", "TABLE", "VALUES"];
  if (!reads.includes(first)) return true;
  // WITH … INSERT / UPDATE / DELETE writes too.
  return first === "WITH" && /\b(INSERT|UPDATE|DELETE|MERGE)\b/i.test(text.replace(/'(?:[^']|'')*'/g, "''"));
}

/** Where a mistake is in the text that ran, as far as the database says. */
export interface ErrorSpot {
  /** What was said, without the place. */
  message: string;
  at: number;
  length: number;
}

/**
 * PostgreSQL names the character ("Line 3, column 8" under its message),
 * MySQL the line and the text from the mistake on, SQLite the word.
 */
export function errorSpot(message: string, sql: string): ErrorSpot | null {
  const lineStart = (line: number): number => {
    let at = 0;
    for (let i = 1; i < line; i++) {
      const next = sql.indexOf("\n", at);
      if (next < 0) return -1;
      at = next + 1;
    }
    return at;
  };
  const wordAt = (at: number): number => /^(?:[\w$]+|"[^"]*"|`[^`]*`|\S)/.exec(sql.slice(at))?.[0].length ?? 0;
  const place = /\n?Line (\d+), column (\d+)$/.exec(message);
  if (place) {
    const start = lineStart(Number(place[1]));
    if (start < 0) return null;
    // Columns are characters; an emoji is two of the text's units.
    const at = start + [...sql.slice(start)].slice(0, Number(place[2]) - 1).join("").length;
    return { message: message.slice(0, place.index), at: Math.min(at, sql.length), length: wordAt(at) };
  }
  const mysql = /near '([\s\S]*?)' at line (\d+)/.exec(message);
  if (mysql) {
    const start = lineStart(Number(mysql[2]));
    if (start < 0) return null;
    const found = mysql[1] ? sql.indexOf(mysql[1], start) : -1;
    const at = found >= 0 ? found : start;
    return { message, at, length: wordAt(at) };
  }
  const word = /^near "([\s\S]+?)": syntax error/.exec(message)?.[1] ?? /^no such (?:column|table|function): (?:\w+\.)?([\w$]+)/.exec(message)?.[1];
  if (word) {
    const plain = word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const found = new RegExp(`(?<![\\w$])${plain}(?![\\w$])`, "i").exec(sql);
    if (found) return { message, at: found.index, length: word.length };
  }
  return null;
}
