// RAST's part inside VS Code: it speaks with the RAST window around VS Code
// (ui/bridge.ts) over a BroadcastChannel of RAST's own address, in the
// person's browser. Nothing goes to the server, and nothing here reads a file
// the person did not ask about: "Ask RAST AI" hands over the path and the
// selected text, which RAST AI shows in its message box, not sent.
//
// It runs in VS Code's browser extension host (`extensionKind: ui`), so it
// works in every workspace, also one without a network.
"use strict";
const vscode = require("vscode");

const CHANNEL = "rast-vscode-1";
/** The most selected text handed over. */
const MAX_TEXT = 12_000;
/** How long the RAST window has to say that it opens its file dialog. */
const DIALOG_WAIT_MS = 700;
/** VS Code's own commands that ask for a file or a folder. */
const OPEN_FOLDER = ["workbench.action.files.openFolder", "workbench.action.files.openFolderViaWorkspace"];
const OPEN_FILE = ["workbench.action.files.openFile", "workbench.action.files.openFileFolder"];
const ADD_FOLDER = ["addRootFolder", "workbench.action.addRootFolder"];
/** The workspace RAST makes: the home folder and every shared folder, in a file that stays RAST's. */
const RAST_WORKSPACE = "/rast/RAST.code-workspace";
const SAVE_AS = ["workbench.action.files.saveAs"];

/**
 * The coding agents of RAST AI's window: VS Code shows nothing but one of
 * them, their own extension from Open VSX as its maker published it. RAST
 * opens it and stays outside: it reads and changes nothing in it, and the
 * person signs in on the extension's own page.
 */
const CHAT_CHANNEL = "rast-chat-1";
const CHATS = {
  claude: { extension: "Anthropic.claude-code", open: "claude-vscode.primaryEditor.open", fresh: "claude-vscode.editor.open" },
  codex: { extension: "openai.chatgpt", open: "chatgpt.newCodexPanel", fresh: "chatgpt.newCodexPanel" },
};
/** How long an installed extension may take to offer its commands. */
const CHAT_WAIT_MS = 12_000;

