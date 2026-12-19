// `@` mention autocomplete popover for RAST AI's chat box:
// Typing `@` (or clicking the `@` button) fuzzy-searches workspace files,
// folders, and configured agents. Picking an entry removes the `@query` token
// and adds a removable context chip to the composer's context strip.

import type { AppContext } from "../../core/app";
import { h } from "../../core/dom";
import { fileIcon, iconSvg } from "../../core/icons";
import type { FileEntry } from "../../core/types";
import type { MentionChip } from "./composer-state";
import { agentAvatar } from "./marks";
import type { PublicAgent } from "./model";
import { stationPath, workspaceFolder } from "./workspaces";

export interface MentionScope {
  place: "files" | "server";
  /** Folder path inside `place` (e.g. `/` or `/projects/site` or `/srv/app`). */
  root: string;
  /** Human label for header hint. */
  label: string;
}

export interface MentionMenu {
  el: HTMLElement;
  /** Inspect textarea value + selection and open/filter/close accordingly. */
  update(): void;
  /** Handle keyboard navigation; returns true if the menu consumed the key. */
  keydown(event: KeyboardEvent): boolean;
  /** Programmatically open from the `@` button (inserting `@` if absent). */
  openFromButton(): void;
  isOpen(): boolean;
  close(): void;
}

interface MentionCandidate {
  group: "files" | "agents";
  chip: MentionChip;
  subtitle: string;
  icon: string;
}

/** Detect an active `@query` token immediately before `caret`. */
export function activeMentionToken(
  value: string,
  caret: number,
): { start: number; end: number; query: string } | null {
  const before = value.slice(0, caret);
  const match = /(?:^|\s)@([^\s@]*)$/.exec(before);
  if (!match) return null;
  const query = match[1] ?? "";
  const atPos = before.lastIndexOf("@");
  if (atPos < 0) return null;
  return { start: atPos, end: caret, query };
}

function relativeDisplay(fullPath: string, root: string): string {
  if (root === "/" || !fullPath.startsWith(root)) return fullPath;
  const rest = fullPath.slice(root.length).replace(/^\/+/, "");
  return rest || fullPath;
}

function parentDir(path: string): string {
  const clean = path.replace(/\/+$/, "");
  const slash = clean.lastIndexOf("/");
  return slash <= 0 ? "/" : clean.slice(0, slash);
}

