// DeepSeek Harness-style Real-Time Multi-Agent, Background Jobs, Subagent
// Inspector Panel, Main/Temporary Subagent Management & Artifacts Hub.

import type { AppContext } from "../../core/app";
import { h } from "../../core/dom";
import { iconSvg } from "../../core/icons";
import { errorMessage, modal, promptDialog } from "../../core/ui";
import { growMarkdown } from "./markdown";
import { reconcileChildren } from "./nodes";
import { formatEstimate } from "./usage";
import {
  ARTIFACT_KINDS,
  TOOL_INFO,
  applyDelta,
  formatElapsed,
  formatTokens,
  messageText,
  toolArgument,
  upsertMessage,
  wholeMessage,
  type ArtifactHistoryItem,
  type ArtifactKind,
  type BackgroundJob,
  type ContentBlock,
  type ConversationDetail,
  type DeltaEvent,
  type Message,
  type MessageEvent,
  type PublicAgent,
  type PublicProvider,
  type SubagentSummary,
  type ToolBlock,
  type TopRecommendation,
} from "./model";
import type { TabView } from "./panel";
import { openPopover, type Popover } from "./popover";

export type HarnessTab = "chat" | "trajectory" | "statistics";

export interface SpawnSubagentPayload {
  mode: "temporary" | "main";
  agentId?: string;
  name?: string;
  task: string;
  systemPrompt?: string;
  model?: string;
}

export interface PromoteSubagentPayload {
  name: string;
  description: string;
  systemPrompt: string;
  model?: string;
}

export interface ActivityCallbacks {
  onInspectSubagent(sub: SubagentSummary): void;
  onOpenSubagent(conversationId: string): void;
  onStopSubagent(subagentId: string): void;
  onMessageSubagent(subagentId: string, message: string): void;
  onPromoteSubagent(sub: SubagentSummary): void;
  onSpawnSubagent(preset?: { mode?: "main" | "temporary"; agentId?: string }): void;
  onKillJob(jobId: string): void;
  onOpenArtifact(conversationId: string, callId: string): void;
  onOpenPanel(): void;
}

function statusTone(status: string): string {
  switch (status) {
    case "running":
    case "streaming":
      return "is-running";
    case "done":
      return "is-done";
    case "waiting":
      return "is-waiting";
    case "error":
      return "is-error";
    default:
      return "is-stopped";
  }
}

function statusLabel(status: string): string {
  switch (status) {
    case "running":
    case "streaming":
      return "Running";
    case "done":
      return "Done";
    case "waiting":
      return "Waiting";
    case "error":
      return "Error";
    case "stopped":
      return "Stopped";
    default:
      return status || "Idle";
  }
}

function isMainSubagent(sub: SubagentSummary): boolean {
  return sub.kind === "main" || Boolean(sub.promotedAgentId);
}

function renderSubagentItem(
  sub: SubagentSummary,
  readOnly: boolean,
  isAdmin: boolean,
  cb: ActivityCallbacks,
): HTMLElement {
  const isMain = isMainSubagent(sub);
  const elapsed = sub.running
    ? formatElapsed(Math.max(0, Date.now() - sub.createdAt))
    : formatElapsed(sub.elapsedMs ?? Math.max(0, sub.updatedAt - sub.createdAt));
  const tokens = (sub.inputTokens ?? 0) + (sub.outputTokens ?? 0);

  const actions: Array<HTMLElement | null> = [
    h(
      "button",
      {
        class: "btn btn-ghost btn-icon btn-sm",
        type: "button",
        title: "Inspect in the side panel",
        ariaLabel: "Inspect in the side panel",
        onClick: () => cb.onInspectSubagent(sub),
      },
      iconSvg("eye", 14),
    ),
    h(
      "button",
      {
        class: "btn btn-ghost btn-icon btn-sm",
        type: "button",
        title: "Open as a chat",
        ariaLabel: "Open as a chat",
        onClick: () => cb.onOpenSubagent(sub.conversationId),
      },
      iconSvg("external", 14),
    ),
  ];
  if (!readOnly && isAdmin && !isMain) {
    actions.push(
      h(
        "button",
        {
          class: "btn btn-ghost btn-icon btn-sm ai-promote-btn",
          type: "button",
          title: "Save to Main Agents",
          ariaLabel: "Save to Main Agents",
          onClick: () => cb.onPromoteSubagent(sub),
        },
        iconSvg("plus", 14),
      ),
    );
  }
  if (!readOnly && !sub.running) {
    actions.push(
      h(
        "button",
        {
          class: "btn btn-ghost btn-icon btn-sm",
          type: "button",
          title: "Message",
          ariaLabel: "Message",
          onClick: async () => {
            const msg = await promptDialog({
              title: `Message ${sub.name}`,
              label: "Follow-up instruction",
              placeholder: "Continue or refine your result…",
              confirmLabel: "Send",
            });
            if (msg && msg.trim()) cb.onMessageSubagent(sub.id, msg.trim());
          },
        },
        iconSvg("compose", 14),
      ),
    );
  }
  if (!readOnly && sub.running) {
    actions.push(
      h(
        "button",
        {
          class: "btn btn-ghost btn-icon btn-sm ai-act-stop",
          type: "button",
          title: "Stop",
          ariaLabel: "Stop",
          onClick: () => cb.onStopSubagent(sub.id),
        },
        iconSvg("stop", 14),
      ),
    );
  }

  const metaParts: string[] = [elapsed];
  if (tokens > 0) metaParts.push(`${formatTokens(tokens)} tok`);
  if (sub.artifactCount > 0) metaParts.push(`${sub.artifactCount} art`);

  const artifactChips = sub.artifacts.slice(0, 3).map((art) =>
    h(
      "button",
      {
        class: "ai-act-art-chip",
        type: "button",
        title: `Open artifact: ${art.title}`,
        onClick: () => cb.onOpenArtifact(sub.conversationId, art.callId),
      },
      iconSvg(ARTIFACT_KINDS[art.kind]?.icon ?? "compose", 12),
      h("span", {}, art.title),
    ),
  );

  return h(
    "div",
    { class: `ai-act-card ${statusTone(sub.status)}` },
    h(
      "div",
      { class: "ai-act-card-head" },
      h("span", { class: `ai-act-dot ${statusTone(sub.status)}` }),
      h("strong", { class: "ai-act-name" }, sub.name || "Subagent"),
      h(
        "span",
        {
          class: `ai-kind-pill ${isMain ? "is-main" : "is-temp"}`,
          title: isMain ? "Backed by a permanent Main Agent profile" : "Temporary subagent scoped to this chat",
        },
        isMain ? "Main" : "Temp",
      ),
      h("span", { class: `ai-act-badge ${statusTone(sub.status)}` }, statusLabel(sub.status)),
      sub.activeTool
        ? h("span", { class: "ai-traj-tool-pill" }, iconSvg("activity", 11), h("span", {}, sub.activeTool))
        : null,
      h("span", { class: "ai-act-meta" }, metaParts.join(" · ")),
      h("div", { class: "ai-act-actions" }, ...actions),
    ),
    sub.task ? h("div", { class: "ai-act-task small muted" }, sub.task) : null,
    sub.error
      ? h("div", { class: "ai-act-error small" }, sub.error)
      : sub.preview
        ? h("div", { class: "ai-act-preview small" }, sub.preview)
        : sub.running
          ? h("div", { class: "ai-act-preview small muted" }, sub.reasoningPreview || "Working…")
          : null,
    artifactChips.length > 0 ? h("div", { class: "ai-act-arts" }, ...artifactChips) : null,
  );
}

