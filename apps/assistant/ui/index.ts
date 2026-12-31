// RAST AI 2: Claude Code and Codex, each the maker's own VS Code extension,
// in a RAST window. The window opens the person's VS Code (/code/, the
// `code-server` package) on a workspace file of its own that shows one chat
// and nothing around it; RAST's extension inside (apps/code-server/extension)
// opens the chat and says how it goes. The agents reach RAST itself with
// `rast` in their terminal (RAST's docs/CLI.md).

import type { AppContext, AppInstance } from "../../core/app";
import { h } from "../../core/dom";
import { errorMessage, pickFolder } from "../../core/ui";
import {
  address,
  chatOf,
  CHATS,
  FIRST_FOLDER,
  FOLDER,
  insidePath,
  inView,
  maySaveSkill,
  placeOf,
  readState,
  SKILL,
  workspaceName,
  workspaceText,
  type ChatState,
  type Place,
} from "./chats";

const CHANNEL = "rast-chat-1";
/** While the server gets VS Code ready. */
const PREPARING_MS = 5_000;
/** A chat that says nothing for this long after its VS Code came up. */
const SILENT_MS = 45_000;

interface Started {
  state: "running" | "preparing";
  home?: string;
  message?: string;
}

interface Shown {
  place: Place;
  frame: HTMLIFrameElement;
  state: ChatState;
  error: string;
  /** The workspace file as VS Code has it: what the chat's messages name. */
  file: string;
  silent: ReturnType<typeof setTimeout> | null;
}

