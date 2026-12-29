// RAST AI data shapes (`/api/ai/*`, see src/api/ai.rs) and the pure parts of
// the chat: applying streamed deltas, the text of a message, allowance text.

export interface WordsBlock {
  type: "text" | "reasoning";
  text: string;
}

export type ToolStatus = "pending" | "allowed" | "running" | "done" | "error" | "denied" | "skipped";

/** A call the agent asked for (see src/ai/tools.rs). */
export interface ToolBlock {
  type: "tool";
  id: string;
  name: string;
  input: Record<string, unknown> | string;
  status: ToolStatus;
  output?: string;
  /** The output was cut for a live event (the chat, opened again, has all of it). */
  outputCut?: boolean;
  error?: string;
  /** The browser's screenshot of the page after the step (a file of the chat). */
  image?: Omit<FileBlock, "type">;
  /** `use_app`/`open_app` ran in the app's window on the server (not this page). */
  server?: boolean;
  /** The file that window has open (the person opens it from the card). */
  document?: string;
  /** `desk`: the work is in the person's own window of the app (RAST host API 10). */
  place?: string;
  /** `ask`: the person's answers (one per question), or that they skipped. */
  answers?: unknown[];
  skipped?: boolean;
}

/** The command a message started with (`/plan …`, see src/commands.rs). */
export interface CommandBlock {
  type: "command";
  name: string;
  kind?: string;
}

/** What the person might send next, under a finished reply. */
export interface NextBlock {
  type: "next";
  items: string[];
}

/** A `/compact` checkpoint stored in the message stream. */
export interface CompactBlock {
  type: "compact";
  summary: string;
  count?: number;
  beforeChars?: number;
  afterChars?: number;
  focus?: string;
}

/** A command the chat box offers after `/`. */
export interface CommandInfo {
  name: string;
  description: string;
  icon: string;
  /** `action`: the window's own (`/new`, `/compact`, `/model`…); `builtin` or `skill`: sent. */
  kind: "action" | "builtin" | "skill";
  /** Optional shortcut hint rendered right-aligned in the command palette. */
  shortcut?: string;
}

/** A file sent with a message (see src/ai/files.rs). */
export interface FileBlock {
  type: "file";
  /** RAST AI's own copy (images, PDFs and text the model reads); empty for
   * a file in the person's RAST files. */
  id: string;
  name: string;
  mime: string;
  kind: "image" | "pdf" | "text" | "file";
  size: number;
  /** Set for any other file: it went to the person's RAST files. */
  source?: "rast";
  path?: string;
}

export type ContentBlock = WordsBlock | ToolBlock | FileBlock | CommandBlock | NextBlock | CompactBlock;

/** Extract a `/compact` checkpoint block when a message is a compaction divider. */
export function compactBlockOf(message: Pick<Message, "content">): CompactBlock | null {
  const first = message.content[0];
  if (first && first.type === "compact" && message.content.every((b) => b.type === "compact")) {
    return first;
  }
  return null;
}

/** The largest file the model reads itself, and how many files go with
 * one message. Larger files and every other kind go to the person's RAST
 * files, up to `Options.fileLimit`. */
export const MAX_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_FILES = 10;
/** The largest file when the server says nothing (500 MiB). */
export const DEFAULT_FILE_LIMIT = 500 * 1024 * 1024;
/** Where files the model works with through its tools go (the folder keeps
 *  its first name, so earlier chats still find their files). */
export const UPLOAD_FOLDER = "/AI Agent/Uploads";

export function messageFiles(message: Pick<Message, "content">): FileBlock[] {
  return message.content.filter((block): block is FileBlock => block.type === "file");
}

export function fileUrl(id: string): string {
  return `/api/ai/files/${encodeURIComponent(id)}`;
}

export interface Message {
  id: number;
  conversationId: string;
  role: "user" | "assistant";
  content: ContentBlock[];
  providerId: string | null;
  model: string;
  inputTokens: number;
  outputTokens: number;
  /** Input read back from the provider's cache (part of inputTokens). */
  cacheReadTokens?: number;
  /** What the model read and wrote at its last step: how full its context is. */
  contextTokens?: number;
  /** Time spent writing (for tokens per second). */
  writingMs?: number;
  /** What the reply is worth at API prices, USD (0: unknown or none). */
  estimatedCost?: number;
  status: "streaming" | "waiting" | "done" | "stopped" | "error";
  error: string;
  createdAt: number;
  finishedAt: number | null;
  /** A reply waiting to try its step again (after a timeout, the network, a busy provider). */
  retry?: Retry | null;
  /** Who sent it (a person's message in a group's chat; absent: the chat's owner). */
  userId?: number | null;
}

export interface Retry {
  /** This try again, from 1 to `of`. */
  attempt: number;
  of: number;
  /** Time left before it starts, when the server sent it. */
  inMs: number;
  /** What failed. */
  error: string;
}

/** What a failed reply says: what happened, then the provider's own words. */
export function replyError(error: string | null | undefined): { title: string; detail: string } {
  const text = (error ?? "").trim();
  if (!text) return { title: "The reply failed", detail: "" };
  const sentence = (words: string): string => words.charAt(0).toUpperCase() + words.slice(1);
  const refused = /^(.{3,200}?) \(HTTP (\d{3})\)(?:: ([\s\S]+))?$/.exec(text);
  if (refused) return { title: sentence(refused[1]!), detail: refused[3] ?? `HTTP ${refused[2]}` };
  // "cannot reach the provider at https://…: io: …"
  const at = text.length > 90 ? text.indexOf(": ") : -1;
  return at > 0 ? { title: sentence(text.slice(0, at)), detail: text.slice(at + 2) } : { title: sentence(text), detail: "" };
}

/** "Retrying 1/10 in 30s" */
export function retryLabel(retry: Pick<Retry, "attempt" | "of">, msLeft: number): string {
  return `Retrying ${retry.attempt}/${retry.of} in ${Math.max(0, Math.ceil(msLeft / 1000))}s`;
}

export type SubagentKind = "temporary" | "main";

export interface SubagentPreview {
  id: string;
  name: string;
  task: string;
  kind?: SubagentKind;
  running: boolean;
  waiting: boolean;
  updatedAt: number;
}

export interface SubagentSummary {
  id: string;
  conversationId: string;
  parentId: string;
  name: string;
  task: string;
  kind: SubagentKind;
  agentId?: string | null;
  agentName?: string;
  systemPrompt?: string;
  promotedAgentId?: string | null;
  status: string;
  running: boolean;
  waiting: boolean;
  model: string;
  depth: number;
  createdAt: number;
  updatedAt: number;
  elapsedMs?: number;
  messageCount: number;
  artifactCount: number;
  toolCount?: number;
  activeTool?: string | null;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  estimatedCost?: number;
  preview: string;
  reasoningPreview?: string;
  error: string;
  artifacts: ArtifactHistoryItem[];
}

export interface BackgroundJob {
  id: string;
  conversationId: string;
  label: string;
  command: string;
  status: "running" | "done" | "error" | "stopped";
  exitCode: number | null;
  timedOut: boolean;
  error: string;
  startedAt: number;
  finishedAt: number | null;
  elapsedMs: number;
  outputBytes: number;
  unreadBytes: number;
  preview: string;
  output?: string;
}

export interface ArtifactHistoryItem {
  conversationId: string;
  parentId?: string | null;
  conversationTitle: string;
  subagentName: string;
  callId: string;
  key: string;
  title: string;
  kind: ArtifactKind;
  language: string;
  version: number;
  createdAt: number;
  size: number;
}

export interface SubagentEvent {
  parentId: string;
  subagent: SubagentSummary;
}

export interface JobEvent {
  conversationId: string;
  job: BackgroundJob;
}

export interface Conversation {
  id: string;
  userId: number;
  agentId: string | null;
  providerId: string | null;
  model: string;
  title: string;
  /** Tools that run without asking in this chat (a group's chat: none,
   * see memberTools). */
  allowedTools: string[];
  /** A group's chat: each member's own tools that run without asking in the
   * replies to their messages, by account id. */
  memberTools?: Record<string, string[]>;
  /** How hard the model thinks ("" = the provider's default). */
  effort?: Effort;
  /** When its owner pinned it to the top of the list (null: not pinned). */
  pinnedAt?: number | null;
  /** The workspace it focuses on (null: none). */
  workspaceId?: string | null;
  /** Present when this conversation is a subagent of a parent chat. */
  parentId?: string | null;
  subagentName?: string;
  subagentTask?: string;
  subagentDepth?: number;
  subagentKind?: SubagentKind;
  subagentPrompt?: string;
  promotedAgentId?: string | null;
  /** The group whose space it is in: every member's chat (null: one account's). */
  groupId?: number | null;
  /** Server-enforced read-only Plan mode. */
  planMode?: boolean;
  /** Latest compacted checkpoint message id (0: none). */
  compactedUpTo?: number;
  /** Live counts & nested summaries for parent chats. */
  subagentCount?: number;
  activeSubagents?: number;
  activeJobs?: number;
  subagents?: SubagentPreview[];
  createdAt: number;
  updatedAt: number;
  running: boolean;
  /** Its last reply waits for the owner to answer a tool request. */
  waiting: boolean;
  owner?: string;
  messageCount?: number;
}

/** A group's space (GET /api/ai/spaces): its chats, memory and folder are every member's. */
export interface Space {
  groupId: number;
  name: string;
  /** The group's shared folder, like /shared/DEVELOPER. */
  folder: string;
}

export interface SpaceMember {
  id: number;
  username: string;
  displayName: string;
}

export interface ConversationDetail {
  conversation: Conversation;
  messages: Message[];
  /** Deltas of the running reply already included in `messages`. */
  seq: number;
  readOnly: boolean;
  /** A group's chat: its space and its members (for the senders' names). */
  space?: Space | null;
  members?: SpaceMember[] | null;
  parentTitle?: string | null;
  subagents?: SubagentSummary[];
  jobs?: BackgroundJob[];
  subagentArtifacts?: ArtifactHistoryItem[];
}

