// The browser's own small pages: when a website cannot be reached, or an
// address opens elsewhere.

import { End } from "./wire";

const STYLE = `
:root{color-scheme:light dark;--text:#1c2430;--soft:#5b6675;--page:#f6f8fb;--line:#d5dce6;--button:#1f6fd6}
@media (prefers-color-scheme:dark){:root{--text:#e6ebf3;--soft:#9aa7b8;--page:#12171e;--line:#2b3542;--button:#4c94ee}}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;background:var(--page);color:var(--text);
font:15px/1.6 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:440px}
h1{margin:0 0 6px;font-size:20px;line-height:1.35;font-weight:600;text-wrap:balance}
p{margin:0;color:var(--soft);overflow-wrap:anywhere}
a{display:inline-block;margin-top:20px;padding:7px 16px;border-radius:7px;background:var(--button);color:#fff;
text-decoration:none;font-weight:500}
a:focus-visible{outline:2px solid var(--button);outline-offset:3px}`;

export function escape(text: string): string {
  return text.replace(/[&<>"']/g, (one) => `&#${one.charCodeAt(0)};`);
}

/** A page that says one thing, with at most one way on. */
export function notice(title: string, text: string, again?: string): string {
  const button = again ? `<a href="${escape(again)}">Try again</a>` : "";
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${escape(title)}</title><style>${STYLE}</style><main><h1>${escape(title)}</h1><p>${escape(text)}</p>${button}</main></html>`;
}

/** Why there is no page: how the connection ended, or what the answer was like. */
export type Why = End | "secure" | "other" | "round" | "nowhere";

/** Why a website could not be reached, for the person who opened it. */
export function reason(url: URL, end: Why, local: boolean): [title: string, text: string] {
  const host = url.host;
  if (end === "round") return [`${host} leads round in circles`, "Each of its addresses leads to the next one, without an end."];
  if (end === "nowhere") return [`${host} leads out of the browser`, "It names an address for another program, or none at all."];
  if (local) {
    switch (end) {
      case End.Refused:
        return [`${host} has not answered`, "The program on this port may be stopped. Start it, then try again."];
      case End.Closed:
        return [`${host} stays closed`, "RAST keeps its own ports, SSH, mail and databases out of the browser."];
      case End.TooSlow:
        return [`${host} takes too long to answer`, "The program may still be starting. Try again in a moment."];
      case "secure":
        return [`${host} has a certificate of its own`, `Open it as http://${host} if the program offers that.`];
      default:
        return [`${host} ended the connection`, "The program on this port may speak something other than HTTP."];
    }
  }
  switch (end) {
    case End.NoName:
      return [`${host} was not found`, "Check the address for a typing mistake."];
    case End.Closed:
      return [`${host} stays closed`, "This address leads into the server or its own network. The browser opens public websites here."];
    case End.TooSlow:
      return [`${host} takes too long to answer`, "The website may be busy, or away for a moment."];
    case End.TooMany:
      return ["Too many connections are open", "Close some tabs, then try again."];
    case "secure":
      return [`The connection to ${host} is not private`, "Its certificate is not one that browsers trust, so the page was not opened."];
    default:
      return [`${host} could not be reached`, "The website may be away, or the server's connection is interrupted."];
  }
}
