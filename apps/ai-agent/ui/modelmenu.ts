// Split direct Model picker + inline 1-click Effort selector for RAST AI's
// workbench composer bar (no 2-level drill-down):
// - `modelButton`: provider logo/agent avatar + model name; opens the
//   searchable, provider-grouped model picker immediately.
// - `effortButton`: compact thinking-effort pill with 4-bar visual meter;
//   opens a 1-click effort popover immediately.

import { h } from "../../core/dom";
import { iconSvg } from "../../core/icons";
import { agentAvatar, providerMark } from "./marks";
import { openPopover, type Popover } from "./popover";
import { EFFORTS, effortLabel, type Effort, type PublicProvider } from "./model";

export interface ModelMenu {
  /** Direct model & agent picker button. */
  modelButton: HTMLButtonElement;
  /** Inline 1-click effort/thinking selector button. */
  effortButton: HTMLButtonElement;
  /** Alias for `modelButton`. */
  button: HTMLButtonElement;
  /** Redraw both buttons after choice, effort, or options change. */
  update(): void;
  /** Programmatically open the model picker (e.g. from `/model`). */
  openModel(): void;
  /** Programmatically open the effort picker (e.g. from `/effort`). */
  openEffort(): void;
  close(): void;
}

export interface ModelMenuSource {
  root: HTMLElement;
  picker: HTMLSelectElement;
  providers(): PublicProvider[];
  effort(): Effort;
  /** Who answers for a picker value: name and picture. */
  describe(choice: string): { name: string; picture: (size: number) => HTMLElement } | null;
  onPick(choice: string): void;
  onEffort(effort: Effort): void;
}

interface Group {
  label: string;
  mark: HTMLElement | null;
  providerId: string;
  items: Array<{ value: string; label: string; agent: boolean }>;
}

function tagOf(provider: PublicProvider | undefined, model: string): "strong" | "fast" | null {
  if (!provider?.recommended) return null;
  if (provider.recommended.strong === model) return "strong";
  if (provider.recommended.fast === model) return "fast";
  return null;
}

const TAGS = { strong: "Best", fast: "Fast" } as const;

const EFFORT_LEVEL: Record<Effort, number> = {
  "": 0,
  low: 1,
  medium: 2,
  high: 3,
  max: 4,
};

const EFFORT_SHORT: Record<Effort, string> = {
  "": "Auto",
  low: "Low",
  medium: "Med",
  high: "High",
  max: "Max",
};

/** 4-bar visual signal meter indicating thinking depth. */
function effortBars(effort: Effort): HTMLElement {
  const level = EFFORT_LEVEL[effort] ?? 0;
  const wrap = h("span", { class: `ai-effort-bars${level === 0 ? " is-auto" : ""}`, ariaHidden: true });
  for (let i = 1; i <= 4; i += 1) {
    wrap.appendChild(h("span", { class: `ai-effort-bar${level >= i ? " is-lit" : ""}` }));
  }
  return wrap;
}