export interface PublicProvider {
  id: string;
  kind: string;
  kindLabel: string;
  name: string;
  models: string[];
  /** Its models that fit quick work and the hardest work (null: none fits). */
  recommended?: { fast: string | null; strong: string | null } | null;
}

/** One of the administrators' top models for subagents, with what it is
 * good at. */
export interface TopRecommendation {
  providerId: string;
  model: string;
  note: string;
}

/** An agent's model may name a kind of work instead of a model, as Claude
 * Code's haiku/opus/inherit: picked among the chat's provider's models; or
 * "auto": one of the administrators' top models with quota left. */
export type ModelTier = "auto" | "inherit" | "fast" | "strong";

export const MODEL_TIERS: Array<{ id: ModelTier; label: string; hint: string }> = [
  { id: "auto", label: "Auto", hint: "A top model with quota left" },
  { id: "inherit", label: "Same as the chat", hint: "The model of the chat that starts it" },
  { id: "fast", label: "Fast", hint: "Lookups, reading, small steps" },
  { id: "strong", label: "Strong", hint: "Hard reasoning, big changes" },
];

export function tierOf(model: string | null | undefined): ModelTier | null {
  const m = (model ?? "").trim().toLowerCase();
  if (m === "auto") return "auto";
  if (m === "inherit" || m === "same") return "inherit";
  if (m === "fast" || m === "haiku") return "fast";
  if (m === "strong" || m === "opus") return "strong";
  return null;
}

/** An agent's model in a few words: "Auto", "Fast model", "Chat's model",
 * "Antigravity · gemini-3-flash". */
export function agentModelLabel(model: string, providerName: string | null): string {
  const tier = tierOf(model);
  if (tier === "auto") return "Auto";
  if (tier === "fast") return "Fast model";
  if (tier === "strong") return "Strong model";
  if (tier === "inherit" || !model.trim()) return "Chat's model";
  return providerName ? `${providerName} · ${model}` : model;
}

/** The models providers recommend for a tier, "model (Provider)", at most
 * `max` of them. */
export function tierExamples(providers: PublicProvider[], tier: "fast" | "strong", max = 2): string[] {
  const out: string[] = [];
  for (const p of providers) {
    const model = p.recommended?.[tier];
    if (model && !out.some((o) => o.startsWith(`${model} `))) out.push(`${model} (${p.name})`);
    if (out.length >= max) break;
  }
  return out;
}

export interface PublicAgent {
  id: string;
  name: string;
  description: string;
  providerId: string | null;
  model: string;
}

export interface Allowance {
  usedToday: number;
  usedWeek?: number;
  usedMonth: number;
  /** Money spent (USD). */
  costToday?: number;
  costWeek?: number;
  costMonth?: number;
  dailyTokens: number | null;
  weeklyTokens?: number | null;
  monthlyTokens: number | null;
  /** Spending limits (USD). */
  dailyCost?: number | null;
  weeklyCost?: number | null;
  monthlyCost?: number | null;
  dayEndsAt: number;
  weekEndsAt?: number;
  monthEndsAt: number;
  source: string;
}

/** A model's price in USD per million tokens. Cached input (read back from
 * the provider's prompt cache) and input written to the cache cost the input
 * price unless given. */
export interface Price {
  input: number;
  output: number;
  cached?: number;
  cacheWrite?: number;
  /** Other prices for prompts of more than `above` input tokens. */
  tiers?: PriceTier[];
  /** Factors at certain times (UTC), e.g. peak hours. */
  multipliers?: PriceMultiplier[];
}

export interface PriceTier {
  above: number;
  input: number;
  output: number;
  cached?: number;
  cacheWrite?: number;
}

export interface PriceMultiplier {
  factor: number;
  /** "mon" … "sun"; none: every day. */
  days?: string[];
  /** ["01:00", "04:00"]; none: all day. */
  hours?: Array<[string, string]>;
  /** YYYY-MM-DD, from (inclusive) and until (exclusive). */
  from?: string;
  until?: string;
}

const WEEK = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];

function dayNames(days: string[]): string {
  const idx = days.map((d) => WEEK.indexOf(d.toLowerCase())).filter((i) => i >= 0).sort((a, b) => a - b);
  const name = (i: number) => WEEK[i]![0]!.toUpperCase() + WEEK[i]!.slice(1);
  const consecutive = idx.length > 2 && idx.every((d, i) => i === 0 || d === idx[i - 1]! + 1);
  return consecutive ? `${name(idx[0]!)}–${name(idx[idx.length - 1]!)}` : idx.map(name).join(", ");
}

function shortDate(date: string): string {
  const d = new Date(`${date}T00:00:00Z`);
  return Number.isNaN(d.getTime()) ? date : d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
}

/** A price's time and length rules in words: "×2 Mon–Fri 01:00–04:00
 * UTC", "Over 200k tokens: $4 in, $12 out". */
export function priceRules(price: Price): string[] {
  const out: string[] = [];
  for (const m of price.multipliers ?? []) {
    const parts = [`×${Number(m.factor.toFixed(2))}`];
    if (m.days?.length) parts.push(dayNames(m.days));
    if (m.hours?.length) parts.push(`${m.hours.map(([a, b]) => `${a}–${b}`).join(", ")} UTC`);
    if (m.from) parts.push(`from ${shortDate(m.from)}`);
    if (m.until) parts.push(`until ${shortDate(m.until)}`);
    out.push(parts.join(" "));
  }
  for (const t of price.tiers ?? []) {
    out.push(`Over ${formatTokens(t.above)} tokens: ${formatPrice(t.input)} in, ${formatPrice(t.output)} out`);
  }
  return out;
}

export type Prices = Record<string, Price>;

/** Where a price comes from: set by an administrator, the provider's own
 * model list, the built-in list, free because the provider runs locally or
 * because a signed-in plan pays for it, or unknown (free). */
export type PriceSource = "set" | "list" | "built-in" | "local" | "plan" | "none";

export interface PricedModel {
  model: string;
  price: Price | null;
  source: PriceSource;
  /** The built-in entry that matched (a name or a pattern). */
  match: string | null;
  /** With a price set: what the model costs without it. */
  fallback?: { price: Price | null; source: PriceSource; match: string | null };
}

export interface BuiltInPrice {
  name?: string;
  pattern?: string;
  input: number;
  output: number;
  cached: number;
  cacheWrite: number;
}

/** GET /api/ai/prices. */
export interface PriceListing {
  providers: Array<{
    id: string;
    name: string;
    kind: string;
    kindLabel: string;
    enabled: boolean;
    local: boolean;
    checkedAt: number | null;
    models: PricedModel[];
  }>;
  builtIn: { models: BuiltInPrice[]; patterns: BuiltInPrice[] };
  results?: Array<{ id: string; name: string; priced?: number; error?: string }>;
}

export interface Options {
  isAdmin: boolean;
  /** RAST AI's version (absent from older servers). */
  version?: string;
  /** The version whose news this account last saw. */
  whatsNewSeen?: string | null;
  configured: boolean;
  providers: PublicProvider[];
  topRecommendations?: TopRecommendation[];
  agents: PublicAgent[];
  allowance: Allowance;
  /** The largest file a message takes (absent from older servers). */
  fileLimit?: number;
  /** What the chat box offers after `/`. */
  commands?: CommandInfo[];
  /** What this account's new chats start with: the effort and permissions
   * it picked last, on any device (absent from older servers). */
  chatDefaults?: ChatDefaults;
}

export interface ChatDefaults {
  effort: string;
  allowedTools: string[];
}

export interface DeltaEvent {
  conversationId: string;
  parentId?: string | null;
  messageId: number;
  seq: number;
  text: string;
  reasoning: string;
}

export interface MessageEvent {
  conversationId: string;
  parentId?: string | null;
  message: Message;
  running: boolean;
  /** Deltas of the running reply already in `message`. */
  seq?: number;
}

/** A message as a live event carries it: a long one with only its blocks from `contentFrom` on. */
export type LiveMessage = Message & {
  /** The first block it carries (the page keeps those before)… */
  contentFrom?: number;
  /** …and how many blocks the message has in all. */
  contentLength?: number;
};

/**
 * The whole message a live event tells about: a long one comes with only its
 * blocks from `contentFrom` on, put after the blocks this page has. Null when
 * the page's copy is behind (the chat is read again).
 */
export function wholeMessage(known: Message | undefined, event: MessageEvent): Message | null {
  const { contentFrom, contentLength, ...message } = event.message as LiveMessage;
  if (typeof contentFrom !== "number") return event.message;
  if (!known || known.content.length < contentFrom) return null;
  const content = known.content.slice(0, contentFrom).concat(message.content);
  if (typeof contentLength === "number" && content.length !== contentLength) return null;
  return { ...message, content };
}

export interface ConversationEvent {
  conversation: Conversation;
  deleted?: boolean;
}

// ------------------------------------------------------------ admin shapes

export interface ProviderKind {
  id: string;
  label: string;
  defaultBaseUrl: string;
  needsKey: boolean;
  /** How the picker groups it: maker, plan, gateway, fast, local or custom. */
  group: string;
  /** Where to get a key ("" none). */
  keyUrl: string;
  about: string;
  /** Added only by signing in to a plan: no API key (group "plan"). */
  signsIn: boolean;
  /** How signing in to a plan works ("" for the API-key kinds). */
  signInFlow: SignInFlow;
  /** Plan kinds, browser flows: whose page asks to allow RAST ("OpenAI",
   * "Claude", "Google", …). */
  site: string;
  /** Plan kinds, browser flows: what the address to paste looks like. */
  callbackHint: string;
  /** Plan kinds: what using a plan outside its own app may cost ("" none). */
  risk: string;
}

