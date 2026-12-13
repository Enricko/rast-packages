// What phpMyAdmin's window does after asking RAST to start it: show it, wait
// and ask again, or say what is in the way.

export interface Started {
  state: "running" | "preparing";
  url?: string;
  version?: string;
  message?: string;
}

/** What the account's MySQL server is (`GET /api/mysql/status`). */
export interface MysqlStatus {
  installed?: boolean;
  on?: boolean;
  /** null: RAST cannot tell. */
  running?: boolean | null;
}

export type Next =
  | { kind: "show"; url: string }
  | { kind: "wait"; message: string; ms: number }
  | { kind: "stop"; message: string; appCenter: boolean };

/** How long to wait before asking again while the server prepares phpMyAdmin. */
export const PREPARING_RETRY_MS = 5000;
/** How long to wait before asking again while MySQL starts. */
export const MYSQL_RETRY_MS = 3000;
/** How many times the window asks again while MySQL starts (about 3 minutes). */
export const MYSQL_TRIES = 60;

const URL_PREFIX = "/phpmyadmin/";

/** RAST started phpMyAdmin, or is preparing it. */
export function afterStart(started: Started): Next {
  if (started.state === "running") {
    const url = started.url && started.url.startsWith(URL_PREFIX) ? started.url : URL_PREFIX;
    return { kind: "show", url };
  }
  return { kind: "wait", message: started.message ?? "phpMyAdmin is being set up on this server…", ms: PREPARING_RETRY_MS };
}

/**
 * RAST refused or failed to start phpMyAdmin. MySQL's first start creates
 * the databases and can take longer than RAST waits: while MySQL is switched
 * on and not running yet, the window asks again.
 */
export function afterFailure(message: string, mysql: MysqlStatus | null, tries: number): Next {
  if (mysql?.on && mysql.running === false && tries < MYSQL_TRIES) {
    return { kind: "wait", message: "Starting your MySQL server. The first start sets up its databases…", ms: MYSQL_RETRY_MS };
  }
  return { kind: "stop", message, appCenter: /App Center/.test(message) };
}

/** phpMyAdmin's version without RAST's build number (5.2.3.1 is 5.2.3). */
export function phpMyAdminVersion(version: string | null | undefined): string {
  return (version ?? "").split(".").slice(0, 3).join(".");
}
