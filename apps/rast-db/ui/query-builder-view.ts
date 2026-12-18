// Visual Query Builder tab: pick tables, add 1-click FK joins, select columns
// & aggregates, build WHERE / GROUP BY / ORDER BY / LIMIT visually, preview
// syntax-highlighted SQL live, execute inline, or open in a full SQL Editor.

import type { AppContext } from "../../core/app";
import { h } from "../../core/dom";
import { formatCount } from "../../core/format";
import { promptDialog } from "../../core/ui";
import type { Connection, DbApi, ResultSet, SchemaMap } from "./api";
import { downloadText, errorText, icon, resultGrid, select, toCsv, toTsv } from "./common";
import {
  allBuilderTables,
  buildSelectSql,
  emptyBuilderState,
  nextAlias,
  parseBuilderState,
  QB_AGGREGATES,
  QB_FILTER_OPS,
  qbId,
  suggestJoins,
  type AggregateFn,
  type JoinType,
  type QbFilterOp,
  type QueryBuilderState,
} from "./query-builder";
import { tokenize, type MapTable } from "./sqltext";
import { toMarkdownTable } from "./table-sql";

export interface QueryBuilderViewOptions {
  ctx: AppContext;
  api: DbApi;
  conn: Connection;
  database: string;
  databases: () => Promise<string[]>;
  initialState: string;
  onChange: (serialized: string, database: string) => void;
  onOpenSql: (sql: string, database: string) => void;
  onSaveQuery?: (name: string, sql: string, connId: string, database: string) => void;
}

export interface QueryBuilderView {
  el: HTMLElement;
  refresh: () => Promise<void>;
}

function renderHighlightedSql(sql: string, dialect: Connection["engine"]): DocumentFragment {
  const frag = document.createDocumentFragment();
  if (!sql) {
    frag.append(h("span", { class: "rdb-muted" }, "-- Choose a table to generate SQL"));
    return frag;
  }
  for (const tok of tokenize(sql, dialect)) {
    if (tok.kind === "space" || tok.kind === "ident" || tok.kind === "op") {
      frag.append(tok.text);
    } else {
      frag.append(h("span", { class: `rdb-tok-${tok.kind}` }, tok.text));
    }
  }
  return frag;
}