function renderJobItem(
  job: BackgroundJob,
  readOnly: boolean,
  cb: ActivityCallbacks,
  expandedJobs: Set<string>,
  onToggle: () => void,
): HTMLElement {
  const isExpanded = expandedJobs.has(job.id);
  const elapsed =
    job.status === "running"
      ? formatElapsed(Math.max(0, Date.now() - job.startedAt))
      : formatElapsed(job.elapsedMs);
  const metaParts: string[] = [elapsed];
  if (job.exitCode !== null && job.exitCode !== undefined) {
    metaParts.push(`exit ${job.exitCode}`);
  }
  const logText = job.output || job.preview || job.error;
  const hasOutput = Boolean(logText.trim());
  const actions: Array<HTMLElement | null> = [
    hasOutput
      ? h(
          "button",
          {
            class: "btn btn-ghost btn-sm",
            type: "button",
            onClick: () => {
              if (expandedJobs.has(job.id)) expandedJobs.delete(job.id);
              else expandedJobs.add(job.id);
              onToggle();
            },
          },
          iconSvg("terminal", 12),
          h("span", {}, isExpanded ? "Hide log" : "Output"),
        )
      : null,
    !readOnly && job.status === "running"
      ? h(
          "button",
          {
            class: "btn btn-ghost btn-sm ai-act-stop",
            type: "button",
            title: "Stop background process",
            onClick: () => cb.onKillJob(job.id),
          },
          iconSvg("stop", 12),
          h("span", {}, "Kill"),
        )
      : null,
  ];

  return h(
    "div",
    { class: `ai-act-card ${statusTone(job.status)}` },
    h(
      "div",
      { class: "ai-act-card-head" },
      h("span", { class: `ai-act-dot ${statusTone(job.status)}` }),
      h("span", { class: "ai-act-kind" }, job.id),
      h("strong", { class: "ai-act-name" }, job.label || job.command),
      h("span", { class: `ai-act-badge ${statusTone(job.status)}` }, statusLabel(job.status)),
      h("span", { class: "ai-act-meta" }, metaParts.join(" · ")),
      h("div", { class: "ai-act-actions" }, ...actions),
    ),
    isExpanded && logText ? h("pre", { class: "ai-act-log" }, logText) : null,
  );
}

