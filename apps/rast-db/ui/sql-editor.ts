// A Tabularis-style SQL editor tab: line-numbered syntax-highlighted SQL,
// schema-aware completion, one-click formatting, saved query bookmarks,
// resizable results pane, and Table / Chart / JSON result views.
//
// Ctrl+Enter runs the selection or the statement at the cursor;
// Ctrl+Shift+Enter (or Alt+X) runs the whole script; Ctrl+Shift+E explains;
// Ctrl+Shift+F formats SQL; Ctrl+Space lists names.

import type { AppContext } from "../../core/app";
import { h } from "../../core/dom";
import { formatCount } from "../../core/format";
import { confirmDialog, promptDialog } from "../../core/ui";
import type { Connection, DbApi, ResultSet, ScriptResult } from "./api";
import { cellText, downloadText, ENGINES, errorText, icon, resultGrid, toCsv, toTsv } from "./common";
import { changesData, completionPlace, errorSpot, type MapTable, splitStatements, statementAt, suggest, type Suggestion, tokenize } from "./sqltext";
import { toMarkdownTable } from "./table-sql";
import { detectChartSpec, formatSql } from "./workbench-utils";

/** Names of each (connection, database), kept a few minutes. */
const maps = new Map<string, { at: number; tables: Promise<MapTable[]> }>();
const MAP_TTL = 5 * 60_000;

export function forgetMaps(prefix: string): void {
  for (const key of maps.keys()) if (key.startsWith(prefix)) maps.delete(key);
}

function tablesFor(api: DbApi, conn: Connection, database: string): Promise<MapTable[]> {
  const key = `${conn.id}:${database}`;
  const known = maps.get(key);
  if (known && Date.now() - known.at < MAP_TTL) return known.tables;
  const tables = api.schemaMap(conn.id, database).then((m) => m.tables).catch(() => []);
  maps.set(key, { at: Date.now(), tables });
  return tables;
}

export interface SqlEditorOptions {
  ctx: AppContext;
  api: DbApi;
  conn: Connection;
  database: string;
  databases: () => Promise<string[]>;
  text: string;
  /** The script or its database changed (to keep it with the window). */
  onChange: (text: string, database: string) => void;
  /** Bookmark a query into Saved Queries. */
  onSaveQuery?: (name: string, sql: string, connId: string, database: string) => void;
}

export interface SqlEditor {
  el: HTMLElement;
  focus(): void;
  setText(text: string): void;
  run(mode: "statement" | "script"): Promise<void>;
}

