// What RAST Browser's window (at RAST's own address) and its page (at the
// browser's own address) say to each other. The window builds from this file
// too (`scripts/build-ui.sh` copies it).

/** The page's two addresses: websites, and this server's localhost. */
export type Place = "web" | "local";

/** The page's first word to the window around it. */
export const HELLO = "rast-browser.hello";
/** The window's answer, with the port both speak over from then on. */
export const START = "rast-browser.start";

export interface Start {
  type: typeof START;
  place: Place;
}

/** What a tab shows, as the window's tab strip and address bar need it. */
export interface TabState {
  url: string;
  title: string;
  /** A small picture as a `data:` address, or none. */
  icon: string | null;
  loading: boolean;
  back: boolean;
  forward: boolean;
}

/** The window tells the page. */
export type ToPage =
  /** Open an address in a tab, made when it is new. */
  | { do: "open"; tab: string; url: string }
  /** Show one tab (the others stay as they are behind it), or none. */
  | { do: "show"; tab: string | null }
  | { do: "close"; tab: string }
  | { do: "back" | "forward" | "reload" | "stop"; tab: string }
  /** Forget what websites keep in this browser: sign-ins, files, settings. */
  | { do: "forget" }
  /** A new way out: the port with it leads to the relay for `place`. */
  | { do: "relay"; place: Place }
  /** The relay for `place` is away until the next one comes. */
  | { do: "relay-gone"; place: Place };

/** The page tells the window. */
export type FromPage =
  /** It runs, and takes tabs. */
  | { is: "ready" }
  /** This browser cannot run it, in words. */
  | { is: "unable"; message: string }
  | { is: "tab"; tab: string; state: TabState }
  /** A page opened a tab of its own: to go on in it (`front`), or for later. */
  | { is: "opened"; tab: string; from: string; front: boolean }
  /** A page closed the tab it is in. */
  | { is: "closed"; tab: string }
  /** A file that a page wanted to save did not come. */
  | { is: "unsaved"; name: string }
  /** The tab goes to an address that belongs to the other place; `from` led there with a redirect. */
  | { is: "elsewhere"; tab: string; url: string; from?: string }
  /** A key for the window, pressed while a page has the keyboard. */
  | { is: "key"; key: "address" | "new" | "close" | "next" | "previous" }
  /** What websites kept is forgotten. */
  | { is: "forgotten" };

/** Whether a host is this server's localhost, as the relay sees it. */
export function isLocalhost(host: string): boolean {
  const name = host.toLowerCase().replace(/\.$/, "");
  return name === "localhost" || name.endsWith(".localhost") || name === "127.0.0.1" || name === "[::1]";
}

/** The place an address belongs to. */
export function placeOf(url: URL): Place {
  return isLocalhost(url.hostname) ? "local" : "web";
}
