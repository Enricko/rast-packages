// Live Sessions & Active Queries Monitor tab:
// Shows active client connections/queries (pg_stat_activity / PROCESSLIST),
// auto-refresh interval, SQL detail preview, and 1-click Cancel / Terminate.

import type { AppContext } from "../../core/app";
import { h } from "../../core/dom";
import { formatCount } from "../../core/format";
import { confirmDialog, modal } from "../../core/ui";
import type { Connection, DbApi, DbSession } from "./api";
import { errorText, icon, select } from "./common";

export interface SessionsViewOptions {
  ctx: AppContext;
  api: DbApi;
  conn: Connection;
}

export interface SessionsView {
  el: HTMLElement;
  refresh: () => Promise<void>;
  destroy: () => void;
}

function fmtDuration(secs: number): string {
  if (secs < 60) return `${secs}s`;
  const m = Math.floor(secs / 60);
  const s = secs % 60;
  if (m < 60) return `${m}m ${s}s`;
  const hr = Math.floor(m / 60);
  return `${hr}h ${m % 60}m`;
}

export function sessionsView(o: SessionsViewOptions): SessionsView {
  const { ctx, api, conn } = o;
  let items: DbSession[] = [];
  let supported = true;
  let note = "";
  let timer = 0;

  const searchInput = h("input", {
    class: "input rdb-search",
    type: "search",
    placeholder: "Filter by user, db, state, or SQL…",
    ariaLabel: "Filter sessions",
  });
  const activeOnly = h("input", { type: "checkbox" });
  const autoPick = select(
    [
      ["0", "Manual"],
      ["2000", "Every 2s"],
      ["5000", "Every 5s"],
      ["15000", "Every 15s"],
    ],
    "5000",
  );
  const summary = h("span", { class: "rdb-muted" });
  const refreshBtn = h(
    "button",
    { class: "btn btn-sm btn-ghost", type: "button", onClick: () => void refresh() },
    icon("refresh", 13),
    "Refresh",
  );

  const toolbar = h(
    "div",
    { class: "rdb-toolbar" },
    searchInput,
    h("label", { class: "rdb-check" }, activeOnly, h("span", {}, "Active only")),
    h("span", { class: "rdb-grow" }),
    summary,
    autoPick,
    refreshBtn,
  );

  const listWrap = h("div", { class: "rdb-grid-wrap rdb-sessions-wrap" });
  const el = h(
    "div",
    { class: "rdb-page rdb-sessions-page" },
    h(
      "div",
      { class: "rdb-page-head" },
      h("div", { class: "rdb-grow" }, h("h2", {}, icon("activity", 16), `Sessions · ${conn.name}`), h("span", { class: "rdb-muted" }, "Live database connections and running queries")),
    ),
    toolbar,
    listWrap,
  );

  function setTimer(): void {
    window.clearInterval(timer);
    timer = 0;
    const ms = Number(autoPick.value);
    if (ms > 0) {
      timer = window.setInterval(() => void refresh(), ms);
    }
  }
  autoPick.addEventListener("change", setTimer);

  async function stopSession(s: DbSession, terminate: boolean): Promise<void> {
    if (conn.readOnly) {
      ctx.toast.error(`${conn.name} is read-only`);
      return;
    }
    const verb = terminate ? "Terminate connection" : "Cancel query";
    const ok = await confirmDialog({
      title: `${verb} (PID ${s.pid})?`,
      message: terminate
        ? `Force-disconnect session ${s.pid} (${s.user || "user"} on ${s.database || "server"})?`
        : `Send cancel signal to the running query in session ${s.pid}?`,
      confirmLabel: verb,
      danger: terminate,
      within: ctx.root,
    });
    if (!ok) return;
    try {
      await api.killSession(conn.id, s.pid, terminate);
      ctx.toast.success(`${verb} sent to PID ${s.pid}`);
      void refresh();
    } catch (err) {
      ctx.toast.error(errorText(err));
    }
  }

  function inspectSql(s: DbSession): void {
    modal({
      title: `Session PID ${s.pid} · ${s.user || "unknown"}`,
      within: ctx.root,
      wide: true,
      body: h(
        "div",
        { class: "rdb-form" },
        h(
          "div",
          { class: "rdb-qb-chips" },
          h("span", { class: "rdb-tag" }, `State: ${s.state || "—"}`),
          ...(s.database ? [h("span", { class: "rdb-tag" }, `DB: ${s.database}`)] : []),
          ...(s.client ? [h("span", { class: "rdb-tag" }, `Client: ${s.client}`)] : []),
          h("span", { class: "rdb-tag" }, `Duration: ${fmtDuration(s.durationSecs)}`),
        ),
        h("pre", { class: "rdb-code-view rdb-qb-json" }, s.query || "(no query)"),
      ),
      actions: [
        {
          label: "Copy SQL",
          variant: "ghost",
          onClick: () => void navigator.clipboard?.writeText(s.query).then(() => ctx.toast.success("Copied")),
        },
        { label: "Close", variant: "primary", onClick: (close) => close() },
      ],
    });
  }

  function draw(): void {
    if (!supported) {
      summary.textContent = "";
      listWrap.replaceChildren(h("div", { class: "rdb-empty-note" }, note || "Sessions are not available for this engine."));
      return;
    }
    const q = searchInput.value.trim().toLowerCase();
    const filtered = items.filter((s) => {
      if (activeOnly.checked && (s.state === "idle" || s.state === "")) return false;
      if (!q) return true;
      return (
        String(s.pid).includes(q) ||
        s.user.toLowerCase().includes(q) ||
        s.database.toLowerCase().includes(q) ||
        s.state.toLowerCase().includes(q) ||
        s.query.toLowerCase().includes(q)
      );
    });
    const activeCount = items.filter((s) => s.state && s.state !== "idle").length;
    summary.textContent = `${formatCount(items.length)} total · ${formatCount(activeCount)} active`;

    if (filtered.length === 0) {
      listWrap.replaceChildren(h("div", { class: "rdb-empty-note" }, "No matching sessions."));
      return;
    }

    listWrap.replaceChildren(
      h(
        "table",
        { class: "rdb-grid rdb-sessions-table" },
        h(
          "thead",
          {},
          h(
            "tr",
            {},
            h("th", { class: "num" }, "PID"),
            h("th", {}, "User"),
            h("th", {}, "Database"),
            h("th", {}, "State"),
            h("th", { class: "num" }, "Time"),
            h("th", {}, "Query"),
            h("th", {}, "Actions"),
          ),
        ),
        h(
          "tbody",
          {},
          ...filtered.map((s) => {
            const isActive = Boolean(s.state && s.state !== "idle");
            const stateClass = s.state.includes("transaction")
              ? "rdb-tag rdb-tag-warn"
              : isActive
                ? "rdb-tag rdb-tag-ok"
                : "rdb-tag";
            const queryCell = h(
              "td",
              {
                class: "rdb-session-sql",
                title: s.query || "",
                onClick: () => {
                  if (s.query) inspectSql(s);
                },
              },
              s.query ? (s.query.length > 110 ? `${s.query.slice(0, 110)}…` : s.query) : h("span", { class: "rdb-muted" }, "—"),
            );
            return h(
              "tr",
              { class: s.isSelf ? "rdb-session-self" : "" },
              h("td", { class: "num rdb-mono" }, String(s.pid), s.isSelf ? h("span", { class: "rdb-tag" }, "self") : ""),
              h("td", {}, s.user || "—"),
              h("td", {}, s.database || "—"),
              h("td", {}, h("span", { class: stateClass }, s.state || "idle"), s.waitEvent ? h("span", { class: "rdb-muted" }, ` · ${s.waitEvent}`) : ""),
              h("td", { class: "num rdb-mono" }, fmtDuration(s.durationSecs)),
              queryCell,
              h(
                "td",
                { class: "rdb-session-actions" },
                ...(s.isSelf || conn.readOnly
                  ? [h("span", { class: "rdb-muted" }, "—")]
                  : [
                      h(
                        "button",
                        { class: "btn btn-sm btn-ghost", type: "button", title: "Cancel running query", onClick: () => void stopSession(s, false) },
                        "Cancel",
                      ),
                      h(
                        "button",
                        { class: "btn btn-sm btn-ghost rdb-bad", type: "button", title: "Terminate session", onClick: () => void stopSession(s, true) },
                        "Kill",
                      ),
                    ]),
              ),
            );
          }),
        ),
      ),
    );
  }

  searchInput.addEventListener("input", draw);
  activeOnly.addEventListener("change", draw);

  async function refresh(): Promise<void> {
    try {
      const res = await api.sessions(conn.id);
      supported = res.supported;
      note = res.note;
      items = res.items;
      draw();
    } catch (err) {
      listWrap.replaceChildren(h("pre", { class: "rdb-error-box" }, errorText(err)));
    }
  }

  setTimer();
  void refresh();
  return {
    el,
    refresh,
    destroy: () => {
      window.clearInterval(timer);
    },
  };
}
