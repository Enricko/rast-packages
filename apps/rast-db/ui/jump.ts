// "Go to a table": what the jump list holds and how typed text finds it.
// Kept apart from the window so the ranking is tested on its own.

import type { Engine } from "./api";

export interface JumpEntry {
  place: "mine" | "shared" | "server";
  kind: "table" | "database" | "connection";
  name: string;
  /** "database · connection" for a table, the connection for a database. */
  path: string;
  connId: string;
  database: string;
  schema: string;
  tableKind: string;
  rows: number | null;
  engine: Engine;
}

/**
 * How well `name` answers `query`, highest first; 0 when it does not.
 * The name as typed, then its start, a word's start, anywhere, and last the
 * typed letters in order ("cst" finds "customers").
 */
export function jumpScore(name: string, query: string): number {
  const n = name.toLowerCase();
  const q = query.toLowerCase();
  if (!q) return 1;
  if (n === q) return 100;
  if (n.startsWith(q)) return 80 - Math.min(20, n.length - q.length);
  const at = n.indexOf(q);
  if (at > 0) {
    const before = n[at - 1] ?? "";
    return (/[^a-z0-9]/.test(before) ? 60 : 40) - Math.min(20, n.length - q.length);
  }
  let from = 0;
  for (const ch of q) {
    const next = n.indexOf(ch, from);
    if (next < 0) return 0;
    from = next + 1;
  }
  return 10 - Math.min(9, n.length - q.length);
}

/**
 * The entries `query` finds, best first, at most `limit`. Tables come before
 * databases and connections of the same score; "db.table" or "db table"
 * narrows to one database.
 */
export function jumpMatches(entries: JumpEntry[], query: string, limit: number): JumpEntry[] {
  const q = query.trim();
  let table = q;
  let database = "";
  const split = q.match(/^([^\s.]+)[\s.]+(\S+)$/);
  if (split) {
    database = split[1] ?? "";
    table = split[2] ?? "";
  }
  const order = { table: 0, database: 1, connection: 2 };
  const scored: Array<[number, JumpEntry]> = [];
  for (const e of entries) {
    let score = jumpScore(e.name, q);
    if (split && e.kind === "table") {
      const inDb = jumpScore(e.database, database);
      const named = jumpScore(e.name, table);
      if (inDb > 0 && named > 0) score = Math.max(score, named + inDb / 10);
    }
    if (score > 0) scored.push([score, e]);
  }
  scored.sort((a, b) => b[0] - a[0] || order[a[1].kind] - order[b[1].kind] || a[1].name.localeCompare(b[1].name));
  return scored.slice(0, limit).map(([, e]) => e);
}
