// The browser's two addresses. Websites and localhost pages are drawn at
// addresses of their own, so none of them is a neighbour of RAST; an
// administrator chooses the names once.

import { apiErrorMessage } from "../../core/api";
import type { AppContext } from "../../core/app";
import { field, h } from "../../core/dom";
import { modal } from "../../core/ui";
import { checkAddresses, keepAddresses, type Addresses, type Checked } from "./api";
import type { Place } from "./messages";

/** Names to begin with: under the web apps' domain, or on this computer alone. */
export function suggested(view: Addresses, here: string): Record<Place, string> {
  const chosen = (place: Place): string | null => view.addresses.find(({ name }) => name === place)?.host ?? null;
  const base = view.setup?.base ?? (/^(localhost|127\.|\[::1\])/.test(here) ? "localhost" : null);
  return {
    web: chosen("web") ?? (base ? `browser.${base}` : ""),
    local: chosen("local") ?? (base ? `browser-local.${base}` : ""),
  };
}

/** What a look at the addresses found, one line for each. */
function findings(found: Checked[]): HTMLElement {
  return h(
    "ul",
    { class: "rwb-checks" },
    ...found.map(({ host, state, detail }) =>
      h(
        "li",
        { class: state === "live" ? "is-live" : "is-waiting" },
        h("strong", {}, host),
        h("span", {}, state === "live" ? "Leads to this server." : detail),
      ),
    ),
  );
}

/** Ask for the names; `done` hears of the new ones. */
export function chooseAddresses(ctx: AppContext, view: Addresses, done: (view: Addresses) => void): void {
  const names = suggested(view, window.location.hostname);
  const input = (value: string, placeholder: string): HTMLInputElement =>
    h("input", { class: "input", type: "text", value, placeholder, spellcheck: false, autocomplete: "off" });
  const web = input(names.web, "browser.example.com");
  const local = input(names.local, "browser-local.example.com");
  const problem = h("p", { class: "field-error", role: "alert", hidden: true });
  const result = h("div", {});
  const known = view.setup?.base
    ? `Names under ${view.setup.base} already lead to this server.`
    : "Use two names that lead to this server, the way your web apps' names do.";
  const body = h(
    "div",
    { class: "col rwb-setup" },
    h("p", {}, "Pages are drawn at two addresses of their own. That keeps websites apart from RAST, and localhost apart from websites."),
    field("Websites", web),
    field("This server's localhost", local),
    h("p", { class: "small muted" }, known),
    view.setup && !view.setup.listening
      ? h("p", { class: "field-error" }, "RAST's web addresses are off: set apps_bind in rast.toml first.")
      : null,
    problem,
    result,
  );
  modal({
    title: "Addresses for the browser",
    body,
    within: ctx.root,
    actions: [
      { label: "Cancel", variant: "ghost", onClick: (close) => close() },
      {
        label: "Use these",
        variant: "primary",
        keepOpen: true,
        onClick: async (close) => {
          problem.hidden = true;
          try {
            const next = await keepAddresses(ctx.api, { web: web.value.trim(), local: local.value.trim() });
            const found = await checkAddresses(ctx.api);
            if (found.every(({ state }) => state === "live")) close();
            else result.replaceChildren(findings(found));
            done(next);
          } catch (error) {
            problem.textContent = apiErrorMessage(error);
            problem.hidden = false;
          }
        },
      },
    ],
  });
}

/** Say where the way to the addresses stops. */
export async function lookAtAddresses(ctx: AppContext, change: () => void): Promise<void> {
  const body = h("div", { class: "col" }, h("p", { class: "muted" }, "Looking…"));
  modal({
    title: "The browser's addresses",
    body,
    within: ctx.root,
    actions: [
      { label: "Change them", variant: "ghost", onClick: (close) => (close(), change()) },
      { label: "Close", variant: "primary", onClick: (close) => close() },
    ],
  });
  try {
    body.replaceChildren(findings(await checkAddresses(ctx.api)));
  } catch (error) {
    body.replaceChildren(h("p", { class: "field-error" }, apiErrorMessage(error)));
  }
}
