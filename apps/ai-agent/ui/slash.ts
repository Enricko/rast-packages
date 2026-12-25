// Upgraded grouped `/` command palette for RAST AI's chat box:
// Typing `/` at the start (or clicking the `/` button) opens a categorized
// palette of Commands (prompt modes), Quick Actions (instant workbench controls),
// and Skills. Picking a prompt/skill command attaches a removable command pill
// (`[/plan ×]`) in the composer; picking an action runs it immediately.

import { h } from "../../core/dom";
import { iconSvg } from "../../core/icons";
import type { CommandInfo } from "./model";

export interface SlashMenu {
  el: HTMLElement;
  /** After the text changed: open, narrow or close the menu. */
  update(): void;
  /** A key in the chat box; true when the menu took it. */
  keydown(event: KeyboardEvent): boolean;
  /** Open programmatically from the `/` toolbar button. */
  openFromButton(): void;
  isOpen(): boolean;
  close(): void;
}

/** Client-side instant workbench actions offered alongside backend commands. */
const CLIENT_ACTIONS: readonly CommandInfo[] = [
  {
    name: "plan-mode",
    description: "Toggle read-only Plan mode (no writes or shell)",
    icon: "list",
    kind: "action",
    shortcut: "Shift+Tab",
  },
  {
    name: "compact",
    description: "Summarize earlier messages to free context",
    icon: "layers",
    kind: "action",
  },
  {
    name: "model",
    description: "Switch agent or model",
    icon: "sparkle",
    kind: "action",
  },
  {
    name: "effort",
    description: "Change thinking effort level",
    icon: "gauge",
    kind: "action",
  },
  {
    name: "workspace",
    description: "Switch active folder or workspace",
    icon: "folder",
    kind: "action",
  },
  {
    name: "permissions",
    description: "Change tool approval mode",
    icon: "shield",
    kind: "action",
  },
  {
    name: "clear",
    description: "Start a fresh empty chat",
    icon: "compose",
    kind: "action",
  },
];

type GroupKey = "builtin" | "action" | "skill";

const GROUP_LABELS: Record<GroupKey, string> = {
  builtin: "Commands",
  action: "Quick actions",
  skill: "Skills",
};

const GROUP_ORDER: readonly GroupKey[] = ["builtin", "action", "skill"];