export function mountAssistant(ctx: AppContext): AppInstance {
  let disposed = false;
  let place = placeOf(ctx.params);
  let home = "";
  /** One VS Code for each chat: the other one goes on while one is looked at. */
  const shown = new Map<string, Shown>();
  let retry: ReturnType<typeof setTimeout> | null = null;
  let trouble = "";
  const channel = new BroadcastChannel(CHANNEL);

  ctx.root.classList.add("asst");
  const tabs = CHATS.map((chat) =>
    h("button", { class: "asst-tab", type: "button", role: "tab", onClick: () => go({ ...place, chat: chat.id }) }, chat.name),
  );
  const folder = h("button", { class: "btn btn-ghost btn-sm asst-folder", type: "button", title: "The folder it works in", onClick: () => void chooseFolder() });
  const fresh = h("button", { class: "btn btn-ghost btn-sm", type: "button", onClick: () => tell("new") }, "New chat");
  const bar = h("div", { class: "asst-bar" }, h("div", { role: "tablist", ariaLabel: "Chats" }, ...tabs), h("div", { class: "asst-room" }), folder, fresh);
  const text = h("p");
  const button = h("button", { class: "btn btn-primary", type: "button", hidden: true });
  const say = h("div", { class: "asst-say" }, text, button);
  const body = h("div", { class: "asst-body" }, say);
  ctx.root.append(bar, body);

  const current = (): Shown | undefined => shown.get(place.chat);
  const tell = (type: string, one = current()): void => {
    if (one) channel.postMessage({ to: "chat", place: one.file, type });
  };

  channel.onmessage = ({ data }: MessageEvent<unknown>) => {
    for (const one of shown.values()) {
      const heard = readState(data, one.file);
      if (!heard) continue;
      one.state = heard.state;
      one.error = heard.error;
      if (one.silent) clearTimeout(one.silent);
      one.silent = null;
      draw();
    }
  };

  function draw(): void {
    if (disposed) return;
    const chat = chatOf(place.chat);
    CHATS.forEach((one, at) => tabs[at]!.setAttribute("aria-selected", String(one.id === chat.id)));
    folder.textContent = place.folder === "/" ? "Home" : place.folder.slice(place.folder.lastIndexOf("/") + 1);
    const one = current();
    for (const other of shown.values()) other.frame.hidden = other !== one || !inView(other.state);
    fresh.disabled = one?.state !== "open";
    say.hidden = inView(one?.state);
    button.hidden = true;
    const offer = (label: string, act: () => void): void => {
      button.hidden = false;
      button.textContent = label;
      button.onclick = act;
    };
    if (trouble) {
      text.textContent = trouble;
      if (!retry) offer("Try again", () => void start());
    } else if (!one || one.state === "starting") {
      text.textContent = `Starting ${chat.name}…`;
    } else if (one.state === "missing") {
      text.textContent = `${chat.name} by ${chat.maker} comes from Open VSX into your VS Code. You sign in on its own page, with your own account.`;
      offer(`Get ${chat.name}`, () => tell("install", one));
    } else if (one.state === "installing") {
      text.textContent = `Getting ${chat.name}…`;
    } else if (one.state === "failed") {
      text.textContent = one.error || `${chat.name} did not open.`;
      offer("Try again", () => reload(one));
    }
  }

  function drop(one: Shown): void {
    if (one.silent) clearTimeout(one.silent);
    one.frame.remove();
    if (shown.get(one.place.chat) === one) shown.delete(one.place.chat);
  }

  function reload(one: Shown): void {
    drop(one);
    void open();
  }

  /** VS Code's own title bar stays outside of what is seen: the window has one. */
  function trim(frame: HTMLIFrameElement): void {
    let left = 100;
    const look = (): void => {
      if (disposed || !frame.isConnected) return;
      let height = 0;
      try {
        height = frame.contentDocument?.querySelector<HTMLElement>(".part.titlebar")?.offsetHeight ?? 0;
      } catch {
        return;
      }
      if (height > 0) {
        frame.style.top = `-${height}px`;
        frame.style.height = `calc(100% + ${height}px)`;
      } else if ((left -= 1) > 0) setTimeout(look, 200);
    };
    look();
  }

  async function save(dir: string, name: string, content: string): Promise<void> {
    await ctx.api.upload(dir, new File([content], name), { name, overwrite: true });
  }

  async function read(path: string): Promise<string | null> {
    try {
      return (await ctx.api.get<{ content?: string }>("/api/files/text", { path })).content ?? null;
    } catch {
      return null;
    }
  }

  /** Every folder down to this one. */
  async function folders(path: string): Promise<void> {
    let at = "";
    for (const part of path.split("/").filter(Boolean)) {
      at += `/${part}`;
      try {
        await ctx.api.get("/api/files/stat", { path: at });
      } catch {
        await ctx.api.post("/api/files/mkdir", { path: at });
      }
    }
  }

  /** The agents know that `rast` is there: a skill they read when they need it. */
  async function teach(one: Place): Promise<void> {
    const base = `/${chatOf(one.chat).skills}`;
    try {
      const path = `${base}/rast/SKILL.md`;
      if (!maySaveSkill(await read(path))) return;
      await folders(`${base}/rast`);
      await save(`${base}/rast`, "SKILL.md", SKILL);
    } catch {
      // The chat works without it.
    }
  }

  async function open(): Promise<void> {
    const wanted = place;
    const old = shown.get(wanted.chat);
    if (old && workspaceName(old.place) === workspaceName(wanted)) return draw();
    if (old) drop(old);
    draw();
    if (!home) return;
    try {
      await folders(FOLDER);
      if (wanted.folder === FIRST_FOLDER) await folders(FIRST_FOLDER);
      await save(FOLDER, workspaceName(wanted), workspaceText(wanted, home, document.documentElement.dataset.theme === "dark"));
      await teach(wanted);
    } catch (error) {
      trouble = errorMessage(error);
      return draw();
    }
    if (disposed || shown.has(wanted.chat) || workspaceName({ ...place, chat: wanted.chat }) !== workspaceName(wanted)) return;
    const frame = h("iframe", { class: "asst-frame", title: chatOf(wanted.chat).name, hidden: true }) as HTMLIFrameElement;
    frame.allow = "clipboard-read; clipboard-write";
    const one: Shown = { place: wanted, frame, state: "starting", error: "", file: `${insidePath(home, FOLDER)}/${workspaceName(wanted)}`, silent: null };
    shown.set(wanted.chat, one);
    frame.addEventListener("load", () => trim(frame));
    frame.src = address(wanted, home);
    body.append(frame);
    one.silent = setTimeout(() => {
      one.state = "failed";
      one.error = "VS Code did not answer. An older VS Code package has no chats: update it in App Center.";
      draw();
    }, SILENT_MS);
    draw();
  }

  async function start(): Promise<void> {
    if (retry) clearTimeout(retry);
    retry = null;
    trouble = "";
    draw();
    try {
      const started = await ctx.api.post<Started>("/api/code/start");
      if (disposed) return;
      if (started.state === "preparing") {
        trouble = started.message ?? "VS Code is being set up…";
        retry = setTimeout(() => void start(), PREPARING_MS);
        return draw();
      }
      home = started.home ?? "";
      if (disposed) return;
      await open();
    } catch (error) {
      if (disposed) return;
      trouble = errorMessage(error);
      draw();
    }
  }

  function go(next: Place): void {
    place = placeOf(next);
    ctx.saveState(place);
    void open();
  }

  async function chooseFolder(): Promise<void> {
    const path = await pickFolder(ctx, {
      title: "Work in a folder",
      confirmLabel: "Work here",
      startPath: place.folder,
      allows: (one) => one !== "/shared" && !one.startsWith("/server"),
    });
    if (path !== null && !disposed) go({ ...place, folder: path });
  }

  ctx.onPlace((params) => {
    place = placeOf(params);
    void open();
  });
  draw();
  void start();

  return {
    destroy() {
      disposed = true;
      if (retry) clearTimeout(retry);
      for (const one of [...shown.values()]) drop(one);
      channel.close();
    },
  };
}
