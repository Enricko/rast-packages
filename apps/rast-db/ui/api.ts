// RAST DB Studio's servers: the shapes they answer and one function per
// route. The same routes are served twice: for administrators by the
// package's app server (`/api/db`, this server's databases), and for each
// account by its own (`/api/dbstudio/mine`, RAST 0.14.2 and later).

import type { ApiClient } from "../../core/api";
import type { ForeignKey } from "./erd";
import type { Dialect, MapTable } from "./sqltext";

export const API = "/api/db";
/** The account's own databases, served by RAST from the account's container. */
export const MINE = "/api/dbstudio/mine";
/** Server databases explicitly shared with this account by an administrator. */
export const SHARED = "/api/db/shared";

export type Engine = Dialect;
export type SslMode = "disable" | "prefer" | "require" | "verify-ca" | "verify-full";

export interface SshView {
  enabled: boolean;
  host: string;
  port: number;
  username: string;
  auth: "password" | "key";
  hasPassword: boolean;
  hasPrivateKey: boolean;
  hasPassphrase: boolean;
  hostKey: string;
}

export interface Connection {
  id: string;
  name: string;
  engine: Engine;
  host: string;
  port: number;
  username: string;
  hasPassword: boolean;
  database: string;
  filePath: string;
  sslMode: SslMode;
  sslCa: string;
  hasSslCert: boolean;
  hasSslKey: boolean;
  ssh: SshView;
  kind: "" | "development" | "test" | "production";
  readOnly: boolean;
  folder: string;
  local: boolean;
  createdAt: number;
}

/** What the connection form sends (empty secrets keep the saved ones). */
export interface ConnectionInput {
  name?: string;
  engine?: Engine;
  host?: string;
  port?: number;
  username?: string;
  password?: string;
  database?: string;
  filePath?: string;
  sslMode?: SslMode;
  sslCa?: string;
  sslCert?: string;
  sslKey?: string;
  ssh?: {
    enabled?: boolean;
    host?: string;
    port?: number;
    username?: string;
    auth?: "password" | "key";
    password?: string;
    privateKey?: string;
    passphrase?: string;
  };
  kind?: string;
  readOnly?: boolean;
  folder?: string;
  clear?: string[];
}

export interface DatabaseInfo {
  name: string;
  sizeBytes: number | null;
  protected: boolean;
}

export interface TableInfo {
  schema: string;
  name: string;
  kind: string;
  rowCount: number | null;
  sizeBytes: number | null;
}

export interface ColumnInfo {
  name: string;
  dataType: string;
  nullable: boolean;
  defaultValue: string | null;
  primaryKey: boolean;
  extra: string;
}

export interface TableStructure {
  schema: string;
  table: string;
  columns: ColumnInfo[];
  indexes: Array<{ name: string; unique: boolean; definition: string }>;
  foreignKeys: Array<{ name: string; column: string; refTable: string; refColumn: string }>;
}

export interface RowsPage {
  columns: string[];
  primaryKeys: string[];
  rows: Array<Record<string, unknown>>;
  total: number;
  limit: number;
  offset: number;
  elapsedMs: number;
}

export interface ResultSet {
  columns: string[];
  rows: unknown[][];
  truncated: boolean;
  rowsAffected: number | null;
}

export interface ScriptResult {
  results: ResultSet[];
  statements: number;
  elapsedMs: number;
}

export interface SchemaMap {
  tables: MapTable[];
  foreignKeys: ForeignKey[];
  truncated: boolean;
}

export interface DbUser {
  name: string;
  host: string;
  canLogin: boolean;
  superuser: boolean;
  createDb: boolean;
  createRole: boolean;
  memberOf: string[];
  plugin: string;
  current: boolean;
}

export type Access = "none" | "read" | "write" | "all";

export interface Backup {
  id: string;
  connectionId: string;
  connectionName: string;
  engine: Engine;
  database: string;
  what: "all" | "schema" | "data";
  status: "running" | "done" | "failed" | "cancelled";
  error: string;
  size: number;
  createdAt: number;
  finishedAt: number;
  tool: string;
  imported: boolean;
  user: string;
  /** Made of what a database had before a restore went into it. */
  beforeRestore?: boolean;
}

/** A backup on its way into a database, or one that arrived. */
export interface Restore {
  id: string;
  backupId: string;
  backupDatabase: string;
  connectionId: string;
  connectionName: string;
  engine: Engine;
  database: string;
  replace: boolean;
  /** The backup made first of what was there. */
  savedAs: string;
  status: "running" | "done" | "failed" | "cancelled";
  step: "" | "starting" | "saving" | "restoring" | "finishing";
  percent: number;
  error: string;
  notices: string;
  createdAt: number;
  finishedAt: number;
  user: string;
}

