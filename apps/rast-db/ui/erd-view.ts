// The ER diagram tab: a database's tables and the foreign keys between them.
// Drag the background to move around, the wheel (or the buttons) to zoom,
// a table's title to move it; a double-click opens the table.

import type { AppContext } from "../../core/app";
import { h } from "../../core/dom";
import type { Connection, DbApi, SchemaMap } from "./api";
import { downloadText, errorText } from "./common";
import { columnY, HEAD, layoutErd, ROW, type ErdLayout, type ErdNode } from "./erd";

const SVG = "http://www.w3.org/2000/svg";

function svg<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number> = {}, ...children: Array<Node | string>): SVGElementTagNameMap[K] {
  const el = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  for (const c of children) el.append(c);
  return el;
}

/** A primary key's name, with its meaning on hover. */
function keyText(name: string, title: string): DocumentFragment {
  const f = document.createDocumentFragment();
  f.append(name, svg("title", {}, title));
  return f;
}

export interface ErdViewOptions {
  ctx: AppContext;
  api: DbApi;
  conn: Connection;
  database: string;
  onOpenTable: (schema: string, table: string, kind: string) => void;
}

export function erdView(o: ErdViewOptions): { el: HTMLElement; refresh: () => Promise<void> } {
  const { api, conn } = o;
  let map: SchemaMap | null = null;
  let layout: ErdLayout | null = null;
  let schema = "";
  let scale = 1;
  let panX = 0;
  let panY = 0;

  const schemaSelect = h("select", { class: "input", ariaLabel: "Schema" });
  schemaSelect.addEventListener("change", () => {
    schema = schemaSelect.value;
    draw();
    fit();
  });
  const zoomOut = h("button", { class: "btn btn-sm", type: "button", ariaLabel: "Zoom out", onClick: () => zoom(1 / 1.2) }, "−");
  const zoomIn = h("button", { class: "btn btn-sm", type: "button", ariaLabel: "Zoom in", onClick: () => zoom(1.2) }, "+");
  const fitButton = h("button", { class: "btn btn-sm", type: "button", onClick: () => fit() }, "Fit");
  const saveButton = h("button", { class: "btn btn-sm", type: "button", onClick: () => save() }, "Save SVG");
  const info = h("span", { class: "rdb-muted" });
  const toolbar = h("div", { class: "rdb-toolbar" }, ...(conn.engine === "postgres" ? [schemaSelect] : []), info, h("span", { class: "rdb-grow" }), zoomOut, zoomIn, fitButton, saveButton);
  const canvas = svg("svg", { class: "rdb-erd-svg" });
  const world = svg("g");
  canvas.append(world);
  const holder = h("div", { class: "rdb-erd" }, canvas as unknown as HTMLElement);
  const el = h("div", { class: "rdb-pane rdb-erd-view" }, toolbar, holder);

  const apply = (): void => world.setAttribute("transform", `translate(${panX} ${panY}) scale(${scale})`);
  const zoom = (factor: number, cx = holder.clientWidth / 2, cy = holder.clientHeight / 2): void => {
    const next = Math.min(3, Math.max(0.15, scale * factor));
    panX = cx - ((cx - panX) * next) / scale;
    panY = cy - ((cy - panY) * next) / scale;
    scale = next;
    apply();
  };
  const fit = (): void => {
    if (!layout) return;
    const w = holder.clientWidth || 800;
    const hgt = holder.clientHeight || 500;
    scale = Math.min(1.2, Math.max(0.15, Math.min(w / layout.width, hgt / layout.height)));
    panX = (w - layout.width * scale) / 2;
    panY = Math.max(0, (hgt - layout.height * scale) / 2);
    apply();
  };

  // Panning and moving tables.
  let drag: { x: number; y: number; node?: ErdNode; nx?: number; ny?: number } | null = null;
  canvas.addEventListener("pointerdown", (event) => {
    const target = (event.target as Element).closest("[data-node]");
    const node = target ? layout?.nodes.find((n) => n.key === target.getAttribute("data-node")) : undefined;
    const onTitle = (event.target as Element).closest(".rdb-erd-head");
    drag = node && onTitle ? { x: event.clientX, y: event.clientY, node, nx: node.x, ny: node.y } : { x: event.clientX, y: event.clientY };
    canvas.setPointerCapture(event.pointerId);
  });
  canvas.addEventListener("pointermove", (event) => {
    if (!drag) return;
    const dx = event.clientX - drag.x;
    const dy = event.clientY - drag.y;
    if (drag.node) {
      drag.node.x = (drag.nx ?? 0) + dx / scale;
      drag.node.y = (drag.ny ?? 0) + dy / scale;
      draw(false);
    } else {
      panX += dx;
      panY += dy;
      drag.x = event.clientX;
      drag.y = event.clientY;
      apply();
    }
  });
  canvas.addEventListener("pointerup", () => (drag = null));
  holder.addEventListener("wheel", (event) => {
    event.preventDefault();
    const rect = holder.getBoundingClientRect();
    zoom(event.deltaY < 0 ? 1.1 : 1 / 1.1, event.clientX - rect.left, event.clientY - rect.top);
  }, { passive: false });

  function edgePath(from: ErdNode, to: ErdNode, fromCol: string, toCol: string): string {
    const y1 = from.y + columnY(from, fromCol);
    const y2 = to.y + columnY(to, toCol);
    if (from === to) {
      const r = from.x + from.w;
      return `M ${r} ${y1} C ${r + 40} ${y1}, ${r + 40} ${y2}, ${r} ${y2}`;
    }
    const leftToRight = from.x + from.w / 2 > to.x + to.w / 2;
    const x1 = leftToRight ? from.x : from.x + from.w;
    const x2 = leftToRight ? to.x + to.w : to.x;
    const bend = Math.max(40, Math.abs(x1 - x2) / 2);
    const c1 = leftToRight ? x1 - bend : x1 + bend;
    const c2 = leftToRight ? x2 + bend : x2 - bend;
    return `M ${x1} ${y1} C ${c1} ${y1}, ${c2} ${y2}, ${x2} ${y2}`;
  }

  function draw(relayout = true): void {
    if (!map) return;
    if (relayout) {
      const tables = schema ? map.tables.filter((t) => t.schema === schema) : map.tables;
      const keys = schema ? map.foreignKeys.filter((k) => k.schema === schema) : map.foreignKeys;
      layout = layoutErd(tables, keys);
      info.textContent = `${tables.length} tables · ${keys.length} relations${map.truncated ? " (the first 20,000 columns)" : ""}`;
    }
    if (!layout) return;
    const nodes = new Map(layout.nodes.map((n) => [n.key, n]));
    const edges = layout.edges.map((e) => {
      const from = nodes.get(e.from);
      const to = nodes.get(e.to);
      if (!from || !to) return svg("g");
      const title = svg("title", {}, `${e.key.table}(${e.key.columns.join(", ")}) → ${e.key.refTable}(${e.key.refColumns.join(", ")})`);
      return svg("path", { class: "rdb-erd-edge", d: edgePath(from, to, e.key.columns[0] ?? "", e.key.refColumns[0] ?? ""), "marker-end": "url(#rdb-arrow)" }, title);
    });
    const boxes = layout.nodes.map((n) => {
      const g = svg("g", { "data-node": n.key, transform: `translate(${n.x} ${n.y})`, class: `rdb-erd-node${n.table.kind === "view" ? " rdb-erd-view-node" : ""}` });
      g.append(
        svg("rect", { class: "rdb-erd-box", width: n.w, height: n.h, rx: 6 }),
        svg("rect", { class: "rdb-erd-head", width: n.w, height: HEAD, rx: 6 }),
        svg("rect", { class: "rdb-erd-head", y: HEAD - 6, width: n.w, height: 6 }),
        svg("text", { class: "rdb-erd-title", x: 10, y: 20 }, n.table.name),
      );
      n.table.columns.slice(0, n.shown).forEach((c, i) => {
        const y = HEAD + i * ROW + 14;
        g.append(
          svg("text", { class: `rdb-erd-col${c.primaryKey ? " pk" : ""}`, x: 10, y }, c.primaryKey ? keyText(c.name, "primary key") : c.name),
          svg("text", { class: "rdb-erd-type", x: n.w - 8, y, "text-anchor": "end" }, c.dataType.length > 18 ? `${c.dataType.slice(0, 17)}…` : c.dataType),
        );
      });
      if (n.table.columns.length > n.shown) {
        g.append(svg("text", { class: "rdb-erd-type", x: 10, y: HEAD + n.shown * ROW + 14 }, `${n.table.columns.length - n.shown} more columns`));
      }
      g.addEventListener("dblclick", () => o.onOpenTable(n.table.schema, n.table.name, n.table.kind));
      return g;
    });
    const defs = svg("defs", {}, svg("marker", { id: "rdb-arrow", viewBox: "0 0 10 10", refX: 9, refY: 5, markerWidth: 7, markerHeight: 7, orient: "auto-start-reverse" }, svg("path", { d: "M 0 0 L 10 5 L 0 10 z", class: "rdb-erd-arrow" })));
    world.replaceChildren(defs, ...edges, ...boxes);
    apply();
  }

  function save(): void {
    if (!layout) return;
    const copy = world.cloneNode(true) as SVGGElement;
    copy.removeAttribute("transform");
    const style = `<style>.rdb-erd-box{fill:#fff;stroke:#94a3b8}.rdb-erd-head{fill:#e0e7ff}.rdb-erd-title{font:600 13px sans-serif}.rdb-erd-col{font:12px sans-serif}.rdb-erd-col.pk{font-weight:600;text-decoration:underline}.rdb-erd-type{font:11px monospace;fill:#64748b}.rdb-erd-edge{fill:none;stroke:#6366f1;stroke-width:1.4}.rdb-erd-arrow{fill:#6366f1}</style>`;
    const text = `<svg xmlns="${SVG}" width="${layout.width}" height="${layout.height}" viewBox="0 0 ${layout.width} ${layout.height}">${style}${copy.innerHTML}</svg>`;
    downloadText(`${o.database || "database"}-diagram.svg`, text, "image/svg+xml");
  }

  async function refresh(): Promise<void> {
    holder.classList.add("rdb-loading");
    try {
      map = await api.schemaMap(conn.id, o.database);
      const schemas = [...new Set(map.tables.map((t) => t.schema))].sort();
      if (conn.engine === "postgres") {
        if (!schema || !schemas.includes(schema)) schema = schemas.includes("public") ? "public" : (schemas[0] ?? "");
        schemaSelect.replaceChildren(...schemas.map((s) => h("option", { value: s }, s)));
        schemaSelect.value = schema;
      }
      draw();
      requestAnimationFrame(fit);
    } catch (error) {
      holder.replaceChildren(h("pre", { class: "rdb-error-box" }, errorText(error)));
    } finally {
      holder.classList.remove("rdb-loading");
    }
  }

  void refresh();
  return { el, refresh };
}
