// Apps dropped on the phone. Those of RAST's files are installed from where
// they are; the computer's go to ~/Android/Apps first.

import type { ApiClient } from "../../core/api";

/** How RAST names files that are dragged inside it: their paths, as JSON. */
export const RAST_FILES = "application/x-rast-files";
/** Where the computer's files go. */
export const APPS_FOLDER = "/Android/Apps";
/** A piece of an upload at most: tunnels turn larger requests away. */
const PIECE = 16 << 20;

export const isApk = (name: string): boolean => /\.apk$/i.test(name);

/** Whether a drag may bring apps; which ones is known when they are dropped. */
export const mayBringApps = (types: readonly string[]): boolean => types.includes(RAST_FILES) || types.includes("Files");

/** The paths of files dragged inside RAST. */
export function pathsOf(dragged: string): string[] {
  try {
    const paths: unknown = JSON.parse(dragged || "[]");
    return Array.isArray(paths) ? paths.filter((path): path is string => typeof path === "string" && path.startsWith("/")) : [];
  } catch {
    return [];
  }
}

/** Put a file of the computer into the person's files; its path there. */
export async function putApk(api: Pick<ApiClient, "post" | "uploadRaw">, file: File, progress: (part: number) => void): Promise<string> {
  // They are there already, mostly.
  for (const path of ["/Android", APPS_FOLDER]) await api.post("/api/files/mkdir", { path }).catch(() => undefined);
  const { uploadId, chunkSize } = await api.post<{ uploadId: string; chunkSize: number }>("/api/files/upload/init", { dir: APPS_FOLDER, name: file.name, size: file.size, overwrite: true });
  const piece = Math.max(1 << 20, Math.min(PIECE, Number(chunkSize) || PIECE));
  const id = encodeURIComponent(uploadId);
  for (let at = 0; at < file.size; at += piece) {
    const part = file.slice(at, Math.min(file.size, at + piece));
    await api.uploadRaw(`/api/files/upload/chunk?uploadId=${id}&offset=${at}`, part, {
      contentType: "application/octet-stream",
      onProgress: (loaded) => progress(Math.min(1, (at + loaded) / file.size)),
    });
  }
  return (await api.post<{ path: string }>(`/api/files/upload/complete?uploadId=${id}`)).path;
}