/** How a plan is signed in to: a page to allow in a browser, with the
 * address it ends on pasted back, or a code entered on the provider's page
 * while this page waits. */
export type SignInFlow = "browser" | "device" | "";

/** POST /api/ai/providers/sign-in: a page to open, or a code to enter. */
export interface SignInStarted {
  flow: "browser" | "device";
  /** Ties the finish (or the polls) of this attempt to its pending sign-in. */
  state: string;
  /** Browser flow: the provider's page, and where it sends the browser. */
  url?: string;
  redirectUri?: string;
  callbackHint?: string;
  /** Device flow: what to enter on the provider's page, and how often to ask
   * whether it was entered (`interval`, seconds; `expiresIn`, seconds). */
  userCode?: string;
  verificationUri?: string;
  interval?: number;
  expiresIn?: number;
  /** What the plan calls itself, whose page it is, and any risk note. */
  label?: string;
  site?: string;
  risk?: string;
}

/** A sign-in that added (or signed in again to) a provider. */
export interface SignInDone {
  provider: AdminProvider;
  /** The models the plan lists that RAST can use (null: none could be read). */
  offered: string[] | null;
}

/** One poll of a device flow: still waiting, or done and stored. */
export type SignInPoll = { status: "waiting" } | ({ status: "done" } & SignInDone);

/** A plan's name as people know it ("plus" → "Plus"). */
export function planLabel(plan: string): string {
  const known: Record<string, string> = { plus: "Plus", pro: "Pro", team: "Team", business: "Business", enterprise: "Enterprise", edu: "Edu", free: "Free", go: "Go" };
  const p = plan.trim().toLowerCase();
  return known[p] ?? (p ? p[0]!.toUpperCase() + p.slice(1) : "");
}

/** The provider picker's groups, in order. */
export const KIND_GROUPS: Array<{ id: string; label: string }> = [
  { id: "maker", label: "Model makers" },
  { id: "plan", label: "Sign in with your plan" },
  { id: "gateway", label: "Gateways and subscriptions" },
  { id: "fast", label: "Fast open models" },
  { id: "local", label: "On your network" },
  { id: "custom", label: "Any other endpoint" },
];

/** Kinds matching a search, by group (empty groups left out). */
export function groupKinds(kinds: ProviderKind[], query: string): Array<{ id: string; label: string; kinds: ProviderKind[] }> {
  const q = query.trim().toLowerCase();
  const match = (k: ProviderKind) => !q || `${k.label} ${k.about} ${k.id}`.toLowerCase().includes(q);
  return KIND_GROUPS.map((g) => ({ ...g, kinds: kinds.filter((k) => k.group === g.id && match(k)) })).filter((g) => g.kinds.length);
}

/** Who signed in to a plan (never its tokens). */
export interface SignedIn {
  email: string;
  /** "plus", "pro", "team", … ("" unknown). */
  plan: string;
  expiresAt: number;
}

/** One limit window a provider reported for an account. */
export interface QuotaWindow {
  /** "5 hours", "Weekly", "Requests", "Tokens", … */
  name: string;
  /** Share used, 0–100. */
  usedPercent?: number;
  used?: number;
  limit?: number;
  /** When it starts again (ms). */
  resetsAt?: number;
  /** The models it covers (absent: every model of the account). */
  models?: string[];
}

export interface AccountQuota {
  windows?: QuotaWindow[];
  /** When an answer last reported them (ms; 0 never). */
  checkedAt?: number;
}

/** How a provider's accounts take turns. */
export interface Rotation {
  /** fill: the first that can answer; round: in turn. */
  mode: "fill" | "round";
  /** Requests in a row per account (round robin; each step of a reply is
   * a request). */
  sticky: number;
}

/** One account of a provider (the provider itself is the first). */
export interface ProviderAccount {
  id: string;
  /** Who signed in, or the key's name. */
  label: string;
  name: string;
  /** The provider's own row. */
  first: boolean;
  signedIn: SignedIn | null;
  hasKey: boolean;
  keyHint: string;
  /** Signed in or keyed. */
  ready: boolean;
  /** Set aside by an administrator. */
  paused: boolean;
  /** Reached a limit: skipped until then. */
  resting: { until: number; reason: string } | null;
  quota: AccountQuota;
  position: number;
}

/** What RAST counted for an account in a time window. */
export interface Counted {
  calls: number;
  tokens: number;
  /** When the oldest reply counted leaves the window (ms). */
  leavesAt?: number;
}

/** Tokens per 5 hours and per week: set in RAST, or counted when the provider last said "out". */
export interface KeptLimits {
  hours5?: number;
  week?: number;
  seenHours5?: number;
  seenWeek?: number;
}

export interface QuotaAccount extends ProviderAccount {
  counted: { hours5: Counted; day: Counted; week: Counted };
  /** Limits RAST keeps for the account (absent from older servers). */
  limits?: KeptLimits;
  /** What RAST counted per model (most used first). */
  models: Array<{ model: string; hours5: Counted; week: Counted }>;
  /** RAST can ask the provider for its limits now (ChatGPT's Codex plans). */
  canCheck: boolean;
  /** Why the last ask failed. */
  checkError?: string;
}

/** GET /api/ai/admin/quota */
export interface QuotaOverview {
  now: number;
  /** The turn order for all providers (and new ones). */
  rotation: Rotation;
  providers: Array<{
    id: string;
    name: string;
    kind: string;
    kindLabel: string;
    signsIn: boolean;
    enabled: boolean;
    rotation: Rotation;
    accounts: QuotaAccount[];
  }>;
}

export interface AdminProvider extends PublicProvider {
  prices: Prices;
  baseUrl: string;
  effectiveBaseUrl: string;
  hasKey: boolean;
  keyHint: string;
  /** Added by signing in with a plan: only its owner may chat with it. */
  signsIn: boolean;
  ownerId: number | null;
  signedIn: SignedIn | null;
  enabled: boolean;
  /** Its accounts, the provider first (a server before accounts sends none). */
  accounts?: ProviderAccount[];
  rotation?: Rotation;
  createdAt: number;
  updatedAt: number;
}

/** "in 3 h 12 min", "in 40 s" (ms from now). */
export function resetIn(ms: number): string {
  const secs = Math.max(1, Math.round(ms / 1000));
  if (secs < 60) return `in ${secs} s`;
  if (secs < 3600) return `in ${Math.ceil(secs / 60)} min`;
  if (secs < 86_400) {
    const hours = Math.floor(secs / 3600);
    const minutes = Math.floor((secs % 3600) / 60);
    return minutes ? `in ${hours} h ${minutes} min` : `in ${hours} h`;
  }
  const days = Math.floor(secs / 86_400);
  const hours = Math.floor((secs % 86_400) / 3600);
  return hours ? `in ${days} d ${hours} h` : `in ${days} d`;
}

/** An account's state in a few words, and its tone. */
export function accountState(account: ProviderAccount, now: number, signsIn: boolean): { label: string; tone: "ok" | "warn" | "off" } {
  if (account.paused) return { label: "Set aside", tone: "off" };
  if (!account.ready) return { label: signsIn ? "Sign in needed" : "Key needed", tone: "warn" };
  if (account.resting && account.resting.until > now) return { label: `Resting · back ${resetIn(account.resting.until - now)}`, tone: "warn" };
  return { label: "Ready", tone: "ok" };
}

export interface AdminAgent {
  id: string;
  name: string;
  description: string;
  systemPrompt: string;
  providerId: string | null;
  model: string;
  skills: string[];
  /** Tools it may use (null: all). */
  tools: string[] | null;
  temperature: number | null;
  maxOutputTokens: number | null;
  enabled: boolean;
  /** admin (Settings), ai (RAST AI in a chat) or builtin (Explorer, Worker). */
  madeBy?: MadeBy;
  /** The account RAST AI made it for. */
  createdBy?: number | null;
  createdAt: number;
  updatedAt: number;
}

export type MadeBy = "admin" | "ai" | "builtin";

export interface Skill {
  id: string;
  name: string;
  description: string;
  instructions: string;
  madeBy?: MadeBy;
  createdBy?: number | null;
  enabled?: boolean;
  /** RAST AI picks it by itself (its description is in every chat). */
  modelInvocable?: boolean;
  /** People start it with /name. */
  userInvocable?: boolean;
  createdAt: number;
  updatedAt: number;
}

/** Every account's agents and skills (GET /api/ai/library): who made each,
 * and whether this account may change it. */
export interface Library {
  agents: Array<AdminAgent & { maker: string; mine: boolean }>;
  skills: Array<Skill & { maker: string; mine: boolean }>;
  tools: Array<{ name: string; label: string }>;
}

/** "Built in", "RAST AI · Ana", "" (an administrator's). */
export function madeLabel(madeBy: MadeBy | undefined, maker: string): string {
  if (madeBy === "builtin") return "Built in";
  if (madeBy === "ai") return maker ? `RAST AI · ${maker}` : "RAST AI";
  return "";
}

export interface LimitRule {
  subject: string;
  providers: string[] | null;
  dailyTokens: number | null;
  weeklyTokens: number | null;
  monthlyTokens: number | null;
  /** Spending limits (USD). */
  dailyCost: number | null;
  weeklyCost: number | null;
  monthlyCost: number | null;
}

/** One account's use today, this week and this month (money in USD). */
export interface UsageRow {
  userId: number;
  today: number;
  week: number;
  month: number;
  costToday: number;
  costWeek: number;
  costMonth: number;
  /** The same tokens at API prices (also for signed-in plans). */
  estimateToday?: number;
  estimateWeek?: number;
  estimateMonth?: number;
  lastAt: number;
}

