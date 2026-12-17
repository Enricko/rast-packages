// RAST DB Studio — Lightweight pure-Rust DBeaver-style database workbench.
// Auto-connects to this server's MySQL & PostgreSQL via RAST host API and
// supports custom PostgreSQL, MySQL/MariaDB, and SQLite connections.

const API = "/api/db";
const SVG_NS = "http://www.w3.org/2000/svg";

const ENGINE_META = {
  postgres: {
    label: "PostgreSQL",
    short: "PG",
    port: 5432,
    user: "postgres",
    db: "postgres",
    tone: "is-pg",
    types: ["BIGINT", "INTEGER", "VARCHAR(255)", "TEXT", "BOOLEAN", "TIMESTAMPTZ", "DATE", "NUMERIC(12,2)", "JSONB", "UUID"],
  },
  mysql: {
    label: "MySQL / MariaDB",
    short: "MySQL",
    port: 3306,
    user: "root",
    db: "",
    tone: "is-my",
    types: ["BIGINT", "INT", "VARCHAR(255)", "TEXT", "TINYINT(1)", "DATETIME", "TIMESTAMP", "DATE", "DECIMAL(12,2)", "JSON"],
  },
  sqlite: {
    label: "SQLite",
    short: "SQLite",
    port: 0,
    user: "",
    db: "main",
    tone: "is-sq",
    types: ["INTEGER", "TEXT", "REAL", "BLOB", "NUMERIC"],
  },
};

function fmtBytes(bytes) {
  if (bytes == null || !Number.isFinite(bytes)) return "—";
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = bytes / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v.toFixed(v >= 10 ? 0 : 1)} ${units[i]}`;
}

function dbLogoSvg(size = 26) {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("aria-hidden", "true");
  svg.innerHTML =
    `<defs><linearGradient id="rdb-lg" x1="2" y1="2" x2="22" y2="22" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#3B82F6"/><stop offset="100%" stop-color="#6366F1"/></linearGradient></defs>` +
    `<rect x="1.5" y="1.5" width="21" height="21" rx="5.2" fill="url(#rdb-lg)"/>` +
    `<ellipse cx="12" cy="7.6" rx="5.6" ry="2.2" fill="none" stroke="#FFFFFF" stroke-width="1.6"/>` +
    `<path d="M6.4 7.6v8.8c0 1.2 2.5 2.2 5.6 2.2s5.6-1 5.6-2.2V7.6" fill="none" stroke="#FFFFFF" stroke-width="1.6"/>` +
    `<path d="M6.4 12c0 1.2 2.5 2.2 5.6 2.2s5.6-1 5.6-2.2" fill="none" stroke="#C7D2FE" stroke-width="1.4"/>`;
  return svg;
}

