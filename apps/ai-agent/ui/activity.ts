// Live Multi-Agent & Background Process UI + Global Artifacts History Hub.

import type { AppContext } from "../../core/app";
import { h } from "../../core/dom";
import { iconSvg } from "../../core/icons";
import { promptDialog } from "../../core/ui";
import {
  ARTIFACT_KINDS,
  formatElapsed,
  type ArtifactHistoryItem,
  type ArtifactKind,
  type BackgroundJob,
  type SubagentSummary,
} from "./model";
import type { TabView } from "./panel";

export interface ActivityCallbacks {
  onOpenSubagent(conversationId: string): void;
  onStopSubagent(subagentId: string): void;
  onMessageSubagent(subagentId: string, message: string): void;
  onKillJob(jobId: string): void;
  onOpenArtifact(conversationId: string, callId: string): void;
  onOpenPanel(): void;
}

export interface ActivityStrip {
  el: HTMLElement;
  update(subagents: SubagentSummary[], jobs: BackgroundJob[], readOnly: boolean): void;
  dispose(): void;
}

function statusTone(status: string): string {
  switch (status) {
    case "running":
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

function renderSubagentItem(
  sub: SubagentSummary,
  readOnly: boolean,
  cb: ActivityCallbacks,
): HTMLElement {
  const actions: Array<HTMLElement | null> = [
    h(
      "button",
      {
        class: "btn btn-ghost btn-sm",
        type: "button",
        title: "Open this subagent's full chat history and artifacts",
        onClick: () => cb.onOpenSubagent(sub.conversationId),
      },
      iconSvg("external", 12),
      h("span", {}, "Open chat"),
    ),
  ];
  if (!readOnly && !sub.running) {
    actions.push(
      h(
        "button",
        {
          class: "btn btn-ghost btn-sm",
          type: "button",
          title: "Send a follow-up message to this subagent",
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
        iconSvg("compose", 12),
        h("span", {}, "Message"),
      ),
    );
  }
  if (!readOnly && sub.running) {
    actions.push(
      h(
        "button",
        {
          class: "btn btn-ghost btn-sm ai-act-stop",
          type: "button",
          title: "Stop this subagent",
          onClick: () => cb.onStopSubagent(sub.id),
        },
        iconSvg("close", 12),
        h("span", {}, "Stop"),
      ),
    );
  }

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
      h("span", { class: "ai-act-kind" }, "Agent"),
      h("strong", { class: "ai-act-name" }, sub.name || "Subagent"),
      h("span", { class: `ai-act-badge ${statusTone(sub.status)}` }, statusLabel(sub.status)),
      sub.artifactCount > 0
        ? h("span", { class: "ai-act-meta" }, `${sub.artifactCount} artifact${sub.artifactCount === 1 ? "" : "s"}`)
        : null,
      h("div", { class: "ai-act-actions" }, ...actions),
    ),
    sub.task ? h("div", { class: "ai-act-task small muted" }, sub.task) : null,
    sub.error
      ? h("div", { class: "ai-act-error small" }, sub.error)
      : sub.preview
        ? h("div", { class: "ai-act-preview small" }, sub.preview)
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
  const hasOutput = Boolean((job.output || job.preview || job.error).trim());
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
          iconSvg("close", 12),
          h("span", {}, "Kill"),
        )
      : null,
  ];

  const logText = job.output || job.preview || job.error;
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

/** Live collapsible strip shown above the composer whenever subagents or background jobs exist. */
export function createActivityStrip(cb: ActivityCallbacks): ActivityStrip {
  let subagents: SubagentSummary[] = [];
  let jobs: BackgroundJob[] = [];
  let readOnly = false;
  let expanded = true;
  const expandedJobs = new Set<string>();

  const summaryEl = h("span", { class: "ai-act-summary" });
  const toggleIcon = h("span", { class: "ai-act-chev" }, iconSvg("chevronDown", 13));
  const toggleBtn = h(
    "button",
    {
      class: "ai-act-bar-toggle",
      type: "button",
      onClick: () => {
        expanded = !expanded;
        render();
      },
    },
    iconSvg("activity", 14),
    summaryEl,
    toggleIcon,
  );
  const panelBtn = h(
    "button",
    {
      class: "btn btn-ghost btn-sm",
      type: "button",
      title: "Open Agents & Background Processes in the side panel",
      onClick: () => cb.onOpenPanel(),
    },
    iconSvg("layers", 13),
    h("span", {}, "Panel"),
  );
  const bar = h("div", { class: "ai-act-bar" }, toggleBtn, panelBtn);
  const body = h("div", { class: "ai-act-list" });
  const el = h("section", { class: "ai-activity hidden", ariaLabel: "Subagents and background processes" }, bar, body);

  const timer = window.setInterval(() => {
    const anyRunning = subagents.some((s) => s.running) || jobs.some((j) => j.status === "running");
    if (anyRunning && !el.classList.contains("hidden")) render();
  }, 1500);

  function render(): void {
    const total = subagents.length + jobs.length;
    el.classList.toggle("hidden", total === 0);
    if (total === 0) return;

    const runningAgents = subagents.filter((s) => s.running).length;
    const runningJobs = jobs.filter((j) => j.status === "running").length;
    const parts: string[] = [];
    if (subagents.length > 0) {
      parts.push(
        runningAgents > 0
          ? `${runningAgents}/${subagents.length} agent${subagents.length === 1 ? "" : "s"} running`
          : `${subagents.length} agent${subagents.length === 1 ? "" : "s"}`,
      );
    }
    if (jobs.length > 0) {
      parts.push(
        runningJobs > 0
          ? `${runningJobs}/${jobs.length} bg process${jobs.length === 1 ? "" : "es"} running`
          : `${jobs.length} bg process${jobs.length === 1 ? "" : "es"}`,
      );
    }
    summaryEl.textContent = parts.join(" · ");
    el.classList.toggle("is-live", runningAgents + runningJobs > 0);
    el.classList.toggle("is-collapsed", !expanded);
    toggleIcon.replaceChildren(iconSvg(expanded ? "chevronDown" : "chevronRight", 13));

    if (!expanded) {
      body.replaceChildren();
      return;
    }
    const items: HTMLElement[] = [];
    for (const sub of subagents) items.push(renderSubagentItem(sub, readOnly, cb));
    for (const job of jobs) items.push(renderJobItem(job, readOnly, cb, expandedJobs, () => render()));
    body.replaceChildren(...items);
  }

  return {
    el,
    update(nextSubs, nextJobs, ro) {
      subagents = nextSubs;
      jobs = nextJobs;
      readOnly = ro;
      render();
    },
    dispose() {
      window.clearInterval(timer);
    },
  };
}

export interface ActivityPanelView extends TabView {
  update(subagents: SubagentSummary[], jobs: BackgroundJob[], readOnly: boolean): void;
}

/** Side-panel tab showing full-height live Multi-Agent & Background Processes monitor. */
export function createActivityPanelView(cb: ActivityCallbacks): ActivityPanelView {
  let subagents: SubagentSummary[] = [];
  let jobs: BackgroundJob[] = [];
  let readOnly = false;
  const expandedJobs = new Set<string>();
  const body = h("div", { class: "ai-act-panel-body" });

  const view: ActivityPanelView = {
    key: "activity",
    title: "Agents & Processes",
    badge: { text: "", tone: "blue", icon: "activity" },
    where: "Parallel subagents & background processes",
    label: "",
    tools: null,
    actions: [],
    body,
    spec: () => ({ t: "activity" }),
    dispose() {
      body.replaceChildren();
    },
    update(nextSubs, nextJobs, ro) {
      subagents = nextSubs;
      jobs = nextJobs;
      readOnly = ro;
      render();
    },
  };

  function render(): void {
    const running =
      subagents.filter((s) => s.running).length + jobs.filter((j) => j.status === "running").length;
    view.label = running > 0 ? `${running} running` : `${subagents.length + jobs.length} total`;
    view.changed?.();
    if (!subagents.length && !jobs.length) {
      body.replaceChildren(
        h(
          "p",
          { class: "small muted ai-act-empty" },
          "No subagents or background processes in this chat yet. Ask AI Agent to split work across parallel agents or run a long command in the background.",
        ),
      );
      return;
    }
    const sections: HTMLElement[] = [];
    if (subagents.length) {
      sections.push(
        h("div", { class: "ai-act-section-title" }, `Subagents (${subagents.length})`),
        ...subagents.map((s) => renderSubagentItem(s, readOnly, cb)),
      );
    }
    if (jobs.length) {
      sections.push(
        h("div", { class: "ai-act-section-title" }, `Background processes (${jobs.length})`),
        ...jobs.map((j) => renderJobItem(j, readOnly, cb, expandedJobs, () => render())),
      );
    }
    body.replaceChildren(...sections);
  }

  render();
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