/** GET /api/ai/admin/usage[/{userId}]: use over some days. `cost` counts toward spending limits; `estimate` is
 * the same tokens at API prices (also for signed-in plans). */
export interface UsageDetail {
  user?: { id: number; username: string; displayName: string; isAdmin: boolean };
  allowance: Allowance;
  providers?: string[] | null;
  days: Array<{ date: string; input: number; output: number; tokens: number; cost: number; estimate?: number; calls: number }>;
  models: Array<{ providerId: string | null; provider: string | null; model: string; input: number; output: number; tokens: number; cost: number; estimate?: number; calls: number; lastAt: number }>;
  totals?: Record<"today" | "week" | "month", { tokens: number; estimate: number }>;
}

/** A chat's tokens and what its replies are worth at API prices. */
export function chatTotals(messages: Array<Pick<Message, "inputTokens" | "outputTokens" | "estimatedCost">>): { tokens: number; estimate: number } {
  let tokens = 0;
  let estimate = 0;
  for (const m of messages) {
    tokens += (m.inputTokens || 0) + (m.outputTokens || 0);
    estimate += m.estimatedCost || 0;
  }
  return { tokens, estimate };
}

export interface Overview {
  kinds: ProviderKind[];
  providers: AdminProvider[];
  topRecommendations?: TopRecommendation[];
  agents: AdminAgent[];
  skills: Skill[];
  limits: LimitRule[];
  users: Array<{ id: number; username: string; displayName: string; isAdmin: boolean; active: boolean }>;
  groups: Array<{ id: number; name: string }>;
  usage: UsageRow[];
  tools: Array<{ name: string; label: string }>;
  search: SearchSettings;
  /** Accounts that are not administrators may read the server (read-only). */
  serverAccess: boolean;
  /** The largest file a message takes. */
  fileLimit?: number;
  /** Finished replies suggest what to ask next. */
  suggestNext?: boolean;
  /** Whether Chrome is installed for the agents' browser. */
  browser?: { chrome: boolean };
  /** The turn order for all providers (and new ones). */
  rotation?: Rotation;
}

/** How much of a limit window is left (0–100), when it says. */
export function windowLeft(w: QuotaWindow): number | null {
  const used = w.usedPercent ?? (w.limit ? ((w.used ?? 0) * 100) / w.limit : null);
  return used === null ? null : Math.max(0, Math.min(100, 100 - used));
}

/** What [`countedBars`] reads of an account. */
export interface CountedAccount {
  counted: { hours5: Counted; week: Counted; day?: Counted };
  limits?: KeptLimits;
}

/** A bar of what RAST counted for an account in a window. */
export interface CountedBar {
  key: "hours5" | "week";
  name: string;
  used: number;
  /** The limit it is measured against (null: none known). */
  limit: number | null;
  /** Set in RAST, seen at the provider's last "out", or none. */
  source: "set" | "seen" | "none";
  /** Bar width, 0–100: what is left against a limit, else use beside the busiest account. */
  fill: number;
  /** Share left, 0–100 (null without a limit). */
  left: number | null;
  leavesAt?: number;
}

/**
 * Bars for an account whose provider reports no limits: the tokens RAST
 * counted in the last 5 hours and 7 days, against the limit set in RAST (or
 * the use seen when the provider said the account was out); without one,
 * beside the busiest of `peers` (its provider's accounts).
 */
export function countedBars(account: CountedAccount, peers: CountedAccount[]): CountedBar[] {
  const kept = account.limits ?? {};
  return (["hours5", "week"] as const).map((key) => {
    const counted = account.counted[key];
    const used = counted?.tokens ?? 0;
    const set = key === "hours5" ? kept.hours5 : kept.week;
    const seen = key === "hours5" ? kept.seenHours5 : kept.seenWeek;
    const limit = set || seen || null;
    const name = key === "hours5" ? "5 hours" : "7 days";
    const leavesAt = used > 0 ? counted?.leavesAt : undefined;
    const base = { key, name, used, limit, source: set ? "set" : seen ? "seen" : "none", ...(leavesAt ? { leavesAt } : {}) } as const;
    if (limit) {
      const left = Math.max(0, 100 - (used * 100) / limit);
      return { ...base, fill: left, left };
    }
    const top = Math.max(0, ...peers.map((p) => p.counted[key]?.tokens ?? 0));
    return { ...base, fill: top > 0 ? Math.min(100, (used * 100) / top) : 0, left: null };
  });
}

/** "2M", "500k", "1.5m", "1,000,000" as tokens; null when empty, NaN when unreadable. */
export function parseTokens(text: string): number | null {
  const t = text.trim().toLowerCase().replace(/[,_\s]/g, "");
  if (!t) return null;
  const m = /^(\d+(?:\.\d+)?)([kmb]?)$/.exec(t);
  if (!m) return Number.NaN;
  const scale = m[2] === "k" ? 1e3 : m[2] === "m" ? 1e6 : m[2] === "b" ? 1e9 : 1;
  const value = Math.round(Number(m[1]) * scale);
  return value >= 1 ? value : Number.NaN;
}

/** A bar's tone by what is left: plenty, getting low, nearly out. */
/** A quota row's colour, as 9router's tracker: green above 70% left,
 * yellow from 30%, red below. */
export function quotaTone(left: number | null): "good" | "mid" | "low" | "none" {
  if (left === null) return "none";
  return left > 70 ? "good" : left >= 30 ? "mid" : "low";
}

/** When a window starts again, counted down: "1h 11m", "2d 6h 11m", "<1m". */
export function countdown(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return "<1m";
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const mins = minutes % 60;
  if (days) return `${days}d ${hours}h ${mins}m`;
  if (hours) return `${hours}h ${mins}m`;
  return `${mins}m`;
}

/** When a window starts again, as a time: "Today, 2:24 AM", "Tomorrow,
 * 9:10 AM", "Dec 3, 9:10 AM". */
export function resetLabel(at: number, now: number): string {
  const date = new Date(at);
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  const day = 86_400_000;
  const time = date.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", hour12: true });
  if (at >= today.getTime() && at < today.getTime() + day) return `Today, ${time}`;
  if (at >= today.getTime() + day && at < today.getTime() + 2 * day) return `Tomorrow, ${time}`;
  return `${date.toLocaleDateString("en-US", { month: "short", day: "numeric" })}, ${time}`;
}

/** A window's figures for its row: the share left, and what was used
 * ("978 / 1,000" when the provider counts, "2% used" when it gives a share). */
export function quotaFigures(w: QuotaWindow): { left: number | null; used: string } {
  const left = windowLeft(w);
  if (w.limit !== undefined && w.limit > 0) {
    return { left, used: `${(w.used ?? 0).toLocaleString("en-US")} / ${w.limit.toLocaleString("en-US")}` };
  }
  return { left, used: left === null ? "" : `${Math.round((100 - left) * 10) / 10}% used` };
}

/** Whether the provider itself reported the account's limits lately (not
 * what RAST counted): within the last 15 minutes. */
export function liveQuota(account: { quota: AccountQuota }, now: number): boolean {
  return Boolean(account.quota.windows?.length && account.quota.checkedAt && now - account.quota.checkedAt < 15 * 60_000);
}

export function leftTone(left: number | null): "ok" | "mid" | "low" | "" {
  if (left === null) return "";
  return left >= 50 ? "ok" : left >= 20 ? "mid" : "low";
}

export interface SearchSettings {
  kind: "" | "brave" | "tavily" | "searxng";
  url: string;
  hasKey: boolean;
  keyHint: string;
  configured: boolean;
}

// ------------------------------------------------------------- pure logic

/** The visible text of a message (reasoning and tools left out). */
export function messageText(message: Pick<Message, "content">): string {
  return message.content
    .filter((block): block is WordsBlock => block.type === "text")
    .map((block) => block.text)
    .join("");
}

export function messageReasoning(message: Pick<Message, "content">): string {
  return message.content
    .filter((block): block is WordsBlock => block.type === "reasoning")
    .map((block) => block.text)
    .join("");
}

export function toolBlocks(message: Pick<Message, "content">): ToolBlock[] {
  return message.content.filter((block): block is ToolBlock => block.type === "tool");
}

/**
 * Add streamed text to a reply's current step (after its last tool block),
 * exactly as the server does (src/ai/mod.rs `apply_delta`): reasoning into
 * the step's reasoning block (made at the step's start), text into the
 * text block that ends it (or a new one).
 */
export function addToStep(blocks: ContentBlock[], text: string, reasoning: string): void {
  let start = 0;
  for (let i = blocks.length - 1; i >= 0; i--) {
    if (blocks[i]?.type === "tool") {
      start = i + 1;
      break;
    }
  }
  if (reasoning) {
    const at = blocks.slice(start).findIndex((b) => b.type === "reasoning");
    if (at >= 0) (blocks[start + at] as WordsBlock).text += reasoning;
    else blocks.splice(start, 0, { type: "reasoning", text: reasoning });
  }
  if (text) {
    const last = blocks[blocks.length - 1];
    if (blocks.length > start && last?.type === "text") last.text += text;
    else blocks.push({ type: "text", text });
  }
}

/**
 * Apply a streamed delta to a conversation's messages. Returns `stale` when
 * deltas were missed (the page should load the conversation again), `ignored`
 * when the delta is one the page already has, `applied` otherwise.
 */
export function applyDelta(
  detail: Pick<ConversationDetail, "messages" | "seq">,
  delta: DeltaEvent,
): "applied" | "ignored" | "stale" {
  const message = detail.messages.find((m) => m.id === delta.messageId);
  if (!message || message.status !== "streaming") return message ? "ignored" : "stale";
  if (delta.seq <= detail.seq) return "ignored";
  if (delta.seq !== detail.seq + 1) return "stale";
  addToStep(message.content, delta.text, delta.reasoning);
  detail.seq = delta.seq;
  return "applied";
}

