// The ER diagram's layout: tables as boxes in columns, a table to the right
// of the tables it refers to, and a curve for each foreign key from its
// column to the referenced column. Pure; the window draws it as SVG.

import type { MapTable } from "./sqltext";

export interface ForeignKey {
  name: string;
  schema: string;
  table: string;
  columns: string[];
  refSchema: string;
  refTable: string;
  refColumns: string[];
}

export interface ErdNode {
  key: string;
  table: MapTable;
  x: number;
  y: number;
  w: number;
  h: number;
  /** Columns drawn (the rest are "n more"). */
  shown: number;
}

export interface ErdEdge {
  key: ForeignKey;
  from: string;
  to: string;
  /** SVG path data. */
  path: string;
}

export interface ErdLayout {
  nodes: ErdNode[];
  edges: ErdEdge[];
  width: number;
  height: number;
}

export const HEAD = 30;
export const ROW = 20;
const MAX_ROWS = 14;
const GAP_X = 90;
const GAP_Y = 36;
const MARGIN = 24;
const MAX_COLUMN_HEIGHT = 1800;

export const tableKey = (schema: string, name: string): string => `${schema}.${name}`;

function size(table: MapTable): { w: number; h: number; shown: number } {
  const shown = Math.min(table.columns.length, MAX_ROWS);
  const more = table.columns.length > shown ? 1 : 0;
  const longest = Math.max(
    table.name.length + 2,
    ...table.columns.slice(0, shown).map((c) => c.name.length + Math.min(c.dataType.length, 18) + 4),
  );
  return { w: Math.min(340, Math.max(170, longest * 7 + 28)), h: HEAD + (shown + more) * ROW + 8, shown };
}

/** Where a column's row is, from the box's top. */
export function columnY(node: ErdNode, column: string): number {
  const index = node.table.columns.findIndex((c) => c.name === column);
  if (index < 0 || index >= node.shown) return HEAD / 2;
  return HEAD + index * ROW + ROW / 2;
}

export function layoutErd(tables: MapTable[], keys: ForeignKey[]): ErdLayout {
  const byKey = new Map(tables.map((t) => [tableKey(t.schema, t.name), t]));
  const refs = new Map<string, Set<string>>();
  const linked = new Set<string>();
  for (const k of keys) {
    const from = tableKey(k.schema, k.table);
    const to = tableKey(k.refSchema, k.refTable);
    if (!byKey.has(from) || !byKey.has(to)) continue;
    linked.add(from);
    linked.add(to);
    if (from === to) continue;
    if (!refs.has(from)) refs.set(from, new Set());
    refs.get(from)?.add(to);
  }

  // Depth: how far a table is from tables that refer to nothing.
  const depth = new Map<string, number>();
  const visiting = new Set<string>();
  const depthOf = (key: string): number => {
    const known = depth.get(key);
    if (known !== undefined) return known;
    if (visiting.has(key)) return 0;
    visiting.add(key);
    let d = 0;
    for (const to of refs.get(key) ?? []) d = Math.max(d, depthOf(to) + 1);
    visiting.delete(key);
    depth.set(key, d);
    return d;
  };

  const layers: string[][] = [];
  for (const key of [...byKey.keys()].filter((k) => linked.has(k)).sort()) {
    const d = depthOf(key);
    (layers[d] ??= []).push(key);
  }
  // Tables without keys go last, in columns of their own.
  const loose = [...byKey.keys()].filter((k) => !linked.has(k)).sort();

  const nodes = new Map<string, ErdNode>();
  let x = MARGIN;
  let height = 0;
  const placeColumn = (keysInColumn: string[]): void => {
    let y = MARGIN;
    let width = 0;
    for (const key of keysInColumn) {
      const table = byKey.get(key) as MapTable;
      const s = size(table);
      if (y > MARGIN && y + s.h > MAX_COLUMN_HEIGHT) {
        x += width + GAP_X;
        y = MARGIN;
        width = 0;
      }
      nodes.set(key, { key, table, x, y, w: s.w, h: s.h, shown: s.shown });
      y += s.h + GAP_Y;
      width = Math.max(width, s.w);
      height = Math.max(height, y);
    }
    x += width + GAP_X;
  };
  for (const layer of layers) {
    if (!layer) continue;
    // Tables referred to by many come first, so lines stay short.
    const weight = (k: string): number => keys.filter((f) => tableKey(f.refSchema, f.refTable) === k).length;
    placeColumn([...layer].sort((a, b) => weight(b) - weight(a) || a.localeCompare(b)));
  }
  if (loose.length) placeColumn(loose);

  const edges: ErdEdge[] = [];
  for (const k of keys) {
    const from = nodes.get(tableKey(k.schema, k.table));
    const to = nodes.get(tableKey(k.refSchema, k.refTable));
    if (!from || !to) continue;
    const y1 = from.y + columnY(from, k.columns[0] ?? "");
    const y2 = to.y + columnY(to, k.refColumns[0] ?? "");
    let path: string;
    if (from === to) {
      const right = from.x + from.w;
      path = `M ${right} ${y1} C ${right + 40} ${y1}, ${right + 40} ${y2}, ${right} ${y2}`;
    } else if (from.x > to.x + to.w) {
      const x1 = from.x;
      const x2 = to.x + to.w;
      const bend = Math.max(30, (x1 - x2) / 2);
      path = `M ${x1} ${y1} C ${x1 - bend} ${y1}, ${x2 + bend} ${y2}, ${x2} ${y2}`;
    } else {
      // Same column (a cycle): around the right side.
      const x1 = from.x + from.w;
      const x2 = to.x + to.w;
      const out = Math.max(x1, x2) + 40;
      path = `M ${x1} ${y1} C ${out} ${y1}, ${out} ${y2}, ${x2} ${y2}`;
    }
    edges.push({ key: k, from: from.key, to: to.key, path });
  }
  return {
    nodes: [...nodes.values()],
    edges,
    width: Math.max(x - GAP_X + MARGIN, 200),
    height: Math.max(height + MARGIN, 120),
  };
}
