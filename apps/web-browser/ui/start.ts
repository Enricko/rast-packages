// A new tab: the person's favorites, and for administrators the programs
// that answer on this server's localhost.

import { h } from "../../core/dom";
import { contextMenu } from "../../core/ui";
import type { Favorite, LocalPage } from "./api";

export interface StartActions {
  open(url: string): void;
  rename(favorite: Favorite): void;
  remove(favorite: Favorite): void;
}

/** A steady colour for a page's letter, from its address. */
export function hue(url: string): number {
  let sum = 0;
  for (const one of url) sum = (sum * 31 + one.codePointAt(0)!) % 360;
  return sum;
}

function tile(favorite: Favorite, actions: StartActions): HTMLElement {
  const letter = h("span", { class: "rwb-letter", ariaHidden: true }, [...favorite.title.trim()][0]?.toUpperCase() ?? "?");
  letter.style.setProperty("--hue", String(hue(new URL(favorite.url).host)));
  return h(
    "button",
    {
      class: "rwb-tile",
      type: "button",
      title: favorite.url,
      onClick: () => actions.open(favorite.url),
      onContextMenu: (event) => {
        event.preventDefault();
        contextMenu(event.clientX, event.clientY, [
          { label: "Rename", icon: "rename", onClick: () => actions.rename(favorite) },
          { label: "Remove", icon: "trash", onClick: () => actions.remove(favorite) },
        ]);
      },
    },
    letter,
    h("span", { class: "rwb-tile-name" }, favorite.title),
  );
}

export function startPage(favorites: Favorite[], ports: LocalPage[] | null, actions: StartActions): HTMLElement {
  const local = ports && [
    h("h2", { class: "rwb-heading" }, "On this server"),
    ports.length > 0
      ? h(
          "div",
          { class: "rwb-ports" },
          ...ports.map(({ port, title }) =>
            h(
              "button",
              { class: "rwb-port", type: "button", onClick: () => actions.open(`http://localhost:${port}/`) },
              h("span", { class: "rwb-port-title" }, title ?? "Untitled page"),
              h("span", { class: "rwb-port-address" }, `localhost:${port}`),
            ),
          ),
        )
      : h("p", { class: "rwb-quiet" }, "Programs you start on localhost show up here."),
  ];
  return h(
    "div",
    { class: "rwb-start" },
    h(
      "div",
      { class: "rwb-start-inner" },
      favorites.length > 0
        ? h("div", { class: "rwb-tiles" }, ...favorites.map((one) => tile(one, actions)))
        : h("p", { class: "rwb-quiet" }, "The star beside an address puts it here."),
      ...(local ?? []),
    ),
  );
}