function showChat(context, name, chat) {
  const channel = new BroadcastChannel(CHAT_CHANNEL);
  const place = vscode.workspace.workspaceFile?.path ?? "";
  const post = (state, data = {}) => channel.postMessage({ to: "window", place, chat: name, state, ...data });
  const run = (command, ...args) => Promise.resolve(vscode.commands.executeCommand(command, ...args));
  const has = async (command) => (await vscode.commands.getCommands(true)).includes(command);
  let state = "starting";
  const say = (next, data) => {
    state = next;
    post(state, data);
  };

  async function appears(command, wait) {
    for (const until = Date.now() + wait; Date.now() < until; ) {
      if (await has(command)) return true;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    return has(command);
  }

  /** Nothing but the chat: VS Code's other parts are one key away as ever. */
  async function alone() {
    for (const command of ["workbench.action.closeSidebar", "workbench.action.closeAuxiliaryBar", "workbench.action.closePanel"]) {
      await run(command).catch(() => undefined);
    }
  }

  const empty = () => vscode.window.tabGroups.all.every((group) => group.tabs.length === 0);
  let opening = null;
  function open(command = chat.open) {
    opening ??= (async () => {
      try {
        await run(command);
        await alone();
        say("open");
      } catch (error) {
        say("failed", { error: error instanceof Error ? error.message : String(error) });
      } finally {
        opening = null;
      }
    })();
    return opening;
  }

  async function begin(wait) {
    await alone();
    // The agents stay off until the person trusts the folder: that answer is
    // theirs, on VS Code's own page about it.
    if (!vscode.workspace.isTrusted) {
      await run("workbench.trust.manage").catch(() => undefined);
      return say("trust");
    }
    if (!(await appears(chat.open, wait))) return say("missing");
    // A chat of last time comes back by itself.
    return empty() ? open() : say("open");
  }

  async function install() {
    if (state === "installing") return;
    say("installing");
    try {
      await run("workbench.extensions.installExtension", chat.extension);
      await begin(30_000);
    } catch (error) {
      say("failed", { error: error instanceof Error ? error.message : String(error) });
    }
  }

  channel.onmessage = ({ data }) => {
    if (!data || data.to !== "chat" || data.place !== place) return;
    if (data.type === "hello") post(state);
    else if (data.type === "install") void install();
    else if (data.type === "new" && state === "open") void open(chat.fresh);
  };
  // The last chat was closed: a new one, not an empty VS Code.
  const tabs = vscode.window.tabGroups.onDidChangeTabs(() => {
    if (state === "open" && empty()) setTimeout(() => empty() && void open(), 300);
  });
  const trusted = vscode.workspace.onDidGrantWorkspaceTrust(() => {
    say("starting");
    void run("workbench.action.closeAllEditors").then(() => begin(CHAT_WAIT_MS));
  });
  context.subscriptions.push({ dispose: () => channel.close() }, tabs, trusted);
  void begin(CHAT_WAIT_MS);
}

exports.activate = (context) => {
  const chat = vscode.workspace.getConfiguration("rast").get("chat");
  if (Object.hasOwn(CHATS, chat)) showChat(context, chat, CHATS[chat]);
  const channel = new BroadcastChannel(CHANNEL);
  const post = (type, data = {}) => channel.postMessage({ to: "window", type, ...data });
  /** Requests already done (the window asks again until it hears). */
  const done = new Set();

  /** Dialogs asked for: `id` → what to do with the window's answers. */
  const asked = new Map();

  /**
   * RAST's file dialog (File Station over this window): the paths chosen,
   * null when the person closed it, undefined when no RAST window shows one
   * (VS Code in a tab of its own, an older RAST).
   */
  function pick(kind, options = {}) {
    return new Promise((resolve) => {
      const id = `${Date.now()}-${Math.random()}`;
      const settle = (value) => {
        clearTimeout(timer);
        asked.delete(id);
        resolve(value);
      };
      const timer = setTimeout(() => settle(undefined), DIALOG_WAIT_MS);
      asked.set(id, { shown: () => clearTimeout(timer), settle });
      const at = vscode.window.activeTextEditor?.document;
      const folder = vscode.workspace.workspaceFolders?.[0]?.uri.path;
      post("pick", { id, kind, ...(folder ? { folder } : {}), ...(at && !at.isUntitled ? { file: at.uri.path } : {}), ...options });
    });
  }

  const uriOf = (path) => {
    const folder = vscode.workspace.workspaceFolders?.[0]?.uri;
    return folder ? folder.with({ path }) : vscode.Uri.from({ scheme: "vscode-remote", authority: location.host, path });
  };

  /**
   * `command` does `run` instead of VS Code's own: the latest command of a
   * name is the one VS Code runs, from its menus and keys too. When `run`
   * answers false, VS Code's own runs.
   */
  function replace(command, run) {
    let registered;
    const register = () => {
      registered = vscode.commands.registerCommand(command, async (...args) => {
        if ((await run()) !== false) return undefined;
        registered.dispose();
        try {
          return await vscode.commands.executeCommand(command, ...args);
        } finally {
          register();
        }
      });
    };
    register();
    context.subscriptions.push({ dispose: () => registered.dispose() });
  }

  /** Save the text shown as a file the person names. */
  async function saveAs() {
    const document = vscode.window.activeTextEditor?.document;
    const tab = vscode.window.tabGroups.activeTabGroup?.activeTab;
    // A picture, a notebook, a comparison: VS Code's own Save As.
    if (!document || !(tab?.input instanceof vscode.TabInputText)) return false;
    const named = document.uri.path.slice(document.uri.path.lastIndexOf("/") + 1);
    const paths = await pick("save", { name: document.isUntitled && !/\.\w+$/.test(named) ? `${named}.txt` : named });
    if (paths === undefined) return false;
    const path = paths?.[0];
    if (!path) return undefined;
    const target = uriOf(path);
    if (target.toString() === document.uri.toString()) {
      await document.save();
      return undefined;
    }
    try {
      const bytes = vscode.workspace.encode
        ? await vscode.workspace.encode(document.getText(), document.isUntitled ? { uri: target } : { encoding: document.encoding })
        : new TextEncoder().encode(document.getText());
      await vscode.workspace.fs.writeFile(target, bytes);
      const { selection, viewColumn } = vscode.window.activeTextEditor;
      // As VS Code does: the saved file takes the place of the old one.
      await vscode.window.showTextDocument(document, { viewColumn });
      await vscode.commands.executeCommand("workbench.action.revertAndCloseActiveEditor");
      await vscode.window.showTextDocument(target, { viewColumn, selection, preview: false });
    } catch (error) {
      void vscode.window.showErrorMessage(`Could not save the file: ${error instanceof Error ? error.message : String(error)}`);
    }
    return undefined;
  }

  for (const command of OPEN_FOLDER) {
    replace(command, async () => {
      const paths = await pick("folder");
      if (paths === undefined) return false;
      if (paths?.[0]) await vscode.commands.executeCommand("vscode.openFolder", uriOf(paths[0]), { forceReuseWindow: true });
      return undefined;
    });
  }
  for (const command of OPEN_FILE) {
    replace(command, async () => {
      const paths = await pick("files");
      if (paths === undefined) return false;
      for (const path of paths ?? []) await vscode.commands.executeCommand("vscode.open", uriOf(path), { preview: false });
      return undefined;
    });
  }
  for (const command of ADD_FOLDER) {
    replace(command, async () => {
      if (vscode.workspace.workspaceFile?.path === RAST_WORKSPACE) {
        const open = "Open Folder…";
        const chosen = await vscode.window.showInformationMessage(
          "Your home folder and shared folders are all here already. Open a folder to work in that one only.",
          open,
        );
        if (chosen === open) await vscode.commands.executeCommand(OPEN_FOLDER[0]);
        return undefined;
      }
      const paths = await pick("add");
      if (paths === undefined) return false;
      const folders = vscode.workspace.workspaceFolders ?? [];
      if (paths?.[0]) vscode.workspace.updateWorkspaceFolders(folders.length, 0, { uri: uriOf(paths[0]) });
      return undefined;
    });
  }
  for (const command of SAVE_AS) replace(command, saveAs);

  async function open({ id, path, line, authority }) {
    const folder = vscode.workspace.workspaceFolders?.[0]?.uri;
    const uri = folder ? folder.with({ path }) : vscode.Uri.from({ scheme: "vscode-remote", authority, path });
    const at = Number.isInteger(line) && line > 0 ? new vscode.Position(line - 1, 0) : undefined;
    try {
      // vscode.open also shows what is not text (a picture).
      await vscode.commands.executeCommand("vscode.open", uri, {
        preview: false,
        ...(at ? { selection: new vscode.Range(at, at) } : {}),
      });
      post("opened", { id });
    } catch (error) {
      post("failed", { id, error: error instanceof Error ? error.message : String(error) });
    }
  }

  channel.onmessage = ({ data }) => {
    if (!data || data.to !== "code") return;
    if (data.type === "hello") {
      void vscode.commands.executeCommand("setContext", "rast.canAskAi", data.canAsk === true);
    } else if (data.type === "picking") {
      asked.get(data.id)?.shown();
    } else if (data.type === "picked") {
      asked.get(data.id)?.settle(Array.isArray(data.paths) ? data.paths.filter((path) => typeof path === "string") : null);
    } else if (data.type === "open" && typeof data.id === "string" && typeof data.path === "string") {
      // Two browser tabs may show VS Code: the one in front opens the file.
      if (!data.any && !vscode.window.state.focused) return;
      if (done.has(data.id)) return;
      done.add(data.id);
      void open(data);
    }
  };

  context.subscriptions.push(
    { dispose: () => channel.close() },
    vscode.commands.registerCommand("rast.saveNew", async () => {
      if ((await saveAs()) === false) await vscode.commands.executeCommand("workbench.action.files.save");
    }),
    vscode.commands.registerCommand("rast.askAi", () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) {
        // A picture or another file that is not text.
        const uri = vscode.window.tabGroups.activeTabGroup?.activeTab?.input?.uri;
        return post("ask", { files: uri ? [{ path: uri.path, folder: false }] : [] });
      }
      const { document, selection } = editor;
      const text = document.getText(selection);
      // A selection that ends at the start of a line does not hold that line.
      const last = selection.end.character === 0 && selection.end.line > selection.start.line ? selection.end.line : selection.end.line + 1;
      post("ask", {
        files: document.isUntitled ? [] : [{ path: document.uri.path, folder: false }],
        language: document.languageId,
        unsaved: document.isDirty,
        ...(text.trim()
          ? { selection: { text: text.slice(0, MAX_TEXT), cut: text.length > MAX_TEXT, from: selection.start.line + 1, to: last } }
          : {}),
      });
    }),
    vscode.commands.registerCommand("rast.askAiPath", async (uri, uris) => {
      const chosen = (Array.isArray(uris) && uris.length ? uris : [uri]).filter(Boolean).slice(0, 20);
      const files = await Promise.all(
        chosen.map(async (one) => {
          let folder = false;
          try {
            folder = ((await vscode.workspace.fs.stat(one)).type & vscode.FileType.Directory) !== 0;
          } catch {
            // Named as a file.
          }
          return { path: one.path, folder };
        }),
      );
      post("ask", { files });
    }),
  );
  post("ready");
};
