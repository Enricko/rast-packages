// Workspaces: a folder a chat focuses on (src/workspace.rs). The chat list
// shows one workspace's chats or all of them; a new chat starts in the one
// shown; the chip under the message box moves a chat to another. A
// workspace is a folder of the person's RAST files, or for administrators
// a folder on the server.

import type { AppContext } from "../../core/app";
import { h } from "../../core/dom";
import { iconSvg } from "../../core/icons";
import { confirmDialog, errorMessage, modal, pickFolder } from "../../core/ui";
import type { Space } from "./model";
import { openPopover, type Popover } from "./popover";

export interface Workspace {
  id: string;
  name: string;
  place: "files" | "server";
  path: string;
  createdAt: number;
  updatedAt: number;
}

export interface Workspaces {
  all(): Workspace[];
  byId(id: string | null | undefined): Workspace | null;
  load(): Promise<void>;
  /** A menu of the workspaces under `anchor`: pick one, none (`null`) or make a new one. */
  menu(anchor: HTMLElement, options: MenuOptions): void;
  /** The dialog for a new workspace (or to change one); the saved workspace. */
  edit(workspace?: Workspace): Promise<Workspace | null>;
  close(): void;
}

/** What a chat in the workspace can search (GET …/documents). */
export interface Documents {
  path: string;
  ready: number;
  waiting: number;
  problems: Array<{ path: string; problem: string }>;
  more: boolean;
}

/** "12 documents ready to search", "Reading documents: 5 to go". */
export function documentsLine(found: Documents): string {
  const count = (n: number) => `${n.toLocaleString()} document${n === 1 ? "" : "s"}`;
  if (found.waiting) return `Reading documents: ${found.waiting.toLocaleString()} to go, ${found.ready.toLocaleString()} ready`;
  if (!found.ready && !found.problems.length) return "Add PDF, Word, Excel, PowerPoint or text files to the folder, and its chats can search them.";
  return `${count(found.ready)} ready to search${found.more ? " (the folder holds more: a smaller one covers the rest)" : ""}`;
}

interface MenuOptions {
  current: string | null;
  /** The label of the choice without a workspace. */
  none: string;
  noneHint: string;
  onPick(id: string | null): void;
  /** The spaces of the account's groups (shown under the workspaces). */
  spaces?: Space[];
  currentSpace?: number | null;
  onPickSpace?(groupId: number): void;
}

