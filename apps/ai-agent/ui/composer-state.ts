// Pure state helpers for RAST AI's Claude Code + Codex style chat box:
// - Unified ChatMode & Shift+Tab cycler (Ask -> Plan -> Edits -> Acts -> Ask;
//   never auto-cycles into Full auto / root commands)
// - Per-chat draft persistence (sessionStorage)
// - Prompt history (Up/Down arrow recall with draft preservation, localStorage)
// - Large-paste collapsing into expandable/removable paste chips
// - @ mention chips and outgoing message assembly
// - Per-chat follow-up message queue while streaming

import {
  EDIT_TOOLS,
  MAX_FILES,
  PERMISSION_MODES,
  READ_TOOLS,
  permissionMode,
  type CommandInfo,
  type FileBlock,
} from "./model";

export type ChatModeId = "ask" | "plan" | "read" | "edit" | "act" | "all";

export interface ChatModeSpec {
  id: ChatModeId;
  label: string;
  short: string;
  badge: string;
  hint: string;
  icon: string;
  planMode: boolean;
  tools: readonly string[];
  tone: "neutral" | "plan" | "read" | "edit" | "act" | "danger";
}

const ACT_TOOLS = PERMISSION_MODES.find((m) => m.id === "act")?.tools ?? EDIT_TOOLS;
const ALL_TOOLS = PERMISSION_MODES.find((m) => m.id === "all")?.tools ?? ACT_TOOLS;

export const CHAT_MODES: readonly ChatModeSpec[] = [
  {
    id: "ask",
    label: "Ask every time",
    short: "Ask",
    badge: "Ask",
    hint: "Every step on your files, commands, or the web waits for approval",
    icon: "shield",
    planMode: false,
    tools: [],
    tone: "neutral",
  },
  {
    id: "plan",
    label: "Plan mode (read-only)",
    short: "Plan mode",
    badge: "Plan mode",
    hint: "Server-enforced read-only: reads files & researches freely, blocks writes and commands",
    icon: "list",
    planMode: true,
    tools: READ_TOOLS,
    tone: "plan",
  },
  {
    id: "read",
    label: "Allow reading files",
    short: "Reads freely",
    badge: "Read",
    hint: "Lists, reads, and searches files without asking; writes and commands still ask",
    icon: "eye",
    planMode: false,
    tools: READ_TOOLS,
    tone: "read",
  },
  {
    id: "edit",
    label: "Allow file changes",
    short: "Edits freely",
    badge: "Accept edits",
    hint: "Reads, writes files, and creates folders without asking",
    icon: "edit",
    planMode: false,
    tools: EDIT_TOOLS,
    tone: "edit",
  },
  {
    id: "act",
    label: "Allow files, web & apps",
    short: "Acts freely",
    badge: "Act freely",
    hint: "Also searches the web, uses the browser, and works in apps without asking",
    icon: "network",
    planMode: false,
    tools: ACT_TOOLS,
    tone: "act",
  },
  {
    id: "all",
    label: "Allow everything",
    short: "Runs freely",
    badge: "Bypass",
    hint: "Also runs commands, background processes, and subagents without asking",
    icon: "terminal",
    planMode: false,
    tools: ALL_TOOLS,
    tone: "danger",
  },
];

/** Modes cycled by Shift+Tab. Intentionally omits `all` (requires explicit confirmation). */
export const SHIFT_TAB_CYCLE: readonly ChatModeId[] = ["ask", "plan", "edit", "act"];

export function chatModeSpec(id: ChatModeId): ChatModeSpec {
  return CHAT_MODES.find((m) => m.id === id) ?? CHAT_MODES[0]!;
}

/** Resolve the current unified mode from a conversation's planMode + allowedTools. */
export function resolveChatMode(planMode: boolean, allowedTools: readonly string[]): ChatModeId | "custom" {
  if (planMode) return "plan";
  const matched = permissionMode(allowedTools);
  return matched ? matched.id : "custom";
}

/** Next mode when pressing Shift+Tab. Never auto-enters `all`. */
export function nextCycleMode(current: ChatModeId | "custom"): ChatModeId {
  const idx = SHIFT_TAB_CYCLE.indexOf(current as ChatModeId);
  if (idx >= 0) return SHIFT_TAB_CYCLE[(idx + 1) % SHIFT_TAB_CYCLE.length]!;
  if (current === "read") return "edit";
  return "ask";
}

/** Backend payload for applying a ChatModeId. */
export function modePatch(id: ChatModeId): { planMode: boolean; allowedTools: string[] } {
  const spec = chatModeSpec(id);
  return { planMode: spec.planMode, allowedTools: [...spec.tools] };
}

