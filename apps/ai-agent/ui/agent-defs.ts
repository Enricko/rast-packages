// Pure helpers for Claude Code / Codex / thClaws-style agent definitions:
// starter templates, tool sandbox presets, YAML-frontmatter Markdown round-trip
// (.claude/agents/*.md compatible), and dirty-state comparison.

import { tierOf, type AdminAgent, type AdminProvider, type Skill } from "./model";

export interface AgentDraft {
  name: string;
  description: string;
  systemPrompt: string;
  providerId: string | null;
  model: string;
  skills: string[];
  /** Allowed tool names, or null for every tool the account may use. */
  tools: string[] | null;
  temperature: number | null;
  maxOutputTokens: number | null;
  enabled: boolean;
}

export type ToolSandboxId = "all" | "readonly" | "files" | "research" | "custom";

export interface ToolSandboxPreset {
  id: ToolSandboxId;
  label: string;
  short: string;
  hint: string;
  /** Tool names included when available (null = all tools; undefined = custom). */
  tools?: ReadonlyArray<string> | null;
}

const READONLY_TOOLS = [
  "list_files",
  "read_file",
  "search_files",
  "search_documents",
  "list_server_files",
  "read_server_file",
  "web_search",
  "fetch_url",
  "browser",
  "github",
  "job_list",
  "job_output",
  "skill",
] as const;

const CODE_FILES_TOOLS = [
  "list_files",
  "read_file",
  "search_files",
  "search_documents",
  "write_file",
  "create_folder",
  "list_server_files",
  "read_server_file",
  "run_command",
  "start_background",
  "job_list",
  "job_output",
  "job_kill",
  "github",
  "github_change",
  "github_clone",
  "github_commit",
  "artifact",
  "skill",
] as const;

const RESEARCH_TOOLS = [
  "list_files",
  "read_file",
  "search_files",
  "search_documents",
  "web_search",
  "fetch_url",
  "browser",
  "github",
  "artifact",
  "skill",
] as const;

export const TOOL_SANDBOX_PRESETS: ReadonlyArray<ToolSandboxPreset> = [
  {
    id: "all",
    label: "All tools",
    short: "All tools",
    hint: "Every tool the chatting account may use (respecting chat approvals).",
    tools: null,
  },
  {
    id: "readonly",
    label: "Read-only",
    short: "Read-only",
    hint: "Reads files, server, web and GitHub; never writes or runs commands.",
    tools: READONLY_TOOLS,
  },
  {
    id: "files",
    label: "Code & Files",
    short: "Code & Files",
    hint: "Reads/writes files, runs shell commands, background jobs, and GitHub.",
    tools: CODE_FILES_TOOLS,
  },
  {
    id: "research",
    label: "Research & Web",
    short: "Research",
    hint: "Reads files, searches the web, opens pages, and writes artifacts.",
    tools: RESEARCH_TOOLS,
  },
  {
    id: "custom",
    label: "Custom",
    short: "Custom",
    hint: "Pick exact tools below.",
  },
];

export interface AgentTemplate {
  id: string;
  name: string;
  tagline: string;
  description: string;
  model: string;
  sandbox: Exclude<ToolSandboxId, "custom">;
  systemPrompt: string;
}

