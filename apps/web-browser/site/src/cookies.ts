// The websites' cookies. The page layer's jar keeps them; this one adds
// what a browser checks and it leaves out: a site sets cookies for itself
// alone, a page's scripts read only their own site's, and never the ones
// kept from scripts.

import { CookieJar, type Cookie } from "@mercuryworkshop/scramjet";
import { getPublicSuffix } from "tldts";

/** Most cookies of one domain; the oldest rules of browsers say 180. */
const PER_DOMAIN = 180;

const idOf = (cookie: Cookie): string => `${cookie.domain}@${cookie.path}@${cookie.name}`;

/** Whether anyone can register names below `domain` (com, co.uk, github.io). */
function isShared(domain: string): boolean {
  return getPublicSuffix(domain, { allowPrivateDomains: true }) === domain;
}

/** Whether a page at `host` may set a cookie for `domain`. */
export function mayCover(host: string, domain: string): boolean {
  if (host === domain) return true;
  const isAddress = /^[\d.]+$/.test(host) || host.startsWith("[");
  return !isAddress && host.endsWith(`.${domain}`) && !isShared(domain);
}

function attribute(text: string, name: string): string | null {
  let found: string | null = null;
  for (const part of text.split(";").slice(1)) {
    const at = part.indexOf("=");
    const key = (at < 0 ? part : part.slice(0, at)).trim().toLowerCase();
    if (key === name) found = at < 0 ? "" : part.slice(at + 1).trim();
  }
  return found;
}

interface Inside {
  cookies: Record<string, Cookie>;
  byDomain: Map<string, Cookie[]>;
}

export interface JarChange {
  id: string;
  cookie: Cookie | null;
}

export class SiteJar extends CookieJar {
  /** Hears of every cookie set or removed (not of a load). */
  onChange: ((change: JarChange) => void) | null = null;

  private get inside(): Inside {
    return this as unknown as Inside;
  }

  /** A site's answer sets a cookie. */
  override setCookies(text: string, url: URL): void {
    const domain = (attribute(text, "domain") ?? "").replace(/^\./, "").toLowerCase();
    if (domain && !mayCover(url.hostname, domain)) return;
    const key = domain || url.hostname;
    const kept = this.inside.byDomain.get(key);
    if (kept && kept.length >= PER_DOMAIN) this.forget(idOf(kept[0]));
    const before = { ...this.inside.cookies };
    super.setCookies(text, url);
    if (!this.onChange) return;
    const after = this.inside.cookies;
    for (const id of Object.keys(after)) if (after[id] !== before[id]) this.onChange({ id, cookie: after[id] });
    for (const id of Object.keys(before)) if (!(id in after)) this.onChange({ id, cookie: null });
  }

  /** A page's script sets one: never one that is kept from scripts. */
  setFromPage(text: string, url: URL): void {
    if (attribute(text, "httponly") !== null) return;
    const name = text.split(";")[0].split("=")[0].trim();
    for (const cookie of this.reaching(url.hostname)) if (cookie.httpOnly && cookie.name === name) return;
    this.setCookies(text, url);
  }

  /** The cookies a page's scripts may read, as its own jar takes them. */
  forPage(host: string): string {
    const own: Record<string, Cookie> = {};
    for (const cookie of this.reaching(host)) if (!cookie.httpOnly) own[idOf(cookie)] = cookie;
    return JSON.stringify(own);
  }

  /** Forget the cookies of these domains. */
  forgetWhere(of: (domain: string) => boolean): void {
    for (const [domain, cookies] of [...this.inside.byDomain]) {
      if (!of(domain)) continue;
      for (const id of cookies.map(idOf)) {
        this.forget(id);
        this.onChange?.({ id, cookie: null });
      }
    }
  }

  /** What another window of this browser changed. */
  apply({ id, cookie }: JarChange): void {
    this.forget(id);
    if (!cookie) return;
    const { cookies, byDomain } = this.inside;
    cookies[id] = cookie;
    const key = cookie.domain!.slice(1);
    byDomain.set(key, [...(byDomain.get(key) ?? []), cookie]);
  }

  private forget(id: string): void {
    const { cookies, byDomain } = this.inside;
    const cookie = cookies[id];
    if (!cookie) return;
    delete cookies[id];
    const key = cookie.domain!.slice(1);
    const rest = (byDomain.get(key) ?? []).filter((one) => one !== cookie);
    if (rest.length > 0) byDomain.set(key, rest);
    else byDomain.delete(key);
  }

  /** The cookies of a host and of the domains above it that cover it. */
  private *reaching(host: string): Iterable<Cookie> {
    for (let key = host; ; key = key.slice(key.indexOf(".") + 1)) {
      for (const cookie of this.inside.byDomain.get(key) ?? []) if (!cookie.hostOnly || key === host) yield cookie;
      if (!key.includes(".")) return;
    }
  }
}
