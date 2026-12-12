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

exports.activate = (context) => {
  const channel = new BroadcastChannel(CHANNEL);
  const post = (type, data = {}) => channel.postMessage({ to: "window", type, ...data });
  /** Requests already done (the window asks again until it hears). */
  const done = new Set();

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