export function createWorkspaces(ctx: AppContext, options: { root: HTMLElement; isAdmin: boolean; onChange(): void; onDocuments(heard: (path: string) => void): () => void }): Workspaces {
  let items: Workspace[] = [];
  let popover: Popover | null = null;

  async function load(): Promise<void> {
    try {
      const body = await ctx.api.get<{ items: Workspace[] }>("/api/ai/workspaces");
      items = body.items;
    } catch {
      // The chat works without them; the list stays as it was.
    }
    options.onChange();
  }

  function row(label: string, hint: string, icon: string, picked: boolean, onClick: () => void, extra?: HTMLElement): HTMLElement {
    const button = h(
      "button",
      { class: `ai-ws-item${picked ? " is-picked" : ""}`, type: "button", role: "option", title: hint },
      iconSvg(icon, 15),
      h("span", { class: "ai-ws-item-text" }, h("span", { class: "ai-ws-item-name" }, label), hint ? h("span", { class: "ai-ws-item-path" }, hint) : null),
      picked ? iconSvg("check", 14) : null,
    );
    button.setAttribute("aria-selected", String(picked));
    button.addEventListener("click", onClick);
    return extra ? h("div", { class: "ai-ws-row" }, button, extra) : button;
  }

  function menu(anchor: HTMLElement, menuOptions: MenuOptions): void {
    if (popover) {
      popover.close();
      return;
    }
    const pick = (id: string | null) => {
      popover?.close();
      menuOptions.onPick(id);
    };
    const list = h(
      "div",
      { class: "ai-ws-list", role: "listbox", ariaLabel: "Workspaces" },
      row(menuOptions.none, menuOptions.noneHint, "layers", menuOptions.current === null && menuOptions.currentSpace == null, () => pick(null)),
      ...items.map((w) => {
        const change = h("button", { class: "ai-ws-edit", type: "button", title: `Change ${w.name}`, ariaLabel: `Change ${w.name}` }, iconSvg("edit", 13));
        change.addEventListener("click", () => {
          popover?.close();
          void edit(w);
        });
        return row(w.name, placeText(w), w.place === "server" ? "terminal" : "folder", menuOptions.current === w.id, () => pick(w.id), change);
      }),
    );
    // A group's space: its chats, memory and folder are every member's.
    const spaces = menuOptions.spaces ?? [];
    if (spaces.length) {
      list.append(
        h("div", { class: "ai-ws-group-label small muted" }, "Groups"),
        ...spaces.map((space) =>
          row(space.name, space.folder, "users", menuOptions.currentSpace === space.groupId, () => {
            popover?.close();
            menuOptions.onPickSpace?.(space.groupId);
          }),
        ),
      );
    }
    const add = h("button", { class: "ai-ws-new", type: "button" }, iconSvg("plus", 14), h("span", {}, "New workspace"));
    add.addEventListener("click", () => {
      popover?.close();
      void edit().then((made) => {
        if (made) menuOptions.onPick(made.id);
      });
    });
    popover = openPopover(options.root, anchor, h("div", { class: "ai-ws-menu" }, list, add), {
      className: "ai-ws-pop",
      label: "Workspaces",
      onClose: () => {
        popover = null;
      },
    });
    (list.querySelector<HTMLElement>(".ai-ws-item.is-picked") ?? list.querySelector<HTMLElement>(".ai-ws-item"))?.focus();
    list.addEventListener("keydown", (event) => {
      const buttons = Array.from(list.querySelectorAll<HTMLElement>(".ai-ws-item"));
      const at = buttons.indexOf(document.activeElement as HTMLElement);
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        buttons[(at + (event.key === "ArrowDown" ? 1 : buttons.length - 1)) % buttons.length]?.focus();
      }
    });
  }

  function edit(workspace?: Workspace): Promise<Workspace | null> {
    return new Promise((resolve) => {
      let saved: Workspace | null = null;
      let place: Workspace["place"] = workspace?.place ?? "files";
      const name = h("input", { class: "input", type: "text", placeholder: "The folder's name", value: workspace?.name ?? "" }) as HTMLInputElement;
      name.maxLength = 80;
      const path = h("input", { class: "input ai-ws-path", type: "text", spellcheck: false, autocomplete: "off", value: workspace?.path ?? "/" }) as HTMLInputElement;
      const error = h("div", { class: "form-error", role: "alert" });
      const browse = h("button", { class: "btn", type: "button" }, "Browse…") as HTMLButtonElement;
      browse.addEventListener("click", () => {
        const from = place;
        void pickFolder(ctx, {
          title: "Choose the workspace's folder",
          startPath: stationPath(from, path.value.trim()),
          allows: (folder) => inPlace(from, folder),
        }).then((chosen) => {
          if (chosen === null || place !== from) return;
          path.value = workspaceFolder(from, chosen);
          error.textContent = "";
        });
      });
      const placeButtons = (["files", "server"] as const).map((p) => {
        const b = h("button", { class: "ai-ws-place", type: "button" }, iconSvg(p === "files" ? "folder" : "terminal", 14), p === "files" ? "My files" : "Server") as HTMLButtonElement;
        b.addEventListener("click", () => setPlace(p));
        return b;
      });
      const placeRow = h("div", { class: "ai-ws-places", role: "group", ariaLabel: "Where the folder is" }, ...placeButtons);
      const hint = h("p", { class: "small muted ai-ws-hint" });
      const documents = h("div", { class: "small ai-ws-documents", role: "status" });
      function setPlace(next: Workspace["place"]): void {
        const changed = next !== place;
        place = next;
        placeButtons.forEach((b, i) => b.classList.toggle("is-picked", (i === 0 ? "files" : "server") === place));
        path.placeholder = place === "files" ? "/projects/site" : "/srv/app";
        documents.classList.toggle("hidden", !workspace || workspace.place !== "files" || place !== "files");
        hint.textContent =
          place === "files"
            ? "A folder of your RAST files. Chats search its documents, their file tools stay inside it, and commands start in it."
            : "A folder on the server. Commands start in it, and server paths in the chat are read from it.";
        if (changed) path.value = place === "files" ? "/" : "";
      }
      const body = h(
        "div",
        { class: "col ai-ws-form" },
        h("label", { class: "field" }, h("span", { class: "label" }, "Name"), name),
        options.isAdmin ? placeRow : null,
        h("label", { class: "field" }, h("span", { class: "label" }, "Folder"), h("div", { class: "row ai-ws-folder" }, path, browse)),
        hint,
        documents,
        error,
      );
      let closed = false;
      async function showDocuments(read: boolean): Promise<void> {
        if (!workspace || workspace.place !== "files") return;
        try {
          const found = await ctx.api.get<Documents>(`/api/ai/workspaces/${encodeURIComponent(workspace.id)}/documents${read ? "?read=true" : ""}`);
          if (closed) return;
          const open = documents.querySelector("details")?.open ?? false;
          documents.replaceChildren(h("span", {}, documentsLine(found)));
          if (found.problems.length) {
            const left = h(
              "details",
              { class: "ai-ws-left" },
              h("summary", {}, `${found.problems.length.toLocaleString()} left out`),
              h("ul", {}, ...found.problems.slice(0, 100).map((p) => h("li", {}, `${p.path}: ${p.problem}`))),
            ) as HTMLDetailsElement;
            left.open = open;
            documents.append(left);
          }
        } catch (e) {
          if (!closed) documents.textContent = errorMessage(e);
        }
      }
      void showDocuments(true);
      const unhear = options.onDocuments((path) => {
        if (path === workspace?.path) void showDocuments(false);
      });
      const actions: Parameters<typeof modal>[0]["actions"] = [];
      if (workspace) {
        actions.push({
          label: "Remove",
          variant: "danger",
          keepOpen: true,
          onClick: async (close) => {
            if (await remove(workspace)) {
              close();
            }
          },
        });
      }
      actions.push(
        { label: "Cancel", variant: "ghost", onClick: () => undefined },
        {
          label: workspace ? "Save" : "Create",
          variant: "primary",
          keepOpen: true,
          onClick: async (close) => {
            error.textContent = "";
            try {
              const payload = { name: name.value.trim(), place, path: path.value.trim() };
              const res = workspace
                ? await ctx.api.patch<{ workspace: Workspace }>(`/api/ai/workspaces/${encodeURIComponent(workspace.id)}`, payload)
                : await ctx.api.post<{ workspace: Workspace }>("/api/ai/workspaces", payload);
              saved = res.workspace;
              items = [...items.filter((w) => w.id !== saved?.id), res.workspace].sort((a, b) => a.name.localeCompare(b.name));
              options.onChange();
              close();
            } catch (e) {
              error.textContent = errorMessage(e);
            }
          },
        },
      );
      modal({
        within: options.root,
        title: workspace ? "Change workspace" : "New workspace",
        body,
        actions,
        onClose: () => {
          closed = true;
          unhear();
          resolve(saved);
        },
      });
      setPlace(place);
      if (workspace) path.value = workspace.path;
      name.focus();
    });
  }

  async function remove(workspace: Workspace): Promise<boolean> {
    const ok = await confirmDialog({
      within: options.root,
      title: `Remove ${workspace.name}?`,
      message: "Its chats stay, in All chats. The folder and its files stay as they are.",
      confirmLabel: "Remove",
      danger: true,
    });
    if (!ok) return false;
    try {
      await ctx.api.del(`/api/ai/workspaces/${encodeURIComponent(workspace.id)}`);
      items = items.filter((w) => w.id !== workspace.id);
      options.onChange();
      return true;
    } catch (e) {
      ctx.toast.error(errorMessage(e));
      return false;
    }
  }

  return {
    all: () => items,
    byId: (id) => (id ? (items.find((w) => w.id === id) ?? null) : null),
    load,
    menu,
    edit,
    close: () => popover?.close(),
  };
}

export function placeText(workspace: Workspace): string {
  return workspace.place === "server" ? `Server: ${workspace.path}` : workspace.path;
}

/** Where File Station shows the server's own folders. */
const SERVER_ROOT = "/server";

/** A folder for a workspace as File Station's path, and back. */
export function stationPath(place: Workspace["place"], path: string): string {
  const folder = path.startsWith("/") ? path : "/";
  return place === "server" ? `${SERVER_ROOT}${folder === "/" ? "" : folder}` : folder;
}

export function workspaceFolder(place: Workspace["place"], path: string): string {
  return place === "server" ? path.slice(SERVER_ROOT.length) || "/" : path;
}

/** Whether a folder in File Station belongs to the place chosen. */
export function inPlace(place: Workspace["place"], path: string): boolean {
  const server = path === SERVER_ROOT || path.startsWith(`${SERVER_ROOT}/`);
  return server === (place === "server");
}