/** Tools by name: label and the argument a card shows. */
export const TOOL_INFO: Record<string, { label: string; doing: string; arg: string; icon: string }> = {
  list_files: { label: "List a folder", doing: "Listing", arg: "path", icon: "folder" },
  read_file: { label: "Read a file", doing: "Reading", arg: "path", icon: "file" },
  search_files: { label: "Find files", doing: "Finding", arg: "query", icon: "search" },
  search_documents: { label: "Search documents", doing: "Searching documents", arg: "query", icon: "search" },
  write_file: { label: "Write a file", doing: "Writing", arg: "path", icon: "edit" },
  create_folder: { label: "Create a folder", doing: "Creating", arg: "path", icon: "folder" },
  list_server_files: { label: "List a server folder", doing: "Listing", arg: "path", icon: "monitor" },
  read_server_file: { label: "Read a server file", doing: "Reading", arg: "path", icon: "monitor" },
  run_command: { label: "Run a command", doing: "Running", arg: "command", icon: "terminal" },
  start_background: { label: "Background process", doing: "Starting in background", arg: "command", icon: "terminal" },
  job_list: { label: "Background processes", doing: "Checking jobs", arg: "", icon: "activity" },
  job_output: { label: "Background output", doing: "Reading job", arg: "job_id", icon: "terminal" },
  job_kill: { label: "Stop background process", doing: "Stopping job", arg: "job_id", icon: "close" },
  spawn_agent: { label: "Spawn subagent", doing: "Launching agent", arg: "name", icon: "sparkle" },
  list_agents: { label: "Subagents", doing: "Checking agents", arg: "", icon: "layers" },
  wait_agents: { label: "Wait for subagents", doing: "Waiting for agents", arg: "mode", icon: "activity" },
  message_agent: { label: "Message subagent", doing: "Messaging agent", arg: "id", icon: "compose" },
  stop_agent: { label: "Stop subagent", doing: "Stopping agent", arg: "id", icon: "close" },
  web_search: { label: "Search the web", doing: "Searching", arg: "query", icon: "network" },
  fetch_url: { label: "Open a web page", doing: "Opening", arg: "url", icon: "external" },
  browser: { label: "Use the browser", doing: "Browsing", arg: "action", icon: "browser" },
  artifact: { label: "Artifact", doing: "Writing", arg: "title", icon: "compose" },
  open_app: { label: "Open an app", doing: "Opening", arg: "app", icon: "apps" },
  use_app: { label: "Work in an app", doing: "Working in", arg: "app", icon: "apps" },
  ask: { label: "Questions for you", doing: "Asking", arg: "questions", icon: "info" },
  memory: { label: "Remember", doing: "Remembering", arg: "content", icon: "memory" },
  search_chats: { label: "Search earlier chats", doing: "Searching chats", arg: "query", icon: "search" },
  read_chat: { label: "Read an earlier chat", doing: "Reading a chat", arg: "", icon: "list" },
  github: { label: "Read GitHub", doing: "Reading GitHub", arg: "path", icon: "github" },
  github_change: { label: "Change on GitHub", doing: "Changing GitHub", arg: "path", icon: "github" },
  github_clone: { label: "Copy a repository", doing: "Copying a repository", arg: "repo", icon: "github" },
  github_commit: { label: "Commit to GitHub", doing: "Committing", arg: "message", icon: "github" },
  skill: { label: "Use a skill", doing: "Reading a skill", arg: "name", icon: "layers" },
  manage_skill: { label: "Save a skill", doing: "Saving a skill", arg: "name", icon: "layers" },
  manage_agent: { label: "Save an agent", doing: "Saving an agent", arg: "name", icon: "sparkle" },
};

/** Tools that never ask first and are never allowed one by one: the
 * person's questions, and their own memory and chats. */
const OWN_TOOLS = new Set(["ask", "memory", "search_chats", "read_chat", "skill"]);

/** One memory (GET /api/ai/memory). */
export interface MemoryItem {
  id: number;
  kind: "about" | "note";
  content: string;
  conversationId: string | null;
  conversationTitle: string | null;
  createdAt: number;
  updatedAt: number;
}

/** What the agent remembers about the account, and its choices. */
/** Who an account is on GitHub (GET /api/ai/github). */
export interface GithubConnection {
  login: string;
  name: string;
  email: string;
  avatarUrl: string;
  scopes: string;
  connectedAt: number;
}

export interface GithubView {
  /** An administrator entered the OAuth App's Client ID. */
  configured: boolean;
  /** Administrators only. */
  clientId: string | null;
  scopes: string;
  connection: GithubConnection | null;
  /** The account's commands get the sign-in too (git, gh). */
  commands: boolean;
}

/** A GitHub sign-in waiting for its code (POST /api/ai/github/connect). */
export interface GithubStarted {
  state: string;
  userCode: string;
  verificationUri: string;
  interval: number;
  expiresIn: number;
}

export interface MemoryView {
  remember: boolean;
  searchChats: boolean;
  usedChars: number;
  maxChars: number;
  maxItemChars: number;
  items: MemoryItem[];
}

/** One control method of a `use_app` call and its parameters. */
export interface AppStep {
  method: string;
  params: Record<string, unknown>;
}

function appStep(raw: unknown): AppStep | null {
  if (!raw || typeof raw !== "object") return null;
  const { method, params } = raw as Record<string, unknown>;
  if (typeof method !== "string" || !method) return null;
  return { method, params: params && typeof params === "object" && !Array.isArray(params) ? (params as Record<string, unknown>) : {} };
}

/**
 * What a `use_app` call asks of an app's window: its control methods, one
 * (`method`, `params`) or a series (`calls`, run in order, `batch`).
 */
export function useAppCall(block: Pick<ToolBlock, "name" | "input">): { app: string; steps: AppStep[]; batch: boolean } | null {
  if (block.name !== "use_app" || !block.input || typeof block.input !== "object") return null;
  const { app, calls } = block.input;
  if (typeof app !== "string" || !app) return null;
  if (Array.isArray(calls)) {
    const steps = calls.map(appStep);
    if (!steps.length || steps.some((step) => !step)) return null;
    return { app, steps: steps as AppStep[], batch: true };
  }
  const step = appStep(block.input);
  return step ? { app, steps: [step], batch: false } : null;
}

/** A control method as a card names it: a command it runs by its id. */
export function appStepName(step: AppStep): string {
  return step.method === "engine.execute" && typeof step.params.command === "string" && step.params.command ? step.params.command : step.method;
}

/** What an `open_app` call opens: the app and its parameters (`{ path, line }`). */
export function openAppTarget(block: Pick<ToolBlock, "name" | "input">): { app: string; params: { path?: string; line?: number } } | null {
  if (block.name !== "open_app" || !block.input || typeof block.input !== "object") return null;
  const { app, path, line } = block.input;
  if (typeof app !== "string" || !app) return null;
  return {
    app,
    params: {
      ...(typeof path === "string" && path ? { path } : {}),
      ...(typeof line === "number" && Number.isInteger(line) && line > 0 ? { line } : {}),
    },
  };
}

// ------------------------------------------------------------- artifacts

export type ArtifactKind = "html" | "svg" | "markdown" | "code";

/** One version of an artifact the model showed (the `artifact` tool). */
export interface ArtifactVersion {
  callId: string;
  /** The same across versions (the call's id, as a slug). */
  key: string;
  title: string;
  kind: ArtifactKind;
  language: string;
  content: string;
  /** 1 for the first version of `key` in the chat. */
  version: number;
}

export const ARTIFACT_KINDS: Record<ArtifactKind, { label: string; icon: string }> = {
  html: { label: "Web page", icon: "browser" },
  svg: { label: "Picture", icon: "image" },
  markdown: { label: "Document", icon: "file" },
  code: { label: "Code", icon: "terminal" },
};

/** Lowercase letters, digits and dashes (as src/ai/tools.rs `slug`). */
export function artifactSlug(text: string): string {
  let out = "";
  for (const c of text.toLowerCase()) {
    if (/^[a-z0-9]$/.test(c)) out += c;
    else if (out && !out.endsWith("-")) out += "-";
    if (out.length >= 64) break;
  }
  out = out.replace(/-+$/, "");
  return out || "artifact";
}

/** The artifact a tool block shows, once it is done (else null). */
export function artifactOf(block: ContentBlock): Omit<ArtifactVersion, "version"> | null {
  if (block.type !== "tool" || block.name !== "artifact" || block.status !== "done") return null;
  const input = typeof block.input === "object" && block.input ? block.input : {};
  const text = (key: string) => (typeof input[key] === "string" ? (input[key] as string) : "");
  const kind = text("kind").trim().toLowerCase();
  if (!(kind in ARTIFACT_KINDS) || !text("content")) return null;
  const title = text("title").trim().slice(0, 120) || "Untitled";
  return {
    callId: block.id,
    key: artifactSlug(text("id").trim() || title),
    title,
    kind: kind as ArtifactKind,
    language: text("language").trim(),
    content: text("content"),
  };
}

/** Every artifact of a chat, oldest first, numbered per key. */
export function chatArtifacts(messages: readonly Message[]): ArtifactVersion[] {
  const counts = new Map<string, number>();
  const out: ArtifactVersion[] = [];
  for (const message of messages) {
    for (const block of message.content ?? []) {
      const artifact = artifactOf(block);
      if (!artifact) continue;
      const version = (counts.get(artifact.key) ?? 0) + 1;
      counts.set(artifact.key, version);
      out.push({ ...artifact, version });
    }
  }
  return out;
}