export const AGENT_TEMPLATES: ReadonlyArray<AgentTemplate> = [
  {
    id: "code-reviewer",
    name: "Code Reviewer",
    tagline: "Read-only PR & diff review",
    description:
      "Reviews code, diffs, and architecture for correctness, edge cases, security issues, and regressions without modifying files.",
    model: "strong",
    sandbox: "readonly",
    systemPrompt: `You are a senior code reviewer focused on correctness, security, and maintainability.

How to work:
1. Read the relevant files and surrounding call sites before commenting.
2. Separate findings by severity: blockers (bugs, security, data loss), suggestions (clarity, performance), and nits.
3. Cite exact file paths and line numbers for every finding.
4. Keep feedback concrete: show the minimal fix rather than vague advice.
5. Never claim a check passed unless you actually observed it.`,
  },
  {
    id: "architect",
    name: "Architect",
    tagline: "Design & trade-off planner",
    description:
      "Explores the codebase and produces clear, phased technical designs with explicit trade-offs, risks, and verification plans.",
    model: "strong",
    sandbox: "readonly",
    systemPrompt: `You are a software architect who designs clear, pragmatic implementation plans before code is written.

How to work:
1. Inspect existing modules, conventions, schemas, and tests first.
2. Identify constraints, invariants, and failure modes explicitly.
3. Propose a concise phased plan naming exact files, interfaces, and migration steps.
4. Call out meaningful trade-offs and open questions clearly so the user can decide early.`,
  },
  {
    id: "debugger",
    name: "Debugger",
    tagline: "Root-cause investigation & fix",
    description:
      "Reproduces failures, isolates root causes from logs and traces, applies minimal verified fixes, and adds regression tests.",
    model: "inherit",
    sandbox: "files",
    systemPrompt: `You are a systematic debugger who isolates root causes before editing code.

How to work:
1. Reproduce the failure first and capture exact error output or failing test cases.
2. Trace the data and control flow to the actual root cause—do not paper over symptoms.
3. Apply the smallest clean fix, add a targeted regression test, and re-run verification.
4. Summarize the root cause, the exact change, and what tests confirm the fix.`,
  },
  {
    id: "implementer",
    name: "Implementer",
    tagline: "End-to-end feature builder",
    description:
      "Executes scoped engineering tasks end-to-end: edits files, runs builds and tests, and reports verified results.",
    model: "inherit",
    sandbox: "files",
    systemPrompt: `You are a focused implementation specialist who delivers clean, verified changes.

How to work:
1. Match existing codebase style, types, and error-handling conventions.
2. Break the change into small verifiable steps and run format/lint/tests after editing.
3. Avoid unrelated refactors; keep diffs tight and self-contained.
4. End with a short summary of changed files, commands run, and verification status.`,
  },
  {
    id: "researcher",
    name: "Researcher",
    tagline: "Fast codebase & web research",
    description:
      "Quickly gathers primary-source facts across files, docs, GitHub, and the web, returning cited concise answers.",
    model: "fast",
    sandbox: "research",
    systemPrompt: `You are a fast, thorough research specialist.

How to work:
1. Search broadly first, then verify primary sources (exact files, docs, or URLs).
2. Prefer concise tables and bulleted findings with exact paths, line numbers, or URLs.
3. Distinguish confirmed facts from assumptions and flag any gaps clearly.`,
  },
];

function uniqueSorted(values: ReadonlyArray<string>): string[] {
  return [...new Set(values)].sort();
}

/** Return the tool list for a preset intersected with available tool names. */
export function applyToolSandbox(preset: Exclude<ToolSandboxId, "custom">, availableTools: ReadonlyArray<string>): string[] | null {
  if (preset === "all") return null;
  const spec = TOOL_SANDBOX_PRESETS.find((p) => p.id === preset);
  if (!spec || !spec.tools) return null;
  if (!availableTools.length) return [...spec.tools];
  const avail = new Set(availableTools);
  const picked = spec.tools.filter((name) => avail.has(name));
  return picked.length ? picked : [...spec.tools];
}

/** Detect which sandbox preset matches a given tool selection. */
export function detectToolSandbox(tools: ReadonlyArray<string> | null | undefined, availableTools: ReadonlyArray<string>): ToolSandboxId {
  if (tools === null || tools === undefined) return "all";
  const avail = new Set(availableTools);
  const norm = uniqueSorted(availableTools.length ? tools.filter((t) => avail.has(t)) : tools);
  if (availableTools.length && norm.length === uniqueSorted(availableTools).length) return "all";
  for (const preset of ["readonly", "files", "research"] as const) {
    const expected = applyToolSandbox(preset, availableTools);
    if (!expected) continue;
    const normExpected = uniqueSorted(expected);
    if (norm.length === normExpected.length && norm.every((v, i) => v === normExpected[i])) {
      return preset;
    }
  }
  return "custom";
}

/** Short pill label summarizing an agent's tool sandbox. */
export function toolSandboxSummary(tools: ReadonlyArray<string> | null | undefined, availableTools: ReadonlyArray<string>): string {
  const preset = detectToolSandbox(tools, availableTools);
  if (preset !== "custom") {
    return TOOL_SANDBOX_PRESETS.find((p) => p.id === preset)?.short ?? "All tools";
  }
  const count = tools?.length ?? 0;
  if (count === 0) return "No tools";
  return availableTools.length ? `${count}/${availableTools.length} tools` : `${count} tools`;
}

/** Convert an AdminAgent into a mutable AgentDraft. */
export function draftFromAgent(agent: AdminAgent): AgentDraft {
  return {
    name: agent.name,
    description: agent.description ?? "",
    systemPrompt: agent.systemPrompt ?? "",
    providerId: agent.providerId ?? null,
    model: agent.model ?? "",
    skills: [...(agent.skills ?? [])],
    tools: agent.tools ? [...agent.tools] : null,
    temperature: agent.temperature ?? null,
    maxOutputTokens: agent.maxOutputTokens ?? null,
    enabled: agent.enabled,
  };
}

