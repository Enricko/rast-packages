// A SQL editor tab: the script with coloured SQL, names completed from the
// database's map, and the results of each statement below it.
//
// Ctrl+Enter runs the selection or the statement at the cursor;
// Ctrl+Shift+Enter (or Alt+X) runs the whole script; Ctrl+Shift+E shows the
// statement's plan; Ctrl+Space lists names.

import type { AppContext } from "../../core/app";
import { h } from "../../core/dom";
import { formatCount } from "../../core/format";
import { confirmDialog } from "../../core/ui";
import type { Connection, DbApi, ResultSet, ScriptResult } from "./api";
import { cellText, downloadText, errorText, resultGrid, toCsv, toTsv } from "./common";
import { changesData, completionPlace, statementAt, splitStatements, suggest, tokenize, type MapTable, type Suggestion } from "./sqltext";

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
}

export interface SqlEditor {
  el: HTMLElement;
  focus(): void;
  setText(text: string): void;
  run(mode: "statement" | "script"): Promise<void>;
}

export function sqlEditor(options: SqlEditorOptions): SqlEditor {
  const { ctx, api, conn } = options;
  let database = options.database;
  const dialect = conn.engine;
  let running = false;

  const code = h("textarea", { class: "rdb-code", spellcheck: false, ariaLabel: "SQL" });
  code.setAttribute("wrap", "off");
  code.value = options.text;
  const highlight = h("pre", { class: "rdb-hl", ariaHidden: true });
  const popup = h("div", { class: "rdb-complete", role: "listbox", hidden: true });
  const editor = h("div", { class: "rdb-editor" }, highlight, code, popup);

  const dbSelect = h("select", { class: "input rdb-db-select", ariaLabel: "Database" });
  const runButton = h("button", { class: "btn btn-primary btn-sm", type: "button", title: "Run the selection or the statement at the cursor (Ctrl+Enter)", onClick: () => void run("statement") }, "Run");
  const scriptButton = h("button", { class: "btn btn-sm", type: "button", title: "Run the whole script (Ctrl+Shift+Enter)", onClick: () => void run("script") }, "Run script");
  const explainButton = h("button", { class: "btn btn-sm", type: "button", title: "Show the statement's plan (Ctrl+Shift+E)", onClick: () => void explain() }, "Explain");
  const clock = h("span", { class: "rdb-muted rdb-clock" });
  const toolbar = h("div", { class: "rdb-toolbar" }, runButton, scriptButton, explainButton, h("span", { class: "rdb-grow" }), clock, conn.engine === "sqlite" ? h("span") : dbSelect);

  const resultTabs = h("div", { class: "rdb-strip rdb-result-tabs" });
  const resultBody = h("div", { class: "rdb-result-body" });
  const results = h("div", { class: "rdb-results" }, resultTabs, resultBody);
  resultBody.append(h("div", { class: "rdb-empty-note" }, "Results show here. Ctrl+Enter runs the statement at the cursor."));
  const el = h("div", { class: "rdb-sql" }, toolbar, editor, results);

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

  // --- Highlighting
  let frame = 0;
  const paint = (): void => {
    frame = 0;
    const text = code.value;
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
  };
  code.addEventListener("scroll", syncScroll);
  paint();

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
      editor.append(probe);
      const rect = probe.getBoundingClientRect();
      probe.remove();
      const lh = parseFloat(getComputedStyle(code).lineHeight) || 18;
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
      // Enter after a word typed out in full is a new line, not a choice.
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
    } else if (mod && event.key === " ") {
      event.preventDefault();
      void complete(true);
    } else if (event.key === "Tab" && !mod) {
      event.preventDefault();
      code.setRangeText("  ", code.selectionStart, code.selectionEnd, "end");
      changed();
    }
  });

  /** The text to run: the selection, else the statement or the script. */
  const target = (mode: "statement" | "script"): string => {
    const selected = code.value.slice(code.selectionStart, code.selectionEnd);
    if (selected.trim()) return selected;
    if (mode === "script") return code.value;
    // The cursor stays where it is: a selection left behind would make the
    // next "Run script" run only that.
    return statementAt(code.value, code.selectionStart, dialect)?.text ?? "";
  };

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
    const sql = target(mode);
    if (!sql.trim()) {
      ctx.toast.info("Write a statement first");
      return;
    }
    const writes = splitStatements(sql, dialect).some((s) => changesData(s.text, dialect));
    if (writes && conn.kind === "production") {
      const ok = await confirmDialog({
        title: "Run on production?",
        message: `${conn.name} is a production database, and this changes it.`,
        confirmLabel: "Run",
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
      clock.textContent = `${answer.statements} statement${answer.statements === 1 ? "" : "s"} · ${answer.elapsedMs} ms`;
      if (writes) forgetMaps(`${conn.id}:`);
    } catch (error) {
      showError(errorText(error));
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
      resultTabs.replaceChildren(h("button", { class: "rdb-strip-tab active", type: "button" }, "Plan"));
      resultBody.replaceChildren(h("pre", { class: "rdb-plan" }, plan));
    } catch (error) {
      showError(errorText(error));
    } finally {
      setRunning(false);
    }
  }

  function showError(message: string): void {
    resultTabs.replaceChildren(h("button", { class: "rdb-strip-tab active", type: "button" }, "Error"));
    resultBody.replaceChildren(h("pre", { class: "rdb-error-box" }, message));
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
    const copy = h("button", { class: "btn btn-sm", type: "button", onClick: () => void navigator.clipboard?.writeText(toTsv(r.columns, r.rows)).then(() => ctx.toast.success("Copied")) }, "Copy");
    const save = h("button", { class: "btn btn-sm", type: "button", onClick: () => downloadText("result.csv", toCsv(r.columns, r.rows)) }, "Save CSV");
    const note = r.truncated ? `The first ${formatCount(r.rows.length)} rows; add LIMIT/OFFSET for the rest.` : `${formatCount(r.rows.length)} rows`;
    const grid = resultGrid(r.columns, r.rows, {
      onCell: (row, col, cell) => {
        cell.addEventListener("dblclick", () => {
          const value = r.rows[row]?.[col];
          void navigator.clipboard?.writeText(value === null || value === undefined ? "" : cellText(value)).then(() => ctx.toast.success("Cell copied"));
        });
      },
    });
    resultBody.replaceChildren(h("div", { class: "rdb-toolbar rdb-toolbar-sm" }, h("span", { class: "rdb-muted" }, note), h("span", { class: "rdb-grow" }), copy, save), grid);
  }

  function showResults(answer: ScriptResult): void {
    const tabs = answer.results.map((r, i) =>
      h("button", {
        class: "rdb-strip-tab",
        type: "button",
        onClick: () => {
          tabs.forEach((t) => t.classList.toggle("active", t === tabs[i]));
          showResult(r);
        },
      }, resultLabel(r, i)),
    );
    resultTabs.replaceChildren(...tabs);
    // The last result with rows shows first (a script's SELECT at its end).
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