// --------------------------------------------------------------- Paste chips

export const PASTE_LINE_THRESHOLD = 6;
export const PASTE_CHAR_THRESHOLD = 500;

export interface PasteChip {
  id: string;
  index: number;
  text: string;
  lines: number;
  chars: number;
}

export function shouldCollapsePaste(text: string): boolean {
  if (!text) return false;
  if (text.length >= PASTE_CHAR_THRESHOLD) return true;
  const lines = text.split(/\r\n|\r|\n/).length;
  return lines >= PASTE_LINE_THRESHOLD;
}

export function makePasteChip(text: string, index: number, id = `p-${Date.now()}-${index}`): PasteChip {
  const normalized = text.replace(/\r\n?/g, "\n");
  return {
    id,
    index,
    text: normalized,
    lines: normalized.split("\n").length,
    chars: normalized.length,
  };
}

// ------------------------------------------------------------- Mention chips

export interface MentionChip {
  id: string;
  kind: "file" | "folder" | "agent";
  label: string;
  /** Normalized path for file/folder mentions (e.g. `/src/main.rs` or `/etc/nginx`). */
  path?: string;
  /** Where the path lives (`files` = RAST user/shared files, `server` = host filesystem). */
  place?: "files" | "server";
  /** Agent id when `kind === "agent"`. */
  agentId?: string;
}

// --------------------------------------------------------- Active draft & send

export interface ComposerCommand {
  name: string;
  icon: string;
  description: string;
  kind: "action" | "builtin" | "skill";
}

export interface ComposerDraft {
  text: string;
  command: ComposerCommand | null;
  mentions: MentionChip[];
  pastes: PasteChip[];
}

export function emptyDraft(): ComposerDraft {
  return { text: "", command: null, mentions: [], pastes: [] };
}

export function draftHasContent(draft: ComposerDraft, readyFilesCount = 0): boolean {
  return Boolean(
    draft.text.trim() ||
      draft.pastes.length > 0 ||
      draft.mentions.length > 0 ||
      readyFilesCount > 0,
  );
}

export interface AssembledOutgoing {
  text: string;
  /** RAST user/shared file paths suitable for `POST /messages { paths }`. */
  extraPaths: string[];
  /** Mentioned agent id (useful on new chats or for delegation hints). */
  mentionedAgents: string[];
}

/**
 * Assemble the final outgoing message text and extra RAST file paths from
 * the composer's text, active command pill, `@` mention chips, and collapsed
 * paste chips.
 */
export function assembleOutgoing(
  draft: ComposerDraft,
  existingFileCount = 0,
  existingRastPaths: readonly string[] = [],
): AssembledOutgoing {
  const extraPaths: string[] = [];
  const seenPaths = new Set(existingRastPaths);
  const contextLines: string[] = [];
  const mentionedAgents: string[] = [];
  let fileSlotsLeft = Math.max(0, MAX_FILES - existingFileCount);

  for (const mention of draft.mentions) {
    if (mention.kind === "file" && mention.path) {
      if (mention.place === "server") {
        contextLines.push(`[Server file: ${mention.path}]`);
      } else if (!seenPaths.has(mention.path) && fileSlotsLeft > 0) {
        seenPaths.add(mention.path);
        extraPaths.push(mention.path);
        fileSlotsLeft -= 1;
      } else if (!seenPaths.has(mention.path)) {
        contextLines.push(`[File: ${mention.path}]`);
      }
    } else if (mention.kind === "folder" && mention.path) {
      const prefix = mention.place === "server" ? "Server folder" : "Folder";
      contextLines.push(`[${prefix}: ${mention.path}]`);
    } else if (mention.kind === "agent") {
      if (mention.agentId) mentionedAgents.push(mention.agentId);
      contextLines.push(`[@${mention.label}]`);
    }
  }

  const bodyParts: string[] = [];
  const trimmedText = draft.text.trim();
  if (contextLines.length) bodyParts.push(contextLines.join(" "));
  if (trimmedText) bodyParts.push(trimmedText);
  for (const paste of draft.pastes) {
    const t = paste.text.trim();
    if (t) bodyParts.push(t);
  }

  let text = bodyParts.join("\n\n");
  if (draft.command && draft.command.kind !== "action") {
    const prefix = `/${draft.command.name}`;
    const lower = text.toLowerCase();
    if (!lower.startsWith(`${prefix} `) && lower !== prefix) {
      text = text ? `${prefix} ${text}` : prefix;
    }
  }

  return { text, extraPaths, mentionedAgents };
}

