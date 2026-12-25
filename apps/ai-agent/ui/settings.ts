// RAST AI settings, for administrators: tiles for providers, agents, skills,
// tools (web search), limits, everyone's chats, model prices, usage and their
// memory; each opens its own page. Other accounts get only their memory.

import type { AppContext } from "../../core/app";
import { appendChildren, h } from "../../core/dom";
import { switchControl } from "../../core/components";
import { formatBytes, relativeTime } from "../../core/format";
import { iconSvg } from "../../core/icons";
import { confirmDialog, copyText, errorMessage, modal } from "../../core/ui";
import { agentAvatar, providerMark } from "./marks";
import { dailyChart, formatEstimate, usageCard, usageModels, usageTotals } from "./usage";
import { quotaTable } from "./quota";
import { createAgentDesk, type DeskData } from "./agents-page";
import {
  allowanceLimits,
  formatTokens,
  formatPrice,
  formatUsd,
  priceRules,
  planLabel,
  groupKinds,
  type Price,
  type PriceListing,
  type PricedModel,
  type Prices,
  type UsageDetail,
  type UsageRow,
  type ProviderKind,
  type SignInDone,
  type SignInFlow,
  type SignInPoll,
  type SignInStarted,
  type AdminProvider,
  type ProviderAccount,
  type QuotaAccount,
  type QuotaOverview,
  type Rotation,
  accountState,
  countedBars,
  leftTone,
  parseTokens,
  resetIn,
  type CountedBar,
  type KeptLimits,
  type Conversation,
  type LimitRule,
  type Overview,
  type SearchSettings,
  type Skill,
  type Library,
  madeLabel,
  type TopRecommendation,
  liveQuota,
  quotaTone,
  shortWindowName,
  windowLeft,
  type QuotaWindow,
  type MemoryItem,
  type MemoryView,
  type Space,
  type GithubStarted,
  type GithubView,
  DEFAULT_FILE_LIMIT,
  UPLOAD_FOLDER,
  EFFORTS,
  PERMISSION_MODES,
  permissionMode,
  type ChatDefaults,
  type Effort,
} from "./model";

export interface SettingsView {
  refresh(): void;
  /** Open one of its pages (agents, skills, …). */
  open(page: "agents" | "skills"): void;
  destroy(): void;
}

type Page = "home" | "providers" | "provider" | "quota" | "agents" | "skills" | "tools" | "limits" | "chats" | "prices" | "usage" | "memory" | "github";
/** The pages everyone has: every account's agents and skills (theirs to
 * change when RAST AI made them for them), and their own memory and GitHub. */
const PERSONAL: ReadonlyArray<Page> = ["agents", "skills", "memory", "github"];

const PAGES: Array<{ id: Exclude<Page, "home" | "provider">; label: string; icon: string; hue: number }> = [
  { id: "providers", label: "Providers", icon: "database", hue: 212 },
  { id: "quota", label: "Quota", icon: "gauge", hue: 20 },
  { id: "agents", label: "Agents", icon: "sparkle", hue: 268 },
  { id: "skills", label: "Skills", icon: "layers", hue: 172 },
  { id: "tools", label: "Tools", icon: "terminal", hue: 32 },
  { id: "limits", label: "Limits", icon: "shield", hue: 145 },
  { id: "chats", label: "Chats", icon: "list", hue: 198 },
  { id: "prices", label: "Prices", icon: "tag", hue: 48 },
  { id: "usage", label: "Usage", icon: "activity", hue: 340 },
  { id: "memory", label: "Memory", icon: "memory", hue: 290 },
  { id: "github", label: "GitHub", icon: "github", hue: 230 },
];

/** The Providers page's sections (9router's: sign-in plans first). */
const PROVIDER_SECTIONS: Array<{ id: string; label: string; about: string }> = [
  { id: "plan", label: "Subscription plans", about: "Sign in with an account you pay for" },
  { id: "maker", label: "Model makers", about: "An API key from the lab" },
  { id: "gateway", label: "Gateways", about: "Many models behind one key" },
  { id: "fast", label: "Fast open models", about: "Open models on fast hardware" },
  { id: "local", label: "On your network", about: "Models on your own machines" },
  { id: "custom", label: "Custom compatible", about: "Any OpenAI- or Anthropic-compatible endpoint" },
];

/** What each page is for, under its title. */
const PAGE_HINTS: Partial<Record<Page, string>> = {
  providers: "Model providers and their accounts",
  quota: "What each account has left, from its provider",
  prices: "USD per million tokens, for estimates and limits",
  agents: "Specialists RAST AI starts for a job",
  skills: "Instructions RAST AI reads when they fit",
  tools: "What RAST AI may use, and how",
  memory: "What RAST AI remembers about you",
  limits: "Token limits per account, group or everyone",
  usage: "Tokens and estimated cost per account",
  chats: "Every account's chats",
  github: "Your GitHub account",
};

/** The settings menu beside the pages (everyone else sees the groups
 * without administrator pages). */
const NAV_GROUPS: Array<{ label: string; admin: boolean; pages: Array<Exclude<Page, "home" | "provider">> }> = [
  { label: "Models", admin: true, pages: ["providers", "quota", "prices"] },
  { label: "Assistant", admin: false, pages: ["agents", "skills", "tools", "memory"] },
  { label: "People", admin: true, pages: ["limits", "usage", "chats"] },
  { label: "Account", admin: false, pages: ["github"] },
];

const SEARCH_LABELS: Record<SearchSettings["kind"], string> = {
  "": "Off",
  brave: "Brave Search",
  tavily: "Tavily",
  searxng: "SearXNG",
};

/**
 * Codex's sign-in copy, used only when the server does not send the plan's
 * own (`site`/`callbackHint`/`risk` in GET /api/ai/admin/overview and in the
 * start response). It keeps the dialog worded exactly as it was before other
 * plans existed; the server's values win as soon as it has them.
 */
const CODEX_SITE = "ChatGPT";
const CODEX_CALLBACK_HINT = "http://localhost:1455/auth/callback?code=…";
const CODEX_RISK =
  "A ChatGPT plan is one person's: only you can chat with it here, and replies count toward your plan's Codex limits. Using a plan outside OpenAI's own apps is not officially supported; OpenAI may restrict the account.";

function numberOrNull(value: string): number | null {
  const trimmed = value.trim().replace(/[,_\s]/g, "");
  if (!trimmed) return null;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : NaN;
}

/** A form inside a modal: shows the server's refusal and stays open. */
function formError(status: HTMLElement, error: unknown): never {
  status.textContent = errorMessage(error);
  status.hidden = false;
  throw error instanceof Error ? error : new Error(String(error));
}