export function createModelMenu(source: ModelMenuSource): ModelMenu {
  const modelFace = h("span", { class: "ai-mpick-face" });
  const modelButton = h(
    "button",
    { class: "ai-mpick", type: "button", title: "Switch model or agent (/model)", ariaLabel: "Model or agent" },
    modelFace,
    iconSvg("chevronDown", 11),
  ) as HTMLButtonElement;
  modelButton.setAttribute("aria-haspopup", "dialog");
  modelButton.setAttribute("aria-expanded", "false");

  const effortFace = h("span", { class: "ai-epick-face" });
  const effortButton = h(
    "button",
    { class: "ai-epick", type: "button", title: "Thinking effort (/effort)", ariaLabel: "Thinking effort" },
    effortFace,
    iconSvg("chevronDown", 11),
  ) as HTMLButtonElement;
  effortButton.setAttribute("aria-haspopup", "dialog");
  effortButton.setAttribute("aria-expanded", "false");

  let popover: Popover | null = null;
  let openKind: "model" | "effort" | null = null;

  function groups(): Group[] {
    const out: Group[] = [];
    const kinds = new Map(source.providers().map((p) => [p.id, p.kind]));
    for (const child of Array.from(source.picker.children)) {
      if (child instanceof HTMLOptGroupElement) {
        const options = Array.from(child.querySelectorAll("option"));
        const first = options[0]?.value ?? "";
        const providerId = first.startsWith("model:") ? first.slice(6, first.indexOf("|")) : "";
        out.push({
          label: child.label,
          providerId,
          mark: providerId ? providerMark(kinds.get(providerId) ?? "custom", 16) : null,
          items: options.map((o) => ({ value: o.value, label: o.textContent ?? "", agent: o.value.startsWith("agent:") })),
        });
      } else if (child instanceof HTMLOptionElement) {
        out.push({
          label: "This chat",
          mark: null,
          providerId: "",
          items: [{ value: child.value, label: child.textContent ?? "", agent: false }],
        });
      }
    }
    return out;
  }

  function update(): void {
    const who = source.describe(source.picker.value);
    modelFace.replaceChildren(
      ...(who
        ? [who.picture(15), h("span", { class: "ai-mpick-name" }, who.name)]
        : [h("span", { class: "ai-mpick-name" }, "Choose model")]),
    );
    const hasChoices = source.picker.options.length > 0;
    modelButton.disabled = source.picker.disabled;
    modelButton.classList.toggle("hidden", !hasChoices);

    const eff = source.effort();
    effortFace.replaceChildren(
      effortBars(eff),
      h("span", { class: "ai-epick-label" }, EFFORT_SHORT[eff] ?? effortLabel(eff)),
    );
    effortButton.classList.toggle("is-set", eff !== "");
    effortButton.disabled = source.picker.disabled;
    effortButton.classList.toggle("hidden", !hasChoices);
    effortButton.title = `Thinking effort: ${effortLabel(eff)} (/effort)`;
  }

  function modelView(): HTMLElement {
    const all = groups();
    const count = all.reduce((n, g) => n + g.items.length, 0);
    const search = h("input", {
      class: "ai-mm-search",
      type: "search",
      placeholder: count > 1 ? `Search ${count} models & agents…` : "Search models…",
      ariaLabel: "Search models",
      autocomplete: "off",
      spellcheck: false,
    }) as HTMLInputElement;
    const list = h("div", { class: "ai-mm-list", role: "listbox", ariaLabel: "Models" });
    let items: HTMLElement[] = [];
    let active = -1;
    const activate = (index: number) => {
      items[active]?.classList.remove("is-active");
      active = Math.max(0, Math.min(items.length - 1, index));
      const item = items[active];
      if (!item) return;
      item.classList.add("is-active");
      item.scrollIntoView({ block: "nearest" });
    };
    const providers = new Map(source.providers().map((p) => [p.id, p]));
    const item = (value: string, label: string, agent: boolean, tag: "strong" | "fast" | null, hint?: string) => {
      const picked = value === source.picker.value;
      const el = h(
        "button",
        { class: `ai-mm-item${picked ? " is-picked" : ""}`, type: "button", role: "option", tabIndex: -1 },
        agent ? agentAvatar(label, 16) : null,
        hint
          ? h("span", { class: "ai-mm-item-name" }, h("span", {}, label), h("span", { class: "ai-mm-hint" }, hint))
          : h("span", { class: "ai-mm-item-name" }, label),
        tag && !hint ? h("span", { class: `ai-mm-tag is-${tag}` }, TAGS[tag]) : null,
        picked ? iconSvg("check", 14) : null,
      );
      el.setAttribute("aria-selected", String(picked));
      if (label.length > 34) el.title = label;
      el.addEventListener("click", () => {
        popover?.close();
        if (value !== source.picker.value) source.onPick(value);
      });
      el.addEventListener("pointermove", () => {
        const at = items.indexOf(el);
        if (at !== active) activate(at);
      });
      list.appendChild(el);
      items.push(el);
    };

    const recommended = () => {
      const chosen = source.picker.value;
      const current = chosen.startsWith("model:") ? chosen.slice(6, chosen.indexOf("|")) : "";
      const group = all.find((g) => g.providerId === current) ?? all.find((g) => g.providerId);
      const provider = group ? providers.get(group.providerId) : undefined;
      const rec = provider?.recommended;
      if (!group || !provider || !rec) return;
      const picks: Array<["strong" | "fast", string]> = [];
      if (rec.strong) picks.push(["strong", rec.strong]);
      if (rec.fast && rec.fast !== rec.strong) picks.push(["fast", rec.fast]);
      if (!picks.length) return;
      list.appendChild(
        h("div", { class: "ai-mm-group", role: "presentation" }, iconSvg("sparkle", 13), h("span", {}, `Recommended · ${provider.name}`)),
      );
      for (const [tier, model] of picks) {
        item(`model:${provider.id}|${model}`, model, false, tier, tier === "strong" ? "Best for hard work" : "Fastest for quick answers");
      }
    };

    const draw = () => {
      const query = search.value.trim().toLowerCase();
      list.replaceChildren();
      items = [];
      if (!query) recommended();
      for (const group of all) {
        const inGroup = query && group.label.toLowerCase().includes(query);
        const shown = group.items.filter((i) => !query || inGroup || i.label.toLowerCase().includes(query));
        if (!shown.length) continue;
        list.appendChild(
          h(
            "div",
            { class: "ai-mm-group", role: "presentation" },
            group.mark ?? (group.items[0]?.agent ? iconSvg("sparkle", 13) : iconSvg("clock", 13)),
            h("span", {}, group.label),
          ),
        );
        for (const entry of shown) {
          const model = entry.value.startsWith("model:") ? entry.value.slice(entry.value.indexOf("|") + 1) : "";
          item(entry.value, entry.label, entry.agent, model ? tagOf(providers.get(group.providerId), model) : null);
        }
      }
      if (!items.length) list.appendChild(h("p", { class: "ai-mm-empty small muted" }, "No model matches."));
      active = -1;
      const pickedAll = items.filter((el) => el.classList.contains("is-picked"));
      const picked = items.indexOf(pickedAll[pickedAll.length - 1] ?? items[0]!);
      activate(query ? 0 : Math.max(0, picked));
    };

    search.addEventListener("input", draw);
    search.addEventListener("keydown", (event) => {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        activate(active + (event.key === "ArrowDown" ? 1 : -1));
      } else if (event.key === "Enter") {
        event.preventDefault();
        items[active]?.click();
      }
    });

    const view = h(
      "div",
      { class: "ai-mm-models" },
      h("div", { class: "ai-mm-head" }, h("span", { class: "ai-mm-search-icon" }, iconSvg("search", 13)), search),
      list,
    );
    draw();
    return view;
  }

  function effortView(): HTMLElement {
    const chosen = source.effort();
    const buttons = EFFORTS.map((e) => {
      const el = h(
        "button",
        { class: `ai-mm-item ai-mm-effort${e.id === chosen ? " is-picked" : ""}`, type: "button", role: "option" },
        effortBars(e.id),
        h("span", { class: "ai-mm-item-name" }, h("span", {}, e.label), h("span", { class: "ai-mm-hint" }, e.hint)),
        e.id === chosen ? iconSvg("check", 14) : null,
      );
      el.setAttribute("aria-selected", String(e.id === chosen));
      el.addEventListener("click", () => {
        popover?.close();
        if (e.id !== chosen) source.onEffort(e.id);
      });
      return el;
    });
    const list = h("div", { class: "ai-mm-list is-short", role: "listbox", ariaLabel: "Thinking effort" }, ...buttons);
    list.addEventListener("keydown", (event) => {
      const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        buttons[(at + (event.key === "ArrowDown" ? 1 : buttons.length - 1)) % buttons.length]?.focus();
      }
    });
    return h(
      "div",
      { class: "ai-mm-efforts" },
      h("div", { class: "ai-mm-head is-label" }, h("span", { class: "ai-mm-title" }, "Thinking effort")),
      list,
    );
  }

  function openModel(): void {
    if (modelButton.disabled) return;
    if (popover && openKind === "model") {
      popover.close();
      return;
    }
    const view = modelView();
    openKind = "model";
    popover = openPopover(source.root, modelButton, view, {
      className: "ai-mm",
      label: "Model and agent",
      onClose: () => {
        popover = null;
        openKind = null;
      },
    });
    view.querySelector<HTMLElement>(".ai-mm-search")?.focus();
  }

  function openEffort(): void {
    if (effortButton.disabled) return;
    if (popover && openKind === "effort") {
      popover.close();
      return;
    }
    const view = effortView();
    openKind = "effort";
    popover = openPopover(source.root, effortButton, view, {
      className: "ai-mm is-effort",
      label: "Thinking effort",
      onClose: () => {
        popover = null;
        openKind = null;
      },
    });
    (view.querySelector<HTMLElement>(".ai-mm-effort.is-picked") ?? view.querySelector<HTMLElement>("button"))?.focus();
  }

  modelButton.addEventListener("click", openModel);
  effortButton.addEventListener("click", openEffort);

  return {
    modelButton,
    effortButton,
    button: modelButton,
    update,
    openModel,
    openEffort,
    close: () => popover?.close(),
  };
}
