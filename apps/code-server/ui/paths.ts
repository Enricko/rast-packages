// Where a RAST folder is inside the account's VS Code workspace, and what
// the window accepts as `params`. Pure: tested in ui-tests.

/** What the window keeps across reloads (`ctx.saveState`) and accepts as `params`. */
export interface Place {
  /** A folder of the person's RAST files to open (`/` is their home folder). */
  root?: string;
  /** Same as `root` (File Station and other apps pass `path`). */
  path?: string;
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
 * (`/home/<name>`). Shared folders and anything that leaves the home folder
 * are not in the workspace: null.
 */
export function workspacePath(home: string, rastPath: string): string | null {
  const parts: string[] = [];
  for (const part of rastPath.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === ".." || part.includes("\\") || part.includes("\0")) return null;
    parts.push(part);
  }
  if (parts[0] === "shared") return null;
  const base = home.replace(/\/+$/, "");
  return parts.length ? `${base}/${parts.join("/")}` : base;
}

/** The address of code-server for a folder of the workspace. */
export function editorUrl(folder: string): string {
  return `/code/?folder=${encodeURIComponent(folder)}`;
}
