// Pinned action dock directly above RAST AI's chat box:
// 1. Interactive Ask-Question Stepper sheet (`ask`) right above the composer
//    so answering clarifying questions feels like Claude Code / Antigravity.
// 2. Smart Pending Tool Approval bar (Allow / For chat / Deny / Jump) that
//    slides in whenever an inline approval card is scrolled out of view.
// 3. Queued follow-up messages strip while a reply is streaming (Edit /
//    Send now / Remove).

import { h } from "../../core/dom";
import { iconSvg } from "../../core/icons";
import { askQuestions, createAskStepper, type AskStepper } from "./ask";
import type { QueuedMessage } from "./composer-state";
import {
  TOOL_INFO,
  maySkipAsking,
  toolArgument,
  type Message,
  type ToolBlock,
} from "./model";

export interface DockCallbacks {
  appName(id: string): string;
  onDecide(call: ToolBlock, decision: "allow" | "deny", always: boolean): void;
  onAnswerAsk(call: ToolBlock, answers: Array<string | string[]>): void;
  onJumpToCall(callId: string): void;
  onEditQueued(itemId: string): void;
  onInterruptQueued(itemId: string): void;
  onRemoveQueued(itemId: string): void;
}

export interface DockState {
  waitingMessage: Message | null;
  canAnswer: boolean;
  waitingFor: string | null;
  /** True when the inline pending tool-approval card is already visible in
   * the viewport, preventing duplicate approval chrome right above it. */
  pendingCardVisible: boolean;
  queued: readonly QueuedMessage[];
  running: boolean;
}

export interface ActionDock {
  el: HTMLElement;
  update(state: DockState): void;
  focusAsk(): void;
}