export function mountSettings(options: {
  ctx: AppContext;
  host: HTMLElement;
  /** Where the settings menu goes (the window's sidebar). */
  nav?: HTMLElement;
  /** Everyone else sees only their own pages (memory, GitHub). */
  isAdmin: boolean;
  onClose: () => void;
  onToggleSide?: () => void;
  onOptionsChanged?: () => void;
  onTryAgent?: (agentId: string) => void;
  chatDefaults?: () => ChatDefaults;
  onChatDefaultsChange?: (next: ChatDefaults) => void;
  openConversation: (id: string) => void;
}): SettingsView {
  const { ctx, host, isAdmin } = options;
  let page: Page = "home";
  /** What is drawn now (the page, and what is open in it). */
  let drawn = "";
  /** A GitHub sign-in in progress: stops its polling. */
  let stopGithubPoll: (() => void) | null = null;
  /** Usage: the account whose use is open (null: everyone's). */
  let usageUser: number | null = null;
  let overview: Overview | null = null;
  /** Every account's agents and skills, who made each and which are this
   * account's to change. */
  let library: Library | null = null;
  let disposed = false;
  // The Memory page: a group's memory (its id), or the account's own.
  let memoryGroup: number | null = null;
  /** Quota: its automatic refresh (0: off). */
  let quotaTimer = 0;
  let quotaAuto = false;
  /** Quota's filter: a provider kind, or every provider. */
  let quotaKind = "all";
  /** What the Quota page shows (redrawn when a row is hidden). */
  let quotaData: QuotaOverview | null = null;
  /** Skills filter state. */
  let skillQuery = "";
  let skillFilter: "all" | "auto" | "command" | "off" = "all";
  /** Prices built-in search state across reloads. */
  let priceBuiltinQuery = "";
  const stopQuotaTimer = (): void => {
    if (quotaTimer) window.clearInterval(quotaTimer);
    quotaTimer = 0;
  };
  const stops: Array<() => void> = [];
  const notifyOptionsChanged = (): void => {
    options.onOptionsChanged?.();
  };
  /** The Agents page: it keeps what is being written. */
  const agentDesk = createAgentDesk({
    ctx,
    isAdmin,
    reload: () => load(true),
    changed: notifyOptionsChanged,
    remove: (agent) => remove("agent", agent.name, `/api/ai/agents/${agent.id}`),
    ...(options.onTryAgent ? { tryAgent: options.onTryAgent } : {}),
    toTop: () => (body.scrollTop = 0),
  });
  function deskData(): DeskData | null {
    if (!isAdmin) return library && { agents: library.agents, tools: library.tools ?? [], skills: library.skills, providers: [], topModels: 0 };
    if (!overview) return null;
    return {
      agents: overview.agents.map((a) => ({ ...a, maker: makerOf(a.id, "agents"), mine: true })),
      tools: overview.tools ?? [],
      skills: overview.skills,
      providers: overview.providers,
      topModels: overview.topRecommendations?.length ?? 0,
    };
  }

  const sideToggle = options.onToggleSide
    ? h(
        "button",
        {
          class: "btn btn-ghost btn-icon btn-sm ai-side-toggle ai-set-side-toggle",
          type: "button",
          title: "Settings navigation",
          ariaLabel: "Toggle settings navigation",
          onClick: () => options.onToggleSide?.(),
        },
        iconSvg("menu", 16),
      )
    : null;
  const back = h("button", { class: "btn btn-ghost btn-sm ai-set-back", type: "button" }, iconSvg("arrowLeft", 15), h("span", {}, "Chats"));
  const title = h("h2", { class: "ai-set-title" }, "Settings");
  const hint = h("span", { class: "ai-set-subhead" });
  /** Providers: the one whose page is open, and the list's search and filter. */
  let providerId: string | null = null;
  let providerQuery = "";
  let providerFilter: "all" | "on" | "off" = "all";
  const actions = h("div", { class: "ai-set-actions" });
  const closeBtn = h(
    "button",
    {
      class: "btn btn-ghost btn-icon btn-sm ai-set-close",
      type: "button",
      title: "Close settings (Esc)",
      ariaLabel: "Close settings",
      onClick: () => options.onClose(),
    },
    iconSvg("close", 15),
  );
  const body = h("div", { class: "ai-set-body" });
  host.append(h("header", { class: "ai-set-head" }, sideToggle, back, h("div", { class: "ai-set-titles" }, title, hint), actions, closeBtn), body);
  back.addEventListener("click", () => {
    if (page === "home") options.onClose();
    else if (page === "provider") show("providers");
    else if (page === "usage" && usageUser !== null) {
      usageUser = null;
      render();
    } else show("home");
  });

  // Escape steps out of nested pages or closes Settings when no dialog/input is active.
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== "Escape" || host.classList.contains("hidden")) return;
    if (ctx.root.querySelector(".modal-backdrop, .dialog-backdrop, .popover")) return;
    const tag = (event.target as HTMLElement | null)?.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
    if (ctx.root.classList.contains("ai-side-open")) return;
    event.preventDefault();
    if (page === "provider") show("providers");
    else if (page === "usage" && usageUser !== null) {
      usageUser = null;
      render();
    } else options.onClose();
  };
  ctx.root.addEventListener("keydown", onKeyDown);
  stops.push(() => ctx.root.removeEventListener("keydown", onKeyDown));

  // Answers may come in another order than they were asked for: an older one
  // never replaces a newer one.
  let asked = 0;
  let answered = 0;
  async function load(forceRender = false): Promise<void> {
    const turn = (asked += 1);
    try {
      const [nextLibrary, nextOverview] = await Promise.all([
        ctx.api.get<Library>("/api/ai/library").catch(() => null),
        isAdmin ? ctx.api.get<Overview>("/api/ai/admin/overview") : null,
      ]);
      if (turn < answered) return;
      answered = turn;
      library = nextLibrary;
      overview = nextOverview;
    } catch (error) {
      // An agent being written stays where it is.
      if (page === "agents" && agentDesk.dirty()) ctx.toast.error(errorMessage(error));
      else body.replaceChildren(h("div", { class: "banner banner-error" }, errorMessage(error)));
      return;
    }
    if (disposed) return;
    const desk = deskData();
    if (!forceRender && page === "agents" && agentDesk.dirty() && desk) {
      renderNav();
      agentDesk.refresh(desk);
    } else render();
  }

  /** The settings menu in the sidebar: back to the chats, the overview,
   * then the pages by group with live count badges. */
  function renderNav(): void {
    const nav = options.nav;
    if (!nav) return;
    const current = page === "provider" ? "providers" : page;
    const badgeFor = (id: Page): string => {
      if (id === "providers" && overview) return overview.providers.length ? String(overview.providers.length) : "";
      if (id === "agents") {
        const n = isAdmin ? overview?.agents.length : library?.agents.length;
        return n ? String(n) : "";
      }
      if (id === "skills") {
        const n = isAdmin ? overview?.skills.length : library?.skills.length;
        return n ? String(n) : "";
      }
      if (id === "limits" && overview) return overview.limits.length ? String(overview.limits.length) : "";
      return "";
    };
    const pick = (id: Page) => {
      ctx.root.classList.remove("ai-side-open");
      show(id);
    };
    const item = (id: Page, label: string, icon: string, hue: number) => {
      const mark = h("span", { class: "ai-set-nav-icon" }, iconSvg(icon, 14));
      mark.style.setProperty("--tile-hue", String(hue));
      const count = badgeFor(id);
      const button = h(
        "button",
        { class: `ai-set-nav-item${current === id ? " is-active" : ""}`, type: "button", onClick: () => pick(id) },
        mark,
        h("span", { class: "ai-set-nav-text" }, label),
        count ? h("span", { class: "ai-set-nav-count" }, count) : null,
      );
      if (current === id) button.setAttribute("aria-current", "page");
      return button;
    };
    const groups = NAV_GROUPS.filter((g) => isAdmin || !g.admin).map((g) => {
      const pages = g.pages.filter((id) => isAdmin || PERSONAL.includes(id));
      return pages.length
        ? h(
            "div",
            { class: "ai-set-nav-group" },
            h("span", { class: "ai-set-nav-label" }, g.label),
            ...pages.map((id) => {
              const info = PAGES.find((p) => p.id === id)!;
              return item(id, info.label, info.icon, info.hue);
            }),
          )
        : null;
    });
    nav.replaceChildren(
      h(
        "button",
        {
          class: "ai-set-nav-back",
          type: "button",
          onClick: () => {
            ctx.root.classList.remove("ai-side-open");
            options.onClose();
          },
        },
        iconSvg("arrowLeft", 14),
        h("span", {}, "Back to chats"),
      ),
      item("home", "Overview", "grid", 220),
      ...groups.filter((g): g is HTMLDivElement => g !== null),
    );
  }

  function show(next: Page): void {
    page = next;
    usageUser = null;
    render();
    body.scrollTop = 0;
  }

  /** Where the page is now: how far it and its lists are scrolled, which
   * sections are open and which field is being typed in. The function it
   * gives puts that back once the page is drawn again. */
  function keepPlace(): (scrollOnly?: boolean) => void {
    const scrolled = () => Array.from(body.querySelectorAll<HTMLElement>(".ai-table-wrap, [data-keep-scroll]"));
    const top = body.scrollTop;
    const spots = scrolled().map((el) => ({ top: el.scrollTop, left: el.scrollLeft }));
    const open = Array.from(body.querySelectorAll("details")).map((d) => d.open);
    const active = (body.getRootNode() as Document | ShadowRoot).activeElement;
    const field = active instanceof HTMLElement && body.contains(active) ? active : null;
    const key = field?.dataset.keep;
    const typed = field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement ? [field.selectionStart, field.selectionEnd] : null;
    return (scrollOnly = false) => {
      if (!scrollOnly) {
        const details = body.querySelectorAll("details");
        if (details.length === open.length) details.forEach((d, i) => (d.open = open[i]!));
        const again = key ? Array.from(body.querySelectorAll<HTMLElement>("[data-keep]")).find((el) => el.dataset.keep === key) : undefined;
        if (again) {
          again.focus({ preventScroll: true });
          if (typed && (again instanceof HTMLInputElement || again instanceof HTMLTextAreaElement)) again.setSelectionRange(typed[0] ?? null, typed[1] ?? null);
        }
      }
      scrolled().forEach((el, i) => {
        const spot = spots[i];
        if (!spot) return;
        el.scrollTop = spot.top;
        el.scrollLeft = spot.left;
      });
      body.scrollTop = top;
    };
  }

  function render(): void {
    const now = [page, page === "provider" ? providerId : "", page === "usage" ? (usageUser ?? "") : ""].join(":");
    const samePage = drawn === now;
    drawn = now;
    const restoreScroll = samePage ? keepPlace() : () => undefined;
    // These two keep what they show until the new figures are there.
    const keeps = samePage && isAdmin && (page === "quota" || page === "prices") && Boolean(body.childElementCount);
    const label = PAGES.find((p) => p.id === page)?.label;
    title.textContent = page === "provider" ? (overview?.providers.find((p) => p.id === providerId)?.name ?? "Provider") : (label ?? "Settings");
    hint.textContent = page === "provider" ? (overview?.providers.find((p) => p.id === providerId)?.kindLabel ?? "") : (PAGE_HINTS[page] ?? "");
    const nested = page === "provider" || (page === "usage" && usageUser !== null);
    back.lastElementChild!.textContent = page === "home" ? "Chats" : page === "provider" ? "Providers" : page === "usage" && usageUser !== null ? "Usage" : "Settings";
    // With the menu beside the pages, Back is only for pages inside a page.
    back.classList.toggle("is-top", Boolean(options.nav) && !nested);
    renderNav();
    if (!keeps) actions.replaceChildren();
    if (page !== "quota") stopQuotaTimer();
    if (page !== "github") {
      stopGithubPoll?.();
      stopGithubPoll = null;
    }
    if (page === "memory") return void renderMemory(samePage ? body.scrollTop : 0);
    if (page === "github") {
      body.replaceChildren();
      return void renderGithub();
    }
    if (!keeps) body.replaceChildren();
    if (!isAdmin) {
      if (page === "agents") {
        renderAgents();
        restoreScroll();
        return;
      }
      if (page === "skills") {
        renderSkills();
        restoreScroll();
        return;
      }
      renderPersonalHome();
      restoreScroll();
      return;
    }
    if (!overview) {
      body.appendChild(h("div", { class: "ai-set-loading muted" }, "Loading…"));
      return;
    }
    switch (page) {
      case "home":
        renderHome(overview);
        restoreScroll();
        return;
      case "providers":
        renderProviders(overview);
        restoreScroll();
        return;
      case "provider":
        renderProvider(overview);
        restoreScroll();
        return;
      case "quota":
        // Codex plans are asked as the page opens (once a minute at most).
        return void renderQuota(undefined, true);
      case "agents":
        renderAgents();
        renderTopModels(overview);
        restoreScroll();
        return;
      case "skills":
        renderSkills();
        restoreScroll();
        return;
      case "tools":
        renderTools(overview);
        restoreScroll();
        return;
      case "limits":
        renderLimits(overview);
        restoreScroll();
        return;
      case "chats":
        void renderChats(overview).then(() => restoreScroll(true));
        restoreScroll();
        return;
      case "prices":
        return void renderPrices();
      case "usage":
        if (usageUser === null) {
          renderUsage(overview);
          restoreScroll();
          return;
        }
        return void renderUsageDetail(overview, usageUser).then(() => restoreScroll(true));
    }
  }

  // --------------------------------------------------------------- home
  function renderHome(data: Overview): void {
    const usedToday = data.usage.reduce((sum, u) => sum + u.today, 0);
    const spentToday = data.usage.reduce((sum, u) => sum + u.costToday, 0);
    const counts: Record<Exclude<Page, "home" | "provider">, string> = {
      providers: data.providers.length ? `${data.providers.length} connected` : "None yet",
      quota: quotaSummary(data.providers),
      agents: data.agents.length ? `${data.agents.length} agent${data.agents.length === 1 ? "" : "s"}` : "None yet",
      skills: data.skills.length ? `${data.skills.length} skill${data.skills.length === 1 ? "" : "s"}` : "None yet",
      tools: data.search.configured ? `Web search: ${SEARCH_LABELS[data.search.kind]}` : "Files, commands, web pages",
      limits: data.limits.length ? `${data.limits.length} rule${data.limits.length === 1 ? "" : "s"}` : "No limits",
      chats: "All accounts",
      prices: "Per model",
      usage: spentToday > 0 ? `${formatTokens(usedToday)} tokens · ${formatUsd(spentToday)} today` : `${formatTokens(usedToday)} tokens today`,
      memory: "What it remembers about you",
      github: "Your GitHub account",
    };
    // What each tile shows at a glance.
    const peek: Partial<Record<Exclude<Page, "home">, HTMLElement | null>> = {
      providers: data.providers.length
        ? h("span", { class: "ai-stack" }, ...data.providers.slice(0, 5).map((p) => providerMark(p.kind, 22)))
        : null,
      agents: data.agents.length ? h("span", { class: "ai-stack" }, ...data.agents.slice(0, 5).map((a) => agentAvatar(a.name, 22))) : null,
    };
    if (!data.providers.length) body.appendChild(connectFirst());
    else {
      // Compact live summary KPI strip across the key admin dimensions.
      const totalAccounts = data.providers.reduce((sum, p) => sum + Math.max(1, p.accounts?.length ?? 0), 0);
      const summaryItems: Array<{ label: string; value: string; sub: string; page: Exclude<Page, "home" | "provider">; tone?: "ok" | "muted" }> = [
        {
          label: "Providers",
          value: `${data.providers.length}`,
          sub: `${totalAccounts} account${totalAccounts === 1 ? "" : "s"} connected`,
          page: "providers",
          tone: "ok",
        },
        {
          label: "Library",
          value: `${data.agents.length} / ${data.skills.length}`,
          sub: `agents · skills`,
          page: "agents",
        },
        {
          label: "Usage today",
          value: formatTokens(usedToday),
          sub: spentToday > 0 ? `est. ${formatUsd(spentToday)}` : "tokens across accounts",
          page: "usage",
        },
        {
          label: "Web search",
          value: data.search.configured ? SEARCH_LABELS[data.search.kind] : "Off",
          sub: data.browser?.chrome ? "Chrome browser ready" : "Browser not installed",
          page: "tools",
          tone: data.search.configured ? "ok" : "muted",
        },
      ];
      body.appendChild(
        h(
          "div",
          { class: "ai-set-summary" },
          ...summaryItems.map((s) =>
            h(
              "button",
              { class: `ai-set-kpi${s.tone ? ` is-${s.tone}` : ""}`, type: "button", onClick: () => show(s.page) },
              h("span", { class: "ai-set-kpi-label" }, s.label),
              h("span", { class: "ai-set-kpi-val" }, s.value),
              h("span", { class: "ai-set-kpi-sub small muted" }, s.sub),
            ),
          ),
        ),
      );
    }
    // The tiles in the menu's groups.
    for (const group of NAV_GROUPS) {
      const grid = h("div", { class: "ai-tiles" });
      for (const id of group.pages) {
        const item = PAGES.find((p) => p.id === id)!;
        const icon = h("span", { class: "ai-tile-icon" }, iconSvg(item.icon, 18));
        icon.style.setProperty("--tile-hue", String(item.hue));
        grid.appendChild(
          h(
            "button",
            { class: "ai-tile", type: "button", onClick: () => show(item.id) },
            h("span", { class: "ai-tile-top" }, icon, peek[item.id] ?? h("span", { class: "ai-tile-chev", ariaHidden: true }, iconSvg("chevronRight", 14))),
            h("span", { class: "ai-tile-label" }, item.label),
            h("span", { class: "ai-tile-value small muted" }, counts[item.id]),
          ),
        );
      }
      body.append(h("h3", { class: "ai-set-group" }, group.label), grid);
    }
  }

  /** Everyone else's settings: their own pages. */
  function renderPersonalHome(): void {
    const hints: Partial<Record<Page, string>> = {
      agents: library ? `${library.agents.length}` : "What RAST AI starts",
      skills: library ? `${library.skills.length}` : "What RAST AI knows how to do",
      memory: "What it remembers about you",
      github: "Your GitHub account",
    };
    const grid = h("div", { class: "ai-tiles" });
    for (const item of PAGES.filter((p) => PERSONAL.includes(p.id))) {
      const icon = h("span", { class: "ai-tile-icon" }, iconSvg(item.icon, 20));
      icon.style.setProperty("--tile-hue", String(item.hue));
      grid.appendChild(
        h(
          "button",
          { class: "ai-tile", type: "button", onClick: () => show(item.id) },
          h("span", { class: "ai-tile-top" }, icon),
          h("span", { class: "ai-tile-label" }, item.label),
          h("span", { class: "ai-tile-value small muted" }, hints[item.id] ?? ""),
        ),
      );
    }
    body.appendChild(grid);
  }

  /** The first step, before anything works. */
  function connectFirst(): HTMLElement {
    const kinds = overview?.kinds ?? [];
    return h(
      "div",
      { class: "ai-hero" },
      h("span", { class: "ai-stack ai-stack-lg" }, ...["anthropic", "openai", "gemini", "opencode", "ollama"].filter((k) => kinds.some((x) => x.id === k)).map((k) => providerMark(k, 34))),
      h("div", { class: "ai-hero-text" }, h("h3", {}, "Connect a model provider"), h("p", { class: "muted" }, `${kinds.length} to choose from: model makers, gateways like OpenCode and OpenRouter, or models on your own network.`)),
      h("button", { class: "btn btn-primary", type: "button", onClick: () => pickProvider() }, iconSvg("plus", 14), h("span", {}, "Add a provider")),
    );
  }

  function addButton(label: string, onClick: () => void): void {
    actions.appendChild(h("button", { class: "btn btn-primary btn-sm", type: "button", onClick }, iconSvg("plus", 14), h("span", {}, label)));
  }

  function rows(items: HTMLElement[], empty: string): void {
    if (!items.length) {
      body.appendChild(h("p", { class: "ai-set-empty muted" }, empty));
      return;
    }
    body.appendChild(h("div", { class: "ai-rows" }, ...items));
  }

  function row(opts: {
    title: string;
    detail: string;
    badge?: string;
    badges?: string[];
    off?: boolean;
    lead?: HTMLElement;
    /** A switch beside it. */
    control?: HTMLElement;
    onClick: () => void;
    onDelete?: () => void;
  }): HTMLElement {
    return h(
      "div",
      { class: `ai-row${opts.off ? " is-off" : ""}` },
      opts.lead ? h("span", { class: "ai-row-lead" }, opts.lead) : null,
      h(
        "button",
        { class: "ai-row-main", type: "button", onClick: opts.onClick },
        h("span", { class: "ai-row-title" }, opts.title, ...[opts.badge, ...(opts.badges ?? [])].filter(Boolean).map((text) => h("span", { class: "badge" }, text))),
        h("span", { class: "ai-row-detail small muted" }, opts.detail),
      ),
      opts.control,
      opts.onDelete
        ? h(
            "button",
            { class: "btn btn-ghost btn-icon btn-sm", type: "button", title: "Delete", ariaLabel: `Delete ${opts.title}`, onClick: opts.onDelete },
            iconSvg("trash", 14),
          )
        : null,
    );
  }

  async function remove(what: string, name: string, path: string): Promise<void> {
    const ok = await confirmDialog({
      within: ctx.root,
      title: `Delete ${what}`,
      message: `Delete "${name}"?`,
      confirmLabel: "Delete",
      danger: true,
    });
    if (!ok) return;
    try {
      await ctx.api.del(path);
      await load(true);
      notifyOptionsChanged();
    } catch (error) {
      ctx.toast.error(errorMessage(error));
    }
  }

  // ---------------------------------------------------------- providers
  /** Providers, as 9router lists them: every provider RAST knows, by how
   * it is reached, each a small card saying how many accounts are
   * connected. A connected card opens its page; any other connects it. */
  function renderProviders(data: Overview): void {
    if (data.providers.some((p) => (p.accounts?.length ?? 0) > 1) || data.rotation?.mode === "round") {
      actions.appendChild(rotationControl(data.rotation ?? { mode: "fill", sticky: 1 }, "Round robin for all", (next) => saveRotation(null, next)));
    }
    const search = h("input", {
      class: "ai-search ai-prov-search",
      type: "search",
      placeholder: `Search ${data.kinds.length} providers`,
      value: providerQuery,
      autocomplete: "off",
      dataset: { keep: "provider-search" },
    });
    const connectedCount = data.providers.length;
    const filters: Array<[typeof providerFilter, string, number]> = [
      ["all", "All", data.kinds.filter((k) => k.group !== "custom").length + data.providers.filter((p) => kindOf(data, p)?.group === "custom").length],
      ["on", "Connected", connectedCount],
      ["off", "Not connected", data.kinds.filter((k) => k.group !== "custom" && !data.providers.some((p) => p.kind === k.id)).length],
    ];
    const chipEls: Array<{ id: typeof providerFilter; el: HTMLButtonElement }> = filters.map(([id, label, count]) => {
      const btn = h(
        "button",
        {
          class: `ai-quota-chip${providerFilter === id ? " is-on" : ""}`,
          type: "button",
          ariaPressed: providerFilter === id,
          onClick: () => {
            providerFilter = id;
            for (const c of chipEls) {
              const active = c.id === providerFilter;
              c.el.classList.toggle("is-on", active);
              c.el.setAttribute("aria-pressed", String(active));
            }
            draw();
          },
        },
        h("span", {}, label),
        h("span", { class: "ai-quota-chip-count" }, String(count)),
      ) as HTMLButtonElement;
      return { id, el: btn };
    });
    const sections = h("div", { class: "ai-prov-sections" });
    const draw = () => {
      const q = providerQuery.trim().toLowerCase();
      const groups = PROVIDER_SECTIONS.map((section) => {
        const kinds = data.kinds.filter((k) => k.group === section.id);
        const tiles: HTMLElement[] = [];
        for (const kind of kinds) {
          const mine = data.providers.filter((p) => p.kind === kind.id);
          const hit = (name: string) => !q || `${name} ${kind.label} ${kind.about} ${kind.id}`.toLowerCase().includes(q);
          if (section.id === "custom") {
            for (const p of mine) if (providerFilter !== "off" && hit(p.name)) tiles.push(providerTile(kind, p));
            if (providerFilter !== "on" && hit(kind.label)) tiles.push(providerTile(kind, null));
            continue;
          }
          if (mine.length) {
            for (const p of mine) if (providerFilter !== "off" && hit(p.name)) tiles.push(providerTile(kind, p));
          } else if (providerFilter !== "on" && hit(kind.label)) {
            tiles.push(providerTile(kind, null));
          }
        }
        // Connected ones first, as 9router sorts them.
        tiles.sort((x, y) => Number(y.classList.contains("is-connected")) - Number(x.classList.contains("is-connected")));
        if (!tiles.length) return null;
        const connected = tiles.filter((t) => t.classList.contains("is-connected")).length;
        return h(
          "section",
          { class: "ai-prov-section" },
          h(
            "div",
            { class: "ai-prov-section-head" },
            h("h3", {}, section.label),
            connected ? h("span", { class: "ai-prov-count is-on" }, `${connected} connected`) : null,
            h("span", { class: "ai-prov-about small muted" }, section.about),
          ),
          h("div", { class: "ai-prov-grid" }, ...tiles),
        );
      });
      const shown = groups.filter((g): g is HTMLElement => g !== null);
      sections.replaceChildren(...shown);
      if (!shown.length) sections.appendChild(h("p", { class: "ai-set-empty muted" }, "No provider matches. Any OpenAI- or Anthropic-compatible endpoint works under Custom."));
    };
    search.addEventListener("input", () => {
      providerQuery = search.value;
      draw();
    });
    body.appendChild(h("div", { class: "ai-prov-toolbar" }, h("label", { class: "ai-search-wrap ai-prov-searchbox" }, iconSvg("search", 14), search), h("div", { class: "ai-quota-chips" }, ...chipEls.map((c) => c.el))));
    if (!connectedCount) body.appendChild(h("p", { class: "ai-prov-first" }, iconSvg("sparkle", 14), h("span", {}, "Connect a provider below and RAST AI is ready to chat.")));
    body.appendChild(sections);
    draw();
  }

  function kindOf(data: Overview, p: AdminProvider): ProviderKind | undefined {
    return data.kinds.find((k) => k.id === p.kind);
  }

  /** One provider card: its logo, name and how many accounts are connected
   * (a custom kind without a provider is the card that adds one). */
  function providerTile(kind: ProviderKind, p: AdminProvider | null): HTMLElement {
    if (!p) {
      const custom = kind.group === "custom";
      return h(
        "div",
        { class: `ai-prov-tile${custom ? " is-add" : ""}` },
        h(
          "button",
          { class: "ai-prov-main", type: "button", title: kind.about, onClick: () => editProvider(null, kind) },
          h("span", { class: "ai-prov-logo" }, providerMark(kind.id, 30)),
          h(
            "span",
            { class: "ai-prov-text" },
            h("span", { class: "ai-prov-name" }, kind.label),
            h("span", { class: "ai-prov-status" }, custom ? "Add an endpoint" : kind.signsIn ? "Sign in to connect" : "Not connected"),
          ),
          h("span", { class: "ai-prov-go" }, iconSvg("plus", 14)),
        ),
      );
    }
    const accounts = p.accounts?.length ? p.accounts : [];
    const count = accounts.length || 1;
    const waiting = accounts.filter((a) => !a.paused && !a.ready).length;
    const tone = !p.enabled ? "off" : waiting ? "warn" : "on";
    const status = !p.enabled ? "Turned off" : waiting ? `${count - waiting} of ${count} connected` : `${count} connected`;
    const toggle = switchControl({ label: `${p.name} on`, checked: p.enabled, onChange: (on) => void setProviderEnabled(p, on) });
    toggle.el.classList.add("ai-account-switch", "ai-prov-switch");
    return h(
      "div",
      { class: `ai-prov-tile is-connected${p.enabled ? "" : " is-off"}` },
      h(
        "button",
        { class: "ai-prov-main", type: "button", title: `${p.name}: accounts and models`, onClick: () => openProvider(p.id) },
        h("span", { class: "ai-prov-logo" }, providerMark(kind.id, 30)),
        h(
          "span",
          { class: "ai-prov-text" },
          h("span", { class: "ai-prov-name" }, p.name),
          h("span", { class: `ai-prov-status is-${tone}` }, h("span", { class: "ai-prov-dot" }), status),
        ),
      ),
      toggle.el,
    );
  }

  function openProvider(id: string): void {
    providerId = id;
    show("provider");
  }

  async function setProviderEnabled(p: AdminProvider, enabled: boolean): Promise<void> {
    try {
      await ctx.api.put(`/api/ai/providers/${p.id}`, { kind: p.kind, name: p.name, baseUrl: p.baseUrl, models: p.models, enabled });
      ctx.toast.success(enabled ? `${p.name} is on` : `${p.name} is off`);
      notifyOptionsChanged();
    } catch (error) {
      ctx.toast.error(errorMessage(error));
    }
    await load();
  }

  /** A provider's page (9router's): its connections, then its models,
   * then where it answers. */
  function renderProvider(data: Overview): void {
    const p = data.providers.find((x) => x.id === providerId);
    const info = p ? kindOf(data, p) : undefined;
    if (!p || !info) {
      body.appendChild(h("p", { class: "ai-set-empty muted" }, "This provider was removed."));
      return;
    }
    const toggle = switchControl({ label: p.enabled ? "On" : "Off", checked: p.enabled, onChange: (on) => void setProviderEnabled(p, on) });
    toggle.el.classList.add("ai-prov-onoff");
    actions.append(
      toggle.el,
      h("button", { class: "btn btn-sm", type: "button", onClick: () => editProvider(p) }, iconSvg("edit", 13), h("span", {}, "Edit")),
      h(
        "button",
        {
          class: "btn btn-ghost btn-icon btn-sm",
          type: "button",
          title: "Delete",
          ariaLabel: `Delete ${p.name}`,
          onClick: () =>
            void remove("provider", p.name, `/api/ai/providers/${p.id}`).then(() => {
              if (!overview?.providers.some((x) => x.id === p.id)) show("providers");
            }),
        },
        iconSvg("trash", 14),
      ),
    );
    const now = Date.now();
    const accounts = p.accounts ?? [];
    const refreshed = () => void load();
    const add = h("button", { class: "btn btn-sm", type: "button" }, iconSvg("plus", 13), h("span", {}, p.signsIn ? "Sign in another" : "Add a key"));
    add.addEventListener("click", () => {
      if (p.signsIn) signIn(null, info, { addTo: p, onDone: refreshed });
      else addKeyAccount(p, refreshed);
    });
    const connections = accounts.map((account, index) => {
      const state = accountState(account, now, p.signsIn);
      // The tightest limit the provider reported.
      const top = (account.quota.windows ?? [])
        .map((w) => ({ w, left: windowLeft(w) }))
        .filter((x): x is { w: QuotaWindow; left: number } => x.left !== null)
        .sort((a, b) => a.left - b.left)[0];
      const left = top?.left ?? null;
      const sw = switchControl({
        label: `${account.label} answers`,
        checked: !account.paused,
        onChange: (on) => void setAccount(p, account, { paused: !on }),
      });
      sw.el.classList.add("ai-account-switch");
      return h(
        "div",
        { class: `ai-conn${account.paused ? " is-off" : ""}` },
        h(
          "button",
          { class: "ai-conn-main", type: "button", onClick: () => openAccount(p, info, account.id, refreshed) },
          h("span", { class: `ai-conn-dot is-${state.tone}` }),
          h(
            "span",
            { class: "ai-conn-text" },
            h("span", { class: "ai-conn-label", title: account.label }, account.label, account.signedIn?.plan ? h("span", { class: "ai-pill" }, planLabel(account.signedIn.plan)) : null),
            h("span", { class: "ai-conn-state small muted" }, `#${index + 1} · ${state.label}`),
          ),
          top && left !== null
            ? h("span", { class: `ai-conn-quota is-${quotaTone(left)}`, title: `${top.w.name}: ${left}% left` }, `${shortWindowName(top.w.name)} ${left}% left`)
            : null,
          iconSvg("chevronRight", 14),
        ),
        sw.el,
      );
    });
    const models = p.models;
    const shownModels = models.slice(0, 24);
    body.append(
      h(
        "section",
        { class: "ai-prov-page" },
        h(
          "div",
          { class: "ai-prov-hero" },
          h("span", { class: "ai-prov-logo is-big" }, providerMark(info.id, 40)),
          h(
            "span",
            { class: "ai-prov-text" },
            h("span", { class: "ai-prov-name" }, p.name),
            h("span", { class: "small muted" }, info.about),
          ),
        ),
        h(
          "div",
          { class: "ai-prov-block" },
          h("div", { class: "ai-prov-block-head" }, h("h3", {}, "Connections"), h("span", { class: "ai-prov-count" }, String(accounts.length || 1)), add),
          accounts.length ? h("div", { class: "ai-conns" }, ...connections) : h("p", { class: "small muted" }, p.hasKey ? `Key ${p.keyHint}` : "Its key is set under Edit."),
          accounts.length > 1
            ? rotationControl(p.rotation ?? { mode: "fill", sticky: 1 }, "Round robin", (next) => saveRotation(p.id, next))
            : h("p", { class: "field-hint" }, "Add another account and replies switch to it when this one reaches its limit."),
        ),
        h(
          "div",
          { class: "ai-prov-block" },
          h(
            "div",
            { class: "ai-prov-block-head" },
            h("h3", {}, "Models"),
            h("span", { class: "ai-prov-count" }, String(models.length)),
            h("button", { class: "btn btn-sm", type: "button", onClick: () => editProvider(p) }, iconSvg("edit", 13), h("span", {}, "Choose")),
          ),
          models.length
            ? h(
                "div",
                { class: "ai-prov-models" },
                ...shownModels.map((m) => h("span", { class: "ai-prov-model", title: m }, m)),
                models.length > shownModels.length ? h("span", { class: "ai-prov-model is-more" }, `+${models.length - shownModels.length} more`) : null,
              )
            : h("p", { class: "small muted" }, "Choose the models people can pick."),
        ),
        h(
          "div",
          { class: "ai-prov-block" },
          h("div", { class: "ai-prov-block-head" }, h("h3", {}, "Details")),
          h(
            "dl",
            { class: "ai-prov-facts" },
            h("dt", {}, "Kind"),
            h("dd", {}, p.kindLabel),
            ...(p.effectiveBaseUrl ? [h("dt", {}, "Address"), h("dd", { class: "ai-mono" }, p.effectiveBaseUrl)] : []),
            ...(p.signsIn ? [] : [h("dt", {}, "Key"), h("dd", {}, p.hasKey ? p.keyHint : "None")]),
            h("dt", {}, "Added"),
            h("dd", {}, relativeTime(p.createdAt)),
          ),
        ),
      ),
    );
  }

  /** Step 1 of adding a provider: which one. */
  function pickProvider(): void {
    const data = overview;
    if (!data) return;
    const search = h("input", {
      class: "input ai-kind-search",
      type: "search",
      placeholder: `Search ${data.kinds.length} providers`,
      autocomplete: "off",
      dataset: { autofocus: "true" },
    });
    const listEl = h("div", { class: "ai-kind-groups" });
    let close: () => void = () => undefined;
    const draw = () => {
      const groups = groupKinds(data.kinds, search.value);
      listEl.replaceChildren(
        ...groups.map((group) =>
          h(
            "section",
            { class: "ai-kind-group" },
            h("h4", {}, group.label),
            h(
              "div",
              { class: "ai-kind-grid" },
              ...group.kinds.map((k) =>
                h(
                  "button",
                  {
                    class: "ai-kind",
                    type: "button",
                    onClick: () => {
                      close();
                      editProvider(null, k);
                    },
                  },
                  providerMark(k.id, 32),
                  h("span", { class: "ai-kind-text" }, h("span", { class: "ai-kind-label" }, k.label), h("span", { class: "ai-kind-about small muted" }, k.about)),
                ),
              ),
            ),
          ),
        ),
      );
      if (!groups.length) listEl.appendChild(h("p", { class: "ai-set-empty muted" }, "No provider matches. Any OpenAI- or Anthropic-compatible endpoint works under Custom."));
    };
    search.addEventListener("input", draw);
    search.addEventListener("keydown", (event) => {
      if (event.key !== "Enter") return;
      event.preventDefault();
      listEl.querySelector<HTMLButtonElement>(".ai-kind")?.click();
    });
    draw();
    close = modal({ within: ctx.root, title: "Add a provider", wide: true, body: h("div", { class: "ai-kind-picker" }, search, listEl) });
  }

  /** Step 2 (or editing): connect it. */
  function editProvider(existing: AdminProvider | null, picked?: ProviderKind): void {
    const data = overview;
    if (!data) return;
    const info = data.kinds.find((k) => k.id === (existing?.kind ?? picked?.id));
    if (!info) return;
    const custom = info.group === "custom";
    const local = info.group === "local";
    const plan = info.group === "plan";
    if (plan && !existing) {
      signIn(null, info);
      return;
    }
    const name = h("input", { class: "input", value: existing?.name ?? info.label, autocomplete: "off", placeholder: `e.g. ${info.label} (work)` });
    const baseUrl = h("input", {
      class: "input",
      value: existing?.baseUrl ?? "",
      autocomplete: "off",
      spellcheck: false,
      placeholder: info.defaultBaseUrl || "https://…/v1",
    });
    const key = h("input", {
      class: "input",
      type: "password",
      autocomplete: "new-password",
      spellcheck: false,
      placeholder: existing?.hasKey ? `Saved (${existing.keyHint})` : info.needsKey ? "Paste the key" : "Optional",
    });
    const removeKey = switchControl({ label: "Remove the saved key" });
    const enabled = switchControl({ label: "People can use it", checked: existing?.enabled ?? true });
    // Several accounts (the provider's own key or sign-in is the first).
    const accounts = existing && !local ? accountsField(existing, info) : null;
    const status = h("div", { class: "field-error", hidden: true });
    let selected: string[] = [...(existing?.models ?? [])];
    let offered: string[] | null = null;
    // What the provider's list says its models cost, kept with the
    // provider when it is saved (prices are changed under Prices).
    let listPrices: Prices | null = null;

    // Models: chosen ones as chips, the provider's list to pick from.
    const chips = h("div", { class: "ai-model-chips" });
    const typed = h("input", { class: "input input-sm ai-model-add", placeholder: "Add a model by name", autocomplete: "off", spellcheck: false });
    const offerEl = h("div", { class: "ai-model-picks hidden" });
    const loadButton = h("button", { class: "btn btn-sm", type: "button" }, iconSvg("refresh", 13), h("span", {}, "Load models"));
    const drawChips = () => {
      chips.replaceChildren(
        ...selected.map((model) =>
          h(
            "span",
            { class: "ai-model-chip" },
            h("span", {}, model),
            h(
              "button",
              {
                type: "button",
                title: `Remove ${model}`,
                ariaLabel: `Remove ${model}`,
                onClick: () => {
                  selected = selected.filter((m) => m !== model);
                  drawChips();
                  drawOffer();
                },
              },
              iconSvg("close", 11),
            ),
          ),
        ),
      );
      if (!selected.length) chips.appendChild(h("span", { class: "small muted" }, "None yet: load them from the provider, or add one by name."));
    };
    const filter = h("input", { class: "input input-sm", type: "search", autocomplete: "off" });
    const offerList = h("div", { class: "ai-model-list" });
    const drawOffer = () => {
      if (!offered) return;
      const q = filter.value.trim().toLowerCase();
      const shown = offered.filter((m) => !q || m.toLowerCase().includes(q));
      offerList.replaceChildren(
        ...shown.slice(0, 400).map((model) => {
          const box = h("input", { type: "checkbox", checked: selected.includes(model) });
          box.addEventListener("change", () => {
            selected = box.checked ? [...selected, model] : selected.filter((m) => m !== model);
            drawChips();
          });
          return h("label", { class: "ai-model-option" }, box, h("span", {}, model));
        }),
      );
      if (!offered.length) offerList.appendChild(h("p", { class: "small muted" }, "The provider listed no models RAST can use."));
    };
    filter.addEventListener("input", drawOffer);
    const addAll = h("button", { class: "btn btn-ghost btn-sm", type: "button" }, "Select all shown");
    addAll.addEventListener("click", () => {
      const q = filter.value.trim().toLowerCase();
      for (const m of offered ?? []) if ((!q || m.toLowerCase().includes(q)) && !selected.includes(m)) selected.push(m);
      drawChips();
      drawOffer();
    });
    offerEl.append(h("div", { class: "ai-model-tools" }, filter, addAll), offerList);
    typed.addEventListener("keydown", (event) => {
      if (event.key !== "Enter") return;
      event.preventDefault();
      const model = typed.value.trim();
      if (model && !selected.includes(model)) selected.push(model);
      typed.value = "";
      drawChips();
      drawOffer();
    });
    // Shown when the list is RAST's own because the provider's could not be read.
    const listNote = h("p", { class: "field-hint ai-model-note", hidden: true });
    const loadModels = async (quiet: boolean) => {
      loadButton.disabled = true;
      if (!quiet) status.hidden = true;
      try {
        const result = await ctx.api.post<{ models: string[]; prices?: Prices; source?: "live" | "built-in"; note?: string | null }>("/api/ai/providers/models", {
          ...(existing ? { providerId: existing.id } : { kind: info.id }),
          ...(baseUrl.value.trim() ? { baseUrl: baseUrl.value.trim() } : {}),
          ...(key.value.trim() ? { apiKey: key.value.trim() } : {}),
        });
        offered = result.models;
        listPrices = result.prices ?? {};
        listNote.hidden = result.source !== "built-in";
        listNote.textContent =
          result.source === "built-in" ? `These are RAST's built-in models for ${info.label}. Its own list: ${result.note || "unavailable"}` : "";
        filter.placeholder = `Filter ${offered.length} models`;
        offerEl.classList.remove("hidden");
        drawOffer();
      } catch (error) {
        if (!quiet) {
          status.textContent = errorMessage(error);
          status.hidden = false;
        }
      } finally {
        loadButton.disabled = false;
      }
    };
    loadButton.addEventListener("click", () => void loadModels(false));
    // A new provider's list loads as soon as it can answer.
    if (!existing) {
      key.addEventListener("change", () => {
        if (key.value.trim() && !offered) void loadModels(false);
      });
      if (local) void loadModels(true);
    }
    drawChips();

    const keyLink = info.keyUrl
      ? h("a", { class: "ai-key-link", href: info.keyUrl, target: "_blank", rel: "noopener noreferrer" }, info.needsKey ? "Get a key" : "Docs", iconSvg("external", 12))
      : null;
    const keyField = h(
      "label",
      { class: "field" },
      h("span", { class: "field-label ai-field-row" }, "API key", keyLink),
      key,
      existing?.hasKey ? h("span", { class: "field-hint" }, "Leave empty to keep the saved key.") : null,
    );
    const urlField = h(
      "label",
      { class: "field" },
      h("span", { class: "field-label" }, custom ? "Base URL" : "Address"),
      baseUrl,
      h("span", { class: "field-hint" }, custom ? "Where its API answers, e.g. https://example.com/v1." : `Leave empty for ${info.defaultBaseUrl}.`),
    );
    const advanced = h("details", { class: "ai-advanced" }, h("summary", {}, "Advanced"));
    if (!custom && !plan) advanced.appendChild(urlField);
    if (local) advanced.appendChild(keyField);
    if (existing?.hasKey) advanced.appendChild(removeKey.el);
    advanced.open = Boolean(existing?.baseUrl);

    const form = h(
      "div",
      { class: "ai-form" },
      h(
        "div",
        { class: "ai-connect-head" },
        providerMark(info.id, 40),
        h("span", { class: "ai-connect-text" }, h("span", { class: "ai-connect-title" }, info.label), h("span", { class: "small muted" }, info.about)),
      ),
      h("label", { class: "field" }, h("span", { class: "field-label" }, "Name"), name),
      custom ? urlField : null,
      plan ? null : local ? null : keyField,
      accounts,
      h(
        "div",
        { class: "field" },
        h("span", { class: "field-label ai-field-row" }, "Models people can pick", loadButton),
        chips,
        offerEl,
        listNote,
        typed,
      ),
      advanced.childElementCount > 1 ? advanced : null,
      enabled.el,
      status,
    );
    modal({
      within: ctx.root,
      title: existing ? existing.name : `Connect ${info.label}`,
      body: form,
      wide: true,
      actions: [
        existing
          ? { label: "Cancel", variant: "ghost", onClick: () => undefined }
          : { label: "Back", variant: "ghost", onClick: () => pickProvider() },
        {
          label: existing ? "Save" : "Connect",
          variant: "primary",
          keepOpen: true,
          onClick: async (close) => {
            status.hidden = true;
            const payload = {
              kind: info.id,
              name: name.value.trim(),
              baseUrl: baseUrl.value.trim(),
              ...(key.value.trim() ? { apiKey: key.value.trim() } : {}),
              ...(existing && removeKey.isChecked() && !key.value.trim() ? { removeKey: true } : {}),
              models: selected,
              ...(listPrices ? { listPrices } : {}),
              enabled: enabled.isChecked(),
            };
            try {
              if (existing) await ctx.api.put(`/api/ai/providers/${existing.id}`, payload);
              else await ctx.api.post("/api/ai/providers", payload);
            } catch (error) {
              formError(status, error);
            }
            close();
            await load();
            notifyOptionsChanged();
          },
        },
      ],
    });
  }

  /** After a sign-in succeeded: say who, reload, and open the provider when
   * its plan listed no models (so they can be added by hand). */
  async function connected(done: SignInDone, close: () => void, onDone?: (provider: AdminProvider) => void): Promise<void> {
    const who = done.provider.signedIn;
    ctx.toast.success(who?.email ? `Signed in as ${who.email}` : "Signed in");
    close();
    await load();
    // Added to a provider (or signed in again from its accounts): its
    // dialog shows the account; the provider is set up already.
    if (onDone) {
      onDone(done.provider);
      return;
    }
    if (!done.provider.models.length) {
      const fresh = overview?.providers.find((p) => p.id === done.provider.id);
      if (fresh) editProvider(fresh);
    }
  }

  /**
   * Sign in with a plan. A browser flow opens the provider's page and takes
   * the address it sends the browser to (a localhost page that does not
   * open). A device flow shows a code to enter on the provider's own page and
   * asks the server whether it was entered yet, every `interval` seconds.
   * A new provider is added for this account; `existing` signs in again to
   * that one. Claude's dialog also offers the Claude Code login already on
   * the server.
   */
  function signIn(existing: AdminProvider | null, info: ProviderKind, more: { addTo?: AdminProvider; again?: ProviderAccount; onDone?: (provider: AdminProvider) => void } = {}): void {
    const { addTo, again, onDone } = more;
    const name = h("input", { class: "input", value: existing?.name ?? info.label, autocomplete: "off", placeholder: `e.g. ${info.label} (work)` });
    const status = h("div", { class: "field-error", hidden: true });
    let flow: SignInFlow = info.signInFlow || "browser";
    let started: SignInStarted | null = null;
    let pollTimer = 0;
    let closed = false;
    let close: () => void = () => undefined;

    // What the plan calls its page and the note it shows: the server sends
    // these (overview and start response); the Codex copies keep the old
    // dialog for a server that does not send them yet.
    const site = (): string => started?.site || info.site || (info.id === "codex" ? CODEX_SITE : info.label);
    const callbackHint = (): string => started?.callbackHint || info.callbackHint || (info.id === "codex" ? CODEX_CALLBACK_HINT : "Paste the address here");
    const riskNote = (): string => started?.risk ?? info.risk ?? (info.id === "codex" ? CODEX_RISK : "");

    const clearError = (): void => {
      status.textContent = "";
      status.hidden = true;
    };
    const showError = (error: unknown): void => {
      status.textContent = errorMessage(error);
      status.hidden = false;
    };
    const stopPolling = (): void => {
      if (pollTimer) window.clearTimeout(pollTimer);
      pollTimer = 0;
    };

    // Browser flow: the provider's page, then the address it ends on.
    const openLinkLabel = h("span", {}, "");
    const openLink = h("a", { class: "btn btn-primary ai-sign-in-open is-waiting", target: "_blank", rel: "noopener noreferrer" }, openLinkLabel, iconSvg("external", 13));
    openLink.setAttribute("aria-disabled", "true");
    const pasted = h("input", { class: "input", autocomplete: "off", spellcheck: false });
    openLink.addEventListener("click", (event) => {
      if (openLink.classList.contains("is-waiting")) event.preventDefault();
      else window.setTimeout(() => pasted.focus(), 300);
    });

    // Device flow: the code to enter on the provider's page, then polls.
    const codeEl = h("code", { class: "ai-device-code" }, "…");
    const copyCode = h("button", { class: "btn btn-sm", type: "button" }, iconSvg("copy", 13), h("span", {}, "Copy"));
    copyCode.addEventListener("click", () => {
      const code = started?.userCode ?? "";
      if (!code) return;
      void copyText(code).then((copied) => {
        if (copied) ctx.toast.success("Code copied");
        else ctx.toast.error("Could not copy the code; select it and copy it by hand.");
      });
    });
    const openPageLabel = h("span", {}, "");
    const openPage = h("a", { class: "btn btn-primary ai-sign-in-open is-waiting", target: "_blank", rel: "noopener noreferrer" }, openPageLabel, iconSvg("external", 13));
    openPage.setAttribute("aria-disabled", "true");
    openPage.addEventListener("click", (event) => {
      if (openPage.classList.contains("is-waiting")) event.preventDefault();
    });
    const waitingLabel = h("span", {}, "Waiting…");
    const waiting = h("div", { class: "ai-sign-in-waiting", role: "status" }, h("span", { class: "spinner" }), waitingLabel);
    waiting.hidden = true;

    const riskBanner = (): HTMLElement | null => {
      const note = riskNote();
      return note ? h("div", { class: "banner banner-warning ai-sign-in-risk" }, iconSvg("warning", 15), h("span", {}, note)) : null;
    };
    const browserSteps = (): Array<Node | null> => [
      h("div", { class: "field ai-sign-in-step" }, h("span", { class: "field-label" }, `1. Allow RAST in your ${site()} account`), openLink),
      h(
        "label",
        { class: "field ai-sign-in-step" },
        h("span", { class: "field-label" }, "2. Paste the address you land on"),
        pasted,
        h("span", { class: "field-hint" }, "The page after you allow it will not open (it points at localhost). Copy its whole address from the address bar."),
      ),
      riskBanner(),
    ];
    const deviceSteps = (): Array<Node | null> => [
      h(
        "div",
        { class: "field ai-sign-in-step" },
        h("span", { class: "field-label" }, `1. Open ${site()} and enter this code`),
        h("span", { class: "ai-device-row" }, codeEl, copyCode),
        openPage,
      ),
      waiting,
      riskBanner(),
    ];
    const step = h("div", { class: "ai-sign-in-flow" });
    const paint = (): void => {
      openLinkLabel.textContent = `Continue with ${site()}`;
      pasted.placeholder = callbackHint();
      openPageLabel.textContent = `Open ${site()}`;
      waitingLabel.textContent = `Waiting for you to allow it in ${site()}…`;
      step.replaceChildren();
      appendChildren(step, flow === "device" ? deviceSteps() : browserSteps());
    };
    paint();

    const enableBrowser = (result: SignInStarted): void => {
      if (!result.url) return;
      openLink.setAttribute("href", result.url);
      openLink.classList.remove("is-waiting");
      openLink.removeAttribute("aria-disabled");
    };
    const startDevice = (result: SignInStarted): void => {
      if (result.userCode) codeEl.textContent = result.userCode;
      if (result.verificationUri) {
        openPage.setAttribute("href", result.verificationUri);
        openPage.classList.remove("is-waiting");
        openPage.removeAttribute("aria-disabled");
      }
      waiting.hidden = false;
      pollDevice(result);
    };
    const pollDevice = (result: SignInStarted): void => {
      const interval = Math.max(2, Math.round(result.interval || 5));
      const deadline = Date.now() + Math.max(30, Math.round(result.expiresIn || 900)) * 1000;
      const poll = async (): Promise<void> => {
        pollTimer = 0;
        if (closed) return;
        if (Date.now() >= deadline) {
          waiting.hidden = true;
          showError("That code expired before it was used. Close this and sign in again for a fresh one.");
          return;
        }
        let answer: SignInPoll;
        try {
          answer = await ctx.api.post<SignInPoll>("/api/ai/providers/sign-in/poll", { state: result.state });
        } catch (error) {
          if (closed) return;
          waiting.hidden = true;
          showError(error);
          return;
        }
        if (closed) return;
        if (answer.status === "done") {
          waiting.hidden = true;
          await connected(answer, close, onDone);
          return;
        }
        pollTimer = window.setTimeout(() => void poll(), interval * 1000);
      };
      pollTimer = window.setTimeout(() => void poll(), interval * 1000);
    };

    const connect = async (): Promise<void> => {
      clearError();
      const value = pasted.value.trim();
      if (!value) {
        status.textContent = `Paste the address of the page ${site()} sent you to.`;
        status.hidden = false;
        pasted.focus();
        return;
      }
      try {
        const done = await ctx.api.post<SignInDone>("/api/ai/providers/sign-in/finish", {
          callback: value,
          ...(existing || again ? {} : addTo ? { name: addTo.name } : { name: name.value.trim() }),
        });
        if (closed) return;
        await connected(done, close, onDone);
      } catch (error) {
        if (closed) return;
        // A used or failed sign-in cannot be finished: ask for a new page.
        openLink.classList.add("is-waiting");
        openLink.setAttribute("aria-disabled", "true");
        void startIt();
        showError(error);
      }
    };

    const startIt = async (): Promise<void> => {
      started = null;
      if (flow === "device") stopPolling();
      try {
        const result = await ctx.api.post<SignInStarted>("/api/ai/providers/sign-in", {
          kind: info.id,
          ...(again ? { providerId: again.id } : existing ? { providerId: existing.id } : {}),
          ...(addTo ? { addTo: addTo.id, name: addTo.name } : {}),
        });
        if (closed) return;
        started = result;
        // The kind list says how a kind signs in; follow the server if it
        // knows better (a server from before the plans sends no flow).
        if (result.flow && result.flow !== flow) {
          flow = result.flow;
          // The browser flow's Connect action has nothing to do here.
          if (flow === "device") step.closest(".modal")?.querySelector<HTMLButtonElement>(".modal-foot .btn-primary")?.remove();
        }
        paint();
        if (flow === "device") startDevice(result);
        else enableBrowser(result);
      } catch (error) {
        if (!closed) showError(error);
      }
    };

    // Claude: the login Claude Code already has on this server works too.
    let importField: HTMLElement | null = null;
    if (info.id === "claude" && !addTo && !again) {
      const importButton = h("button", { class: "btn btn-sm", type: "button" }, iconSvg("download", 13), h("span", {}, "Import from Claude Code"));
      importButton.addEventListener("click", async () => {
        clearError();
        importButton.disabled = true;
        try {
          const done = await ctx.api.post<SignInDone>("/api/ai/providers/import/claude-code", {
            ...(existing ? { providerId: existing.id } : { name: name.value.trim() }),
          });
          if (closed) return;
          await connected(done, close, onDone);
        } catch (error) {
          if (!closed) showError(error);
        } finally {
          importButton.disabled = false;
        }
      });
      importField = h(
        "div",
        { class: "field ai-sign-in-alt" },
        h("span", { class: "field-label" }, "Already signed in to Claude Code on this server?"),
        importButton,
        h("span", { class: "field-hint" }, "Uses the login Claude Code keeps on the server (~/.claude/.credentials.json) instead of the browser round trip."),
      );
    }

    const form = h(
      "div",
      { class: "ai-form" },
      h(
        "div",
        { class: "ai-connect-head" },
        providerMark(info.id, 40),
        h("span", { class: "ai-connect-text" }, h("span", { class: "ai-connect-title" }, info.label), h("span", { class: "small muted" }, info.about)),
      ),
      existing || addTo || again ? null : h("label", { class: "field" }, h("span", { class: "field-label" }, "Name"), name),
      addTo
        ? h("p", { class: "small muted ai-sign-in-add" }, `Sign in with another ${site()} account. ${addTo.name} then takes turns between its accounts.`)
        : null,
      step,
      importField,
      status,
    );
    const back = {
      label: existing || addTo || again ? "Cancel" : "Back",
      variant: "ghost" as const,
      onClick: existing || addTo || again ? () => undefined : () => pickProvider(),
    };
    const actions = flow === "device" ? [back] : [back, { label: "Connect", variant: "primary" as const, keepOpen: true, onClick: () => connect() }];
    close = modal({
      within: ctx.root,
      title: addTo ? `Add an account to ${addTo.name}` : again ? `Sign in again: ${again.label}` : existing ? `Sign in to ${existing.name}` : `Sign in to ${info.label}`,
      body: form,
      wide: true,
      onClose: () => {
        closed = true;
        stopPolling();
      },
      actions,
    });
    void startIt();
  }

  // ----------------------------------------------------------- accounts

  /**
   * Round robin's switch and Sticky count, as 9router shows them. On: each
   * request, a reply's steps too, takes the next account (Sticky requests
   * each), so the accounts share the use. Off: the first account answers
   * until it reaches a limit, then the next. Changes apply at once through
   * `save`.
   */
  function rotationControl(rotation: Rotation, label: string, save: (next: Rotation) => Promise<boolean>): HTMLElement {
    let current: Rotation = { mode: rotation.mode, sticky: rotation.sticky || 1 };
    const sticky = h("input", {
      class: "input input-sm ai-sticky",
      type: "number",
      min: "1",
      max: "100",
      value: String(current.sticky),
      ariaLabel: `${label}: requests in a row per account`,
    });
    const stickyRow = h("label", { class: "ai-sticky-row small", title: "Requests in a row on one account before the next takes its turn (each step of a reply is a request)" }, h("span", {}, "Sticky"), sticky);
    const paint = (): void => {
      stickyRow.hidden = current.mode !== "round";
    };
    const toggle = switchControl({
      label,
      checked: current.mode === "round",
      onChange: (on) =>
        void (async () => {
          const next: Rotation = { ...current, mode: on ? "round" : "fill" };
          toggle.input.disabled = true;
          if (await save(next)) current = next;
          else toggle.setChecked(current.mode === "round");
          toggle.input.disabled = false;
          paint();
        })(),
    });
    toggle.el.classList.add("ai-rotation-switch");
    sticky.addEventListener("change", async () => {
      const value = Math.round(Number(sticky.value));
      const next: Rotation = { ...current, sticky: Number.isFinite(value) ? Math.min(100, Math.max(1, value)) : 1 };
      sticky.value = String(next.sticky);
      if (next.sticky === current.sticky) return;
      if (await save(next)) current = next;
      else sticky.value = String(current.sticky);
    });
    paint();
    return h("div", { class: "ai-rotation" }, toggle.el, stickyRow);
  }

  /** Store a turn order: one provider's, or every provider's (null). */
  async function saveRotation(providerId: string | null, next: Rotation): Promise<boolean> {
    try {
      if (providerId) await ctx.api.put(`/api/ai/providers/${providerId}/rotation`, next);
      else await ctx.api.put("/api/ai/admin/rotation", next);
    } catch (error) {
      ctx.toast.error(errorMessage(error));
      return false;
    }
    if (!providerId) ctx.toast.success(next.mode === "round" ? "Round robin is on for every provider" : "Every provider fills its first account first");
    void load();
    return true;
  }

  /** The provider editor's accounts: one row each (its state and an on/off
   * switch; the row opens the account), Add account, and Round robin.
   * Everything here applies at once. */
  function accountsField(existing: AdminProvider, info: ProviderKind): HTMLElement {
    let provider = existing;
    const field = h("div", { class: "field ai-accounts" });
    const list = h("div", { class: "ai-account-rows" });
    const add = h("button", { class: "btn btn-sm", type: "button" }, iconSvg("plus", 13), h("span", {}, "Add account"));
    add.addEventListener("click", () => {
      if (provider.signsIn) signIn(null, info, { addTo: provider, onDone: refreshed });
      else addKeyAccount(provider, refreshed);
    });

    function refreshed(next: AdminProvider): void {
      provider = { ...provider, ...next };
      draw();
    }

    function draw(): void {
      const accounts = provider.accounts ?? [];
      const now = Date.now();
      list.replaceChildren(
        ...accounts.map((account, index) => {
          const state = accountState(account, now, provider.signsIn);
          const toggle = switchControl({
            label: `${account.label} answers`,
            checked: !account.paused,
            onChange: (on) => void setAccount(provider, account, { paused: !on }).then((next) => (next ? refreshed(next) : draw())),
          });
          toggle.el.classList.add("ai-account-switch");
          return h(
            "div",
            { class: `ai-account-row${account.paused ? " is-off" : ""}` },
            h(
              "button",
              { class: "ai-account-main", type: "button", onClick: () => openAccount(provider, info, account.id, refreshed) },
              h("span", { class: "ai-account-order small muted" }, `#${index + 1}`),
              h(
                "span",
                { class: "ai-account-text" },
                h("span", { class: "ai-account-label", title: account.label }, account.label),
                h("span", { class: `ai-account-state small is-${state.tone}` }, state.label),
              ),
              iconSvg("chevronRight", 14),
            ),
            toggle.el,
          );
        }),
      );
      field.replaceChildren(
        h("span", { class: "field-label ai-field-row" }, accounts.length > 1 ? `Accounts (${accounts.length})` : "Account", add),
        list,
        accounts.length > 1
          ? rotationControl(provider.rotation ?? { mode: "fill", sticky: 1 }, "Round robin", async (next) => {
              const ok = await saveRotation(provider.id, next);
              if (ok) provider = { ...provider, rotation: next };
              return ok;
            })
          : h("span", { class: "field-hint" }, "Add another account and replies switch to it when this one reaches its limit."),
      );
    }

    draw();
    return field;
  }

  /** Change one account (set aside, wake, move); returns its provider. */
  async function setAccount(provider: { id: string }, account: { id: string }, body: Record<string, unknown>): Promise<AdminProvider | null> {
    try {
      const result = await ctx.api.put<{ provider: AdminProvider }>(`/api/ai/providers/${provider.id}/accounts/${account.id}`, body);
      void load();
      return result.provider;
    } catch (error) {
      ctx.toast.error(errorMessage(error));
      return null;
    }
  }

  /** Remove one account after asking; returns its provider. */
  async function removeAccount(provider: { id: string; name: string }, account: { id: string; label: string }): Promise<AdminProvider | null> {
    const ok = await confirmDialog({
      within: ctx.root,
      title: "Remove account",
      message: `Remove ${account.label} from ${provider.name}? Its use so far stays in Usage.`,
      confirmLabel: "Remove",
      danger: true,
    });
    if (!ok) return null;
    try {
      const result = await ctx.api.del<{ provider: AdminProvider }>(`/api/ai/providers/${provider.id}/accounts/${account.id}`);
      ctx.toast.success(`Removed ${account.label}`);
      void load();
      return result.provider;
    } catch (error) {
      ctx.toast.error(errorMessage(error));
      return null;
    }
  }

  /** One account: who, its state and limits, and what can be done. */
  function openAccount(provider: AdminProvider, info: ProviderKind, accountId: string, onChanged: (provider: AdminProvider) => void): void {
    const accounts = provider.accounts ?? [];
    const index = accounts.findIndex((a) => a.id === accountId);
    const account = accounts[index];
    if (!account) return;
    const count = accounts.length;
    const now = Date.now();
    const state = accountState(account, now, provider.signsIn);
    let close: () => void = () => undefined;
    const act = (label: string, icon: string, run: () => Promise<unknown> | void, danger = false): HTMLButtonElement => {
      const button = h("button", { class: `btn btn-sm${danger ? " ai-account-danger" : ""}`, type: "button" }, iconSvg(icon, 13), h("span", {}, label));
      button.addEventListener("click", async () => {
        button.disabled = true;
        try {
          await run();
        } finally {
          button.disabled = false;
        }
      });
      return button;
    };
    const apply = async (body: Record<string, unknown>): Promise<void> => {
      const next = await setAccount(provider, account, body);
      if (next) {
        onChanged(next);
        close();
      }
    };
    const buttons: HTMLElement[] = [];
    if (account.resting && account.resting.until > now) buttons.push(act("Use now", "play", () => apply({ wake: true })));
    if (provider.signsIn) {
      buttons.push(
        act(account.signedIn ? "Sign in again" : "Sign in", "refresh", () => {
          close();
          signIn(provider, info, { again: account, onDone: onChanged });
        }),
      );
      if (account.signedIn) {
        buttons.push(
          act("Sign out", "logout", async () => {
            const ok = await confirmDialog({
              within: ctx.root,
              title: "Sign out",
              message:
                count > 1
                  ? `Sign out of ${account.label}? ${provider.name}'s other accounts go on answering.`
                  : `Sign out of "${provider.name}"? Its models stay; it answers again after someone signs in.`,
              confirmLabel: "Sign out",
              danger: true,
            });
            if (!ok) return;
            try {
              await ctx.api.post(`/api/ai/providers/${account.id}/sign-out`);
              ctx.toast.success(`Signed out of ${account.label}`);
              await load();
              const fresh = overview?.providers.find((p) => p.id === provider.id);
              if (fresh) onChanged(fresh);
              close();
            } catch (error) {
              ctx.toast.error(errorMessage(error));
            }
          }),
        );
      }
    }
    buttons.push(
      act("Limits", "gauge", () => {
        close();
        openLimits(provider.id, account);
      }),
    );
    if (index > 0) buttons.push(act("Move up", "arrowUp", () => apply({ move: "up" })));
    if (index + 1 < count) buttons.push(act("Move down", "arrowDown", () => apply({ move: "down" })));
    if (count > 1) {
      buttons.push(
        act(
          "Remove",
          "trash",
          async () => {
            const next = await removeAccount(provider, account);
            if (next) {
              onChanged(next);
              close();
            }
          },
          true,
        ),
      );
    }
    const windows = account.quota.windows ?? [];
    close = modal({
      within: ctx.root,
      title: account.label,
      body: h(
        "div",
        { class: "ai-form" },
        h(
          "div",
          { class: "ai-connect-head" },
          providerMark(provider.kind, 40),
          h(
            "span",
            { class: "ai-connect-text" },
            h("span", { class: "ai-connect-title ai-account-label" }, account.label),
            h("span", { class: "small muted" }, `${provider.name} · account #${index + 1}`),
          ),
        ),
        h(
          "div",
          { class: "ai-account-facts" },
          h("span", { class: `ai-account-state is-${state.tone}` }, state.label),
          account.resting && account.resting.until > now ? h("span", { class: "small muted" }, account.resting.reason) : null,
          account.signedIn?.plan ? h("span", { class: "ai-pill" }, planLabel(account.signedIn.plan)) : null,
        ),
        windows.length
          ? quotaTable(windows, { now })
          : h("p", { class: "small muted" }, "Its limits show here once the provider reports them. Quota has what RAST counted."),
        h("div", { class: "ai-account-actions" }, ...buttons),
      ),
      actions: [{ label: "Close", variant: "ghost", onClick: () => undefined }],
    });
  }

  /**
   * The tokens per 5 hours and per week RAST lets an account use: at a
   * limit it rests and the next account answers; the quota bars measure
   * against them.
   */
  async function openLimits(providerId: string, account: { id: string; label: string }, known?: KeptLimits): Promise<void> {
    let limits = known;
    if (!limits) {
      try {
        const quota = await ctx.api.get<QuotaOverview>("/api/ai/admin/quota");
        limits = quota.providers.flatMap((p) => p.accounts).find((a) => a.id === account.id)?.limits ?? {};
      } catch (error) {
        ctx.toast.error(errorMessage(error));
        return;
      }
    }
    if (disposed) return;
    const field = (label: string, value: number | undefined, seen: number | undefined) => {
      const input = h("input", {
        class: "input ai-limit-input",
        type: "text",
        inputMode: "decimal",
        spellcheck: false,
        placeholder: seen ? `About ${formatTokens(seen)} seen` : "No limit",
        value: value ? formatTokens(value) : "",
      });
      return {
        input,
        el: h(
          "label",
          { class: "field" },
          h("span", { class: "field-label" }, label),
          input,
          seen ? h("span", { class: "field-hint" }, `RAST had counted ${formatTokens(seen)} when the provider last said this account was out.`) : null,
        ),
      };
    };
    const hours5 = field("Tokens per 5 hours", limits.hours5, limits.seenHours5);
    const week = field("Tokens per week", limits.week, limits.seenWeek);
    const status = h("div", { class: "field-error", hidden: true });
    modal({
      within: ctx.root,
      title: `Limits for ${account.label}`,
      body: h(
        "div",
        { class: "ai-form" },
        h("p", { class: "small muted" }, "RAST counts this account's tokens. At a limit it rests and the next account answers, until enough of its use is older than the window. Write amounts like 2M or 500k; leave one empty for none."),
        hours5.el,
        week.el,
        status,
      ),
      actions: [
        { label: "Cancel", variant: "ghost", onClick: () => undefined },
        {
          label: "Save",
          variant: "primary",
          keepOpen: true,
          onClick: async (close) => {
            status.hidden = true;
            const values = [parseTokens(hours5.input.value), parseTokens(week.input.value)];
            if (values.some((v) => v !== null && Number.isNaN(v))) {
              status.textContent = "Write amounts like 2000000, 2M or 500k.";
              status.hidden = false;
              return;
            }
            try {
              await ctx.api.put(`/api/ai/providers/${providerId}/accounts/${account.id}/limits`, { hours5: values[0], week: values[1] });
            } catch (error) {
              formError(status, error);
            }
            close();
            ctx.toast.success(`Limits saved for ${account.label}`);
            if (page === "quota") void renderQuota();
          },
        },
      ],
    });
  }

  /** Another API key for a provider. */
  function addKeyAccount(provider: AdminProvider, onDone: (provider: AdminProvider) => void): void {
    const key = h("input", { class: "input", type: "password", autocomplete: "new-password", spellcheck: false, placeholder: "Paste the key", dataset: { autofocus: "true" } });
    const status = h("div", { class: "field-error", hidden: true });
    modal({
      within: ctx.root,
      title: `Add an account to ${provider.name}`,
      body: h(
        "div",
        { class: "ai-form" },
        h("p", { class: "small muted" }, `Another ${provider.kindLabel} key. ${provider.name} then takes turns between its keys.`),
        h("label", { class: "field" }, h("span", { class: "field-label" }, "API key"), key),
        status,
      ),
      actions: [
        { label: "Cancel", variant: "ghost", onClick: () => undefined },
        {
          label: "Add",
          variant: "primary",
          keepOpen: true,
          onClick: async (close) => {
            status.hidden = true;
            let result: { provider: AdminProvider };
            try {
              result = await ctx.api.post<{ provider: AdminProvider }>(`/api/ai/providers/${provider.id}/accounts`, { apiKey: key.value.trim() });
            } catch (error) {
              formError(status, error);
            }
            close();
            ctx.toast.success("Account added");
            onDone(result.provider);
            void load();
          },
        },
      ],
    });
  }

  /** One limit window, as 9router shows it: its name and what is left, a
   * bar coloured by what is left, the counts and when it resets. */
  /** What RAST counted in a window, as a bar against the account's limit. */
  function countedRow(bar: CountedBar, now: number, setLimit: () => void): HTMLElement {
    const fill = h("span", { class: "ai-quota-fill" });
    fill.style.width = `${bar.fill}%`;
    const about = bar.source === "seen" ? "about " : "";
    const leaves = bar.leavesAt && bar.leavesAt > now ? `Frees up ${resetIn(bar.leavesAt - now)}` : "";
    const tone = bar.left === null ? "counted" : leftTone(bar.left) || "none";
    const label = bar.left === null ? `${bar.name}: ${formatTokens(bar.used)} tokens used, no limit set` : `${bar.name}: ${Math.round(bar.left)}% left`;
    return h(
      "div",
      {
        class: `ai-quota-row is-${tone}`,
        title: bar.source === "seen" ? "The limit is about what RAST had counted when the provider last said this account was out." : "",
      },
      h("span", { class: "ai-quota-name" }, bar.name),
      bar.left === null
        ? h("button", { class: "ai-quota-set small", type: "button", onClick: setLimit }, "Set limit")
        : h("span", { class: "ai-quota-left small" }, `${Math.round(bar.left)}% left`),
      h("span", { class: "ai-quota-bar", role: "meter", ariaLabel: label }, fill),
      h("span", { class: "ai-quota-used small muted" }, bar.limit ? `${formatTokens(bar.used)} / ${about}${formatTokens(bar.limit)}` : `${formatTokens(bar.used)} tokens used`),
      h("span", { class: "ai-quota-reset small muted" }, leaves),
    );
  }

  /** What RAST counted per model: bars beside the account's busiest model. */
  function modelBars(account: QuotaAccount): HTMLElement {
    const shown = account.models.slice(0, 5);
    const top = Math.max(1, ...shown.map((m) => m.week.tokens));
    return h(
      "div",
      { class: "ai-quota-models" },
      h("span", { class: "ai-quota-models-head small muted" }, "By model · 5 hours / 7 days"),
      ...shown.map((m) => {
        const fill = h("span", { class: "ai-quota-fill" });
        fill.style.width = `${Math.min(100, (m.week.tokens * 100) / top)}%`;
        return h(
          "div",
          { class: "ai-quota-model small" },
          h("span", { class: "ai-quota-model-name", title: m.model }, m.model),
          h(
            "span",
            { class: "ai-quota-model-count muted", title: `${m.hours5.calls} call${m.hours5.calls === 1 ? "" : "s"} in 5 hours, ${m.week.calls} in 7 days` },
            `${formatTokens(m.hours5.tokens)} / ${formatTokens(m.week.tokens)}`,
          ),
          h("span", { class: "ai-quota-bar is-thin", role: "meter", ariaLabel: `${m.model}: ${formatTokens(m.week.tokens)} tokens in 7 days` }, fill),
        );
      }),
    );
  }

  /** The Quota tile's line: accounts, and how many rest. */
  function quotaSummary(providers: AdminProvider[]): string {
    const all = providers.flatMap((p) => p.accounts ?? []);
    if (!all.length) return "No accounts yet";
    const now = Date.now();
    const resting = all.filter((a) => a.resting && a.resting.until > now).length;
    const accounts = `${all.length} account${all.length === 1 ? "" : "s"}`;
    return resting ? `${accounts} · ${resting} resting` : accounts;
  }

  // -------------------------------------------------------------- quota

  /**
   * The quota tracker (9router's): filters by provider, Round robin for all,
   * then each provider with its accounts as cards: limits the provider
   * reports (ChatGPT's Codex is asked on Refresh), the account's rest, and
   * what RAST counted per model.
   */
  async function renderQuota(data?: QuotaOverview, ask = false): Promise<void> {
    if (!data) {
      if (!body.childElementCount) body.appendChild(h("div", { class: "ai-set-loading muted" }, "Loading…"));
      try {
        data = ask ? await ctx.api.post<QuotaOverview>("/api/ai/admin/quota/refresh", {}) : await ctx.api.get<QuotaOverview>("/api/ai/admin/quota");
      } catch (error) {
        if (page === "quota") body.replaceChildren(h("div", { class: "banner banner-error" }, errorMessage(error)));
        return;
      }
      if (disposed || page !== "quota") return;
    }
    const shown = data;
    quotaData = data;
    const scroll = body.scrollTop;
    actions.replaceChildren();
    body.replaceChildren();
    const refresh = h("button", { class: "btn btn-sm", type: "button", title: "Ask the providers for their limits now" }, iconSvg("refresh", 13), h("span", {}, "Refresh all"));
    refresh.addEventListener("click", () => {
      refresh.disabled = true;
      void renderQuota(undefined, true);
    });
    const auto = switchControl({
      label: "Auto-refresh",
      checked: quotaAuto,
      onChange: (on) => {
        quotaAuto = on;
        stopQuotaTimer();
        if (on) startQuotaTimer();
      },
    });
    auto.el.classList.add("ai-quota-auto");
    actions.append(auto.el, refresh);
    if (quotaAuto && !quotaTimer) startQuotaTimer();

    const now = Date.now();
    const kinds = new Map<string, { label: string; count: number }>();
    for (const p of shown.providers) {
      const known = kinds.get(p.kind);
      kinds.set(p.kind, { label: p.kindLabel, count: (known?.count ?? 0) + p.accounts.length });
    }
    if (quotaKind !== "all" && !kinds.has(quotaKind)) quotaKind = "all";
    const total = shown.providers.reduce((sum, p) => sum + p.accounts.length, 0);
    const chip = (id: string, label: string, count: number, mark: HTMLElement | null) =>
      h(
        "button",
        {
          class: `ai-quota-chip${quotaKind === id ? " is-on" : ""}`,
          type: "button",
          ariaPressed: quotaKind === id,
          onClick: () => {
            quotaKind = id;
            void renderQuota(shown);
          },
        },
        mark,
        h("span", {}, label),
        h("span", { class: "ai-quota-chip-count" }, String(count)),
      );
    const toolbar = h(
      "div",
      { class: "ai-quota-toolbar" },
      h(
        "div",
        { class: "ai-quota-chips", role: "group", ariaLabel: "Show providers" },
        chip("all", "All", total, null),
        ...[...kinds.entries()].map(([kind, k]) => chip(kind, k.label, k.count, providerMark(kind, 16))),
      ),
      rotationControl(shown.rotation, "Round robin for all", (next) => saveRotation(null, next)),
    );
    body.appendChild(toolbar);
    if (!total) {
      body.appendChild(h("p", { class: "ai-set-empty muted" }, "Connect a provider under Providers; its accounts show here with their limits."));
      return;
    }
    for (const provider of shown.providers) {
      if (quotaKind !== "all" && provider.kind !== quotaKind) continue;
      const head = h(
        "header",
        { class: "ai-quota-group-head" },
        providerMark(provider.kind, 22),
        h("span", { class: "ai-quota-group-name" }, provider.name),
        h("span", { class: "small muted" }, `${provider.accounts.length} account${provider.accounts.length === 1 ? "" : "s"}${provider.enabled ? "" : " · off"}`),
        provider.accounts.length > 1 ? rotationControl(provider.rotation, "Round robin", (next) => saveRotation(provider.id, next)) : null,
      );
      body.appendChild(
        h(
          "section",
          { class: "ai-quota-group" },
          head,
          h("div", { class: "ai-quota-cards" }, ...provider.accounts.map((account, index) => quotaCard(provider, account, index, now))),
        ),
      );
    }
    body.scrollTop = scroll;
  }

  function startQuotaTimer(): void {
    quotaTimer = window.setInterval(() => {
      if (disposed || page !== "quota") return stopQuotaTimer();
      void renderQuota(undefined, true);
    }, 60_000);
  }

  function quotaCard(provider: QuotaOverview["providers"][number], account: QuotaAccount, index: number, now: number): HTMLElement {
    const state = accountState(account, now, provider.signsIn);
    const count = provider.accounts.length;
    const icon = (label: string, name: string, run: () => void, danger = false) =>
      h("button", { class: `btn btn-ghost btn-icon btn-sm${danger ? " ai-account-danger" : ""}`, type: "button", title: label, ariaLabel: `${label}: ${account.label}`, onClick: run }, iconSvg(name, 14));
    const toggle = switchControl({
      label: `${account.label} answers`,
      checked: !account.paused,
      onChange: (on) =>
        void setAccount(provider, account, { paused: !on }).then((next) => {
          if (next) void renderQuota();
          else toggle.setChecked(!on);
        }),
    });
    toggle.el.classList.add("ai-account-switch");
    const edit = (): void => {
      const full = overview?.providers.find((p) => p.id === provider.id);
      const info = overview?.kinds.find((k) => k.id === provider.kind);
      if (full && info) openAccount(full, info, account.id, () => void renderQuota());
    };
    const tools = h(
      "span",
      { class: "ai-quota-tools" },
      account.canCheck
        ? icon("Refresh", "refresh", () =>
            void ctx.api
              .post<QuotaOverview>("/api/ai/admin/quota/refresh", { accountId: account.id })
              .then((next) => {
                if (!disposed && page === "quota") void renderQuota(next);
              })
              .catch((error) => ctx.toast.error(errorMessage(error))),
          )
        : null,
      icon("Limits", "gauge", () => void openLimits(provider.id, account, account.limits ?? {})),
      icon("Edit", "edit", edit),
      count > 1 ? icon("Remove", "trash", () => void removeAccount(provider, account).then((next) => next && void renderQuota()), true) : null,
      toggle.el,
    );
    const windows = account.quota.windows ?? [];
    const resting = account.resting && account.resting.until > now ? account.resting : null;
    // Only what needs a look: a rest, a pause, a missing sign-in, a failed check.
    const notice =
      state.tone === "ok" && !account.checkError
        ? null
        : h(
            "div",
            { class: `ai-quota-notice is-${state.tone === "ok" ? "warn" : state.tone}` },
            iconSvg(state.tone === "off" ? "pause" : "warning", 14),
            h("span", {}, account.checkError && state.tone === "ok" ? `Could not ask ${provider.kindLabel}: ${account.checkError}` : state.label),
            resting ? h("span", { class: "muted" }, resting.reason) : null,
            resting
              ? h(
                  "button",
                  { class: "btn btn-sm", type: "button", onClick: () => void setAccount(provider, account, { wake: true }).then((next) => next && void renderQuota()) },
                  "Use now",
                )
              : null,
          );
    const live = liveQuota(account, now);
    const checked = account.quota.checkedAt ? `${live ? "Live" : "Reported"} · ${relativeTime(account.quota.checkedAt)}` : "";
    const limits = windows.length
      ? quotaTable(windows, { now, kind: provider.kind, onChange: () => void renderQuota(quotaData ?? undefined), note: checked })
      : h(
          "div",
          { class: "ai-qt" },
          h("div", { class: "ai-qt-head" }, h("span", {}, `${provider.kindLabel} reports no limits · counted by RAST`)),
          h(
            "div",
            { class: "ai-quota-rows" },
            ...countedBars(account, provider.accounts).map((bar) => countedRow(bar, now, () => void openLimits(provider.id, account, account.limits ?? {}))),
          ),
        );
    const totals = account.counted;
    const counted = h(
      "details",
      { class: "ai-quota-more small" },
      h("summary", { class: "muted" }, `Counted by RAST: ${formatTokens(totals.hours5.tokens)} tokens in 5 h · ${formatTokens(totals.week.tokens)} in 7 days`),
      account.models.length ? modelBars(account) : h("p", { class: "ai-quota-quiet muted" }, "Unused in the last 7 days"),
    );
    const who = [account.label, count > 1 ? `#${index + 1}` : ""].filter(Boolean).join(" · ");
    return h(
      "article",
      { class: `ai-quota-card${account.paused || !provider.enabled ? " is-off" : ""}` },
      h(
        "header",
        { class: "ai-quota-head" },
        h("span", { class: "ai-quota-logo" }, providerMark(provider.kind, 30)),
        h(
          "span",
          { class: "ai-card-names" },
          h("span", { class: "ai-card-title" }, provider.name, account.signedIn?.plan ? h("span", { class: "ai-pill" }, planLabel(account.signedIn.plan)) : null),
          h("span", { class: "ai-quota-sub small muted", title: account.label }, who || provider.kindLabel),
        ),
        tools,
      ),
      notice,
      limits,
      counted,
    );
  }

  // ------------------------------------------------------------- agents
  function makerOf(id: string, kind: "agents" | "skills"): string {
    const list: Array<{ id: string; maker: string }> = library?.[kind] ?? [];
    return list.find((x) => x.id === id)?.maker ?? "";
  }

  function renderAgents(): void {
    const data = deskData();
    body.appendChild(data ? agentDesk.render(data) : h("div", { class: "ai-set-loading muted" }, "Loading…"));
  }

  function renderTopModels(data: Overview): void {
    // The top models: RAST AI picks among them for subagents by the work,
    // and an agent set to Auto takes one with quota left.
    const tops = data.topRecommendations ?? [];
    body.appendChild(h("h3", { class: "ai-set-subtitle" }, "Top models"));
    rows(
      tops.map((item, index) => {
        const provider = data.providers.find((p) => p.id === item.providerId);
        return row({
          title: item.model,
          lead: provider ? providerMark(provider.kind, 30) : agentAvatar(item.model, 30),
          ...(provider?.enabled ? {} : { badge: "Off" }),
          off: !provider?.enabled,
          detail: [provider?.name ?? "Provider removed", item.note].filter(Boolean).join(" · "),
          onClick: () => editTopModel(data, index),
          onDelete: () => void saveTopModels(tops.filter((_, i) => i !== index)),
        });
      }),
      "None yet: subagents set to Auto take any model of the chat's provider with quota left.",
    );
    body.appendChild(
      h(
        "div",
        { class: "ai-set-row-actions" },
        h("button", { class: "btn btn-sm", type: "button", onClick: () => editTopModel(data, null) }, iconSvg("plus", 13), h("span", {}, "Add a top model")),
      ),
    );
  }

  async function saveTopModels(items: TopRecommendation[]): Promise<TopRecommendation[]> {
    const saved = await ctx.api.put<{ topRecommendations: TopRecommendation[] }>("/api/ai/top-recommendations", { items });
    await load();
    return saved.topRecommendations;
  }

  /** Add a top model (`index` null) or change one: a provider, one of its
   * models and what it is good at (RAST AI reads it to pick). */
  function editTopModel(data: Overview, index: number | null): void {
    const tops = data.topRecommendations ?? [];
    const existing = index === null ? null : tops[index];
    const choices = data.providers.filter((p) => p.enabled && p.models.length);
    if (!choices.length) {
      ctx.toast.warning("Connect a provider with models first.");
      return;
    }
    const provider = h("select", { class: "select" });
    for (const p of choices) provider.appendChild(h("option", { value: p.id }, p.name));
    provider.value = existing && choices.some((p) => p.id === existing.providerId) ? existing.providerId : (choices[0]?.id ?? "");
    const model = h("select", { class: "select" });
    const fillModels = (keep: string) => {
      const p = choices.find((x) => x.id === provider.value);
      const models = p?.models ?? [];
      const tag = (m: string) => (m === p?.recommended?.strong ? " · Best" : m === p?.recommended?.fast ? " · Fast" : "");
      model.replaceChildren(...models.map((m) => h("option", { value: m }, `${m}${tag(m)}`)));
      model.value = models.includes(keep) ? keep : (models[0] ?? "");
    };
    fillModels(existing?.model ?? "");
    provider.addEventListener("change", () => fillModels(""));
    const note = h("input", { class: "input", value: existing?.note ?? "", autocomplete: "off", placeholder: "Coding and reviews, quick lookups, long documents…" });
    note.maxLength = 160;
    const status = h("div", { class: "field-error", hidden: true });
    modal({
      within: ctx.root,
      title: existing ? "Top model" : "Add a top model",
      body: h(
        "div",
        { class: "ai-form" },
        h("div", { class: "ai-form-row" }, h("label", { class: "field" }, h("span", { class: "field-label" }, "Provider"), provider), h("label", { class: "field" }, h("span", { class: "field-label" }, "Model"), model)),
        h("label", { class: "field" }, h("span", { class: "field-label" }, "Good at"), note, h("span", { class: "field-hint" }, "RAST AI reads this to pick the model for a subagent's work.")),
        status,
      ),
      actions: [
        { label: "Cancel", variant: "ghost", onClick: () => undefined },
        {
          label: existing ? "Save" : "Add",
          variant: "primary",
          keepOpen: true,
          onClick: async (close) => {
            const item: TopRecommendation = { providerId: provider.value, model: model.value, note: note.value.trim() };
            const next = index === null ? [...tops, item] : tops.map((t, i) => (i === index ? item : t));
            try {
              await saveTopModels(next);
              close();
            } catch (error) {
              formError(status, error);
            }
          },
        },
      ],
    });
  }

  /** Something another account made, to read. */
  function viewItem(title: string, description: string, text: string): void {
    modal({
      within: ctx.root,
      title,
      wide: Boolean(text),
      body: h(
        "div",
        { class: "ai-form" },
        description ? h("p", {}, description) : null,
        text ? h("pre", { class: "ai-skill-text" }, text) : null,
      ),
      actions: [{ label: "Close", variant: "ghost", onClick: () => undefined }],
    });
  }

  // -------------------------------------------------------------- tools
  function renderTools(data: Overview): void {
    const search = data.search;
    // Each tool: a short line, the whole story on hover.
    const items: Array<{ icon: string; label: string; short: string; detail: string; state?: "off" | "warn" }> = [
      {
        icon: "folder",
        label: "Files",
        short: "Home and shared folders",
        detail: "List, read, find and write files in the person's home and the shared folders they can open (accounts that may use File Station).",
      },
      {
        icon: "monitor",
        label: "Server files",
        short: "Read the server",
        detail: "Administrators: anything RAST's service account can read. Others: read only, never RAST's data, people's files, home folders or secrets (secret values show as [hidden]).",
      },
      {
        icon: "terminal",
        label: "Commands",
        short: "Root for administrators",
        detail: "Administrators: as root on this server, once Terminal is turned on. Others: on the server read-only, as an account without privileges and without network; nothing they run can change the server.",
      },
      { icon: "external", label: "Web pages", short: "Public pages", detail: "Public pages only; addresses on this server or private networks are refused." },
      data.browser?.chrome
        ? {
            icon: "browser",
            label: "Browser",
            short: "Clicks and forms, with screenshots",
            detail: "Chrome on this server for pages that need clicks and forms, with a screenshot of each step. Public web only; it runs boxed in as an account without privileges, once Terminal is turned on.",
          }
        : {
            icon: "browser",
            label: "Browser",
            short: "Needs Google Chrome",
            detail: "Opens pages, clicks and fills in forms with a screenshot of each step, once Google Chrome is installed on this server (Linux 64-bit .deb) and Terminal is turned on.",
            state: "warn",
          },
      search.configured
        ? { icon: "network", label: "Web search", short: `Through ${SEARCH_LABELS[search.kind]}`, detail: `Searches the web through ${SEARCH_LABELS[search.kind]}.` }
        : { icon: "network", label: "Web search", short: "Connect a search service", detail: "Connect Brave Search, Tavily or a SearXNG server under Web search, below.", state: "off" },
    ];
    body.append(
      h(
        "div",
        { class: "ai-tool-grid" },
        ...items.map((item) =>
          h(
            "div",
            { class: `ai-tool-card${item.state ? ` is-${item.state}` : ""}`, title: item.detail },
            h("span", { class: "ai-tile-icon" }, iconSvg(item.icon, 18)),
            h("span", { class: "ai-tool-card-text" }, h("span", { class: "ai-tool-card-name" }, item.label), h("span", { class: "small muted" }, item.short)),
          ),
        ),
      ),
      h("p", { class: "ai-set-note small muted" }, "Each tool call shows in the chat and runs once its owner allows it. Agents can have fewer tools."),
      h("h3", { class: "ai-set-subtitle" }, "Access"),
    );
    const serverAccess = switchControl({
      label: "Let people who are not administrators read the server",
      hint: "Server files and read-only commands, as above. Their own RAST files and the shared folders they may change stay writable through the file tools.",
      checked: data.serverAccess,
      onChange: async (enabled) => {
        serverAccess.input.disabled = true;
        try {
          await ctx.api.put("/api/ai/server-access", { enabled });
          ctx.toast.success(enabled ? "People can read the server, read-only." : "Only administrators can reach the server now.");
        } catch (error) {
          serverAccess.input.checked = !enabled;
          ctx.toast.error(errorMessage(error));
        } finally {
          serverAccess.input.disabled = false;
        }
      },
    });
    body.append(h("div", { class: "ai-set-switch" }, serverAccess.el));

    // The largest file a message takes: images, PDFs and text up to 10 MiB
    // go to the model; the rest go to the person's RAST files.
    const MIB = 1024 * 1024;
    const largest = h("input", {
      class: "input input-sm ai-file-limit",
      type: "number",
      min: "1",
      max: String(100 * 1024),
      step: "1",
      value: String(Math.round((data.fileLimit ?? DEFAULT_FILE_LIMIT) / MIB)),
      ariaLabel: "Largest file in a message, in MiB",
    }) as HTMLInputElement;
    const saveLargest = h("button", { class: "btn btn-sm", type: "button" }, "Save") as HTMLButtonElement;
    saveLargest.addEventListener("click", async () => {
      const mib = Math.round(Number(largest.value));
      if (!Number.isFinite(mib) || mib < 1 || mib > 100 * 1024) {
        ctx.toast.warning("Pick between 1 MiB and 100 GiB.");
        return;
      }
      saveLargest.disabled = true;
      try {
        await ctx.api.put("/api/ai/file-limit", { maxBytes: mib * MIB });
        data.fileLimit = mib * MIB;
        ctx.toast.success(`Messages take files up to ${formatBytes(mib * MIB)}.`);
      } catch (error) {
        ctx.toast.error(errorMessage(error));
      } finally {
        saveLargest.disabled = false;
      }
    });
    const suggest = switchControl({
      label: "Suggest what to ask next",
      hint: "After each finished reply, a short request to the same model offers three follow-up prompts (it counts in usage).",
      checked: data.suggestNext ?? true,
      onChange: async (enabled) => {
        suggest.input.disabled = true;
        try {
          await ctx.api.put("/api/ai/suggest-next", { enabled });
          data.suggestNext = enabled;
        } catch (error) {
          suggest.input.checked = !enabled;
          ctx.toast.error(errorMessage(error));
        } finally {
          suggest.input.disabled = false;
        }
      },
    });
    // Per-account new-chat defaults (Effort & Permission mode) via PUT /api/ai/chat-defaults.
    let defaultsCard: HTMLElement | null = null;
    if (options.chatDefaults) {
      let curDefaults = options.chatDefaults();
      const effortWrap = h("div", { class: "ai-def-seg", role: "radiogroup", ariaLabel: "Default thinking effort" });
      const modeSelect = h("select", { class: "select select-sm ai-def-select", ariaLabel: "Default permission mode" }) as HTMLSelectElement;
      for (const m of PERMISSION_MODES) {
        modeSelect.appendChild(h("option", { value: m.id }, `${m.label} (${m.short})`));
      }
      const syncDefaultsUi = () => {
        effortWrap.replaceChildren(
          ...EFFORTS.map((e) =>
            h(
              "button",
              {
                class: `ai-def-seg-btn${(curDefaults.effort ?? "") === e.id ? " is-active" : ""}`,
                type: "button",
                title: e.hint,
                onClick: () => void saveDefaults({ effort: e.id }),
              },
              e.label,
            ),
          ),
        );
        const matched = permissionMode(curDefaults.allowedTools ?? []);
        modeSelect.value = matched?.id ?? "ask";
      };
      const saveDefaults = async (patch: { effort?: Effort; allowedTools?: string[] }) => {
        try {
          const saved = await ctx.api.put<{ chatDefaults: ChatDefaults }>("/api/ai/chat-defaults", patch);
          curDefaults = saved.chatDefaults;
          options.onChatDefaultsChange?.(saved.chatDefaults);
          syncDefaultsUi();
          ctx.toast.success("New chat defaults saved.");
        } catch (error) {
          ctx.toast.error(errorMessage(error));
          syncDefaultsUi();
        }
      };
      modeSelect.addEventListener("change", () => {
        const picked = PERMISSION_MODES.find((m) => m.id === modeSelect.value);
        if (picked) void saveDefaults({ allowedTools: [...picked.tools] });
      });
      syncDefaultsUi();
      defaultsCard = h(
        "div",
        { class: "ai-defaults-card" },
        h(
          "div",
          { class: "ai-def-row" },
          h(
            "div",
            { class: "ai-def-copy" },
            h("span", { class: "ai-row-title" }, "Default thinking effort"),
            h("span", { class: "small muted" }, "Applied automatically to every new chat; switch anytime from the composer bar."),
          ),
          effortWrap,
        ),
        h(
          "div",
          { class: "ai-def-row" },
          h(
            "div",
            { class: "ai-def-copy" },
            h("span", { class: "ai-row-title" }, "Default permissions"),
            h("span", { class: "small muted" }, "Starting tool mode for new chats (Shift+Tab cycles safe modes inside any chat)."),
          ),
          modeSelect,
        ),
      );
    }

    body.append(
      h("h3", { class: "ai-set-subtitle" }, "Chats"),
      ...(defaultsCard ? [defaultsCard] : []),
      h("div", { class: "ai-set-switch" }, suggest.el),
      h(
        "div",
        { class: "ai-set-row-actions ai-file-limit-row" },
        h(
          "span",
          { class: "ai-file-limit-text" },
          h("span", { class: "ai-row-title" }, "Largest file in a message"),
          h(
            "span",
            { class: "small muted", title: `Images, PDFs and text up to 10 MiB go to the model as they are; other and larger files go to the person's files in ${UPLOAD_FOLDER} and RAST AI works with them through its tools. RAST's own upload limit applies too.` },
            `Small images, PDFs and text go to the model; the rest to ${UPLOAD_FOLDER}.`,
          ),
        ),
        h("label", { class: "ai-file-limit-input" }, largest, h("span", { class: "muted" }, "MiB")),
        saveLargest,
      ),
    );
    const detail = search.configured
      ? search.kind === "searxng"
        ? `${SEARCH_LABELS[search.kind]} · ${search.url}`
        : `${SEARCH_LABELS[search.kind]} · key ${search.keyHint}`
      : "Off. Connect Brave Search, Tavily or a SearXNG server.";
    body.appendChild(h("h3", { class: "ai-set-subtitle" }, "Web search"));
    rows([row({ title: search.configured ? SEARCH_LABELS[search.kind] : "Not connected", detail, onClick: () => editSearch(search) })], "");
    if (search.configured) {
      const test = h("button", { class: "btn btn-sm", type: "button" }, iconSvg("search", 13), h("span", {}, "Try a search"));
      test.addEventListener("click", async () => {
        test.disabled = true;
        try {
          const result = await ctx.api.post<{ results: number; first: { title: string } | null }>("/api/ai/search/test");
          ctx.toast.success(result.results ? `Web search works: ${result.results} results.` : "Web search answered, without results.");
        } catch (error) {
          ctx.toast.error(errorMessage(error));
        } finally {
          test.disabled = false;
        }
      });
      body.appendChild(h("div", { class: "ai-set-row-actions" }, test));
    }
  }

  function editSearch(existing: SearchSettings): void {
    const kind = h("select", { class: "select" });
    for (const [value, label] of Object.entries(SEARCH_LABELS)) kind.appendChild(h("option", { value }, value ? label : "None"));
    kind.value = existing.kind;
    const url = h("input", { class: "input", value: existing.url, autocomplete: "off", spellcheck: false, placeholder: "http://127.0.0.1:8888" });
    const key = h("input", { class: "input", type: "password", autocomplete: "new-password", spellcheck: false });
    const urlField = h("label", { class: "field" }, h("span", { class: "field-label" }, "Address"), url, h("span", { class: "field-hint" }, "Its JSON output must be turned on (search.formats: json)."));
    const keyHint = h("span", { class: "field-hint" });
    const keyField = h("label", { class: "field" }, h("span", { class: "field-label" }, "API key"), key, keyHint);
    const status = h("div", { class: "field-error", hidden: true });
    const sync = () => {
      urlField.hidden = kind.value !== "searxng";
      keyField.hidden = kind.value !== "brave" && kind.value !== "tavily";
      keyHint.textContent = existing.hasKey && kind.value === existing.kind ? `Saved (${existing.keyHint}). Leave empty to keep it.` : "Required.";
    };
    kind.addEventListener("change", sync);
    sync();
    modal({
      within: ctx.root,
      title: "Web search",
      body: h("div", { class: "ai-form" }, h("label", { class: "field" }, h("span", { class: "field-label" }, "Service"), kind), urlField, keyField, status),
      actions: [
        { label: "Cancel", variant: "ghost", onClick: () => undefined },
        {
          label: "Save",
          variant: "primary",
          keepOpen: true,
          onClick: async (close) => {
            status.hidden = true;
            try {
              await ctx.api.put("/api/ai/search", {
                kind: kind.value,
                url: url.value.trim(),
                ...(key.value.trim() ? { apiKey: key.value.trim() } : {}),
              });
            } catch (error) {
              formError(status, error);
            }
            close();
            await load();
          },
        },
      ],
    });
  }

  // ------------------------------------------------------------- skills
  /** The skills, for everyone: an administrator changes any, others those
   * RAST AI made for them. */
  function renderSkills(): void {
    const skills: Array<Skill & { maker: string; mine: boolean }> | null = isAdmin
      ? (overview?.skills.map((s) => ({ ...s, maker: makerOf(s.id, "skills"), mine: true })) ?? null)
      : (library?.skills ?? null);
    if (!skills) {
      body.appendChild(h("div", { class: "ai-set-loading muted" }, "Loading…"));
      return;
    }
    if (isAdmin) addButton("Add skill", () => editSkill(null));
    if (!skills.length) {
      rows(
        [],
        isAdmin
          ? "No skills yet. A skill is how to do something, e.g. how to write release notes: RAST AI picks it when it fits, and makes new ones when you ask it to remember a way of working."
          : "No skills yet. Ask RAST AI to remember how to do something, and it saves it as a skill.",
      );
      return;
    }
    const on = (s: Skill) => s.enabled !== false;
    const tests: Record<typeof skillFilter, (s: Skill) => boolean> = {
      all: () => true,
      auto: (s) => on(s) && s.modelInvocable !== false,
      command: (s) => on(s) && s.userInvocable !== false,
      off: (s) => !on(s),
    };
    const search = h("input", {
      class: "ai-search",
      type: "search",
      placeholder: `Search ${skills.length} skill${skills.length === 1 ? "" : "s"}`,
      ariaLabel: "Search skills",
      value: skillQuery,
      autocomplete: "off",
      dataset: { keep: "skill-search" },
    });
    search.addEventListener("input", () => {
      skillQuery = search.value;
      draw();
    });
    const filters: Array<[typeof skillFilter, string, string]> = [
      ["all", "All", "Every skill"],
      ["auto", "Automatic", "RAST AI picks it when it fits"],
      ["command", "/command", "People start it with a / command"],
      ["off", "Off", "Turned off"],
    ];
    const chips = filters
      // Everyone else's list has only skills that are on.
      .filter(([id]) => isAdmin || id !== "off")
      .map(([id, label, title]) => ({
        id,
        el: h(
          "button",
          {
            class: "ai-quota-chip",
            type: "button",
            title,
            onClick: () => {
              skillFilter = id;
              draw();
            },
          },
          h("span", {}, label),
          h("span", { class: "ai-quota-chip-count" }, String(skills.filter(tests[id]).length)),
        ),
      }));
    const list = h("div", { class: "ai-rows" });
    const draw = () => {
      for (const chip of chips) {
        chip.el.classList.toggle("is-on", chip.id === skillFilter);
        chip.el.setAttribute("aria-pressed", String(chip.id === skillFilter));
      }
      const q = skillQuery.trim().toLowerCase();
      const shown = skills.filter((s) => tests[skillFilter](s) && (!q || `${s.name} ${s.description}`.toLowerCase().includes(q)));
      list.replaceChildren(...shown.map(skillRow));
      if (!shown.length) list.appendChild(h("p", { class: "ai-set-empty ai-rows-none muted" }, "Nothing matches."));
    };
    body.append(
      h("div", { class: "ai-prov-toolbar" }, h("label", { class: "ai-search-wrap ai-prov-searchbox" }, iconSvg("search", 14), search), h("div", { class: "ai-quota-chips", role: "group", ariaLabel: "Show skills" }, ...chips.map((c) => c.el))),
      list,
    );
    draw();
  }

  function skillRow(s: Skill & { maker: string; mine: boolean }): HTMLElement {
    const on = s.enabled !== false;
    const used = overview?.agents.filter((a) => a.skills?.includes(s.id)).length ?? 0;
    const command = s.name.trim().toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/g, "");
    const toggle = s.mine ? switchControl({ label: `${s.name} on`, checked: on, onChange: (next) => void setSkillEnabled(s, next) }) : null;
    toggle?.el.classList.add("ai-account-switch");
    return row({
      title: s.name,
      badges: [madeLabel(s.madeBy, s.maker), on && s.userInvocable !== false && command ? `/${command}` : "", on && s.modelInvocable !== false ? "Automatic" : ""],
      off: !on,
      detail: s.description || (used ? `${used} agent${used === 1 ? "" : "s"}` : "A skill"),
      ...(toggle ? { control: toggle.el } : {}),
      onClick: () => (s.mine ? editSkill(s) : viewItem(s.name, s.description, s.instructions)),
      ...(s.mine ? { onDelete: () => void remove("skill", s.name, `/api/ai/skills/${s.id}`) } : {}),
    });
  }

  async function setSkillEnabled(s: Skill, enabled: boolean): Promise<void> {
    try {
      await ctx.api.put(`/api/ai/skills/${s.id}`, {
        name: s.name,
        description: s.description,
        instructions: s.instructions,
        enabled,
        modelInvocable: s.modelInvocable ?? true,
        userInvocable: s.userInvocable ?? true,
      });
      notifyOptionsChanged();
    } catch (error) {
      ctx.toast.error(errorMessage(error));
    }
    await load();
  }

  function editSkill(existing: Skill | null): void {
    const name = h("input", { class: "input", value: existing?.name ?? "", autocomplete: "off" });
    const description = h("input", { class: "input", value: existing?.description ?? "", autocomplete: "off", placeholder: "When to use it" });
    const instructions = h("textarea", { class: "textarea ai-prompt", rows: 10, spellcheck: false });
    instructions.value = existing?.instructions ?? "";
    const enabled = switchControl({ label: "On", checked: existing?.enabled ?? true });
    const picks = switchControl({ label: "RAST AI picks it when it fits", checked: existing?.modelInvocable ?? true });
    const command = switchControl({ label: "Starts with /command", checked: existing?.userInvocable ?? true });
    const status = h("div", { class: "field-error", hidden: true });
    modal({
      within: ctx.root,
      title: existing ? existing.name : "Add skill",
      wide: true,
      body: h(
        "div",
        { class: "ai-form" },
        h("label", { class: "field" }, h("span", { class: "field-label" }, "Name"), name),
        h("label", { class: "field" }, h("span", { class: "field-label" }, "Description"), description),
        h("label", { class: "field" }, h("span", { class: "field-label" }, "Instructions"), instructions, h("span", { class: "field-hint" }, "Markdown. RAST AI reads them when it uses the skill.")),
        enabled.el,
        picks.el,
        command.el,
        status,
      ),
      actions: [
        { label: "Cancel", variant: "ghost", onClick: () => undefined },
        {
          label: existing ? "Save" : "Add",
          variant: "primary",
          keepOpen: true,
          onClick: async (close) => {
            status.hidden = true;
            const payload = {
              name: name.value.trim(),
              description: description.value.trim(),
              instructions: instructions.value,
              enabled: enabled.isChecked(),
              modelInvocable: picks.isChecked(),
              userInvocable: command.isChecked(),
            };
            try {
              if (existing) await ctx.api.put(`/api/ai/skills/${existing.id}`, payload);
              else await ctx.api.post("/api/ai/skills", payload);
            } catch (error) {
              formError(status, error);
            }
            close();
            await load();
            notifyOptionsChanged();
          },
        },
      ],
    });
  }

  // ------------------------------------------------------------- limits
  function subjectLabel(data: Overview, subject: string): string {
    if (subject === "default") return "Everyone";
    const [kind, raw] = subject.split(":");
    const id = Number(raw);
    if (kind === "group") return `Group ${(data.groups ?? []).find((g) => g.id === id)?.name ?? `#${id}`}`;
    const user = (data.users ?? []).find((u) => u.id === id);
    return user ? user.displayName || user.username : `Account #${id}`;
  }

  function ruleSummary(data: Overview, rule: LimitRule): string {
    const providers =
      rule.providers === null
        ? "All providers"
        : rule.providers.length
          ? rule.providers.map((id) => data.providers.find((p) => p.id === id)?.name ?? "?").join(", ")
          : "No providers";
    const caps: string[] = [];
    const per = { day: "day", week: "week", month: "month" } as const;
    const tokens = (value: number | null, when: keyof typeof per) => value !== null && caps.push(`${formatTokens(value)} tokens/${per[when]}`);
    const money = (value: number | null, when: keyof typeof per) => value !== null && caps.push(`${formatUsd(value)}/${per[when]}`);
    tokens(rule.dailyTokens, "day");
    tokens(rule.weeklyTokens ?? null, "week");
    tokens(rule.monthlyTokens, "month");
    money(rule.dailyCost ?? null, "day");
    money(rule.weeklyCost ?? null, "week");
    money(rule.monthlyCost ?? null, "month");
    return `${providers} · ${caps.length ? caps.join(" · ") : "no limits on use"}`;
  }

  function renderLimits(data: Overview): void {
    addButton("Add rule", () => editLimit(null));
    body.appendChild(
      h(
        "p",
        { class: "ai-set-note small muted" },
        "An account's own rule wins; otherwise its groups' rules (the most generous); otherwise Everyone. Administrators are not limited.",
      ),
    );
    const order = (s: string) => (s === "default" ? 0 : s.startsWith("group:") ? 1 : 2);
    rows(
      [...data.limits]
        .sort((a, b) => order(a.subject) - order(b.subject) || subjectLabel(data, a.subject).localeCompare(subjectLabel(data, b.subject)))
        .map((rule) =>
          row({
            title: subjectLabel(data, rule.subject),
            detail: ruleSummary(data, rule),
            onClick: () => editLimit(rule),
            onDelete: () => void remove("rule", subjectLabel(data, rule.subject), `/api/ai/limits/${encodeURIComponent(rule.subject)}`),
          }),
        ),
      "No limits: everyone with access may use every provider without a token limit.",
    );
  }

  function editLimit(existing: LimitRule | null): void {
    const data = overview;
    if (!data) return;
    const taken = new Set(data.limits.map((l) => l.subject));
    const who = h("select", { class: "select" });
    const addOption = (value: string, label: string) => {
      if (existing ? value === existing.subject : !taken.has(value)) who.appendChild(h("option", { value }, label));
    };
    addOption("default", "Everyone");
    for (const g of data.groups ?? []) addOption(`group:${g.id}`, `Group: ${g.name}`);
    for (const u of (data.users ?? []).filter((x) => !x.isAdmin)) addOption(`user:${u.id}`, `Account: ${u.displayName || u.username}`);
    who.disabled = Boolean(existing);
    if (!who.options.length) {
      ctx.toast.info("Every account and group already has a rule.");
      return;
    }
    const all = switchControl({ label: "All providers", checked: existing ? existing.providers === null : true });
    const boxes = data.providers.map((p) => {
      const box = h("input", { type: "checkbox", checked: existing?.providers?.includes(p.id) ?? false });
      return { p, box, el: h("label", { class: "ai-check" }, box, h("span", {}, p.name)) };
    });
    const checks = h("div", { class: "ai-checks" }, ...boxes.map((b) => b.el));
    const syncAll = () => checks.classList.toggle("hidden", all.isChecked());
    all.input.addEventListener("change", syncAll);
    syncAll();
    const field = (value: number | null | undefined, mode: "numeric" | "decimal") =>
      h("input", { class: "input", inputMode: mode, value: value === null || value === undefined ? "" : String(value), placeholder: "No limit" });
    const daily = field(existing?.dailyTokens, "numeric");
    const weekly = field(existing?.weeklyTokens, "numeric");
    const monthly = field(existing?.monthlyTokens, "numeric");
    const dailyCost = field(existing?.dailyCost, "decimal");
    const weeklyCost = field(existing?.weeklyCost, "decimal");
    const monthlyCost = field(existing?.monthlyCost, "decimal");
    const cell = (label: string, input: HTMLElement) => h("label", { class: "field" }, h("span", { class: "field-label" }, label), input);
    const status = h("div", { class: "field-error", hidden: true });
    modal({
      within: ctx.root,
      title: existing ? subjectLabel(data, existing.subject) : "Add rule",
      body: h(
        "div",
        { class: "ai-form" },
        h("label", { class: "field" }, h("span", { class: "field-label" }, "For"), who),
        h("div", { class: "field" }, h("span", { class: "field-label" }, "Providers"), all.el, checks),
        h(
          "fieldset",
          { class: "ai-limit-set" },
          h("legend", { class: "field-label" }, "Tokens"),
          h("div", { class: "ai-form-row ai-form-row-3" }, cell("Per day", daily), cell("Per week", weekly), cell("Per month", monthly)),
        ),
        h(
          "fieldset",
          { class: "ai-limit-set" },
          h("legend", { class: "field-label" }, "Spending (USD)"),
          h("div", { class: "ai-form-row ai-form-row-3" }, cell("Per day", dailyCost), cell("Per week", weeklyCost), cell("Per month", monthlyCost)),
          h("span", { class: "field-hint" }, "Counted from each model's price under Prices. Weeks start on Monday."),
        ),
        status,
      ),
      actions: [
        { label: "Cancel", variant: "ghost", onClick: () => undefined },
        {
          label: "Save",
          variant: "primary",
          keepOpen: true,
          onClick: async (close) => {
            status.hidden = true;
            const tokens = [daily, weekly, monthly].map((el) => numberOrNull(el.value));
            const money = [dailyCost, weeklyCost, monthlyCost].map((el) => numberOrNull(el.value.replace("$", "")));
            if (tokens.some((v) => Number.isNaN(v))) formError(status, new Error("Token limits are whole numbers."));
            if (money.some((v) => Number.isNaN(v))) formError(status, new Error("Spending limits are amounts in dollars, such as 2.50."));
            const whole = (v: number | null | undefined) => (v === null || v === undefined ? null : Math.round(v));
            try {
              await ctx.api.put(`/api/ai/limits/${encodeURIComponent(who.value)}`, {
                providers: all.isChecked() ? null : boxes.filter((b) => b.box.checked).map((b) => b.p.id),
                dailyTokens: whole(tokens[0]),
                weeklyTokens: whole(tokens[1]),
                monthlyTokens: whole(tokens[2]),
                dailyCost: money[0] ?? null,
                weeklyCost: money[1] ?? null,
                monthlyCost: money[2] ?? null,
              });
            } catch (error) {
              formError(status, error);
            }
            close();
            await load();
          },
        },
      ],
    });
  }

  // -------------------------------------------------------------- chats
  let chatUser = "";
  let chatQuery = "";

  async function renderChats(data: Overview): Promise<void> {
    const userSelect = h("select", { class: "select select-sm", ariaLabel: "Account" }, h("option", { value: "" }, "All accounts"));
    for (const u of data.users ?? []) userSelect.appendChild(h("option", { value: String(u.id) }, u.displayName || u.username));
    userSelect.value = chatUser;
    const searchInput = h("input", { class: "input input-sm", type: "search", placeholder: "Search", ariaLabel: "Search chats", value: chatQuery, autocomplete: "off", dataset: { keep: "chat-search" } });
    const listEl = h("div", { class: "ai-rows" });
    body.append(h("div", { class: "ai-set-filters" }, userSelect, searchInput), listEl);
    let timer = 0;
    const fetchList = async () => {
      try {
        const result = await ctx.api.get<{ items: Conversation[] }>("/api/ai/admin/conversations", {
          ...(chatUser ? { userId: chatUser } : {}),
          ...(chatQuery ? { q: chatQuery } : {}),
        });
        if (page !== "chats") return;
        listEl.replaceChildren(
          ...result.items.map((c) =>
            row({
              title: c.title || "New chat",
              detail: `${c.owner ?? "?"} · ${c.messageCount ?? 0} messages · ${relativeTime(c.updatedAt)}`,
              ...(c.running ? { badge: "Writing" } : {}),
              onClick: () => options.openConversation(c.id),
            }),
          ),
        );
        if (!result.items.length) listEl.appendChild(h("p", { class: "ai-set-empty muted" }, "No chats."));
      } catch (error) {
        listEl.replaceChildren(h("div", { class: "banner banner-error" }, errorMessage(error)));
      }
    };
    userSelect.addEventListener("change", () => {
      chatUser = userSelect.value;
      void fetchList();
    });
    searchInput.addEventListener("input", () => {
      chatQuery = searchInput.value.trim();
      window.clearTimeout(timer);
      timer = window.setTimeout(() => void fetchList(), 250);
    });
    body.appendChild(h("p", { class: "ai-set-note small muted" }, "Opening someone's chat is recorded in the activity log."));
    await fetchList();
  }

  // -------------------------------------------------------------- usage
  /** Everyone together (cards, a bar per day, each model), then each
   * account, which opens its own page. */
  function renderUsage(data: Overview): void {
    const none = { today: 0, week: 0, month: 0, costToday: 0, costWeek: 0, costMonth: 0, lastAt: 0 };
    const users = data.users ?? [];
    const rowsData = users
      .map((u) => ({ u, used: data.usage.find((x) => x.userId === u.id) ?? { ...none, userId: u.id } }))
      .sort(
        (a, b) =>
          (b.used.estimateMonth ?? 0) - (a.used.estimateMonth ?? 0) || b.used.month - a.used.month || a.u.username.localeCompare(b.u.username),
      );
    const sum = (pick: (u: UsageRow) => number | undefined) => data.usage.reduce((total, u) => total + (pick(u) ?? 0), 0);
    const card = (label: string, tokens: number, estimate: number, counted: number) =>
      usageCard(label, `${formatTokens(tokens)} tokens`, `${formatEstimate(estimate)} estimated${counted ? ` · ${formatUsd(counted)} counted` : ""}`);
    body.appendChild(h("h3", { class: "ai-set-subtitle ai-usage-first" }, "Everyone"));
    body.appendChild(
      h(
        "div",
        { class: "ai-usage-cards" },
        card("Today", sum((u) => u.today), sum((u) => u.estimateToday), sum((u) => u.costToday)),
        card("This week", sum((u) => u.week), sum((u) => u.estimateWeek), sum((u) => u.costWeek)),
        card("This month", sum((u) => u.month), sum((u) => u.estimateMonth), sum((u) => u.costMonth)),
        usageCard("Accounts that used it", String(data.usage.filter((u) => u.month > 0).length), `of ${users.length} this month`),
      ),
    );

    // Each account: its use and cost; a row opens its days and models.
    body.appendChild(h("h3", { class: "ai-set-subtitle" }, "Each account"));
    const table = h("table", { class: "table ai-usage-table" });
    table.appendChild(
      h(
        "thead",
        {},
        h(
          "tr",
          {},
          h("th", {}, "Account"),
          h("th", { class: "num" }, "Today"),
          h("th", { class: "num" }, "This week"),
          h("th", { class: "num" }, "This month"),
          h("th", { class: "num" }, "Est. cost, month"),
          h("th", { class: "num" }, "Counted, month"),
          h("th", {}, "Last used"),
        ),
      ),
    );
    const tbody = h("tbody", {});
    for (const { u, used } of rowsData) {
      const open = () => {
        usageUser = u.id;
        render();
        body.scrollTop = 0;
      };
      tbody.appendChild(
        h(
          "tr",
          { class: "ai-usage-row" },
          h("td", {}, h("button", { class: "ai-usage-open", type: "button", onClick: open }, u.displayName || u.username, iconSvg("chevronRight", 12))),
          h("td", { class: "num" }, formatTokens(used.today)),
          h("td", { class: "num" }, formatTokens(used.week)),
          h("td", { class: "num" }, formatTokens(used.month)),
          h("td", { class: "num" }, formatEstimate(used.estimateMonth)),
          h("td", { class: "num muted" }, formatUsd(used.costMonth)),
          h("td", { class: "muted" }, used.lastAt ? relativeTime(used.lastAt) : "—"),
        ),
      );
    }
    table.appendChild(tbody);
    body.appendChild(h("div", { class: "ai-table-wrap" }, table));

    // Everyone's days and models, once loaded.
    const later = h("div", { class: "ai-usage-later" }, h("p", { class: "ai-set-loading muted" }, "Loading…"));
    body.append(
      later,
      h(
        "p",
        { class: "ai-set-note small muted" },
        "Est. cost is the tokens at each model's API price, signed-in plans included. Counted is what spending limits count (a signed-in plan counts nothing). Open an account for its own days and models.",
      ),
    );
    void ctx.api
      .get<UsageDetail>("/api/ai/admin/usage", { days: "30" })
      .then((detail) => {
        if (page !== "usage" || usageUser !== null) return;
        later.replaceChildren(
          h("h3", { class: "ai-set-subtitle" }, "Tokens per day, everyone, last 30 days"),
          dailyChart(detail.days),
          h("h3", { class: "ai-set-subtitle" }, "By model, everyone, last 30 days"),
          usageModels(detail.models, true),
        );
      })
      .catch((error: unknown) => later.replaceChildren(h("div", { class: "banner banner-error" }, errorMessage(error))));
  }

  // ------------------------------------------------------------- prices
  const SOURCE_TEXT: Record<PricedModel["source"], string> = {
    set: "Set here",
    list: "Provider's list",
    "built-in": "Built-in",
    local: "Free (local)",
    plan: "In your plan",
    none: "No price",
  };

  /** Input, output, cached and cache-write cells for a price. */
  function priceCells(price: Price | null): HTMLElement[] {
    if (!price) return [0, 1, 2, 3].map(() => h("td", { class: "num muted" }, "—"));
    return [price.input, price.output, price.cached ?? price.input, price.cacheWrite ?? price.input].map((value, i) =>
      h("td", { class: `num${i > 1 && (i === 2 ? price.cached : price.cacheWrite) === undefined ? " muted" : ""}` }, formatPrice(value)),
    );
  }

  function priceHead(first: string, last: string | null): HTMLElement {
    return h(
      "thead",
      {},
      h(
        "tr",
        {},
        h("th", {}, first),
        h("th", { class: "num" }, "Input"),
        h("th", { class: "num" }, "Output"),
        h("th", { class: "num" }, "Cached"),
        h("th", { class: "num" }, "Cache write"),
        last === null ? null : h("th", {}, last),
      ),
    );
  }

  async function renderPrices(listing?: PriceListing): Promise<void> {
    if (!listing) {
      if (!body.childElementCount) body.appendChild(h("div", { class: "ai-set-loading muted" }, "Loading…"));
      try {
        listing = await ctx.api.get<PriceListing>("/api/ai/prices");
      } catch (error) {
        if (page === "prices") body.replaceChildren(h("div", { class: "banner banner-error" }, errorMessage(error)));
        return;
      }
      if (disposed || page !== "prices") return;
    }
    const data = listing;
    const restore = body.querySelector(".ai-price-note") ? keepPlace() : null;
    actions.replaceChildren();
    body.replaceChildren();
    const refresh = h("button", { class: "btn btn-sm", type: "button" }, iconSvg("refresh", 13), h("span", {}, "Update prices"));
    refresh.title = "Ask each provider's model list for its prices now";
    refresh.addEventListener("click", async () => {
      refresh.disabled = true;
      try {
        const next = await ctx.api.post<PriceListing>("/api/ai/prices/refresh", {});
        if (disposed || page !== "prices") return;
        await renderPrices(next);
        const failed = (next.results ?? []).filter((r) => r.error);
        if (failed.length) {
          body.prepend(h("div", { class: "banner banner-error" }, failed.map((r) => `${r.name}: ${r.error}`).join(" · ")));
        }
      } catch (error) {
        refresh.disabled = false;
        body.prepend(h("div", { class: "banner banner-error" }, errorMessage(error)));
      }
    });
    actions.appendChild(refresh);
    body.appendChild(
      h(
        "p",
        { class: "ai-set-note ai-price-note small muted" },
        "USD per million tokens. A price set here comes first, then the provider's own list (checked daily), then the built-in list. Cached input is what the provider reads back from its prompt cache; reasoning counts as output.",
      ),
    );
    if (!data.providers.length) body.appendChild(h("p", { class: "ai-set-empty muted" }, "Connect a provider to see its models' prices."));
    for (const provider of data.providers) {
      const checked = provider.local ? "Runs locally: free" : provider.checkedAt ? `List checked ${relativeTime(provider.checkedAt)}` : "List not checked yet";
      const table = h("table", { class: "table ai-usage-table ai-price-table" }, priceHead("Model", "From"));
      const tbody = h("tbody", {});
      for (const item of provider.models) {
        const from = h("span", { class: `ai-price-from is-${item.source}` }, SOURCE_TEXT[item.source]);
        if (item.match) from.title = `Built-in: ${item.match}`;
        tbody.appendChild(
          h(
            "tr",
            { class: "ai-usage-row" },
            h(
              "td",
              {},
              h("button", { class: "ai-usage-open", type: "button", onClick: () => editPrice(provider, item) }, item.model, iconSvg("edit", 12)),
              ...(item.price ? priceRules(item.price) : []).map((rule) => h("span", { class: "ai-price-rule small muted" }, rule)),
            ),
            ...priceCells(item.price),
            h("td", {}, from),
          ),
        );
      }
      if (!provider.models.length) tbody.appendChild(h("tr", {}, h("td", { class: "muted", colspan: 6 }, "No models chosen.")));
      table.appendChild(tbody);
      body.appendChild(
        h(
          "section",
          { class: `ai-price-provider${provider.enabled ? "" : " is-off"}` },
          h(
            "div",
            { class: "ai-price-head" },
            providerMark(provider.kind, 26),
            h("span", { class: "ai-card-names" }, h("span", { class: "ai-card-title" }, provider.name), h("span", { class: "ai-card-sub small muted" }, `${provider.kindLabel} · ${checked}`)),
          ),
          h("div", { class: "ai-table-wrap" }, table),
        ),
      );
    }
    body.appendChild(builtInList(data));
    restore?.();
  }

  /** The built-in list, searchable. */
  function builtInList(data: PriceListing): HTMLElement {
    const all = [...data.builtIn.models.map((p) => ({ ...p, key: p.name ?? "", isPattern: false })), ...data.builtIn.patterns.map((p) => ({ ...p, key: p.pattern ?? "", isPattern: true }))];
    const search = h("input", { class: "input input-sm ai-price-search", type: "search", placeholder: `Search ${all.length} names and patterns`, ariaLabel: "Search the built-in prices", spellcheck: false, value: priceBuiltinQuery, dataset: { keep: "price-search" } });
    const tbody = h("tbody", {});
    const draw = () => {
      const q = search.value.trim().toLowerCase();
      const shown = all.filter((p) => !q || p.key.toLowerCase().includes(q));
      tbody.replaceChildren(
        ...shown.map((p) =>
          h(
            "tr",
            {},
            h("td", {}, h("span", { class: p.isPattern ? "ai-price-pattern" : "" }, p.key)),
            ...priceCells({ input: p.input, output: p.output, cached: p.cached, cacheWrite: p.cacheWrite }),
          ),
        ),
      );
      if (!shown.length) tbody.appendChild(h("tr", {}, h("td", { class: "muted", colspan: 5 }, "Nothing matches.")));
    };
    search.addEventListener("input", () => {
      priceBuiltinQuery = search.value;
      draw();
    });
    draw();
    return h(
      "details",
      { class: "ai-advanced ai-price-builtin" },
      h("summary", {}, `Built-in list · ${data.builtIn.models.length} models, ${data.builtIn.patterns.length} patterns`),
      h("p", { class: "small muted" }, "Used for models the provider's list does not price. Names are matched without case, a vendor prefix, a date or an effort; patterns (* matches anything) after, first match wins. From 9router's price table, with Anthropic's published prices for Claude."),
      search,
      h("div", { class: "ai-table-wrap" }, h("table", { class: "table ai-usage-table ai-price-table" }, priceHead("Model or pattern", null), tbody)),
    );
  }

  function editPrice(provider: PriceListing["providers"][number], item: PricedModel): void {
    const base = item.source === "set" ? item.fallback : { price: item.price, source: item.source, match: item.match };
    const current = item.source === "set" ? item.price : null;
    const status = h("div", { class: "field-error", hidden: true });
    const field = (label: string, value: number | undefined, fallback: number | undefined) => {
      const input = h("input", {
        class: "input",
        inputMode: "decimal",
        placeholder: fallback === undefined ? "" : String(fallback),
        value: value === undefined ? "" : String(value),
        ariaLabel: `${label}, USD per million tokens`,
      });
      return { input, el: h("label", { class: "field" }, h("span", { class: "field-label" }, label), h("span", { class: "ai-price-input" }, h("span", { class: "muted" }, "$"), input)) };
    };
    const bp = base?.price ?? null;
    const input = field("Input", current?.input, bp?.input);
    const output = field("Output", current?.output, bp?.output);
    const cached = field("Cached input", current?.cached, bp?.cached ?? bp?.input);
    const write = field("Cache write", current?.cacheWrite, bp?.cacheWrite ?? bp?.input);
    // Peak hours and long-prompt prices stay as they are.
    const rules = (current ?? bp) ? priceRules((current ?? bp)!) : [];
    const otherwise =
      base && base.source !== "none"
        ? `Without a price here: ${SOURCE_TEXT[base.source].toLowerCase()}${base.match ? ` (${base.match})` : ""}${bp ? `, ${formatPrice(bp.input)} in, ${formatPrice(bp.output)} out` : ""}.`
        : "Without a price here it counts as free.";
    const save = async (price: Price | null, close: () => void) => {
      try {
        const next = await ctx.api.put<PriceListing>(`/api/ai/providers/${provider.id}/prices`, { model: item.model, price });
        close();
        if (!disposed && page === "prices") await renderPrices(next);
      } catch (error) {
        formError(status, error);
      }
    };
    modal({
      within: ctx.root,
      title: item.model,
      body: h(
        "div",
        { class: "ai-form" },
        h("p", { class: "small muted" }, `${provider.name}. USD per million tokens; empty fields take the value shown.`),
        h("div", { class: "ai-form-row" }, input.el, output.el),
        h("div", { class: "ai-form-row" }, cached.el, write.el),
        rules.length ? h("p", { class: "small muted" }, `Kept as they are: ${rules.join("; ")}.`) : null,
        h("p", { class: "small muted" }, otherwise),
        status,
      ),
      actions: [
        ...(item.source === "set"
          ? [{ label: "Remove this price", variant: "ghost" as const, keepOpen: true, onClick: (close: () => void) => save(null, close) }]
          : []),
        { label: "Cancel", variant: "ghost", onClick: () => undefined },
        {
          label: "Save",
          variant: "primary",
          keepOpen: true,
          onClick: async (close) => {
            status.hidden = true;
            const read = (f: { input: HTMLInputElement }, fallback: number | undefined) => {
              const value = numberOrNull(f.input.value);
              if (Number.isNaN(value) || (value !== null && value < 0)) formError(status, new Error("Prices are a number of dollars, 0 or more."));
              return value ?? fallback;
            };
            const keep = current ?? bp;
            const price: Price = {
              input: read(input, bp?.input) ?? 0,
              output: read(output, bp?.output) ?? 0,
              ...(keep?.tiers?.length ? { tiers: keep.tiers } : {}),
              ...(keep?.multipliers?.length ? { multipliers: keep.multipliers } : {}),
            };
            const c = read(cached, bp?.cached);
            const w = read(write, bp?.cacheWrite);
            if (c !== undefined) price.cached = c;
            if (w !== undefined) price.cacheWrite = w;
            await save(price, close);
          },
        },
      ],
    });
  }

  async function renderUsageDetail(data: Overview, userId: number): Promise<void> {
    const account = (data.users ?? []).find((u) => u.id === userId);
    title.textContent = account ? account.displayName || account.username : "Usage";
    body.appendChild(h("div", { class: "ai-set-loading muted" }, "Loading…"));
    let detail: UsageDetail;
    try {
      detail = await ctx.api.get<UsageDetail>(`/api/ai/admin/usage/${userId}`, { days: "30" });
    } catch (error) {
      body.replaceChildren(h("div", { class: "banner banner-error" }, errorMessage(error)));
      return;
    }
    if (page !== "usage" || usageUser !== userId) return;
    body.replaceChildren();
    const a = detail.allowance;
    body.appendChild(usageTotals(detail));
    // Its limits, each with how much is used.
    const limits = allowanceLimits(a);
    const source: Record<string, string> = { admin: "Administrator: not limited", user: "Its own rule", group: "Its groups' rules", default: "The rule for everyone", none: "No rule: not limited" };
    body.appendChild(h("h3", { class: "ai-set-subtitle" }, "Limits"));
    body.appendChild(
      h(
        "div",
        { class: "ai-usage-limits" },
        h("p", { class: "small muted" }, source[a.source] ?? a.source),
        ...limits.map((limit) =>
          h(
            "div",
            { class: `ai-usage-limit${limit.share >= 1 ? " is-full" : ""}` },
            h("span", { class: "small" }, limit.text),
            h("span", { class: "ai-allowance-bar" }, h("span", { style: `width:${Math.round(Math.min(1, limit.share) * 100)}%` })),
          ),
        ),
      ),
    );
    body.appendChild(h("h3", { class: "ai-set-subtitle" }, "Tokens per day, last 30 days"));
    body.appendChild(dailyChart(detail.days));
    body.appendChild(h("h3", { class: "ai-set-subtitle" }, "By model, last 30 days"));
    body.appendChild(usageModels(detail.models, true));
    body.appendChild(h("p", { class: "ai-set-note small muted" }, "Est. cost is the tokens at API prices (signed-in plans included); Counted is what spending limits count."));
  }

  void load();
  // ------------------------------------------------------------- memory
  /** The account's own memory: its two switches, how full it is, and the
   * memories by kind, each changed or forgotten in place. */
  // ------------------------------------------------------------- GitHub
  async function renderGithub(): Promise<void> {
    const loading = h("div", { class: "ai-set-loading muted" }, "Loading…");
    body.appendChild(loading);
    let data: GithubView;
    try {
      data = await ctx.api.get<GithubView>("/api/ai/github");
    } catch (error) {
      loading.replaceWith(h("div", { class: "banner banner-error" }, errorMessage(error)));
      return;
    }
    if (disposed || page !== "github") return;
    paintGithub(data);
  }

  function paintGithub(data: GithubView): void {
    stopGithubPoll?.();
    stopGithubPoll = null;
    actions.replaceChildren();
    body.replaceChildren();
    const mark = (): HTMLElement => h("span", { class: "ai-tile-icon ai-gh-icon" }, iconSvg("github", 20));
    const connection = data.connection;
    if (connection) {
      const disconnect = h("button", { class: "btn btn-sm", type: "button" }, "Disconnect");
      disconnect.addEventListener("click", async () => {
        const ok = await confirmDialog({
          title: "Disconnect GitHub?",
          message: `The agent stops working on GitHub as @${connection.login}. To end the sign-in on GitHub too, revoke it in your GitHub settings under Applications.`,
          confirmLabel: "Disconnect",
          danger: true,
          within: ctx.root,
        });
        if (!ok) return;
        disconnect.disabled = true;
        try {
          paintGithub(await ctx.api.del<GithubView>("/api/ai/github"));
          ctx.toast.success("GitHub disconnected.");
        } catch (error) {
          disconnect.disabled = false;
          ctx.toast.error(errorMessage(error));
        }
      });
      body.appendChild(
        h(
          "section",
          { class: "ai-gh-card" },
          h(
            "div",
            { class: "ai-gh-lead" },
            mark(),
            h(
              "div",
              { class: "ai-gh-who" },
              h("strong", {}, `@${connection.login}`),
              h("span", { class: "small muted" }, [connection.name, `connected ${relativeTime(connection.connectedAt)}`].filter(Boolean).join(" · ")),
            ),
            disconnect,
          ),
          h(
            "p",
            { class: "small muted" },
            "The agent reads and changes GitHub as you when you ask it to: your repositories, issues and pull requests. It can copy a repository into your files and commit changes to a branch. Changes on GitHub wait for your OK unless the chat allows everything.",
          ),
          data.commands ? h("p", { class: "small muted" }, `In its commands, git and gh are signed in as @${connection.login}.`) : null,
        ),
      );
    } else if (data.configured) {
      const connect = h("button", { class: "btn btn-primary", type: "button" }, iconSvg("github", 14), h("span", {}, "Connect GitHub"));
      const card = h(
        "section",
        { class: "ai-gh-card" },
        h(
          "div",
          { class: "ai-gh-lead" },
          mark(),
          h("div", { class: "ai-gh-who" }, h("strong", {}, "Connect your GitHub account"), h("span", { class: "small muted" }, "The agent works on GitHub as you: your repositories, issues and pull requests.")),
        ),
        h("div", { class: "ai-gh-actions" }, connect),
      );
      connect.addEventListener("click", () => void startGithub(card, connect));
      body.appendChild(card);
    } else {
      body.appendChild(
        h(
          "section",
          { class: "ai-gh-card" },
          h(
            "div",
            { class: "ai-gh-lead" },
            mark(),
            h(
              "div",
              { class: "ai-gh-who" },
              h("strong", {}, "GitHub sign-in is being set up"),
              h("span", { class: "small muted" }, isAdmin ? "Enter your GitHub OAuth App's Client ID below, then connect your account." : "An administrator turns it on in RAST AI Settings → GitHub."),
            ),
          ),
        ),
      );
    }
    if (isAdmin) body.appendChild(githubSetup(data));
  }

  /** The code to type on GitHub, then polling until it is approved. */
  async function startGithub(card: HTMLElement, connect: HTMLButtonElement): Promise<void> {
    connect.disabled = true;
    let started: GithubStarted;
    try {
      started = await ctx.api.post<GithubStarted>("/api/ai/github/connect", {});
    } catch (error) {
      connect.disabled = false;
      ctx.toast.error(errorMessage(error));
      return;
    }
    if (disposed || page !== "github") return;
    const status = h("p", { class: "ai-gh-status small muted" }, h("span", { class: "spinner spinner-sm" }), h("span", {}, "Waiting for you to approve it on GitHub…"));
    const code = h(
      "button",
      { class: "ai-gh-code", type: "button", title: "Copy the code" },
      started.userCode,
      iconSvg("copy", 14),
    );
    code.addEventListener("click", () => void copyText(started.userCode).then((ok) => ok && ctx.toast.success("Code copied.")));
    const open = h(
      "a",
      { class: "btn btn-primary", href: started.verificationUri, target: "_blank", rel: "noopener" },
      iconSvg("external", 14),
      h("span", {}, "Open GitHub"),
    );
    open.addEventListener("click", () => void copyText(started.userCode));
    const cancel = h("button", { class: "btn btn-ghost", type: "button" }, "Cancel");
    card.replaceChildren(
      h(
        "div",
        { class: "ai-gh-device" },
        h("strong", {}, "Type this code on GitHub"),
        code,
        h("div", { class: "ai-gh-actions" }, open, cancel),
        status,
      ),
    );
    let stopped = false;
    let timer = 0;
    const stop = (): void => {
      stopped = true;
      window.clearTimeout(timer);
    };
    stopGithubPoll = stop;
    cancel.addEventListener("click", () => {
      stop();
      void ctx.api.post("/api/ai/github/connect/cancel", { state: started.state }).catch(() => undefined);
      void renderGithubAgain();
    });
    const poll = async (): Promise<void> => {
      if (stopped || disposed || page !== "github") return;
      try {
        const answer = await ctx.api.post<{ status: string; github?: GithubView }>("/api/ai/github/connect/poll", { state: started.state });
        if (stopped) return;
        if (answer.status === "connected" && answer.github) {
          stop();
          ctx.toast.success(`GitHub connected as @${answer.github.connection?.login ?? ""}.`);
          paintGithub(answer.github);
          return;
        }
      } catch (error) {
        if (stopped) return;
        stop();
        status.replaceChildren(h("span", { class: "ai-gh-failed" }, errorMessage(error)));
        const again = h("button", { class: "btn btn-sm", type: "button", onClick: () => void renderGithubAgain() }, "Start again");
        status.appendChild(again);
        return;
      }
      timer = window.setTimeout(() => void poll(), Math.max(2, started.interval) * 1000);
    };
    timer = window.setTimeout(() => void poll(), Math.max(2, started.interval) * 1000);
  }

  async function renderGithubAgain(): Promise<void> {
    body.replaceChildren();
    await renderGithub();
  }

  /** Administrators: the OAuth App every account signs in with. */
  function githubSetup(data: GithubView): HTMLElement {
    const input = h("input", { class: "input", type: "text", placeholder: "Client ID, like Ov23liA1b2C3d4E5f6G7", spellcheck: false, autocomplete: "off" });
    input.value = data.clientId ?? "";
    const save = h("button", { class: "btn btn-sm", type: "button" }, "Save");
    save.addEventListener("click", async () => {
      save.disabled = true;
      try {
        paintGithub(await ctx.api.put<GithubView>("/api/ai/github/client-id", { clientId: input.value.trim() }));
        ctx.toast.success(input.value.trim() ? "GitHub sign-in is on." : "GitHub sign-in is off.");
      } catch (error) {
        save.disabled = false;
        ctx.toast.error(errorMessage(error));
      }
    });
    const site = window.location.origin;
    const copySite = h("button", { class: "btn btn-ghost btn-icon btn-sm", type: "button", title: "Copy", ariaLabel: "Copy this server's address" }, iconSvg("copy", 13));
    copySite.addEventListener("click", () => void copyText(site).then((ok) => ok && ctx.toast.success("Address copied.")));
    const steps = h(
      "details",
      { class: "ai-gh-steps" },
      h("summary", { class: "small" }, "How to get a Client ID"),
      h(
        "ol",
        { class: "small muted" },
        h("li", {}, "On GitHub open ", h("a", { href: "https://github.com/settings/applications/new", target: "_blank", rel: "noopener" }, "New OAuth App"), " (an organization's OAuth Apps work too)."),
        h("li", {}, "Name it RAST AI. For Homepage URL and Authorization callback URL use this server's address: ", h("code", {}, site), copySite),
        h("li", {}, "Register the application, tick Enable Device Flow and click Update application."),
        h("li", {}, "Copy its Client ID here. The client secret stays unused."),
      ),
    );
    return h(
      "section",
      { class: "ai-gh-setup" },
      h("h3", { class: "ai-set-subtitle" }, "Sign-in for this server"),
      h("p", { class: "small muted" }, "One GitHub OAuth App serves every account here; each person connects their own GitHub account with it."),
      h("div", { class: "ai-gh-row" }, input, save),
      steps,
    );
  }

  async function renderMemory(restoreTop = 0): Promise<void> {
    // Same-page reloads (forget / edit) keep the old content until the new data
    // arrives, so the page does not flash "Loading…" or snap to the top.
    const loading = h("div", { class: "ai-set-loading muted" }, "Loading…");
    if (!restoreTop) body.replaceChildren(loading);
    let data: MemoryView;
    let spaces: Space[] = [];
    try {
      spaces = (await ctx.api.get<{ spaces: Space[] }>("/api/ai/spaces").catch(() => ({ spaces: [] as Space[] }))).spaces;
      if (memoryGroup && !spaces.some((space) => space.groupId === memoryGroup)) memoryGroup = null;
      data = await ctx.api.get<MemoryView>(`/api/ai/memory${memoryQuery()}`);
    } catch (error) {
      const banner = h("div", { class: "banner banner-error" }, errorMessage(error));
      if (disposed || page !== "memory") return;
      if (loading.isConnected) loading.replaceWith(banner);
      else if (body.firstElementChild?.matches(".banner-error")) body.firstElementChild.replaceWith(banner);
      else body.prepend(banner);
      return;
    }
    if (disposed || page !== "memory") return;
    body.replaceChildren();
    actions.replaceChildren();
    addButton("Add", () => editMemory(data, null));
    if (restoreTop) window.requestAnimationFrame(() => (body.scrollTop = restoreTop));
    const group = spaces.find((space) => space.groupId === memoryGroup) ?? null;
    // Yours, or a group's (shared by its members, kept in its chats).
    if (spaces.length) {
      const tab = (label: string, id: number | null) => {
        const button = h("button", { class: `ai-seg-btn${memoryGroup === id ? " is-active" : ""}`, type: "button" }, label);
        button.addEventListener("click", () => {
          if (memoryGroup === id) return;
          memoryGroup = id;
          render();
        });
        return button;
      };
      const seg = h("div", { class: "ai-seg ai-mem-spaces", role: "group", ariaLabel: "Whose memory" }, tab("Mine", null), ...spaces.map((space) => tab(space.name, space.groupId)));
      seg.style.gridTemplateColumns = `repeat(${spaces.length + 1}, auto)`;
      body.appendChild(seg);
    }

    const choice = (label: string, hint: string, key: "remember" | "searchChats") => {
      const control = switchControl({
        label,
        hint,
        checked: data[key],
        onChange: async (on) => {
          control.input.disabled = true;
          try {
            await ctx.api.put(`/api/ai/memory/settings${memoryQuery()}`, { [key]: on });
            data[key] = on;
          } catch (error) {
            control.input.checked = !on;
            ctx.toast.error(errorMessage(error));
          } finally {
            control.input.disabled = false;
          }
        },
      });
      return h("div", { class: "ai-set-switch" }, control.el);
    };
    const share = data.maxChars ? Math.min(1, data.usedChars / data.maxChars) : 0;
    const meter = h("span", { class: "ai-mem-meter-fill" });
    meter.style.width = `${Math.round(share * 100)}%`;
    body.appendChild(
      h(
        "section",
        { class: "ai-mem-intro" },
        h(
          "div",
          { class: "ai-mem-lead" },
          h("span", { class: "ai-tile-icon ai-mem-icon" }, iconSvg("memory", 20)),
          h(
            "div",
            {},
            h("strong", {}, group ? `The agent remembers the ${group.name} group` : "The agent remembers you"),
            h(
              "p",
              { class: "small muted" },
              group
                ? "Notes shared by every member: saved in the group's chats and read at the start of each of them."
                : "Short notes it saves as you chat and reads at the start of every chat. Type /remember in a chat to save what matters from it.",
            ),
          ),
        ),
        group
          ? choice("Remember between the group's chats", "Save and use notes about the group and its work", "remember")
          : choice("Remember between chats", "Save and use notes about you and your work", "remember"),
        group
          ? choice("Look up the group's earlier chats", "Search and read the group's earlier chats when someone refers to them", "searchChats")
          : choice("Look up earlier chats", "Search and read your earlier chats when you refer to them", "searchChats"),
        h(
          "div",
          { class: "ai-mem-meter", title: `${data.usedChars} of ${data.maxChars} characters` },
          h("span", { class: "ai-mem-meter-bar" }, meter),
          h("span", { class: "small muted" }, `${data.usedChars.toLocaleString()} of ${data.maxChars.toLocaleString()} characters`),
        ),
      ),
    );

    const section = (kind: MemoryItem["kind"], heading: string): void => {
      const items = data.items.filter((m) => m.kind === kind);
      if (!items.length) return;
      body.appendChild(h("h3", { class: "ai-set-subtitle" }, heading));
      body.appendChild(
        h(
          "div",
          { class: "ai-mem-list" },
          ...items.map((item) =>
            h(
              "div",
              { class: "ai-mem-item" },
              h(
                "div",
                { class: "ai-mem-text" },
                h("span", {}, item.content),
                h(
                  "span",
                  { class: "ai-mem-meta small muted" },
                  relativeTime(item.updatedAt),
                  item.conversationId && item.conversationTitle
                    ? h(
                        "button",
                        {
                          class: "ai-mem-from",
                          type: "button",
                          title: "Open the chat it was saved in",
                          onClick: () => options.openConversation(item.conversationId!),
                        },
                        `· ${item.conversationTitle}`,
                      )
                    : null,
                ),
              ),
              h(
                "button",
                { class: "btn btn-ghost btn-icon btn-sm", type: "button", title: "Change", ariaLabel: "Change this memory", onClick: () => editMemory(data, item) },
                iconSvg("edit", 14),
              ),
              h(
                "button",
                {
                  class: "btn btn-ghost btn-icon btn-sm",
                  type: "button",
                  title: "Forget",
                  ariaLabel: "Forget this memory",
                  onClick: async () => {
                    try {
                      await ctx.api.del(`/api/ai/memory/${item.id}${memoryQuery()}`);
                      render();
                    } catch (error) {
                      ctx.toast.error(errorMessage(error));
                    }
                  },
                },
                iconSvg("trash", 14),
              ),
            ),
          ),
        ),
      );
    };
    if (!data.items.length) {
      body.appendChild(
        h(
          "p",
          { class: "ai-set-empty muted" },
          group
            ? "The group's memory is empty so far. The agent adds notes in the group's chats, and every member can add some with Add."
            : "Your memory is empty so far. The agent adds notes as you chat, and you can add your own with Add.",
        ),
      );
      return;
    }
    section("about", group ? "About the group" : "About you");
    section("note", "Notes");
    body.appendChild(
      h(
        "div",
        { class: "ai-mem-foot" },
        h(
          "button",
          {
            class: "btn btn-ghost btn-sm ai-mem-forget",
            type: "button",
            onClick: async () => {
              const ok = await confirmDialog({
                within: ctx.root,
                title: "Forget everything",
                message: group
                  ? `Forget all ${data.items.length} memories of the ${group.name} group, for every member? The group's chats stay as they are.`
                  : `Forget all ${data.items.length} memories? Your chats stay as they are.`,
                confirmLabel: "Forget everything",
                danger: true,
              });
              if (!ok) return;
              try {
                await ctx.api.del(`/api/ai/memory${memoryQuery()}`);
                render();
              } catch (error) {
                ctx.toast.error(errorMessage(error));
              }
            },
          },
          iconSvg("trash", 13),
          h("span", {}, "Forget everything"),
        ),
      ),
    );
  }

  /** Whose memory the Memory page shows: a group's (its id), or yours. */
  function memoryQuery(): string {
    return memoryGroup ? `?groupId=${memoryGroup}` : "";
  }

  /** Add a memory, or change one. */
  function editMemory(data: MemoryView, item: MemoryItem | null): void {
    const kind = h(
      "select",
      { class: "input", ariaLabel: "Kind" },
      h("option", { value: "about" }, memoryGroup ? "About the group" : "About you"),
      h("option", { value: "note" }, "Note"),
    ) as HTMLSelectElement;
    kind.value = item?.kind ?? "note";
    const text = h("textarea", {
      class: "input ai-mem-input",
      rows: 3,
      placeholder: "One short fact, e.g. I deploy my sites to lufria.tech",
      ariaLabel: "Memory",
    }) as HTMLTextAreaElement;
    text.maxLength = data.maxItemChars;
    text.value = item?.content ?? "";
    const count = h("span", { class: "small muted" });
    const status = h("p", { class: "banner banner-error small" });
    status.hidden = true;
    const paint = (): void => {
      count.textContent = `${text.value.length} / ${data.maxItemChars}`;
    };
    text.addEventListener("input", paint);
    paint();
    modal({
      within: ctx.root,
      title: item ? "Change memory" : "Add a memory",
      body: h(
        "div",
        { class: "ai-mem-form" },
        h("label", { class: "small" }, h("span", {}, "Kind"), kind),
        text,
        h("div", { class: "ai-mem-count" }, count),
        status,
      ),
      actions: [
        { label: "Cancel", variant: "ghost", onClick: () => undefined },
        {
          label: "Save",
          variant: "primary",
          keepOpen: true,
          onClick: async (close) => {
            try {
              const body = { kind: kind.value, content: text.value };
              if (item) await ctx.api.put(`/api/ai/memory/${item.id}${memoryQuery()}`, body);
              else await ctx.api.post(`/api/ai/memory${memoryQuery()}`, body);
              close();
              if (page === "memory") render();
            } catch (error) {
              status.textContent = errorMessage(error);
              status.hidden = false;
            }
          },
        },
      ],
    });
    window.setTimeout(() => text.focus(), 40);
  }

  return {
    refresh: () => void load(),
    open: (next) => show(next),
    destroy: () => {
      disposed = true;
      stopQuotaTimer();
      stopGithubPoll?.();
      for (const stop of stops.splice(0)) stop();
    },
  };
}
