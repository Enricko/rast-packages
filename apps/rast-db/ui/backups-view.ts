// Backups of every connection: make one (pg_dump, mysqldump, or a copy of a
// SQLite file), restore it into any connection, keep it in File Station, or
// bring a dump in from there.

import type { AppContext } from "../../core/app";
import { h } from "../../core/dom";
import { formatBytes, formatDateTime } from "../../core/format";
import { confirmDialog, modal, pickFiles, pickFolder } from "../../core/ui";
import type { Backup, Connection, DbApi } from "./api";
import { downloadUrl, engineBadge, ENGINES, errorText, field, select } from "./common";

const WHAT: Record<string, string> = { all: "Structure and data", schema: "Structure only", data: "Data only" };

export interface BackupsViewOptions {
  ctx: AppContext;
  api: DbApi;
  connections: () => Connection[];
  databases: (conn: Connection) => Promise<string[]>;
  /** Where "Back up" starts (the connection and database chosen in the tree). */
  preset: () => { connectionId: string; database: string };
}

export function backupsView(o: BackupsViewOptions): { el: HTMLElement; refresh: () => Promise<void>; backUp: () => void } {
  const { ctx, api } = o;
  const body = h("tbody");
  const empty = h("div", { class: "rdb-empty-note" }, "Backups show here. Back up makes one from a connection's database; Add from Files brings in a .sql or .sql.gz dump.");
  const backUpButton = h("button", { class: "btn btn-sm btn-primary", type: "button", onClick: () => backUp() }, "Back up");
  const addButton = h("button", { class: "btn btn-sm", type: "button", onClick: () => void addFromFiles() }, "Add from Files");
  const table = h("table", { class: "rdb-grid rdb-backups" },
    h("thead", {}, h("tr", {}, h("th", {}, "Database"), h("th", {}, "From"), h("th", {}, "Content"), h("th", {}, "Made"), h("th", {}, "Size"), h("th", {}, "State"), h("th", {}, ""))),
    body,
  );
  const el = h("div", { class: "rdb-pane" },
    h("div", { class: "rdb-toolbar" }, backUpButton, addButton, h("span", { class: "rdb-grow" }), h("span", { class: "rdb-muted" }, "Kept with RAST DB Studio's own data; Save to Files copies one to a folder.")),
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
    try {
      const items = await api.backups();
      empty.hidden = items.length > 0;
      table.hidden = items.length === 0;
      body.replaceChildren(...items.flatMap(rows));
    } catch (error) {
      body.replaceChildren(h("tr", {}, h("td", {}, errorText(error))));
    }
  }

  function rows(b: Backup): HTMLElement[] {
    const state =
      b.status === "running" ? h("span", { class: "rdb-state running" }, "Running…")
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
      h("td", {}, WHAT[b.what] ?? b.what),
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
    const dbName = h("input", { class: "input", value: b.database, spellcheck: false });
    const create = h("input", { type: "checkbox" });
    const createRow = h("label", { class: "rdb-check" }, create, h("span", {}, "Make this database first"));
    const note = h("p", { class: "rdb-muted" });
    const sync = (): void => {
      const sqlite = b.engine === "sqlite";
      dbName.disabled = sqlite;
      createRow.hidden = sqlite;
      note.textContent = sqlite
        ? "The connection's SQLite file is replaced by the backup."
        : "The script runs in that database; its tables are made again, so tables with the same names should be empty or gone. A failure undoes the whole restore (PostgreSQL) or stops at the failing statement (MySQL).";
    };
    sync();
    modal({
      title: "Restore a backup",
      within: ctx.root,
      body: h("div", { class: "rdb-form" }, field("Into connection", connPick), field("Database", dbName), createRow, note),
      actions: [
        { label: "Cancel", variant: "ghost", onClick: (close) => close() },
        {
          label: "Restore",
          variant: "danger",
          keepOpen: true,
          onClick: async (close) => {
            const target = o.connections().find((c) => c.id === connPick.value);
            if (!target) return;
            if (target.readOnly) {
              note.textContent = `${target.name} is read-only.`;
              return;
            }
            if (target.kind === "production") {
              const ok = await confirmDialog({ title: "Restore on production?", message: `${target.name} is a production database.`, confirmLabel: "Restore", danger: true, requireTyped: dbName.value || target.name, within: ctx.root });
              if (!ok) return;
            }
            note.textContent = "Restoring…";
            try {
              const answer = await api.restoreBackup(b.id, connPick.value, dbName.value.trim(), create.checked);
              close();
              ctx.toast.success(`Restored into ${dbName.value || target.name}`);
              if (answer.notices) ctx.toast.info(answer.notices.slice(0, 300));
            } catch (error) {
              note.textContent = errorText(error);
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
  return { el, refresh, backUp };
}
