// `Refresh`, read as HTML has browsers read it ("shared declarative refresh
// steps"): the page layer translates the one in a page's text, and this one
// comes beside it.

/** After how many seconds a page goes on, and where to (null: it is asked for again). Null for what browsers ignore. */
export function refreshes(said: string, base: URL): { seconds: number; url: URL | null } | null {
  const [, digits, rest] = /^\s*(\d*)([\s\S]*)$/.exec(said)!;
  if (!digits && !rest.startsWith(".")) return null;
  const after = rest.replace(/^[\d.]*/, "");
  if (after && !/^[;,\s]/.test(after)) return null;
  const named = after.replace(/^\s*[;,]?\s*/, "").replace(/^url\s*=\s*/i, "");
  const address = /^["']/.test(named) ? named.slice(1).split(named[0])[0] : named;
  const seconds = Number(digits || 0);
  if (!address.trim()) return { seconds, url: null };
  try {
    const url = new URL(address, base);
    return url.protocol === "https:" || url.protocol === "http:" ? { seconds, url } : null;
  } catch {
    return null;
  }
}
