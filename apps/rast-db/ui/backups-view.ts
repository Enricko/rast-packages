// Backups of every connection: make one (pg_dump, mysqldump, or a copy of a
// SQLite file), restore it into any connection, keep it in File Station, or
// bring a dump in from there. Backups and restores run on the server by
// themselves; the page follows them live.

import type { AppContext } from "../../core/app";
import { h } from "../../core/dom";
import { formatBytes, formatDateTime } from "../../core/format";
import { confirmDialog, modal, pickFiles, pickFolder } from "../../core/ui";
import type { Backup, Connection, DbApi, Restore } from "./api";
import { downloadUrl, engineBadge, ENGINES, errorText, field, select } from "./common";
import { keepText, restoreState, targetState, targetText, tookText, type TargetState } from "./restore-plan";

const WHAT: Record<string, string> = { all: "Structure and data", schema: "Structure only", data: "Data only" };

export interface BackupsViewOptions {
  ctx: AppContext;
  api: DbApi;
  connections: () => Connection[];
  databases: (conn: Connection) => Promise<string[]>;
  /** Where "Back up" starts (the connection and database chosen in the tree). */
  preset: () => { connectionId: string; database: string };
}

export interface BackupsView {
  el: HTMLElement;
  refresh: () => Promise<void>;
  /** Only the restores: they say how far they are every other second. */
  refreshRestores: () => Promise<void>;
  backUp: () => void;
}

