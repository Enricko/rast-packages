// Interactive ER diagram tab:
// * Pan background, scroll-wheel zoom, drag any table header (positions saved)
// * Search & center tables, click to highlight direct relationships & cardinality (1:N)
// * Compact (PK/FK) vs Full columns, Linked-only filter, interactive minimap
// * Export as Theme SVG, Light SVG, or 2× HiDPI PNG
// * Right-click table for Open, Open in Split Pane, or Build Query

import type { AppContext } from "../../core/app";
import { h } from "../../core/dom";
import { contextMenu } from "../../core/ui";
import type { Connection, DbApi, SchemaMap } from "./api";
import { downloadText, errorText, icon } from "./common";
import { columnY, HEAD, layoutErd, relatedNeighborhood, ROW, type ErdLayout, type ErdNode } from "./erd";

const SVG = "http://www.w3.org/2000/svg";

function svg<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | number> = {},
  ...children: Array<Node | string>
): SVGElementTagNameMap[K] {
  const el = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  for (const c of children) el.append(c);
  return el;
}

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
  onOpenTableSplit?: (schema: string, table: string, kind: string) => void;
  onBuildQuery?: (schema: string, table: string) => void;
}

type SavedPositions = Record<string, { x: number; y: number }>;

export function erdView(o: ErdViewOptions): { el: HTMLElement; refresh: () => Promise<void> } {
  const { ctx, api, conn } = o;
  let map: SchemaMap | null = null;
  let layout: ErdLayout | null = null;
  let schema = "";
  let scale = 1;
  let panX = 0;
  let panY = 0;
  let compact = false;
  let linkedOnly = false;
  let showMinimap = true;
  let selectedKey: string | null = null;
  let searchQuery = "";

  const posKey = (): string => `rast.dbstudio.erd.pos.v1:${conn.id}:${o.database}:${schema || "*"}`;
  const loadPositions = (): SavedPositions => {
    try {
      const raw = window.localStorage.getItem(posKey());
      if (!raw) return {};
      const parsed = JSON.parse(raw) as SavedPositions | null;
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      return {};
    }
  };
  const savePositions = (): void => {
    if (!layout) return;
    try {
      const out: SavedPositions = {};
      for (const n of layout.nodes) out[n.key] = { x: Math.round(n.x), y: Math.round(n.y) };
      window.localStorage.setItem(posKey(), JSON.stringify(out));
    } catch {
      // ignore quota errors
    }
  };
  const clearPositions = (): void => {
    try {
      window.localStorage.removeItem(posKey());
    } catch {
      // ignore
    }
  };

  const schemaSelect = h("select", { class: "input", ariaLabel: "Schema" });
  schemaSelect.addEventListener("change", () => {
    schema = schemaSelect.value;
    selectedKey = null;
    draw(true);
    fit();
  });

  const searchInput = h("input", {
    class: "input rdb-erd-search",
    type: "search",
    placeholder: "Find table…",
    ariaLabel: "Find table in diagram",
  });
  searchInput.addEventListener("input", () => {
    searchQuery = searchInput.value.trim().toLowerCase();
    draw(false);
  });
  searchInput.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter" && layout && searchQuery) {
      const hit = layout.nodes.find((n) => n.table.name.toLowerCase().includes(searchQuery));
      if (hit) {
        selectedKey = hit.key;
        centerOn(hit);
        draw(false);
      }
    } else if (ev.key === "Escape") {
      searchInput.value = "";
      searchQuery = "";
      draw(false);
    }
  });

  const compactBtn = h(
    "button",
    {
      class: "btn btn-sm btn-ghost",
      type: "button",
      title: "Show only PK and FK columns",
      onClick: () => {
        compact = !compact;
        compactBtn.classList.toggle("is-on", compact);
        draw(true);
      },
    },
    "Compact",
  );
  const linkedBtn = h(
    "button",
    {
      class: "btn btn-sm btn-ghost",
      type: "button",
      title: "Show only tables connected by foreign keys",
      onClick: () => {
        linkedOnly = !linkedOnly;
        linkedBtn.classList.toggle("is-on", linkedOnly);
        draw(true);
        fit();
      },
    },
    "Linked only",
  );
  const minimapBtn = h(
    "button",
    {
      class: "btn btn-sm btn-ghost is-on",
      type: "button",
      title: "Toggle minimap",
      onClick: () => {
        showMinimap = !showMinimap;
        minimapBtn.classList.toggle("is-on", showMinimap);
        renderMinimap();
      },
    },
    "Map",
  );
  const resetBtn = h(
    "button",
    {
      class: "btn btn-sm btn-ghost",
      type: "button",
      title: "Reset auto-layout and clear dragged positions",
      onClick: () => {
        clearPositions();
        selectedKey = null;
        draw(true, false);
        fit();
      },
    },
    icon("refresh", 12),
    "Arrange",
  );

  const zoomOut = h("button", { class: "btn btn-sm", type: "button", ariaLabel: "Zoom out", onClick: () => zoom(1 / 1.2) }, "−");
  const zoomLabel = h(
    "button",
    {
      class: "btn btn-sm btn-ghost rdb-erd-zoom-pct",
      type: "button",
      title: "Reset zoom to 100%",
      onClick: () => {
        scale = 1;
        apply();
      },
    },
    "100%",
  );
  const zoomIn = h("button", { class: "btn btn-sm", type: "button", ariaLabel: "Zoom in", onClick: () => zoom(1.2) }, "+");
  const fitButton = h("button", { class: "btn btn-sm", type: "button", onClick: () => fit() }, "Fit");
  const exportBtn = h(
    "button",
    {
      class: "btn btn-sm",
      type: "button",
      onClick: (ev) => {
        const rect = (ev.currentTarget as HTMLElement).getBoundingClientRect();
        contextMenu(rect.left, rect.bottom + 4, [
          { label: "Export SVG (current theme)", onClick: () => saveSvg("theme") },
          { label: "Export SVG (light / print)", onClick: () => saveSvg("light") },
          { label: "Export PNG (2× HiDPI)", onClick: () => void savePng("theme") },
          { label: "Export PNG (light / print)", onClick: () => void savePng("light") },
        ]);
      },
    },
    icon("download", 12),
    "Export",
  );

  const info = h("span", { class: "rdb-muted" });
  const toolbar = h(
    "div",
    { class: "rdb-toolbar" },
    ...(conn.engine === "postgres" ? [schemaSelect] : []),
    searchInput,
    compactBtn,
    linkedBtn,
    minimapBtn,
    resetBtn,
    info,
    h("span", { class: "rdb-grow" }),
    zoomOut,
    zoomLabel,
    zoomIn,
    fitButton,
    exportBtn,
  );

  const canvas = svg("svg", { class: "rdb-erd-svg" });
  const world = svg("g");
  canvas.append(world);
  const minimapSvg = svg("svg", { class: "rdb-erd-minimap-svg" });
  const minimapBox = h("div", { class: "rdb-erd-minimap", hidden: true }, minimapSvg as unknown as HTMLElement);
  const holder = h("div", { class: "rdb-erd" }, canvas as unknown as HTMLElement, minimapBox);
  const el = h("div", { class: "rdb-pane rdb-erd-view" }, toolbar, holder);

  function bounds(): { minX: number; minY: number; maxX: number; maxY: number; w: number; h: number } {
    if (!layout || layout.nodes.length === 0) return { minX: 0, minY: 0, maxX: 400, maxY: 300, w: 400, h: 300 };
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const n of layout.nodes) {
      minX = Math.min(minX, n.x - 24);
      minY = Math.min(minY, n.y - 24);
      maxX = Math.max(maxX, n.x + n.w + 24);
      maxY = Math.max(maxY, n.y + n.h + 24);
    }
    return { minX, minY, maxX, maxY, w: Math.max(200, maxX - minX), h: Math.max(120, maxY - minY) };
  }

  const apply = (): void => {
    world.setAttribute("transform", `translate(${panX} ${panY}) scale(${scale})`);
    zoomLabel.textContent = `${Math.round(scale * 100)}%`;
    renderMinimap();
  };

  const zoom = (factor: number, cx = holder.clientWidth / 2, cy = holder.clientHeight / 2): void => {
    const next = Math.min(3, Math.max(0.15, scale * factor));
    panX = cx - ((cx - panX) * next) / scale;
    panY = cy - ((cy - panY) * next) / scale;
    scale = next;
    apply();
  };

  const centerOn = (node: ErdNode): void => {
    const w = holder.clientWidth || 800;
    const hgt = holder.clientHeight || 500;
    scale = Math.max(scale, 0.9);
    panX = w / 2 - (node.x + node.w / 2) * scale;
    panY = hgt / 2 - (node.y + node.h / 2) * scale;
    apply();
  };

  const fit = (): void => {
    if (!layout) return;
    const b = bounds();
    const w = holder.clientWidth || 800;
    const hgt = holder.clientHeight || 500;
    scale = Math.min(1.15, Math.max(0.15, Math.min(w / b.w, hgt / b.h)));
    panX = (w - b.w * scale) / 2 - b.minX * scale;
    panY = Math.max(8, (hgt - b.h * scale) / 2) - b.minY * scale;
    apply();
  };

  function renderMinimap(): void {
    if (!showMinimap || !layout || layout.nodes.length === 0) {
      minimapBox.hidden = true;
      return;
    }
    minimapBox.hidden = false;
    const b = bounds();
    const mw = 184;
    const mh = 116;
    const s = Math.min((mw - 8) / b.w, (mh - 8) / b.h);
    const ox = (mw - b.w * s) / 2 - b.minX * s;
    const oy = (mh - b.h * s) / 2 - b.minY * s;

    minimapSvg.setAttribute("viewBox", `0 0 ${mw} ${mh}`);
    const rects = layout.nodes.map((n) =>
      svg("rect", {
        class: `rdb-erd-mini-node${n.key === selectedKey ? " is-selected" : ""}`,
        x: (n.x * s + ox).toFixed(1),
        y: (n.y * s + oy).toFixed(1),
        width: Math.max(3, n.w * s).toFixed(1),
        height: Math.max(3, n.h * s).toFixed(1),
        rx: 1.5,
      }),
    );

    const vw = holder.clientWidth || 800;
    const vh = holder.clientHeight || 500;
    const vx = (-panX / scale) * s + ox;
    const vy = (-panY / scale) * s + oy;
    const vRect = svg("rect", {
      class: "rdb-erd-mini-view",
      x: vx.toFixed(1),
      y: vy.toFixed(1),
      width: Math.max(8, (vw / scale) * s).toFixed(1),
      height: Math.max(8, (vh / scale) * s).toFixed(1),
      rx: 2,
    });
    minimapSvg.replaceChildren(...rects, vRect);
  }

  // Click/drag on minimap to pan camera
  let miniDrag = false;
  const panFromMini = (ev: PointerEvent): void => {
    if (!layout) return;
    const b = bounds();
    const rect = minimapSvg.getBoundingClientRect();
    const mw = 184;
    const mh = 116;
    const s = Math.min((mw - 8) / b.w, (mh - 8) / b.h);
    const ox = (mw - b.w * s) / 2 - b.minX * s;
    const oy = (mh - b.h * s) / 2 - b.minY * s;
    const mx = ((ev.clientX - rect.left) / rect.width) * mw;
    const my = ((ev.clientY - rect.top) / rect.height) * mh;
    const worldX = (mx - ox) / s;
    const worldY = (my - oy) / s;
    panX = (holder.clientWidth || 800) / 2 - worldX * scale;
    panY = (holder.clientHeight || 500) / 2 - worldY * scale;
    apply();
  };
  minimapSvg.addEventListener("pointerdown", (ev) => {
    ev.stopPropagation();
    miniDrag = true;
    minimapSvg.setPointerCapture(ev.pointerId);
    panFromMini(ev);
  });
  minimapSvg.addEventListener("pointermove", (ev) => {
    if (miniDrag) panFromMini(ev);
  });
  minimapSvg.addEventListener("pointerup", () => {
    miniDrag = false;
  });

  // Panning, clicking, and dragging tables.
  let drag: { x: number; y: number; moved: boolean; node?: ErdNode; nx?: number; ny?: number } | null = null;
  canvas.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    const target = (event.target as Element).closest("[data-node]");
    const node = target ? layout?.nodes.find((n) => n.key === target.getAttribute("data-node")) : undefined;
    const onTitle = (event.target as Element).closest(".rdb-erd-head");
    drag =
      node && onTitle
        ? { x: event.clientX, y: event.clientY, moved: false, node, nx: node.x, ny: node.y }
        : { x: event.clientX, y: event.clientY, moved: false };
    canvas.setPointerCapture(event.pointerId);
  });
  canvas.addEventListener("pointermove", (event) => {
    if (!drag) return;
    const dx = event.clientX - drag.x;
    const dy = event.clientY - drag.y;
    if (Math.abs(dx) > 3 || Math.abs(dy) > 3) drag.moved = true;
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
  canvas.addEventListener("pointerup", (event) => {
    if (!drag) return;
    const wasMoved = drag.moved;
    const movedNode = drag.node;
    drag = null;
    if (movedNode && wasMoved) {
      savePositions();
      return;
    }
    if (!wasMoved) {
      const target = (event.target as Element).closest("[data-node]");
      const key = target?.getAttribute("data-node") ?? null;
      if (key !== selectedKey) {
        selectedKey = key;
        draw(false);
      }
    }
  });
  holder.addEventListener(
    "wheel",
    (event) => {
      event.preventDefault();
      const rect = holder.getBoundingClientRect();
      zoom(event.deltaY < 0 ? 1.1 : 1 / 1.1, event.clientX - rect.left, event.clientY - rect.top);
    },
    { passive: false },
  );

  function edgeGeometry(
    from: ErdNode,
    to: ErdNode,
    fromCol: string,
    toCol: string,
  ): { path: string; nX: number; nY: number; oneX: number; oneY: number } {
    const y1 = from.y + columnY(from, fromCol);
    const y2 = to.y + columnY(to, toCol);
    if (from === to) {
      const r = from.x + from.w;
      return {
        path: `M ${r} ${y1} C ${r + 44} ${y1}, ${r + 44} ${y2}, ${r} ${y2}`,
        nX: r + 10,
        nY: y1 - 6,
        oneX: r + 10,
        oneY: y2 + 12,
      };
    }
    const leftToRight = from.x + from.w / 2 > to.x + to.w / 2;
    const x1 = leftToRight ? from.x : from.x + from.w;
    const x2 = leftToRight ? to.x + to.w : to.x;
    const bend = Math.max(40, Math.abs(x1 - x2) / 2);
    const c1 = leftToRight ? x1 - bend : x1 + bend;
    const c2 = leftToRight ? x2 + bend : x2 - bend;
    return {
      path: `M ${x1} ${y1} C ${c1} ${y1}, ${c2} ${y2}, ${x2} ${y2}`,
      nX: leftToRight ? x1 - 12 : x1 + 12,
      nY: y1 - 6,
      oneX: leftToRight ? x2 + 12 : x2 - 12,
      oneY: y2 - 6,
    };
  }

  function draw(relayout = true, restoreSaved = true): void {
    if (!map) return;
    if (relayout) {
      const tables = schema ? map.tables.filter((t) => t.schema === schema) : map.tables;
      const keys = schema ? map.foreignKeys.filter((k) => k.schema === schema) : map.foreignKeys;
      layout = layoutErd(tables, keys, { compact, linkedOnly });
      if (restoreSaved) {
        const saved = loadPositions();
        for (const n of layout.nodes) {
          const p = saved[n.key];
          if (p && Number.isFinite(p.x) && Number.isFinite(p.y)) {
            n.x = p.x;
            n.y = p.y;
          }
        }
      }
      info.textContent = `${layout.nodes.length} tables · ${layout.edges.length} relations${map.truncated ? " (truncated)" : ""}`;
    }
    if (!layout) return;

    const hood = selectedKey ? relatedNeighborhood(layout, selectedKey) : null;
    const nodes = new Map(layout.nodes.map((n) => [n.key, n]));

    const edges = layout.edges.map((e, idx) => {
      const from = nodes.get(e.from);
      const to = nodes.get(e.to);
      if (!from || !to) return svg("g");
      const geom = edgeGeometry(from, to, e.key.columns[0] ?? "", e.key.refColumns[0] ?? "");
      const active = hood ? hood.edges.has(idx) : false;
      const dim = hood ? !active : false;
      const g = svg("g", { class: `rdb-erd-edge-group${active ? " is-active" : ""}${dim ? " is-dim" : ""}` });
      const title = svg("title", {}, `${e.key.table}(${e.key.columns.join(", ")}) → ${e.key.refTable}(${e.key.refColumns.join(", ")})`);
      g.append(
        svg("path", { class: "rdb-erd-edge", d: geom.path, "marker-end": active ? "url(#rdb-arrow-active)" : "url(#rdb-arrow)" }, title),
      );
      if (active || !hood) {
        g.append(
          svg("text", { class: "rdb-erd-card", x: geom.nX, y: geom.nY, "text-anchor": "middle" }, "N"),
          svg("text", { class: "rdb-erd-card", x: geom.oneX, y: geom.oneY, "text-anchor": "middle" }, "1"),
        );
      }
      return g;
    });

    const boxes = layout.nodes.map((n) => {
      const fkSet = new Set(n.fkColumns);
      const isSelected = n.key === selectedKey;
      const isSearchHit = Boolean(searchQuery && n.table.name.toLowerCase().includes(searchQuery));
      const isDim =
        (hood !== null && !hood.nodes.has(n.key)) ||
        (Boolean(searchQuery) && !isSearchHit);

      const g = svg("g", {
        "data-node": n.key,
        transform: `translate(${n.x} ${n.y})`,
        class: `rdb-erd-node${n.table.kind === "view" ? " rdb-erd-view-node" : ""}${isSelected ? " is-selected" : ""}${isSearchHit ? " is-match" : ""}${isDim ? " is-dim" : ""}`,
      });
      g.append(
        svg("rect", { class: "rdb-erd-box", width: n.w, height: n.h, rx: 6 }),
        svg("rect", { class: "rdb-erd-head", width: n.w, height: HEAD, rx: 6 }),
        svg("rect", { class: "rdb-erd-head", y: HEAD - 6, width: n.w, height: 6 }),
        svg("text", { class: "rdb-erd-title", x: 10, y: 20 }, n.table.name),
      );
      n.visibleColumns.forEach((c, i) => {
        const y = HEAD + i * ROW + 14;
        const isFk = fkSet.has(c.name);
        const badge = c.primaryKey ? "PK" : isFk ? "FK" : "";
        const label = badge ? `${badge} · ${c.name}` : c.name;
        const colTitle = c.primaryKey && isFk ? "Primary & foreign key" : c.primaryKey ? "Primary key" : isFk ? "Foreign key" : "";
        g.append(
          svg(
            "text",
            { class: `rdb-erd-col${c.primaryKey ? " pk" : ""}${isFk ? " fk" : ""}`, x: 10, y },
            colTitle ? keyText(label, colTitle) : label,
          ),
          svg(
            "text",
            { class: "rdb-erd-type", x: n.w - 8, y, "text-anchor": "end" },
            c.dataType.length > 16 ? `${c.dataType.slice(0, 15)}…` : c.dataType,
          ),
        );
      });
      if (n.table.columns.length > n.shown) {
        g.append(
          svg(
            "text",
            { class: "rdb-erd-type", x: 10, y: HEAD + n.shown * ROW + 14 },
            `+${n.table.columns.length - n.shown} more columns`,
          ),
        );
      }
      g.addEventListener("dblclick", () => o.onOpenTable(n.table.schema, n.table.name, n.table.kind));
      g.addEventListener("contextmenu", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        selectedKey = n.key;
        draw(false);
        contextMenu(ev.clientX, ev.clientY, [
          { label: `Open ${n.table.name}`, onClick: () => o.onOpenTable(n.table.schema, n.table.name, n.table.kind) },
          ...(o.onOpenTableSplit
            ? [{ label: "Open in split pane", onClick: () => o.onOpenTableSplit?.(n.table.schema, n.table.name, n.table.kind) }]
            : []),
          ...(o.onBuildQuery
            ? [{ label: "Build query from table…", onClick: () => o.onBuildQuery?.(n.table.schema, n.table.name) }]
            : []),
          "separator",
          {
            label: "Center on table",
            onClick: () => centerOn(n),
          },
          {
            label: "Copy table name",
            onClick: () => void navigator.clipboard?.writeText(n.table.name).then(() => ctx.toast.success("Copied")),
          },
        ]);
      });
      return g;
    });

    const defs = svg(
      "defs",
      {},
      svg(
        "marker",
        { id: "rdb-arrow", viewBox: "0 0 10 10", refX: 9, refY: 5, markerWidth: 7, markerHeight: 7, orient: "auto-start-reverse" },
        svg("path", { d: "M 0 0 L 10 5 L 0 10 z", class: "rdb-erd-arrow" }),
      ),
      svg(
        "marker",
        { id: "rdb-arrow-active", viewBox: "0 0 10 10", refX: 9, refY: 5, markerWidth: 8, markerHeight: 8, orient: "auto-start-reverse" },
        svg("path", { d: "M 0 0 L 10 5 L 0 10 z", class: "rdb-erd-arrow-active" }),
      ),
    );
    world.replaceChildren(defs, ...edges, ...boxes);
    apply();
  }

  function buildStandaloneSvg(theme: "theme" | "light"): { svgText: string; width: number; height: number } | null {
    if (!layout) return null;
    const b = bounds();
    const copy = world.cloneNode(true) as SVGGElement;
    copy.removeAttribute("transform");
    const isLight = theme === "light" || document.documentElement.getAttribute("data-theme") === "light";
    const bg = isLight ? "#f8fafc" : "#1b2027";
    const boxFill = isLight ? "#ffffff" : "#20262e";
    const boxStroke = isLight ? "#94a3b8" : "#3b4551";
    const headFill = isLight ? "#e0e7ff" : "#29323d";
    const titleFill = isLight ? "#0f172a" : "#e8edf3";
    const colFill = isLight ? "#1e293b" : "#d0d8e2";
    const typeFill = isLight ? "#64748b" : "#9aa8b6";
    const edgeColor = isLight ? "#4f46e5" : "#7cb3f4";

    const style = `<style>
      .rdb-erd-bg{fill:${bg}}
      .rdb-erd-box{fill:${boxFill};stroke:${boxStroke};stroke-width:1.2}
      .rdb-erd-head{fill:${headFill}}
      .rdb-erd-title{font:600 13px Inter,system-ui,sans-serif;fill:${titleFill}}
      .rdb-erd-col{font:12px Inter,system-ui,sans-serif;fill:${colFill}}
      .rdb-erd-col.pk{font-weight:600;fill:${edgeColor}}
      .rdb-erd-col.fk{font-style:italic}
      .rdb-erd-type{font:11px ui-monospace,monospace;fill:${typeFill}}
      .rdb-erd-edge{fill:none;stroke:${edgeColor};stroke-width:1.5;opacity:0.85}
      .rdb-erd-arrow,.rdb-erd-arrow-active{fill:${edgeColor}}
      .rdb-erd-card{font:600 10px Inter,system-ui,sans-serif;fill:${typeFill}}
      .is-dim{opacity:0.25}
    </style>`;
    const bgRect = `<rect class="rdb-erd-bg" x="${b.minX}" y="${b.minY}" width="${b.w}" height="${b.h}"/>`;
    const svgText = `<svg xmlns="${SVG}" width="${Math.ceil(b.w)}" height="${Math.ceil(b.h)}" viewBox="${b.minX} ${b.minY} ${b.w} ${b.h}">${style}${bgRect}${copy.innerHTML}</svg>`;
    return { svgText, width: Math.ceil(b.w), height: Math.ceil(b.h) };
  }

  function saveSvg(theme: "theme" | "light"): void {
    const out = buildStandaloneSvg(theme);
    if (!out) return;
    downloadText(`${o.database || "database"}-erd-${theme}.svg`, out.svgText, "image/svg+xml");
  }

  async function savePng(theme: "theme" | "light"): Promise<void> {
    const out = buildStandaloneSvg(theme);
    if (!out) return;
    const scaleFactor = Math.min(2, 4096 / Math.max(out.width, out.height, 1));
    const blob = new Blob([out.svgText], { type: "image/svg+xml;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    try {
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const i = new Image();
        i.onload = () => resolve(i);
        i.onerror = () => reject(new Error("Could not rasterize SVG"));
        i.src = url;
      });
      const c = document.createElement("canvas");
      c.width = Math.max(1, Math.round(out.width * scaleFactor));
      c.height = Math.max(1, Math.round(out.height * scaleFactor));
      const g = c.getContext("2d");
      if (!g) throw new Error("Canvas unavailable");
      g.scale(scaleFactor, scaleFactor);
      g.drawImage(img, 0, 0);
      const pngBlob = await new Promise<Blob | null>((resolve) => c.toBlob(resolve, "image/png"));
      if (!pngBlob) throw new Error("PNG export failed");
      const pngUrl = URL.createObjectURL(pngBlob);
      const a = document.createElement("a");
      a.href = pngUrl;
      a.download = `${o.database || "database"}-erd-${theme}.png`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(pngUrl), 5000);
    } catch (err) {
      ctx.toast.error(errorText(err));
    } finally {
      URL.revokeObjectURL(url);
    }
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
      draw(true);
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
