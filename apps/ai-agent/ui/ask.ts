// Questions the agent asks before it goes on (the `ask` tool, see
// src/ask.rs):
// - While pending for the current user: an interactive Claude Code-style
//   stepper sheet (`createAskStepper`) docked directly above the composer
//   with numbered keycap choices (1-9), Recommended badges, custom radio /
//   checkbox cards, seamless "Other…" input, multi-question progress tabs,
//   and keyboard navigation (1-9, ↑/↓, ←/→, Enter, Esc).
// - In the conversation thread (`askCard`): a clean compact waiting status
//   card while pending (clicking focuses the dock sheet, avoiding duplicate
//   forms), or a crisp Q&A receipt card once answered / skipped.

import { h } from "../../core/dom";
import { iconSvg } from "../../core/icons";
import type { ToolBlock } from "./model";

export interface AskQuestion {
  question: string;
  kind: "text" | "single" | "multi";
  options: string[];
  placeholder: string;
}

export interface ParsedAskOption {
  label: string;
  recommended: boolean;
}

/** Extract an explicit "(Recommended)" marker from an option label so the UI
 * can render a clean badge instead of noisy parenthetical text. */
export function parseAskOption(raw: string): ParsedAskOption {
  const trimmed = raw.trim();
  const lead = /^\(recommended\)\s*/i;
  if (lead.test(trimmed)) {
    return { label: trimmed.replace(lead, "").trim() || trimmed, recommended: true };
  }
  const trail = /\s*(?:\(recommended\)|[—–-]\s*recommended)$/i;
  if (trail.test(trimmed)) {
    return { label: trimmed.replace(trail, "").trim() || trimmed, recommended: true };
  }
  return { label: trimmed, recommended: false };
}

/** The questions of a call, as far as they make sense. */
export function askQuestions(input: ToolBlock["input"]): AskQuestion[] {
  const list =
    typeof input === "object" && input && Array.isArray((input as { questions?: unknown }).questions)
      ? (input as { questions: unknown[] }).questions
      : [];
  return list.slice(0, 4).flatMap((raw) => {
    if (!raw || typeof raw !== "object") return [];
    const q = raw as Record<string, unknown>;
    const question = typeof q.question === "string" ? q.question.trim() : "";
    if (!question) return [];
    const options = Array.isArray(q.options)
      ? q.options.filter((o): o is string => typeof o === "string" && o.trim() !== "").slice(0, 8)
      : [];
    const kind = (q.kind === "single" || q.kind === "multi") && options.length ? q.kind : "text";
    return [{ question, kind, options, placeholder: typeof q.placeholder === "string" ? q.placeholder : "" }];
  });
}

function answerChips(answer: unknown): string[] {
  if (Array.isArray(answer)) {
    return answer.filter((a): a is string => typeof a === "string" && a.trim() !== "").map((a) => a.trim());
  }
  if (typeof answer === "string" && answer.trim()) return [answer.trim()];
  return [];
}

/** The thread card:
 * - While pending for the current user: compact preview pointing to the
 *   interactive question sheet docked directly above the composer (no
 *   duplicate form in the thread).
 * - Once answered or skipped (or for read-only onlookers): clean Q&A receipt
 *   card with chosen answer pills. */