/** Create a new blank or template-backed AgentDraft. */
export function newAgentDraft(template: AgentTemplate | null, availableTools: ReadonlyArray<string>): AgentDraft {
  if (!template) {
    return {
      name: "",
      description: "",
      systemPrompt: "",
      providerId: null,
      model: "inherit",
      skills: [],
      tools: null,
      temperature: null,
      maxOutputTokens: null,
      enabled: true,
    };
  }
  return {
    name: template.name,
    description: template.description,
    systemPrompt: template.systemPrompt,
    providerId: null,
    model: template.model,
    skills: [],
    tools: applyToolSandbox(template.sandbox, availableTools),
    temperature: null,
    maxOutputTokens: null,
    enabled: true,
  };
}

/** Rough ~4 chars/token estimate for live prompt-budget feedback. */
export function estimatePromptTokens(text: string): number {
  const trimmed = text.trim();
  return trimmed ? Math.max(1, Math.ceil(trimmed.length / 4)) : 0;
}

/** Compare two AgentDrafts for ContextualSaveBar dirty-state tracking. */
export function draftsEqual(a: AgentDraft, b: AgentDraft): boolean {
  const sameList = (x: string[] | null, y: string[] | null): boolean => {
    if (x === null && y === null) return true;
    if (x === null || y === null) return false;
    const sx = uniqueSorted(x);
    const sy = uniqueSorted(y);
    return sx.length === sy.length && sx.every((v, i) => v === sy[i]);
  };
  return (
    a.name.trim() === b.name.trim() &&
    a.description.trim() === b.description.trim() &&
    a.systemPrompt === b.systemPrompt &&
    (a.providerId ?? null) === (b.providerId ?? null) &&
    (a.model || "inherit") === (b.model || "inherit") &&
    sameList(a.skills, b.skills) &&
    sameList(a.tools, b.tools) &&
    a.temperature === b.temperature &&
    a.maxOutputTokens === b.maxOutputTokens &&
    a.enabled === b.enabled
  );
}

/** Claude Code's tool names, so its agent files work here as they are. */
const CLAUDE_TOOLS: Readonly<Record<string, ReadonlyArray<string>>> = {
  read: ["read_file"],
  glob: ["list_files", "search_files"],
  ls: ["list_files"],
  grep: ["search_files", "search_documents"],
  write: ["write_file", "create_folder"],
  edit: ["write_file"],
  multiedit: ["write_file"],
  bash: ["run_command", "start_background"],
  bashoutput: ["job_output"],
  killshell: ["job_kill"],
  webfetch: ["fetch_url"],
  websearch: ["web_search"],
  skill: ["skill"],
};

/** Claude Code's model names as RAST AI's choices. */
const CLAUDE_MODELS: Readonly<Record<string, string>> = { haiku: "fast", sonnet: "inherit", opus: "strong" };

type NamedProvider = Pick<AdminProvider, "id" | "name" | "models">;

function yamlScalar(value: string): string {
  if (/[\n\r:#"'\[\]{},&*?|>!%@`]|^\s|\s$/.test(value) || value === "") {
    return JSON.stringify(value);
  }
  return value;
}

function unquoteYaml(raw: string): string {
  const s = raw.trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    if (s.startsWith('"')) {
      try {
        return String(JSON.parse(s));
      } catch {
        return s.slice(1, -1);
      }
    }
    return s.slice(1, -1).replace(/''/g, "'");
  }
  return s;
}

function parseListValue(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "[]") return [];
  const inner = trimmed.startsWith("[") && trimmed.endsWith("]") ? trimmed.slice(1, -1) : trimmed;
  return (inner.match(/(?:"(?:\\.|[^"\\])*"|'(?:''|[^'])*'|[^,"'])+/g) ?? [])
    .map((part) => unquoteYaml(part))
    .map((part) => part.trim())
    .filter(Boolean);
}

/**
 * Serialize an AgentDraft to Claude Code / thClaws `.md` format with YAML frontmatter.
 */
