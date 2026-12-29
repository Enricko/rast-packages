// What phpMyAdmin's window does after asking RAST to start it: show it, wait
// and ask again, or say what is in the way. And which MySQL server it opens:
// the account's own, or, for administrators, the one the whole server uses.

export type ServerId = "account" | "server";

/** A MySQL server this account may open. */
export interface Server {
  id: ServerId;
  name: string;
  version?: string | null;
}

/** `GET /api/phpmyadmin/status`. RAST before 0.13.5 names no servers: it
 * opens the account's own. */
export interface Status {
  servers?: Server[];
}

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
const NAMES: Record<ServerId, string> = { account: "Your own MySQL", server: "This server's MySQL" };

/** What the window was opened with: another app asks for a database on one of
 * the servers; the desktop gives back the server it showed. */
export function asked(params: unknown): { server?: ServerId; database?: string } {
  if (typeof params !== "object" || params === null) return {};
  const { server, database } = params as Record<string, unknown>;
  return {
    ...(server === "account" || server === "server" ? { server } : {}),
    ...(typeof database === "string" && database ? { database } : {}),
  };
}

/** The server to open: the one asked for, whether it runs or not (RAST says
 * what is in the way), else the one shown last, else the first. `null`: what
 * RAST opens by itself. */
export function pickServer(servers: Server[] | undefined, wanted: ServerId | undefined, last: string | null): ServerId | null {
  if (!servers) return null;
  return wanted ?? (servers.find((one) => one.id === last) ?? servers[0])?.id ?? null;
}

/** The servers to choose from: those on offer, and the one being opened. */
export function choices(servers: Server[] | undefined, open: ServerId | null): Server[] {
  const all = servers ?? [];
  if (!open || all.some((one) => one.id === open)) return all;
  return [...all, { id: open, name: NAMES[open] }];
}

/** phpMyAdmin's page of a database, or its first page. */
export function pageOf(url: string, database: string | undefined): string {
  if (!database) return url;
  const page = new URL(url, "http://rast.invalid");
  page.pathname = `${URL_PREFIX}index.php`;
  page.searchParams.set("route", "/database/structure");
  page.searchParams.set("db", database);
  return page.pathname + page.search;
}

/** RAST started phpMyAdmin, or is preparing it. */
export function afterStart(started: Started, database?: string): Next {
  if (started.state === "running") {
    const url = started.url && started.url.startsWith(URL_PREFIX) ? started.url : URL_PREFIX;
    return { kind: "show", url: pageOf(url, database) };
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

/** How soon after one new start the window waits for the person before it
 * starts phpMyAdmin again. */
export const AGAIN_AFTER_MS = 20_000;

/** The frame shows RAST's own page: phpMyAdmin ended behind it. */
export function isGone(title: string | null | undefined): boolean {
  return /^phpMyAdmin (is not running|did not answer)$/.test(title ?? "");
}

/** The page to go back to once it runs again: the one that was asked for. */
export function pageBefore(pathname: string, search: string): string | null {
  return pathname.startsWith(URL_PREFIX) ? pathname + search : null;
}

/** phpMyAdmin's version without RAST's build number (5.2.3.1 is 5.2.3). */
export function phpMyAdminVersion(version: string | null | undefined): string {
  return (version ?? "").split(".").slice(0, 3).join(".");
}
