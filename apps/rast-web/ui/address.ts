// RAST Web's address bar: what typed text opens, and small input helpers
// (tested in ui-tests/rastweb.test.ts).

export type SearchId = "bing" | "duckduckgo" | "brave" | "wikipedia";

/** Search engines that answer without JavaScript (RAST Web runs none).
 *  `url` takes the typed words; `action` and `param` are the start page's
 *  search form. */
export const SEARCHES: Array<{ id: SearchId; label: string; url: string; action: string; param: string }> = [
  { id: "bing", label: "Bing", url: "https://www.bing.com/search?q=", action: "https://www.bing.com/search", param: "q" },
  { id: "duckduckgo", label: "DuckDuckGo", url: "https://html.duckduckgo.com/html/?q=", action: "https://html.duckduckgo.com/html/", param: "q" },
  { id: "brave", label: "Brave Search", url: "https://search.brave.com/search?q=", action: "https://search.brave.com/search", param: "q" },
  { id: "wikipedia", label: "Wikipedia", url: "https://en.wikipedia.org/w/index.php?search=", action: "https://en.wikipedia.org/w/index.php", param: "search" },
];

export function search(id: string | null | undefined): (typeof SEARCHES)[number] {
  return SEARCHES.find((s) => s.id === id) ?? SEARCHES[0]!;
}

/** What typed text opens: the address (https added), or a search. */
export function addressFor(typed: string, engine: SearchId): string | null {
  const text = typed.trim();
  if (!text) return null;
  if (/^https?:\/\//i.test(text)) return text;
  const looksLikeHost =
    !/\s/.test(text) &&
    (/^[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}(:\d{1,5})?([/?#].*)?$/i.test(text) ||
      /^localhost(:\d{1,5})?([/?#].*)?$/i.test(text) ||
      /^\d{1,3}(\.\d{1,3}){3}(:\d{1,5})?([/?#].*)?$/.test(text));
  if (looksLikeHost) return `https://${text}`;
  return `${search(engine).url}${encodeURIComponent(text)}`;
}

/** A page's name for the title bar: its title, else its site. */
export function pageName(title: string, url: string): string {
  if (title.trim()) return title.trim();
  try {
    return url ? new URL(url).host : "";
  } catch {
    return url;
  }
}

/** DOM-style modifier bits: Alt 1, Ctrl 2, Meta 4, Shift 8 (Cmd is Ctrl on a Mac). */
export function modifierBits(
  event: { altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean },
  mac: boolean,
): number {
  let bits = 0;
  if (event.altKey) bits |= 1;
  if (event.ctrlKey || (mac && event.metaKey)) bits |= 2;
  if (event.metaKey && !mac) bits |= 4;
  if (event.shiftKey) bits |= 8;
  return bits;
}

/** The text a key types (shortcuts type nothing). */
export function typedText(
  event: { key: string; altKey: boolean; ctrlKey: boolean; metaKey: boolean },
  mac: boolean,
): string | undefined {
  if ([...event.key].length !== 1) return undefined;
  const shortcut = mac ? event.metaKey : (event.ctrlKey && !event.altKey) || event.metaKey;
  return shortcut ? undefined : event.key;
}

/** Wheel distance in CSS pixels. */
export function wheelPixels(delta: number, mode: number, page: number): number {
  if (mode === 1) return delta * 40;
  if (mode === 2) return delta * page;
  return delta;
}

/** A size for people: 2.4 MB. */
export function sizeText(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}
