// What search_documents found (src/documents/mod.rs), as the chat shows it:
// each passage with a link to its file, at its page.

import { h } from "../../core/dom";
import { viewLink } from "./markdown";
import { fileLink } from "./view";

export interface Source {
  label: string;
  path: string;
  page?: number;
  text: string;
}

export interface Found {
  sources: Source[];
  /** What was left out, or is still being read. */
  note: string;
}

const NOTES = /\n\n(?=Still being read: |Not searched:\n|The folder holds more )/;

/** The passages in the tool's answer, in order. */
export function foundIn(output: string): Found {
  const heads: Array<{ label: string; target: string; at: number; from: number }> = [];
  for (const match of output.matchAll(/^(\d+)\. \[(.*)\]\(<(\/[^<>\n]*)>\)$/gm)) {
    // A document may hold such a line itself: only the next number counts.
    if (Number(match[1]) !== heads.length + 1) continue;
    heads.push({ label: match[2]!, target: match[3]!, at: match.index, from: match.index + match[0].length });
  }
  const sources: Source[] = [];
  heads.forEach((head, n) => {
    const link = fileLink(head.target.replace(/%3C/g, "<").replace(/%3E/g, ">").replace(/%25/g, "%"));
    const text = output.slice(head.from, heads[n + 1]?.at ?? output.length);
    if (link) sources.push({ label: head.label, ...link, text: (n === heads.length - 1 ? text.split(NOTES)[0]! : text).trim() });
  });
  const rest = output.slice(heads[heads.length - 1]?.from ?? 0);
  const note = rest.split(NOTES).slice(1).join("\n\n").trim();
  return { sources, note };
}

/** The passages as a list, or null when the answer has none. */
export function sourceList(output: string): HTMLElement | null {
  const { sources, note } = foundIn(output);
  if (!sources.length) return null;
  return h(
    "div",
    { class: "ai-sources" },
    h(
      "ol",
      { class: "ai-sources-list" },
      ...sources.map((source) =>
        h(
          "li",
          {},
          viewLink({ viewPath: source.path, viewPage: source.page }, document.createTextNode(source.label)),
          h("p", { class: "ai-sources-text small muted", title: source.text }, source.text.replace(/\s+/g, " ").slice(0, 260)),
        ),
      ),
    ),
    note ? h("p", { class: "ai-tool-note small muted" }, note) : null,
  );
}
