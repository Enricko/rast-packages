// The commands menu of the chat box: typing `/` at the start lists AI
// Agent's commands and the skills (src/commands.rs), narrowed as the name
// is typed. Arrow keys move, Enter or Tab picks, Escape closes. A picked
// command goes in front of the message (`/plan `); `/new` starts a new chat.

import { h } from "../../core/dom";
import { iconSvg } from "../../core/icons";
import type { CommandInfo } from "./model";

export interface SlashMenu {
  el: HTMLElement;
  /** After the text changed: open, narrow or close the menu. */
  update(): void;
  /** A key in the chat box; true when the menu took it. */
  keydown(event: KeyboardEvent): boolean;
  close(): void;
}

export function createSlashMenu(options: { input: HTMLTextAreaElement; commands: () => CommandInfo[]; onAction: (name: string) => void }): SlashMenu {
  const { input } = options;
  const el = h("div", { class: "ai-slash hidden", role: "listbox", ariaLabel: "Commands" });
  let shown: CommandInfo[] = [];
  let active = 0;
  // Closed with Escape: stays closed until the text changes.
  let dismissed: string | null = null;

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
    el.replaceChildren(
      ...shown.map((command, i) => {
        const row = h(
          "div",
          { class: i === active ? "ai-slash-item is-active" : "ai-slash-item", role: "option", id: `ai-slash-${i}`, ariaSelected: i === active },
          h("span", { class: "ai-slash-icon" }, iconSvg(command.icon || "sparkle", 15)),
          h("span", { class: "ai-slash-name" }, command.name),
          h("span", { class: "ai-slash-desc" }, command.description),
        );
        row.addEventListener("pointermove", () => {
          if (active !== i) {
            active = i;
            paint();
          }
        });
        row.addEventListener("pointerdown", (event) => {
          // Keep the focus in the chat box.
          event.preventDefault();
          pick(command);
        });
        return row;
      }),
    );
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
    const all = options.commands();
    const starts = all.filter((c) => c.name.startsWith(name));
    const contains = all.filter((c) => !c.name.startsWith(name) && (c.name.includes(name) || c.description.toLowerCase().includes(name)));
    const next = [...starts, ...contains];
    if (!next.length) {
      close();
      return;
    }
    const before = shown[active]?.name;
    shown = next;
    active = Math.max(0, shown.findIndex((c) => c.name === before));
    el.classList.remove("hidden");
    paint();
  }

  function pick(command: CommandInfo): void {
    close();
    if (command.kind === "action") {
      input.value = "";
      input.dispatchEvent(new Event("input"));
      options.onAction(command.name);
      return;
    }
    input.value = `/${command.name} `;
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
    input.dispatchEvent(new Event("input"));
  }

  function keydown(event: KeyboardEvent): boolean {
    if (el.classList.contains("hidden") || !shown.length || event.isComposing) return false;
    switch (event.key) {
      case "ArrowDown":
        active = (active + 1) % shown.length;
        break;
      case "ArrowUp":
        active = (active - 1 + shown.length) % shown.length;
        break;
      case "Enter":
      case "Tab":
        if (event.shiftKey) return false;
        {
          const command = shown[active];
          if (command) pick(command);
        }
        break;
      case "Escape":
        dismissed = input.value;
        close();
        break;
      default:
        return false;
    }
    event.preventDefault();
    event.stopPropagation();
    if (!el.classList.contains("hidden")) paint();
    return true;
  }

  input.addEventListener("blur", () => close());
  input.addEventListener("click", () => update());
  return { el, update, keydown, close };
}
