// Questions the agent asks before it goes on (the `ask` tool, see
// src/ask.rs): a small form in the chat. Each question is answered in words,
// by one choice or by several; choice questions also take an answer of the
// person's own ("Other"). Once answered, the card shows the answers.

import { h } from "../../core/dom";
import { iconSvg } from "../../core/icons";
import type { ToolBlock } from "./model";

export interface AskQuestion {
  question: string;
  kind: "text" | "single" | "multi";
  options: string[];
  placeholder: string;
}

/** The questions of a call, as far as they make sense. */
export function askQuestions(input: ToolBlock["input"]): AskQuestion[] {
  const list = typeof input === "object" && input && Array.isArray((input as { questions?: unknown }).questions) ? (input as { questions: unknown[] }).questions : [];
  return list.slice(0, 4).flatMap((raw) => {
    if (!raw || typeof raw !== "object") return [];
    const q = raw as Record<string, unknown>;
    const question = typeof q.question === "string" ? q.question.trim() : "";
    if (!question) return [];
    const options = Array.isArray(q.options) ? q.options.filter((o): o is string => typeof o === "string" && o.trim() !== "").slice(0, 8) : [];
    const kind = (q.kind === "single" || q.kind === "multi") && options.length ? q.kind : "text";
    return [{ question, kind, options, placeholder: typeof q.placeholder === "string" ? q.placeholder : "" }];
  });
}

function answerText(answer: unknown): string {
  if (Array.isArray(answer)) return answer.filter((a) => typeof a === "string" && a.trim()).join(", ");
  return typeof answer === "string" ? answer.trim() : "";
}

let nextForm = 1;

/** The card: a form while it waits for this person, else what was asked
 * and answered. */
export function askCard(
  block: ToolBlock,
  options: {
    /** This person answers now. */
    canAnswer: boolean;
    /** Someone else answers (an administrator looking on): who. */
    waitingFor: string | null;
    onAnswer: (answers: Array<string | string[]>) => void;
    onSkip: () => void;
  },
): HTMLElement {
  const questions = askQuestions(block.input);
  const answered = block.status === "done" && !block.skipped && Array.isArray(block.answers);
  const state = answered ? "Answered" : block.skipped ? "Skipped" : block.status === "pending" ? "Waiting for you" : "Not answered";
  const card = h(
    "div",
    { class: `ai-tool ai-ask is-${block.status}`, dataset: { call: block.id } },
    h(
      "div",
      { class: "ai-tool-head" },
      h("span", { class: "ai-tool-icon" }, iconSvg("info", 14)),
      h("span", { class: "ai-tool-label" }, questions.length > 1 ? "Questions for you" : "A question for you"),
      h("span", { class: "ai-tool-arg" }, ""),
      h("span", { class: "ai-tool-state small" }, h("span", {}, state)),
    ),
  );

  if (!options.canAnswer) {
    // What was asked, with the answers given.
    const rows = questions.map((q, i) => {
      const answer = answered ? answerText(block.answers?.[i]) : "";
      return h(
        "div",
        { class: "ai-ask-done" },
        h("div", { class: "ai-ask-question" }, q.question),
        answered ? h("div", { class: answer ? "ai-ask-answer" : "ai-ask-answer muted" }, answer || "Left empty") : null,
      );
    });
    card.append(...rows);
    if (options.waitingFor) card.appendChild(h("p", { class: "ai-tool-note small muted" }, `Waiting for ${options.waitingFor} to answer.`));
    return card;
  }

  const form = h("form", { class: "ai-ask-form" }) as HTMLFormElement;
  const formId = nextForm++;
  const readers: Array<() => string | string[]> = [];
  questions.forEach((q, qi) => {
    const field = h("fieldset", { class: "ai-ask-field" }, h("legend", { class: "ai-ask-question" }, q.question));
    if (q.kind === "text") {
      const text = h("input", { class: "input ai-ask-text", type: "text", placeholder: q.placeholder || "Your answer", ariaLabel: q.question }) as HTMLInputElement;
      field.appendChild(text);
      readers.push(() => text.value.trim());
    } else {
      const name = `ask-${formId}-${qi}`;
      const type = q.kind === "single" ? "radio" : "checkbox";
      const choices = q.options.map((option, oi) => {
        const box = h("input", { type, name, value: option, checked: q.kind === "single" && oi === 0 }) as HTMLInputElement;
        field.appendChild(h("label", { class: "ai-ask-choice" }, box, h("span", {}, option)));
        return box;
      });
      // An answer of their own.
      const otherBox = h("input", { type, name, value: "", ariaLabel: "Other" }) as HTMLInputElement;
      const other = h("input", { class: "input input-sm ai-ask-other", type: "text", placeholder: "Other…", ariaLabel: `${q.question}: other` }) as HTMLInputElement;
      other.addEventListener("input", () => {
        if (other.value.trim()) otherBox.checked = true;
      });
      field.appendChild(h("label", { class: "ai-ask-choice is-other" }, otherBox, other));
      readers.push(() => {
        const picked = choices.filter((c) => c.checked).map((c) => c.value);
        const own = otherBox.checked ? other.value.trim() : "";
        if (own) picked.push(own);
        return q.kind === "single" ? (picked[0] ?? "") : picked;
      });
    }
    form.appendChild(field);
  });
  const send = h("button", { class: "btn btn-primary btn-sm", type: "submit" }, "Send answers") as HTMLButtonElement;
  const skip = h("button", { class: "btn btn-ghost btn-sm", type: "button", title: "Let the agent choose" }, "Skip") as HTMLButtonElement;
  const done = () => {
    send.disabled = true;
    skip.disabled = true;
  };
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    done();
    options.onAnswer(readers.map((read) => read()));
  });
  skip.addEventListener("click", () => {
    done();
    options.onSkip();
  });
  form.appendChild(h("div", { class: "ai-tool-actions" }, send, skip));
  card.appendChild(form);
  return card;
}
