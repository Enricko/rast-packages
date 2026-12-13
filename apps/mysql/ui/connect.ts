// What the MySQL window shows, worked out from RAST's answer: no DOM here, so
// the tests run it in Node.

/** `GET /api/mysql/status` and `POST /api/mysql/start`. */
export interface Status {
  installed?: boolean;
  version?: string | null;
  /** The account has it switched on: it runs, and starts again by itself. */
  on?: boolean;
  /** It runs now; `null` when RAST cannot tell (no Docker). */
  running?: boolean | null;
  state?: "running" | "preparing";
  message?: string;
  socket?: string;
  clientFile?: string;
  dataDir?: string;
  user?: string;
}

export type Shown = "off" | "starting" | "running" | "unknown";

/** Where the server is now, as the window says it. */
export function shown(status: Status): Shown {
  if (status.running === null || status.running === undefined) return status.on ? "unknown" : "off";
  if (status.running) return "running";
  return status.on ? "starting" : "off";
}

export const LABELS: Record<Shown, string> = {
  off: "Off",
  starting: "Starting…",
  running: "Running",
  unknown: "Switched on",
};

/** MySQL's own version from the package's (8.4.13 or 8.4.13.1 → 8.4.13). */
export function mysqlVersion(version: string | null | undefined): string {
  return version ? version.split(".").slice(0, 3).join(".") : "";
}

/** How the account's programs connect, ready to copy: every one through the socket. */
export function examples(socket: string, clientFile: string): Array<{ label: string; code: string }> {
  const quoted = JSON.stringify(socket);
  return [
    { label: "MySQL client", code: `mysql --defaults-file=${clientFile}` },
    {
      label: "PHP (PDO)",
      code: `new PDO("mysql:unix_socket=${socket};dbname=app", "root", $password);`,
    },
    {
      label: "Python (PyMySQL)",
      code: `pymysql.connect(unix_socket=${quoted}, user="root", password=password, database="app")`,
    },
    {
      label: "Node.js (mysql2)",
      code: `mysql.createConnection({ socketPath: ${quoted}, user: "root", password, database: "app" })`,
    },
    { label: "URL", code: `mysql://root:PASSWORD@localhost/app?socket=${encodeURIComponent(socket)}` },
  ];
}

/** The home folder's paths as File Station shows them (`/home/alice/x` → `/x`). */
export function inHome(path: string, home: string): string {
  const prefix = home.endsWith("/") ? home : `${home}/`;
  return path.startsWith(prefix) ? `/${path.slice(prefix.length)}` : path;
}