export function askCard(
  block: ToolBlock,
  options: {
    canAnswer: boolean;
    waitingFor: string | null;
    onFocusDock?: () => void;
    onSkip?: () => void;
  },
): HTMLElement {
  const questions = askQuestions(block.input);
  const answered = block.status === "done" && !block.skipped && Array.isArray(block.answers);
  const pending = block.status === "pending";
  const count = questions.length;

  const badgeLabel = answered
    ? "Answered"
    : block.skipped
      ? "Skipped"
      : pending
        ? options.canAnswer
          ? "Waiting for you"
          : `Waiting for ${options.waitingFor ?? "owner"}`
        : "Not answered";

  const titleText =
    count > 1
      ? answered
        ? `${count} questions answered`
        : `${count} questions before continuing`
      : answered
        ? "Question answered"
        : "Question before continuing";

  const head = h(
    "div",
    { class: "ai-ask-card-head" },
    h("span", { class: "ai-ask-card-icon" }, iconSvg(answered ? "check" : "sparkle", 13)),
    h("span", { class: "ai-ask-card-title" }, titleText),
    h("span", { class: `ai-ask-card-badge is-${answered ? "done" : block.skipped ? "skipped" : "pending"}` }, badgeLabel),
  );

  // Pending & actionable by this user: compact clickable summary that focuses
  // the docked interactive question stepper directly below.
  if (pending && options.canAnswer) {
    const list = h(
      "ul",
      { class: "ai-ask-preview-list" },
      ...questions.map((q, i) =>
        h(
          "li",
          { class: "ai-ask-preview-item" },
          count > 1 ? h("span", { class: "ai-ask-preview-num" }, String(i + 1)) : null,
          h("span", { class: "ai-ask-preview-q" }, q.question),
        ),
      ),
    );
    const card = h(
      "div",
      {
        class: "ai-ask-card is-pending is-docked",
        dataset: { call: block.id },
        role: "button",
        tabIndex: 0,
        title: "Answer in the panel below",
        onClick: () => options.onFocusDock?.(),
        onKeyDown: (ev: KeyboardEvent) => {
          if (ev.key === "Enter" || ev.key === " ") {
            ev.preventDefault();
            options.onFocusDock?.();
          }
        },
      },
      head,
      list,
      h(
        "div",
        { class: "ai-ask-preview-foot" },
        iconSvg("arrowDown", 12),
        h("span", {}, "Answer below to continue"),
      ),
    );
    return card;
  }

  // Answered, skipped, or read-only onlooker: clean Q&A receipt card.
  const rows = questions.map((q, i) => {
    const picked = answered ? answerChips(block.answers?.[i]) : [];
    return h(
      "div",
      { class: "ai-ask-qa" },
      h(
        "div",
        { class: "ai-ask-qa-q" },
        count > 1 ? h("span", { class: "ai-ask-qa-num" }, `${i + 1}.`) : null,
        h("span", {}, q.question),
      ),
      answered
        ? picked.length
          ? h(
              "div",
              { class: "ai-ask-qa-pills" },
              ...picked.map((val) => {
                const parsed = parseAskOption(val);
                return h("span", { class: "ai-ask-qa-pill" }, iconSvg("check", 11), h("span", {}, parsed.label));
              }),
            )
          : h("div", { class: "ai-ask-qa-empty muted small" }, "Left empty")
        : null,
    );
  });

  const card = h(
    "div",
    { class: `ai-ask-card is-${answered ? "done" : block.skipped ? "skipped" : block.status}`, dataset: { call: block.id } },
    head,
    h("div", { class: "ai-ask-qa-list" }, ...rows),
    block.skipped ? h("div", { class: "ai-ask-card-note small muted" }, "Skipped — the agent will choose defaults.") : null,
    pending && options.waitingFor
      ? h("div", { class: "ai-ask-card-note small muted" }, `Waiting for ${options.waitingFor} to answer.`)
      : null,
  );
  return card;
}

export interface AskStepper {
  el: HTMLElement;
  focus(): void;
}

interface QuestionDraft {
  selected: Set<string>;
  useOther: boolean;
  otherText: string;
  text: string;
  touched: boolean;
}