const CODE_EXTENSIONS: Record<string, string> = {
  javascript: "js", js: "js", typescript: "ts", ts: "ts", tsx: "tsx", jsx: "jsx", python: "py", py: "py",
  rust: "rs", go: "go", java: "java", kotlin: "kt", swift: "swift", c: "c", cpp: "cpp", "c++": "cpp",
  csharp: "cs", "c#": "cs", ruby: "rb", php: "php", bash: "sh", shell: "sh", sh: "sh", zsh: "sh",
  powershell: "ps1", sql: "sql", json: "json", yaml: "yaml", yml: "yaml", toml: "toml", css: "css",
  html: "html", xml: "xml", lua: "lua", dart: "dart", r: "r", scala: "scala", dockerfile: "Dockerfile",
};

/** The file name a download of the artifact gets. */
export function artifactFileName(artifact: Pick<ArtifactVersion, "title" | "kind" | "language">): string {
  const base = artifactSlug(artifact.title);
  if (artifact.kind === "html") return `${base}.html`;
  if (artifact.kind === "svg") return `${base}.svg`;
  if (artifact.kind === "markdown") return `${base}.md`;
  const ext = CODE_EXTENSIONS[artifact.language.toLowerCase()] ?? "txt";
  return ext === "Dockerfile" ? "Dockerfile" : `${base}.${ext}`;
}

export function artifactMime(kind: ArtifactKind): string {
  return kind === "html" ? "text/html" : kind === "svg" ? "image/svg+xml" : kind === "markdown" ? "text/markdown" : "text/plain";
}

/** A browser step in a few words: "open https://…", "click [12]". */
export function browserStep(input: Record<string, unknown>): string {
  const text = (key: string) => (typeof input[key] === "string" ? (input[key] as string) : "");
  const ref = typeof input.ref === "number" || typeof input.ref === "string" ? `[${String(input.ref).replace(/[[\]]/g, "")}]` : "";
  switch (input.action) {
    case "open":
      return `open ${text("url")}`;
    case "click":
      return `click ${ref}`;
    case "type":
      return `type "${text("text")}" into ${ref}${input.submit === true ? " + Enter" : ""}`;
    case "scroll":
      return `scroll ${text("direction") || "down"}`;
    default:
      return text("action");
  }
}

/** The argument a tool card shows (its path, command, query or address). */
export function toolArgument(block: Pick<ToolBlock, "name" | "input">, appName: (id: string) => string = (id) => id): string {
  const key = TOOL_INFO[block.name]?.arg ?? "path";
  if (typeof block.input === "string") return block.input;
  const opens = openAppTarget(block);
  if (opens) {
    const { path, line } = opens.params;
    return path ? `${appName(opens.app)} · ${path}${line ? `:${line}` : ""}` : appName(opens.app);
  }
  const uses = useAppCall(block);
  if (uses) {
    const [step] = uses.steps;
    const first = step ? appStepName(step) : "";
    const more = uses.steps.length - 1;
    return `${appName(uses.app)} · ${first}${more ? ` and ${more} more` : ""}`;
  }
  if (block.name === "browser" && block.input) return browserStep(block.input);
  if ((block.name === "github" || block.name === "github_change") && block.input) {
    const input = block.input as { method?: unknown; path?: unknown; graphql?: unknown };
    if (typeof input.graphql === "string") return `GraphQL ${input.graphql.replace(/\s+/g, " ").trim()}`;
    const method = block.name === "github_change" && typeof input.method === "string" ? `${input.method} ` : "";
    return `${method}${typeof input.path === "string" ? input.path : ""}`;
  }
  if (block.name === "github_commit" && block.input) {
    const input = block.input as { repo?: unknown; branch?: unknown; message?: unknown };
    return [input.repo, input.branch, input.message].filter((x): x is string => typeof x === "string").join(" · ");
  }
  const value = block.input?.[key];
  return typeof value === "string" ? value : JSON.stringify(block.input ?? {});
}

/** How hard the model thinks; "" leaves it to the provider. */
export type Effort = "" | "low" | "medium" | "high" | "max";

export const EFFORTS: ReadonlyArray<{ id: Effort; label: string; hint: string }> = [
  { id: "", label: "Auto", hint: "The model's own default" },
  { id: "low", label: "Low", hint: "Quick answers, fewer tokens" },
  { id: "medium", label: "Medium", hint: "A balance of speed and depth" },
  { id: "high", label: "High", hint: "Thinks longer on hard tasks" },
  { id: "max", label: "Max", hint: "Thinks the longest; models without it use High" },
];

export function effortLabel(effort: string | undefined): string {
  return EFFORTS.find((e) => e.id === (effort ?? ""))?.label ?? "Auto";
}

/** What may run without asking: presets of tools. */
export interface PermissionMode {
  id: "ask" | "read" | "edit" | "act" | "all";
  label: string;
  short: string;
  hint: string;
  tools: readonly string[];
}

export const READ_TOOLS = ["list_files", "read_file", "search_files", "list_server_files", "read_server_file"] as const;
export const EDIT_TOOLS = [...READ_TOOLS, "write_file", "create_folder"] as const;

export const PERMISSION_MODES: readonly PermissionMode[] = [
  { id: "ask", label: "Ask every time", short: "Asks first", hint: "Every step on your files or the web waits for you", tools: [] },
  { id: "read", label: "Allow reading files", short: "Reads freely", hint: "Lists, reads and searches your files and the server's without asking", tools: READ_TOOLS },
  { id: "edit", label: "Allow file changes", short: "Edits freely", hint: "Also writes files and makes folders without asking", tools: EDIT_TOOLS },
  { id: "act", label: "Allow files, the web and apps", short: "Acts freely", hint: "Also searches the web, uses the browser and works in apps without asking", tools: [...EDIT_TOOLS, "web_search", "fetch_url", "browser", "use_app"] },
  { id: "all", label: "Allow everything", short: "Runs freely", hint: "Also runs commands, background processes and subagents' steps without asking", tools: [...EDIT_TOOLS, "web_search", "fetch_url", "browser", "use_app", "run_command"] },
];

/** The preset a chat's allowed tools match, or null (allowed one by one). */
export function permissionMode(allowed: readonly string[]): PermissionMode | null {
  const have = new Set(allowed);
  return PERMISSION_MODES.find((mode) => mode.tools.length === have.size && mode.tools.every((t) => have.has(t))) ?? null;
}

/** Whether "Allow for this chat" is offered: for every tool. */
export function maySkipAsking(name: string): boolean {
  return name in TOOL_INFO && !OWN_TOOLS.has(name);
}

/** The lines of background news RAST AI went on with by itself (a message
 * RAST wrote for it, not the person), or null for any other message. */
export function noticeLines(message: Pick<Message, "role" | "content">): string[] | null {
  if (message.role !== "user") return null;
  const first = message.content[0] as { type?: string; text?: unknown; notice?: unknown } | undefined;
  if (!first || first.notice !== true || typeof first.text !== "string") return null;
  return first.text
    .replace(/<\/?background-update>/g, "")
    .split("\n")
    .map((line) => line.replace(/^- /, "").trim())
    .filter(Boolean);
}

/** What a saved skill or agent card offers: its kind and id, from the
 * call's output (null once it was deleted, or if it failed). */
export function savedItem(block: Pick<ToolBlock, "name" | "status" | "output">): { kind: "skill" | "agent"; id: string; name: string } | null {
  if ((block.name !== "manage_skill" && block.name !== "manage_agent") || block.status !== "done" || !block.output) return null;
  try {
    const parsed = JSON.parse(block.output) as { saved?: string; kind?: string; id?: string; name?: string };
    if (!parsed.saved || !parsed.id || (parsed.kind !== "skill" && parsed.kind !== "agent")) return null;
    return { kind: parsed.kind, id: parsed.id, name: parsed.name ?? "" };
  } catch {
    return null;
  }
}

/** The suggestions under a reply. */
export function nextPrompts(message: Pick<Message, "content">): string[] {
  const block = message.content.find((b): b is NextBlock => b.type === "next");
  return block && Array.isArray(block.items) ? block.items.filter((item) => typeof item === "string" && item.trim()).slice(0, 3) : [];
}

export interface WrittenFilesSummary {
  /** The single main/recommended file to highlight once the reply finishes. */
  main: string;
  /** Any remaining written files, in their original write order. */
  rest: string[];
}

const DELIVERABLE_DOC_EXTS = new Set(["pdf", "docx", "docm", "dotx", "doc", "odt", "rtf", "xlsx", "xlsm", "xls", "ods", "pptx", "pptm", "ppt", "odp"]);
const DELIVERABLE_MEDIA_EXTS = new Set(["png", "jpg", "jpeg", "gif", "webp", "avif", "bmp", "svg", "mp4", "m4v", "webm", "mov"]);
const CONFIG_NAMES = new Set([
  "cargo.toml",
  "package.json",
  "tsconfig.json",
  "jsconfig.json",
  "pyproject.toml",
  "setup.py",
  "setup.cfg",
  "go.mod",
  "go.sum",
  "makefile",
  "cmakelists.txt",
  "dockerfile",
  "docker-compose.yml",
  "docker-compose.yaml",
  "compose.yml",
  "compose.yaml",
]);
const CONFIG_EXTS = new Set(["toml", "yaml", "yml", "ini", "cfg", "conf", "properties", "env", "lock"]);
const LOCK_OR_AUX_NAMES = new Set([
  "package-lock.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "cargo.lock",
  "bun.lockb",
  "bun.lock",
  ".gitignore",
  ".dockerignore",
  ".editorconfig",
]);
const ENTRY_STEMS = new Set(["main", "index", "app", "server", "cli", "entry", "program"]);
const LIB_STEMS = new Set(["lib", "mod", "init", "__init__"]);

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function closingTextOf(blocks: readonly ContentBlock[]): string {
  let lastWrite = -1;
  for (let i = blocks.length - 1; i >= 0; i--) {
    const b = blocks[i];
    if (b?.type === "tool" && b.name === "write_file" && b.status === "done") {
      lastWrite = i;
      break;
    }
  }
  const trailing = blocks
    .slice(lastWrite + 1)
    .filter((b): b is WordsBlock => b.type === "text")
    .map((b) => b.text)
    .join("\n")
    .trim();
  if (trailing) return trailing;
  for (let i = blocks.length - 1; i >= 0; i--) {
    const b = blocks[i];
    if (b?.type === "text" && b.text.trim()) return b.text;
  }
  return "";
}

