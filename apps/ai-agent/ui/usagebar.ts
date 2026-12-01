// The bar under the message box: what the chat used (turns, steps, writing
// speed; tokens and the cache's share), the limits of the provider that
// answers (its windows, time left and share used; a click lists every
// provider's), and how full the model's context is.

import type { AppContext } from "../../core/app";
import { h } from "../../core/dom";
import { iconSvg } from "../../core/icons";
import { providerMark } from "./marks";
import { openPopover, type Popover } from "./popover";
import { quotaTable } from "./quota";
import {
  chatStats,
  contextWindow,
  countedFigures,
  formatTokens,
  quotaTone,
  shortWindowName,
  shownAccount,
  windowLeft,
  type QuotaWindow,
  timeLeft,
  usageBars,
  type ChatQuota,
  type ChatQuotaAccount,
  type ChatQuotaProvider,
  type Message,
  type UsageBar,
} from "./model";

export interface UsageBarSource {
  root: HTMLElement;
  /** The open chat's messages (none for a new chat). */
  messages(): Message[];
  /** The provider that answers in this chat (or would, in a new one). */
  providerId(): string | null;
  /** Its model, for the context ring before a reply says. */
  model(): string;
}

export interface UsageBarView {
  el: HTMLElement;
  update(): void;
  /** Ask the server for the limits again. */
  refresh(): Promise<void>;
  dispose(): void;
}

const SVG = "http://www.w3.org/2000/svg";