function renderSvgChart(
  columns: string[],
  rows: unknown[][],
  labelCol: number,
  valueCol: number,
  kind: "bar" | "line",
): HTMLElement {
  const pts = rows.slice(0, 60).map((r, idx) => {
    const rawLabel = r[labelCol];
    const label = rawLabel === null || rawLabel === undefined ? `#${idx + 1}` : cellText(rawLabel);
    const rawVal = r[valueCol];
    const num = typeof rawVal === "number" ? rawVal : Number(rawVal);
    return { label, value: Number.isFinite(num) ? num : 0 };
  });
  const maxVal = Math.max(1, ...pts.map((p) => p.value));
  const minVal = Math.min(0, ...pts.map((p) => p.value));
  const span = Math.max(1e-6, maxVal - minVal);
  const w = Math.max(560, pts.length * 36);
  const height = 260;
  const padL = 56;
  const padR = 16;
  const padT = 18;
  const padB = 46;
  const plotW = w - padL - padR;
  const plotH = height - padT - padB;
  const yOf = (v: number): number => padT + plotH - ((v - minVal) / span) * plotH;
  const zeroY = yOf(0);

  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("class", "rdb-chart-svg");
  svg.setAttribute("viewBox", `0 0 ${w} ${height}`);
  svg.setAttribute("width", String(w));
  svg.setAttribute("height", String(height));

  // Horizontal grid lines (4 ticks)
  for (let t = 0; t <= 4; t += 1) {
    const val = minVal + (span * t) / 4;
    const y = yOf(val);
    const line = document.createElementNS(ns, "line");
    line.setAttribute("x1", String(padL));
    line.setAttribute("x2", String(w - padR));
    line.setAttribute("y1", String(y));
    line.setAttribute("y2", String(y));
    line.setAttribute("class", "rdb-chart-grid");
    svg.append(line);

    const lbl = document.createElementNS(ns, "text");
    lbl.setAttribute("x", String(padL - 8));
    lbl.setAttribute("y", String(y + 4));
    lbl.setAttribute("text-anchor", "end");
    lbl.setAttribute("class", "rdb-chart-axis");
    lbl.textContent = Number.isInteger(val) ? formatCount(val) : val.toFixed(1);
    svg.append(lbl);
  }

  const step = plotW / Math.max(1, pts.length);
  if (kind === "bar") {
    const barW = Math.max(6, Math.min(34, step * 0.68));
    pts.forEach((pt, idx) => {
      const cx = padL + idx * step + step / 2;
      const y = yOf(pt.value);
      const rect = document.createElementNS(ns, "rect");
      rect.setAttribute("x", String(cx - barW / 2));
      rect.setAttribute("y", String(Math.min(y, zeroY)));
      rect.setAttribute("width", String(barW));
      rect.setAttribute("height", String(Math.max(1, Math.abs(zeroY - y))));
      rect.setAttribute("rx", "3");
      rect.setAttribute("class", "rdb-chart-bar");
      const title = document.createElementNS(ns, "title");
      title.textContent = `${pt.label}: ${pt.value}`;
      rect.append(title);
      svg.append(rect);
    });
  } else {
    const d = pts
      .map((pt, idx) => {
        const cx = padL + idx * step + step / 2;
        const y = yOf(pt.value);
        return `${idx === 0 ? "M" : "L"}${cx.toFixed(1)},${y.toFixed(1)}`;
      })
      .join(" ");
    const path = document.createElementNS(ns, "path");
    path.setAttribute("d", d);
    path.setAttribute("class", "rdb-chart-line");
    svg.append(path);
    pts.forEach((pt, idx) => {
      const cx = padL + idx * step + step / 2;
      const y = yOf(pt.value);
      const dot = document.createElementNS(ns, "circle");
      dot.setAttribute("cx", String(cx));
      dot.setAttribute("cy", String(y));
      dot.setAttribute("r", "3.5");
      dot.setAttribute("class", "rdb-chart-dot");
      const title = document.createElementNS(ns, "title");
      title.textContent = `${pt.label}: ${pt.value}`;
      dot.append(title);
      svg.append(dot);
    });
  }

  // X labels (skip some when dense)
  const stride = Math.max(1, Math.ceil(pts.length / 16));
  pts.forEach((pt, idx) => {
    if (idx % stride !== 0) return;
    const cx = padL + idx * step + step / 2;
    const lbl = document.createElementNS(ns, "text");
    lbl.setAttribute("x", String(cx));
    lbl.setAttribute("y", String(height - 14));
    lbl.setAttribute("text-anchor", "middle");
    lbl.setAttribute("class", "rdb-chart-axis");
    lbl.textContent = pt.label.length > 12 ? `${pt.label.slice(0, 11)}…` : pt.label;
    svg.append(lbl);
  });

  const caption = h("div", { class: "rdb-muted rdb-chart-caption" }, `${columns[valueCol] ?? ""} by ${columns[labelCol] ?? ""}${rows.length > 60 ? " (first 60 rows)" : ""}`);
  return h("div", { class: "rdb-chart-wrap" }, caption, svg);
}

