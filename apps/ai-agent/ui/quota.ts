// A quota table as 9router's tracker draws it: per window a coloured dot and
// name, a bar of what is left with what was used under it, when it starts
// again, and a button that hides the row. The Quota page and the usage
// limits under the message box both use it.

import { h } from "../../core/dom";
import { iconSvg } from "../../core/icons";
import { countdown, quotaFigures, quotaTone, resetLabel, type QuotaWindow } from "./model";

const HIDDEN_KEY = "rast.agent.quota-hidden";

/** Rows hidden per provider kind (this browser). */
export function hiddenRows(kind: string): Set<string> {
  try {
    const all = JSON.parse(window.localStorage.getItem(HIDDEN_KEY) ?? "{}") as Record<string, string[]>;
    return new Set(Array.isArray(all[kind]) ? all[kind] : []);
  } catch {
    return new Set();
  }
}

export function setHiddenRows(kind: string, names: Set<string>): void {
  try {
    const all = JSON.parse(window.localStorage.getItem(HIDDEN_KEY) ?? "{}") as Record<string, string[]>;
    if (names.size) all[kind] = [...names];
    else delete all[kind];
    window.localStorage.setItem(HIDDEN_KEY, JSON.stringify(all));
  } catch {
    /* a per-browser convenience only */
  }
}

export interface QuotaTableOptions {
  now: number;
  /** Smaller rows (the popover under the message box). */
  compact?: boolean;
  /** The provider kind whose hidden rows apply (none: every row shows). */
  kind?: string;
  /** A row was hidden or shown again: draw again. */
  onChange?: () => void;
  /** What the head says after the count ("Checked 2 min ago"). */
  note?: HTMLElement | string | null;
}

export function quotaTable(windows: QuotaWindow[], options: QuotaTableOptions): HTMLElement {
  const hidden = options.kind ? hiddenRows(options.kind) : new Set<string>();
  const shown = windows.filter((w) => !hidden.has(w.name));
  const gone = windows.length - shown.length;
  const head = h(
    "div",
    { class: "ai-qt-head" },
    h("span", {}, `${windows.length} quota${windows.length === 1 ? "" : "s"}`),
    gone && options.kind
      ? h(
          "button",
          {
            class: "ai-qt-unhide",
            type: "button",
            onClick: () => {
              setHiddenRows(options.kind!, new Set());
              options.onChange?.();
            },
          },
          `${gone} hidden · Show`,
        )
      : null,
    options.note ? h("span", { class: "ai-qt-note" }, options.note) : null,
  );
  const hide = options.kind && options.onChange
    ? (name: string) => {
        const next = hiddenRows(options.kind!);
        next.add(name);
        setHiddenRows(options.kind!, next);
        options.onChange?.();
      }
    : null;
  return h(
    "div",
    { class: `ai-qt${options.compact ? " is-compact" : ""}` },
    head,
    h("div", { class: "ai-qt-rows" }, ...shown.map((w) => quotaRow(w, options.now, hide))),
  );
}

function quotaRow(w: QuotaWindow, now: number, hide: ((name: string) => void) | null): HTMLElement {
  const { left, used } = quotaFigures(w);
  const tone = quotaTone(left);
  const fill = h("span", { class: "ai-qt-fill" });
  fill.style.width = `${left ?? 0}%`;
  const ahead = w.resetsAt && w.resetsAt > now ? w.resetsAt : null;
  return h(
    "div",
    { class: `ai-qt-row is-${tone}` },
    h("span", { class: "ai-qt-name", title: w.models?.length ? `${w.name}: ${w.models.join(", ")}` : w.name }, h("span", { class: "ai-qt-dot" }), h("span", { class: "ai-qt-label" }, w.name)),
    h(
      "span",
      { class: "ai-qt-meter" },
      h("span", { class: "ai-qt-track", role: "meter", ariaLabel: `${w.name}: ${left === null ? "unknown" : `${Math.round(left)}% left`}` }, fill),
      h("span", { class: "ai-qt-figs" }, h("span", { class: "ai-qt-used" }, used), h("span", { class: "ai-qt-pct" }, left === null ? "—" : `${Math.round(left)}%`)),
    ),
    ahead
      ? h("span", { class: "ai-qt-reset", title: resetLabel(ahead, now) }, h("span", { class: "ai-qt-in" }, `in ${countdown(ahead - now)}`), h("span", { class: "ai-qt-at" }, resetLabel(ahead, now)))
      : h("span", { class: "ai-qt-reset is-none" }, h("span", { class: "ai-qt-in" }, "N/A")),
    hide
      ? h("button", { class: "ai-qt-hide", type: "button", title: "Hide this row", ariaLabel: `Hide ${w.name}`, onClick: () => hide(w.name) }, iconSvg("eyeOff", 14))
      : null,
  );
}