export function createUsageBar(ctx: AppContext, source: UsageBarSource): UsageBarView {
  const statsText = h("span", {});
  const stats = h("span", { class: "ai-usage-item", title: "Messages sent, tool calls, and how fast the last reply was written" }, iconSvg("activity", 13), statsText);
  const tokensText = h("span", {});
  const tokens = h("span", { class: "ai-usage-item", title: "Tokens this chat used, and the share of its input read back from the provider's cache" }, iconSvg("database", 13), tokensText);
  const quotaText = h("span", { class: "ai-usage-quota-text" });
  const quotaIcon = h("span", { class: "ai-usage-quota-icon" }, iconSvg("gauge", 13));
  const quota = h("button", { class: "ai-usage-item ai-usage-quota", type: "button", title: "Usage limits" }, quotaIcon, quotaText);
  quota.setAttribute("aria-haspopup", "dialog");
  quota.setAttribute("aria-expanded", "false");
  const ring = contextRing();
  const contextText = h("span", {});
  const context = h("span", { class: "ai-usage-item ai-usage-context" }, ring.el, contextText);
  const el = h("div", { class: "ai-usage", role: "status", ariaLabel: "Chat usage" }, stats, tokens, quota, context);

  let data: ChatQuota | null = null;
  let loading: Promise<void> | null = null;
  let popover: Popover | null = null;
  let disposed = false;

  function update(): void {
    const now = Date.now();
    const s = chatStats(source.messages());
    const parts = [`${s.turns} turn${s.turns === 1 ? "" : "s"}`];
    if (s.steps) parts.push(`${s.steps} step${s.steps === 1 ? "" : "s"}`);
    if (s.tokensPerSecond !== null) parts.push(`${Math.round(s.tokensPerSecond)} tok/s`);
    statsText.textContent = parts.join(" · ");
    stats.classList.toggle("hidden", !s.turns);
    tokensText.textContent = s.cacheHit === null ? `${formatTokens(s.tokens)} tok` : `${formatTokens(s.tokens)} tok · Cache hit ${Math.round(s.cacheHit)}%`;
    tokens.classList.toggle("hidden", !s.tokens);

    const model = s.model || source.model();
    const window_ = contextWindow(model);
    const share = window_ && s.context ? Math.min(100, (s.context * 100) / window_) : null;
    context.classList.toggle("hidden", share === null);
    if (share !== null && window_) {
      ring.set(share);
      contextText.textContent = `${Math.round(share)}%`;
      context.title = `Context: about ${formatTokens(s.context)} of ${formatTokens(window_)} tokens that ${model} reads at once`;
      context.classList.toggle("is-mid", share >= 75 && share < 90);
      context.classList.toggle("is-low", share >= 90);
    }

    const provider = data?.providers.find((p) => p.id === source.providerId());
    const account = provider ? shownAccount(provider, now) : null;
    const bars = account ? usageBars(account, now, model) : [];
    quota.classList.toggle("hidden", !provider || !account);
    quotaIcon.replaceChildren(provider ? providerMark(provider.kind, 14) : iconSvg("gauge", 13));
    if (provider && bars.length) {
      quotaText.replaceChildren(
        h("span", { class: "ai-usage-quota-name" }, provider.name),
        ...chips(bars.slice(0, 2)),
      );
      quota.title = `${provider.name}: ${bars.map((b) => `${b.name} ${100 - b.used}% left${b.resetsAt ? `, resets in ${timeLeft(b.resetsAt - now)}` : ""}`).join("; ")}`;
    } else if (provider && account) {
      // A provider that reports no limits: what RAST counted for it.
      const figures = countedFigures(account).filter((f) => f.key !== "day");
      quotaText.replaceChildren(
        h("span", { class: "ai-usage-quota-name" }, provider.name),
        ...figures.flatMap((f, i) => [
          ...(i ? [h("span", { class: "ai-usage-sep" }, "·")] : []),
          h("span", { class: "ai-usage-q is-none" }, h("span", { class: "ai-usage-q-name" }, f.short), `${formatTokens(f.tokens)} tok`),
        ]),
      );
      quota.title = `${provider.name}, counted by RAST: ${figures.map((f) => `${f.name.toLowerCase()} ${formatTokens(f.tokens)} tokens in ${f.calls} call${f.calls === 1 ? "" : "s"}`).join("; ")}`;
    }
    el.classList.toggle("hidden", Array.from(el.children).every((c) => c.classList.contains("hidden")));
    if (popover) drawPopover();
  }

  async function refresh(): Promise<void> {
    if (loading) return loading;
    loading = (async () => {
      try {
        data = await ctx.api.get<ChatQuota>("/api/ai/quota");
      } catch {
        // The bar keeps what it had; the chat works without it.
      } finally {
        loading = null;
      }
      if (!disposed) update();
    })();
    return loading;
  }

  function drawPopover(): void {
    if (!popover) return;
    const now = Date.now();
    const current = source.providerId();
    const model = chatStats(source.messages()).model || source.model();
    const providers = (data?.providers ?? [])
      .filter((p) => p.accounts.length)
      .map((p) => {
        const reporting = p.accounts.filter((a) => usageBars(a, now).length);
        return { provider: p, accounts: reporting.length ? reporting : p.accounts, counted: !reporting.length };
      })
      .sort((a, b) => Number(b.provider.id === current) - Number(a.provider.id === current));
    const checked = Math.max(0, ...(data?.providers ?? []).flatMap((p) => p.accounts.map((a) => a.quota.checkedAt ?? 0)));
    popover.el.replaceChildren(
      h("div", { class: "ai-qp-head" }, iconSvg("gauge", 15), h("strong", {}, "Usage limits")),
      ...(providers.length
        ? providers.map(({ provider, accounts, counted }) =>
            providerBlock(provider, accounts, provider.id === current, now, provider.id === current ? model : "", counted),
          )
        : [h("p", { class: "small muted ai-qp-empty" }, "The providers you may chat with show here.")]),
      ...(checked ? [h("div", { class: "ai-qp-foot small muted" }, `Reported ${agoText(now - checked)}`)] : []),
    );
    popover.place();
  }

  quota.addEventListener("click", () => {
    if (popover) {
      popover.close();
      return;
    }
    popover = openPopover(source.root, quota, h("div", {}), {
      className: "ai-qp",
      label: "Usage limits",
      onClose: () => {
        popover = null;
      },
    });
    drawPopover();
    void refresh();
  });

  // Time left moves on; the limits are asked for again now and then.
  const tick = window.setInterval(() => update(), 30_000);
  const poll = window.setInterval(() => {
    if (!document.hidden) void refresh();
  }, 5 * 60_000);

  return {
    el,
    update,
    refresh,
    dispose() {
      disposed = true;
      window.clearInterval(tick);
      window.clearInterval(poll);
      popover?.close();
    },
  };
}

/** The limits in the bar, by short name ("5h", "Week") unless two would
 * read the same. */
function chips(bars: UsageBar[]): HTMLElement[] {
  const short = bars.map((bar) => shortWindowName(bar.name));
  const clash = new Set(short).size < short.length;
  return bars.map((bar, i) => barChip(bar, clash ? bar.name : short[i]!));
}

/** One limit in the bar: its short name, a small bar of what is left and
 * the share left ("5h ▬▬ 100%"). */