export interface HistoryEntry {
  id: string;
  connectionId: string;
  connectionName: string;
  database: string;
  sql: string;
  ok: boolean;
  elapsedMs: number;
  ranAt: number;
  user: string;
}

export interface NewColumn {
  name: string;
  dataType: string;
  nullable: boolean;
  primaryKey: boolean;
  autoIncrement: boolean;
  defaultValue: string;
}

export type FilterOp =
  | "eq"
  | "neq"
  | "gt"
  | "gte"
  | "lt"
  | "lte"
  | "like"
  | "not_like"
  | "is_null"
  | "not_null";

export interface ColumnFilter {
  column: string;
  op: FilterOp;
  value: string;
}

export interface SqlImportError {
  index: number;
  sqlPreview: string;
  message: string;
}

export interface SqlImportResult {
  executed: number;
  failed: number;
  rowsAffected: number;
  elapsedMs: number;
  rolledBack: boolean;
  errors: SqlImportError[];
}

export type ConflictMode = "error" | "skip" | "replace";

export interface CreateForeignKeyInput {
  name: string;
  column: string;
  refSchema?: string;
  refTable: string;
  refColumn: string;
  onDelete?: string;
  onUpdate?: string;
}

export interface DbSession {
  pid: number;
  user: string;
  database: string;
  client: string;
  state: string;
  waitEvent: string;
  durationSecs: number;
  query: string;
  isSelf: boolean;
}

export interface SessionsResponse {
  supported: boolean;
  note: string;
  items: DbSession[];
}

export interface MyPostgresStatus {
  installed: boolean;
  running: boolean;
  socket: string;
  dataDir: string;
}

export interface SharedDbGrant {
  id: string;
  connectionId: string;
  database: string;
  username: string;
  access: "read" | "write";
  grantedBy: string;
  createdAt: number;
}

export interface AlterColumnInput {
  oldName: string;
  name: string;
  dataType: string;
  nullable: boolean;
  defaultValue: string;
}