/** One-line preview for queue rows and prompt history. */
export function summarizeDraft(draft: ComposerDraft, fileCount = 0): string {
  const bits: string[] = [];
  if (draft.command) bits.push(`/${draft.command.name}`);
  if (draft.mentions.length) {
    bits.push(draft.mentions.map((m) => `@${m.label}`).join(" "));
  }
  const firstLine = draft.text
    .trim()
    .split(/\r?\n/)
    .find((l) => l.trim())
    ?.trim();
  if (firstLine) bits.push(firstLine);
  else if (draft.pastes.length) bits.push(`[Pasted ${draft.pastes[0]!.lines} lines]`);
  if (fileCount > 0) bits.push(`${fileCount} file${fileCount === 1 ? "" : "s"}`);
  const raw = bits.join(" · ");
  return raw.length > 140 ? `${raw.slice(0, 139)}…` : raw || "Empty message";
}

// --------------------------------------------------------- Per-chat drafts

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

const DRAFTS_KEY = "rast.agent.drafts.v1";
const MAX_STORED_DRAFTS = 20;
const MAX_DRAFT_BYTES = 50_000;

export class DraftStore {
  private map = new Map<string, ComposerDraft>();
  private storage: StorageLike | null;

  constructor(storage: StorageLike | null = defaultSessionStorage()) {
    this.storage = storage;
    this.hydrate();
  }

  get(key: string): ComposerDraft {
    const found = this.map.get(key);
    if (!found) return emptyDraft();
    return {
      text: found.text,
      command: found.command ? { ...found.command } : null,
      mentions: found.mentions.map((m) => ({ ...m })),
      pastes: found.pastes.map((p) => ({ ...p })),
    };
  }

  set(key: string, draft: ComposerDraft): void {
    if (!draftHasContent(draft, 0) && !draft.command) {
      this.map.delete(key);
    } else {
      // Refresh insertion order (LRU)
      this.map.delete(key);
      this.map.set(key, {
        text: draft.text,
        command: draft.command ? { ...draft.command } : null,
        mentions: draft.mentions.map((m) => ({ ...m })),
        pastes: draft.pastes.map((p) => ({ ...p })),
      });
      while (this.map.size > MAX_STORED_DRAFTS) {
        const oldest = this.map.keys().next().value;
        if (oldest !== undefined) this.map.delete(oldest);
      }
    }
    this.persist();
  }

  clear(key: string): void {
    this.map.delete(key);
    this.persist();
  }

  private hydrate(): void {
    if (!this.storage) return;
    try {
      const raw = this.storage.getItem(DRAFTS_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw) as Record<string, Partial<ComposerDraft>>;
      if (!parsed || typeof parsed !== "object") return;
      for (const [k, v] of Object.entries(parsed)) {
        if (!v || typeof v !== "object") continue;
        this.map.set(k, {
          text: typeof v.text === "string" ? v.text : "",
          command:
            v.command && typeof v.command.name === "string"
              ? {
                  name: v.command.name,
                  icon: typeof v.command.icon === "string" ? v.command.icon : "sparkle",
                  description: typeof v.command.description === "string" ? v.command.description : "",
                  kind: v.command.kind === "skill" || v.command.kind === "action" ? v.command.kind : "builtin",
                }
              : null,
          mentions: Array.isArray(v.mentions) ? v.mentions.filter((m): m is MentionChip => Boolean(m && typeof m.label === "string")) : [],
          pastes: Array.isArray(v.pastes) ? v.pastes.filter((p): p is PasteChip => Boolean(p && typeof p.text === "string")) : [],
        });
      }
    } catch {
      /* ignore corrupt storage */
    }
  }

  private persist(): void {
    if (!this.storage) return;
    try {
      const obj: Record<string, ComposerDraft> = {};
      let bytes = 2;
      const entries = [...this.map.entries()].reverse();
      for (const [k, v] of entries) {
        const encoded = JSON.stringify(v);
        if (bytes + encoded.length + k.length + 6 > MAX_DRAFT_BYTES) continue;
        obj[k] = v;
        bytes += encoded.length + k.length + 6;
      }
      this.storage.setItem(DRAFTS_KEY, JSON.stringify(obj));
    } catch {
      /* storage quota full or disabled */
    }
  }
}

// ------------------------------------------------------------ Prompt history

const HISTORY_KEY = "rast.agent.history.v1";
const MAX_HISTORY = 50;

export class PromptHistory {
  private items: string[] = [];
  private cursor = -1;
  private stashed: string | null = null;
  private storage: StorageLike | null;

  constructor(storage: StorageLike | null = defaultLocalStorage()) {
    this.storage = storage;
    this.hydrate();
  }