export function createMentionMenu(
  ctx: AppContext,
  options: {
    input: HTMLTextAreaElement;
    scope: () => MentionScope;
    agents: () => PublicAgent[];
    onPick: (chip: MentionChip) => void;
  },
): MentionMenu {
  const { input } = options;
  const el = h("div", { class: "ai-mentions hidden", role: "listbox", ariaLabel: "Mention files or agents" });
  let candidates: MentionCandidate[] = [];
  let active = 0;
  let userMoved = false;
  let dismissedAt: string | null = null;
  let loading = false;
  let fetchToken = 0;
  let timer = 0;

  function isOpen(): boolean {
    return !el.classList.contains("hidden");
  }

  function close(): void {
    if (timer) {
      window.clearTimeout(timer);
      timer = 0;
    }
    fetchToken += 1;
    el.classList.add("hidden");
    input.removeAttribute("aria-activedescendant");
    candidates = [];
    userMoved = false;
    loading = false;
  }

  function paint(): void {
    const scope = options.scope();
    const nodes: HTMLElement[] = [];

    if (!candidates.length) {
      nodes.push(
        h(
          "div",
          { class: "ai-mention-empty small muted" },
          loading ? `Searching ${scope.label}…` : "No matching files, folders, or agents.",
        ),
      );
      el.replaceChildren(...nodes);
      input.removeAttribute("aria-activedescendant");
      return;
    }

    let lastGroup: string | null = null;
    candidates.forEach((cand, i) => {
      if (cand.group !== lastGroup) {
        lastGroup = cand.group;
        nodes.push(
          h(
            "div",
            { class: "ai-mention-group", role: "presentation" },
            cand.group === "files" ? `Files & Folders · ${scope.label}` : "Agents",
          ),
        );
      }
      const isAct = i === active;
      const row = h(
        "div",
        {
          class: `ai-mention-item${isAct ? " is-active" : ""}`,
          role: "option",
          id: `ai-mention-${i}`,
          ariaSelected: isAct,
        },
        cand.chip.kind === "agent"
          ? agentAvatar(cand.chip.label, 18)
          : h("span", { class: `ai-mention-icon is-${cand.chip.kind}` }, iconSvg(cand.icon, 14)),
        h("span", { class: "ai-mention-name" }, cand.chip.label),
        cand.subtitle ? h("span", { class: "ai-mention-path" }, cand.subtitle) : null,
      );
      row.addEventListener("pointermove", () => {
        if (active !== i) {
          active = i;
          userMoved = true;
          paint();
        }
      });
      row.addEventListener("pointerdown", (event) => {
        event.preventDefault();
        pick(cand);
      });
      nodes.push(row);
    });

    el.replaceChildren(...nodes);
    input.setAttribute("aria-activedescendant", `ai-mention-${active}`);
    el.querySelector(".is-active")?.scrollIntoView({ block: "nearest" });
  }

  function pick(cand: MentionCandidate): void {
    const token = activeMentionToken(input.value, input.selectionStart ?? input.value.length);
    close();
    if (token) {
      const before = input.value.slice(0, token.start);
      const after = input.value.slice(token.end);
      // Avoid double spaces when stripping `@token` between words.
      const glue = before.endsWith(" ") && after.startsWith(" ") ? after.slice(1) : after;
      input.value = `${before}${glue}`;
      const nextPos = before.length;
      input.setSelectionRange(nextPos, nextPos);
      input.dispatchEvent(new Event("input"));
    }
    options.onPick(cand.chip);
    input.focus();
  }

  async function fetchCandidates(query: string, token: number): Promise<void> {
    const scope = options.scope();
    const q = query.trim();
    const qLower = q.toLowerCase();

    // 1. Agents matching the query (instant, local)
    const agentMatches: MentionCandidate[] = options
      .agents()
      .filter((a) => !qLower || a.name.toLowerCase().includes(qLower) || a.description.toLowerCase().includes(qLower))
      .slice(0, 6)
      .map((a) => ({
        group: "agents",
        chip: {
          id: `agent:${a.id}`,
          kind: "agent",
          label: a.name,
          agentId: a.id,
        },
        subtitle: a.model || a.description || "Agent",
        icon: "sparkle",
      }));

    // Show local agent hits immediately while file results load.
    if (agentMatches.length && !candidates.length) {
      candidates = agentMatches;
      active = 0;
      paint();
    }

    // 2. Files & folders in scope
    let entries: FileEntry[] = [];
    try {
      if (scope.place === "server") {
        // Server folders filter by name on GET /api/files (never /api/files/search).
        let dir = scope.root || "/";
        let leaf = q;
        const lastSlash = q.lastIndexOf("/");
        if (lastSlash >= 0) {
          const sub = q.slice(0, lastSlash).replace(/^\/+/, "");
          leaf = q.slice(lastSlash + 1);
          if (sub) dir = dir === "/" ? `/${sub}` : `${dir.replace(/\/+$/, "")}/${sub}`;
        }
        const params = new URLSearchParams({ path: stationPath("server", dir), perPage: "25" });
        if (leaf) params.set("q", leaf);
        const res = await ctx.api.get<{ items?: FileEntry[] }>(`/api/files?${params}`);
        entries = res.items ?? [];
      } else if (!q) {
        const params = new URLSearchParams({ path: scope.root || "/", perPage: "25" });
        const res = await ctx.api.get<{ items?: FileEntry[] }>(`/api/files?${params}`);
        entries = res.items ?? [];
      } else {
        const params = new URLSearchParams({ path: scope.root || "/", q, perPage: "20" });
        const res = await ctx.api.get<{ items?: FileEntry[] }>(`/api/files/search?${params}`);
        entries = res.items ?? [];
      }
    } catch {
      entries = [];
    }

    if (token !== fetchToken) return;
    loading = false;

    const fileMatches: MentionCandidate[] = entries.slice(0, 18).map((entry) => {
      const normalized = scope.place === "server" ? workspaceFolder("server", entry.path) : entry.path;
      const isDir = entry.kind === "dir";
      const rel = relativeDisplay(normalized, scope.root);
      const dirHint = parentDir(rel);
      return {
        group: "files",
        chip: {
          id: `${scope.place}:${normalized}`,
          kind: isDir ? "folder" : "file",
          label: isDir ? `${entry.name}/` : entry.name,
          path: normalized,
          place: scope.place,
        },
        subtitle: dirHint === "/" && rel === entry.name ? (scope.place === "server" ? normalized : "") : dirHint,
        icon: fileIcon(entry),
      };
    });

    const prevId = userMoved ? candidates[active]?.chip.id : undefined;
    candidates = [...fileMatches, ...agentMatches];
    const kept = prevId ? candidates.findIndex((c) => c.chip.id === prevId) : -1;
    active = kept >= 0 ? kept : 0;
    paint();
  }

  function update(): void {
    const token = activeMentionToken(input.value, input.selectionStart ?? input.value.length);
    if (!token) {
      dismissedAt = null;
      close();
      return;
    }
    const sig = `${token.start}:${token.query}`;
    if (dismissedAt === sig) {
      close();
      return;
    }
    el.classList.remove("hidden");
    loading = true;
    paint();
    if (timer) window.clearTimeout(timer);
    const seq = ++fetchToken;
    timer = window.setTimeout(() => {
      timer = 0;
      void fetchCandidates(token.query, seq);
    }, 110);
  }

  function openFromButton(): void {
    dismissedAt = null;
    input.focus();
    const pos = input.selectionStart ?? input.value.length;
    const existing = activeMentionToken(input.value, pos);
    if (!existing) {
      const before = input.value.slice(0, pos);
      const needsSpace = before.length > 0 && !/\s$/.test(before);
      const insert = needsSpace ? " @" : "@";
      input.setRangeText(insert, pos, input.selectionEnd ?? pos, "end");
      input.dispatchEvent(new Event("input"));
    } else {
      update();
    }
  }

  function keydown(event: KeyboardEvent): boolean {
    if (!isOpen() || event.isComposing) return false;
    switch (event.key) {
      case "ArrowDown":
        if (!candidates.length) return false;
        active = (active + 1) % candidates.length;
        userMoved = true;
        break;
      case "ArrowUp":
        if (!candidates.length) return false;
        active = (active - 1 + candidates.length) % candidates.length;
        userMoved = true;
        break;
      case "Enter":
      case "Tab": {
        if (event.shiftKey || !candidates.length) return false;
        const cand = candidates[active];
        if (cand) pick(cand);
        event.preventDefault();
        event.stopPropagation();
        return true;
      }
      case "Escape": {
        const token = activeMentionToken(input.value, input.selectionStart ?? input.value.length);
        dismissedAt = token ? `${token.start}:${token.query}` : null;
        close();
        event.preventDefault();
        event.stopPropagation();
        return true;
      }
      default:
        return false;
    }
    event.preventDefault();
    event.stopPropagation();
    paint();
    return true;
  }

  input.addEventListener("blur", () => close());
  input.addEventListener("click", () => update());

  return { el, update, keydown, openFromButton, isOpen, close };
}
