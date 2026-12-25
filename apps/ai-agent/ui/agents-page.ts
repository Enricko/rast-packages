// Settings → Agents: the agents on the left, the one picked on the right,
// edited as a form or as a Claude Code-style Markdown file (the same
// definition either way). What is written stays until it is saved or
// discarded, also while the list updates live behind it.

import type { AppContext } from "../../core/app";
import { switchControl } from "../../core/components";
import { h } from "../../core/dom";
import { iconSvg } from "../../core/icons";
import { confirmDialog, copyText, errorMessage } from "../../core/ui";
import {
  AGENT_TEMPLATES,
  TOOL_SANDBOX_PRESETS,
  applyToolSandbox,
  detectToolSandbox,
  draftFromAgent,
  draftProblem,
  draftsEqual,
  estimatePromptTokens,
  formatAgentMarkdown,
  newAgentDraft,
  parseAgentMarkdown,
  setMarkdownEnabled,
  toolSandboxSummary,
  type AgentDraft,
  type AgentTemplate,
} from "./agent-defs";
import { agentAvatar } from "./marks";
import { MODEL_TIERS, agentModelLabel, madeLabel, tierExamples, tierOf, type AdminAgent, type AdminProvider, type ModelTier, type Skill } from "./model";

export type DeskAgent = AdminAgent & { maker: string; mine: boolean };

export interface DeskData {
  agents: DeskAgent[];
  tools: Array<{ name: string; label: string }>;
  skills: Skill[];
  /** Administrators' providers (nobody else names a model). */
  providers: AdminProvider[];
  /** How many top models Auto picks from. */
  topModels: number;
}

export interface AgentDesk {
  /** The page's content, for the data as it is now. */
  render(data: DeskData): HTMLElement;
  /** Something written is not saved yet. */
  dirty(): boolean;
  /** New data while something is being written: only the list is redrawn. */
  refresh(data: DeskData): void;
}

const NEW = "__new__";
type Filter = "all" | "builtin" | "custom" | "off";
/** What this account changes of an agent: all of it, its model and whether
 * it is on (a built-in one's administrators), or nothing. */
type Rights = "all" | "model" | "none";

/** Built-in agents first, then by name. */
function agentOrder(a: AdminAgent, b: AdminAgent): number {
  return Number(b.madeBy === "builtin") - Number(a.madeBy === "builtin") || a.name.localeCompare(b.name);
}

function copyDraft(draft: AgentDraft): AgentDraft {
  return { ...draft, skills: [...draft.skills], tools: draft.tools ? [...draft.tools] : null };
}

/** A draft as POST /api/ai/agents and PUT /api/ai/agents/{id} take it. */
function payload(draft: AgentDraft): Record<string, unknown> {
  return { ...draft, name: draft.name.trim(), description: draft.description.trim() };
}

/** A number field's value: empty is null, anything else not a number NaN. */
function numberField(value: string): number | null {
  const text = value.trim().replace(/[,_\s]/g, "");
  return text ? Number(text) : null;
}