export function sqlEditor(options: SqlEditorOptions): SqlEditor {
  const { ctx, api, conn } = options;
  let database = options.database;
  const dialect = conn.engine;
  let running = false;
  let lastResultView: "table" | "chart" | "json" = "table";

  const gutter = h("div", { class: "rdb-gutter", ariaHidden: true }, "1");
  const code = h("textarea", { class: "rdb-code", spellcheck: false, ariaLabel: "SQL", placeholder: "-- Write SQL here · Ctrl+Enter to run · Ctrl+Space for autocomplete · Ctrl+Shift+F to format" });
  code.setAttribute("wrap", "off");
  code.value = options.text;
  const highlight = h("pre", { class: "rdb-hl", ariaHidden: true });
  const popup = h("div", { class: "rdb-complete", role: "listbox", hidden: true });
  const editorSurface = h("div", { class: "rdb-editor-surface" }, highlight, code, popup);
  const cursorStatus = h("div", { class: "rdb-editor-status" });
  const editor = h("div", { class: "rdb-editor" }, gutter, editorSurface);

  const dbSelect = h("select", { class: "input rdb-db-select", ariaLabel: "Database" });
  const runButton = h("button", { class: "btn btn-primary btn-sm", type: "button", title: "Run the selection or statement at cursor (Ctrl+Enter)", onClick: () => void run("statement") }, icon("play", 13), "Run");
  const scriptButton = h("button", { class: "btn btn-sm", type: "button", title: "Run the whole script (Ctrl+Shift+Enter)", onClick: () => void run("script") }, "Run all");
  const explainButton = h("button", { class: "btn btn-sm btn-ghost", type: "button", title: "Show query plan (Ctrl+Shift+E)", onClick: () => void explain() }, "Explain");
  const formatButton = h(
    "button",
    {
      class: "btn btn-sm btn-ghost",
      type: "button",
      title: "Format SQL (Ctrl+Shift+F)",
      onClick: () => formatCurrentSql(),
    },
    "Format",
  );
  const saveQueryButton = options.onSaveQuery
    ? h(
        "button",
        {
          class: "btn btn-sm btn-ghost",
          type: "button",
          title: "Save query to sidebar bookmarks",
          onClick: () => void saveCurrentQuery(),
        },
        icon("pin", 13),
        "Save",
      )
    : null;
  const clock = h("span", { class: "rdb-muted rdb-clock" });
  const toolbar = h(
    "div",
    { class: "rdb-toolbar" },
    runButton,
    scriptButton,
    explainButton,
    formatButton,
    saveQueryButton ?? "",
    h("span", { class: "rdb-grow" }),
    clock,
    conn.engine === "sqlite" ? h("span") : dbSelect,
  );

  const prodBanner =
    conn.kind === "production"
      ? h("div", { class: "rdb-prod-banner" }, h("span", { class: "rdb-dot rdb-kind-production" }), `Production · ${conn.name}${conn.readOnly ? " (read-only)" : " · write statements prompt before running"}`)
      : null;

  const hSplitter = h("div", { class: "rdb-hsplitter", role: "separator", title: "Drag to resize editor and results" });
  const resultTabs = h("div", { class: "rdb-strip rdb-result-tabs" });
  const resultBody = h("div", { class: "rdb-result-body" });
  const results = h("div", { class: "rdb-results" }, resultTabs, resultBody);
  resultBody.append(h("div", { class: "rdb-empty-note" }, "Results show here. Press Ctrl+Enter to run the statement at the cursor, or Ctrl+Shift+F to format."));
  const editorBox = h("div", { class: "rdb-sql-top" }, editor, cursorStatus);
  const el = h("div", { class: "rdb-sql" }, prodBanner ?? "", toolbar, editorBox, hSplitter, results);

  // Resizable editor / results split
  let editorRatio = 0.45;
  const applySplit = (): void => {
    editorBox.style.flex = `0 0 ${Math.round(editorRatio * 100)}%`;
  };
  applySplit();
  hSplitter.addEventListener("pointerdown", (event) => {
    event.preventDefault();
    hSplitter.setPointerCapture(event.pointerId);
    const startY = event.clientY;
    const totalH = Math.max(200, el.getBoundingClientRect().height - 46);
    const startRatio = editorRatio;
    const move = (e: PointerEvent): void => {
      editorRatio = Math.max(0.18, Math.min(0.8, startRatio + (e.clientY - startY) / totalH));
      applySplit();
    };
    const up = (): void => {
      hSplitter.removeEventListener("pointermove", move);
      hSplitter.removeEventListener("pointerup", up);
    };
    hSplitter.addEventListener("pointermove", move);
    hSplitter.addEventListener("pointerup", up);
  });

  // --- Databases
  void options.databases().then((names) => {
    const all = names.includes(database) || !database ? names : [database, ...names];
    dbSelect.replaceChildren(...all.map((n) => h("option", { value: n }, n)));
    if (!database && all[0]) database = all[0];
    dbSelect.value = database;
  });
  dbSelect.addEventListener("change", () => {
    database = dbSelect.value;
    options.onChange(code.value, database);
  });

  // --- Line numbers + Highlighting + Cursor status
  let frame = 0;
  let lastLineCount = 0;
  const paintGutter = (text: string): void => {
    const lines = text.split("\n").length;
    if (lines === lastLineCount) return;
    lastLineCount = lines;
    const nums: string[] = [];
    for (let i = 1; i <= lines; i += 1) nums.push(String(i));
    gutter.textContent = nums.join("\n");
  };
  const updateCursorStatus = (): void => {
    const pos = code.selectionStart;
    const before = code.value.slice(0, pos);
    const line = before.split("\n").length;
    const col = pos - before.lastIndexOf("\n");
    const selLen = Math.abs(code.selectionEnd - code.selectionStart);
    const parts = [
      `Ln ${line}, Col ${col}`,
      ...(selLen > 0 ? [`${formatCount(selLen)} selected`] : []),
      `${formatCount(code.value.length)} chars`,
      ENGINES[dialect].label,
      "Ctrl+Enter run · Ctrl+Shift+F format · Ctrl+Space complete",
    ];
    cursorStatus.textContent = parts.join("  ·  ");
  };
  const paint = (): void => {
    frame = 0;
    const text = code.value;
    paintGutter(text);
    updateCursorStatus();
    if (text.length > 300_000) {
      highlight.textContent = `${text}\n`;
      return;
    }
    const spans = tokenize(text, dialect).map((t) => (t.kind === "space" || t.kind === "op" || t.kind === "ident" ? t.text : h("span", { class: `rdb-t-${t.kind}` }, t.text)));
    highlight.replaceChildren(...spans, "\n");
  };
  const repaint = (): void => {
    if (!frame) frame = requestAnimationFrame(paint);
  };
  const syncScroll = (): void => {
    highlight.scrollTop = code.scrollTop;
    highlight.scrollLeft = code.scrollLeft;
    gutter.scrollTop = code.scrollTop;
  };
  code.addEventListener("scroll", syncScroll);
  code.addEventListener("click", updateCursorStatus);
  code.addEventListener("keyup", updateCursorStatus);
  paint();

  function formatCurrentSql(): void {
    const formatted = formatSql(code.value);
    if (!formatted || formatted === code.value) return;
    code.value = formatted;
    changed();
    code.focus();
  }

  async function saveCurrentQuery(): Promise<void> {
    if (!options.onSaveQuery) return;
    const sql = code.value.trim();
    if (!sql) {
      ctx.toast.info("Write a query first");
      return;
    }
    const suggested = sql.split("\n")[0]?.replace(/^--\s*/, "").slice(0, 42) || "Saved query";
    const name = await promptDialog({
      title: "Save query",
      label: "Name",
      value: suggested,
      confirmLabel: "Save",
      within: ctx.root,
    });
    if (!name?.trim()) return;
    options.onSaveQuery(name.trim(), code.value, conn.id, database);
    ctx.toast.success(`Saved “${name.trim()}”`);
  }

  // --- Completion
  let items: Suggestion[] = [];
  let chosen = 0;
  let place = { prefix: "", start: 0, qualifier: "" };
  const closePopup = (): void => {
    popup.hidden = true;
    items = [];
  };
  const charSize = (() => {
    let size: { w: number; h: number } | null = null;
    return (): { w: number; h: number } => {
      if (size) return size;
      const probe = h("span", { class: "rdb-probe" }, "MMMMMMMMMM");
      editorSurface.append(probe);
      const rect = probe.getBoundingClientRect();
      probe.remove();
      const lh = parseFloat(getComputedStyle(code).lineHeight) || 19;
      size = { w: rect.width / 10 || 7.8, h: lh };
      return size;
    };
  })();
  const placePopup = (): void => {
    const before = code.value.slice(0, place.start);
    const line = before.split("\n").length - 1;
    const col = before.length - before.lastIndexOf("\n") - 1;
    const { w, h: lh } = charSize();
    const style = getComputedStyle(code);
    const left = parseFloat(style.paddingLeft) + col * w - code.scrollLeft;
    const top = parseFloat(style.paddingTop) + (line + 1) * lh - code.scrollTop + 2;
    popup.style.left = `${Math.max(0, Math.min(left, code.clientWidth - 260))}px`;
    popup.style.top = `${Math.max(0, top)}px`;
  };
  const showItems = (): void => {
    popup.replaceChildren(
      ...items.map((s, i) =>
        h(
          "div",
          {
            class: `rdb-complete-item${i === chosen ? " active" : ""}`,
            role: "option",
            ariaSelected: i === chosen,
            onPointerDown: (event: PointerEvent) => {
              event.preventDefault();
              chosen = i;
              accept();
            },
          },
          h("span", { class: `rdb-complete-kind rdb-k-${s.kind}` }, s.kind[0]?.toUpperCase() ?? ""),
          h("span", { class: "rdb-complete-label" }, s.label),
          h("span", { class: "rdb-complete-detail" }, s.detail),
        ),
      ),
    );
    popup.hidden = items.length === 0;
    popup.querySelector(".active")?.scrollIntoView({ block: "nearest" });
  };
  const complete = async (forced: boolean): Promise<void> => {
    const cursor = code.selectionStart;
    if (cursor !== code.selectionEnd) return closePopup();
    place = completionPlace(code.value, cursor);
    if (!forced && !place.qualifier && place.prefix.length < 1) return closePopup();
    const statement = statementAt(code.value, cursor, dialect)?.text ?? code.value;
    const tables = await tablesFor(api, conn, database);
    if (code.selectionStart !== cursor) return;
    items = suggest(tables, statement, place, dialect);
    if (items.length === 1 && items[0]?.label === place.prefix) items = [];
    chosen = 0;
    placePopup();
    showItems();
  };
  const accept = (): void => {
    const item = items[chosen];
    if (!item) return closePopup();
    const cursor = code.selectionStart;
    code.setRangeText(item.insert, place.start, cursor, "end");
    closePopup();
    changed();
    code.focus();
  };

  // --- Editing
  let saveTimer = 0;
  const changed = (): void => {
    repaint();
    window.clearTimeout(saveTimer);
    saveTimer = window.setTimeout(() => options.onChange(code.value, database), 600);
  };
  code.addEventListener("input", (event) => {
    changed();
    const typed = (event as InputEvent).data ?? "";
    if (/^[A-Za-z0-9_.]$/.test(typed)) void complete(false);
    else closePopup();
  });
  code.addEventListener("blur", () => setTimeout(closePopup, 150));
  code.addEventListener("keydown", (event) => {
    const mod = event.ctrlKey || event.metaKey;
    if (!popup.hidden) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        chosen = (chosen + (event.key === "ArrowDown" ? 1 : items.length - 1)) % Math.max(items.length, 1);
        showItems();
        return;
      }
      const typedOut = items[chosen]?.label.toLowerCase() === place.prefix.toLowerCase();
      if ((event.key === "Enter" && !typedOut && !event.ctrlKey && !event.metaKey) || event.key === "Tab") {
        event.preventDefault();
        accept();
        return;
      }
      if (event.key === "Enter") closePopup();
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closePopup();
        return;
      }
    }
    if (mod && event.key === "Enter") {
      event.preventDefault();
      void run(event.shiftKey ? "script" : "statement");
    } else if (event.altKey && event.key.toLowerCase() === "x") {
      event.preventDefault();
      void run("script");
    } else if (mod && event.shiftKey && event.key.toLowerCase() === "e") {
      event.preventDefault();
      void explain();
    } else if (mod && event.shiftKey && event.key.toLowerCase() === "f") {
      event.preventDefault();
      formatCurrentSql();
    } else if (mod && event.key === " ") {
      event.preventDefault();
      void complete(true);
    } else if (event.key === "Tab" && !mod) {
      event.preventDefault();
      code.setRangeText("  ", code.selectionStart, code.selectionEnd, "end");
      changed();
    }
  });

  /** What to run, and where it starts in the editor. */
  const span = (mode: "statement" | "script"): { text: string; start: number } => {
    const selected = code.value.slice(code.selectionStart, code.selectionEnd);
    if (selected.trim()) return { text: selected, start: code.selectionStart };
    if (mode === "script") return { text: code.value, start: 0 };
    return statementAt(code.value, code.selectionStart, dialect) ?? { text: "", start: 0 };
  };
  const target = (mode: "statement" | "script"): string => span(mode).text;

  const timer = (): (() => void) => {
    const started = Date.now();
    const tick = window.setInterval(() => {
      clock.textContent = `${((Date.now() - started) / 1000).toFixed(1)} s`;
    }, 100);
    return () => window.clearInterval(tick);
  };

  const setRunning = (on: boolean): void => {
    running = on;
    runButton.disabled = on;
    scriptButton.disabled = on;
    explainButton.disabled = on;
    el.classList.toggle("rdb-running", on);
  };

  async function run(mode: "statement" | "script"): Promise<void> {
    if (running) return;
    const { text: sql, start } = span(mode);
    if (!sql.trim()) {
      ctx.toast.info("Write a statement first");
      return;
    }
    const writes = splitStatements(sql, dialect).some((s) => changesData(s.text, dialect));
    if (writes && conn.kind === "production") {
      const ok = await confirmDialog({
        title: "Run write statement on production?",
        message: `${conn.name} is marked as production. Preview:\n${sql.trim().slice(0, 260)}`,
        confirmLabel: "Run on production",
        danger: true,
        within: ctx.root,
      });
      if (!ok) return;
    }
    setRunning(true);
    const stop = timer();
    try {
      const answer = await api.query(conn.id, database, sql);
      showResults(answer);
      clock.textContent = `${answer.statements} stmt${answer.statements === 1 ? "" : "s"} · ${answer.elapsedMs} ms`;
      if (writes) forgetMaps(`${conn.id}:`);
    } catch (error) {
      showError(errorText(error), { text: sql, start });
      clock.textContent = "";
    } finally {
      stop();
      setRunning(false);
      code.focus();
    }
  }

  async function explain(): Promise<void> {
    if (running) return;
    const sql = target("statement");
    if (!sql.trim()) return;
    setRunning(true);
    try {
      const plan = await api.explain(conn.id, database, sql);
      resultTabs.replaceChildren(h("button", { class: "rdb-strip-tab active", type: "button" }, "Explain plan"));
      resultBody.replaceChildren(h("pre", { class: "rdb-plan" }, plan));
    } catch (error) {
      showError(errorText(error));
    } finally {
      setRunning(false);
    }
  }

  function showError(message: string, ran?: { text: string; start: number }): void {
    resultTabs.replaceChildren(h("button", { class: "rdb-strip-tab active", type: "button" }, "Error"));
    const spot = ran ? errorSpot(message, ran.text) : null;
    const at = spot && ran ? ran.start + spot.at : 0;
    // The text ran as it stood; once it was edited the place says nothing.
    const still = code.value;
    const line = still.slice(0, at).split("\n").length;
    resultBody.replaceChildren(
      h(
        "div",
        { class: "rdb-error-box", role: "alert" },
        h("pre", {}, spot?.message ?? message),
        spot
          ? h(
              "button",
              {
                class: "btn btn-sm",
                type: "button",
                title: "Mark it in the editor",
                onClick: () => {
                  if (code.value !== still) return;
                  code.focus();
                  code.setSelectionRange(at, at + spot.length);
                  const height = Number.parseFloat(getComputedStyle(code).lineHeight) || 20;
                  code.scrollTop = Math.max(0, (line - 3) * height);
                },
              },
              `Go to line ${line}`,
            )
          : null,
      ),
    );
  }

  function resultLabel(r: ResultSet, i: number): string {
    if (r.columns.length) return `Result ${i + 1} · ${formatCount(r.rows.length)}${r.truncated ? "+" : ""} rows`;
    return `Statement ${i + 1} · ${formatCount(r.rowsAffected ?? 0)} changed`;
  }

  function showResult(r: ResultSet): void {
    if (!r.columns.length) {
      resultBody.replaceChildren(h("div", { class: "rdb-empty-note" }, `${formatCount(r.rowsAffected ?? 0)} row${r.rowsAffected === 1 ? "" : "s"} changed.`));
      return;
    }
    const chartSpec = detectChartSpec(r.columns, r.rows);
    let view: "table" | "chart" | "json" = lastResultView === "chart" && !chartSpec ? "table" : lastResultView;
    let chartKind: "bar" | "line" = "bar";
    let labelCol = chartSpec?.labelCol ?? 0;
    let valueCol = chartSpec?.numericCols[0] ?? 0;
    let filterText = "";

    const stage = h("div", { class: "rdb-result-stage" });
    const filterInput = h("input", { class: "input rdb-result-filter", type: "search", placeholder: "Filter result…" });
    const modeButtons: Array<{ id: "table" | "chart" | "json"; btn: HTMLButtonElement }> = [];
    const makeModeBtn = (id: "table" | "chart" | "json", label: string, disabled = false): HTMLButtonElement => {
      const btn = h(
        "button",
        {
          class: `rdb-strip-tab${view === id ? " active" : ""}`,
          type: "button",
          disabled,
          onClick: () => {
            view = id;
            lastResultView = id;
            for (const m of modeButtons) m.btn.classList.toggle("active", m.id === view);
            drawStage();
          },
        },
        label,
      );
      modeButtons.push({ id, btn });
      return btn;
    };
    const modeStrip = h(
      "div",
      { class: "rdb-strip" },
      makeModeBtn("table", "Table"),
      ...(chartSpec ? [makeModeBtn("chart", "Chart")] : []),
      makeModeBtn("json", "JSON"),
    );

    const rowsAsObjects = (rows: unknown[][]): Array<Record<string, unknown>> =>
      rows.map((row) => Object.fromEntries(r.columns.map((c, ci) => [c, row[ci] ?? null])));

    const filteredRows = (): unknown[][] => {
      const q = filterText.trim().toLowerCase();
      if (!q) return r.rows;
      return r.rows.filter((row) => row.some((v) => v !== null && v !== undefined && cellText(v).toLowerCase().includes(q)));
    };

    const drawStage = (): void => {
      const rows = filteredRows();
      if (view === "json") {
        const pretty = JSON.stringify(rowsAsObjects(rows), null, 2);
        stage.replaceChildren(h("pre", { class: "rdb-plan rdb-json-out" }, pretty));
        return;
      }
      if (view === "chart" && chartSpec) {
        const xSel = h("select", { class: "input rdb-live-select", ariaLabel: "X axis" }, ...r.columns.map((c, i) => h("option", { value: String(i) }, `X: ${c}`)));
        xSel.value = String(labelCol);
        xSel.addEventListener("change", () => {
          labelCol = Number(xSel.value);
          drawStage();
        });
        const ySel = h("select", { class: "input rdb-live-select", ariaLabel: "Y axis" }, ...chartSpec.numericCols.map((i) => h("option", { value: String(i) }, `Y: ${r.columns[i] ?? i}`)));
        ySel.value = String(valueCol);
        ySel.addEventListener("change", () => {
          valueCol = Number(ySel.value);
          drawStage();
        });
        const kindBtn = h(
          "button",
          {
            class: "btn btn-sm",
            type: "button",
            onClick: () => {
              chartKind = chartKind === "bar" ? "line" : "bar";
              drawStage();
            },
          },
          chartKind === "bar" ? "Switch to Line" : "Switch to Bar",
        );
        stage.replaceChildren(
          h("div", { class: "rdb-toolbar rdb-toolbar-sm" }, xSel, ySel, kindBtn),
          renderSvgChart(r.columns, rows, labelCol, valueCol, chartKind),
        );
        return;
      }
      const grid = resultGrid(r.columns, rows, {
        onCell: (row, col, cell) => {
          cell.addEventListener("dblclick", () => {
            const value = rows[row]?.[col];
            void navigator.clipboard?.writeText(value === null || value === undefined ? "" : cellText(value)).then(() => ctx.toast.success("Cell copied"));
          });
        },
      });
      stage.replaceChildren(grid);
    };

    filterInput.addEventListener("input", () => {
      filterText = filterInput.value;
      drawStage();
    });

    const copyTsv = h("button", { class: "btn btn-sm btn-ghost", type: "button", onClick: () => void navigator.clipboard?.writeText(toTsv(r.columns, filteredRows())).then(() => ctx.toast.success("Copied TSV")) }, "TSV");
    const copyMd = h("button", { class: "btn btn-sm btn-ghost", type: "button", onClick: () => void navigator.clipboard?.writeText(toMarkdownTable(r.columns, rowsAsObjects(filteredRows()))).then(() => ctx.toast.success("Copied Markdown")) }, "MD");
    const copyJson = h("button", { class: "btn btn-sm btn-ghost", type: "button", onClick: () => void navigator.clipboard?.writeText(JSON.stringify(rowsAsObjects(filteredRows()), null, 2)).then(() => ctx.toast.success("Copied JSON")) }, "JSON");
    const saveCsv = h("button", { class: "btn btn-sm", type: "button", onClick: () => downloadText("result.csv", toCsv(r.columns, filteredRows())) }, "Save CSV");
    const note = r.truncated ? `${formatCount(r.rows.length)}+ rows` : `${formatCount(r.rows.length)} rows`;

    resultBody.replaceChildren(
      h("div", { class: "rdb-toolbar rdb-toolbar-sm" }, modeStrip, filterInput, h("span", { class: "rdb-muted" }, note), h("span", { class: "rdb-grow" }), copyTsv, copyMd, copyJson, saveCsv),
      stage,
    );
    drawStage();
  }

  function showResults(answer: ScriptResult): void {
    const tabs = answer.results.map((r, i) =>
      h(
        "button",
        {
          class: "rdb-strip-tab",
          type: "button",
          onClick: () => {
            tabs.forEach((t) => t.classList.toggle("active", t === tabs[i]));
            showResult(r);
          },
        },
        resultLabel(r, i),
      ),
    );
    resultTabs.replaceChildren(...tabs);
    let show = answer.results.length - 1;
    for (let i = answer.results.length - 1; i >= 0; i -= 1) {
      if (answer.results[i]?.columns.length) {
        show = i;
        break;
      }
    }
    tabs[show]?.classList.add("active");
    const r = answer.results[show];
    if (r) showResult(r);
    if (answer.statements > answer.results.length) {
      resultTabs.append(h("span", { class: "rdb-muted" }, `+${answer.statements - answer.results.length} more statements ran`));
    }
  }

  return {
    el,
    focus: () => code.focus(),
    setText: (text: string) => {
      code.value = text;
      changed();
    },
    run,
  };
}