/** Claude Code-style interactive Question Stepper docked above the composer. */
export function createAskStepper(
  block: ToolBlock,
  callbacks: {
    onAnswer: (answers: Array<string | string[]>) => void;
    onSkip: () => void;
  },
): AskStepper {
  const questions = askQuestions(block.input);
  const total = questions.length;
  let step = 0;
  let submitted = false;
  let autoAdvanceTimer = 0;

  const drafts: QuestionDraft[] = questions.map((q) => ({
    selected: new Set<string>(q.kind === "single" && q.options[0] ? [q.options[0]] : []),
    useOther: false,
    otherText: "",
    text: "",
    touched: false,
  }));

  const root = h("div", {
    class: "ai-ask-sheet",
    role: "region",
    tabIndex: -1,
    ariaLabel: total > 1 ? `${total} questions before continuing` : "Question before continuing",
  });

  function hasAnswer(index: number): boolean {
    const q = questions[index];
    const d = drafts[index];
    if (!q || !d) return false;
    if (q.kind === "text") return d.text.trim().length > 0;
    if (d.useOther && d.otherText.trim().length > 0) return true;
    return d.selected.size > 0;
  }

  function readAllAnswers(): Array<string | string[]> {
    return questions.map((q, i) => {
      const d = drafts[i]!;
      if (q.kind === "text") return d.text.trim();
      const picked = q.options.filter((opt) => d.selected.has(opt));
      const own = d.useOther ? d.otherText.trim() : "";
      if (own) picked.push(own);
      return q.kind === "single" ? (picked[0] ?? "") : picked;
    });
  }

  function submitAll(): void {
    if (submitted) return;
    submitted = true;
    window.clearTimeout(autoAdvanceTimer);
    render();
    callbacks.onAnswer(readAllAnswers());
  }

  function skipAll(): void {
    if (submitted) return;
    submitted = true;
    window.clearTimeout(autoAdvanceTimer);
    render();
    callbacks.onSkip();
  }

  function goTo(next: number, focusInput = false): void {
    window.clearTimeout(autoAdvanceTimer);
    step = Math.max(0, Math.min(total - 1, next));
    render();
    if (focusInput) {
      const textEl = root.querySelector<HTMLInputElement>(".ai-ask-text-input");
      if (textEl) textEl.focus();
      else root.focus({ preventScroll: true });
    }
  }

  function selectOption(qi: number, opt: string, allowAutoAdvance: boolean): void {
    if (submitted) return;
    const q = questions[qi]!;
    const d = drafts[qi]!;
    const wasTouched = d.touched;
    d.touched = true;
    if (q.kind === "single") {
      d.selected.clear();
      d.selected.add(opt);
      d.useOther = false;
      render();
      if (allowAutoAdvance && total > 1 && !wasTouched && qi < total - 1) {
        window.clearTimeout(autoAdvanceTimer);
        autoAdvanceTimer = window.setTimeout(() => {
          if (!submitted && step === qi) goTo(qi + 1, true);
        }, 150);
      }
    } else if (q.kind === "multi") {
      if (d.selected.has(opt)) d.selected.delete(opt);
      else d.selected.add(opt);
      render();
    }
  }

  function render(): void {
    const q = questions[step];
    if (!q) {
      root.replaceChildren();
      return;
    }
    const d = drafts[step]!;
    const answeredCount = questions.filter((_, i) => hasAnswer(i)).length;
    const isLast = step === total - 1;

    // Header: icon + title + multi-question step pills + Skip button
    const stepPills =
      total > 1
        ? h(
            "div",
            { class: "ai-ask-tabs", role: "tablist", ariaLabel: "Questions" },
            ...questions.map((_, i) => {
              const active = i === step;
              const done = drafts[i]!.touched && hasAnswer(i);
              return h(
                "button",
                {
                  class: `ai-ask-tab${active ? " is-active" : ""}${done ? " is-done" : ""}`,
                  type: "button",
                  role: "tab",
                  ariaSelected: active,
                  title: questions[i]!.question,
                  disabled: submitted,
                  onClick: () => goTo(i),
                },
                done && !active ? iconSvg("check", 11) : null,
                h("span", {}, `Q${i + 1}`),
              );
            }),
          )
        : null;

    const header = h(
      "div",
      { class: "ai-ask-sheet-head" },
      h(
        "div",
        { class: "ai-ask-sheet-meta" },
        h("span", { class: "ai-ask-sheet-icon" }, iconSvg("sparkle", 13)),
        h("span", { class: "ai-ask-sheet-title" }, total > 1 ? `Question ${step + 1} of ${total}` : "Question before continuing"),
      ),
      stepPills,
      h(
        "button",
        {
          class: "ai-ask-skip",
          type: "button",
          disabled: submitted,
          title: "Let the agent choose defaults (Esc)",
          onClick: () => skipAll(),
        },
        "Skip",
      ),
    );

    const kindHint =
      q.kind === "single" ? "Choose one" : q.kind === "multi" ? "Select all that apply" : "Write an answer";

    const questionHead = h(
      "div",
      { class: "ai-ask-q-head" },
      h("div", { class: "ai-ask-q-text" }, q.question),
      h("span", { class: "ai-ask-q-kind" }, kindHint),
    );

    // Body: option cards or text input
    let bodyEl: HTMLElement;
    if (q.kind === "text") {
      const inp = h("input", {
        class: "ai-ask-text-input",
        type: "text",
        value: d.text,
        placeholder: q.placeholder || "Type your answer…",
        ariaLabel: q.question,
        disabled: submitted,
      }) as HTMLInputElement;
      inp.addEventListener("input", () => {
        d.text = inp.value;
        d.touched = true;
      });
      inp.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter") {
          ev.preventDefault();
          if (isLast) submitAll();
          else goTo(step + 1, true);
        } else if (ev.key === "Escape") {
          ev.preventDefault();
          skipAll();
        }
      });
      bodyEl = h("div", { class: "ai-ask-text-wrap" }, inp);
    } else {
      const optionRows: HTMLElement[] = q.options.map((opt, idx) => {
        const parsed = parseAskOption(opt);
        const picked = d.selected.has(opt) && !(q.kind === "single" && d.useOther);
        const indicator =
          q.kind === "single"
            ? h("span", { class: `ai-ask-radio${picked ? " is-checked" : ""}`, ariaHidden: true }, picked ? h("span", { class: "ai-ask-radio-dot" }) : null)
            : h("span", { class: `ai-ask-check${picked ? " is-checked" : ""}`, ariaHidden: true }, picked ? iconSvg("check", 11) : null);

        return h(
          "button",
          {
            class: `ai-ask-opt${picked ? " is-picked" : ""}`,
            type: "button",
            disabled: submitted,
            ariaPressed: picked,
            onClick: () => selectOption(step, opt, true),
          },
          h("span", { class: "ai-ask-opt-key", ariaHidden: true }, String(idx + 1)),
          h(
            "span",
            { class: "ai-ask-opt-label" },
            h("span", {}, parsed.label),
            parsed.recommended ? h("span", { class: "ai-ask-rec" }, "Recommended") : null,
          ),
          indicator,
        );
      });

      // Seamless "Other…" custom answer row
      const otherIdx = q.options.length + 1;
      const otherPicked = d.useOther;
      const otherInput = h("input", {
        class: "ai-ask-other-input",
        type: "text",
        value: d.otherText,
        placeholder: "Other — type your own answer…",
        ariaLabel: `${q.question}: other answer`,
        disabled: submitted,
      }) as HTMLInputElement;
      otherInput.addEventListener("focus", () => {
        if (q.kind === "single" && !d.useOther) {
          d.useOther = true;
          d.selected.clear();
          d.touched = true;
          // Update row classes in place so focus stays inside the input
          root.querySelectorAll(".ai-ask-opt").forEach((el) => el.classList.remove("is-picked"));
          otherRow.classList.add("is-picked");
        }
      });
      otherInput.addEventListener("input", () => {
        d.otherText = otherInput.value;
        d.touched = true;
        if (otherInput.value.trim()) {
          d.useOther = true;
          if (q.kind === "single") {
            d.selected.clear();
            root.querySelectorAll(".ai-ask-opt").forEach((el) => el.classList.remove("is-picked"));
          }
          otherRow.classList.add("is-picked");
        } else if (q.kind === "multi") {
          d.useOther = false;
          otherRow.classList.remove("is-picked");
        }
      });
      otherInput.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter") {
          ev.preventDefault();
          if (isLast) submitAll();
          else goTo(step + 1, true);
        } else if (ev.key === "Escape") {
          ev.preventDefault();
          otherInput.blur();
          root.focus({ preventScroll: true });
        }
      });

      const otherRow = h(
        "div",
        {
          class: `ai-ask-opt is-other-row${otherPicked ? " is-picked" : ""}`,
          onClick: () => otherInput.focus(),
        },
        h("span", { class: "ai-ask-opt-key", ariaHidden: true }, String(otherIdx)),
        otherInput,
      );
      optionRows.push(otherRow);
      bodyEl = h("div", { class: "ai-ask-opts", role: q.kind === "single" ? "radiogroup" : "group", ariaLabel: q.question }, ...optionRows);
    }

    // Footer: Back / keyboard hint / Next or Continue
    const backBtn =
      total > 1 && step > 0
        ? h(
            "button",
            { class: "btn btn-ghost btn-sm ai-ask-back", type: "button", disabled: submitted, onClick: () => goTo(step - 1) },
            iconSvg("chevronLeft", 13),
            h("span", {}, "Back"),
          )
        : null;

    const hintText =
      q.kind === "text"
        ? "Enter to continue · Esc to skip"
        : total > 1
          ? `1–${q.options.length + 1} pick · ←/→ switch · Enter next`
          : `1–${q.options.length + 1} pick · Enter to send · Esc to skip`;

    const primaryLabel = submitted
      ? "Sending…"
      : isLast
        ? total > 1
          ? `Continue (${answeredCount}/${total})`
          : "Continue"
        : "Next";

    const primaryBtn = h(
      "button",
      {
        class: "btn btn-primary btn-sm ai-ask-submit",
        type: "button",
        disabled: submitted,
        onClick: () => {
          if (isLast) submitAll();
          else goTo(step + 1, true);
        },
      },
      h("span", {}, primaryLabel),
      !submitted ? iconSvg(isLast ? "arrowRight" : "chevronRight", 13) : null,
    );

    const footer = h(
      "div",
      { class: "ai-ask-sheet-foot" },
      h("div", { class: "ai-ask-foot-left" }, backBtn, h("span", { class: "ai-ask-kbd-hint" }, hintText)),
      h("div", { class: "ai-ask-foot-right" }, primaryBtn),
    );

    root.replaceChildren(header, questionHead, bodyEl, footer);
  }

  // Sheet-level keyboard navigation when not typing inside a text field
  root.addEventListener("keydown", (ev) => {
    if (submitted) return;
    const target = ev.target as HTMLElement | null;
    if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA")) return;

    const q = questions[step];
    if (!q) return;

    if (ev.key === "Escape") {
      ev.preventDefault();
      skipAll();
      return;
    }
    if (ev.key === "Enter") {
      ev.preventDefault();
      if (step === total - 1) submitAll();
      else goTo(step + 1, true);
      return;
    }
    if (total > 1 && ev.key === "ArrowLeft") {
      ev.preventDefault();
      if (step > 0) goTo(step - 1);
      return;
    }
    if (total > 1 && ev.key === "ArrowRight") {
      ev.preventDefault();
      if (step < total - 1) goTo(step + 1);
      return;
    }
    if (q.kind !== "text" && ev.key >= "1" && ev.key <= "9") {
      const idx = Number(ev.key) - 1;
      if (idx < q.options.length) {
        ev.preventDefault();
        selectOption(step, q.options[idx]!, true);
      } else if (idx === q.options.length) {
        ev.preventDefault();
        root.querySelector<HTMLInputElement>(".ai-ask-other-input")?.focus();
      }
      return;
    }
    if (q.kind === "single" && (ev.key === "ArrowDown" || ev.key === "ArrowUp")) {
      ev.preventDefault();
      const d = drafts[step]!;
      const curIdx = q.options.findIndex((o) => d.selected.has(o));
      const delta = ev.key === "ArrowDown" ? 1 : -1;
      const nextIdx = (curIdx + delta + q.options.length) % q.options.length;
      if (q.options[nextIdx]) selectOption(step, q.options[nextIdx]!, false);
    }
  });

  render();

  return {
    el: root,
    focus() {
      const textEl = root.querySelector<HTMLInputElement>(".ai-ask-text-input");
      if (textEl) textEl.focus();
      else root.focus({ preventScroll: false });
    },
  };
}