export function queryBuilderView(o: QueryBuilderViewOptions): QueryBuilderView {
  const { ctx, api, conn } = o;
  let database = o.database;
  let state: QueryBuilderState = parseBuilderState(o.initialState);
  let map: SchemaMap | null = null;
  let running = false;
  let resultMode: "table" | "json" = "table";
  let lastResult: ResultSet | null = null;

  const dbSelect = h("select", { class: "input rdb-db-select", ariaLabel: "Database" });
  const runBtn = h(
    "button",
    { class: "btn btn-primary btn-sm", type: "button", title: "Run query (Ctrl+Enter)", onClick: () => void runQuery() },
    icon("play", 13),
    "Run",
  );
  const openSqlBtn = h(
    "button",
    {
      class: "btn btn-sm",
      type: "button",
      title: "Open generated SQL in a SQL editor tab",
      onClick: () => {
        const sql = buildSelectSql(state, conn.engine);
        if (!sql) {
          ctx.toast.error("Choose a table first");
          return;
        }
        o.onOpenSql(sql, database);
      },
    },
    icon("terminal", 13),
    "Open in SQL",
  );
  const copyBtn = h(
    "button",
    {
      class: "btn btn-sm btn-ghost",
      type: "button",
      title: "Copy generated SQL",
      onClick: () => {
        const sql = buildSelectSql(state, conn.engine);
        if (!sql) return;
        void navigator.clipboard?.writeText(sql).then(() => ctx.toast.success("SQL copied"));
      },
    },
    icon("copy", 13),
    "Copy SQL",
  );
  const saveBtn = o.onSaveQuery
    ? h(
        "button",
        {
          class: "btn btn-sm btn-ghost",
          type: "button",
          title: "Save generated query to sidebar bookmarks",
          onClick: () => void saveCurrent(),
        },
        icon("pin", 13),
        "Save",
      )
    : null;
  const resetBtn = h(
    "button",
    {
      class: "btn btn-sm btn-ghost",
      type: "button",
      title: "Reset builder",
      onClick: () => {
        state = emptyBuilderState();
        persist();
        render();
      },
    },
    icon("refresh", 13),
    "Reset",
  );
  const clock = h("span", { class: "rdb-muted rdb-clock" });

  const toolbar = h(
    "div",
    { class: "rdb-toolbar" },
    runBtn,
    openSqlBtn,
    copyBtn,
    saveBtn ?? "",
    resetBtn,
    h("span", { class: "rdb-grow" }),
    clock,
    conn.engine === "sqlite" ? h("span") : dbSelect,
  );

  const canvas = h("div", { class: "rdb-qb-canvas" });
  const sqlPreview = h("pre", { class: "rdb-qb-sql" });
  const sqlBar = h(
    "div",
    { class: "rdb-qb-sql-bar" },
    h("span", { class: "rdb-qb-sql-label" }, "Generated SQL"),
    sqlPreview,
  );
  const topBox = h("div", { class: "rdb-qb-top" }, canvas, sqlBar);
  const hSplitter = h("div", { class: "rdb-hsplitter", role: "separator", title: "Drag to resize builder and results" });
  const resultTabs = h("div", { class: "rdb-strip rdb-result-tabs" });
  const resultBody = h("div", { class: "rdb-result-body" });
  const results = h("div", { class: "rdb-results" }, resultTabs, resultBody);
  resultBody.append(h("div", { class: "rdb-empty-note" }, "Build a query above and click Run (or press Ctrl+Enter)."));

  const el = h("div", { class: "rdb-sql rdb-qb" }, toolbar, topBox, hSplitter, results);

  // Resizable top/bottom split
  let topRatio = 0.56;
  const applySplit = (): void => {
    topBox.style.flex = `0 0 ${Math.round(topRatio * 100)}%`;
  };
  applySplit();
  hSplitter.addEventListener("pointerdown", (ev) => {
    ev.preventDefault();
    hSplitter.setPointerCapture(ev.pointerId);
    const total = Math.max(240, el.clientHeight - toolbar.clientHeight);
    const startY = ev.clientY;
    const startH = topBox.getBoundingClientRect().height;
    const move = (m: PointerEvent): void => {
      topRatio = Math.min(0.8, Math.max(0.25, (startH + (m.clientY - startY)) / total));
      applySplit();
    };
    const up = (): void => {
      hSplitter.removeEventListener("pointermove", move);
      hSplitter.removeEventListener("pointerup", up);
    };
    hSplitter.addEventListener("pointermove", move);
    hSplitter.addEventListener("pointerup", up);
  });

  function persist(): void {
    o.onChange(JSON.stringify(state), database);
  }

  function findTable(schema: string, name: string): MapTable | undefined {
    if (!map) return undefined;
    return map.tables.find((t) => t.name === name && (!schema || t.schema === schema)) ?? map.tables.find((t) => t.name === name);
  }

  function tableLabel(t: MapTable): string {
    return conn.engine === "postgres" && t.schema && t.schema !== "public" ? `${t.schema}.${t.name}` : t.name;
  }

  function allColumnOptions(): Array<[string, string]> {
    const out: Array<[string, string]> = [];
    for (const ref of allBuilderTables(state)) {
      const mt = findTable(ref.schema, ref.table);
      if (!mt) continue;
      for (const col of mt.columns) {
        out.push([`${ref.alias}\0${col.name}`, `${ref.alias}.${col.name}`]);
      }
    }
    return out;
  }

  function usedAliases(): Set<string> {
    return new Set(allBuilderTables(state).map((t) => t.alias));
  }

  function updateSqlPreview(): void {
    const sql = buildSelectSql(state, conn.engine);
    sqlPreview.replaceChildren(renderHighlightedSql(sql, conn.engine));
    runBtn.disabled = running || !sql;
    openSqlBtn.disabled = !sql;
    copyBtn.disabled = !sql;
    if (saveBtn) saveBtn.disabled = !sql;
  }

  function render(): void {
    updateSqlPreview();
    if (!map) {
      canvas.replaceChildren(h("div", { class: "rdb-empty-note" }, "Loading schema…"));
      return;
    }
    const tables = map.tables;
    if (tables.length === 0) {
      canvas.replaceChildren(h("div", { class: "rdb-empty-note" }, "This database has no tables yet."));
      return;
    }

    // --- Section 1: Tables & Joins
    const tableOpts: Array<[string, string]> = [
      ["", "Choose a base table…"],
      ...tables.map((t): [string, string] => [`${t.schema}\0${t.name}`, tableLabel(t)]),
    ];
    const baseVal = state.base ? `${state.base.schema}\0${state.base.table}` : "";
    const basePick = select(tableOpts, baseVal);
    basePick.addEventListener("change", () => {
      if (!basePick.value) {
        state = emptyBuilderState();
      } else {
        const [schema = "", table = ""] = basePick.value.split("\0");
        state = emptyBuilderState({ schema, table });
      }
      persist();
      render();
    });

    const activeRefs = allBuilderTables(state);
    const suggestions = suggestJoins(map, activeRefs).slice(0, 8);
    const suggestionPills = suggestions.map((s) =>
      h(
        "button",
        {
          class: "btn btn-sm btn-ghost rdb-qb-suggest",
          type: "button",
          title: `Foreign key: ${s.fkName || s.label}`,
          onClick: () => {
            const alias = nextAlias(usedAliases(), s.table);
            state.joins.push({
              id: qbId("j"),
              type: s.type,
              schema: s.schema,
              table: s.table,
              alias,
              leftAlias: s.leftAlias,
              leftCol: s.leftCol,
              rightCol: s.rightCol,
            });
            persist();
            render();
          },
        },
        icon("link", 12),
        s.label,
      ),
    );

    const addManualJoinBtn = h(
      "button",
      {
        class: "btn btn-sm",
        type: "button",
        disabled: !state.base,
        onClick: () => {
          if (!state.base || tables.length === 0) return;
          const pick = tables.find((t) => t.name !== state.base?.table) ?? tables[0]!;
          const alias = nextAlias(usedAliases(), pick.name);
          const leftMt = findTable(state.base.schema, state.base.table);
          state.joins.push({
            id: qbId("j"),
            type: "LEFT",
            schema: pick.schema,
            table: pick.name,
            alias,
            leftAlias: state.base.alias,
            leftCol: leftMt?.columns[0]?.name ?? "",
            rightCol: pick.columns[0]?.name ?? "",
          });
          persist();
          render();
        },
      },
      icon("plus", 12),
      "Add join",
    );

    const joinRows = state.joins.map((j) => {
      const typePick = select(
        [
          ["INNER", "INNER JOIN"],
          ["LEFT", "LEFT JOIN"],
          ["RIGHT", "RIGHT JOIN"],
          ["FULL", "FULL JOIN"],
          ["CROSS", "CROSS JOIN"],
        ],
        j.type,
      );
      typePick.addEventListener("change", () => {
        j.type = typePick.value as JoinType;
        persist();
        render();
      });

      const joinTablePick = select(
        tables.map((t): [string, string] => [`${t.schema}\0${t.name}`, tableLabel(t)]),
        `${j.schema}\0${j.table}`,
      );
      joinTablePick.addEventListener("change", () => {
        const [schema = "", table = ""] = joinTablePick.value.split("\0");
        j.schema = schema;
        j.table = table;
        const mt = findTable(schema, table);
        j.rightCol = mt?.columns[0]?.name ?? "";
        persist();
        render();
      });

      const leftCols = allBuilderTables(state)
        .filter((r) => r.alias !== j.alias)
        .flatMap((r) => {
          const mt = findTable(r.schema, r.table);
          return (mt?.columns ?? []).map((c): [string, string] => [`${r.alias}\0${c.name}`, `${r.alias}.${c.name}`]);
        });
      const leftPick = select(leftCols.length ? leftCols : [["", "—"]], `${j.leftAlias}\0${j.leftCol}`);
      leftPick.addEventListener("change", () => {
        const [la = "", lc = ""] = leftPick.value.split("\0");
        j.leftAlias = la;
        j.leftCol = lc;
        persist();
        updateSqlPreview();
      });

      const rightMt = findTable(j.schema, j.table);
      const rightCols = (rightMt?.columns ?? []).map((c): [string, string] => [c.name, `${j.alias}.${c.name}`]);
      const rightPick = select(rightCols.length ? rightCols : [["", "—"]], j.rightCol);
      rightPick.addEventListener("change", () => {
        j.rightCol = rightPick.value;
        persist();
        updateSqlPreview();
      });

      const removeJoin = h(
        "button",
        {
          class: "btn btn-sm btn-ghost rdb-icon-button",
          type: "button",
          title: "Remove join",
          onClick: () => {
            state.joins = state.joins.filter((x) => x.id !== j.id);
            state.select = state.select.filter((s) => s.tableAlias !== j.alias);
            state.where = state.where.filter((w) => w.tableAlias !== j.alias);
            state.groupBy = state.groupBy.filter((g) => g.tableAlias !== j.alias);
            state.orderBy = state.orderBy.filter((ord) => ord.tableAlias !== j.alias);
            persist();
            render();
          },
        },
        icon("close", 12),
      );

      return h(
        "div",
        { class: "rdb-qb-row" },
        typePick,
        joinTablePick,
        h("span", { class: "rdb-tag" }, `AS ${j.alias}`),
        ...(j.type === "CROSS" ? [] : [h("span", { class: "rdb-muted" }, "ON"), leftPick, h("span", { class: "rdb-muted" }, "="), rightPick]),
        removeJoin,
      );
    });

    const tablesCard = h(
      "section",
      { class: "rdb-qb-card" },
      h(
        "div",
        { class: "rdb-qb-card-head" },
        h("strong", {}, "Tables & Joins"),
        h("span", { class: "rdb-grow" }),
        addManualJoinBtn,
      ),
      h(
        "div",
        { class: "rdb-qb-row" },
        h("span", { class: "rdb-qb-kw" }, "FROM"),
        basePick,
        ...(state.base ? [h("span", { class: "rdb-tag" }, `AS ${state.base.alias}`)] : []),
      ),
      ...(joinRows.length ? [h("div", { class: "rdb-qb-stack" }, ...joinRows)] : []),
      ...(suggestionPills.length
        ? [h("div", { class: "rdb-qb-suggestions" }, h("span", { class: "rdb-muted" }, "Suggested joins:"), ...suggestionPills)]
        : []),
    );

    if (!state.base) {
      canvas.replaceChildren(tablesCard);
      return;
    }

    // --- Section 2: Columns & Aggregates
    const distinctCheck = h("input", { type: "checkbox" });
    distinctCheck.checked = state.distinct;
    distinctCheck.addEventListener("change", () => {
      state.distinct = distinctCheck.checked;
      persist();
      updateSqlPreview();
    });

    const colPickGroups = activeRefs.map((ref) => {
      const mt = findTable(ref.schema, ref.table);
      const cols = mt?.columns ?? [];
      const chips = cols.map((c) => {
        const active = state.select.some((s) => s.tableAlias === ref.alias && s.column === c.name && !s.aggregate);
        return h(
          "button",
          {
            class: `rdb-qb-chip${active ? " is-on" : ""}`,
            type: "button",
            title: `${ref.alias}.${c.name} (${c.dataType})`,
            onClick: () => {
              const idx = state.select.findIndex((s) => s.tableAlias === ref.alias && s.column === c.name && !s.aggregate);
              if (idx >= 0) {
                state.select.splice(idx, 1);
              } else {
                state.select.push({ id: qbId("c"), tableAlias: ref.alias, column: c.name, aggregate: "", alias: "" });
              }
              persist();
              render();
            },
          },
          c.primaryKey ? h("span", { class: "rdb-qb-pk" }, "PK") : "",
          c.name,
        );
      });
      return h(
        "div",
        { class: "rdb-qb-col-group" },
        h("div", { class: "rdb-qb-col-head" }, h("strong", {}, ref.table), h("span", { class: "rdb-tag" }, ref.alias)),
        h("div", { class: "rdb-qb-chips" }, ...chips),
      );
    });

    const selectedRows = state.select.map((sel) => {
      const aggPick = select(QB_AGGREGATES, sel.aggregate);
      aggPick.addEventListener("change", () => {
        sel.aggregate = aggPick.value as AggregateFn;
        persist();
        updateSqlPreview();
      });
      const aliasInput = h("input", {
        class: "input rdb-qb-alias",
        placeholder: "AS alias",
        value: sel.alias,
        ariaLabel: `Alias for ${sel.column}`,
      });
      aliasInput.addEventListener("input", () => {
        sel.alias = aliasInput.value;
        persist();
        updateSqlPreview();
      });
      return h(
        "div",
        { class: "rdb-qb-row" },
        h("code", { class: "rdb-qb-col-tag" }, `${sel.tableAlias}.${sel.column}`),
        aggPick,
        aliasInput,
        h(
          "button",
          {
            class: "btn btn-sm btn-ghost rdb-icon-button",
            type: "button",
            title: "Remove column",
            onClick: () => {
              state.select = state.select.filter((x) => x.id !== sel.id);
              persist();
              render();
            },
          },
          icon("close", 12),
        ),
      );
    });

    const columnsCard = h(
      "section",
      { class: "rdb-qb-card" },
      h(
        "div",
        { class: "rdb-qb-card-head" },
        h("strong", {}, "Columns"),
        h("span", { class: "rdb-muted" }, state.select.length ? `${state.select.length} selected` : "All (*)"),
        h("span", { class: "rdb-grow" }),
        h("label", { class: "rdb-check" }, distinctCheck, h("span", {}, "DISTINCT")),
        h(
          "button",
          {
            class: "btn btn-sm btn-ghost",
            type: "button",
            onClick: () => {
              state.select.push({ id: qbId("c"), tableAlias: state.base?.alias ?? "", column: "*", aggregate: "COUNT", alias: "total" });
              persist();
              render();
            },
          },
          "+ COUNT(*)",
        ),
        ...(state.select.length
          ? [
              h(
                "button",
                {
                  class: "btn btn-sm btn-ghost",
                  type: "button",
                  onClick: () => {
                    state.select = [];
                    persist();
                    render();
                  },
                },
                "Clear",
              ),
            ]
          : []),
      ),
      ...colPickGroups,
      ...(selectedRows.length ? [h("div", { class: "rdb-qb-stack rdb-qb-selected" }, ...selectedRows)] : []),
    );

    // --- Section 3: Filters (WHERE), GROUP BY, ORDER BY, LIMIT
    const colOpts = allColumnOptions();
    const whereRows = state.where.map((f, idx) => {
      const conjBtn =
        idx === 0
          ? h("span", { class: "rdb-qb-kw" }, "WHERE")
          : h(
              "button",
              {
                class: "btn btn-sm btn-ghost rdb-qb-conj",
                type: "button",
                onClick: () => {
                  f.conj = f.conj === "AND" ? "OR" : "AND";
                  persist();
                  render();
                },
              },
              f.conj,
            );
      const colPick = select(colOpts, `${f.tableAlias}\0${f.column}`);
      colPick.addEventListener("change", () => {
        const [ta = "", col = ""] = colPick.value.split("\0");
        f.tableAlias = ta;
        f.column = col;
        persist();
        updateSqlPreview();
      });
      const opPick = select(
        QB_FILTER_OPS.map((x): [string, string] => [x.op, x.label]),
        f.op,
      );
      const valInput = h("input", { class: "input rdb-qb-val", value: f.value, placeholder: f.op === "in" ? "1, 2, 3" : "value" });
      const opMeta = QB_FILTER_OPS.find((x) => x.op === f.op);
      valInput.hidden = opMeta ? !opMeta.needsValue : false;
      opPick.addEventListener("change", () => {
        f.op = opPick.value as QbFilterOp;
        const nextMeta = QB_FILTER_OPS.find((x) => x.op === f.op);
        valInput.hidden = nextMeta ? !nextMeta.needsValue : false;
        valInput.placeholder = f.op === "in" ? "1, 2, 3" : "value";
        persist();
        updateSqlPreview();
      });
      valInput.addEventListener("input", () => {
        f.value = valInput.value;
        persist();
        updateSqlPreview();
      });
      return h(
        "div",
        { class: "rdb-qb-row" },
        conjBtn,
        colPick,
        opPick,
        valInput,
        h(
          "button",
          {
            class: "btn btn-sm btn-ghost rdb-icon-button",
            type: "button",
            title: "Remove condition",
            onClick: () => {
              state.where = state.where.filter((x) => x.id !== f.id);
              persist();
              render();
            },
          },
          icon("close", 12),
        ),
      );
    });

    const addWhereBtn = h(
      "button",
      {
        class: "btn btn-sm",
        type: "button",
        disabled: colOpts.length === 0,
        onClick: () => {
          const [ta = "", col = ""] = (colOpts[0]?.[0] ?? "").split("\0");
          state.where.push({ id: qbId("w"), conj: "AND", tableAlias: ta, column: col, op: "eq", value: "" });
          persist();
          render();
        },
      },
      icon("plus", 12),
      "Add filter",
    );

    const groupPick = select([["", "+ Add GROUP BY…"], ...colOpts], "");
    groupPick.addEventListener("change", () => {
      if (!groupPick.value) return;
      const [tableAlias = "", column = ""] = groupPick.value.split("\0");
      if (!state.groupBy.some((g) => g.tableAlias === tableAlias && g.column === column)) {
        state.groupBy.push({ tableAlias, column });
      }
      persist();
      render();
    });

    const groupChips = state.groupBy.map((g, idx) =>
      h(
        "span",
        { class: "rdb-qb-chip is-on" },
        `${g.tableAlias}.${g.column}`,
        h(
          "button",
          {
            class: "rdb-qb-chip-x",
            type: "button",
            ariaLabel: `Remove ${g.tableAlias}.${g.column}`,
            onClick: () => {
              state.groupBy.splice(idx, 1);
              persist();
              render();
            },
          },
          "×",
        ),
      ),
    );

    const orderRows = state.orderBy.map((ord) => {
      const colPick = select(colOpts, `${ord.tableAlias}\0${ord.column}`);
      colPick.addEventListener("change", () => {
        const [ta = "", col = ""] = colPick.value.split("\0");
        ord.tableAlias = ta;
        ord.column = col;
        persist();
        updateSqlPreview();
      });
      const dirPick = select(
        [
          ["ASC", "ASC"],
          ["DESC", "DESC"],
        ],
        ord.dir,
      );
      dirPick.addEventListener("change", () => {
        ord.dir = dirPick.value as "ASC" | "DESC";
        persist();
        updateSqlPreview();
      });
      return h(
        "div",
        { class: "rdb-qb-row" },
        colPick,
        dirPick,
        h(
          "button",
          {
            class: "btn btn-sm btn-ghost rdb-icon-button",
            type: "button",
            title: "Remove sort",
            onClick: () => {
              state.orderBy = state.orderBy.filter((x) => x.id !== ord.id);
              persist();
              render();
            },
          },
          icon("close", 12),
        ),
      );
    });

    const addOrderBtn = h(
      "button",
      {
        class: "btn btn-sm",
        type: "button",
        disabled: colOpts.length === 0,
        onClick: () => {
          const [ta = "", col = ""] = (colOpts[0]?.[0] ?? "").split("\0");
          state.orderBy.push({ id: qbId("o"), tableAlias: ta, column: col, dir: "ASC" });
          persist();
          render();
        },
      },
      icon("plus", 12),
      "Add sort",
    );

    const limitInput = h("input", {
      class: "input rdb-qb-num",
      type: "number",
      min: "0",
      placeholder: "no limit",
      value: state.limit !== null ? String(state.limit) : "",
    });
    limitInput.addEventListener("input", () => {
      const v = limitInput.value.trim();
      state.limit = v === "" ? null : Math.max(0, Number(v) || 0);
      persist();
      updateSqlPreview();
    });

    const offsetInput = h("input", {
      class: "input rdb-qb-num",
      type: "number",
      min: "0",
      placeholder: "0",
      value: state.offset !== null ? String(state.offset) : "",
    });
    offsetInput.addEventListener("input", () => {
      const v = offsetInput.value.trim();
      state.offset = v === "" ? null : Math.max(0, Number(v) || 0);
      persist();
      updateSqlPreview();
    });

    const clausesCard = h(
      "section",
      { class: "rdb-qb-card" },
      h("div", { class: "rdb-qb-card-head" }, h("strong", {}, "Filters, Grouping & Order"), h("span", { class: "rdb-grow" }), addWhereBtn, addOrderBtn),
      ...(whereRows.length ? [h("div", { class: "rdb-qb-stack" }, ...whereRows)] : []),
      h(
        "div",
        { class: "rdb-qb-row rdb-qb-group-row" },
        h("span", { class: "rdb-qb-kw" }, "GROUP BY"),
        ...groupChips,
        groupPick,
      ),
      ...(orderRows.length
        ? [h("div", { class: "rdb-qb-stack" }, h("span", { class: "rdb-qb-kw" }, "ORDER BY"), ...orderRows)]
        : []),
      h(
        "div",
        { class: "rdb-qb-row" },
        h("span", { class: "rdb-qb-kw" }, "LIMIT"),
        limitInput,
        h("span", { class: "rdb-qb-kw" }, "OFFSET"),
        offsetInput,
      ),
    );

    canvas.replaceChildren(tablesCard, columnsCard, clausesCard);
  }

  function renderResults(set: ResultSet): void {
    lastResult = set;
    resultTabs.replaceChildren(
      h(
        "button",
        {
          class: `rdb-strip-tab${resultMode === "table" ? " active" : ""}`,
          type: "button",
          onClick: () => {
            resultMode = "table";
            if (lastResult) renderResults(lastResult);
          },
        },
        `Table (${formatCount(set.rows.length)}${set.truncated ? "+" : ""})`,
      ),
      h(
        "button",
        {
          class: `rdb-strip-tab${resultMode === "json" ? " active" : ""}`,
          type: "button",
          onClick: () => {
            resultMode = "json";
            if (lastResult) renderResults(lastResult);
          },
        },
        "JSON",
      ),
      h("span", { class: "rdb-grow" }),
      h(
        "button",
        {
          class: "btn btn-sm btn-ghost",
          type: "button",
          onClick: () => {
            void navigator.clipboard?.writeText(toTsv(set.columns, set.rows)).then(() => ctx.toast.success("Copied TSV"));
          },
        },
        "Copy TSV",
      ),
      h(
        "button",
        {
          class: "btn btn-sm btn-ghost",
          type: "button",
          onClick: () => {
            const objs = set.rows.map((r) => Object.fromEntries(set.columns.map((c, i) => [c, r[i]])));
            void navigator.clipboard?.writeText(toMarkdownTable(set.columns, objs)).then(() => ctx.toast.success("Copied Markdown"));
          },
        },
        "Markdown",
      ),
      h(
        "button",
        {
          class: "btn btn-sm btn-ghost",
          type: "button",
          onClick: () => downloadText(`${state.base?.table || "query"}-result.csv`, toCsv(set.columns, set.rows), "text/csv"),
        },
        icon("download", 12),
        "CSV",
      ),
    );

    if (resultMode === "json") {
      const objs = set.rows.map((r) => Object.fromEntries(set.columns.map((c, i) => [c, r[i]])));
      resultBody.replaceChildren(h("pre", { class: "rdb-code-view rdb-qb-json" }, JSON.stringify(objs, null, 2)));
      return;
    }

    if (set.columns.length === 0) {
      resultBody.replaceChildren(h("div", { class: "rdb-empty-note" }, "0 rows returned."));
      return;
    }
    resultBody.replaceChildren(h("div", { class: "rdb-grid-wrap" }, resultGrid(set.columns, set.rows)));
  }

  async function runQuery(): Promise<void> {
    const sql = buildSelectSql(state, conn.engine);
    if (!sql || running) return;
    running = true;
    runBtn.disabled = true;
    clock.textContent = "Running…";
    try {
      const out = await api.query(conn.id, database, sql);
      clock.textContent = `${out.elapsedMs} ms`;
      const first = out.results[0];
      if (first) renderResults(first);
      else resultBody.replaceChildren(h("div", { class: "rdb-empty-note" }, "No result set."));
    } catch (error) {
      clock.textContent = "Failed";
      resultBody.replaceChildren(h("pre", { class: "rdb-error-box" }, errorText(error)));
    } finally {
      running = false;
      updateSqlPreview();
    }
  }

  async function saveCurrent(): Promise<void> {
    if (!o.onSaveQuery) return;
    const sql = buildSelectSql(state, conn.engine);
    if (!sql) return;
    const name = await promptDialog({
      title: "Save query",
      label: "Bookmark name",
      value: state.base ? `${state.base.table} query` : "Visual query",
      confirmLabel: "Save",
      within: ctx.root,
    });
    if (!name?.trim()) return;
    o.onSaveQuery(name.trim(), sql, conn.id, database);
    ctx.toast.success(`Saved “${name.trim()}”`);
  }

  el.addEventListener("keydown", (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
      event.preventDefault();
      void runQuery();
    }
  });

  dbSelect.addEventListener("change", () => {
    database = dbSelect.value;
    state = emptyBuilderState();
    persist();
    void refresh();
  });

  async function refresh(): Promise<void> {
    try {
      if (conn.engine !== "sqlite") {
        const dbs = await o.databases();
        if (!database || !dbs.includes(database)) database = dbs[0] ?? database;
        dbSelect.replaceChildren(...dbs.map((d) => h("option", { value: d }, d)));
        dbSelect.value = database;
      }
      map = await api.schemaMap(conn.id, database);
      render();
    } catch (error) {
      canvas.replaceChildren(h("pre", { class: "rdb-error-box" }, errorText(error)));
    }
  }

  void refresh();
  return { el, refresh };
}
