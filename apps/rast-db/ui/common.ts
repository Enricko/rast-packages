// What every view of the window shares: the engines' names and types, cell
// text, a results grid, and small helpers.

import type { AppContext } from "../../core/app";
import { apiErrorMessage } from "../../core/api";
import { h } from "../../core/dom";
import { iconEl } from "../../core/icons";
import type { Connection, Engine } from "./api";

/** One of RAST's icons, hidden from screen readers (its button names it). */
export function icon(name: string, size = 14): HTMLElement {
  const el = iconEl(name, size);
  el.classList.add("rdb-icon");
  el.setAttribute("aria-hidden", "true");
  return el;
}

/** A chevron pointing right (turned by CSS for down, left and sort order). */
export function chevron(size = 12): HTMLElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.8");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  const path = document.createElementNS(ns, "path");
  path.setAttribute("d", "M6 3.5 10.5 8 6 12.5");
  svg.append(path);
  const span = h("span", { class: "rdb-icon rdb-chevron", ariaHidden: true });
  span.append(svg);
  return span;
}

/** A value shown right-aligned, as figures are. */
export function isFigure(value: unknown): boolean {
  return typeof value === "number" || typeof value === "bigint" || (typeof value === "string" && /^-?\d+(\.\d+)?$/.test(value) && value.length < 24);
}

/** A cell of a grid: NULL marked, long text cut (the whole of it on hover). */
export function cellContent(value: unknown): Node | string {
  if (value === null || value === undefined) return h("span", { class: "rdb-null" }, "NULL");
  const text = cellText(value);
  return text.length > 300 ? `${text.slice(0, 300)}…` : text;
}

export const ENGINES: Record<Engine, { label: string; short: string; port: number; user: string; database: string; types: string[] }> = {
  postgres: {
    label: "PostgreSQL",
    short: "PG",
    port: 5432,
    user: "postgres",
    database: "postgres",
    types: ["BIGINT", "INTEGER", "TEXT", "VARCHAR(255)", "BOOLEAN", "TIMESTAMPTZ", "DATE", "NUMERIC(12,2)", "JSONB", "UUID", "BYTEA"],
  },
  mysql: {
    label: "MySQL / MariaDB",
    short: "MySQL",
    port: 3306,
    user: "root",
    database: "",
    types: ["BIGINT", "INT", "VARCHAR(255)", "TEXT", "TINYINT(1)", "DATETIME", "TIMESTAMP", "DATE", "DECIMAL(12,2)", "JSON", "BLOB"],
  },
  sqlite: {
    label: "SQLite",
    short: "SQLite",
    port: 0,
    user: "",
    database: "main",
    types: ["INTEGER", "TEXT", "REAL", "NUMERIC", "BLOB"],
  },
};

export const KIND_LABELS: Record<string, string> = {
  "": "None",
  development: "Development",
  test: "Test",
  production: "Production",
};

export function errorText(error: unknown): string {
  return apiErrorMessage(error);
}

/** A cell's text in a grid. */
export function cellText(value: unknown): string {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "string") return value;
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