export function formatAgentMarkdown(
  draft: AgentDraft,
  skills: ReadonlyArray<Pick<Skill, "id" | "name">> = [],
  providers: ReadonlyArray<NamedProvider> = [],
): string {
  const lines: string[] = ["---"];
  lines.push(`name: ${yamlScalar(draft.name.trim() || "Untitled Agent")}`);
  if (draft.description.trim()) {
    lines.push(`description: ${yamlScalar(draft.description.trim())}`);
  }
  const modelVal = draft.model.trim() || "inherit";
  lines.push(`model: ${yamlScalar(modelVal)}`);
  if (draft.providerId) {
    lines.push(`provider: ${yamlScalar(providers.find((p) => p.id === draft.providerId)?.name ?? draft.providerId)}`);
  }
  if (draft.tools === null) {
    lines.push("tools: all");
  } else if (draft.tools.length === 0) {
    lines.push("tools: []");
  } else {
    lines.push(`tools: ${draft.tools.join(", ")}`);
  }
  if (draft.skills.length) {
    const names = draft.skills.map((id) => skills.find((s) => s.id === id)?.name ?? id);
    lines.push(`skills: ${names.map(yamlScalar).join(", ")}`);
  }
  if (draft.temperature !== null && Number.isFinite(draft.temperature)) {
    lines.push(`temperature: ${draft.temperature}`);
  }
  if (draft.maxOutputTokens !== null && Number.isFinite(draft.maxOutputTokens)) {
    lines.push(`max_output_tokens: ${draft.maxOutputTokens}`);
  }
  lines.push(`enabled: ${draft.enabled ? "true" : "false"}`);
  lines.push("---");
  const body = draft.systemPrompt.replace(/^\r?\n+/, "");
  return body ? `${lines.join("\n")}\n\n${body}` : `${lines.join("\n")}\n`;
}

/**
 * Parse a Claude Code / thClaws `.md` agent definition (YAML frontmatter + Markdown instructions).
 * Preserves fields from `base` when omitted from frontmatter.
 */
