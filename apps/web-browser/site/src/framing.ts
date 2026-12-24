// Whether a site lets another one show it in a frame (`X-Frame-Options`,
// and `frame-ancestors` of its Content-Security-Policy). The page layer
// drops both; without them any page could put another site in a frame, with
// the person signed in there.

import { header, type RawHeaders } from "./cors";

/** The `frame-ancestors` lists of an answer, one for each policy that has one. */
function ancestorLists(headers: RawHeaders): string[][] {
  const lists: string[][] = [];
  for (const [name, value] of headers) {
    if (name.toLowerCase() !== "content-security-policy") continue;
    for (const policy of value.split(",")) {
      for (const directive of policy.split(";")) {
        const [key, ...sources] = directive.trim().split(/\s+/);
        if (key.toLowerCase() !== "frame-ancestors") continue;
        lists.push(sources);
        break; // only the first of a policy counts
      }
    }
  }
  return lists;
}

/** Whether a source expression of a policy means `origin`. */
export function matches(source: string, origin: URL, self: URL): boolean {
  const text = source.toLowerCase();
  if (text === "'none'") return false;
  if (text === "'self'") return origin.origin === self.origin;
  if (text === "*") return origin.protocol === "https:" || origin.protocol === "http:";
  if (/^[a-z][a-z0-9+.-]*:$/.test(text)) return origin.protocol === text || (text === "http:" && origin.protocol === "https:");
  const parts = /^(?:([a-z][a-z0-9+.-]*):\/\/)?(\*|(?:\*\.)?[a-z0-9_.-]+|\[[0-9a-f:]+\])(?::(\d+|\*))?(?:\/.*)?$/.exec(text);
  if (!parts) return false;
  const [, scheme, host, port] = parts;
  const wanted = scheme ? `${scheme}:` : self.protocol;
  if (origin.protocol !== wanted && !(wanted === "http:" && origin.protocol === "https:")) return false;
  if (host.startsWith("*.")) {
    if (!origin.hostname.endsWith(host.slice(1))) return false;
  } else if (host !== "*" && host !== origin.hostname) {
    return false;
  }
  if (port === "*") return true;
  const standard = (protocol: string): string => (protocol === "https:" ? "443" : "80");
  const actual = origin.port || standard(origin.protocol);
  if (port) return port === actual;
  return actual === standard(origin.protocol);
}

/** Whether `page` may be shown in a frame of a page at `around`. */
export function mayFrame(headers: RawHeaders, page: URL, around: URL): boolean {
  const lists = ancestorLists(headers);
  // A policy that says who may takes the older header's place.
  if (lists.length > 0) return lists.every((sources) => sources.some((source) => matches(source, around, page)));
  const options = header(headers, "x-frame-options");
  if (options === null) return true;
  const said = new Set(options.split(",").map((one) => one.trim().toLowerCase()).filter(Boolean));
  if (said.has("deny")) return false;
  if (said.has("sameorigin")) return around.origin === page.origin;
  return true; // unknown words are passed over, as browsers do
}