function barChip(bar: UsageBar, name: string): HTMLElement {
  const left = Math.max(0, Math.min(100, 100 - bar.used));
  const fill = h("span", { class: "ai-usage-q-fill" });
  fill.style.width = `${left}%`;
  return h(
    "span",
    { class: `ai-usage-q is-${quotaTone(left)}` },
    h("span", { class: "ai-usage-q-name" }, name),
    h("span", { class: "ai-usage-q-track" }, fill),
    h("span", { class: "ai-usage-q-pct" }, `${left}%`),
  );
}

function providerBlock(
  provider: ChatQuotaProvider,
  accounts: ChatQuotaAccount[],
  current: boolean,
  now: number,
  model: string,
  counted: boolean,
): HTMLElement {
  const shown = shownAccount(provider, now);
  const several = accounts.length > 1;
  const who = (account: ChatQuotaAccount) => {
    const bits = [account.label, account.plan ? `Plan: ${account.plan}` : ""].filter(Boolean).join(" · ");
    const resting = account.resting && account.resting.until > now ? ` · rests ${timeLeft(account.resting.until - now)}` : "";
    return bits || resting
      ? h("span", { class: "ai-qp-who" }, account.id === shown?.id ? iconSvg("sparkle", 12) : null, `${bits}${resting}`)
      : null;
  };
  return h(
    "section",
    { class: "ai-qp-provider" },
    h(
      "div",
      { class: "ai-qp-title" },
      providerMark(provider.kind, 18),
      h("strong", {}, provider.name),
      current ? h("span", { class: "ai-qp-current" }, "current") : null,
      several ? null : who(accounts[0] as ChatQuotaAccount),
    ),
    ...accounts.flatMap((account, i) => [
      several ? h("div", { class: "ai-qp-account" }, who(account) ?? h("span", { class: "ai-qp-who" }, `Account ${i + 1}`)) : null,
      ...(counted ? countedRows(account) : [quotaTable(ranked(account, model), { now, compact: true, kind: provider.kind })]),
    ]),
    counted ? h("div", { class: "ai-qp-note small muted" }, "Counted by RAST from the chats on this server.") : null,
  );
}

function countedRows(account: ChatQuotaAccount): HTMLElement[] {
  return countedFigures(account).map((f) =>
    h(
      "div",
      { class: "ai-qp-count" },
      h("span", { class: "ai-qp-name" }, f.name),
      h("span", { class: "ai-qp-value" }, `${formatTokens(f.tokens)} tok · ${f.calls} call${f.calls === 1 ? "" : "s"}`),
    ),
  );
}

/** The account's windows, its model's first (as the bar picks them). */
function ranked(account: ChatQuotaAccount, model: string): QuotaWindow[] {
  const windows = (account.quota.windows ?? []).filter((w) => windowLeft(w) !== null);
  const rank = (w: QuotaWindow) => (!w.models?.length ? 1 : model && w.models.includes(model) ? 0 : 2);
  return windows.map((w, i) => ({ w, i })).sort((a, b) => rank(a.w) - rank(b.w) || a.i - b.i).map(({ w }) => w);
}

function agoText(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return "just now";
  return `${timeLeft(ms)} ago`;
}

/** A small ring that fills with the share of the context used. */
function contextRing(): { el: Element; set(share: number): void } {
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("width", "14");
  svg.setAttribute("height", "14");
  svg.setAttribute("aria-hidden", "true");
  svg.classList.add("ai-ring");
  const track = document.createElementNS(SVG, "circle");
  const fill = document.createElementNS(SVG, "circle");
  for (const c of [track, fill]) {
    c.setAttribute("cx", "8");
    c.setAttribute("cy", "8");
    c.setAttribute("r", "6");
    c.setAttribute("fill", "none");
    c.setAttribute("stroke-width", "2.4");
  }
  track.classList.add("ai-ring-track");
  fill.classList.add("ai-ring-fill");
  const length = 2 * Math.PI * 6;
  fill.setAttribute("stroke-dasharray", `${length}`);
  fill.setAttribute("transform", "rotate(-90 8 8)");
  fill.setAttribute("stroke-linecap", "round");
  svg.append(track, fill);
  return {
    el: svg,
    set(share: number) {
      fill.setAttribute("stroke-dashoffset", `${length * (1 - Math.max(0, Math.min(100, share)) / 100)}`);
    },
  };
}