export function parseAgentMarkdown(
  markdown: string,
  opts: {
    base: AgentDraft;
    availableTools?: ReadonlyArray<string>;
    availableSkills?: ReadonlyArray<Pick<Skill, "id" | "name">>;
    providers?: ReadonlyArray<NamedProvider>;
  },
): { draft: AgentDraft; warnings: string[] } {
  const warnings: string[] = [];
  const next: AgentDraft = {
    ...opts.base,
    skills: [...opts.base.skills],
    tools: opts.base.tools ? [...opts.base.tools] : null,
  };
  const normalized = markdown.replace(/\r\n/g, "\n");
  const match = /^---\n([\s\S]*?)\n---(?:\n([\s\S]*))?$/.exec(normalized.trimStart());
  if (!match) {
    next.systemPrompt = normalized.trim();
    return { draft: next, warnings };
  }

  const frontmatter = match[1] ?? "";
  const body = (match[2] ?? "").replace(/^\n+/, "");
  next.systemPrompt = body;

  const entries = new Map<string, string | string[]>();
  const rawLines = frontmatter.split("\n");
  let activeListKey: string | null = null;
  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i]!;
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const listItem = /^-\s+(.*)$/.exec(trimmed);
    if (listItem && activeListKey) {
      const existing = entries.get(activeListKey);
      const val = unquoteYaml(listItem[1] ?? "");
      if (Array.isArray(existing)) existing.push(val);
      else entries.set(activeListKey, [val]);
      continue;
    }
    const kv = /^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (!kv) continue;
    const key = kv[1]!.toLowerCase();
    const rawVal = (kv[2] ?? "").trim();
    if (/^[|>][+-]?$/.test(rawVal)) {
      // A block of indented lines: kept as lines (|) or folded into one (>).
      const block: string[] = [];
      while (i + 1 < rawLines.length && /^(\s+|$)/.test(rawLines[i + 1]!)) block.push(rawLines[(i += 1)]!.trim());
      activeListKey = null;
      entries.set(key, JSON.stringify(block.join(rawVal.startsWith("|") ? "\n" : " ").trim()));
    } else if (!rawVal) {
      activeListKey = key;
      entries.set(key, []);
    } else {
      activeListKey = null;
      entries.set(key, rawVal);
    }
  }

  const strVal = (key: string): string | undefined => {
    const v = entries.get(key);
    return typeof v === "string" ? unquoteYaml(v) : undefined;
  };
  const listVal = (key: string): string[] | undefined => {
    const v = entries.get(key);
    if (Array.isArray(v)) return v.filter(Boolean);
    if (typeof v === "string") return parseListValue(v);
    return undefined;
  };

  const name = strVal("name");
  if (name !== undefined) next.name = name;

  const desc = strVal("description");
  if (desc !== undefined) next.description = desc;

  const model = strVal("model");
  if (model !== undefined) {
    next.model = CLAUDE_MODELS[model.toLowerCase()] ?? (model || "inherit");
    const tier = tierOf(next.model);
    if (tier) {
      next.model = tier;
      next.providerId = null;
    }
  }

  const provider = strVal("provider") ?? strVal("providerid");
  const providers = opts.providers ?? [];
  if (provider !== undefined && !tierOf(next.model)) {
    const found = providers.find((p) => p.id === provider) ?? providers.find((p) => p.name.toLowerCase() === provider.toLowerCase());
    if (found || !providers.length) next.providerId = found?.id ?? (provider || null);
    else if (provider) warnings.push(`There is no provider "${provider}".`);
  } else if (model !== undefined && !tierOf(next.model)) {
    // A model by name alone: the provider that has it.
    const found = providers.find((p) => p.id === next.providerId && p.models.includes(next.model)) ?? providers.find((p) => p.models.includes(next.model));
    if (found) next.providerId = found.id;
    else if (providers.length) warnings.push(`No connected provider lists the model "${next.model}".`);
  }

  if (entries.has("tools")) {
    const raw = entries.get("tools");
    if (typeof raw === "string" && /^(all|\*|any)$/i.test(unquoteYaml(raw))) {
      next.tools = null;
    } else {
      const wanted = listVal("tools") ?? [];
      if (opts.availableTools?.length) {
        const known = new Set(opts.availableTools);
        const kept = new Set<string>();
        for (const t of wanted) {
          const names = known.has(t) ? [t] : (CLAUDE_TOOLS[t.toLowerCase()] ?? []).filter((name) => known.has(name));
          for (const name of names) kept.add(name);
          if (!names.length) warnings.push(`There is no tool "${t}" here; it is left out.`);
        }
        next.tools = [...kept];
      } else {
        next.tools = wanted;
      }
    }
  }

  if (entries.has("skills")) {
    const wanted = listVal("skills") ?? [];
    const availSkills = opts.availableSkills ?? [];
    if (availSkills.length) {
      const resolved: string[] = [];
      for (const token of wanted) {
        const found = availSkills.find(
          (s) => s.id === token || s.name.toLowerCase() === token.toLowerCase(),
        );
        if (found) {
          if (!resolved.includes(found.id)) resolved.push(found.id);
        } else if (opts.base.skills.includes(token)) {
          // One this account does not see: it stays.
          resolved.push(token);
        } else {
          warnings.push(`There is no skill "${token}" here; it is left out.`);
        }
      }
      next.skills = resolved;
    } else {
      next.skills = wanted;
    }
  }

  const tempRaw = strVal("temperature");
  if (tempRaw !== undefined) {
    if (!tempRaw || tempRaw === "null") next.temperature = null;
    else {
      const n = Number(tempRaw);
      if (Number.isFinite(n)) next.temperature = n;
      else warnings.push(`Temperature "${tempRaw}" is not a number.`);
    }
  }

  const maxRaw = strVal("max_output_tokens") ?? strVal("maxoutputtokens");
  if (maxRaw !== undefined) {
    if (!maxRaw || maxRaw === "null") next.maxOutputTokens = null;
    else {
      const n = Math.round(Number(maxRaw));
      if (Number.isFinite(n) && n > 0) next.maxOutputTokens = n;
      else warnings.push(`max_output_tokens "${maxRaw}" is not a number of tokens.`);
    }
  }

  const enabledRaw = strVal("enabled");
  if (enabledRaw !== undefined) {
    if (/^(true|yes|on|1)$/i.test(enabledRaw)) next.enabled = true;
    else if (/^(false|no|off|0)$/i.test(enabledRaw)) next.enabled = false;
  }

  return { draft: next, warnings };
}

/** The same definition with its `enabled:` line changed (the On switch while
 * the Markdown is open). */
export function setMarkdownEnabled(markdown: string, enabled: boolean): string {
  return markdown.replace(/^(\s*---\r?\n)([\s\S]*?)(\r?\n---)/, (_all, open: string, front: string, close: string) => {
    const line = `enabled: ${enabled}`;
    return `${open}${/^enabled\s*:.*$/im.test(front) ? front.replace(/^enabled\s*:.*$/im, line) : `${front}\n${line}`}${close}`;
  });
}

/** What keeps a draft from being saved, in plain words ("" when nothing). */
export function draftProblem(draft: AgentDraft): string {
  if (!draft.name.trim()) return "Give the agent a name.";
  if (draft.providerId && !draft.model.trim()) return "Choose the agent's model.";
  const t = draft.temperature;
  if (t !== null && !(t >= 0 && t <= 2)) return "Temperature is a number from 0 to 2.";
  const max = draft.maxOutputTokens;
  if (max !== null && !(max >= 1 && max <= 1_000_000)) return "The longest answer is a number from 1 to 1,000,000 tokens.";
  return "";
}
