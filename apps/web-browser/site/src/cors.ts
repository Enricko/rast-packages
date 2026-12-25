// What a page may read of another site: the rules of the Fetch standard
// (CORS), which the page layer leaves out. In a normal browser the network
// layer keeps them; here every website is fetched through this page, so they
// are kept here.

export type RawHeaders = [string, string][];

/** Headers a page may always send along (with a plain content type). */
const PLAIN = new Set(["accept", "accept-language", "content-language"]);
const PLAIN_TYPES = new Set(["application/x-www-form-urlencoded", "multipart/form-data", "text/plain"]);
/** Headers the browser itself adds, not the page. */
const BROWSERS = new Set([
  "accept-encoding",
  "access-control-request-headers",
  "access-control-request-method",
  "cache-control",
  "connection",
  "content-length",
  "cookie",
  "dnt",
  "host",
  "if-modified-since",
  "if-none-match",
  "origin",
  "pragma",
  "priority",
  "referer",
  "save-data",
  "te",
  "upgrade-insecure-requests",
  "user-agent",
]);

export function header(headers: RawHeaders, name: string): string | null {
  const values = headers.filter(([key]) => key.toLowerCase() === name).map(([, value]) => value);
  return values.length > 0 ? values.join(", ") : null;
}

function plain(name: string, value: string): boolean {
  if (value.length > 128) return false;
  if (PLAIN.has(name)) return true;
  if (name === "content-type") return PLAIN_TYPES.has(value.split(";")[0].trim().toLowerCase());
  if (name === "range") return /^bytes=\d+-\d*$/.test(value.trim());
  return false;
}

/** The headers a page added that the other site has to agree to. */
export function addedHeaders(headers: RawHeaders): string[] {
  const added = new Set<string>();
  for (const [key, value] of headers) {
    const name = key.toLowerCase();
    if (BROWSERS.has(name) || name.startsWith("sec-") || name.startsWith("proxy-")) continue;
    if (!plain(name, value)) added.add(name);
  }
  return [...added].sort();
}

/** Whether the other site is asked before the request (a preflight). */
export function asksFirst(method: string, headers: RawHeaders): boolean {
  return !["GET", "HEAD", "POST"].includes(method.toUpperCase()) || addedHeaders(headers).length > 0;
}

/** Headers of an answer that another site may read without more. */
const OPEN = new Set([
  "cache-control",
  "content-language",
  "content-length",
  "content-type",
  "expires",
  "last-modified",
  "pragma",
]);
/** Headers the browser itself needs; a script never sees them. */
const NEEDED = new Set(["content-encoding", "location", "set-cookie", "transfer-encoding"]);

/** The headers of an answer that a page of another site gets to see. */
export function readable(answer: RawHeaders, credentials: boolean): RawHeaders {
  const named = new Set(
    (header(answer, "access-control-expose-headers") ?? "").split(",").map((one) => one.trim().toLowerCase()),
  );
  const all = !credentials && named.has("*");
  return answer.filter(([key]) => {
    const name = key.toLowerCase();
    return OPEN.has(name) || NEEDED.has(name) || named.has(name) || (all && name !== "authorization");
  });
}

/** Whether an answer lets pages of `origin` read it. */
export function mayRead(answer: RawHeaders, origin: string, credentials: boolean): boolean {
  const allowed = header(answer, "access-control-allow-origin");
  if (allowed === null) return false;
  if (allowed.trim() === "*") return !credentials;
  if (allowed.trim() !== origin) return false;
  return !credentials || header(answer, "access-control-allow-credentials")?.trim() === "true";
}

/** Whether the answer to a preflight allows the request. */
export function mayAsk(
  answer: { status: number; headers: RawHeaders },
  origin: string,
  credentials: boolean,
  method: string,
  headers: RawHeaders,
): boolean {
  if (answer.status < 200 || answer.status > 299) return false;
  if (!mayRead(answer.headers, origin, credentials)) return false;
  const list = (name: string): string[] =>
    (header(answer.headers, name) ?? "").split(",").map((one) => one.trim()).filter(Boolean);
  const methods = list("access-control-allow-methods");
  const verb = method.toUpperCase();
  const methodAllowed =
    ["GET", "HEAD", "POST"].includes(verb) || methods.includes(verb) || (!credentials && methods.includes("*"));
  if (!methodAllowed) return false;
  const names = list("access-control-allow-headers").map((one) => one.toLowerCase());
  return addedHeaders(headers).every(
    (name) => names.includes(name) || (!credentials && names.includes("*") && name !== "authorization"),
  );
}

/** How long an answer to a preflight counts, in seconds. */
export function preflightAge(answer: RawHeaders): number {
  const age = Number.parseInt(header(answer, "access-control-max-age") ?? "", 10);
  return Number.isFinite(age) ? Math.min(Math.max(age, 0), 7200) : 5;
}