export function backupsView(o: BackupsViewOptions): BackupsView {
  const { ctx, api } = o;
  const body = h("tbody");
  const empty = h("div", { class: "rdb-empty-note" }, "Backups show here. Back up makes one from a connection's database; Add from Files brings in a .sql or .sql.gz dump.");
  const backUpButton = h("button", { class: "btn btn-sm btn-primary", type: "button", onClick: () => backUp() }, "Back up");
  const addButton = h("button", { class: "btn btn-sm", type: "button", onClick: () => void addFromFiles() }, "Add from Files");
  const table = h("table", { class: "rdb-grid rdb-backups" },
    h("thead", {}, h("tr", {}, h("th", {}, "Database"), h("th", {}, "From"), h("th", {}, "Content"), h("th", {}, "Made"), h("th", {}, "Size"), h("th", {}, "State"), h("th", {}, ""))),
    body,
  );
  const restoreRows = h("div", { class: "rdb-restore-list" });
  const restores = h("section", { class: "rdb-section", hidden: true }, h("div", { class: "rdb-section-title" }, h("h3", {}, "Restores")), restoreRows);
  const el = h("div", { class: "rdb-pane" },
    h("div", { class: "rdb-toolbar" }, backUpButton, addButton, h("span", { class: "rdb-grow" }), h("span", { class: "rdb-muted" }, "Kept with RAST DB Studio's own data; Save to Files copies one to a folder.")),
    restores,
    h("div", { class: "rdb-grid-wrap rdb-grid-auto" }, table),
    empty,
  );

  const connectionPick = (value: string, onlyEngine?: string): HTMLSelectElement =>
    select(
      o.connections()
        .filter((c) => !onlyEngine || c.engine === onlyEngine)
        .map((c) => [c.id, `${c.name} (${ENGINES[c.engine].short})`]),
      value,
    );

  async function refresh(): Promise<void> {
    void refreshRestores();
    try {
      const items = await api.backups();
      empty.hidden = items.length > 0;
      table.hidden = items.length === 0;
      body.replaceChildren(...items.flatMap(rows));
    } catch (error) {
      body.replaceChildren(h("tr", {}, h("td", {}, errorText(error))));
    }
  }

  let drawn = "";
  async function refreshRestores(): Promise<void> {
    let items: Restore[];
    try {
      items = await api.restores();
    } catch {
      return;
    }
    // Only what changed: a Stop button stays the same one while it is clicked.
    const next = JSON.stringify(items);
    if (next === drawn) return;
    drawn = next;
    restores.hidden = items.length === 0;
    const there = new Map([...restoreRows.children].map((row) => [(row as HTMLElement).dataset["id"], row as HTMLElement]));
    restoreRows.replaceChildren(...items.map((r) => {
      const shown = there.get(r.id);
      if (shown && shown.dataset["status"] === r.status) {
        follow(shown, r);
        return shown;
      }
      return restoreRow(r);
    }));
  }

  /** Bring a row up to date with a restore that goes on. */
  function follow(row: HTMLElement, r: Restore): void {
    const state = row.querySelector(".rdb-state");
    if (state) state.textContent = restoreState(r);
    const bar = row.querySelector("progress");
    if (!bar) return;
    bar.max = 100;
    if (r.step === "restoring" && r.percent > 0) bar.value = r.percent;
    else bar.removeAttribute("value");
  }

  function restoreRow(r: Restore): HTMLElement {
    const tone = r.status === "running" ? "running" : r.status === "done" ? "ok" : r.status === "failed" ? "bad" : "";
    const what = h("span", { class: "rdb-restore-what" }, engineBadge(r.engine), ` ${r.backupDatabase || "main"} into `, h("b", {}, r.engine === "sqlite" ? r.connectionName : r.database), r.engine === "sqlite" ? "" : ` on ${r.connectionName}`);
    const when = h("span", { class: "rdb-muted", title: r.user ? `by ${r.user}` : "" },
      formatDateTime(r.createdAt * 1000), r.status === "done" && r.finishedAt ? ` · took ${tookText(r.finishedAt - r.createdAt)}` : "");
    const stop = h("button", { class: "btn btn-sm", type: "button", onClick: () => void stopRestore(r) }, "Stop");
    const clear = h("button", { class: "btn btn-sm btn-ghost", type: "button", title: "Take it off this list", onClick: () => void api.forgetRestore(r.id).then(refreshRestores).catch((e) => ctx.toast.error(errorText(e))) }, "Clear");
    const row = h("div", { class: "rdb-restore" },
      h("div", { class: "rdb-restore-line" }, what, h("span", { class: `rdb-state ${tone}`, role: "status" }), h("span", { class: "rdb-grow" }), when, r.status === "running" ? stop : clear),
    );
    row.dataset["id"] = r.id;
    row.dataset["status"] = r.status;
    if (r.status === "running") row.append(h("progress", { class: "rdb-progress", ariaLabel: "How much of the backup is in" }));
    if (r.status === "failed" && r.error) row.append(h("pre", { class: "rdb-error-box" }, r.error));
    if (r.status === "cancelled" && r.error) row.append(h("p", { class: "rdb-muted" }, r.error));
    if (r.status === "done" && r.notices) row.append(h("details", {}, h("summary", { class: "rdb-muted" }, "What the database said"), h("pre", { class: "rdb-plan" }, r.notices)));
    follow(row, r);
    return row;
  }

  async function stopRestore(r: Restore): Promise<void> {
    const into = r.database || r.connectionName;
    const ok = await confirmDialog({
      title: "Stop this restore?",
      message:
        r.step === "starting" || r.step === "saving" ? `${into} stays as it is.`
        : r.engine === "mysql" ? `${into} keeps the part that went in so far.${r.savedAs ? " What it had before is in the backup made first." : ""}`
        : `${into} goes back to what it had before.`,
      confirmLabel: "Stop the restore",
      danger: true,
      within: ctx.root,
    });
    if (!ok) return;
    try {
      await api.cancelRestore(r.id);
    } catch (error) {
      ctx.toast.error(errorText(error));
    }
    await refreshRestores();
  }

  function rows(b: Backup): HTMLElement[] {
    const state =
      b.status === "running" ? h("span", { class: "rdb-state running" }, b.imported ? "Adding…" : "Running…")
      : b.status === "done" ? h("span", { class: "rdb-state ok" }, b.imported ? "Added" : "Ready")
      : b.status === "cancelled" ? h("span", { class: "rdb-state" }, "Stopped")
      : h("span", { class: "rdb-state bad", title: b.error }, "Failed");
    const actions = h("div", { class: "rdb-row-actions" });
    if (b.status === "running") {
      actions.append(h("button", { class: "btn btn-sm", type: "button", onClick: () => void api.cancelBackup(b.id).catch((e) => ctx.toast.error(errorText(e))) }, "Stop"));
    } else if (b.status === "done") {
      actions.append(
        h("button", { class: "btn btn-sm", type: "button", onClick: () => restore(b) }, "Restore"),
        h("button", { class: "btn btn-sm", type: "button", onClick: () => void save(b) }, "Save to Files"),
        h("button", { class: "btn btn-sm", type: "button", onClick: () => downloadUrl(api.downloadUrl(b.id)) }, "Download"),
      );
    }
    if (b.status !== "running") {
      actions.append(h("button", { class: "btn btn-sm btn-ghost", type: "button", ariaLabel: "Delete backup", title: "Delete", onClick: () => void remove(b) }, "Delete"));
    }
    const tr = h("tr", {},
      h("td", {}, engineBadge(b.engine), " ", b.database || "main"),
      h("td", {}, b.connectionName),
      h("td", {}, WHAT[b.what] ?? b.what, b.beforeRestore ? h("span", { class: "rdb-muted" }, " · before a restore") : ""),
      h("td", { title: b.user ? `by ${b.user}` : "" }, formatDateTime(b.createdAt * 1000)),
      h("td", {}, b.size ? formatBytes(b.size) : ""),
      h("td", {}, state),
      h("td", {}, actions),
    );
    if (b.status === "failed" && b.error) {
      const failure = h("tr", { class: "rdb-backup-error" }, h("td", {}, h("pre", { class: "rdb-error-box" }, b.error)));
      (failure.firstElementChild as HTMLTableCellElement).colSpan = 7;
      return [tr, failure];
    }
    return [tr];
  }

  function backUp(): void {
    if (o.connections().length === 0) {
      ctx.toast.info("Add a connection first");
      return;
    }
    const preset = o.preset();
    const connPick = connectionPick(preset.connectionId || o.connections()[0]?.id || "");
    const dbPick = h("select", { class: "input" });
    const what = select(Object.entries(WHAT), "all");
    const note = h("p", { class: "rdb-muted" });
    const fill = async (): Promise<void> => {
      const conn = o.connections().find((c) => c.id === connPick.value);
      if (!conn) return;
      note.textContent = conn.engine === "sqlite" ? "A copy of the whole SQLite file." : conn.engine === "postgres" ? "Made with pg_dump as a SQL script, gzipped." : "Made with mysqldump as a SQL script, gzipped.";
      what.disabled = conn.engine === "sqlite";
      try {
        const names = await o.databases(conn);
        dbPick.replaceChildren(...names.map((n) => h("option", { value: n }, n)));
        if (preset.connectionId === conn.id && names.includes(preset.database)) dbPick.value = preset.database;
      } catch (error) {
        dbPick.replaceChildren();
        note.textContent = errorText(error);
      }
    };
    connPick.addEventListener("change", () => void fill());
    void fill();
    modal({
      title: "Back up a database",
      within: ctx.root,
      body: h("div", { class: "rdb-form" }, field("Connection", connPick), field("Database", dbPick), field("Content", what), note),
      actions: [
        { label: "Cancel", variant: "ghost", onClick: (close) => close() },
        {
          label: "Back up",
          variant: "primary",
          keepOpen: true,
          onClick: async (close) => {
            try {
              await api.startBackup(connPick.value, dbPick.value, what.disabled ? "all" : what.value);
              close();
              await refresh();
            } catch (error) {
              note.textContent = errorText(error);
            }
          },
        },
      ],
    });
  }

  function restore(b: Backup): void {
    const sameEngine = o.connections().filter((c) => c.engine === b.engine);
    if (sameEngine.length === 0) {
      ctx.toast.error(`Add a ${ENGINES[b.engine].label} connection to restore this backup into`);
      return;
    }
    const connPick = connectionPick(sameEngine.some((c) => c.id === b.connectionId) ? b.connectionId : (sameEngine[0]?.id ?? ""), b.engine);
    const sqlite = b.engine === "sqlite";
    const listId = `rdb-restore-${b.id}`;
    const names = h("datalist", { id: listId });
    const dbName = h("input", { class: "input", value: b.database, spellcheck: false });
    dbName.setAttribute("list", listId);
    const there = h("p", { class: "rdb-muted", role: "status" });
    const replace = h("input", { type: "radio", name: listId, checked: true });
    const keep = h("input", { type: "radio", name: listId });
    const saveFirst = h("input", { type: "checkbox", checked: true });
    const option = (input: HTMLInputElement, label: string, text: string): HTMLElement =>
      h("label", { class: "rdb-option" }, input, h("span", {}, h("b", {}, label), h("span", { class: "rdb-field-hint" }, text)));
    const saveRow = h("label", { class: "rdb-check" }, saveFirst, h("span", {}, "Back up what is there first"));
    const full = h("div", { class: "rdb-form", hidden: true },
      ...(sqlite ? [] : [h("div", { class: "rdb-options", role: "radiogroup", ariaLabel: "What is in the database now" },
        option(replace, "Replace everything in it", "Its tables and everything else in it go, then the backup goes in."),
        option(keep, "Keep the other tables", keepText(b.engine)))]),
      saveRow,
    );
    const note = h("p", { class: "rdb-bad", role: "alert", hidden: true });
    const say = (text: string): void => {
      note.textContent = text;
      note.hidden = !text;
    };

    let state: TargetState = "unknown";
    let turn = 0;
    /** What the chosen database has now decides what there is to choose. */
    const look = async (): Promise<void> => {
      const mine = ++turn;
      const conn = o.connections().find((c) => c.id === connPick.value);
      if (!conn) return;
      say("");
      if (sqlite) {
        state = "full";
        full.hidden = false;
        there.textContent = `The file of ${conn.name} is replaced by the backup.`;
        return;
      }
      const db = dbName.value.trim();
      const show = (next: TargetState, tables: number | null): void => {
        state = next;
        full.hidden = next !== "full";
        there.textContent = targetText(db, next, tables);
      };
      show("unknown", null);
      try {
        const databases = await o.databases(conn);
        if (mine !== turn) return;
        names.replaceChildren(...databases.map((n) => h("option", { value: n })));
        const tables = databases.includes(db) ? (await api.tables(conn.id, db)).length : null;
        if (mine === turn) show(targetState(db, databases, tables), tables);
      } catch (error) {
        if (mine === turn) there.textContent = errorText(error);
      }
    };
    let typing = 0;
    dbName.addEventListener("input", () => {
      window.clearTimeout(typing);
      state = "unknown";
      typing = window.setTimeout(() => void look(), 300);
    });
    connPick.addEventListener("change", () => void look());
    void look();

    modal({
      title: "Restore a backup",
      within: ctx.root,
      body: h("div", { class: "rdb-form" }, field("Into connection", connPick), ...(sqlite ? [] : [field("Database", dbName), names]), there, full, note),
      actions: [
        { label: "Cancel", variant: "ghost", onClick: (close) => close() },
        {
          label: "Restore",
          variant: "danger",
          keepOpen: true,
          onClick: async (close) => {
            const target = o.connections().find((c) => c.id === connPick.value);
            if (!target) return;
            if (target.readOnly) return say(`${target.name} is read-only.`);
            const db = dbName.value.trim();
            if (!sqlite && !db) return say("Type the database's name.");
            // Typed a moment ago: what is there decides what happens to it.
            if (state === "unknown") {
              window.clearTimeout(typing);
              await look();
              if (state === "unknown") return;
              if (state === "full") return say(`${db} has tables: choose what happens to them, then restore.`);
            }
            if (target.kind === "production") {
              const ok = await confirmDialog({ title: "Restore on production?", message: `${target.name} is a production database.`, confirmLabel: "Restore", danger: true, requireTyped: db || target.name, within: ctx.root });
              if (!ok) return;
            }
            say("");
            try {
              await api.restoreBackup(b.id, target.id, db, { replace: sqlite || (state === "full" && replace.checked), saveFirst: state === "full" && saveFirst.checked });
              close();
              await refreshRestores();
              el.scrollTop = 0;
            } catch (error) {
              say(errorText(error));
            }
          },
        },
      ],
    });
  }

  async function save(b: Backup): Promise<void> {
    const dir = await pickFolder(ctx, { title: "Save the backup in", confirmLabel: "Save here", writable: true });
    if (!dir) return;
    try {
      const path = await api.saveBackup(b.id, dir);
      ctx.toast.success(`Saved as ${path}`);
    } catch (error) {
      ctx.toast.error(errorText(error));
    }
  }

  async function remove(b: Backup): Promise<void> {
    const ok = await confirmDialog({ title: "Delete this backup?", message: `${b.database || "main"} from ${b.connectionName}, ${formatDateTime(b.createdAt * 1000)}`, confirmLabel: "Delete", danger: true, within: ctx.root });
    if (!ok) return;
    try {
      await api.deleteBackup(b.id);
      await refresh();
    } catch (error) {
      ctx.toast.error(errorText(error));
    }
  }

  async function addFromFiles(): Promise<void> {
    if (o.connections().length === 0) {
      ctx.toast.info("Add a connection first: a dump belongs to one");
      return;
    }
    const files = await pickFiles(ctx, { title: "Choose a dump", accept: [".sql", ".gz", ".db", ".sqlite", ".sqlite3"] });
    const file = files[0];
    if (!file) return;
    const connPick = connectionPick(o.preset().connectionId || o.connections()[0]?.id || "");
    const dbName = h("input", { class: "input", value: file.name.replace(/\.(sql|sqlite3?|db)(\.gz)?$/i, ""), spellcheck: false });
    const note = h("p", { class: "rdb-muted" }, `${file.name} · ${formatBytes(file.size)}. Restore puts it into a database afterwards.`);
    modal({
      title: "Add a dump",
      within: ctx.root,
      body: h("div", { class: "rdb-form" }, field("For connection", connPick, "Which engine the dump is for"), field("Database", dbName), note),
      actions: [
        { label: "Cancel", variant: "ghost", onClick: (close) => close() },
        {
          label: "Add",
          variant: "primary",
          keepOpen: true,
          onClick: async (close) => {
            note.textContent = "Adding…";
            try {
              await api.importBackup(file.path, connPick.value, dbName.value.trim());
              close();
              await refresh();
            } catch (error) {
              note.textContent = errorText(error);
            }
          },
        },
      ],
    });
  }

  void refresh();
  return { el, refresh, refreshRestores, backUp };
}