export function createActionDock(cb: DockCallbacks): ActionDock {
  const el = h("div", { class: "ai-dock hidden", role: "region", ariaLabel: "Pending actions and queued messages" });
  const expandedCalls = new Set<string>();
  let activeAskId: string | null = null;
  let activeStepper: AskStepper | null = null;
  let lastSig = "";

  function pendingBlock(msg: Message | null): ToolBlock | null {
    if (!msg || msg.status !== "waiting") return null;
    for (const b of msg.content) {
      if (b.type === "tool" && b.status === "pending") return b;
    }
    return null;
  }

  function update(state: DockState): void {
    const call = pendingBlock(state.waitingMessage);
    const isInteractiveAsk = Boolean(call && call.name === "ask" && state.canAnswer && askQuestions(call.input).length > 0);
    const showToolBar = Boolean(call && call.name !== "ask" && !state.pendingCardVisible);
    const showReadonlyAskBar = Boolean(call && call.name === "ask" && !state.canAnswer && !state.pendingCardVisible);

    // Keep the interactive Ask stepper instance alive across re-renders for
    // the same call so in-progress selections and text never reset.
    if (isInteractiveAsk && call) {
      if (activeAskId !== call.id || !activeStepper) {
        activeAskId = call.id;
        activeStepper = createAskStepper(call, {
          onAnswer: (answers) => cb.onAnswerAsk(call, answers),
          onSkip: () => cb.onDecide(call, "deny", false),
        });
      }
    } else {
      activeAskId = null;
      activeStepper = null;
    }

    const sig = JSON.stringify({
      callId: call?.id ?? null,
      callName: call?.name ?? null,
      isInteractiveAsk,
      showToolBar,
      showReadonlyAskBar,
      canAnswer: state.canAnswer,
      waitingFor: state.waitingFor,
      running: state.running,
      expanded: call ? expandedCalls.has(call.id) : false,
      queued: state.queued.map((q) => `${q.id}:${q.preview}`),
    });
    if (sig === lastSig) return;
    lastSig = sig;

    const sections: HTMLElement[] = [];

    if (isInteractiveAsk && activeStepper) {
      sections.push(activeStepper.el);
    } else if (showReadonlyAskBar && call) {
      const qs = askQuestions(call.input);
      const firstQ = qs[0]?.question ?? "The agent asked a question.";
      sections.push(
        h(
          "div",
          { class: "ai-dock-bar is-ask" },
          h("span", { class: "ai-dock-icon" }, iconSvg("sparkle", 14)),
          h(
            "div",
            { class: "ai-dock-copy" },
            h("span", { class: "ai-dock-title" }, qs.length > 1 ? `${qs.length} questions waiting` : "Question waiting"),
            h("span", { class: "ai-dock-arg", title: firstQ }, firstQ),
          ),
          h(
            "div",
            { class: "ai-dock-actions" },
            h("span", { class: "small muted" }, `Waiting for ${state.waitingFor ?? "owner"}`),
            h(
              "button",
              {
                class: "btn btn-ghost btn-icon btn-sm",
                type: "button",
                title: "Jump to question",
                ariaLabel: "Jump to question",
                onClick: () => cb.onJumpToCall(call.id),
              },
              iconSvg("arrowUp", 13),
            ),
          ),
        ),
      );
    } else if (showToolBar && call) {
      const info = TOOL_INFO[call.name];
      const arg = toolArgument(call, cb.appName);
      const hasDetail = arg.length > 72 || arg.includes("\n");
      const expanded = expandedCalls.has(call.id);
      const buttons: HTMLElement[] = [];
      if (state.canAnswer) {
        const act = (decision: "allow" | "deny", always: boolean) => (event: Event) => {
          const btn = event.currentTarget as HTMLButtonElement;
          btn.disabled = true;
          cb.onDecide(call, decision, always);
        };
        buttons.push(
          h("button", { class: "btn btn-primary btn-sm", type: "button", onClick: act("allow", false) }, "Allow"),
        );
        if (maySkipAsking(call.name)) {
          buttons.push(
            h(
              "button",
              {
                class: "btn btn-sm",
                type: "button",
                title: `Allow "${info?.label ?? call.name}" for the rest of this chat`,
                onClick: act("allow", true),
              },
              "For chat",
            ),
          );
        }
        buttons.push(
          h("button", { class: "btn btn-ghost btn-sm", type: "button", onClick: act("deny", false) }, "Deny"),
        );
      } else {
        buttons.push(h("span", { class: "small muted" }, `Waiting for ${state.waitingFor ?? "owner"}`));
      }
      buttons.push(
        h(
          "button",
          {
            class: "btn btn-ghost btn-icon btn-sm",
            type: "button",
            title: "Jump to approval card",
            ariaLabel: "Jump to approval card",
            onClick: () => cb.onJumpToCall(call.id),
          },
          iconSvg("arrowUp", 13),
        ),
      );

      sections.push(
        h(
          "div",
          { class: "ai-dock-bar is-approval" },
          h(
            "div",
            { class: "ai-dock-row" },
            h("span", { class: "ai-dock-icon" }, iconSvg(info?.icon ?? "shield", 14)),
            h(
              "div",
              { class: "ai-dock-copy" },
              h("span", { class: "ai-dock-title" }, info?.label ?? call.name),
              h("span", { class: "ai-dock-arg", title: arg }, arg),
            ),
            hasDetail
              ? h(
                  "button",
                  {
                    class: "btn btn-ghost btn-icon btn-sm",
                    type: "button",
                    title: expanded ? "Hide details" : "Inspect full command",
                    ariaLabel: expanded ? "Hide details" : "Inspect full command",
                    onClick: () => {
                      if (expandedCalls.has(call.id)) expandedCalls.delete(call.id);
                      else expandedCalls.add(call.id);
                      lastSig = "";
                      update(state);
                    },
                  },
                  iconSvg(expanded ? "chevronDown" : "chevronUp", 12),
                )
              : null,
            h("div", { class: "ai-dock-actions" }, ...buttons),
          ),
          expanded ? h("pre", { class: "ai-dock-code" }, arg) : null,
        ),
      );
    }

    if (state.queued.length) {
      const queueWrap = h(
        "div",
        { class: "ai-dock-queue" },
        ...state.queued.map((item, idx) =>
          h(
            "div",
            { class: "ai-queue-row" },
            h("span", { class: "ai-queue-badge" }, state.queued.length > 1 ? `Queued ${idx + 1}` : "Queued"),
            h("span", { class: "ai-queue-text", title: item.preview }, item.preview),
            h(
              "div",
              { class: "ai-queue-actions" },
              state.running
                ? h(
                    "button",
                    {
                      class: "ai-queue-btn",
                      type: "button",
                      title: "Stop current reply and send this next",
                      onClick: () => cb.onInterruptQueued(item.id),
                    },
                    "Send now",
                  )
                : null,
              h(
                "button",
                {
                  class: "ai-queue-btn",
                  type: "button",
                  title: "Move back to composer to edit",
                  onClick: () => cb.onEditQueued(item.id),
                },
                "Edit",
              ),
              h(
                "button",
                {
                  class: "ai-queue-remove",
                  type: "button",
                  title: "Remove from queue",
                  ariaLabel: "Remove queued message",
                  onClick: () => cb.onRemoveQueued(item.id),
                },
                iconSvg("close", 12),
              ),
            ),
          ),
        ),
      );
      sections.push(queueWrap);
    }

    el.classList.toggle("hidden", sections.length === 0);
    el.replaceChildren(...sections);
  }

  return {
    el,
    update,
    focusAsk() {
      activeStepper?.focus();
    },
  };
}