export function mount(ctx, sdk) {
  const { h } = sdk.dom;
  const { iconSvg } = sdk.icons;
  const { confirmDialog, modal } = sdk.ui;
  const errMsg = (e) => sdk.api?.apiErrorMessage?.(e) ?? String(e?.message ?? e);
  ctx.setTitle?.("RAST DB Studio");

  const root = h("div", { class: "rdb" });
  ctx.root.replaceChildren(root);

  let disposed = false;
  let discovery = { postgresListening: false, mysqlListening: false, sqliteFiles: [] };
  let connections = [];
  // DBeaver tree state
  const expandedConns = new Set(); // connId
  const expandedDbs = new Set(); // `${connId}::${db}`
  const dbsByConn = new Map(); // connId -> DatabaseInfo[]
  const tablesByDb = new Map(); // `${connId}::${db}` -> TableInfo[]
  const connErrors = new Map(); // connId -> string

  let activeConnId = null;
  let activeDb = "";
  let activeTable = null; // { schema, name, kind }
  let treeFilter = "";
  let tab = "browse"; // "browse" | "structure" | "sql" | "databases"
  let rowsPage = null;
  let rowLimit = 50;
  let rowOffset = 0;
  let orderBy = "";
  let orderDir = "asc";
  let rowSearch = "";
  let structure = null;
  let sqlDraft = "";
  let queryResult = null;
  let queryError = "";
  let queryRunning = false;
  let history = [];
  let loadingArea = false;
  let areaError = "";
  let syncingLocal = false;

  const activeConn = () => connections.find((c) => c.id === activeConnId) || null;
  const dbKey = (connId, db) => `${connId}::${db}`;

  async function init() {
    loadingArea = true;
    render();
    try {
      const [disc, conns, hist] = await Promise.all([
        ctx.api.get(`${API}/discover`),
        ctx.api.get(`${API}/connections`),
        ctx.api.get(`${API}/history`).catch(() => ({ items: [] })),
      ]);
      if (disposed) return;
      discovery = disc || discovery;
      connections = conns?.items || [];
      history = hist?.items || [];

      const needLocalMysql = discovery.mysqlListening && !connections.some((c) => c.id === "local-mysql");
      const needLocalPg = discovery.postgresListening && !connections.some((c) => c.id === "local-postgres");
      if (needLocalMysql || needLocalPg || connections.length === 0) {
        await runAutoconnect(true);
      }

      loadingArea = false;
      if (connections.length) {
        // Expand all local servers in the DBeaver navigator tree and open the first non-system DB!
        for (const c of connections) expandedConns.add(c.id);
        await Promise.all(connections.map((c) => loadDatabasesFor(c.id, true)));
        if (disposed) return;

        // Prefer a server that has user databases (e.g. cetaphil in MySQL), else the first connection.
        let pickedConn = connections[0];
        let pickedDb = "";
        for (const c of connections) {
          const dbs = dbsByConn.get(c.id) || [];
          const userDb = dbs.find((d) => !d.protected);
          if (userDb) {
            pickedConn = c;
            pickedDb = userDb.name;
            break;
          }
        }
        activeConnId = pickedConn.id;
        const dbs = dbsByConn.get(activeConnId) || [];
        activeDb = pickedDb || dbs[0]?.name || "";
        if (activeDb) {
          expandedDbs.add(dbKey(activeConnId, activeDb));
          await loadTablesFor(activeConnId, activeDb, true);
          const tbls = tablesByDb.get(dbKey(activeConnId, activeDb)) || [];
          if (tbls.length) {
            activeTable = tbls[0];
            await loadActiveTable();
            return;
          }
        }
      }
      render();
    } catch (err) {
      if (!disposed) {
        loadingArea = false;
        areaError = errMsg(err);
        render();
      }
    }
  }

  async function runAutoconnect(silent = false) {
    if (syncingLocal) return;
    syncingLocal = true;
    if (!silent) render();
    try {
      const res = await ctx.api.post(`${API}/autoconnect`, {});
      if (disposed) return;
      if (Array.isArray(res?.items)) {
        connections = res.items;
        for (const c of connections) {
          if (c.id === "local-mysql" || c.id === "local-postgres") expandedConns.add(c.id);
        }
      }
      if (!silent) {
        await Promise.all(connections.map((c) => loadDatabasesFor(c.id, true)));
        ctx.toast?.success(
          res.added
            ? `Connected ${res.added} local server database${res.added === 1 ? "" : "s"}.`
            : "Local server database connections synced.",
        );
      }
    } catch (err) {
      if (!silent && !disposed) ctx.toast?.error(errMsg(err));
    } finally {
      syncingLocal = false;
      if (!silent && !disposed) render();
    }
  }

  async function loadDatabasesFor(connId, quiet = false) {
    connErrors.delete(connId);
    try {
      const res = await ctx.api.get(`${API}/connections/${encodeURIComponent(connId)}/databases`);
      if (disposed) return;
      dbsByConn.set(connId, res?.items || []);
    } catch (err) {
      if (disposed) return;
      connErrors.set(connId, errMsg(err));
      dbsByConn.set(connId, []);
      if (!quiet && connId === activeConnId) areaError = errMsg(err);
    }
    if (!quiet) render();
  }

  async function loadTablesFor(connId, db, quiet = false) {
    try {
      const res = await ctx.api.get(
        `${API}/connections/${encodeURIComponent(connId)}/tables?database=${encodeURIComponent(db)}`,
      );
      if (disposed) return;
      tablesByDb.set(dbKey(connId, db), res?.items || []);
    } catch (err) {
      if (!quiet && !disposed) areaError = errMsg(err);
    }
    if (!quiet) render();
  }

  async function loadActiveTable() {
    const conn = activeConn();
    if (!conn || !activeDb || !activeTable) {
      render();
      return;
    }
    loadingArea = true;
    areaError = "";
    render();
    try {
      const qs = new URLSearchParams({
        database: activeDb,
        schema: activeTable.schema || "",
        table: activeTable.name,
      });
      const rqs = new URLSearchParams({
        database: activeDb,
        schema: activeTable.schema || "",
        table: activeTable.name,
        limit: String(rowLimit),
        offset: String(rowOffset),
        orderDir,
      });
      if (orderBy) rqs.set("orderBy", orderBy);
      if (rowSearch.trim()) rqs.set("search", rowSearch.trim());

      const [st, rows] = await Promise.all([
        ctx.api.get(`${API}/connections/${encodeURIComponent(conn.id)}/structure?${qs}`),
        ctx.api.get(`${API}/connections/${encodeURIComponent(conn.id)}/rows?${rqs}`),
      ]);
      if (disposed) return;
      structure = st;
      rowsPage = rows;
      loadingArea = false;
      render();
    } catch (err) {
      if (!disposed) {
        loadingArea = false;
        areaError = errMsg(err);
        render();
      }
    }
  }

  async function executeSql(sqlText) {
    const conn = activeConn();
    if (!conn || queryRunning) return;
    const sql = (sqlText ?? sqlDraft).trim();
    if (!sql) return;
    sqlDraft = sql;
    queryRunning = true;
    queryError = "";
    render();
    try {
      const res = await ctx.api.post(`${API}/connections/${encodeURIComponent(conn.id)}/query`, {
        database: activeDb,
        sql,
      });
      if (disposed) return;
      queryResult = res;
      const hist = await ctx.api.get(`${API}/history`).catch(() => ({ items: history }));
      history = hist?.items || history;
      if (res.rowsAffected != null) {
        ctx.toast?.success(`Executed in ${res.elapsedMs} ms (${res.rowsAffected} row(s) affected).`);
        if (activeDb) void loadTablesFor(conn.id, activeDb, false);
        void loadDatabasesFor(conn.id, false);
      }
    } catch (err) {
      if (!disposed) queryError = errMsg(err);
    } finally {
      queryRunning = false;
      if (!disposed) render();
    }
  }

  // ---- Modals: Connection, Create Database, Visual Create Table, Row CRUD ----

  function openConnectionModal(preset = null) {
    const editing = preset && preset.id ? preset : null;
    const initEngine = preset?.engine || "postgres";
    const meta = ENGINE_META[initEngine] || ENGINE_META.postgres;

    const nameIn = h("input", { class: "input", type: "text", value: preset?.name || `Custom ${meta.label}` });
    const engIn = h(
      "select",
      { class: "input", disabled: Boolean(editing) },
      h("option", { value: "postgres", selected: initEngine === "postgres" }, "PostgreSQL"),
      h("option", { value: "mysql", selected: initEngine === "mysql" }, "MySQL / MariaDB"),
      h("option", { value: "sqlite", selected: initEngine === "sqlite" }, "SQLite"),
    );
    const hostIn = h("input", { class: "input", type: "text", value: preset?.host || "127.0.0.1", placeholder: "127.0.0.1" });
    const portIn = h("input", { class: "input", type: "number", value: String(preset?.port || meta.port) });
    const userIn = h("input", { class: "input", type: "text", value: preset?.username ?? meta.user });
    const passIn = h("input", { class: "input", type: "password", placeholder: editing?.hasPassword ? "Leave blank to keep saved password" : "Password" });
    const dbIn = h("input", { class: "input", type: "text", value: preset?.database ?? meta.db, placeholder: "Optional default database" });
    const fileIn = h("input", { class: "input", type: "text", value: preset?.filePath || "local.db", placeholder: "app.db or /path/to/file.sqlite" });
    const sslChk = h("input", { type: "checkbox", checked: Boolean(preset?.ssl) });

    const hostWrap = field("Host", hostIn);
    const portWrap = field("Port", portIn);
    const userWrap = field("Username", userIn);
    const passWrap = field("Password", passIn);
    const dbWrap = field("Default database", dbIn);
    const fileWrap = field("SQLite file name or path", fileIn, true);
    const sslWrap = h("div", { class: "rdb-field is-full" }, h("label", { class: "rdb-check" }, sslChk, "Require SSL/TLS"));

    const syncEngine = () => {
      const eng = engIn.value;
      const m = ENGINE_META[eng];
      const isSq = eng === "sqlite";
      hostWrap.hidden = isSq;
      portWrap.hidden = isSq;
      userWrap.hidden = isSq;
      passWrap.hidden = isSq;
      dbWrap.hidden = isSq;
      sslWrap.hidden = isSq;
      fileWrap.hidden = !isSq;
      if (!editing) {
        portIn.value = String(m.port);
        userIn.value = m.user;
        dbIn.value = m.db;
        if (!preset?.name) nameIn.value = `Custom ${m.label}`;
      }
    };
    engIn.addEventListener("change", syncEngine);
    syncEngine();

    const errEl = h("p", { class: "rdb-err", hidden: true });
    const body = h(
      "div",
      { class: "rdb-form" },
      field("Connection name", nameIn),
      field("Database engine", engIn),
      hostWrap,
      portWrap,
      userWrap,
      passWrap,
      dbWrap,
      fileWrap,
      sslWrap,
      h("div", { class: "rdb-field is-full" }, errEl),
    );

    modal({
      title: editing ? `Edit ${editing.name}` : "New Database Connection",
      body,
      within: ctx.root,
      actions: [
        { label: "Cancel", variant: "ghost", onClick: (close) => close() },
        {
          label: editing ? "Save changes" : "Save & Connect",
          variant: "primary",
          onClick: async (close) => {
            errEl.hidden = true;
            try {
              const payload = {
                name: nameIn.value,
                engine: engIn.value,
                host: hostIn.value,
                port: Number(portIn.value || 0),
                username: userIn.value,
                password: passIn.value,
                database: dbIn.value,
                filePath: fileIn.value,
                ssl: sslChk.checked,
              };
              const res = editing
                ? await ctx.api.patch(`${API}/connections/${encodeURIComponent(editing.id)}`, payload)
                : await ctx.api.post(`${API}/connections`, payload);
              const saved = res.connection;
              if (editing) connections = connections.map((c) => (c.id === saved.id ? saved : c));
              else connections = [...connections, saved];
              activeConnId = saved.id;
              expandedConns.add(saved.id);
              close();
              ctx.toast?.success(`Saved connection "${saved.name}".`);
              await loadDatabasesFor(saved.id, false);
              const dbs = dbsByConn.get(saved.id) || [];
              activeDb = dbs.find((d) => d.name === saved.database)?.name || dbs.find((d) => !d.protected)?.name || dbs[0]?.name || "";
              activeTable = null;
              if (activeDb) {
                expandedDbs.add(dbKey(saved.id, activeDb));
                await loadTablesFor(saved.id, activeDb, false);
              }
            } catch (err) {
              errEl.textContent = errMsg(err);
              errEl.hidden = false;
            }
          },
        },
      ],
    });
  }

  function openCreateDbModal(conn = activeConn()) {
    if (!conn) return;
    const nameIn = h("input", { class: "input", type: "text", placeholder: "e.g. my_app_db" });
    const errEl = h("p", { class: "rdb-err", hidden: true });
    modal({
      title: `Create Database on ${conn.name}`,
      body: h("div", { class: "rdb-form" }, field("Database name (letters, digits, _, -)", nameIn, true), h("div", { class: "rdb-field is-full" }, errEl)),
      within: ctx.root,
      actions: [
        { label: "Cancel", variant: "ghost", onClick: (close) => close() },
        {
          label: "Create database",
          variant: "primary",
          onClick: async (close) => {
            errEl.hidden = true;
            try {
              const res = await ctx.api.post(`${API}/connections/${encodeURIComponent(conn.id)}/databases`, { name: nameIn.value });
              dbsByConn.set(conn.id, res?.items || []);
              activeConnId = conn.id;
              activeDb = nameIn.value.trim();
              activeTable = null;
              expandedConns.add(conn.id);
              expandedDbs.add(dbKey(conn.id, activeDb));
              close();
              ctx.toast?.success(`Database "${activeDb}" created on ${conn.name}.`);
              await loadTablesFor(conn.id, activeDb, false);
            } catch (err) {
              errEl.textContent = errMsg(err);
              errEl.hidden = false;
            }
          },
        },
      ],
    });
  }

  function openCreateTableModal(conn = activeConn(), db = activeDb) {
    if (!conn || !db) return;
    const meta = ENGINE_META[conn.engine] || ENGINE_META.postgres;
    const tableIn = h("input", { class: "input", type: "text", placeholder: "e.g. users or products" });
    const schemaIn = h("input", { class: "input", type: "text", value: conn.engine === "postgres" ? "public" : "" });

    const colDefs = [
      { name: "id", dataType: conn.engine === "sqlite" ? "INTEGER" : "BIGINT", primaryKey: true, nullable: false, autoIncrement: true, defaultValue: "" },
      { name: "name", dataType: conn.engine === "sqlite" ? "TEXT" : "VARCHAR(255)", primaryKey: false, nullable: false, autoIncrement: false, defaultValue: "" },
      { name: "created_at", dataType: conn.engine === "postgres" ? "TIMESTAMPTZ" : conn.engine === "mysql" ? "TIMESTAMP" : "TEXT", primaryKey: false, nullable: false, autoIncrement: false, defaultValue: "CURRENT_TIMESTAMP" },
    ];

    const colsHost = h("div", { class: "rdb-col-designer" });
    const errEl = h("p", { class: "rdb-err", hidden: true });

    const renderCols = () => {
      colsHost.replaceChildren(
        h(
          "div",
          { class: "rdb-col-head" },
          h("span", {}, "Column Name"),
          h("span", {}, "Data Type"),
          h("span", {}, "PK"),
          h("span", {}, "Auto"),
          h("span", {}, "Null"),
          h("span", {}, "Default"),
          h("span", {}, ""),
        ),
        ...colDefs.map((col, idx) => {
          const nIn = h("input", { class: "input", type: "text", value: col.name, placeholder: "column_name" });
          nIn.addEventListener("input", () => (col.name = nIn.value));
          const tIn = h(
            "select",
            { class: "input" },
            ...meta.types.map((t) => h("option", { value: t, selected: col.dataType === t }, t)),
          );
          tIn.addEventListener("change", () => (col.dataType = tIn.value));
          const pkIn = h("input", { type: "checkbox", checked: col.primaryKey });
          pkIn.addEventListener("change", () => (col.primaryKey = pkIn.checked));
          const aiIn = h("input", { type: "checkbox", checked: col.autoIncrement });
          aiIn.addEventListener("change", () => (col.autoIncrement = aiIn.checked));
          const nulIn = h("input", { type: "checkbox", checked: col.nullable });
          nulIn.addEventListener("change", () => (col.nullable = nulIn.checked));
          const defIn = h("input", { class: "input", type: "text", value: col.defaultValue, placeholder: "optional" });
          defIn.addEventListener("input", () => (col.defaultValue = defIn.value));
          const rmBtn = h(
            "button",
            {
              class: "rdb-mini-btn is-danger",
              type: "button",
              disabled: colDefs.length <= 1,
              onClick: () => {
                colDefs.splice(idx, 1);
                renderCols();
              },
            },
            "×",
          );
          return h("div", { class: "rdb-col-row" }, nIn, tIn, pkIn, aiIn, nulIn, defIn, rmBtn);
        }),
      );
    };
    renderCols();

    const addColBtn = h(
      "button",
      {
        class: "btn btn-subtle btn-sm",
        type: "button",
        onClick: () => {
          colDefs.push({
            name: "",
            dataType: conn.engine === "sqlite" ? "TEXT" : "VARCHAR(255)",
            primaryKey: false,
            nullable: true,
            autoIncrement: false,
            defaultValue: "",
          });
          renderCols();
        },
      },
      "+ Add column",
    );

    const body = h(
      "div",
      { class: "rdb-create-table-body" },
      h(
        "div",
        { class: "rdb-form" },
        field("Table name", tableIn, conn.engine !== "postgres"),
        conn.engine === "postgres" ? field("Schema", schemaIn) : null,
      ),
      colsHost,
      h("div", { class: "rdb-toolbar" }, addColBtn),
      errEl,
    );

    modal({
      title: `Create Table in ${db} (${meta.short})`,
      body,
      within: ctx.root,
      actions: [
        { label: "Cancel", variant: "ghost", onClick: (close) => close() },
        {
          label: "Create table",
          variant: "primary",
          onClick: async (close) => {
            errEl.hidden = true;
            try {
              const name = tableIn.value.trim();
              if (!name) throw new Error("Table name is required.");
              await ctx.api.post(`${API}/connections/${encodeURIComponent(conn.id)}/tables`, {
                database: db,
                schema: conn.engine === "postgres" ? schemaIn.value.trim() || "public" : db,
                table: name,
                columns: colDefs.filter((c) => c.name.trim()),
              });
              close();
              ctx.toast?.success(`Table "${name}" created in ${db}.`);
              activeConnId = conn.id;
              activeDb = db;
              expandedConns.add(conn.id);
              expandedDbs.add(dbKey(conn.id, db));
              await loadTablesFor(conn.id, db, true);
              const tbls = tablesByDb.get(dbKey(conn.id, db)) || [];
              activeTable = tbls.find((t) => t.name === name) || tbls[0] || null;
              tab = "structure";
              await loadActiveTable();
            } catch (err) {
              errEl.textContent = errMsg(err);
              errEl.hidden = false;
            }
          },
        },
      ],
    });
  }

  function openRowModal(existingRow = null) {
    const conn = activeConn();
    if (!conn || !activeTable || !structure) return;
    const isEdit = Boolean(existingRow);
    const pks = structure.columns.filter((c) => c.primaryKey).map((c) => c.name);
    if (isEdit && !pks.length) {
      ctx.toast?.error("This table has no primary key; edit rows with an UPDATE query in the SQL tab.");
      return;
    }

    const inputs = new Map();
    const fields = structure.columns.map((col) => {
      const val = isEdit ? existingRow[col.name] : "";
      const isNull = isEdit && val === null;
      const inp = h("input", {
        class: "input",
        type: "text",
        value: isNull ? "" : String(val ?? ""),
        placeholder: col.defaultValue ? `Default: ${col.defaultValue}` : col.nullable ? "NULL" : col.dataType,
      });
      const nullChk = col.nullable ? h("input", { type: "checkbox", checked: isNull }) : null;
      if (nullChk) {
        inp.disabled = nullChk.checked;
        nullChk.addEventListener("change", () => {
          inp.disabled = nullChk.checked;
          if (nullChk.checked) inp.value = "";
        });
      }
      inputs.set(col.name, { inp, nullChk, col });
      return h(
        "div",
        { class: "rdb-field is-full" },
        h(
          "div",
          { class: "rdb-field-head" },
          h("label", {}, col.name, col.primaryKey ? h("span", { class: "rdb-badge is-pk" }, "PK") : null, h("span", { class: "rdb-muted" }, ` ${col.dataType}`)),
          nullChk ? h("label", { class: "rdb-check" }, nullChk, "NULL") : null,
        ),
        inp,
      );
    });

    const errEl = h("p", { class: "rdb-err", hidden: true });
    modal({
      title: isEdit ? `Edit row in ${activeTable.name}` : `Insert row into ${activeTable.name}`,
      body: h("div", { class: "rdb-form rdb-modal-scroll" }, ...fields, h("div", { class: "rdb-field is-full" }, errEl)),
      within: ctx.root,
      actions: [
        { label: "Cancel", variant: "ghost", onClick: (close) => close() },
        {
          label: isEdit ? "Update row" : "Insert row",
          variant: "primary",
          onClick: async (close) => {
            errEl.hidden = true;
            const values = {};
            for (const [colName, { inp, nullChk, col }] of inputs.entries()) {
              if (nullChk?.checked) {
                values[colName] = null;
              } else if (!isEdit && inp.value === "" && (col.defaultValue || col.extra?.includes("auto_increment"))) {
                // let DB default/serial fill it
              } else {
                values[colName] = inp.value;
              }
            }
            try {
              if (isEdit) {
                const pk = {};
                for (const k of pks) pk[k] = existingRow[k];
                await ctx.api.patch(`${API}/connections/${encodeURIComponent(conn.id)}/rows`, {
                  database: activeDb,
                  schema: activeTable.schema || "",
                  table: activeTable.name,
                  pk,
                  values,
                });
                ctx.toast?.success("Row updated.");
              } else {
                await ctx.api.post(`${API}/connections/${encodeURIComponent(conn.id)}/rows`, {
                  database: activeDb,
                  schema: activeTable.schema || "",
                  table: activeTable.name,
                  values,
                });
                ctx.toast?.success("Row inserted.");
              }
              close();
              await loadActiveTable();
            } catch (err) {
              errEl.textContent = errMsg(err);
              errEl.hidden = false;
            }
          },
        },
      ],
    });
  }

  async function deleteRowConfirm(row) {
    const conn = activeConn();
    if (!conn || !activeTable || !rowsPage?.primaryKeys?.length) return;
    const pk = {};
    for (const k of rowsPage.primaryKeys) pk[k] = row[k];
    const ok = await confirmDialog({
      title: `Delete row from ${activeTable.name}?`,
      message: `Primary key: ${JSON.stringify(pk)}. This cannot be undone.`,
      confirmLabel: "Delete",
      danger: true,
      within: ctx.root,
    });
    if (!ok) return;
    try {
      await ctx.api.request("DELETE", `${API}/connections/${encodeURIComponent(conn.id)}/rows`, {
        database: activeDb,
        schema: activeTable.schema || "",
        table: activeTable.name,
        pk,
      });
      ctx.toast?.success("Row deleted.");
      await loadActiveTable();
    } catch (err) {
      ctx.toast?.error(errMsg(err));
    }
  }

  function downloadExport(format) {
    const conn = activeConn();
    if (!conn || !activeTable) return;
    const qs = new URLSearchParams({
      database: activeDb,
      schema: activeTable.schema || "",
      table: activeTable.name,
      format,
    });
    window.open(`${API}/connections/${encodeURIComponent(conn.id)}/export?${qs}`, "_blank", "noopener");
  }

  // ---- Render: DBeaver-style Navigator Sidebar + Main Workbench ----

  function render() {
    const conn = activeConn();
    root.replaceChildren(renderSidebar(), renderMain(conn));
  }

  function renderSidebar() {
    const addBtn = h("button", { class: "btn btn-primary btn-sm", type: "button", title: "Add custom PostgreSQL, MySQL, or SQLite connection", onClick: () => openConnectionModal() }, iconSvg("plus", 13), "Connect");
    const syncBtn = h(
      "button",
      {
        class: "btn btn-ghost btn-sm",
        type: "button",
        disabled: syncingLocal,
        title: "Auto-connect this server's local MySQL & PostgreSQL",
        onClick: () => void runAutoconnect(false),
      },
      iconSvg("refresh", 13),
    );

    const filterIn = h("input", {
      class: "input rdb-filter",
      type: "search",
      placeholder: "Filter databases & tables…",
      value: treeFilter,
    });
    filterIn.addEventListener("input", () => {
      treeFilter = filterIn.value;
      render();
    });

    const q = treeFilter.trim().toLowerCase();
    const treeNodes = [];

    for (const c of connections) {
      const m = ENGINE_META[c.engine] || ENGINE_META.postgres;
      const isExp = expandedConns.has(c.id);
      const isSel = activeConnId === c.id && !activeDb;
      const dbs = dbsByConn.get(c.id) || [];
      const err = connErrors.get(c.id);

      const serverRow = h(
        "div",
        { class: `rdb-tree-server${isSel ? " is-active" : ""}` },
        h(
          "button",
          {
            class: "rdb-tree-toggle",
            type: "button",
            onClick: async () => {
              activeConnId = c.id;
              if (expandedConns.has(c.id)) {
                expandedConns.delete(c.id);
                render();
              } else {
                expandedConns.add(c.id);
                render();
                await loadDatabasesFor(c.id, false);
              }
            },
          },
          h("span", { class: "rdb-caret" }, isExp ? "▾" : "▸"),
          h("span", { class: `rdb-badge ${m.tone}` }, m.short),
          h("span", { class: "rdb-tree-name" }, c.name),
        ),
        h(
          "div",
          { class: "rdb-tree-acts" },
          c.engine !== "sqlite"
            ? h("button", { class: "rdb-tree-mini", type: "button", title: `Create database on ${c.name}`, onClick: () => openCreateDbModal(c) }, "+DB")
            : null,
          h("button", { class: "rdb-tree-mini", type: "button", title: `Refresh ${c.name}`, onClick: () => void loadDatabasesFor(c.id, false) }, "↻"),
          h("button", { class: "rdb-tree-mini", type: "button", title: `Edit ${c.name}`, onClick: () => openConnectionModal(c) }, "✎"),
        ),
      );
      treeNodes.push(serverRow);

      if (isExp) {
        if (err) {
          treeNodes.push(h("div", { class: "rdb-tree-err" }, err));
        } else {
          for (const db of dbs) {
            const key = dbKey(c.id, db.name);
            const dbExp = expandedDbs.has(key);
            const tbls = tablesByDb.get(key) || [];
            const matchingTables = q ? tbls.filter((t) => t.name.toLowerCase().includes(q)) : tbls;
            const dbMatches = !q || db.name.toLowerCase().includes(q) || matchingTables.length > 0;
            if (!dbMatches) continue;

            const isDbSel = activeConnId === c.id && activeDb === db.name && !activeTable;
            treeNodes.push(
              h(
                "div",
                { class: `rdb-tree-db${isDbSel ? " is-active" : ""}` },
                h(
                  "button",
                  {
                    class: "rdb-tree-toggle",
                    type: "button",
                    onClick: async () => {
                      activeConnId = c.id;
                      activeDb = db.name;
                      if (expandedDbs.has(key)) {
                        expandedDbs.delete(key);
                        render();
                      } else {
                        expandedDbs.add(key);
                        render();
                        await loadTablesFor(c.id, db.name, false);
                      }
                    },
                  },
                  h("span", { class: "rdb-caret" }, dbExp ? "▾" : "▸"),
                  iconSvg("database", 13),
                  h("span", { class: "rdb-tree-name" }, db.name),
                ),
                h(
                  "div",
                  { class: "rdb-tree-acts" },
                  h(
                    "button",
                    {
                      class: "rdb-tree-mini",
                      type: "button",
                      title: `Create table in ${db.name}`,
                      onClick: () => openCreateTableModal(c, db.name),
                    },
                    "+Tbl",
                  ),
                ),
              ),
            );

            if (dbExp) {
              if (!matchingTables.length) {
                treeNodes.push(h("div", { class: "rdb-tree-empty" }, tbls.length ? "No matching tables" : "No tables yet"));
              } else {
                for (const t of matchingTables) {
                  const isTblSel = activeConnId === c.id && activeDb === db.name && activeTable?.name === t.name && activeTable?.schema === t.schema;
                  const lbl = t.schema && t.schema !== "public" && t.schema !== "main" && t.schema !== db.name ? `${t.schema}.${t.name}` : t.name;
                  treeNodes.push(
                    h(
                      "button",
                      {
                        class: `rdb-tree-table${isTblSel ? " is-active" : ""}`,
                        type: "button",
                        onClick: () => {
                          activeConnId = c.id;
                          activeDb = db.name;
                          activeTable = t;
                          rowOffset = 0;
                          orderBy = "";
                          rowSearch = "";
                          if (tab === "databases") tab = "browse";
                          void loadActiveTable();
                        },
                      },
                      h("span", { class: "rdb-tree-name" }, lbl),
                      h("span", { class: "rdb-table-meta" }, t.kind === "view" ? "view" : t.rowCount != null ? String(t.rowCount) : ""),
                    ),
                  );
                }
              }
            }
          }
        }
      }
    }

    return h(
      "aside",
      { class: "rdb-side" },
      h(
        "div",
        { class: "rdb-brand" },
        dbLogoSvg(26),
        h("div", { class: "rdb-brand-text" }, h("strong", {}, "RAST DB Studio"), h("span", {}, "Database Navigator")),
        syncBtn,
        addBtn,
      ),
      filterIn,
      h(
        "div",
        { class: "rdb-tree" },
        treeNodes.length
          ? treeNodes
          : h("div", { class: "rdb-tree-empty" }, syncingLocal ? "Connecting local server databases…" : "No connections yet"),
      ),
    );
  }

  function renderMain(conn) {
    if (!conn) {
      return h(
        "main",
        { class: "rdb-main" },
        h(
          "div",
          { class: "rdb-welcome" },
          dbLogoSvg(54),
          h("h2", {}, "RAST DB Studio"),
          h(
            "p",
            {},
            "Lightweight pure-Rust DBeaver-style workbench for PostgreSQL, MySQL/MariaDB, and SQLite. Create databases, design tables, browse & edit rows, run SQL, and export CSV/JSON/SQL.",
          ),
          h(
            "div",
            { class: "rdb-welcome-actions" },
            h("button", { class: "btn btn-primary", type: "button", onClick: () => void runAutoconnect(false) }, "Auto-connect Local MySQL & PostgreSQL"),
            h("button", { class: "btn btn-subtle", type: "button", onClick: () => openConnectionModal({ engine: "postgres" }) }, "+ Connect PostgreSQL"),
            h("button", { class: "btn btn-subtle", type: "button", onClick: () => openConnectionModal({ engine: "mysql" }) }, "+ Connect MySQL"),
            h("button", { class: "btn btn-subtle", type: "button", onClick: () => openConnectionModal({ engine: "sqlite" }) }, "+ Open SQLite"),
          ),
        ),
      );
    }

    const meta = ENGINE_META[conn.engine] || ENGINE_META.postgres;
    const dbs = dbsByConn.get(conn.id) || [];

    const header = h(
      "header",
      { class: "rdb-head" },
      h(
        "div",
        { class: "rdb-crumb" },
        h("span", { class: `rdb-badge ${meta.tone}` }, meta.short),
        h("strong", {}, conn.name),
        activeDb ? h("span", { class: "rdb-sep" }, "/") : null,
        activeDb ? h("span", {}, activeDb) : null,
        activeTable ? h("span", { class: "rdb-sep" }, "/") : null,
        activeTable ? h("strong", {}, activeTable.name) : null,
      ),
      h(
        "div",
        { class: "rdb-head-actions" },
        conn.engine !== "sqlite"
          ? h("button", { class: "btn btn-subtle btn-sm", type: "button", onClick: () => openCreateDbModal(conn) }, "+ New database")
          : null,
        activeDb
          ? h("button", { class: "btn btn-primary btn-sm", type: "button", onClick: () => openCreateTableModal(conn, activeDb) }, "+ New table")
          : null,
        h(
          "button",
          {
            class: "btn btn-subtle btn-sm",
            type: "button",
            onClick: () => (activeTable ? void loadActiveTable() : void loadDatabasesFor(conn.id, false)),
          },
          iconSvg("refresh", 14),
          "Refresh",
        ),
      ),
    );

    const tabs = h(
      "div",
      { class: "rdb-tabs-bar" },
      h(
        "div",
        { class: "rdb-tabs", role: "tablist" },
        ...[
          { id: "browse", label: "Browse Data" },
          { id: "structure", label: "Structure" },
          { id: "sql", label: "SQL Editor" },
          { id: "databases", label: `Databases (${dbs.length})` },
        ].map((t) =>
          h(
            "button",
            {
              class: `rdb-tab${tab === t.id ? " is-active" : ""}`,
              type: "button",
              role: "tab",
              ariaSelected: tab === t.id,
              onClick: () => {
                tab = t.id;
                if (tab === "sql" && !sqlDraft && activeTable) {
                  sqlDraft = `SELECT * FROM ${conn.engine === "mysql" ? `\`${activeTable.name}\`` : `"${activeTable.name}"`} LIMIT 100;`;
                }
                render();
              },
            },
            t.label,
          ),
        ),
      ),
    );

    const content = h("div", { class: "rdb-content" });
    if (areaError) {
      content.append(
        h(
          "div",
          { class: "rdb-alert is-err" },
          h("strong", {}, "Connection / Query Error"),
          h("p", {}, areaError),
          h(
            "div",
            { class: "rdb-toolbar-group" },
            h("button", { class: "btn btn-subtle btn-sm", type: "button", onClick: () => void runAutoconnect(false) }, "Re-sync local credentials"),
            h("button", { class: "btn btn-subtle btn-sm", type: "button", onClick: () => openConnectionModal(conn) }, "Edit connection"),
          ),
        ),
      );
    } else if (loadingArea && tab !== "sql") {
      content.append(h("div", { class: "rdb-empty" }, "Loading…"));
    } else if (tab === "browse") {
      content.append(renderBrowse(conn));
    } else if (tab === "structure") {
      content.append(renderStructure(conn));
    } else if (tab === "sql") {
      content.append(renderSql(conn));
    } else {
      content.append(renderDatabases(conn));
    }

    return h("main", { class: "rdb-main" }, header, tabs, content);
  }

  function renderBrowse(conn) {
    if (!activeTable || !rowsPage) {
      return h(
        "div",
        { class: "rdb-empty" },
        h("strong", {}, activeDb ? `No table selected in ${activeDb}` : "Select a database in the Navigator"),
        h("p", { class: "rdb-muted-sm" }, "Pick a table from the left tree, create a new table visually, or run SQL."),
        h(
          "div",
          { class: "rdb-welcome-actions" },
          activeDb ? h("button", { class: "btn btn-primary btn-sm", type: "button", onClick: () => openCreateTableModal(conn, activeDb) }, "+ Create table") : null,
          h("button", { class: "btn btn-subtle btn-sm", type: "button", onClick: () => { tab = "sql"; render(); } }, "Open SQL Editor"),
        ),
      );
    }
    const { columns, primaryKeys, rows, total, limit, offset, elapsedMs } = rowsPage;
    const canEdit = primaryKeys.length > 0 && activeTable.kind !== "view";

    const searchIn = h("input", { class: "input rdb-search", type: "search", placeholder: "Search rows…", value: rowSearch });
    searchIn.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        rowSearch = searchIn.value;
        rowOffset = 0;
        void loadActiveTable();
      }
    });

    const toolbar = h(
      "div",
      { class: "rdb-toolbar" },
      h(
        "div",
        { class: "rdb-toolbar-group" },
        searchIn,
        h(
          "button",
          {
            class: "btn btn-subtle btn-sm",
            type: "button",
            onClick: () => {
              rowSearch = searchIn.value;
              rowOffset = 0;
              void loadActiveTable();
            },
          },
          "Search",
        ),
      ),
      h(
        "div",
        { class: "rdb-toolbar-group" },
        activeTable.kind !== "view"
          ? h("button", { class: "btn btn-primary btn-sm", type: "button", onClick: () => openRowModal(null) }, "+ Insert row")
          : null,
        h("button", { class: "btn btn-subtle btn-sm", type: "button", onClick: () => downloadExport("csv") }, "CSV"),
        h("button", { class: "btn btn-subtle btn-sm", type: "button", onClick: () => downloadExport("json") }, "JSON"),
        h("button", { class: "btn btn-subtle btn-sm", type: "button", onClick: () => downloadExport("sql") }, "SQL"),
      ),
    );

    const thead = h(
      "thead",
      {},
      h(
        "tr",
        {},
        canEdit ? h("th", { class: "rdb-act-col" }, "Actions") : null,
        ...columns.map((c) => {
          const isSorted = orderBy === c;
          const arrow = isSorted ? (orderDir === "asc" ? " ▲" : " ▼") : "";
          const th = h("th", { class: "rdb-sortable" }, c, primaryKeys.includes(c) ? h("span", { class: "rdb-badge is-pk" }, "PK") : null, arrow);
          th.addEventListener("click", () => {
            if (orderBy === c) orderDir = orderDir === "asc" ? "desc" : "asc";
            else {
              orderBy = c;
              orderDir = "asc";
            }
            rowOffset = 0;
            void loadActiveTable();
          });
          return th;
        }),
      ),
    );

    const tbody = h(
      "tbody",
      {},
      ...rows.map((r) =>
        h(
          "tr",
          {},
          canEdit
            ? h(
                "td",
                { class: "rdb-act-col" },
                h("button", { class: "rdb-mini-btn", type: "button", onClick: () => openRowModal(r) }, "Edit"),
                h("button", { class: "rdb-mini-btn is-danger", type: "button", onClick: () => void deleteRowConfirm(r) }, "Del"),
              )
            : null,
          ...columns.map((c) => {
            const v = r[c];
            if (v === null || v === undefined) return h("td", {}, h("span", { class: "rdb-null" }, "NULL"));
            const text = typeof v === "string" ? v : JSON.stringify(v);
            return h("td", { title: text }, text.length > 160 ? `${text.slice(0, 160)}…` : text);
          }),
        ),
      ),
    );

    const from = total === 0 ? 0 : offset + 1;
    const to = Math.min(total, offset + rows.length);
    const pager = h(
      "div",
      { class: "rdb-pager" },
      h("span", { class: "rdb-muted-sm" }, `Showing ${from}–${to} of ${total} rows · ${elapsedMs} ms`),
      h(
        "div",
        { class: "rdb-toolbar-group" },
        h(
          "button",
          {
            class: "btn btn-subtle btn-sm",
            type: "button",
            disabled: offset <= 0,
            onClick: () => {
              rowOffset = Math.max(0, offset - limit);
              void loadActiveTable();
            },
          },
          "Previous",
        ),
        h(
          "button",
          {
            class: "btn btn-subtle btn-sm",
            type: "button",
            disabled: offset + limit >= total,
            onClick: () => {
              rowOffset = offset + limit;
              void loadActiveTable();
            },
          },
          "Next",
        ),
      ),
    );

    return h(
      "div",
      { class: "rdb-pane" },
      toolbar,
      rows.length
        ? h("div", { class: "rdb-grid-wrap" }, h("table", { class: "rdb-grid" }, thead, tbody))
        : h("div", { class: "rdb-empty" }, h("strong", {}, "Table is empty"), h("button", { class: "btn btn-primary btn-sm", type: "button", onClick: () => openRowModal(null) }, "+ Insert first row")),
      pager,
    );
  }

  function renderStructure(conn) {
    if (!structure || !activeTable) {
      return h("div", { class: "rdb-empty" }, h("strong", {}, "Select a table to inspect or edit its schema"));
    }

    const truncateBtn = h(
      "button",
      {
        class: "btn btn-subtle btn-sm",
        type: "button",
        onClick: async () => {
          const ok = await confirmDialog({
            title: `Truncate "${activeTable.name}"?`,
            message: "Deletes EVERY row in this table while keeping its columns and indexes.",
            confirmLabel: "Truncate table",
            danger: true,
            within: ctx.root,
          });
          if (!ok) return;
          try {
            await ctx.api.post(`${API}/connections/${encodeURIComponent(conn.id)}/tables/truncate`, {
              database: activeDb,
              schema: activeTable.schema || "",
              table: activeTable.name,
            });
            ctx.toast?.success(`Truncated "${activeTable.name}".`);
            await loadActiveTable();
          } catch (err) {
            ctx.toast?.error(errMsg(err));
          }
        },
      },
      "Truncate",
    );

    const dropBtn = h(
      "button",
      {
        class: "btn btn-ghost btn-sm",
        type: "button",
        onClick: async () => {
          const ok = await confirmDialog({
            title: `Drop table "${activeTable.name}"?`,
            message: "Permanently deletes this table and all its data.",
            confirmLabel: "Drop table",
            danger: true,
            within: ctx.root,
          });
          if (!ok) return;
          try {
            const qs = new URLSearchParams({ database: activeDb, schema: activeTable.schema || "", table: activeTable.name });
            await ctx.api.request("DELETE", `${API}/connections/${encodeURIComponent(conn.id)}/tables?${qs}`);
            ctx.toast?.success(`Dropped table "${activeTable.name}".`);
            activeTable = null;
            rowsPage = null;
            structure = null;
            await loadTablesFor(conn.id, activeDb, false);
          } catch (err) {
            ctx.toast?.error(errMsg(err));
          }
        },
      },
      "Drop table",
    );

    const colsTable = h(
      "table",
      { class: "rdb-grid" },
      h("thead", {}, h("tr", {}, h("th", {}, "Column"), h("th", {}, "Type"), h("th", {}, "Nullable"), h("th", {}, "Default"), h("th", {}, "Key"))),
      h(
        "tbody",
        {},
        ...structure.columns.map((c) =>
          h(
            "tr",
            {},
            h("td", {}, h("strong", {}, c.name)),
            h("td", { class: "rdb-mono" }, c.dataType),
            h("td", {}, c.nullable ? "YES" : "NO"),
            h("td", { class: "rdb-mono" }, c.defaultValue ?? h("span", { class: "rdb-null" }, "—")),
            h("td", {}, c.primaryKey ? h("span", { class: "rdb-badge is-pk" }, "PRIMARY KEY") : c.extra || ""),
          ),
        ),
      ),
    );

    const idxSection = h(
      "section",
      { class: "rdb-card" },
      h("h3", {}, `INDEXES (${structure.indexes.length})`),
      structure.indexes.length
        ? h(
            "div",
            { class: "rdb-list" },
            ...structure.indexes.map((ix) =>
              h(
                "div",
                { class: "rdb-row" },
                h("div", {}, h("strong", {}, ix.name), ix.unique ? h("span", { class: "rdb-badge is-pg" }, "UNIQUE") : null),
                h("code", { class: "rdb-mono" }, ix.definition),
              ),
            ),
          )
        : h("p", { class: "rdb-muted-sm" }, "No indexes."),
    );

    const fkSection = h(
      "section",
      { class: "rdb-card" },
      h("h3", {}, `FOREIGN KEYS (${structure.foreignKeys.length})`),
      structure.foreignKeys.length
        ? h(
            "div",
            { class: "rdb-list" },
            ...structure.foreignKeys.map((fk) =>
              h("div", { class: "rdb-row" }, h("strong", {}, fk.name), h("code", { class: "rdb-mono" }, `${fk.column} → ${fk.refTable}.${fk.refColumn}`)),
            ),
          )
        : h("p", { class: "rdb-muted-sm" }, "No foreign keys."),
    );

    return h(
      "div",
      { class: "rdb-pane rdb-stack" },
      h(
        "section",
        { class: "rdb-card" },
        h("div", { class: "rdb-card-head" }, h("h3", {}, `COLUMNS (${structure.columns.length})`), h("div", { class: "rdb-toolbar-group" }, truncateBtn, dropBtn)),
        h("div", { class: "rdb-grid-wrap" }, colsTable),
      ),
      idxSection,
      fkSection,
    );
  }

  function renderSql(conn) {
    const editor = h("textarea", {
      class: "rdb-sql-input",
      rows: 7,
      spellcheck: false,
      placeholder: conn.engine === "postgres" ? "SELECT * FROM pg_tables WHERE schemaname = 'public';" : "SELECT * FROM your_table LIMIT 50;",
    });
    editor.value = sqlDraft;
    editor.addEventListener("input", () => {
      sqlDraft = editor.value;
    });
    editor.addEventListener("keydown", (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
        e.preventDefault();
        void executeSql(editor.value);
      }
    });

    const runBtn = h(
      "button",
      { class: "btn btn-primary btn-sm", type: "button", disabled: queryRunning, onClick: () => void executeSql(editor.value) },
      iconSvg("play", 13),
      queryRunning ? "Running…" : "Run SQL (Ctrl+Enter)",
    );

    let resultBox = null;
    if (queryError) {
      resultBox = h("div", { class: "rdb-alert is-err" }, h("strong", {}, "SQL Error"), h("pre", { class: "rdb-pre" }, queryError));
    } else if (queryResult) {
      if (queryResult.columns.length) {
        resultBox = h(
          "section",
          { class: "rdb-card" },
          h("div", { class: "rdb-card-head" }, h("h3", {}, `RESULTS · ${queryResult.rowCount} rows${queryResult.truncated ? " (capped at 1000)" : ""} · ${queryResult.elapsedMs} ms`)),
          h(
            "div",
            { class: "rdb-grid-wrap" },
            h(
              "table",
              { class: "rdb-grid" },
              h("thead", {}, h("tr", {}, ...queryResult.columns.map((c) => h("th", {}, c)))),
              h(
                "tbody",
                {},
                ...queryResult.rows.map((row) =>
                  h(
                    "tr",
                    {},
                    ...row.map((cell) =>
                      cell === null || cell === undefined
                        ? h("td", {}, h("span", { class: "rdb-null" }, "NULL"))
                        : h("td", { title: String(cell) }, String(cell).length > 160 ? `${String(cell).slice(0, 160)}…` : String(cell)),
                    ),
                  ),
                ),
              ),
            ),
          ),
        );
      } else {
        resultBox = h(
          "div",
          { class: "rdb-alert is-ok" },
          `Statement executed in ${queryResult.elapsedMs} ms${queryResult.rowsAffected != null ? ` · ${queryResult.rowsAffected} row(s) affected` : ""}.`,
        );
      }
    }

    const histBox = history.length
      ? h(
          "section",
          { class: "rdb-card" },
          h(
            "div",
            { class: "rdb-card-head" },
            h("h3", {}, `RECENT QUERIES (${history.length})`),
            h(
              "button",
              {
                class: "btn btn-ghost btn-sm",
                type: "button",
                onClick: async () => {
                  await ctx.api.request("DELETE", `${API}/history`);
                  history = [];
                  render();
                },
              },
              "Clear",
            ),
          ),
          h(
            "div",
            { class: "rdb-list" },
            ...history.slice(0, 12).map((item) =>
              h(
                "button",
                {
                  class: "rdb-hist-item",
                  type: "button",
                  onClick: () => {
                    sqlDraft = item.sql;
                    render();
                  },
                },
                h("span", { class: `rdb-dot ${item.ok ? "is-ok" : "is-err"}` }),
                h("code", { class: "rdb-hist-sql" }, item.sql),
                h("span", { class: "rdb-muted-sm" }, `${item.elapsedMs} ms`),
              ),
            ),
          ),
        )
      : null;

    return h(
      "div",
      { class: "rdb-pane rdb-stack" },
      h("section", { class: "rdb-card" }, h("div", { class: "rdb-card-head" }, h("h3", {}, `SQL EDITOR · ${activeDb || conn.name}`), runBtn), editor),
      resultBox,
      histBox,
    );
  }

  function renderDatabases(conn) {
    const dbs = dbsByConn.get(conn.id) || [];
    return h(
      "div",
      { class: "rdb-pane rdb-stack" },
      h(
        "section",
        { class: "rdb-card" },
        h(
          "div",
          { class: "rdb-card-head" },
          h("h3", {}, `DATABASES ON ${conn.name.toUpperCase()}`),
          conn.engine !== "sqlite"
            ? h("button", { class: "btn btn-primary btn-sm", type: "button", onClick: () => openCreateDbModal(conn) }, "+ Create database")
            : null,
        ),
        dbs.length
          ? h(
              "div",
              { class: "rdb-list" },
              ...dbs.map((d) =>
                h(
                  "div",
                  { class: "rdb-row" },
                  h("div", {}, h("strong", {}, d.name), d.protected ? h("span", { class: "rdb-badge" }, "system") : null),
                  h(
                    "div",
                    { class: "rdb-toolbar-group" },
                    h("span", { class: "rdb-muted-sm" }, fmtBytes(d.sizeBytes)),
                    h(
                      "button",
                      {
                        class: "btn btn-subtle btn-sm",
                        type: "button",
                        onClick: () => openCreateTableModal(conn, d.name),
                      },
                      "+ Table",
                    ),
                    h(
                      "button",
                      {
                        class: "btn btn-subtle btn-sm",
                        type: "button",
                        onClick: async () => {
                          activeDb = d.name;
                          activeTable = null;
                          expandedDbs.add(dbKey(conn.id, d.name));
                          tab = "browse";
                          await loadTablesFor(conn.id, d.name, true);
                          const tbls = tablesByDb.get(dbKey(conn.id, d.name)) || [];
                          if (tbls.length) {
                            activeTable = tbls[0];
                            await loadActiveTable();
                          } else {
                            render();
                          }
                        },
                      },
                      "Open",
                    ),
                    !d.protected
                      ? h(
                          "button",
                          {
                            class: "btn btn-ghost btn-sm",
                            type: "button",
                            onClick: async () => {
                              const ok = await confirmDialog({
                                title: `Drop database "${d.name}"?`,
                                message: "Every table and row inside this database will be permanently deleted.",
                                confirmLabel: "Drop database",
                                danger: true,
                                within: ctx.root,
                              });
                              if (!ok) return;
                              try {
                                const res = await ctx.api.request(
                                  "DELETE",
                                  `${API}/connections/${encodeURIComponent(conn.id)}/databases/${encodeURIComponent(d.name)}`,
                                );
                                dbsByConn.set(conn.id, res?.items || []);
                                if (activeDb === d.name) {
                                  activeDb = (res?.items || [])[0]?.name || "";
                                  activeTable = null;
                                }
                                ctx.toast?.success(`Dropped database "${d.name}".`);
                                render();
                              } catch (err) {
                                ctx.toast?.error(errMsg(err));
                              }
                            },
                          },
                          "Drop",
                        )
                      : null,
                  ),
                ),
              ),
            )
          : h("p", { class: "rdb-muted-sm" }, "No databases found."),
      ),
    );
  }

  function field(label, control, full = false) {
    return h("div", { class: `rdb-field${full ? " is-full" : ""}` }, h("label", {}, label), control);
  }

  void init();

  const stop = () => {
    disposed = true;
  };
  ctx.onDispose?.(stop);
  return { destroy: stop };
}

export default { mount };
