// Where a RAST folder is inside the account's VS Code workspace, and what
// the window accepts as `params`. Pure: tested in ui-tests.

/** What the window keeps across reloads (`ctx.saveState`) and accepts as `params`. */
export interface Place {
  /** A folder of the person's RAST files to open (`/` is their home folder). */
  root?: string;
  /** A file or folder to show (File Station, RAST AI and other apps pass it). */
  path?: string;
  /** The line of the file in `path`. */
  line?: number;
}

/** The folder to open from the window's `params`, as a RAST path. */
export function placeOf(params: unknown): string {
  if (!params || typeof params !== "object") return "/";
  const place = params as Place;
  const value = typeof place.root === "string" ? place.root : typeof place.path === "string" ? place.path : "/";
  return value.trim() === "" ? "/" : value;
}

/**
 * A RAST path (`/` is the home folder; `/shared/…` are shared folders) as a
 * path inside the workspace, where the home folder is `home`
 * (`/home/<name>`) and the shared folders named in `shared` are at
 * `/shared/<name>`, as in RAST. Other shared folders, the server's own
 * (`/server/…`) and anything that leaves the home folder are not in the
 * workspace: null.
 */
export function workspacePath(home: string, rastPath: string, shared: readonly string[] = []): string | null {
  const parts: string[] = [];
  for (const part of rastPath.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === ".." || part.includes("\\") || part.includes("\0")) return null;
    parts.push(part);
  }
  if (parts[0] === "shared") {
    const name = parts[1];
    return name !== undefined && shared.includes(name) ? `/${parts.join("/")}` : null;
  }
  if (parts[0] === "server") return null;
  const base = home.replace(/\/+$/, "");
  return parts.length ? `${base}/${parts.join("/")}` : base;
}

/** The address of code-server for a folder of the workspace. */
export function editorUrl(folder: string): string {
  return `/code/?folder=${encodeURIComponent(folder)}`;
}

/** The address of code-server for a workspace file (home and shared folders side by side). */
export function workspaceUrl(file: string): string {
  return `/code/?workspace=${encodeURIComponent(file)}`;
}

/**
 * A path inside the workspace as a RAST path, or null outside the home folder
 * and the shared folders named in `shared` (at `/shared/<name>`, as in RAST).
 */
export function rastPath(home: string, path: string, shared: readonly string[] = []): string | null {
  for (const name of shared) {
    const root = `/shared/${name}`;
    if (path === root || path.startsWith(`${root}/`)) return path;
  }
  const base = home.replace(/\/+$/, "");
  if (base === "") return null;
  if (path === base) return "/";
  return path.startsWith(`${base}/`) ? path.slice(base.length) : null;
}

/** The folder a RAST path is in. */
export function folderOf(path: string): string {
  return path.slice(0, path.replace(/\/+$/, "").lastIndexOf("/")) || "/";
}

/** The line the window should show (`params.line`), if it names one. */
export function lineOf(params: unknown): number | undefined {
  const line = params && typeof params === "object" ? (params as Place).line : undefined;
  return typeof line === "number" && Number.isInteger(line) && line > 0 ? line : undefined;
}

/** The file or folder the window was opened on (`params.path`), if not its place (`root`). */
export function targetOf(params: unknown): string | null {
  if (!params || typeof params !== "object") return null;
  const { root, path } = params as Place;
  return typeof root !== "string" && typeof path === "string" && path.trim() !== "" ? path : null;
}

/** What "Ask RAST AI" in VS Code is about. */
export interface AskAbout {
  files: Array<{ path: string; folder: boolean }>;
  language: string;
  unsaved: boolean;
  selection?: { text: string; from: number; to: number; cut: boolean };
}

/**
 * The start of a message to RAST AI, for the person to finish: the same
 * words as Ask AI in RAST's Notepad, with paths RAST AI's own tools take.
 */
export function askText(home: string, about: AskAbout, shared: readonly string[] = []): string {
  const named = about.files.map((file) => {
    const path = rastPath(home, file.path, shared);
    // Outside the home folder RAST AI has no such file: its name only.
    const shown = path ?? `${file.path.slice(file.path.lastIndexOf("/") + 1)} (outside my RAST files)`;
    return { shown, kind: file.folder ? "folder" : "file" };
  });
  const [first] = named;
  const unsaved = about.unsaved ? " (with changes I have not saved yet)" : "";
  let what: string;
  if (!first) what = "this text";
  else if (named.length === 1) what = `my ${first.kind} ${first.shown}${unsaved}`;
  else what = `these:\n${named.map((one) => `- ${one.shown}`).join("\n")}\n`;
  const chosen = about.selection;
  if (!chosen || !chosen.text.trim()) return named.length > 1 ? `About ${what}\n` : first ? `About ${what}: ` : "";
  const text = chosen.cut ? `${chosen.text}\n…` : chosen.text;
  const runs = [...text.matchAll(/`+/g)].map((match) => match[0].length);
  const fence = "`".repeat(Math.max(2, ...runs) + 1);
  const tag = about.language === "plaintext" || !/^[\w+#-]*$/.test(about.language) ? "" : about.language;
  const lines = chosen.from === chosen.to ? `line ${chosen.from}` : `lines ${chosen.from}–${chosen.to}`;
  return `About ${first ? `${lines} of ${what}` : what}:\n${fence}${tag}\n${text.replace(/\n+$/, "")}\n${fence}\n\n`;
}

/** How soon after one new start the window waits for the person before it
 * starts VS Code again. */
export const AGAIN_AFTER_MS = 20_000;

/** The frame shows RAST's own page: VS Code ended behind it. */
export function isGone(title: string | null | undefined): boolean {
  return /^VS Code (is not running|did not answer)$/.test(title ?? "");
}