/** Modal to spawn either an existing Main Agent or a Temporary Subagent in the current chat. */
export function openSpawnSubagentModal(
  ctx: AppContext,
  opts: {
    agents: PublicAgent[];
    providers: PublicProvider[];
    topRecommendations?: TopRecommendation[];
    preset?: { mode?: "main" | "temporary"; agentId?: string };
    onSubmit(payload: SpawnSubagentPayload): Promise<void>;
  },
): void {
  let mode: "main" | "temporary" =
    opts.preset?.mode ?? (opts.preset?.agentId ? "main" : opts.agents.length > 0 ? "main" : "temporary");

  const tempBtn = h("button", { class: "ai-seg-btn", type: "button" }, "Temporary subagent");
  const mainBtn = h("button", { class: "ai-seg-btn", type: "button" }, `Main Agent (${opts.agents.length})`);
  const seg = h("div", { class: "ai-seg" }, mainBtn, tempBtn);

  const agentSelect = h("select", { class: "input" }) as HTMLSelectElement;
  if (!opts.agents.length) {
    agentSelect.append(h("option", { value: "" }, "No Main Agents configured yet"));
    agentSelect.disabled = true;
  } else {
    for (const a of opts.agents) {
      agentSelect.append(
        h("option", { value: a.id }, a.model ? `${a.name} (${a.model})` : a.name),
      );
    }
    if (opts.preset?.agentId) agentSelect.value = opts.preset.agentId;
  }
  const agentRow = h(
    "label",
    { class: "ai-form-field" },
    h("span", { class: "small muted" }, "Main Agent profile"),
    agentSelect,
  );

  const nameInput = h("input", {
    class: "input",
    type: "text",
    placeholder: "e.g. Security Auditor, UI Builder, SQL Optimizer",
  }) as HTMLInputElement;
  const nameRow = h(
    "label",
    { class: "ai-form-field" },
    h("span", { class: "small muted" }, "Subagent name"),
    nameInput,
  );

  const promptInput = h("textarea", {
    class: "input",
    rows: 3,
    placeholder: "Optional specialist instructions (saved automatically if you promote this subagent to a Main Agent later)…",
  }) as HTMLTextAreaElement;
  const promptRow = h(
    "label",
    { class: "ai-form-field" },
    h("span", { class: "small muted" }, "Role / system prompt (optional)"),
    promptInput,
  );

  const taskInput = h("textarea", {
    class: "input",
    rows: 4,
    placeholder: "Describe the focused task this subagent should execute in parallel…",
  }) as HTMLTextAreaElement;
  const taskRow = h(
    "label",
    { class: "ai-form-field" },
    h("span", { class: "small muted" }, "Task"),
    taskInput,
  );

  const modelInput = h("input", {
    class: "input",
    type: "text",
    placeholder: "The agent's own · auto, fast, strong or a model",
  }) as HTMLInputElement;
  modelInput.setAttribute("list", "ai-spawn-models-list");
  const datalist = h("datalist", { id: "ai-spawn-models-list" });
  const seenModels = new Set<string>();
  for (const tier of ["auto", "fast", "strong", "inherit"]) {
    seenModels.add(tier);
    datalist.append(h("option", { value: tier }));
  }
  for (const rec of opts.topRecommendations ?? []) {
    if (!seenModels.has(rec.model)) {
      seenModels.add(rec.model);
      const option = h("option", { value: rec.model });
      option.label = rec.note ? `Top model · ${rec.note}` : "Top model";
      datalist.append(option);
    }
  }
  for (const p of opts.providers) {
    for (const m of p.models) {
      if (!seenModels.has(m)) {
        seenModels.add(m);
        datalist.append(h("option", { value: m }));
      }
    }
  }
  const modelRow = h(
    "label",
    { class: "ai-form-field" },
    h("span", { class: "small muted" }, "Model override (optional)"),
    modelInput,
    datalist,
  );

  const hintEl = h("p", { class: "small muted ai-form-hint" });

  function syncMode(): void {
    mainBtn.classList.toggle("is-active", mode === "main");
    tempBtn.classList.toggle("is-active", mode === "temporary");
    agentRow.classList.toggle("hidden", mode !== "main");
    promptRow.classList.toggle("hidden", mode !== "temporary");
    nameRow.querySelector("span")!.textContent =
      mode === "main" ? "Display label override (optional)" : "Temporary subagent name";
    hintEl.textContent =
      mode === "main"
        ? "Runs one of your saved Main Agents with its configured instructions, skills, and model."
        : "Creates an ad-hoc subagent for this chat. You can save it as a permanent Main Agent anytime.";
  }

  mainBtn.addEventListener("click", () => {
    mode = "main";
    syncMode();
  });
  tempBtn.addEventListener("click", () => {
    mode = "temporary";
    syncMode();
  });
  syncMode();

  const body = h("div", { class: "ai-modal-form" }, seg, hintEl, agentRow, nameRow, taskRow, promptRow, modelRow);

  modal({
    title: "Spawn subagent",
    body,
    wide: true,
    within: ctx.root,
    actions: [
      { label: "Cancel", variant: "ghost", onClick: (close) => close() },
      {
        label: "Spawn in parallel",
        variant: "primary",
        keepOpen: true,
        onClick: async (close) => {
          const task = taskInput.value.trim();
          if (!task) {
            ctx.toast.error("Enter a task for the subagent.");
            taskInput.focus();
            return;
          }
          if (mode === "main" && !agentSelect.value) {
            ctx.toast.error("Select a Main Agent or switch to Temporary subagent.");
            return;
          }
          if (mode === "temporary" && !nameInput.value.trim()) {
            ctx.toast.error("Give the temporary subagent a name.");
            nameInput.focus();
            return;
          }
          try {
            await opts.onSubmit({
              mode,
              agentId: mode === "main" ? agentSelect.value : undefined,
              name: nameInput.value.trim() || undefined,
              task,
              systemPrompt: mode === "temporary" ? promptInput.value.trim() || undefined : undefined,
              model: modelInput.value.trim() || undefined,
            });
            close();
          } catch (err) {
            ctx.toast.error(errorMessage(err));
          }
        },
      },
    ],
  });
  window.setTimeout(() => (mode === "temporary" ? nameInput : taskInput).focus(), 40);
}

/** Modal to promote a temporary subagent into a permanent reusable Main Agent (`ai_agents`). */
export function openPromoteSubagentModal(
  ctx: AppContext,
  sub: SubagentSummary,
  opts: {
    onSubmit(payload: PromoteSubagentPayload): Promise<void>;
  },
): void {
  const defaultPrompt =
    sub.systemPrompt?.trim() ||
    (sub.task?.trim()
      ? `You are ${sub.name || "a specialist"}, an AI specialist agent.\n\nFocus area and working style:\n${sub.task.trim()}`
      : `You are ${sub.name || "a specialist"}, a focused specialist AI agent.`);

  const nameInput = h("input", { class: "input", type: "text", value: sub.name || "" }) as HTMLInputElement;
  const descInput = h("input", {
    class: "input",
    type: "text",
    value: (sub.task || "").slice(0, 160),
    placeholder: "Short description shown in the Agent picker & Agent Team",
  }) as HTMLInputElement;
  const promptInput = h("textarea", { class: "input", rows: 5 }) as HTMLTextAreaElement;
  promptInput.value = defaultPrompt;
  const modelInput = h("input", {
    class: "input",
    type: "text",
    value: sub.model || "",
    placeholder: "Model name (optional)",
  }) as HTMLInputElement;

  const body = h(
    "div",
    { class: "ai-modal-form" },
    h(
      "p",
      { class: "small muted ai-form-hint" },
      "Promote this temporary subagent into a permanent Main Agent. It will immediately appear in your Agent picker and Agent Team across all conversations.",
    ),
    h("label", { class: "ai-form-field" }, h("span", { class: "small muted" }, "Main Agent name"), nameInput),
    h("label", { class: "ai-form-field" }, h("span", { class: "small muted" }, "Description"), descInput),
    h("label", { class: "ai-form-field" }, h("span", { class: "small muted" }, "System prompt / instructions"), promptInput),
    h("label", { class: "ai-form-field" }, h("span", { class: "small muted" }, "Default model"), modelInput),
  );

  modal({
    title: "Save temporary subagent to Main Agents",
    body,
    wide: true,
    within: ctx.root,
    actions: [
      { label: "Cancel", variant: "ghost", onClick: (close) => close() },
      {
        label: "Save to Main Agents",
        variant: "primary",
        keepOpen: true,
        onClick: async (close) => {
          const name = nameInput.value.trim();
          if (!name) {
            ctx.toast.error("Enter a name for the Main Agent.");
            nameInput.focus();
            return;
          }
          try {
            await opts.onSubmit({
              name,
              description: descInput.value.trim(),
              systemPrompt: promptInput.value.trim(),
              model: modelInput.value.trim() || undefined,
            });
            close();
          } catch (err) {
            ctx.toast.error(errorMessage(err));
          }
        },
      },
    ],
  });
  window.setTimeout(() => nameInput.focus(), 40);
}