/** A cell for CSV (RFC 4180). */
export function csvCell(value: unknown): string {
  if (value === null || value === undefined) return "";
  const text = cellText(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function toCsv(columns: string[], rows: unknown[][]): string {
  return [columns.map(csvCell).join(","), ...rows.map((r) => r.map(csvCell).join(","))].join("\r\n") + "\r\n";
}

/** Tab-separated, as spreadsheets take a paste. */
export function toTsv(columns: string[], rows: unknown[][]): string {
  const clean = (v: unknown): string => (v === null || v === undefined ? "" : cellText(v).replace(/[\t\r\n]+/g, " "));
  return [columns.map(clean).join("\t"), ...rows.map((r) => r.map(clean).join("\t"))].join("\n");
}

/** The coloured dot of a connection's kind. */
export function kindDot(conn: Connection): HTMLElement {
  return h("span", { class: `rdb-dot rdb-kind-${conn.kind || "none"}`, title: KIND_LABELS[conn.kind] ?? "" });
}

export function engineBadge(engine: Engine): HTMLElement {
  return h("span", { class: `rdb-engine rdb-engine-${engine}` }, ENGINES[engine].short);
}

/** A read-only grid of a result; long results show their first rows. */
export function resultGrid(columns: string[], rows: unknown[][], options: { onCell?: (row: number, col: number, cell: HTMLElement) => void } = {}): HTMLElement {
  const head = h("tr", {}, h("th", { class: "rdb-rownum" }, ""), ...columns.map((c) => h("th", { title: c }, c)), h("th", { class: "rdb-fill", ariaHidden: true }));
  const body = h("tbody");
  rows.forEach((row, r) => {
    const tr = h("tr", {}, h("td", { class: "rdb-rownum" }, String(r + 1)));
    row.forEach((value, col) => {
      const text = cellText(value);
      const td = h("td", { class: isFigure(value) ? "num" : "", title: text.length > 60 ? text.slice(0, 2000) : "" }, cellContent(value));
      options.onCell?.(r, col, td);
      tr.append(td);
    });
    tr.append(h("td", { class: "rdb-fill", ariaHidden: true }));
    body.append(tr);
  });
  return h("div", { class: "rdb-grid-wrap" }, h("table", { class: "rdb-grid" }, h("thead", {}, head), body));
}

/** Download a text as a file through the browser. */
export function downloadText(name: string, text: string, type = "text/csv"): void {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = h("a", { href: url } as never);
  a.setAttribute("download", name);
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** Open a server URL as a download (export, backup). */
export function downloadUrl(url: string): void {
  const a = document.createElement("a");
  a.href = url;
  a.setAttribute("download", "");
  document.body.append(a);
  a.click();
  a.remove();
}

/** A busy flag on a button while `work` runs. */
export async function busy<T>(button: HTMLButtonElement | null, work: () => Promise<T>): Promise<T> {
  if (button) button.disabled = true;
  try {
    return await work();
  } finally {
    if (button) button.disabled = false;
  }
}

export function toastError(ctx: AppContext, error: unknown): void {
  ctx.toast.error(errorText(error));
}

/** A labelled form row. */
export function field(label: string, control: HTMLElement, hint?: string): HTMLElement {
  return h(
    "label",
    { class: "rdb-field" },
    h("span", { class: "rdb-field-label" }, label),
    control,
    ...(hint ? [h("span", { class: "rdb-field-hint" }, hint)] : []),
  );
}

export function input(attrs: { value?: string; placeholder?: string; type?: string; autocomplete?: string } = {}): HTMLInputElement {
  return h("input", { class: "input", type: attrs.type ?? "text", value: attrs.value ?? "", placeholder: attrs.placeholder ?? "", autocomplete: attrs.autocomplete ?? "off", spellcheck: false });
}

export function select(options: Array<[string, string]>, value: string): HTMLSelectElement {
  const el = h("select", { class: "input" }, ...options.map(([v, label]) => h("option", { value: v }, label)));
  el.value = value;
  return el;
}

export function textarea(value: string, placeholder: string, rows = 4): HTMLTextAreaElement {
  const el = h("textarea", { class: "input rdb-pem", placeholder, rows, spellcheck: false });
  el.value = value;
  return el;
}

/** A tab strip inside a dialog or view: buttons that show one pane each. */
export function tabStrip(tabs: Array<{ id: string; label: string; pane: HTMLElement }>, onChange?: (id: string) => void): { el: HTMLElement; show: (id: string) => void } {
  const buttons = new Map<string, HTMLButtonElement>();
  const strip = h("div", { class: "rdb-strip", role: "tablist" });
  const show = (id: string): void => {
    for (const t of tabs) {
      t.pane.hidden = t.id !== id;
      const b = buttons.get(t.id);
      b?.classList.toggle("active", t.id === id);
      b?.setAttribute("aria-selected", String(t.id === id));
    }
    onChange?.(id);
  };
  for (const t of tabs) {
    const b = h("button", { class: "rdb-strip-tab", type: "button", role: "tab", onClick: () => show(t.id) }, t.label);
    buttons.set(t.id, b);
    strip.append(b);
  }
  const first = tabs[0];
  if (first) show(first.id);
  return { el: strip, show };
}
