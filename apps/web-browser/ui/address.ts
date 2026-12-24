// The address bar: what typed text means, and how an address is shown.

import { isLocalhost } from "./messages";

export type Search = "google" | "bing" | "duckduckgo" | "brave";

export const SEARCHES: Record<Search, { label: string; url: string }> = {
  bing: { label: "Bing", url: "https://www.bing.com/search?q=" },
  google: { label: "Google", url: "https://www.google.com/search?q=" },
  duckduckgo: { label: "DuckDuckGo", url: "https://duckduckgo.com/?q=" },
  brave: { label: "Brave Search", url: "https://search.brave.com/search?q=" },
};

function parsed(text: string): string | null {
  try {
    const url = new URL(text);
    const web = url.protocol === "http:" || url.protocol === "https:";
    return web && url.hostname !== "" && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

/** Where typed text leads: the address it is, or a search for it. */
export function destination(typed: string, search: Search): string {
  const text = typed.trim();
  const searched = SEARCHES[search].url + encodeURIComponent(text);
  if (/^https?:\/\//i.test(text)) return parsed(text) ?? searched;
  if (/\s/.test(text)) return searched;
  // ":3001" is a port of this server.
  const port = /^:(\d{1,5})(\/.*)?$/.exec(text);
  if (port) return parsed(`http://localhost:${port[1]}${port[2] ?? "/"}`) ?? searched;
  const [, host = "", number] = /^(\[[0-9a-f:.]+\]|[^/?#:@]+)(:\d{1,5})?(?:[/?#]|$)/i.exec(text) ?? [];
  if (!host) return searched;
  if (isLocalhost(host)) return parsed(`http://${text}`) ?? searched;
  // Numbers alone are addresses only when written as one.
  if (host.startsWith("[") || /^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return parsed(`http://${text}`) ?? searched;
  const name = host.replace(/\.$/, "");
  const named = name.includes(".") && /\.(xn--[a-z0-9-]+|\p{L}{2,})$/iu.test(name) && !name.includes("..");
  if (named) return parsed(`https://${text}`) ?? searched;
  return number ? (parsed(`http://${text}`) ?? searched) : searched;
}

/** An address as the bar shows it while nobody edits it. */
export function shown(address: string): string {
  try {
    const url = new URL(address);
    const rest = `${url.pathname === "/" ? "" : url.pathname}${url.search}${url.hash}`;
    const plain = url.protocol === "https:" || isLocalhost(url.hostname);
    return `${plain ? "" : `${url.protocol}//`}${url.host.replace(/^www\./, "")}${decode(rest)}`;
  } catch {
    return address;
  }
}

/** Percent-encoded text as people read it; blanks and the like stay encoded. */
function decode(text: string): string {
  try {
    return decodeURI(text).replace(/[\s\p{C}]/gu, encodeURIComponent);
  } catch {
    return text;
  }
}

/** What to call a page that has not said its title. */
export function nameOf(address: string): string {
  try {
    return new URL(address).host.replace(/^www\./, "");
  } catch {
    return address;
  }
}