export function createSlashMenu(options: {
  input: HTMLTextAreaElement;
  commands: () => CommandInfo[];
  onAction: (name: string) => void;
  onPickCommand: (command: CommandInfo) => void;
}): SlashMenu {
  const { input } = options;
  const el = h("div", { class: "ai-slash hidden", role: "listbox", ariaLabel: "Commands" });
  let shown: CommandInfo[] = [];
  let active = 0;
  let dismissed: string | null = null;

  function isOpen(): boolean {
    return !el.classList.contains("hidden");
  }

  /** Merged catalog: backend commands + client workbench actions (deduped by name). */
  function catalog(): CommandInfo[] {
    const server = options.commands();
    const seen = new Set<string>();
    const merged: CommandInfo[] = [];
    for (const cmd of server) {
      if (seen.has(cmd.name)) continue;
      seen.add(cmd.name);
      merged.push(cmd);
    }
    for (const action of CLIENT_ACTIONS) {
      if (seen.has(action.name)) continue;
      seen.add(action.name);
      merged.push(action);
    }
    return merged;
  }

  /** The command name being typed: `/pl` at the start, nothing after it. */
  function typed(): string | null {
    const match = /^\/(\S*)$/.exec(input.value);
    if (!match || input.selectionStart !== input.value.length) return null;
    return (match[1] ?? "").toLowerCase();
  }

  function close(): void {
    el.classList.add("hidden");
    input.removeAttribute("aria-activedescendant");
    shown = [];
  }

  function paint(): void {
    const nodes: HTMLElement[] = [];
    let lastGroup: GroupKey | null = null;
    shown.forEach((command, i) => {
      const group: GroupKey = command.kind === "skill" ? "skill" : command.kind === "action" ? "action" : "builtin";
      if (group !== lastGroup) {
        lastGroup = group;
        nodes.push(h("div", { class: "ai-slash-group", role: "presentation" }, GROUP_LABELS[group]));
      }
      const row = h(
        "div",
        {
          class: i === active ? "ai-slash-item is-active" : "ai-slash-item",
          role: "option",
          id: `ai-slash-${i}`,
          ariaSelected: i === active,
        },
        h("span", { class: "ai-slash-icon" }, iconSvg(command.icon || "sparkle", 14)),
        h("span", { class: "ai-slash-name" }, `/${command.name}`),
        h("span", { class: "ai-slash-desc" }, command.description),
        command.shortcut ? h("kbd", { class: "ai-slash-kbd" }, command.shortcut) : null,
      );
      row.addEventListener("pointermove", () => {
        if (active !== i) {
          active = i;
          paint();
        }
      });
      row.addEventListener("pointerdown", (event) => {
        event.preventDefault();
        pick(command);
      });
      nodes.push(row);
    });
    el.replaceChildren(...nodes);
    input.setAttribute("aria-activedescendant", `ai-slash-${active}`);
    el.querySelector(".is-active")?.scrollIntoView({ block: "nearest" });
  }

  function update(): void {
    const name = typed();
    if (name === null || dismissed === input.value) {
      if (name === null) dismissed = null;
      close();
      return;
    }
    const all = catalog();
    const matches = all.filter(
      (c) =>
        !name ||
        c.name.startsWith(name) ||
        c.name.includes(name) ||
        c.description.toLowerCase().includes(name),
    );
    if (!matches.length) {
      close();
      return;
    }
    // Sort within each group: prefix matches first, preserving group order.
    const next: CommandInfo[] = [];
    for (const group of GROUP_ORDER) {
      const inGroup = matches.filter((c) => c.kind === group);
      const starts = inGroup.filter((c) => c.name.startsWith(name));
      const rest = inGroup.filter((c) => !c.name.startsWith(name));
      next.push(...starts, ...rest);
    }
    const before = shown[active]?.name;
    shown = next;
    active = Math.max(0, shown.findIndex((c) => c.name === before));
    el.classList.remove("hidden");
    paint();
  }

  function pick(command: CommandInfo): void {
    close();
    input.value = "";
    input.dispatchEvent(new Event("input"));
    if (command.kind === "action") {
      options.onAction(command.name);
      return;
    }
    options.onPickCommand(command);
    input.focus();
  }

  function openFromButton(): void {
    dismissed = null;
    if (isOpen()) {
      close();
      return;
    }
    input.focus();
    if (!input.value.trim()) {
      input.value = "/";
      input.setSelectionRange(1, 1);
      input.dispatchEvent(new Event("input"));
      return;
    }
    // If the user already typed text, show the full palette directly without clobbering it.
    const all = catalog();
    const next: CommandInfo[] = [];
    for (const group of GROUP_ORDER) next.push(...all.filter((c) => c.kind === group));
    if (!next.length) return;
    shown = next;
    active = 0;
    el.classList.remove("hidden");
    paint();
  }

  function keydown(event: KeyboardEvent): boolean {
    if (!isOpen() || !shown.length || event.isComposing) return false;
    switch (event.key) {
      case "ArrowDown":
        active = (active + 1) % shown.length;
        break;
      case "ArrowUp":
        active = (active - 1 + shown.length) % shown.length;
        break;
      case "Enter":
      case "Tab": {
        if (event.shiftKey) return false;
        const command = shown[active];
        if (command) pick(command);
        break;
      }
      case "Escape":
        dismissed = input.value;
        close();
        break;
      default:
        return false;
    }
    event.preventDefault();
    event.stopPropagation();
    if (isOpen()) paint();
    return true;
  }

  input.addEventListener("blur", () => close());
  input.addEventListener("click", () => update());
  return { el, update, keydown, openFromButton, isOpen, close };
}