function findMention(text: string, needle: string, allowLeadingSlash: boolean): number {
  if (!text || !needle) return -1;
  const before = allowLeadingSlash ? "(?<![\\w.-])" : "(?<![\\w./-])";
  const re = new RegExp(`${before}${escapeRegExp(needle)}(?![\\w/-]|\\.\\w)`, "i");
  const match = re.exec(text);
  return match ? match.index : -1;
}

/**
 * Pick the single main/recommended file from the files a finished reply wrote,
 * leaving any others for a collapsed toggle. Returns null while the reply is
 * still streaming or waiting for approval, or when nothing was written.
 */
export function pickWrittenFiles(
  message: Pick<Message, "status" | "content">,
  paths: readonly string[],
): WrittenFilesSummary | null {
  if (message.status === "streaming" || message.status === "waiting" || !paths.length) return null;
  if (paths.length === 1) return { main: paths[0]!, rest: [] };

  const closing = closingTextOf(message.content);
  const nameCounts = new Map<string, number>();
  const depths = paths.map((p) => p.split("/").filter(Boolean).length);
  const minDepth = Math.min(...depths);

  for (const p of paths) {
    const name = p.slice(p.lastIndexOf("/") + 1).toLowerCase();
    nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
  }

  let bestIndex = 0;
  let bestScore = -Infinity;
  let bestMentionAt = Infinity;

  for (let i = 0; i < paths.length; i++) {
    const path = paths[i]!;
    const segs = path.split("/").filter(Boolean);
    const name = (segs[segs.length - 1] ?? path).toLowerCase();
    const dot = name.lastIndexOf(".");
    const ext = dot > 0 ? name.slice(dot + 1) : "";
    const stem = dot > 0 ? name.slice(0, dot) : name;
    const lowerPath = path.toLowerCase();

    let score = 0;
    let mentionAt = Infinity;

    // 1. References in the closing summary (strongest recommendation signal).
    if (closing) {
      const linkAt = closing.indexOf(`](${path})`);
      if (linkAt >= 0) {
        score += 150;
        mentionAt = Math.min(mentionAt, linkAt);
      } else {
        const fullAt = findMention(closing, path, false);
        const relPath = path.startsWith("/") ? path.slice(1) : path;
        const relAt = fullAt >= 0 ? fullAt : findMention(closing, relPath, false);
        if (relAt >= 0) {
          score += 120;
          mentionAt = Math.min(mentionAt, relAt);
        } else {
          // Match relative sub-paths (e.g. "crates/server/src/main.rs" or "templates/remote.html").
          let suffixAt = -1;
          for (let start = 1; start < segs.length - 1; start++) {
            const sub = segs.slice(start).join("/");
            const at = findMention(closing, sub, true);
            if (at >= 0) {
              suffixAt = at;
              break;
            }
          }
          if (suffixAt >= 0) {
            score += 95;
            mentionAt = Math.min(mentionAt, suffixAt);
          } else {
            const baseAt = findMention(closing, name, true);
            if (baseAt >= 0) {
              score += (nameCounts.get(name) ?? 1) === 1 ? 60 : 20;
              mentionAt = Math.min(mentionAt, baseAt);
            }
          }
        }
      }
    }

    // 2. File role: deliverables, README/entry points, vs config/tests/aux.
    const isTest =
      /(^|\/)(tests?|__tests__|specs?)\//.test(lowerPath) ||
      /\.(test|spec)\.[^.]+$/.test(name) ||
      /(^|_)test\.[^.]+$/.test(name) ||
      /^test_/.test(name);
    const isAux = LOCK_OR_AUX_NAMES.has(name) || name.startsWith(".") || name.endsWith(".d.ts") || name.endsWith(".map");

    if (isAux) {
      score -= 50;
    } else if (isTest) {
      score -= 35;
    } else if (DELIVERABLE_DOC_EXTS.has(ext)) {
      score += 70;
    } else if (name === "readme.md" || name === "readme.txt" || name === "readme") {
      score += 65;
    } else if (name === "index.html" || name === "index.htm") {
      score += 65;
    } else if (DELIVERABLE_MEDIA_EXTS.has(ext)) {
      score += 55;
    } else if (ext === "html" || ext === "htm") {
      score += 45;
    } else if ((ext === "md" || ext === "markdown" || ext === "mdx") && stem !== "changelog" && stem !== "license") {
      score += 40;
    } else if (ext === "csv" || ext === "tsv") {
      score += 35;
    } else if (CONFIG_NAMES.has(name) || CONFIG_EXTS.has(ext)) {
      score -= 15;
    } else if (ENTRY_STEMS.has(stem)) {
      score += 35;
    } else if (LIB_STEMS.has(stem)) {
      score += 15;
    }

    // 3. Prefer shallower files over deeply nested helpers.
    score -= Math.min((depths[i]! - minDepth) * 8, 32);

    const better =
      score > bestScore ||
      (score === bestScore &&
        (mentionAt !== bestMentionAt ? mentionAt < bestMentionAt : i > bestIndex));

    if (better) {
      bestScore = score;
      bestMentionAt = mentionAt;
      bestIndex = i;
    }
  }

  const main = paths[bestIndex]!;
  return { main, rest: paths.filter((_, index) => index !== bestIndex) };
}

/** Insert or replace a message, keeping id order. */
export function upsertMessage(messages: Message[], message: Message): void {
  const index = messages.findIndex((m) => m.id === message.id);
  if (index >= 0) {
    messages[index] = message;
    return;
  }
  const after = messages.findIndex((m) => m.id > message.id);
  if (after < 0) messages.push(message);
  else messages.splice(after, 0, message);
}

/** How long something took or has been going: "4s", "1m 05s", "1h 02m". */
export function formatElapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${String(seconds % 60).padStart(2, "0")}s`;
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
}

/**
 * What a reply that is still being written is doing, for the line under it
 * ("Thinking", "Writing", …), or null while something else shows it (a
 * tool card that runs, thinking that streams).
 */
export function replyActivity(message: Pick<Message, "status" | "content">): string | null {
  if (message.status !== "streaming") return null;
  const tail = message.content[message.content.length - 1];
  if (!tail) return "Thinking";
  if (tail.type === "reasoning") return tail.text ? null : "Thinking";
  if (tail.type === "text") return tail.text ? "Writing" : "Thinking";
  if (tail.type === "tool") return tail.status === "running" || tail.status === "allowed" ? null : "Reading the results";
  return "Working";
}

export function formatTokens(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(value >= 10_000_000 ? 0 : 1)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(value >= 10_000 ? 0 : 1)}k`;
  return String(value);
}

/** A price per million tokens: "$3", "$0.30", "$0.625", "$0.0028". */
export function formatPrice(value: number): string {
  if (value === 0) return "$0";
  const text = String(Number(value.toPrecision(4)));
  return "$" + (/\.\d$/.test(text) ? text + "0" : text);
}

/** "$1.23", "$0.0042", "$0". */
export function formatUsd(value: number): string {
  if (value === 0) return "$0";
  if (value >= 100) return "$" + Math.round(value).toLocaleString("en-US");
  if (value >= 0.01) return "$" + value.toFixed(2);
  return "$" + String(Number(value.toPrecision(2)));
}

/** Every limit the account has, each with what was used of it. */
export function allowanceLimits(a: Allowance): Array<{ text: string; share: number }> {
  const out: Array<{ text: string; share: number }> = [];
  const add = (used: number, limit: number | null | undefined, kind: "tokens" | "money", when: string) => {
    if (limit === null || limit === undefined) return;
    const text =
      kind === "tokens"
        ? `${formatTokens(used)} of ${formatTokens(limit)} tokens ${when}`
        : `${formatUsd(used)} of ${formatUsd(limit)} spent ${when}`;
    out.push({ text, share: limit > 0 ? used / limit : 1 });
  };
  add(a.usedToday, a.dailyTokens, "tokens", "today");
  add(a.costToday ?? 0, a.dailyCost, "money", "today");
  add(a.usedWeek ?? 0, a.weeklyTokens, "tokens", "this week");
  add(a.costWeek ?? 0, a.weeklyCost, "money", "this week");
  add(a.usedMonth, a.monthlyTokens, "tokens", "this month");
  add(a.costMonth ?? 0, a.monthlyCost, "money", "this month");
  return out;
}

/** The tightest limit as "12k of 50k tokens today", or null when unlimited. */
export function allowanceText(allowance: Allowance): string | null {
  const limits = allowanceLimits(allowance);
  if (!limits.length) return null;
  return limits.reduce((a, b) => (b.share > a.share ? b : a)).text;
}

/** Share of the tightest allowance used (0–1), or null when unlimited. */
export function allowanceUsed(allowance: Allowance): number | null {
  const limits = allowanceLimits(allowance);
  return limits.length ? Math.min(1, Math.max(...limits.map((l) => l.share))) : null;
}

/** Group conversations by when they were last used. */
/**
 * Chats by when they were last used, newest first: Pinned on top, then
 * Today, Yesterday, Previous 7 days, Previous 30 days, then each earlier
 * month of this year ("October"), then each earlier year ("2025"). Local
 * time.
 */