export function createAgentDesk(deps: {
  ctx: AppContext;
  isAdmin: boolean;
  /** Load everything again (the page is redrawn when nothing is unsaved). */
  reload: () => Promise<void>;
  /** The chat window's list of agents is out of date. */
  changed: () => void;
  remove: (agent: DeskAgent) => Promise<void>;
  tryAgent?: (id: string) => void;
  /** Scroll the page to its start. */
  toTop: () => void;
}): AgentDesk {
  const { ctx, isAdmin } = deps;
  let data: DeskData = { agents: [], tools: [], skills: [], providers: [], topModels: 0 };
  let query = "";
  let filter: Filter = "all";
  let selected: string | null = null;
  /** On a narrow window: the agent is open instead of the list. */
  let opened = false;
  let view: "form" | "markdown" = "form";
  let draft: AgentDraft | null = null;
  let baseline: AgentDraft | null = null;
  /** What the last template filled in: replaced by another without asking. */
  let filled: AgentDraft | null = null;
  let toolsOpen = false;
  // The Markdown view: its text, and the draft it was opened with (a key
  // left out keeps that draft's value).
  let markdown = "";
  let markdownStart = "";
  let markdownBase: AgentDraft | null = null;
  let warnings: string[] = [];
  let saving = false;
  let problem = "";
  /** Changes reach the server one after the other, in the order made. */
  let queue: Promise<unknown> = Promise.resolve();
  function inTurn<T>(work: () => Promise<T>): Promise<T> {
    const next = queue.then(work);
    queue = next.catch(() => undefined);
    return next;
  }

  let root = h("div", { class: "ai-agents" });
  let list = h("div", { class: "ai-agent-list" });
  let editor = h("section", { class: "ai-agent-editor" });
  let bar = h("div", { class: "ai-agent-bar" });
  let chips: Array<{ id: Filter; el: HTMLElement; count: HTMLElement }> = [];
  /** The editor's name and avatar, as they are written. */
  let drawFace: () => void = () => undefined;

  const toolNames = (): string[] => data.tools.map((t) => t.name);
  const current = (): DeskAgent | undefined => data.agents.find((a) => a.id === selected);
  const dirty = (): boolean => {
    if (!draft) return false;
    if (selected === NEW) return Boolean(draft.name.trim() || draft.description.trim() || draft.systemPrompt.trim());
    return Boolean(baseline && !draftsEqual(draft, baseline));
  };

  function rightsOf(agent: DeskAgent | undefined): Rights {
    if (!agent) return "all";
    if (agent.madeBy === "builtin") return isAdmin ? "model" : "none";
    return isAdmin || agent.mine ? "all" : "none";
  }

  function take(next: AgentDraft): void {
    draft = copyDraft(next);
    baseline = copyDraft(next);
    toolsOpen = detectToolSandbox(draft.tools, toolNames()) === "custom";
    problem = "";
    if (view === "markdown") openMarkdown();
  }

  /** The picked agent as the server has it now, unless it is being written. */
  function sync(): void {
    if (selected === NEW && draft) return;
    const agent = current();
    if (!agent && saving) return;
    if (agent && dirty()) return;
    const next = agent ?? [...data.agents].sort(agentOrder)[0];
    if (!agent) opened = false;
    selected = next?.id ?? null;
    if (next) take(draftFromAgent(next));
    else draft = baseline = null;
  }

  async function leave(): Promise<boolean> {
    await queue;
    if (!dirty()) return true;
    const name = draft?.name.trim() || "this agent";
    return confirmDialog({
      within: ctx.root,
      title: "Discard changes",
      message: selected === NEW ? `"${name}" is not saved yet.` : `Your changes to "${name}" are not saved yet.`,
      confirmLabel: "Discard",
      danger: true,
    });
  }

  function open(id: string, next: AgentDraft): void {
    selected = id;
    opened = true;
    filled = null;
    take(next);
    if (id === NEW) baseline = null;
    drawAll();
    deps.toTop();
  }

  async function pick(agent: DeskAgent): Promise<void> {
    if (agent.id === selected) {
      opened = true;
      root.classList.add("is-open");
      return;
    }
    if (await leave()) open(agent.id, draftFromAgent(agent));
  }

  async function create(from?: AgentDraft): Promise<void> {
    if (from) await queue;
    else if (!(await leave())) return;
    open(NEW, from ?? newAgentDraft(null, toolNames()));
    editor.querySelector<HTMLElement>("[data-keep='agent-name']")?.focus();
  }

  function discard(): void {
    const agent = current();
    if (agent) open(agent.id, draftFromAgent(agent));
    else {
      draft = null;
      selected = null;
      sync();
      drawAll();
    }
  }

  // ---------------------------------------------------------------- list
  function drawList(): void {
    const all = [...data.agents].sort(agentOrder);
    const tests: Record<Filter, (a: DeskAgent) => boolean> = {
      all: () => true,
      builtin: (a) => a.madeBy === "builtin",
      custom: (a) => a.madeBy !== "builtin",
      off: (a) => !a.enabled,
    };
    for (const chip of chips) {
      chip.count.textContent = String(all.filter(tests[chip.id]).length);
      chip.el.classList.toggle("is-on", chip.id === filter);
      chip.el.setAttribute("aria-pressed", String(chip.id === filter));
    }
    const q = query.trim().toLowerCase();
    const shown = all.filter((a) => tests[filter](a) && (!q || `${a.name} ${a.description}`.toLowerCase().includes(q)));
    const unsaved = dirty();
    const rows = shown.map((a) => {
      const made = madeLabel(a.madeBy, a.maker);
      return row({
        id: a.id,
        name: a.name,
        pill: made,
        // Another administrator's agent comes without its tools.
        detail: [agentModelLabel(a.model ?? "", null), "tools" in a ? toolSandboxSummary(a.tools, toolNames()) : ""].filter(Boolean).join(" · "),
        off: !a.enabled,
        unsaved: unsaved && a.id === selected,
        onClick: () => void pick(a),
      });
    });
    if (selected === NEW && draft) {
      rows.unshift(row({ id: NEW, name: draft.name.trim() || "New agent", pill: "", detail: "Not saved yet", off: false, unsaved: true, onClick: () => root.classList.add("is-open") }));
    }
    const top = list.scrollTop;
    list.replaceChildren(...rows);
    if (!rows.length) {
      list.appendChild(
        h(
          "p",
          { class: "ai-set-empty small muted" },
          data.agents.length ? "Nothing matches." : "RAST AI makes agents when you ask in a chat, e.g. \"make an agent that reviews code\".",
        ),
      );
    }
    list.scrollTop = top;
  }

  function row(r: { id: string; name: string; pill: string; detail: string; off: boolean; unsaved: boolean; onClick: () => void }): HTMLElement {
    const active = r.id === selected;
    const el = h(
      "button",
      { class: `ai-agent-row${active ? " is-active" : ""}${r.off ? " is-off" : ""}`, type: "button", onClick: r.onClick },
      agentAvatar(r.name, 30),
      h(
        "span",
        { class: "ai-agent-row-text" },
        h("span", { class: "ai-agent-row-name" }, h("span", { class: "ai-agent-row-title" }, r.name), r.pill ? h("span", { class: "ai-pill" }, r.pill) : null),
        h("span", { class: "ai-agent-row-detail small muted" }, r.detail),
      ),
      r.unsaved
        ? h("span", { class: "ai-agent-dot is-unsaved", title: "Not saved yet" })
        : h("span", { class: `ai-agent-dot${r.off ? "" : " is-on"}`, title: r.off ? "Off" : "On" }),
    );
    if (active) el.setAttribute("aria-current", "true");
    return el;
  }

  function roster(): HTMLElement {
    const search = h("input", { class: "ai-search", type: "search", placeholder: "Search agents", ariaLabel: "Search agents", value: query, autocomplete: "off", dataset: { keep: "agent-search" } });
    search.addEventListener("input", () => {
      query = search.value;
      drawList();
    });
    const filters: Array<[Filter, string]> = [["all", "All"], ["builtin", "Built-in"], ["custom", "Custom"], ["off", "Off"]];
    chips = filters
      // Everyone else's list has only agents that are on.
      .filter(([id]) => isAdmin || id !== "off")
      .map(([id, label]) => {
        const count = h("span", { class: "ai-quota-chip-count" });
        const el = h(
          "button",
          {
            class: "ai-quota-chip",
            type: "button",
            onClick: () => {
              filter = id;
              drawList();
            },
          },
          h("span", {}, label),
          count,
        );
        return { id, el, count };
      });
    list = h("div", { class: "ai-agent-list", dataset: { keepScroll: "agents" } });
    return h(
      "aside",
      { class: "ai-agent-roster", ariaLabel: "Agents" },
      h(
        "div",
        { class: "ai-agent-roster-top" },
        h("label", { class: "ai-search-wrap" }, iconSvg("search", 14), search),
        isAdmin ? h("button", { class: "btn btn-primary btn-sm", type: "button", onClick: () => void create() }, iconSvg("plus", 14), h("span", {}, "New agent")) : null,
      ),
      h("div", { class: "ai-quota-chips", role: "group", ariaLabel: "Show agents" }, ...chips.map((c) => c.el)),
      list,
    );
  }

  // -------------------------------------------------------------- editor
  function touched(): void {
    problem = "";
    drawFace();
    drawBar();
    drawList();
  }

  function openMarkdown(): void {
    if (!draft) return;
    // A number that could not be read has no place in the file.
    if (Number.isNaN(draft.temperature)) draft.temperature = null;
    if (Number.isNaN(draft.maxOutputTokens)) draft.maxOutputTokens = null;
    markdownBase = copyDraft(draft);
    markdown = markdownStart = formatAgentMarkdown(draft, data.skills, data.providers);
    warnings = [];
  }

  function readMarkdown(): void {
    if (!markdownBase) return;
    if (markdown === markdownStart) {
      draft = copyDraft(markdownBase);
      warnings = [];
      return;
    }
    const read = parseAgentMarkdown(markdown, { base: markdownBase, availableTools: toolNames(), availableSkills: data.skills, providers: data.providers });
    draft = read.draft;
    warnings = read.warnings;
  }

  function setView(next: "form" | "markdown"): void {
    if (next === view) return;
    view = next;
    if (next === "markdown") openMarkdown();
    else {
      if (draft) toolsOpen = detectToolSandbox(draft.tools, toolNames()) === "custom";
      if (warnings.length) ctx.toast.warning(warnings.join(" "));
      warnings = [];
    }
    drawEditor();
  }

  const setEnabled = (on: boolean): Promise<void> => inTurn(() => putEnabled(on));
  async function putEnabled(on: boolean): Promise<void> {
    if (!draft) return;
    const agent = current();
    if (agent) {
      // Only whether it is on: what is being written stays unsaved.
      await ctx.api.put(`/api/ai/agents/${agent.id}`, payload({ ...draftFromAgent(agent), enabled: on }));
      if (baseline) baseline.enabled = on;
    }
    draft.enabled = on;
    if (view === "markdown") {
      if (markdownBase) markdownBase.enabled = on;
      const same = markdown === markdownStart;
      markdown = setMarkdownEnabled(markdown, on);
      if (same) markdownStart = markdown;
      const area = editor.querySelector<HTMLTextAreaElement>(".ai-agent-md");
      if (area) area.value = markdown;
    }
    if (agent) {
      await deps.reload();
      deps.changed();
    } else touched();
  }

  /** Save what is written; what is typed meanwhile stays unsaved. */
  const save = (): Promise<string | null> => inTurn(putDraft);
  async function putDraft(): Promise<string | null> {
    if (!draft || (selected !== NEW && !dirty())) return selected;
    problem = draftProblem(draft);
    if (problem) {
      drawBar();
      return null;
    }
    const agent = current();
    saving = true;
    drawBar();
    try {
      const sent = copyDraft(draft);
      const saved = agent
        ? await ctx.api.put<{ agent: AdminAgent }>(`/api/ai/agents/${agent.id}`, payload(sent))
        : await ctx.api.post<{ agent: AdminAgent }>("/api/ai/agents", payload(sent));
      selected = saved.agent.id;
      baseline = sent;
      await deps.reload();
      deps.changed();
      ctx.toast.success(agent ? "Saved" : `${saved.agent.name} is ready`);
      return selected;
    } catch (error) {
      problem = errorMessage(error);
      return null;
    } finally {
      saving = false;
      drawBar();
      drawList();
    }
  }

  async function tryIt(): Promise<void> {
    const id = dirty() ? await save() : selected;
    if (id && id !== NEW) deps.tryAgent?.(id);
  }

  function drawBar(): void {
    const isNew = selected === NEW;
    const show = Boolean(draft) && (isNew || dirty() || Boolean(problem));
    bar.classList.toggle("hidden", !show);
    if (!show) return bar.replaceChildren();
    bar.replaceChildren(
      h("span", { class: `ai-agent-bar-text small${problem ? " is-error" : ""}`, role: "status" }, problem || (isNew ? "New agent" : "Unsaved changes")),
      h("button", { class: "btn btn-ghost btn-sm", type: "button", disabled: saving, onClick: () => discard() }, isNew ? "Discard" : "Reset"),
      h("button", { class: "btn btn-primary btn-sm", type: "button", disabled: saving, onClick: () => void save() }, saving ? "Saving…" : isNew ? "Create agent" : "Save"),
    );
  }

  function drawEditor(): void {
    bar = h("div", { class: "ai-agent-bar hidden" });
    drawFace = () => undefined;
    if (!draft) {
      editor.replaceChildren(h("p", { class: "ai-set-empty muted" }, isAdmin ? "Make your first agent with New agent." : "Your agents show here."));
      return;
    }
    const agent = current();
    const rights = rightsOf(agent);
    editor.replaceChildren(
      editorHead(agent, rights),
      ...(selected === NEW ? [templates()] : []),
      viewBar(),
      view === "markdown" ? markdownView(rights) : rights === "all" ? form(draft) : readForm(agent!, draft, rights),
      bar,
    );
    drawFace();
    drawBar();
  }

  function editorHead(agent: DeskAgent | undefined, rights: Rights): HTMLElement {
    const face = h("span", { class: "ai-agent-face" });
    const name = h("h3", { class: "ai-agent-name" });
    let shown: string | null = null;
    drawFace = () => {
      const next = draft?.name.trim() ?? "";
      if (next === shown) return;
      shown = next;
      name.textContent = next || "New agent";
      face.replaceChildren(agentAvatar(next || "New agent", 38));
    };
    const made = agent ? madeLabel(agent.madeBy, agent.maker) : "";
    const on = draft?.enabled ?? true;
    const enabled = switchControl({
      label: "On",
      checked: on,
      onChange: (next) => {
        enabled.input.disabled = true;
        void setEnabled(next)
          .catch((error: unknown) => {
            enabled.setChecked(!next);
            ctx.toast.error(errorMessage(error));
          })
          .finally(() => (enabled.input.disabled = false));
      },
    });
    enabled.el.classList.add("ai-account-switch");
    enabled.el.title = "On: RAST AI may start it, and it can be picked for a chat";
    const button = (label: string, icon: string, title: string, onClick: () => void, disabled = false) =>
      h("button", { class: "btn btn-sm", type: "button", title, disabled, onClick }, iconSvg(icon, 13), h("span", {}, label));
    return h(
      "header",
      { class: "ai-agent-head" },
      h(
        "button",
        {
          class: "btn btn-ghost btn-sm ai-agent-back",
          type: "button",
          onClick: () => {
            opened = false;
            root.classList.remove("is-open");
            deps.toTop();
          },
        },
        iconSvg("arrowLeft", 14),
        h("span", {}, "All agents"),
      ),
      face,
      h("div", { class: "ai-agent-titles" }, name, made ? h("span", { class: "ai-pill" }, made) : null),
      h(
        "div",
        { class: "ai-agent-acts" },
        // Built-in agents work for a chat; they are not one to start it with.
        agent && agent.madeBy !== "builtin" && deps.tryAgent ? button("Try in chat", "play", on ? "Start a chat with it" : "Turn it on to try it", () => void tryIt(), !on) : null,
        agent && isAdmin ? button("Clone", "copy", "Start a new agent from this one", () => draft && void create({ ...copyDraft(draft), name: `${draft.name.trim()} copy`, enabled: true })) : null,
        agent && rights === "all"
          ? h("button", { class: "btn btn-ghost btn-icon btn-sm", type: "button", title: "Delete", ariaLabel: `Delete ${agent.name}`, onClick: () => void deps.remove(agent) }, iconSvg("trash", 14))
          : null,
        rights === "none" ? null : enabled.el,
      ),
    );
  }

  /** A new agent's start: blank, or one of the templates. */
  function templates(): HTMLElement {
    const use = async (template: AgentTemplate | null) => {
      const replaceable = !dirty() || (filled !== null && draft !== null && draftsEqual(draft, filled));
      if (!replaceable && !(await leave())) return;
      const next = newAgentDraft(template, toolNames());
      take(next);
      baseline = null;
      filled = template ? copyDraft(next) : null;
      drawEditor();
      drawList();
    };
    const chip = (template: AgentTemplate | null) => {
      const on = template ? filled?.name === template.name : filled === null;
      return h(
        "button",
        { class: `ai-agent-template${on ? " is-on" : ""}`, type: "button", ariaPressed: on, onClick: () => void use(template) },
        template ? agentAvatar(template.name, 22) : h("span", { class: "ai-agent-blank" }, iconSvg("plus", 12)),
        h("span", { class: "ai-agent-template-text" }, h("span", {}, template?.name ?? "Blank"), h("span", { class: "small muted" }, template?.tagline ?? "Write your own")),
      );
    };
    return h("div", { class: "field" }, h("span", { class: "field-label" }, "Start from"), h("div", { class: "ai-agent-templates" }, chip(null), ...AGENT_TEMPLATES.map(chip)));
  }

  function viewBar(): HTMLElement {
    const tab = (id: typeof view, label: string) =>
      h("button", { class: `ai-def-seg-btn${view === id ? " is-active" : ""}`, type: "button", ariaPressed: view === id, onClick: () => setView(id) }, label);
    const copy = h("button", { class: "btn btn-ghost btn-sm", type: "button", title: "Copy as a Markdown file (.claude/agents)" }, iconSvg("copy", 13), h("span", {}, "Copy .md"));
    copy.addEventListener("click", async () => {
      if (!draft) return;
      const text = view === "markdown" ? markdown : formatAgentMarkdown(draft, data.skills, data.providers);
      if (await copyText(text)) ctx.toast.success("Copied");
      else ctx.toast.error("The browser kept the clipboard closed. Select the text under Markdown to copy it.");
    });
    return h("div", { class: "ai-agent-viewbar" }, h("div", { class: "ai-def-seg", role: "group", ariaLabel: "Edit as" }, tab("form", "Form"), tab("markdown", "Markdown")), copy);
  }

  function markdownView(rights: Rights): HTMLElement {
    const area = h("textarea", { class: "textarea ai-agent-md", rows: 22, spellcheck: false, ariaLabel: "Agent definition in Markdown", dataset: { keep: "agent-md", keepScroll: "agent-md" } });
    area.value = markdown;
    area.readOnly = rights !== "all";
    const notes = h("ul", { class: "ai-agent-warnings small", role: "status" });
    const drawNotes = () => notes.replaceChildren(...warnings.map((w) => h("li", {}, w)));
    area.addEventListener("input", () => {
      markdown = area.value;
      readMarkdown();
      drawNotes();
      touched();
    });
    drawNotes();
    return h(
      "div",
      { class: "field" },
      area,
      notes,
      h("span", { class: "field-hint" }, rights === "all" ? "A Claude Code agent file (.claude/agents/*.md) can be pasted here as it is." : "Built by others, shown to read and copy."),
    );
  }

  /** Someone else's agent, or a built-in one: what it does, and for an
   * administrator a built-in one's model. */
  function readForm(agent: DeskAgent, d: AgentDraft, rights: Rights): HTMLElement {
    const skills = d.skills.map((id) => data.skills.find((s) => s.id === id)?.name).filter((n): n is string => Boolean(n));
    const fact = (label: string, ...value: Array<HTMLElement | string>) => h("div", { class: "field" }, h("span", { class: "field-label" }, label), ...value);
    return h(
      "div",
      { class: "ai-form" },
      d.description ? fact("When to use it", h("p", { class: "ai-agent-about" }, d.description)) : null,
      rights === "model" ? modelField(d) : fact("Model", h("span", {}, agentModelLabel(d.model, null))),
      "tools" in agent ? fact("Tools", h("span", {}, toolSandboxSummary(d.tools, toolNames())), h("span", { class: "field-hint" }, sandboxHint(d))) : null,
      skills.length ? fact("Skills", h("span", {}, skills.join(", "))) : null,
      d.systemPrompt ? fact("Instructions", h("pre", { class: "ai-skill-text ai-agent-text", dataset: { keepScroll: "agent-text" } }, d.systemPrompt)) : null,
    );
  }

  function sandboxHint(d: AgentDraft): string {
    const id = detectToolSandbox(d.tools, toolNames());
    if (id !== "custom") return TOOL_SANDBOX_PRESETS.find((p) => p.id === id)?.hint ?? "";
    return data.tools.filter((t) => d.tools?.includes(t.name)).map((t) => t.label).join(", ");
  }

  function form(d: AgentDraft): HTMLElement {
    const name = h("input", { class: "input", value: d.name, autocomplete: "off", placeholder: "e.g. Code Reviewer", dataset: { keep: "agent-name" } });
    name.addEventListener("input", () => {
      d.name = name.value;
      touched();
    });
    const about = h("textarea", { class: "textarea ai-prompt ai-agent-when", rows: 2, placeholder: "RAST AI reads this to choose the agent for a job", dataset: { keep: "agent-about", keepScroll: "agent-about" } });
    about.value = d.description;
    about.addEventListener("input", () => {
      d.description = about.value.replace(/\s*\n\s*/g, " ");
      touched();
    });
    const prompt = h("textarea", {
      class: "textarea ai-prompt ai-agent-prompt",
      rows: 12,
      placeholder: "Who the agent is and how it works, e.g. \"You are a friendly writing coach…\"",
      dataset: { keep: "agent-prompt", keepScroll: "agent-prompt" },
    });
    prompt.value = d.systemPrompt;
    const size = h("span", { class: "field-hint ai-agent-size" });
    const drawSize = () => {
      size.textContent = `${d.systemPrompt.length.toLocaleString()} characters · ~${estimatePromptTokens(d.systemPrompt).toLocaleString()} tokens`;
    };
    drawSize();
    prompt.addEventListener("input", () => {
      d.systemPrompt = prompt.value;
      drawSize();
      touched();
    });
    const number = (value: number | null, mode: "decimal" | "numeric", keep: string, set: (next: number | null) => void) => {
      const input = h("input", { class: "input", inputMode: mode, placeholder: "Default", value: value === null || Number.isNaN(value) ? "" : String(value), dataset: { keep } });
      input.addEventListener("input", () => {
        set(numberField(input.value));
        touched();
      });
      return input;
    };
    const temperature = number(d.temperature, "decimal", "agent-temperature", (v) => (d.temperature = v));
    const longest = number(d.maxOutputTokens, "numeric", "agent-longest", (v) => (d.maxOutputTokens = v === null ? null : Math.round(v)));
    const advanced = h(
      "details",
      { class: "ai-advanced" },
      h("summary", {}, "Advanced"),
      h(
        "div",
        { class: "ai-form-row" },
        h("label", { class: "field" }, h("span", { class: "field-label" }, "Temperature"), temperature, h("span", { class: "field-hint" }, "0 (focused) to 2 (creative)")),
        h("label", { class: "field" }, h("span", { class: "field-label" }, "Longest answer"), longest, h("span", { class: "field-hint" }, "Tokens")),
      ),
    );
    advanced.open = d.temperature !== null || d.maxOutputTokens !== null;
    return h(
      "div",
      { class: "ai-form" },
      h("label", { class: "field" }, h("span", { class: "field-label" }, "Name"), name),
      h("label", { class: "field" }, h("span", { class: "field-label" }, "When to use it"), about),
      modelField(d),
      toolsField(d),
      data.skills.length ? skillsField(d) : null,
      h("label", { class: "field" }, h("span", { class: "ai-field-row" }, h("span", { class: "field-label" }, "Instructions"), size), prompt),
      advanced,
    );
  }

  function toolsField(d: AgentDraft): HTMLElement {
    const hint = h("span", { class: "field-hint" });
    const pills = TOOL_SANDBOX_PRESETS.map((preset) => ({
      id: preset.id,
      el: h(
        "button",
        {
          class: "ai-quota-chip",
          type: "button",
          title: preset.hint,
          onClick: () => {
            toolsOpen = preset.id === "custom";
            if (preset.id !== "custom") d.tools = applyToolSandbox(preset.id, toolNames());
            draw();
            touched();
          },
        },
        preset.label,
      ),
    }));
    const boxes = data.tools.map((tool) => {
      const box = h("input", { type: "checkbox" });
      box.addEventListener("change", () => {
        const picked = boxes.filter((b) => b.box.checked).map((b) => b.name);
        d.tools = picked.length === boxes.length ? null : picked;
        draw();
        touched();
      });
      return { name: tool.name, box, el: h("label", { class: "ai-check" }, box, h("span", {}, tool.label)) };
    });
    const checks = h("div", { class: "ai-checks ai-agent-tools" }, ...boxes.map((b) => b.el));
    const draw = () => {
      const on = toolsOpen ? "custom" : detectToolSandbox(d.tools, toolNames());
      for (const pill of pills) {
        pill.el.classList.toggle("is-on", pill.id === on);
        pill.el.setAttribute("aria-pressed", String(pill.id === on));
      }
      for (const b of boxes) b.box.checked = d.tools === null || d.tools.includes(b.name);
      checks.classList.toggle("hidden", !toolsOpen);
      hint.textContent = toolsOpen
        ? `${boxes.filter((b) => b.box.checked).length} of ${boxes.length} tools, within what the person chatting may use.`
        : (TOOL_SANDBOX_PRESETS.find((p) => p.id === on)?.hint ?? "");
    };
    draw();
    return h("div", { class: "field" }, h("span", { class: "field-label" }, "Tools"), h("div", { class: "ai-quota-chips", role: "group", ariaLabel: "Tools" }, ...pills.map((p) => p.el)), hint, checks);
  }

  function skillsField(d: AgentDraft): HTMLElement {
    const pills = data.skills.map((skill) => {
      const el = h("button", { class: "ai-quota-chip", type: "button", title: skill.description || skill.name }, skill.name);
      const draw = () => {
        const on = d.skills.includes(skill.id);
        el.classList.toggle("is-on", on);
        el.setAttribute("aria-pressed", String(on));
      };
      el.addEventListener("click", () => {
        d.skills = d.skills.includes(skill.id) ? d.skills.filter((id) => id !== skill.id) : [...d.skills, skill.id];
        draw();
        touched();
      });
      draw();
      return el;
    });
    return h(
      "div",
      { class: "field" },
      h("span", { class: "field-label" }, "Skills"),
      h("div", { class: "ai-quota-chips", role: "group", ariaLabel: "Skills" }, ...pills),
      h("span", { class: "field-hint" }, "Instructions it always works with."),
    );
  }

  /** An agent's model, as Claude Code offers a subagent's: the chat's, a
   * fast or a strong one picked among the chat's provider's models, or one
   * model by name (administrators). */
  function modelField(d: AgentDraft): HTMLElement {
    const providers = data.providers;
    let choice: ModelTier | "model" = tierOf(d.model) ?? (d.model.trim() ? "model" : "inherit");
    const named = choice === "model" ? { providerId: d.providerId, model: d.model.trim() } : null;
    const provider = h("select", { class: "select", ariaLabel: "Provider" });
    for (const p of providers) provider.appendChild(h("option", { value: p.id }, p.name));
    provider.value = named?.providerId && providers.some((p) => p.id === named.providerId) ? named.providerId : (providers[0]?.id ?? "");
    const model = h("select", { class: "select", ariaLabel: "Model" });
    const fill = (keep: string) => {
      const p = providers.find((x) => x.id === provider.value);
      const models = p?.models ?? [];
      model.replaceChildren(
        ...models.map((m) => h("option", { value: m }, `${m}${m === p?.recommended?.strong ? " · strong" : m === p?.recommended?.fast ? " · fast" : ""}`)),
      );
      if (keep && !models.includes(keep)) model.prepend(h("option", { value: keep }, keep));
      model.value = keep || (models[0] ?? "");
    };
    fill(named?.model ?? "");
    const set = () => {
      if (choice !== "model") {
        d.model = choice;
        d.providerId = null;
      } else {
        d.model = providers.length ? model.value : (named?.model ?? "");
        d.providerId = providers.length ? provider.value || null : (named?.providerId ?? null);
      }
      touched();
    };
    provider.addEventListener("change", () => {
      fill("");
      set();
    });
    model.addEventListener("change", set);
    const picks = h("div", { class: "ai-form-row ai-model-pick" }, provider, model);
    const options: Array<{ id: ModelTier | "model"; label: string; hint: string; example: string }> = MODEL_TIERS.map((t) => ({
      id: t.id,
      label: t.label,
      hint: t.hint,
      example: t.id === "auto" ? (data.topModels ? `${data.topModels} top model${data.topModels === 1 ? "" : "s"}` : "") : t.id === "inherit" ? "" : (tierExamples(providers, t.id, 1)[0] ?? ""),
    }));
    if (providers.length) options.push({ id: "model", label: "One model", hint: "Always this provider and model", example: "" });
    else if (named) options.push({ id: "model", label: named.model, hint: "Always this model", example: "" });
    const group = `ai-model-${Math.random().toString(36).slice(2)}`;
    const cards = options.map((o) => {
      const radio = h("input", { type: "radio", name: group, checked: o.id === choice });
      radio.addEventListener("change", () => {
        choice = o.id;
        draw();
        set();
      });
      const el = h(
        "label",
        { class: "ai-tier", title: o.example ? `For example ${o.example}` : o.hint },
        radio,
        h(
          "span",
          { class: "ai-tier-text" },
          h("span", { class: "ai-tier-name" }, o.label),
          h("span", { class: "small muted" }, o.hint),
          o.example ? h("span", { class: "ai-tier-example" }, o.example.replace(/ \(.*\)$/, "")) : null,
        ),
      );
      return { id: o.id, el };
    });
    const draw = () => {
      for (const c of cards) c.el.classList.toggle("is-on", c.id === choice);
      picks.classList.toggle("hidden", choice !== "model" || !providers.length);
    };
    draw();
    return h("div", { class: "field" }, h("span", { class: "field-label" }, "Model"), h("div", { class: "ai-tiers ai-agent-tiers", role: "radiogroup", ariaLabel: "Model" }, ...cards.map((c) => c.el)), picks);
  }

  // ---------------------------------------------------------------- page
  function drawAll(): void {
    root.classList.toggle("is-open", opened);
    drawList();
    drawEditor();
  }

  return {
    dirty,
    render: (next) => {
      data = next;
      sync();
      editor = h("section", { class: "ai-agent-editor", ariaLabel: "Agent" });
      editor.addEventListener("keydown", (event) => {
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
          event.preventDefault();
          if (selected === NEW || dirty()) void save();
        }
      });
      root = h("div", { class: "ai-agents" }, roster(), editor);
      drawAll();
      return root;
    },
    refresh: (next) => {
      data = next;
      drawList();
    },
  };
}