  push(text: string): void {
    const trimmed = text.trim();
    if (!trimmed) return;
    // Deduplicate adjacent identical entries
    if (this.items[this.items.length - 1] !== trimmed) {
      this.items.push(trimmed);
      if (this.items.length > MAX_HISTORY) {
        this.items.splice(0, this.items.length - MAX_HISTORY);
      }
      this.persist();
    }
    this.reset();
  }

  /** Step backward (ArrowUp). Returns replacement text or null if at oldest / empty. */
  stepUp(currentText: string): string | null {
    if (!this.items.length) return null;
    if (this.cursor === -1) {
      this.stashed = currentText;
      this.cursor = this.items.length - 1;
    } else if (this.cursor > 0) {
      this.cursor -= 1;
    } else {
      return null;
    }
    return this.items[this.cursor] ?? null;
  }

  /** Step forward (ArrowDown). Returns replacement text (or stashed draft), or null if not browsing. */
  stepDown(): string | null {
    if (this.cursor === -1) return null;
    if (this.cursor < this.items.length - 1) {
      this.cursor += 1;
      return this.items[this.cursor] ?? "";
    }
    const restored = this.stashed ?? "";
    this.reset();
    return restored;
  }

  browsing(): boolean {
    return this.cursor !== -1;
  }

  reset(): void {
    this.cursor = -1;
    this.stashed = null;
  }

  all(): readonly string[] {
    return this.items;
  }

  private hydrate(): void {
    if (!this.storage) return;
    try {
      const raw = this.storage.getItem(HISTORY_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        this.items = parsed.filter((s): s is string => typeof s === "string" && s.trim().length > 0).slice(-MAX_HISTORY);
      }
    } catch {
      /* ignore corrupt storage */
    }
  }

  private persist(): void {
    if (!this.storage) return;
    try {
      this.storage.setItem(HISTORY_KEY, JSON.stringify(this.items));
    } catch {
      /* ignore quota errors */
    }
  }
}

// ------------------------------------------------------ Follow-up queue

export interface QueuedMessage {
  id: string;
  draft: ComposerDraft;
  files: FileBlock[];
  preview: string;
  createdAt: number;
}

export class MessageQueue {
  private queues = new Map<string, QueuedMessage[]>();
  private seq = 1;

  list(conversationId: string): readonly QueuedMessage[] {
    return this.queues.get(conversationId) ?? [];
  }

  enqueue(conversationId: string, draft: ComposerDraft, files: FileBlock[]): QueuedMessage {
    const item: QueuedMessage = {
      id: `q-${Date.now()}-${this.seq++}`,
      draft: {
        text: draft.text,
        command: draft.command ? { ...draft.command } : null,
        mentions: draft.mentions.map((m) => ({ ...m })),
        pastes: draft.pastes.map((p) => ({ ...p })),
      },
      files: files.map((f) => ({ ...f })),
      preview: summarizeDraft(draft, files.length),
      createdAt: Date.now(),
    };
    const arr = this.queues.get(conversationId) ?? [];
    arr.push(item);
    this.queues.set(conversationId, arr);
    return item;
  }

  shift(conversationId: string): QueuedMessage | null {
    const arr = this.queues.get(conversationId);
    if (!arr?.length) return null;
    const next = arr.shift() ?? null;
    if (!arr.length) this.queues.delete(conversationId);
    return next;
  }

  remove(conversationId: string, itemId: string): QueuedMessage | null {
    const arr = this.queues.get(conversationId);
    if (!arr) return null;
    const idx = arr.findIndex((i) => i.id === itemId);
    if (idx < 0) return null;
    const [removed] = arr.splice(idx, 1);
    if (!arr.length) this.queues.delete(conversationId);
    return removed ?? null;
  }

  clear(conversationId: string): void {
    this.queues.delete(conversationId);
  }
}

/** Check whether a textarea's caret is on the first line (for ArrowUp history). */
export function caretOnFirstLine(value: string, pos: number): boolean {
  return !value.slice(0, pos).includes("\n");
}

/** Check whether a textarea's caret is on the last line (for ArrowDown history). */
export function caretOnLastLine(value: string, pos: number): boolean {
  return !value.slice(pos).includes("\n");
}

/** Convert a CommandInfo into a lightweight stored ComposerCommand. */
export function toComposerCommand(cmd: CommandInfo): ComposerCommand {
  return { name: cmd.name, icon: cmd.icon, description: cmd.description, kind: cmd.kind };
}

function defaultSessionStorage(): StorageLike | null {
  try {
    return typeof window !== "undefined" ? window.sessionStorage : null;
  } catch {
    return null;
  }
}

function defaultLocalStorage(): StorageLike | null {
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
}