export interface HarnessHeader {
  /** The Agents button placed inside `.ai-head`. */
  pills: HTMLElement;
  /** Sub-navigation tab bar placed directly beneath `.ai-head` (Chat | Trajectory | Statistics). */
  subnav: HTMLElement;
  activeTab(): HarnessTab;
  setTab(tab: HarnessTab): void;
  update(state: {
    hasConversation: boolean;
    canSpawn: boolean;
    subagents: SubagentSummary[];
    jobs: BackgroundJob[];
    mainAgents: PublicAgent[];
    readOnly: boolean;
    isAdmin: boolean;
  }): void;
  dispose(): void;
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

/** One quiet `Agents` button in the chat's header (a count of the chat's
 * subagents and background jobs, a dot while one works) opening one list:
 * this chat's subagents, its background jobs and the Main Agents; plus the
 * `Chat | Trajectory | Statistics` tabs. */
export function createHarnessHeader(
  ctx: AppContext,
  cb: ActivityCallbacks & { onTabChange(tab: HarnessTab): void },
): HarnessHeader {
  let activeTab: HarnessTab = "chat";
  let state = {
    hasConversation: false,
    canSpawn: false,
    subagents: [] as SubagentSummary[],
    jobs: [] as BackgroundJob[],
    mainAgents: [] as PublicAgent[],
    readOnly: false,
    isAdmin: false,
  };

  let activePopover: Popover | null = null;
  let popoverBody: HTMLElement | null = null;
  const expandedJobs = new Set<string>();

  const dot = h("span", { class: "ai-pill-dot hidden" });
  const subCount = h("span", { class: "ai-pill-count hidden" });
  const jobPart = h("span", { class: "ai-pill-jobs hidden" });
  const agentsBtn = h(
    "button",
    { class: "ai-harness-pill", type: "button", title: "Agents in this chat", ariaLabel: "Agents" },
    iconSvg("users", 14),
    h("span", { class: "ai-pill-label" }, "Agents"),
    subCount,
    jobPart,
    dot,
  );
  agentsBtn.setAttribute("aria-haspopup", "dialog");
  const pills = h("div", { class: "ai-harness-pills" }, agentsBtn);

  // Sub-navigation tab bar: Chat | Trajectory | Statistics
  const tabButtons = new Map<HarnessTab, HTMLButtonElement>();
  const tabsMeta: Array<{ id: HarnessTab; label: string }> = [
    { id: "chat", label: "Chat" },
    { id: "trajectory", label: "Trajectory" },
    { id: "statistics", label: "Statistics" },
  ];
  const subnav = h(
    "nav",
    { class: "ai-subnav", role: "tablist", ariaLabel: "Conversation view" },
    ...tabsMeta.map((t) => {
      const btn = h(
        "button",
        {
          class: `ai-subnav-tab${t.id === activeTab ? " is-active" : ""}`,
          type: "button",
          role: "tab",
          ariaSelected: t.id === activeTab,
          onClick: () => setTab(t.id),
        },
        h("span", {}, t.label),
      ) as HTMLButtonElement;
      tabButtons.set(t.id, btn);
      return btn;
    }),
  );

  function setTab(next: HarnessTab): void {
    if (activeTab === next) return;
    activeTab = next;
    for (const [id, btn] of tabButtons) {
      btn.classList.toggle("is-active", id === next);
      btn.setAttribute("aria-selected", String(id === next));
    }
    cb.onTabChange(next);
  }

  function renderPopoverContent(): void {
    if (!popoverBody) return;
    const { subagents, jobs, mainAgents, readOnly, isAdmin, canSpawn } = state;

    const mainRows = mainAgents.map((a) =>
      h(
        "div",
        { class: "ai-pop-row" },
        h(
          "div",
          { class: "ai-pop-row-text" },
          h("div", { class: "ai-pop-row-head" }, h("strong", {}, a.name)),
          h("div", { class: "small muted ai-pop-sub" }, [a.model, a.description].filter(Boolean).join(" · ") || "Main Agent"),
        ),
        canSpawn
          ? h(
              "button",
              {
                class: "btn btn-sm",
                type: "button",
                title: `Start ${a.name} in this chat`,
                onClick: () => {
                  activePopover?.close();
                  cb.onSpawnSubagent({ mode: "main", agentId: a.id });
                },
              },
              iconSvg("play", 11),
              h("span", {}, "Run"),
            )
          : null,
      ),
    );

    popoverBody.replaceChildren(
      h(
        "div",
        { class: "ai-pop-header" },
        h("strong", {}, "Agents"),
        h(
          "div",
          { class: "ai-pop-head-actions" },
          subagents.length + jobs.length > 0
            ? h(
                "button",
                {
                  class: "btn btn-ghost btn-sm",
                  type: "button",
                  title: "Follow them in the side panel",
                  onClick: () => {
                    activePopover?.close();
                    cb.onOpenPanel();
                  },
                },
                iconSvg("layers", 12),
                h("span", {}, "Side panel"),
              )
            : null,
          canSpawn
            ? h(
                "button",
                {
                  class: "btn btn-primary btn-sm",
                  type: "button",
                  onClick: () => {
                    activePopover?.close();
                    cb.onSpawnSubagent();
                  },
                },
                iconSvg("plus", 12),
                h("span", {}, "Spawn"),
              )
            : null,
        ),
      ),
      h("div", { class: "ai-pop-section" }, subagents.length ? `In this chat · ${subagents.length}` : "In this chat"),
      subagents.length
        ? h("div", { class: "ai-pop-cards" }, ...subagents.map((s) => renderSubagentItem(s, readOnly, isAdmin, cb)))
        : h("p", { class: "small muted ai-pop-empty" }, "Subagents the agent or you start in this chat show here."),
      ...(jobs.length
        ? [
            h("div", { class: "ai-pop-section" }, `Background jobs · ${jobs.length}`),
            h(
              "div",
              { class: "ai-pop-cards" },
              ...jobs.map((j) => renderJobItem(j, readOnly, cb, expandedJobs, () => renderPopoverContent())),
            ),
          ]
        : []),
      h("div", { class: "ai-pop-section" }, mainAgents.length ? `Main Agents · ${mainAgents.length}` : "Main Agents"),
      ...(mainRows.length
        ? mainRows
        : [h("p", { class: "small muted ai-pop-empty" }, "Save a subagent to Main Agents, or add one in Settings, to run it in any chat.")]),
    );
    activePopover?.place();
  }

  function toggle(): void {
    if (activePopover) {
      activePopover.close();
      return;
    }
    popoverBody = h("div", { class: "ai-harness-pop-body" });
    activePopover = openPopover(ctx.root, agentsBtn, popoverBody, {
      className: "ai-harness-popover",
      label: "Agents",
      onClose: () => {
        activePopover = null;
        popoverBody = null;
      },
    });
    renderPopoverContent();
  }

  agentsBtn.addEventListener("click", () => toggle());

  // Keep the open list ticking while something works (elapsed times).
  const timer = window.setInterval(() => {
    if (!activePopover) return;
    if (state.subagents.some((s) => s.running) || state.jobs.some((j) => j.status === "running")) renderPopoverContent();
  }, 1000);

  function renderPills(): void {
    const { subagents, jobs, hasConversation } = state;
    const runningSubs = subagents.filter((s) => s.running).length;
    const runningJobs = jobs.filter((j) => j.status === "running").length;
    const live = runningSubs + runningJobs > 0;

    subCount.textContent = String(subagents.length);
    subCount.classList.toggle("hidden", subagents.length === 0);
    jobPart.replaceChildren(iconSvg("terminal", 12), h("span", {}, String(jobs.length)));
    jobPart.classList.toggle("hidden", jobs.length === 0);
    dot.classList.toggle("hidden", !live);
    agentsBtn.classList.toggle("is-live", live);

    const parts: string[] = [];
    if (subagents.length) parts.push(runningSubs ? `${runningSubs} of ${plural(subagents.length, "subagent")} working` : plural(subagents.length, "subagent"));
    if (jobs.length) parts.push(runningJobs ? `${runningJobs} of ${plural(jobs.length, "background job")} running` : plural(jobs.length, "background job"));
    agentsBtn.title = parts.length ? `Agents: ${parts.join(", ")}` : "Agents";

    subnav.classList.toggle("hidden", !hasConversation);
  }

  renderPills();

  return {
    pills,
    subnav,
    activeTab: () => activeTab,
    setTab,
    update(next) {
      state = next;
      renderPills();
      if (activePopover) renderPopoverContent();
    },
    dispose() {
      window.clearInterval(timer);
      activePopover?.close();
    },
  };
}

export interface ActivityPanelView extends TabView {
  update(
    subagents: SubagentSummary[],
    jobs: BackgroundJob[],
    mainAgents: PublicAgent[],
    readOnly: boolean,
    isAdmin: boolean,
  ): void;
}

/** Side-panel tab showing full-height 100% live Multi-Agent Team & Background Processes monitor. */
export function createActivityPanelView(cb: ActivityCallbacks): ActivityPanelView {
  let subagents: SubagentSummary[] = [];
  let jobs: BackgroundJob[] = [];
  let mainAgents: PublicAgent[] = [];
  let readOnly = false;
  let isAdmin = false;
  let filter: "all" | "subagents" | "jobs" | "team" = "all";
  const expandedJobs = new Set<string>();

  const filterBar = h("div", { class: "ai-act-panel-filters" });
  const listWrap = h("div", { class: "ai-act-panel-list" });
  const body = h("div", { class: "ai-act-panel-body" }, filterBar, listWrap);

  const spawnBtn = h(
    "button",
    {
      class: "btn btn-primary btn-sm",
      type: "button",
      title: "Spawn a Main Agent or Temporary subagent",
      onClick: () => cb.onSpawnSubagent(),
    },
    iconSvg("plus", 12),
    h("span", {}, "Spawn"),
  );

  const view: ActivityPanelView = {
    key: "activity",
    title: "Agent Team",
    badge: { text: "", tone: "blue", icon: "users" },
    live: false,
    where: "Live subagents, background jobs & Main Agents",
    label: "Live",
    tools: null,
    actions: [spawnBtn],
    body,
    spec: () => ({ t: "activity" }),
    dispose() {
      window.clearInterval(timer);
      body.replaceChildren();
    },
    update(nextSubs, nextJobs, nextMainAgents, ro, admin) {
      subagents = nextSubs;
      jobs = nextJobs;
      mainAgents = nextMainAgents;
      readOnly = ro;
      isAdmin = admin;
      spawnBtn.classList.toggle("hidden", ro);
      render();
    },
  };

  const timer = window.setInterval(() => {
    const running =
      subagents.some((s) => s.running) || jobs.some((j) => j.status === "running");
    if (running && !body.classList.contains("hidden")) render();
  }, 1000);

  function render(): void {
    const running =
      subagents.filter((s) => s.running).length + jobs.filter((j) => j.status === "running").length;
    view.live = running > 0;
    view.label = running > 0 ? `${running} live` : `${subagents.length} sub · ${jobs.length} jobs`;
    view.changed?.();

    const tabs: Array<{ id: typeof filter; label: string }> = [
      { id: "all", label: "All" },
      { id: "subagents", label: `Subagents (${subagents.length})` },
      { id: "jobs", label: `Jobs (${jobs.length})` },
      { id: "team", label: `Main Agents (${mainAgents.length})` },
    ];
    filterBar.replaceChildren(
      ...tabs.map((t) =>
        h(
          "button",
          {
            class: `ai-filter-pill${filter === t.id ? " is-active" : ""}`,
            type: "button",
            ariaPressed: filter === t.id,
            onClick: () => {
              filter = t.id;
              render();
            },
          },
          t.label,
        ),
      ),
    );

    const sections: HTMLElement[] = [];

    if ((filter === "all" || filter === "subagents") && subagents.length) {
      sections.push(
        h("div", { class: "ai-act-section-title" }, `Subagents (${subagents.length})`),
        ...subagents.map((s) => renderSubagentItem(s, readOnly, isAdmin, cb)),
      );
    }

    if ((filter === "all" || filter === "jobs") && jobs.length) {
      sections.push(
        h("div", { class: "ai-act-section-title" }, `Background jobs (${jobs.length})`),
        ...jobs.map((j) => renderJobItem(j, readOnly, cb, expandedJobs, () => render())),
      );
    }

    if (filter === "team" || (filter === "all" && !subagents.length && !jobs.length)) {
      sections.push(
        h("div", { class: "ai-act-section-title" }, `Saved Main Agents (${mainAgents.length})`),
        ...(mainAgents.length
          ? mainAgents.map((a) =>
              h(
                "div",
                { class: "ai-act-card" },
                h(
                  "div",
                  { class: "ai-act-card-head" },
                  iconSvg("sparkle", 13),
                  h("strong", { class: "ai-act-name" }, a.name),
                  h("span", { class: "ai-kind-pill is-main" }, "Main"),
                  a.model ? h("span", { class: "ai-act-meta" }, a.model) : null,
                  !readOnly
                    ? h(
                        "div",
                        { class: "ai-act-actions" },
                        h(
                          "button",
                          {
                            class: "btn btn-sm",
                            type: "button",
                            onClick: () => cb.onSpawnSubagent({ mode: "main", agentId: a.id }),
                          },
                          iconSvg("play", 11),
                          h("span", {}, "Run"),
                        ),
                      )
                    : null,
                ),
                a.description ? h("div", { class: "ai-act-task small muted" }, a.description) : null,
              ),
            )
          : [
              h(
                "p",
                { class: "small muted ai-act-empty" },
                "No Main Agents saved yet. Spawn a temporary subagent and click “Save to Main” to reuse it across any conversation.",
              ),
            ]),
      );
    }

    const prevScrollTop = listWrap.scrollTop;
    const prevBodyTop = body.scrollTop;
    if (!sections.length) {
      listWrap.replaceChildren(
        h(
          "p",
          { class: "small muted ai-act-empty" },
          filter === "subagents"
            ? "No subagents spawned in this chat yet. Click Spawn above or ask RAST AI to launch parallel subagents."
            : filter === "jobs"
              ? "No background jobs in this chat yet."
              : "No live activity yet.",
        ),
      );
      return;
    }

    listWrap.replaceChildren(...sections);
    listWrap.scrollTop = prevScrollTop;
    body.scrollTop = prevBodyTop;
  }

  render();
  return view;
}

export interface SubagentPanelView extends TabView {
  subagentId: string;
  updateSummary(sub: SubagentSummary, readOnly: boolean, isAdmin: boolean): void;
  applyLiveDelta(delta: DeltaEvent): void;
  applyLiveMessage(event: MessageEvent): void;
  reload(): Promise<void>;
}

/**
 * Live side-panel tab inspecting a single subagent in real time beside the
 * parent chat: live streaming markdown, reasoning blocks, tool calls,
 * artifacts, Main/Temporary badge, Save to Main button, and follow-up box!
 */
export function createSubagentPanelView(
  ctx: AppContext,
  initial: SubagentSummary,
  readOnlyInit: boolean,
  isAdminInit: boolean,
  cb: ActivityCallbacks,
): SubagentPanelView {
  let summary = initial;
  let readOnly = readOnlyInit;
  let isAdmin = isAdminInit;
  let detail: ConversationDetail | null = null;
  let disposed = false;
  let raf = 0;

  const metaEl = h("div", { class: "ai-sub-panel-meta" });
  const msgsEl = h("div", { class: "ai-sub-panel-msgs" });
  const input = h("input", {
    class: "input ai-sub-panel-input",
    type: "text",
    placeholder: `Send a follow-up to ${summary.name}…`,
  }) as HTMLInputElement;
  const sendBtn = h("button", { class: "btn btn-primary btn-sm", type: "submit" }, "Send");
  const form = h("form", { class: "ai-sub-panel-compose" }, input, sendBtn);
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const text = input.value.trim();
    if (!text || readOnly || summary.running) return;
    input.value = "";
    cb.onMessageSubagent(summary.id, text);
  });

  const body = h("div", { class: "ai-sub-panel-body" }, metaEl, msgsEl, form);

  const openFullBtn = h(
    "button",
    {
      class: "btn btn-ghost btn-sm",
      type: "button",
      title: "Open this subagent as the full conversation",
      onClick: () => cb.onOpenSubagent(summary.conversationId),
    },
    iconSvg("external", 12),
    h("span", {}, "Full chat"),
  );
  const promoteBtn = h(
    "button",
    {
      class: "btn btn-ghost btn-sm ai-promote-btn",
      type: "button",
      title: "Save this temporary subagent into permanent Main Agents",
      onClick: () => cb.onPromoteSubagent(summary),
    },
    iconSvg("plus", 12),
    h("span", {}, "Save to Main"),
  );
  const stopBtn = h(
    "button",
    {
      class: "btn btn-ghost btn-sm ai-act-stop",
      type: "button",
      title: "Stop this subagent",
      onClick: () => cb.onStopSubagent(summary.id),
    },
    iconSvg("stop", 12),
    h("span", {}, "Stop"),
  );

  const view: SubagentPanelView = {
    key: `subagent:${initial.id}`,
    subagentId: initial.id,
    title: initial.name || "Subagent",
    badge: { text: "", tone: isMainSubagent(initial) ? "blue" : "orange", icon: "users" },
    live: initial.running,
    where: `${isMainSubagent(initial) ? "Main Agent" : "Temporary subagent"} · ${initial.model || "inherited model"}`,
    label: statusLabel(initial.status),
    tools: null,
    actions: [promoteBtn, stopBtn, openFullBtn],
    body,
    spec: () => ({ t: "subagent", id: initial.id }),
    refresh: () => void reload(),
    dispose() {
      disposed = true;
      window.clearInterval(timer);
      if (raf) window.cancelAnimationFrame(raf);
      body.replaceChildren();
    },
    updateSummary(next, ro, admin) {
      summary = next;
      readOnly = ro;
      isAdmin = admin;
      syncHeader();
      scheduleRender();
    },
    applyLiveDelta(delta) {
      if (!detail) {
        void reload();
        return;
      }
      const res = applyDelta(detail, delta);
      if (res === "stale") {
        void reload();
        return;
      }
      if (res === "applied") scheduleRender(true);
    },
    applyLiveMessage(event) {
      if (!detail) {
        void reload();
        return;
      }
      const before = detail.messages.find((m) => m.id === event.message.id);
      const merged = wholeMessage(before, event);
      if (!merged) {
        void reload();
        return;
      }
      upsertMessage(detail.messages, merged);
      detail.conversation.running = event.running;
      if (!event.running) detail.seq = 0;
      else if (typeof event.seq === "number" && event.message.status === "streaming") detail.seq = event.seq;
      scheduleRender(true);
    },
    reload,
  };

  const timer = window.setInterval(() => {
    if (!disposed && summary.running && !body.classList.contains("hidden")) {
      renderMeta();
    }
  }, 1000);

  function syncHeader(): void {
    const isMain = isMainSubagent(summary);
    view.title = summary.name || "Subagent";
    view.badge = { text: "", tone: isMain ? "blue" : "orange", icon: "users" };
    view.live = summary.running;
    view.where = `${isMain ? "Main Agent" : "Temporary subagent"}${summary.model ? ` · ${summary.model}` : ""}`;
    view.label = summary.activeTool && summary.running ? `${summary.activeTool}…` : statusLabel(summary.status);
    promoteBtn.classList.toggle("hidden", readOnly || !isAdmin || isMain);
    stopBtn.classList.toggle("hidden", readOnly || !summary.running);
    form.classList.toggle("hidden", readOnly);
    input.disabled = summary.running;
    sendBtn.disabled = summary.running;
    input.placeholder = summary.running ? `${summary.name} is running…` : `Message ${summary.name}…`;
    view.changed?.();
  }

  function renderMeta(): void {
    const isMain = isMainSubagent(summary);
    const elapsed = summary.running
      ? formatElapsed(Math.max(0, Date.now() - summary.createdAt))
      : formatElapsed(summary.elapsedMs ?? Math.max(0, summary.updatedAt - summary.createdAt));
    const tokens = (summary.inputTokens ?? 0) + (summary.outputTokens ?? 0);
    const pieces: string[] = [elapsed];
    if (tokens > 0) pieces.push(`${formatTokens(tokens)} tokens`);
    if (summary.estimatedCost && summary.estimatedCost > 0) pieces.push(formatEstimate(summary.estimatedCost));
    if (summary.toolCount && summary.toolCount > 0) pieces.push(`${summary.toolCount} tools`);

    const metaNodes: HTMLElement[] = [
      h(
        "div",
        { class: "ai-sub-panel-meta-row" },
        h("span", { class: `ai-act-dot ${statusTone(summary.status)}` }),
        h("strong", {}, summary.name),
        h("span", { class: `ai-kind-pill ${isMain ? "is-main" : "is-temp"}` }, isMain ? "Main Agent" : "Temporary"),
        h("span", { class: `ai-act-badge ${statusTone(summary.status)}` }, statusLabel(summary.status)),
        h("span", { class: "small muted ai-sub-panel-stats" }, pieces.join(" · ")),
      ),
    ];
    if (summary.task) metaNodes.push(h("div", { class: "small muted ai-sub-panel-task" }, summary.task));
    metaEl.replaceChildren(...metaNodes);
  }

  // What is drawn stays while it says the same: a piece of text costs the same
  // in a long run as in a short one, and what the reader opened stays open.
  const messageNodes = new WeakMap<Message, { el: HTMLElement; blocks: HTMLElement }>();
  const blockNodes = new WeakMap<ContentBlock, { words: string; el: HTMLElement }>();

  function messageNode(msg: Message): HTMLElement {
    let node = messageNodes.get(msg);
    if (msg.role === "user") {
      if (!node) {
        const text = h("div", { class: "ai-sub-msg-text" }, messageText(msg));
        node = { el: h("div", { class: "ai-sub-msg is-user" }, h("div", { class: "ai-sub-msg-role small muted" }, "Task / Prompt"), text), blocks: text };
        messageNodes.set(msg, node);
      }
      return node.el;
    }
    if (!node) {
      const blocks = h("div", { class: "ai-sub-msg-blocks" });
      node = { el: h("div", {}, blocks), blocks };
      messageNodes.set(msg, node);
    }
    node.el.className = `ai-sub-msg is-assistant ${statusTone(msg.status)}`;
    const blocks = msg.content.map(blockNode).filter((el): el is HTMLElement => el !== null);
    if (msg.status === "streaming" && !msg.content.length) blocks.push(h("div", { class: "small muted" }, "Thinking…"));
    if (msg.error) blocks.push(h("div", { class: "ai-act-error small" }, msg.error));
    reconcileChildren(node.blocks, blocks);
    return node.el;
  }

  /** A block's element. Words grow in place; a step that changes is a new object. */
  function blockNode(block: ContentBlock): HTMLElement | null {
    const drawn = blockNodes.get(block);
    const words = block.type === "text" || block.type === "reasoning" ? block.text : "";
    if (drawn && drawn.words === words) return drawn.el;
    let el = drawn?.el;
    if (block.type === "reasoning") {
      if (!words.trim()) return null;
      el ??= h("details", { class: "ai-sub-reasoning" }, h("summary", { class: "small muted" }, "Reasoning"), h("pre", { class: "ai-sub-reasoning-text" }));
      el.querySelector("pre")!.textContent = words;
    } else if (block.type === "text") {
      if (!words) return null;
      el ??= h("div", { class: "ai-md" });
      growMarkdown(el, words);
    } else if (block.type === "tool") {
      el = toolNode(block);
    } else {
      return null;
    }
    blockNodes.set(block, { words, el });
    return el;
  }

  function toolNode(block: ToolBlock): HTMLElement {
    const info = TOOL_INFO[block.name];
    const arg = toolArgument(block);
    const card = h(
      "div",
      { class: `ai-sub-tool ${statusTone(block.status)}` },
      h(
        "div",
        { class: "ai-sub-tool-head" },
        iconSvg(info?.icon ?? "terminal", 12),
        h("strong", {}, info?.label ?? block.name),
        h("span", { class: `ai-act-badge ${statusTone(block.status)}` }, statusLabel(block.status)),
        arg ? h("span", { class: "small muted ai-sub-tool-arg", title: arg }, arg) : null,
      ),
      block.error ? h("div", { class: "ai-act-error small" }, block.error) : null,
      block.name === "artifact" && block.status === "done"
        ? h(
            "button",
            {
              class: "ai-act-art-chip",
              type: "button",
              onClick: () => cb.onOpenArtifact(summary.conversationId, block.id),
            },
            iconSvg("sparkle", 12),
            h("span", {}, String((block.input as { title?: unknown })?.title ?? "Open artifact")),
          )
        : null,
    );
    if (block.status === "done" && block.output && block.name !== "artifact") {
      card.append(
        h(
          "details",
          { class: "ai-sub-tool-out" },
          h("summary", { class: "small muted" }, "Output"),
          h("pre", { class: "ai-act-log" }, block.output.slice(0, 4000)),
        ),
      );
    }
    return card;
  }

  function renderMessages(stickBottom = false): void {
    renderMeta();
    if (!detail) {
      msgsEl.replaceChildren(h("p", { class: "small muted ai-act-empty" }, "Loading live stream…"));
      return;
    }
    const prevTop = msgsEl.scrollTop;
    const wasAtBottom = msgsEl.scrollHeight - msgsEl.scrollTop - msgsEl.clientHeight < 64;
    const nodes = detail.messages.map(messageNode);
    if (!nodes.length) nodes.push(h("p", { class: "small muted ai-act-empty" }, "Starting subagent…"));
    reconcileChildren(msgsEl, nodes);
    if (stickBottom && wasAtBottom) {
      msgsEl.scrollTop = msgsEl.scrollHeight;
    } else {
      msgsEl.scrollTop = prevTop;
    }
  }

  function scheduleRender(stickBottom = false): void {
    if (disposed || raf) return;
    raf = window.requestAnimationFrame(() => {
      raf = 0;
      if (!disposed) renderMessages(stickBottom);
    });
  }

  async function reload(): Promise<void> {
    try {
      const loaded = await ctx.api.get<ConversationDetail>(
        `/api/ai/conversations/${encodeURIComponent(summary.conversationId)}`,
      );
      if (disposed) return;
      detail = loaded;
      renderMessages(true);
    } catch {
      /* ignore transient fetch error */
    }
  }

  syncHeader();
  renderMeta();
  void reload();
  return view;
}

