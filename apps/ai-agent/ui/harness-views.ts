// DeepSeek Harness-style live Trajectory & Statistics views (100% real-time).

import { h } from "../../core/dom";
import { iconSvg } from "../../core/icons";
import { formatEstimate } from "./usage";
import {
  ARTIFACT_KINDS,
  TOOL_INFO,
  formatElapsed,
  formatTokens,
  messageText,
  toolArgument,
  toolBlocks,
  type BackgroundJob,
  type ConversationDetail,
  type Message,
  type SubagentSummary,
} from "./model";

export interface HarnessViewCallbacks {
  onInspectSubagent(sub: SubagentSummary): void;
  onOpenSubagent(conversationId: string): void;
  onStopSubagent(subagentId: string): void;
  onMessageSubagent(subagentId: string, message: string): void;
  onPromoteSubagent(sub: SubagentSummary): void;
  onKillJob(jobId: string): void;
  onOpenArtifact(conversationId: string, callId: string): void;
}

export interface LiveHarnessView {
  el: HTMLElement;
  update(detail: ConversationDetail | null, isAdmin: boolean): void;
  dispose(): void;
}

function statusClass(status: string): string {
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

function statusText(status: string): string {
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

function reasoningOf(msg: Message): string {
  const parts: string[] = [];
  for (const b of msg.content) {
    if (b.type === "reasoning" && b.text.trim()) parts.push(b.text.trim());
  }
  return parts.join("\n");
}

function compact(text: string, max: number): string {
  const s = text.trim();
  if (s.length <= max) return s;
  return `${s.slice(0, max - 1)}…`;
}

export function createTrajectoryView(cb: HarnessViewCallbacks): LiveHarnessView {
  let latest: ConversationDetail | null = null;
  let admin = false;
  let filter: "all" | "subagents" | "tools" | "jobs" = "all";
  let raf = 0;
  let lastSig = "";

  const filterBar = h("div", { class: "ai-harness-toolbar" });
  const listEl = h("div", { class: "ai-traj-list" });
  const el = h("div", { class: "ai-harness-view ai-traj-view hidden" }, filterBar, listEl);

  const timer = window.setInterval(() => {
    if (el.classList.contains("hidden") || !latest) return;
    const anyLive =
      latest.conversation.running ||
      (latest.subagents ?? []).some((s) => s.running) ||
      (latest.jobs ?? []).some((j) => j.status === "running");
    if (anyLive) scheduleRender();
  }, 1000);

  function scheduleRender(): void {
    if (raf) return;
    raf = window.requestAnimationFrame(() => {
      raf = 0;
      renderNow();
    });
  }

  function renderSubagentBranch(sub: SubagentSummary, readOnly: boolean): HTMLElement {
    const elapsed = sub.running
      ? formatElapsed(Math.max(0, Date.now() - sub.createdAt))
      : formatElapsed(sub.elapsedMs ?? Math.max(0, sub.updatedAt - sub.createdAt));
    const tokens = (sub.inputTokens ?? 0) + (sub.outputTokens ?? 0);
    const isMain = sub.kind === "main" || Boolean(sub.promotedAgentId);
    const kindBadge = h(
      "span",
      { class: `ai-kind-pill ${isMain ? "is-main" : "is-temp"}` },
      isMain ? "Main Agent" : "Temporary",
    );

    const actions: Array<HTMLElement | null> = [
      h(
        "button",
        {
          class: "btn btn-ghost btn-sm",
          type: "button",
          title: "Inspect live in side panel",
          onClick: () => cb.onInspectSubagent(sub),
        },
        iconSvg("eye", 12),
        h("span", {}, "Inspect"),
      ),
      h(
        "button",
        {
          class: "btn btn-ghost btn-sm",
          type: "button",
          title: "Open as full chat",
          onClick: () => cb.onOpenSubagent(sub.conversationId),
        },
        iconSvg("external", 12),
        h("span", {}, "Chat"),
      ),
      !readOnly && admin && !isMain
        ? h(
            "button",
            {
              class: "btn btn-ghost btn-sm ai-promote-btn",
              type: "button",
              title: "Save this temporary subagent to Main Agents so you can reuse it in any conversation",
              onClick: () => cb.onPromoteSubagent(sub),
            },
            iconSvg("plus", 12),
            h("span", {}, "Save to Main"),
          )
        : null,
      !readOnly && sub.running
        ? h(
            "button",
            {
              class: "btn btn-ghost btn-sm ai-act-stop",
              type: "button",
              onClick: () => cb.onStopSubagent(sub.id),
            },
            iconSvg("stop", 12),
            h("span", {}, "Stop"),
          )
        : null,
    ];

    const meta: string[] = [elapsed];
    if (sub.model) meta.push(sub.model);
    if (tokens > 0) meta.push(`${formatTokens(tokens)} tok`);
    if (sub.toolCount && sub.toolCount > 0) meta.push(`${sub.toolCount} tool${sub.toolCount === 1 ? "" : "s"}`);
    if (sub.estimatedCost && sub.estimatedCost > 0) meta.push(formatEstimate(sub.estimatedCost));

    const artChips = sub.artifacts.map((art) =>
      h(
        "button",
        {
          class: "ai-act-art-chip",
          type: "button",
          onClick: () => cb.onOpenArtifact(sub.conversationId, art.callId),
        },
        iconSvg(ARTIFACT_KINDS[art.kind]?.icon ?? "compose", 12),
        h("span", {}, art.title),
      ),
    );

    return h(
      "div",
      { class: `ai-traj-node ai-traj-subagent ${statusClass(sub.status)}` },
      h("div", { class: "ai-traj-rail" }, h("span", { class: `ai-act-dot ${statusClass(sub.status)}` })),
      h(
        "div",
        { class: "ai-traj-card" },
        h(
          "div",
          { class: "ai-traj-head" },
          iconSvg("users", 14),
          h("strong", { class: "ai-traj-title" }, sub.name || "Subagent"),
          kindBadge,
          h("span", { class: `ai-act-badge ${statusClass(sub.status)}` }, statusText(sub.status)),
          sub.activeTool
            ? h("span", { class: "ai-traj-tool-pill" }, iconSvg("activity", 11), h("span", {}, sub.activeTool))
            : null,
          h("span", { class: "ai-traj-meta small muted" }, meta.join(" · ")),
          h("div", { class: "ai-act-actions" }, ...actions),
        ),
        sub.task ? h("div", { class: "ai-traj-task small muted" }, sub.task) : null,
        sub.reasoningPreview
          ? h("div", { class: "ai-traj-reasoning small muted" }, `Thinking: ${sub.reasoningPreview}`)
          : null,
        sub.error
          ? h("div", { class: "ai-act-error small" }, sub.error)
          : sub.preview
            ? h("div", { class: "ai-traj-body small" }, sub.preview)
            : sub.running
              ? h("div", { class: "ai-traj-body small muted" }, "Streaming response…")
              : null,
        artChips.length ? h("div", { class: "ai-act-arts" }, ...artChips) : null,
      ),
    );
  }

  function renderJobNode(job: BackgroundJob, readOnly: boolean): HTMLElement {
    const elapsed =
      job.status === "running"
        ? formatElapsed(Math.max(0, Date.now() - job.startedAt))
        : formatElapsed(job.elapsedMs);
    const metaParts = [elapsed];
    if (job.exitCode !== null && job.exitCode !== undefined) metaParts.push(`exit ${job.exitCode}`);
    const outText = (job.output || job.preview || job.error || "").trim();

    return h(
      "div",
      { class: `ai-traj-node ai-traj-job ${statusClass(job.status)}` },
      h("div", { class: "ai-traj-rail" }, h("span", { class: `ai-act-dot ${statusClass(job.status)}` })),
      h(
        "div",
        { class: "ai-traj-card" },
        h(
          "div",
          { class: "ai-traj-head" },
          iconSvg("terminal", 14),
          h("span", { class: "ai-act-kind" }, job.id),
          h("strong", { class: "ai-traj-title" }, job.label || job.command),
          h("span", { class: `ai-act-badge ${statusClass(job.status)}` }, statusText(job.status)),
          h("span", { class: "ai-traj-meta small muted" }, metaParts.join(" · ")),
          !readOnly && job.status === "running"
            ? h(
                "div",
                { class: "ai-act-actions" },
                h(
                  "button",
                  {
                    class: "btn btn-ghost btn-sm ai-act-stop",
                    type: "button",
                    onClick: () => cb.onKillJob(job.id),
                  },
                  iconSvg("stop", 12),
                  h("span", {}, "Kill"),
                ),
              )
            : null,
        ),
        outText ? h("pre", { class: "ai-act-log" }, compact(outText, 1200)) : null,
      ),
    );
  }

  function renderNow(): void {
    const subs = latest?.subagents ?? [];
    const jobs = latest?.jobs ?? [];
    const msgs = latest?.messages ?? [];
    const readOnly = Boolean(latest?.readOnly);

    const anyLive = Boolean(
      latest &&
        (latest.conversation.running ||
          subs.some((s) => s.running) ||
          jobs.some((j) => j.status === "running")),
    );
    const sig = JSON.stringify({
      id: latest?.conversation.id ?? null,
      filter,
      readOnly,
      admin,
      tick: anyLive ? Math.floor(Date.now() / 1000) : 0,
      msgs: msgs.map((m) => `${m.id}:${m.status}:${m.content.length}:${m.outputTokens}`),
      subs: subs.map((s) => `${s.id}:${s.status}:${s.running}:${s.messageCount}:${s.toolCount ?? 0}:${s.updatedAt}`),
      jobs: jobs.map((j) => `${j.id}:${j.status}:${j.outputBytes ?? 0}`),
    });
    if (sig === lastSig) return;
    lastSig = sig;

    const prevElTop = el.scrollTop;
    const prevListTop = listEl.scrollTop;
    const openSummaries = new Set<string>();
    for (const det of listEl.querySelectorAll<HTMLDetailsElement>("details[open]")) {
      const sum = det.querySelector("summary")?.textContent?.trim();
      if (sum) openSummaries.add(sum);
    }

    const pills: Array<{ id: typeof filter; label: string }> = [
      { id: "all", label: "All events" },
      { id: "subagents", label: `Subagents (${subs.length})` },
      { id: "tools", label: "Tool calls" },
      { id: "jobs", label: `Background jobs (${jobs.length})` },
    ];
    filterBar.replaceChildren(
      h(
        "div",
        { class: "ai-harness-filters" },
        ...pills.map((p) =>
          h(
            "button",
            {
              class: `ai-filter-pill${filter === p.id ? " is-active" : ""}`,
              type: "button",
              ariaPressed: filter === p.id,
              onClick: () => {
                filter = p.id;
                renderNow();
              },
            },
            p.label,
          ),
        ),
      ),
      h(
        "span",
        { class: "ai-live-indicator small muted" },
        h("span", { class: "ai-act-dot is-done" }),
        h("span", {}, "Live"),
      ),
    );

    if (!latest) {
      listEl.replaceChildren(
        h("p", { class: "ai-harness-empty small muted" }, "Start a conversation to watch its live execution trajectory."),
      );
      return;
    }

    const nodes: HTMLElement[] = [];

    if (filter === "subagents") {
      if (!subs.length) {
        listEl.replaceChildren(h("p", { class: "ai-harness-empty small muted" }, "No subagents spawned in this chat yet."));
        return;
      }
      for (const s of subs) nodes.push(renderSubagentBranch(s, readOnly));
      listEl.replaceChildren(...nodes);
      return;
    }

    if (filter === "jobs") {
      if (!jobs.length) {
        listEl.replaceChildren(h("p", { class: "ai-harness-empty small muted" }, "No background jobs in this chat yet."));
        return;
      }
      for (const j of jobs) nodes.push(renderJobNode(j, readOnly));
      listEl.replaceChildren(...nodes);
      return;
    }

    // Chronological unified view (turns + tool calls + spawned subagents + jobs).
    const shownSubs = new Set<string>();
    const shownJobs = new Set<string>();

    for (const msg of msgs) {
      if (filter === "all" && msg.role === "user") {
        const text = compact(messageText(msg), 240);
        nodes.push(
          h(
            "div",
            { class: "ai-traj-node ai-traj-user" },
            h("div", { class: "ai-traj-rail" }, h("span", { class: "ai-act-dot is-user" })),
            h(
              "div",
              { class: "ai-traj-card" },
              h("div", { class: "ai-traj-head" }, iconSvg("user", 13), h("strong", {}, "User prompt")),
              text ? h("div", { class: "ai-traj-body small" }, text) : null,
            ),
          ),
        );
        continue;
      }

      if (msg.role === "assistant") {
        const calls = toolBlocks(msg);
        const text = compact(messageText(msg), 280);
        const reasoning = compact(reasoningOf(msg), 180);

        if (filter === "all") {
          const tok = msg.inputTokens + msg.outputTokens;
          const metaParts: string[] = [];
          if (msg.model) metaParts.push(msg.model);
          if (tok > 0) metaParts.push(`${formatTokens(tok)} tok`);
          if (msg.estimatedCost && msg.estimatedCost > 0) metaParts.push(formatEstimate(msg.estimatedCost));
          nodes.push(
            h(
              "div",
              { class: `ai-traj-node ai-traj-assistant ${statusClass(msg.status)}` },
              h("div", { class: "ai-traj-rail" }, h("span", { class: `ai-act-dot ${statusClass(msg.status)}` })),
              h(
                "div",
                { class: "ai-traj-card" },
                h(
                  "div",
                  { class: "ai-traj-head" },
                  iconSvg("sparkle", 13),
                  h("strong", {}, "Main Agent"),
                  h("span", { class: `ai-act-badge ${statusClass(msg.status)}` }, statusText(msg.status)),
                  h("span", { class: "ai-traj-meta small muted" }, metaParts.join(" · ")),
                ),
                reasoning ? h("div", { class: "ai-traj-reasoning small muted" }, `Thinking: ${reasoning}`) : null,
                text ? h("div", { class: "ai-traj-body small" }, text) : null,
              ),
            ),
          );
        }

        for (const call of calls) {
          const info = TOOL_INFO[call.name];
          const arg = toolArgument(call);
          nodes.push(
            h(
              "div",
              { class: `ai-traj-node ai-traj-tool ${statusClass(call.status)}` },
              h("div", { class: "ai-traj-rail" }, h("span", { class: `ai-act-dot ${statusClass(call.status)}` })),
              h(
                "div",
                { class: "ai-traj-card" },
                h(
                  "div",
                  { class: "ai-traj-head" },
                  iconSvg(info?.icon ?? "terminal", 13),
                  h("strong", {}, info?.label ?? call.name),
                  h("span", { class: `ai-act-badge ${statusClass(call.status)}` }, statusText(call.status)),
                  arg ? h("span", { class: "ai-traj-arg small muted", title: arg }, compact(arg, 90)) : null,
                ),
                call.error ? h("div", { class: "ai-act-error small" }, call.error) : null,
              ),
            ),
          );

          // Inline linked subagent right under its spawn_agent tool call!
          if (filter === "all" && call.name === "spawn_agent" && call.output) {
            try {
              const parsed = JSON.parse(call.output) as { id?: string };
              const matched = parsed?.id ? subs.find((s) => s.id === parsed.id) : undefined;
              if (matched && !shownSubs.has(matched.id)) {
                shownSubs.add(matched.id);
                nodes.push(renderSubagentBranch(matched, readOnly));
              }
            } catch {
              /* non-json output */
            }
          }
          if (filter === "all" && (call.name === "start_background" || call.name === "run_command") && call.output) {
            try {
              const parsed = JSON.parse(call.output) as { jobId?: string };
              const matched = parsed?.jobId ? jobs.find((j) => j.id === parsed.jobId) : undefined;
              if (matched && !shownJobs.has(matched.id)) {
                shownJobs.add(matched.id);
                nodes.push(renderJobNode(matched, readOnly));
              }
            } catch {
              /* non-json output */
            }
          }
        }
      }
    }

    if (filter === "all") {
      // Any manually spawned subagents or jobs not tied to a tool call.
      for (const s of subs) {
        if (!shownSubs.has(s.id)) nodes.push(renderSubagentBranch(s, readOnly));
      }
      for (const j of jobs) {
        if (!shownJobs.has(j.id)) nodes.push(renderJobNode(j, readOnly));
      }
    }

    const restoreTrajectoryScroll = () => {
      if (openSummaries.size) {
        for (const det of listEl.querySelectorAll<HTMLDetailsElement>("details")) {
          const sum = det.querySelector("summary")?.textContent?.trim();
          if (sum && openSummaries.has(sum)) det.open = true;
        }
      }
      listEl.scrollTop = prevListTop;
      el.scrollTop = prevElTop;
    };

    if (!nodes.length) {
      listEl.replaceChildren(h("p", { class: "ai-harness-empty small muted" }, "No trajectory events yet."));
    } else {
      listEl.replaceChildren(...nodes);
    }
    restoreTrajectoryScroll();
  }

  return {
    el,
    update(detail, isAdmin) {
      latest = detail;
      admin = isAdmin;
      if (!el.classList.contains("hidden")) scheduleRender();
    },
    dispose() {
      window.clearInterval(timer);
      if (raf) window.cancelAnimationFrame(raf);
    },
  };
}

export function createStatisticsView(): LiveHarnessView {
  let latest: ConversationDetail | null = null;
  let raf = 0;
  let lastSig = "";

  const body = h("div", { class: "ai-stats-body" });
  const el = h("div", { class: "ai-harness-view ai-stats-view hidden" }, body);

  const timer = window.setInterval(() => {
    if (el.classList.contains("hidden") || !latest) return;
    const anyLive =
      latest.conversation.running ||
      (latest.subagents ?? []).some((s) => s.running) ||
      (latest.jobs ?? []).some((j) => j.status === "running");
    if (anyLive) scheduleRender();
  }, 1000);

  function scheduleRender(): void {
    if (raf) return;
    raf = window.requestAnimationFrame(() => {
      raf = 0;
      renderNow();
    });
  }

  function kpiCard(label: string, value: string, sub: string, icon: string): HTMLElement {
    return h(
      "div",
      { class: "ai-stat-card" },
      h("div", { class: "ai-stat-head" }, iconSvg(icon, 14), h("span", { class: "small muted" }, label)),
      h("div", { class: "ai-stat-val" }, value),
      h("div", { class: "ai-stat-sub small muted" }, sub),
    );
  }

  function renderNow(): void {
    if (!latest) {
      if (lastSig === "__empty__") return;
      lastSig = "__empty__";
      body.replaceChildren(
        h("p", { class: "ai-harness-empty small muted" }, "Start a conversation to view live token, cost, subagent, and tool statistics."),
      );
      return;
    }
    const msgs = latest.messages ?? [];
    const subs = latest.subagents ?? [];
    const jobs = latest.jobs ?? [];

    const sig = JSON.stringify({
      id: latest.conversation.id,
      title: latest.conversation.title,
      model: latest.conversation.model,
      running: latest.conversation.running,
      msgs: msgs.map((m) => `${m.id}:${m.role}:${m.inputTokens}:${m.outputTokens}:${m.cacheReadTokens ?? 0}:${m.estimatedCost ?? 0}:${m.content.length}`),
      subs: subs.map((s) => `${s.id}:${s.status}:${s.running}:${s.messageCount}:${s.toolCount ?? 0}:${s.inputTokens ?? 0}:${s.outputTokens ?? 0}:${s.estimatedCost ?? 0}`),
      jobs: jobs.map((j) => `${j.id}:${j.status}`),
    });
    if (sig === lastSig) return;
    lastSig = sig;

    const prevElTop = el.scrollTop;
    const prevBodyTop = body.scrollTop;
    const prevTables = Array.from(body.querySelectorAll<HTMLElement>(".ai-stat-table-wrap")).map((w) => ({
      left: w.scrollLeft,
      top: w.scrollTop,
    }));

    let mainIn = 0;
    let mainOut = 0;
    let mainCache = 0;
    let mainCost = 0;
    let mainTools = 0;
    let toolErrors = 0;
    const toolCounts = new Map<string, { count: number; errors: number }>();

    for (const m of msgs) {
      if (m.role !== "assistant") continue;
      mainIn += m.inputTokens;
      mainOut += m.outputTokens;
      mainCache += m.cacheReadTokens ?? 0;
      mainCost += m.estimatedCost ?? 0;
      for (const t of toolBlocks(m)) {
        mainTools += 1;
        const entry = toolCounts.get(t.name) ?? { count: 0, errors: 0 };
        entry.count += 1;
        if (t.status === "error" || t.status === "denied") {
          entry.errors += 1;
          toolErrors += 1;
        }
        toolCounts.set(t.name, entry);
      }
    }

    let subIn = 0;
    let subOut = 0;
    let subCache = 0;
    let subCost = 0;
    let subTools = 0;
    let runningSubs = 0;
    let mainKindSubs = 0;
    let tempKindSubs = 0;

    for (const s of subs) {
      subIn += s.inputTokens ?? 0;
      subOut += s.outputTokens ?? 0;
      subCache += s.cacheReadTokens ?? 0;
      subCost += s.estimatedCost ?? 0;
      subTools += s.toolCount ?? 0;
      if (s.running) runningSubs += 1;
      if (s.kind === "main" || s.promotedAgentId) mainKindSubs += 1;
      else tempKindSubs += 1;
    }

    const totalIn = mainIn + subIn;
    const totalOut = mainOut + subOut;
    const totalCache = mainCache + subCache;
    const totalTokens = totalIn + totalOut;
    const totalCost = mainCost + subCost;
    const totalTools = mainTools + subTools;
    const runningJobs = jobs.filter((j) => j.status === "running").length;

    const kpis = h(
      "div",
      { class: "ai-stat-grid" },
      kpiCard(
        "Total Tokens",
        formatTokens(totalTokens),
        `${formatTokens(totalIn)} in · ${formatTokens(totalOut)} out${totalCache ? ` · ${formatTokens(totalCache)} cached` : ""}`,
        "gauge",
      ),
      kpiCard(
        "Estimated Cost",
        totalCost > 0 ? formatEstimate(totalCost) : "$0.00",
        subCost > 0 ? `Main ${formatEstimate(mainCost)} · Subagents ${formatEstimate(subCost)}` : "Estimated at API list prices",
        "sparkle",
      ),
      kpiCard(
        "Subagents",
        runningSubs > 0 ? `${runningSubs} / ${subs.length} live` : String(subs.length),
        `${mainKindSubs} Main · ${tempKindSubs} Temporary`,
        "users",
      ),
      kpiCard(
        "Background Jobs",
        runningJobs > 0 ? `${runningJobs} / ${jobs.length} live` : String(jobs.length),
        `${jobs.filter((j) => j.status === "done").length} done · ${jobs.filter((j) => j.status === "error").length} failed`,
        "terminal",
      ),
      kpiCard(
        "Tool Calls",
        String(totalTools),
        toolErrors > 0 ? `${toolErrors} errors/denied` : "All healthy",
        "activity",
      ),
      kpiCard(
        "Messages",
        String(msgs.length + subs.reduce((acc, s) => acc + s.messageCount, 0)),
        `${msgs.length} main · ${subs.reduce((acc, s) => acc + s.messageCount, 0)} in subagents`,
        "compose",
      ),
    );

    // Participant breakdown table (Main chat + each subagent).
    const rows: HTMLElement[] = [
      h(
        "tr",
        {},
        h("td", {}, h("strong", {}, latest.conversation.title || "Main chat")),
        h("td", {}, h("span", { class: "ai-kind-pill is-main" }, "Parent")),
        h("td", { class: "small muted" }, latest.conversation.model || "—"),
        h("td", {}, h("span", { class: `ai-act-badge ${latest.conversation.running ? "is-running" : "is-done"}` }, latest.conversation.running ? "Running" : "Idle")),
        h("td", { class: "num" }, String(msgs.length)),
        h("td", { class: "num" }, String(mainTools)),
        h("td", { class: "num" }, formatTokens(mainIn + mainOut)),
        h("td", { class: "num" }, mainCost > 0 ? formatEstimate(mainCost) : "—"),
      ),
      ...subs.map((s) => {
        const isMain = s.kind === "main" || Boolean(s.promotedAgentId);
        const tok = (s.inputTokens ?? 0) + (s.outputTokens ?? 0);
        return h(
          "tr",
          {},
          h("td", {}, h("strong", {}, s.name)),
          h("td", {}, h("span", { class: `ai-kind-pill ${isMain ? "is-main" : "is-temp"}` }, isMain ? "Main" : "Temp")),
          h("td", { class: "small muted" }, s.model || "—"),
          h("td", {}, h("span", { class: `ai-act-badge ${statusClass(s.status)}` }, statusText(s.status))),
          h("td", { class: "num" }, String(s.messageCount)),
          h("td", { class: "num" }, String(s.toolCount ?? 0)),
          h("td", { class: "num" }, formatTokens(tok)),
          h("td", { class: "num" }, s.estimatedCost && s.estimatedCost > 0 ? formatEstimate(s.estimatedCost) : "—"),
        );
      }),
    ];

    const tableSection = h(
      "div",
      { class: "ai-stat-section" },
      h("h3", { class: "ai-stat-section-title" }, "Agent Team Breakdown"),
      h(
        "div",
        { class: "ai-stat-table-wrap" },
        h(
          "table",
          { class: "ai-stat-table" },
          h(
            "thead",
            {},
            h(
              "tr",
              {},
              h("th", {}, "Agent"),
              h("th", {}, "Type"),
              h("th", {}, "Model"),
              h("th", {}, "Status"),
              h("th", { class: "num" }, "Msgs"),
              h("th", { class: "num" }, "Tools"),
              h("th", { class: "num" }, "Tokens"),
              h("th", { class: "num" }, "Cost"),
            ),
          ),
          h("tbody", {}, ...rows),
        ),
      ),
    );

    const sortedTools = [...toolCounts.entries()].sort((a, b) => b[1].count - a[1].count);
    const toolSection = sortedTools.length
      ? h(
          "div",
          { class: "ai-stat-section" },
          h("h3", { class: "ai-stat-section-title" }, "Tool Invocations (Main Chat)"),
          h(
            "div",
            { class: "ai-stat-tools-grid" },
            ...sortedTools.map(([name, info]) =>
              h(
                "div",
                { class: "ai-stat-tool-chip" },
                iconSvg(TOOL_INFO[name]?.icon ?? "terminal", 13),
                h("span", { class: "ai-stat-tool-name" }, TOOL_INFO[name]?.label ?? name),
                h("strong", { class: "ai-stat-tool-count" }, String(info.count)),
                info.errors > 0 ? h("span", { class: "ai-act-error small" }, `(${info.errors} err)`) : null,
              ),
            ),
          ),
        )
      : null;

    const sections: HTMLElement[] = [
      h(
        "div",
        { class: "ai-harness-toolbar" },
        h("span", { class: "small muted" }, "Real-time conversation & multi-agent telemetry"),
        h("span", { class: "ai-live-indicator small muted" }, h("span", { class: "ai-act-dot is-done" }), h("span", {}, "Live")),
      ),
      kpis,
      tableSection,
    ];
    if (toolSection) sections.push(toolSection);
    body.replaceChildren(...sections);
    const nextTables = body.querySelectorAll<HTMLElement>(".ai-stat-table-wrap");
    prevTables.forEach((pos, idx) => {
      const wrap = nextTables[idx];
      if (!wrap) return;
      wrap.scrollLeft = pos.left;
      wrap.scrollTop = pos.top;
    });
    body.scrollTop = prevBodyTop;
    el.scrollTop = prevElTop;
  }

  return {
    el,
    update(detail) {
      latest = detail;
      if (!el.classList.contains("hidden")) scheduleRender();
    },
    dispose() {
      window.clearInterval(timer);
      if (raf) window.cancelAnimationFrame(raf);
    },
  };
}