/** Every call of the window, on RAST's API client, below `base`. */
export function dbApi(api: ApiClient, base: string = API) {
  const c = (id: string): string => `${base}/connections/${encodeURIComponent(id)}`;
  return {
    version: () => api.get<{ version: string }>(`${base}/version`).then((r) => r.version),
    connections: () => api.get<{ items: Connection[] }>(`${base}/connections`).then((r) => r.items),
    autoconnect: () =>
      api.post<{ items: Connection[]; added: number; errors: unknown }>(`${base}/autoconnect`, {}),
    discover: () =>
      api.get<{ postgresListening: boolean; mysqlListening: boolean; sqliteFiles: string[] }>(`${base}/discover`),
    createConnection: (input: ConnectionInput) =>
      api.post<{ connection: Connection }>(`${base}/connections`, input).then((r) => r.connection),
    updateConnection: (id: string, input: ConnectionInput) =>
      api.patch<{ connection: Connection }>(c(id), input).then((r) => r.connection),
    duplicateConnection: (id: string) =>
      api.post<{ connection: Connection }>(`${c(id)}/duplicate`, {}).then((r) => r.connection),
    deleteConnection: (id: string) => api.del<{ ok: boolean }>(c(id)),
    test: (id: string) => api.post<{ version: string; elapsedMs: number }>(`${c(id)}/test`, {}),
    testDraft: (input: ConnectionInput & { id?: string }) =>
      api.post<{ version: string; elapsedMs: number; sshHostKey: string | null }>(`${base}/connections/test`, input),
    databases: (id: string) => api.get<{ items: DatabaseInfo[] }>(`${c(id)}/databases`).then((r) => r.items),
    createDatabase: (id: string, name: string) =>
      api.post<{ items: DatabaseInfo[] }>(`${c(id)}/databases`, { name }).then((r) => r.items),
    dropDatabase: (id: string, db: string) =>
      api.del<{ items: DatabaseInfo[] }>(`${c(id)}/databases/${encodeURIComponent(db)}`).then((r) => r.items),
    tables: (id: string, database: string) =>
      api.get<{ items: TableInfo[] }>(`${c(id)}/tables`, { database }).then((r) => r.items),
    createTable: (id: string, database: string, schema: string, table: string, columns: NewColumn[]) =>
      api.post<{ sql: string }>(`${c(id)}/tables`, { database, schema, table, columns }),
    dropTable: (id: string, database: string, schema: string, table: string) =>
      api.del<{ ok: boolean }>(`${c(id)}/tables`, { database, schema, table }),
    truncateTable: (id: string, database: string, schema: string, table: string) =>
      api.post<{ ok: boolean }>(`${c(id)}/tables/truncate`, { database, schema, table }),
    renameTable: (id: string, database: string, schema: string, table: string, newName: string) =>
      api.post<{ ok: boolean; table: string }>(`${c(id)}/tables/rename`, { database, schema, table, newName }),
    duplicateTable: (id: string, database: string, schema: string, table: string, newName: string, copyData: boolean) =>
      api.post<{ ok: boolean; table: string }>(`${c(id)}/tables/duplicate`, { database, schema, table, newName, copyData }),
    structure: (id: string, database: string, schema: string, table: string) =>
      api.get<TableStructure>(`${c(id)}/structure`, { database, schema, table }),
    ddl: (id: string, database: string, schema: string, table: string) =>
      api.get<{ ddl: string }>(`${c(id)}/ddl`, { database, schema, table }).then((r) => r.ddl),
    addColumn: (id: string, database: string, schema: string, table: string, column: NewColumn) =>
      api.post<{ ok: boolean }>(`${c(id)}/columns`, { database, schema, table, column }),
    alterColumn: (id: string, database: string, schema: string, table: string, change: AlterColumnInput) =>
      api.patch<{ ok: boolean }>(`${c(id)}/columns`, { database, schema, table, ...change }),
    dropColumn: (id: string, database: string, schema: string, table: string, column: string) =>
      api.del<{ ok: boolean }>(`${c(id)}/columns`, { database, schema, table, column }),
    createIndex: (id: string, database: string, schema: string, table: string, name: string, columns: string[], unique: boolean) =>
      api.post<{ ok: boolean }>(`${c(id)}/indexes`, { database, schema, table, name, columns, unique }),
    dropIndex: (id: string, database: string, schema: string, table: string, name: string) =>
      api.del<{ ok: boolean }>(`${c(id)}/indexes`, { database, schema, table, name }),
    createForeignKey: (id: string, database: string, schema: string, table: string, input: CreateForeignKeyInput) =>
      api.post<{ ok: boolean }>(`${c(id)}/foreign-keys`, { database, schema, table, ...input }),
    dropForeignKey: (id: string, database: string, schema: string, table: string, name: string) =>
      api.del<{ ok: boolean }>(`${c(id)}/foreign-keys`, { database, schema, table, name }),
    sessions: (id: string) => api.get<SessionsResponse>(`${c(id)}/sessions`),
    killSession: (id: string, pid: number, terminate: boolean) =>
      api.post<{ ok: boolean }>(`${c(id)}/sessions/kill`, { pid, terminate }),
    rows: (
      id: string,
      q: { database: string; schema: string; table: string; limit: number; offset: number; orderBy?: string; orderDir?: string; search?: string; filters?: string },
    ) => api.get<RowsPage>(`${c(id)}/rows`, q),
    insertRow: (id: string, database: string, schema: string, table: string, values: Record<string, unknown>) =>
      api.post<{ ok: boolean }>(`${c(id)}/rows`, { database, schema, table, values }),
    updateRow: (
      id: string,
      database: string,
      schema: string,
      table: string,
      pk: Record<string, unknown>,
      values: Record<string, unknown>,
    ) => api.patch<{ rowsAffected: number }>(`${c(id)}/rows`, { database, schema, table, pk, values }),
    deleteRow: (id: string, database: string, schema: string, table: string, pk: Record<string, unknown>) =>
      api.request<{ rowsAffected: number }>("DELETE", `${c(id)}/rows`, { database, schema, table, pk }),
    deleteRowsBatch: (id: string, database: string, schema: string, table: string, pks: Array<Record<string, unknown>>) =>
      api.post<{ rowsAffected: number }>(`${c(id)}/rows/delete-batch`, { database, schema, table, pks }),
    query: (id: string, database: string, sql: string, signal?: AbortSignal) =>
      api.post<ScriptResult>(`${c(id)}/query`, { database, sql }, { signal }),
    explain: (id: string, database: string, sql: string) =>
      api.post<{ plan: string }>(`${c(id)}/explain`, { database, sql }).then((r) => r.plan),
    schemaMap: (id: string, database: string, schema = "") =>
      api.get<SchemaMap>(`${c(id)}/schema-map`, { database, schema }),
    importRows: (
      id: string,
      batch: { database: string; schema: string; table: string; columns: string[]; rows: Array<Array<string | null>>; onConflict?: ConflictMode },
    ) => api.post<{ inserted: number }>(`${c(id)}/import`, batch).then((r) => r.inserted),
    importSql: (
      id: string,
      batch: { database: string; statements: string[]; transactional: boolean; continueOnError: boolean },
    ) => api.post<SqlImportResult>(`${c(id)}/import-sql`, batch),
    exportUrl: (id: string, database: string, schema: string, table: string, format: string) =>
      `${c(id)}/export?${new URLSearchParams({ database, schema, table, format }).toString()}`,
    users: (id: string) => api.get<{ items: DbUser[] }>(`${c(id)}/users`).then((r) => r.items),
    createUser: (id: string, input: Record<string, unknown>) => api.post<{ ok: boolean }>(`${c(id)}/users`, input),
    updateUser: (id: string, input: Record<string, unknown>) => api.patch<{ ok: boolean }>(`${c(id)}/users`, input),
    dropUser: (id: string, name: string, host: string) => api.del<{ ok: boolean }>(`${c(id)}/users`, { name, host }),
    grants: (id: string, name: string, host: string) =>
      api.get<{ lines: string[] }>(`${c(id)}/users/grants`, { name, host }).then((r) => r.lines),
    setAccess: (id: string, name: string, host: string, database: string, access: Access) =>
      api.post<{ ok: boolean }>(`${c(id)}/users/access`, { name, host, database, access }),
    backups: () => api.get<{ items: Backup[] }>(`${base}/backups`).then((r) => r.items),
    startBackup: (id: string, database: string, what: string) =>
      api.post<{ backup: Backup }>(`${c(id)}/backups`, { database, what }).then((r) => r.backup),
    cancelBackup: (bid: string) => api.post<{ ok: boolean }>(`${base}/backups/${encodeURIComponent(bid)}/cancel`, {}),
    deleteBackup: (bid: string) => api.del<{ ok: boolean }>(`${base}/backups/${encodeURIComponent(bid)}`),
    /** Starts it; `restores` says how far it is. */
    restoreBackup: (bid: string, connectionId: string, database: string, how: { replace: boolean; saveFirst: boolean }) =>
      api.post<{ restore: Restore }>(`${base}/backups/${encodeURIComponent(bid)}/restore`, { connectionId, database, ...how }).then((r) => r.restore),
    restores: () => api.get<{ items: Restore[] }>(`${base}/restores`).then((r) => r.items),
    cancelRestore: (rid: string) => api.post<{ ok: boolean }>(`${base}/restores/${encodeURIComponent(rid)}/cancel`, {}),
    forgetRestore: (rid: string) => api.del<{ ok: boolean }>(`${base}/restores/${encodeURIComponent(rid)}`),
    saveBackup: (bid: string, dir: string) =>
      api.post<{ path: string }>(`${base}/backups/${encodeURIComponent(bid)}/save`, { dir }).then((r) => r.path),
    importBackup: (path: string, connectionId: string, database: string) =>
      api.post<{ backup: Backup }>(`${base}/backups/import`, { path, connectionId, database }).then((r) => r.backup),
    downloadUrl: (bid: string) => `${base}/backups/${encodeURIComponent(bid)}/download`,
    history: () => api.get<{ items: HistoryEntry[] }>(`${base}/history`).then((r) => r.items),
    clearHistory: () => api.del<{ items: HistoryEntry[] }>(`${base}/history`),
    myPostgresStatus: () => api.get<MyPostgresStatus>(`${base}/my-postgres/status`),
    startMyPostgres: () => api.post<{ items: Connection[]; added: number }>(`${base}/my-postgres/start`, {}),
    stopMyPostgres: () => api.post<{ ok: boolean }>(`${base}/my-postgres/stop`, {}),
    shares: () => api.get<{ items: SharedDbGrant[] }>(`${base}/shares`).then((r) => r.items),
    createShare: (connectionId: string, database: string, username: string, access: "read" | "write") =>
      api.post<{ grant: SharedDbGrant }>(`${base}/shares`, { connectionId, database, username, access }).then((r) => r.grant),
    deleteShare: (id: string) => api.del<{ ok: boolean }>(`${base}/shares/${encodeURIComponent(id)}`),
  };
}

export type DbApi = ReturnType<typeof dbApi>;