export interface ArtifactsHub {
  el: HTMLElement;
  load(query?: string): Promise<void>;
}

/** Sidebar Artifacts Hub: browse, filter, search, and reopen artifacts across all chat & subagent history. */
export function createArtifactsHub(
  ctx: AppContext,
  onOpen: (item: ArtifactHistoryItem) => void,
): ArtifactsHub {
  let items: ArtifactHistoryItem[] = [];
  let kindFilter: ArtifactKind | "" = "";
  let lastQuery = "";

  const kinds: Array<{ id: ArtifactKind | ""; label: string }> = [
    { id: "", label: "All" },
    { id: "html", label: "Pages" },
    { id: "code", label: "Code" },
    { id: "markdown", label: "Docs" },
    { id: "svg", label: "SVG" },
  ];

  const filterBar = h("div", { class: "ai-filter-row" });
  const listEl = h("div", { class: "ai-art-hub-list" });
  const el = h("div", { class: "ai-art-hub hidden" }, filterBar, listEl);

  function renderFilters(): void {
    filterBar.replaceChildren(
      ...kinds.map((k) =>
        h(
          "button",
          {
            class: `ai-filter-pill${kindFilter === k.id ? " is-active" : ""}`,
            type: "button",
            ariaPressed: kindFilter === k.id,
            onClick: () => {
              kindFilter = k.id;
              renderFilters();
              void load(lastQuery);
            },
          },
          k.label,
        ),
      ),
    );
  }

  function renderList(): void {
    if (!items.length) {
      listEl.replaceChildren(
        h(
          "p",
          { class: "ai-list-empty small muted" },
          lastQuery || kindFilter ? "No artifacts match." : "No artifacts created yet.",
        ),
      );
      return;
    }
    listEl.replaceChildren(
      ...items.map((item) => {
        const meta = ARTIFACT_KINDS[item.kind] ?? { label: item.kind, icon: "compose" };
        const sub = item.subagentName
          ? `${item.subagentName} · v${item.version}`
          : `${item.conversationTitle || "Chat"} · v${item.version}`;
        return h(
          "button",
          {
            class: "ai-art-hub-item",
            type: "button",
            title: `${item.title} (${meta.label})`,
            onClick: () => onOpen(item),
          },
          h("span", { class: "ai-art-hub-icon" }, iconSvg(meta.icon, 15)),
          h(
            "span",
            { class: "ai-art-hub-text" },
            h("span", { class: "ai-art-hub-title" }, item.title),
            h("span", { class: "ai-art-hub-sub small muted" }, sub),
          ),
          h("span", { class: "ai-art-hub-kind" }, item.language || meta.label),
        );
      }),
    );
  }

  async function load(query = ""): Promise<void> {
    lastQuery = query;
    const params = new URLSearchParams();
    if (query.trim()) params.set("q", query.trim());
    if (kindFilter) params.set("kind", kindFilter);
    try {
      const res = await ctx.api.get<{ items: ArtifactHistoryItem[] }>(
        `/api/ai/artifacts${params.toString() ? `?${params.toString()}` : ""}`,
      );
      items = res.items ?? [];
      renderList();
    } catch {
      /* ignore transient fetch errors */
    }
  }

  renderFilters();
  return { el, load };
}
