// Schema Diff & Migration SQL Generator tab:
// Pick Source (desired) and Target (current) databases across any connections,
// inspect added/changed/removed tables, columns, and foreign keys, and export
// or open the generated migration SQL directly on the target database.

import type { AppContext } from "../../core/app";
import { h } from "../../core/dom";
import { formatCount } from "../../core/format";
import type { Connection, DbApi } from "./api";
import { downloadText, errorText, icon } from "./common";
import { diffSchemas, generateMigrationSql, type SchemaDiffResult } from "./schema-diff";
import { tokenize } from "./sqltext";

export interface SchemaDiffViewOptions {
  ctx: AppContext;
  api: DbApi;
  connections: () => Connection[];
  databases: (conn: Connection) => Promise<string[]>;
  initialSourceConnId?: string;
  initialSourceDb?: string;
  onOpenSql: (connId: string, database: string, sql: string) => void;
}

export function schemaDiffView(o: SchemaDiffViewOptions): { el: HTMLElement; refresh: () => Promise<void> } {
  const { ctx, api } = o;
  let lastDiff: SchemaDiffResult | null = null;
  let targetConn: Connection | null = null;
  let targetDb = "";
  let generatedSql = "";

  const srcConnSel = h("select", { class: "input", ariaLabel: "Source connection" });
  const srcDbSel = h("select", { class: "input", ariaLabel: "Source database" });
  const tgtConnSel = h("select", { class: "input", ariaLabel: "Target connection" });
  const tgtDbSel = h("select", { class: "input", ariaLabel: "Target database" });
  const includeDrops = h("input", { type: "checkbox" });

  const compareBtn = h(
    "button",
    { class: "btn btn-sm btn-primary", type: "button", onClick: () => void runCompare() },
    icon("play", 12),
    "Compare",
  );
  const swapBtn = h(
    "button",
    {
      class: "btn btn-sm btn-ghost",
      type: "button",
      title: "Swap source and target",
      onClick: async () => {
        const sc = srcConnSel.value;
        const sd = srcDbSel.value;
        const tc = tgtConnSel.value;
        const td = tgtDbSel.value;
        srcConnSel.value = tc;
        tgtConnSel.value = sc;
        await Promise.all([fillDbs(srcConnSel, srcDbSel, td), fillDbs(tgtConnSel, tgtDbSel, sd)]);
        if (lastDiff) void runCompare();
      },
    },
    icon("sort", 13),
    "Swap",
  );

  const summaryBar = h("div", { class: "rdb-qb-chips" });
  const diffCards = h("div", { class: "rdb-diff-cards" });
  const sqlPre = h("pre", { class: "rdb-qb-sql rdb-diff-sql" });
  const copyBtn = h(
    "button",
    {
      class: "btn btn-sm btn-ghost",
      type: "button",
      disabled: true,
      onClick: () => void navigator.clipboard?.writeText(generatedSql).then(() => ctx.toast.success("Migration SQL copied")),
    },
    icon("copy", 12),
    "Copy SQL",
  );
  const downloadBtn = h(
    "button",
    {
      class: "btn btn-sm btn-ghost",
      type: "button",
      disabled: true,
      onClick: () => downloadText(`migration-${targetDb || "schema"}.sql`, generatedSql, "text/sql"),
    },
    icon("download", 12),
    "Download .sql",
  );
  const openSqlBtn = h(
    "button",
    {
      class: "btn btn-sm btn-primary",
      type: "button",
      disabled: true,
      onClick: () => {
        if (targetConn && generatedSql) o.onOpenSql(targetConn.id, targetDb, generatedSql);
      },
    },
    icon("terminal", 12),
    "Open on target",
  );

  const controls = h(
    "div",
    { class: "rdb-diff-controls" },
    h("div", { class: "rdb-diff-side" }, h("span", { class: "rdb-qb-kw" }, "SOURCE"), srcConnSel, srcDbSel),
    swapBtn,
    h("div", { class: "rdb-diff-side" }, h("span", { class: "rdb-qb-kw" }, "TARGET"), tgtConnSel, tgtDbSel),
    compareBtn,
  );

  const sqlPanel = h(
    "div",
    { class: "rdb-diff-sql-panel" },
    h(
      "div",
      { class: "rdb-toolbar" },
      h("strong", {}, "Generated Migration SQL"),
      h("label", { class: "rdb-check" }, includeDrops, h("span", {}, "Include DROP statements")),
      h("span", { class: "rdb-grow" }),
      copyBtn,
      downloadBtn,
      openSqlBtn,
    ),
    sqlPre,
  );

  const splitWrap = h("div", { class: "rdb-diff-split" }, h("div", { class: "rdb-diff-left" }, summaryBar, diffCards), sqlPanel);
  const el = h(
    "div",
    { class: "rdb-page rdb-diff-page" },
    h(
      "div",
      { class: "rdb-page-head" },
      h("div", { class: "rdb-grow" }, h("h2", {}, icon("properties", 16), "Schema Diff & Migration"), h("span", { class: "rdb-muted" }, "Compare Source (desired) against Target (current) to generate migration SQL")),
    ),
    controls,
    splitWrap,
  );

  async function fillDbs(connSel: HTMLSelectElement, dbSel: HTMLSelectElement, preferred?: string): Promise<void> {
    const c = o.connections().find((x) => x.id === connSel.value);
    if (!c) {
      dbSel.replaceChildren();
      return;
    }
    try {
      const dbs = await o.databases(c);
      dbSel.replaceChildren(...dbs.map((d) => h("option", { value: d }, d)));
      if (preferred && dbs.includes(preferred)) dbSel.value = preferred;
      else if (c.database && dbs.includes(c.database)) dbSel.value = c.database;
    } catch {
      dbSel.replaceChildren();
    }
  }

  srcConnSel.addEventListener("change", () => void fillDbs(srcConnSel, srcDbSel));
  tgtConnSel.addEventListener("change", () => void fillDbs(tgtConnSel, tgtDbSel));
  includeDrops.addEventListener("change", () => renderSql());

  function renderSql(): void {
    if (!lastDiff || !targetConn) {
      generatedSql = "";
      sqlPre.replaceChildren(h("span", { class: "rdb-muted" }, "-- Click Compare to generate migration SQL"));
      copyBtn.disabled = true;
      downloadBtn.disabled = true;
      openSqlBtn.disabled = true;
      return;
    }
    generatedSql = generateMigrationSql(lastDiff, targetConn.engine, { includeDrops: includeDrops.checked });
    const frag = document.createDocumentFragment();
    for (const tok of tokenize(generatedSql, targetConn.engine)) {
      if (tok.kind === "space" || tok.kind === "ident" || tok.kind === "op") frag.append(tok.text);
      else frag.append(h("span", { class: `rdb-tok-${tok.kind}` }, tok.text));
    }
    sqlPre.replaceChildren(frag);
    copyBtn.disabled = false;
    downloadBtn.disabled = false;
    openSqlBtn.disabled = false;
  }

  function renderDiff(): void {
    if (!lastDiff) return;
    summaryBar.replaceChildren(
      h("span", { class: "rdb-tag rdb-tag-ok" }, `+${formatCount(lastDiff.addedCount)} added`),
      h("span", { class: "rdb-tag rdb-tag-warn" }, `~${formatCount(lastDiff.changedCount)} modified`),
      h("span", { class: "rdb-tag rdb-tag-danger" }, `-${formatCount(lastDiff.removedCount)} target-only`),
      h("span", { class: "rdb-tag" }, `${formatCount(lastDiff.identicalCount)} identical`),
    );

    if (lastDiff.tables.length === 0) {
      diffCards.replaceChildren(h("div", { class: "rdb-empty-note" }, "Both schemas match — no differences found."));
      renderSql();
      return;
    }

    diffCards.replaceChildren(
      ...lastDiff.tables.map((d) => {
        const badgeClass =
          d.kind === "added" ? "rdb-tag rdb-tag-ok" : d.kind === "removed" ? "rdb-tag rdb-tag-danger" : "rdb-tag rdb-tag-warn";
        const items: HTMLElement[] = [];
        for (const c of d.addedColumns) {
          items.push(h("div", { class: "rdb-diff-line is-add" }, `+ ${c.name} `, h("code", {}, c.dataType)));
        }
        for (const c of d.changedColumns) {
          items.push(h("div", { class: "rdb-diff-line is-mod" }, `~ ${c.name}: `, h("code", {}, c.fromType), " → ", h("code", {}, c.toType)));
        }
        for (const c of d.removedColumns) {
          items.push(h("div", { class: "rdb-diff-line is-del" }, `- ${c.name} `, h("code", {}, c.dataType)));
        }
        for (const fk of d.addedFks) {
          items.push(h("div", { class: "rdb-diff-line is-add" }, `+ FK ${fk.name || fk.columns.join(",")} → ${fk.refTable}(${fk.refColumns.join(",")})`));
        }
        for (const fk of d.removedFks) {
          items.push(h("div", { class: "rdb-diff-line is-del" }, `- FK ${fk.name}`));
        }
        return h(
          "div",
          { class: "rdb-qb-card rdb-diff-card" },
          h("div", { class: "rdb-qb-card-head" }, h("span", { class: badgeClass }, d.kind.toUpperCase()), h("strong", {}, d.table)),
          ...(items.length ? [h("div", { class: "rdb-diff-lines" }, ...items)] : []),
        );
      }),
    );
    renderSql();
  }

  async function runCompare(): Promise<void> {
    const sc = o.connections().find((x) => x.id === srcConnSel.value);
    const tc = o.connections().find((x) => x.id === tgtConnSel.value);
    const sd = srcDbSel.value;
    const td = tgtDbSel.value;
    if (!sc || !tc || !sd || !td) {
      ctx.toast.error("Choose both Source and Target connections and databases");
      return;
    }
    compareBtn.disabled = true;
    diffCards.replaceChildren(h("div", { class: "rdb-empty-note" }, "Comparing schemas…"));
    try {
      const [srcMap, tgtMap] = await Promise.all([api.schemaMap(sc.id, sd), api.schemaMap(tc.id, td)]);
      const srcSchema = sc.engine === "postgres" ? "public" : "";
      const tgtSchema = tc.engine === "postgres" ? "public" : "";
      lastDiff = diffSchemas(srcMap, tgtMap, srcSchema, tgtSchema);
      targetConn = tc;
      targetDb = td;
      renderDiff();
    } catch (err) {
      diffCards.replaceChildren(h("pre", { class: "rdb-error-box" }, errorText(err)));
    } finally {
      compareBtn.disabled = false;
    }
  }

  async function refresh(): Promise<void> {
    const conns = o.connections();
    const opts = conns.map((c) => h("option", { value: c.id }, `${c.name} (${c.engine})`));
    srcConnSel.replaceChildren(...opts);
    tgtConnSel.replaceChildren(...conns.map((c) => h("option", { value: c.id }, `${c.name} (${c.engine})`)));
    if (o.initialSourceConnId && conns.some((c) => c.id === o.initialSourceConnId)) {
      srcConnSel.value = o.initialSourceConnId;
    }
    if (conns.length > 1) {
      const other = conns.find((c) => c.id !== srcConnSel.value);
      if (other) tgtConnSel.value = other.id;
    }
    await Promise.all([fillDbs(srcConnSel, srcDbSel, o.initialSourceDb), fillDbs(tgtConnSel, tgtDbSel)]);
  }

  renderSql();
  void refresh();
  return { el, refresh };
}