export function groupByDay(items: Conversation[], now = Date.now()): Array<{ label: string; items: Conversation[] }> {
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  const today = start.getTime();
  const day = (n: number) => {
    const d = new Date(today);
    d.setDate(d.getDate() - n);
    return d.getTime();
  };
  const [yesterday, week, month] = [day(1), day(7), day(30)];
  const year = start.getFullYear();
  const monthName = new Intl.DateTimeFormat("en-US", { month: "long" });
  const label = (at: number): string => {
    if (at >= today) return "Today";
    if (at >= yesterday) return "Yesterday";
    if (at >= week) return "Previous 7 days";
    if (at >= month) return "Previous 30 days";
    const when = new Date(at);
    return when.getFullYear() === year ? monthName.format(when) : String(when.getFullYear());
  };
  const groups: Array<{ label: string; items: Conversation[]; newest: number }> = [];
  for (const item of items) {
    const name = item.pinnedAt ? "Pinned" : label(item.updatedAt);
    let group = groups.find((g) => g.label === name);
    if (!group) {
      group = { label: name, items: [], newest: item.updatedAt };
      groups.push(group);
    }
    group.items.push(item);
    group.newest = Math.max(group.newest, item.updatedAt);
  }
  const pinned = (g: { label: string }) => (g.label === "Pinned" ? 1 : 0);
  return groups
    .sort((a, b) => pinned(b) - pinned(a) || b.newest - a.newest)
    .map(({ label, items }) => ({ label, items: [...items].sort((a, b) => b.updatedAt - a.updatedAt) }));
}

// ------------------------------------------------- the bar under the box

/** GET /api/ai/quota: the limits of the providers this account may use. */
export interface ChatQuota {
  now: number;
  providers: ChatQuotaProvider[];
}

export interface ChatQuotaProvider {
  id: string;
  name: string;
  kind: string;
  kindLabel: string;
  signsIn: boolean;
  accounts: ChatQuotaAccount[];
}

export interface ChatQuotaAccount extends CountedAccount {
  id: string;
  /** Who signed in or the key's name ("" when it is not this account's to see). */
  label: string;
  /** "plus", "pro", … ("" unknown or a key). */
  plan: string;
  first: boolean;
  ready: boolean;
  resting: { until: number; reason: string } | null;
  quota: AccountQuota;
}

/** One limit as the bar shows it. */
export interface UsageBar {
  name: string;
  /** Share used, 0–100. */
  used: number;
  /** When it starts again (ms). */
  resetsAt?: number;
  /** The models it covers (absent: every model). */
  models?: string[];
}

/**
 * An account's limits: the windows its provider reported (5 hours, weekly,
 * …), else what RAST counted against the limits it keeps (set in Quota, or
 * seen when the provider last said the account was out).
 */
export function usageBars(account: ChatQuotaAccount, now: number, model = ""): UsageBar[] {
  const reported: Array<UsageBar & { rank: number }> = [];
  for (const w of account.quota.windows ?? []) {
    const left = windowLeft(w);
    if (left === null) continue;
    const resetsAt = w.resetsAt && w.resetsAt > now ? w.resetsAt : undefined;
    // A window of the chat's model first, then those of every model, then the other models'.
    const rank = !w.models?.length ? 1 : model && w.models.includes(model) ? 0 : 2;
    reported.push({ name: windowName(w.name), used: Math.round(100 - left), ...(resetsAt ? { resetsAt } : {}), ...(w.models?.length ? { models: w.models } : {}), rank });
  }
  if (reported.length) {
    // The order the provider gave, within each rank.
    const ranked = reported.map((bar, i) => ({ bar, i })).sort((a, b) => a.bar.rank - b.bar.rank || a.i - b.i);
    return ranked.slice(0, 6).map(({ bar: { rank: _rank, ...bar } }) => bar);
  }
  return countedBars(account, [account])
    .filter((bar) => bar.left !== null)
    .map((bar) => ({
      name: bar.key === "hours5" ? "5-hour window" : "7 days",
      used: Math.round(100 - (bar.left ?? 100)),
      ...(bar.leavesAt && bar.leavesAt > now ? { resetsAt: bar.leavesAt } : {}),
    }));
}

function windowName(name: string): string {
  const lower = name.trim().toLowerCase();
  if (lower === "5 hours" || lower === "5h" || lower === "5-hour") return "5-hour window";
  if (lower === "week" || lower === "7 days") return "Weekly";
  return name;
}

/** A window's name in the bar under the message box: "5h", "Week",
 * "Week (Opus)", or the name itself ("Gemini 3.1 Flash Image"). */
export function shortWindowName(name: string): string {
  const lower = name.trim().toLowerCase();
  const scoped = /\(([^)]+)\)\s*$/.exec(name.trim());
  const inner = scoped?.[1]?.trim() ?? "";
  const period = (text: string): string | null => {
    const t = text.toLowerCase();
    if (/^(5 ?h|5 hours?|5-hour( window)?)$/.test(t)) return "5h";
    if (/^(weekly|week|7 ?d|7 days)$/.test(t)) return "Week";
    if (/^(daily|day|24 ?h)$/.test(t)) return "Day";
    return null;
  };
  // "Gemini (5h)", "Claude & GPT (Weekly)": the period is what tells them apart here.
  if (scoped && period(inner)) return period(inner)!;
  // "Weekly (Opus)": the period, then the model.
  const head = scoped ? name.trim().slice(0, scoped.index).trim() : name.trim();
  if (scoped && period(head)) return `${period(head)} (${inner})`;
  return period(lower) ?? name.trim();
}

/** The account a provider's chip shows: the first that may answer and has limits, else the first that may answer. */
export function shownAccount(provider: ChatQuotaProvider, now: number): ChatQuotaAccount | null {
  const free = (a: ChatQuotaAccount) => a.ready && !(a.resting && a.resting.until > now);
  const withBars = provider.accounts.filter((a) => usageBars(a, now).length);
  return withBars.find(free) ?? withBars[0] ?? provider.accounts.find(free) ?? provider.accounts[0] ?? null;
}

/** What RAST counted for an account that reports no limits: tokens and calls per window. */
export interface CountedFigure {
  key: "hours5" | "day" | "week";
  name: string;
  short: string;
  tokens: number;
  calls: number;
}

export function countedFigures(account: ChatQuotaAccount): CountedFigure[] {
  const out: CountedFigure[] = [];
  for (const [key, name, short] of [
    ["hours5", "Last 5 hours", "5h"],
    ["day", "Last 24 hours", "24h"],
    ["week", "Last 7 days", "7d"],
  ] as const) {
    const counted = account.counted[key];
    if (!counted) continue;
    out.push({ key, name, short, tokens: counted.tokens ?? 0, calls: counted.calls ?? 0 });
  }
  return out;
}

/** "4h 59m", "29m", "2d 7h", "under a minute". */
export function timeLeft(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return "<1m";
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const mins = minutes % 60;
  if (days) return hours ? `${days}d ${hours}h` : `${days}d`;
  if (hours) return mins ? `${hours}h ${mins}m` : `${hours}h`;
  return `${mins}m`;
}

/** What the chat used: for the bar under the message box. */
export interface ChatStats {
  /** Messages sent. */
  turns: number;
  /** Tool calls made. */
  steps: number;
  tokens: number;
  /** Share of the input read back from the cache, 0–100 (null: none reported). */
  cacheHit: number | null;
  /** The last finished reply's writing speed (null: unknown). */
  tokensPerSecond: number | null;
  /** What the model read and wrote at the latest step (0: unknown). */
  context: number;
  /** The model of that reply. */
  model: string;
}

export function chatStats(messages: Message[]): ChatStats {
  let turns = 0;
  let steps = 0;
  let input = 0;
  let output = 0;
  let cached = 0;
  let speed: number | null = null;
  let context = 0;
  let model = "";
  for (const m of messages) {
    if (m.role === "user") {
      turns += 1;
      continue;
    }
    steps += toolBlocks(m).length;
    input += m.inputTokens || 0;
    output += m.outputTokens || 0;
    cached += m.cacheReadTokens || 0;
    if (m.contextTokens) {
      context = m.contextTokens;
      model = m.model;
    }
    // Replies too short to time are left out.
    if (m.status !== "streaming" && (m.writingMs ?? 0) >= 300 && m.outputTokens > 0) {
      speed = (m.outputTokens * 1000) / (m.writingMs as number);
    }
  }
  return {
    turns,
    steps,
    tokens: input + output,
    cacheHit: cached > 0 && input > 0 ? Math.min(100, (cached * 100) / input) : null,
    tokensPerSecond: speed,
    context,
    model,
  };
}

/**
 * About how many tokens a model reads at once (its context window), by its
 * family; null when the name says nothing known. Only for the bar's
 * "how full" ring, so it is labelled "about".
 */
export function contextWindow(model: string): number | null {
  const name = model.toLowerCase().replace(/^.*\//, "");
  for (const [pattern, size] of CONTEXT_WINDOWS) if (pattern.test(name)) return size;
  return null;
}

const CONTEXT_WINDOWS: ReadonlyArray<[RegExp, number]> = [
  [/gemini/, 1_048_576],
  [/claude|opus|sonnet|haiku/, 200_000],
  [/gpt-4\.1/, 1_047_576],
  [/gpt-oss/, 131_072],
  [/gpt-[5-9]|codex|^o[134](-|$)/, 400_000],
  [/gpt-4o|gpt-4-turbo/, 128_000],
  [/grok-(4|code)/, 256_000],
  [/grok/, 131_072],
  [/deepseek/, 128_000],
  [/qwen3-(coder|max)|qwen3\.[5-9]|qwen[4-9]/, 262_144],
  [/qwen|qwq/, 131_072],
  [/kimi|moonshot/, 262_144],
  [/glm-(4\.[5-9]|[5-9])/, 200_000],
  [/glm/, 128_000],
  [/minimax/, 204_800],
  [/codestral/, 256_000],
  [/mistral|mixtral|pixtral|voxtral|devstral|magistral|ministral/, 128_000],
  [/llama-?4/, 1_000_000],
  [/llama|gemma|phi-?4/, 128_000],
];

