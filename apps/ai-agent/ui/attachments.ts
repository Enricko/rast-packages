// RAST AI attachments: files added to the message box (the attach button,
// dropped on the chat or pasted) upload at once and show as chips above the
// text; sent messages show theirs (images as pictures, other files as chips
// that open beside the chat or download). Images, PDFs and text up to
// 10 MiB go to RAST AI for the model to read (src/files.rs); every other
// file, and larger ones up to the administrators' limit, goes to the
// person's RAST files (/AI Agent/Uploads) in File Station's chunks, and the
// message names its path.
//
// The files are the same on every page that shows this window: a picture
// pasted on the phone is in the message box on the computer as well, and
// either of them sends it (`share`, RAST's `ctx.look`).

import type { AppContext } from "../../core/app";
import { h } from "../../core/dom";
import { formatBytes } from "../../core/format";
import { iconSvg } from "../../core/icons";
import { ApiError } from "../../core/api";
import { errorMessage, pickUploads } from "../../core/ui";
import { MAX_FILE_BYTES, MAX_FILES, UPLOAD_FOLDER, fileUrl, type FileBlock } from "./model";

interface Pending {
  key: number;
  name: string;
  status: "uploading" | "ready" | "error";
  stored?: FileBlock;
  error?: string;
  abort: AbortController;
  preview?: string;
  el: HTMLElement;
  /** A chunked upload to RAST files in progress (to cancel it). */
  uploadId?: string;
}

export interface Attachments {
  /** The chips above the text (hidden while empty). */
  tray: HTMLElement;
  /** The attach button for the composer bar. */
  button: HTMLElement;
  add(files: Iterable<File>): void;
  /** Files ready to send, in order. */
  ready(): FileBlock[];
  /** Whether some file is still uploading. */
  busy(): boolean;
  /** After sending: forget them (they belong to the message now). */
  sent(): void;
  /** Restore already-uploaded files (e.g. when editing a queued message). */
  restoreReady(files: FileBlock[]): void;
  /** From now on the person's other pages have the same files. */
  share(): void;
  /** Leaving: take every unsent file out. */
  clear(): void;
}

const KIND_LABEL: Record<FileBlock["kind"], string> = { image: "Image", pdf: "PDF", text: "Text", file: "File" };

/** Files the model reads itself (the rest go to the person's RAST files). */
const READ_TYPES = /^(image\/(png|jpeg|gif|webp)|application\/(pdf|json|xml|x-yaml|yaml|toml|javascript|x-sh|sql)|text\/.*)$/i;
const READ_NAMES = /\.(png|jpe?g|gif|webp|pdf|txt|md|markdown|csv|tsv|json|jsonl|xml|ya?ml|toml|ini|conf|cfg|log|env|sh|bash|py|rs|ts|tsx|js|jsx|mjs|cjs|go|java|kt|c|h|cc|cpp|hpp|cs|rb|php|swift|sql|html?|css|scss|vue|svelte|lua|r|pl|dart|ex|exs|tf|gradle|properties)$/i;

function modelReads(file: File): boolean {
  return file.size <= MAX_FILE_BYTES && (READ_TYPES.test(file.type) || READ_NAMES.test(file.name));
}

/** What tells two stored files apart. */
const keyOf = (file: FileBlock): string => (file.source === "rast" ? `rast:${file.path}` : `ai:${file.id}`);

/** The files another page says it has: only what has the shape of one. */
export function theirFiles(value: unknown): FileBlock[] {
  if (!Array.isArray(value)) return [];
  const text = (part: unknown): part is string => typeof part === "string";
  return value
    .filter((one): one is FileBlock => {
      const file = one as Partial<FileBlock> | null;
      if (!file || typeof file !== "object" || !text(file.name) || !text(file.mime) || typeof file.size !== "number") return false;
      if (!file.kind || !Object.hasOwn(KIND_LABEL, file.kind)) return false;
      return file.source === "rast" ? text(file.path) && file.path.startsWith("/") : text(file.id) && /^[\w-]+$/.test(file.id);
    })
    .slice(0, MAX_FILES);
}

/**
 * What the clipboard holds, for a button: pictures, or else text (a page or a
 * table is copied with a picture of itself). Null: the browser kept it
 * closed. It is asked once, as a phone allows one answer for a tap.
 */
export async function fromClipboard(clipboard: Partial<Pick<Clipboard, "read" | "readText">> | undefined): Promise<{ files: File[]; text: string } | null> {
  try {
    if (!clipboard?.read) return clipboard?.readText ? { files: [], text: await clipboard.readText() } : null;
    const files: File[] = [];
    let text = "";
    for (const item of await clipboard.read()) {
      const type = item.types.find((one) => one.startsWith("image/"));
      if (item.types.includes("text/plain")) text += await (await item.getType("text/plain")).text();
      else if (type) files.push(new File([await item.getType(type)], `image.${/^image\/(jpeg|gif|webp)$/.exec(type)?.[1]?.replace("jpeg", "jpg") ?? "png"}`, { type }));
    }
    return { files: text ? [] : files, text };
  } catch {
    return null;
  }
}

/** A free name in the upload folder: `name (2).ext`, … */
function numbered(name: string, n: number): string {
  if (n < 2) return name;
  const dot = name.lastIndexOf(".");
  return dot > 0 ? `${name.slice(0, dot)} (${n})${name.slice(dot)}` : `${name} (${n})`;
}

interface InitUpload {
  uploadId: string;
  chunkSize: number;
  offset: number;
}

interface FileEntry {
  name: string;
  path: string;
  size: number;
  mime: string;
}

export function picture(src: string, alt: string, className = ""): HTMLImageElement {
  const img = document.createElement("img");
  if (className) img.className = className;
  img.alt = alt;
  img.loading = "lazy";
  img.decoding = "async";
  img.src = src;
  return img;
}

/** What RAST 0.16.0 and later keep the same on all pages of a person. */
interface Looks {
  look?(name: string, source: { read(): unknown; show(value: unknown): void }): () => void;
}

/** `limit`: the largest file a message takes (an administrator's setting). */
export function createAttachments(ctx: AppContext & Looks, onChange: () => void, limit: () => number): Attachments {
  const items: Pending[] = [];
  let nextKey = 1;
  /** Tells the person's other pages what is ready here. */
  let tell = (): void => {};
  const ready = (): FileBlock[] => items.flatMap((item) => (item.status === "ready" && item.stored ? [item.stored] : []));
  const tray = h("div", { class: "ai-attachments hidden", role: "list", ariaLabel: "Files to send" });
  const button = h(
    "button",
    { class: "ai-bar-btn ai-attach", type: "button", title: "Add files", ariaLabel: "Add files" },
    iconSvg("plus", 15),
  );
  // File Station's dialog: RAST files, or files of this computer.
  button.addEventListener("click", () => {
    void pickUploads(ctx, { multiple: true, title: "Add files", confirmLabel: "Add" })
      .then(add)
      .catch((error: unknown) => ctx.toast.error(errorMessage(error)));
  });
  button.addEventListener("pointerenter", () => {
    button.title = `Add files (any kind, up to ${formatBytes(limit())} each)`;
  });

  function render(): void {
    tray.classList.toggle("hidden", items.length === 0);
    tray.replaceChildren(...items.map((item) => item.el));
    onChange();
  }

  function chip(item: Pending, file: File): HTMLElement {
    const isImage = file.type.startsWith("image/") && !file.type.includes("svg");
    if (isImage) item.preview = URL.createObjectURL(file);
    const remove = h(
      "button",
      { class: "ai-attachment-remove", type: "button", title: "Remove", ariaLabel: `Remove ${file.name}` },
      iconSvg("close", 12),
    );
    remove.addEventListener("click", () => drop(item));
    return h(
      "div",
      { class: "ai-attachment is-uploading", role: "listitem", title: file.name },
      item.preview ? picture(item.preview, "", "ai-attachment-thumb") : h("span", { class: "ai-attachment-icon" }, iconSvg("file", 16)),
      h(
        "span",
        { class: "ai-attachment-text" },
        h("span", { class: "ai-attachment-name" }, file.name),
        h("span", { class: "ai-attachment-detail" }, "Uploading…"),
      ),
      h("span", { class: "ai-attachment-bar", ariaHidden: true }, h("span", {})),
      remove,
    );
  }

  function setDetail(item: Pending, text: string): void {
    const detail = item.el.querySelector(".ai-attachment-detail");
    if (detail) detail.textContent = text;
  }

  function add(files: Iterable<File>): void {
    for (const file of files) {
      if (items.length >= MAX_FILES) {
        ctx.toast.warning(`A message takes up to ${MAX_FILES} files.`);
        break;
      }
      if (file.size > limit()) {
        ctx.toast.warning(`${file.name} is larger than ${formatBytes(limit())}, the largest file RAST AI takes.`);
        continue;
      }
      const item: Pending = { key: nextKey++, name: file.name, status: "uploading", abort: new AbortController(), el: h("div") };
      item.el = chip(item, file);
      items.push(item);
      void upload(item, file);
    }
    render();
  }

  /** Upload a file to the person's RAST files in File Station's chunks
   * (each under the 100 MB a request may carry through Cloudflare). */
  async function toRast(item: Pending, file: File, progress: (loaded: number) => void): Promise<Omit<FileBlock, "type">> {
    for (const name of ["/AI Agent", UPLOAD_FOLDER]) {
      await ctx.api.post("/api/files/mkdir", { path: name }).catch((error: unknown) => {
        if (!(error instanceof ApiError && error.status === 409)) throw error;
      });
    }
    let init: InitUpload | null = null;
    const base = file.name || "pasted";
    for (let n = 1; !init; n += 1) {
      try {
        init = await ctx.api.post<InitUpload>("/api/files/upload/init", { dir: UPLOAD_FOLDER, name: numbered(base, n), size: file.size });
      } catch (error) {
        if (!(error instanceof ApiError && error.status === 409) || n >= 50) throw error;
      }
    }
    item.uploadId = init.uploadId;
    const chunk = Math.max(1024 * 1024, Math.min(init.chunkSize || 64 * 1024 * 1024, 64 * 1024 * 1024));
    let offset = Math.max(0, Number(init.offset) || 0);
    while (offset < file.size) {
      const end = Math.min(file.size, offset + chunk);
      const from = offset;
      for (let attempt = 1; ; attempt += 1) {
        try {
          const done = await ctx.api.uploadRaw<{ offset?: number }>(
            `/api/files/upload/chunk?${new URLSearchParams({ uploadId: init.uploadId, offset: String(from) })}`,
            file.slice(from, end),
            { signal: item.abort.signal, contentType: "application/octet-stream", onProgress: (loaded) => progress(from + loaded) },
          );
          offset = typeof done?.offset === "number" && done.offset > from ? Math.min(file.size, done.offset) : end;
          break;
        } catch (error) {
          if (item.abort.signal.aborted || attempt >= 3 || (error instanceof ApiError && error.status < 500 && error.status !== 409)) throw error;
        }
      }
      progress(offset);
    }
    const entry = await ctx.api.post<FileEntry>(`/api/files/upload/complete?${new URLSearchParams({ uploadId: init.uploadId })}`);
    item.uploadId = undefined;
    return { id: "", name: entry.name, mime: entry.mime || file.type, kind: "file", size: entry.size, source: "rast", path: entry.path };
  }

  async function upload(item: Pending, file: File): Promise<void> {
    const bar = item.el.querySelector<HTMLElement>(".ai-attachment-bar > span");
    const progress = (loaded: number) => {
      if (bar) bar.style.width = `${Math.round((loaded / Math.max(1, file.size)) * 100)}%`;
    };
    try {
      let stored: Omit<FileBlock, "type"> | null = null;
      if (modelReads(file)) {
        try {
          stored = await ctx.api.uploadRaw<Omit<FileBlock, "type">>(`/api/ai/files?${new URLSearchParams({ name: file.name || "pasted" })}`, file, {
            signal: item.abort.signal,
            onProgress: (loaded) => progress(loaded),
          });
        } catch (error) {
          // A file the model reads after all goes to RAST files instead.
          if (!(error instanceof ApiError && error.status === 415)) throw error;
        }
      }
      stored ??= await toRast(item, file, progress);
      if (!items.includes(item)) {
        // Removed while it uploaded.
        forget(stored);
        return;
      }
      item.status = "ready";
      item.stored = { type: "file", ...stored };
      // The name it was stored under (`site (2).zip` beside an older one).
      item.name = stored.name;
      const name = item.el.querySelector(".ai-attachment-name");
      if (name) name.textContent = stored.name;
      item.el.classList.remove("is-uploading");
      setDetail(item, stored.source === "rast" ? `${formatBytes(stored.size)} · in ${UPLOAD_FOLDER}` : `${KIND_LABEL[stored.kind] ?? "File"} · ${formatBytes(stored.size)}`);
      tell();
    } catch (error) {
      if (!items.includes(item)) return;
      item.status = "error";
      item.error = errorMessage(error);
      item.el.classList.remove("is-uploading");
      item.el.classList.add("is-error");
      item.el.title = item.error;
      setDetail(item, item.error);
    }
    onChange();
  }

  function drop(item: Pending): void {
    const at = items.indexOf(item);
    if (at < 0) return;
    items.splice(at, 1);
    if (item.status === "uploading") item.abort.abort();
    if (item.uploadId) void ctx.api.del(`/api/files/upload?${new URLSearchParams({ uploadId: item.uploadId })}`).catch(() => undefined);
    if (item.stored) forget(item.stored);
    if (item.preview) URL.revokeObjectURL(item.preview);
    render();
    if (item.stored) tell();
  }

  /** Another page has other files in this message box: this one shows them too. What still uploads here stays. */
  function follow(theirs: FileBlock[]): void {
    const keys = new Set(theirs.map(keyOf));
    for (const item of [...items]) {
      if (!item.stored || keys.has(keyOf(item.stored))) continue;
      items.splice(items.indexOf(item), 1);
      if (item.preview) URL.revokeObjectURL(item.preview);
    }
    const here = new Set(ready().map(keyOf));
    restoreReady(theirs.filter((file) => !here.has(keyOf(file))));
  }

  /** An unsent file goes: RAST AI's copy is removed, a RAST file goes to
   * the trash (it was uploaded for this message only). */
  function forget(file: Omit<FileBlock, "type">): void {
    if (file.source === "rast" && file.path) void ctx.api.post("/api/files/delete", { paths: [file.path] }).catch(() => undefined);
    else if (file.id) void ctx.api.del(fileUrl(file.id)).catch(() => undefined);
  }

  function restoreReady(files: FileBlock[]): void {
    for (const stored of files) {
      if (items.length >= MAX_FILES) break;
      const item: Pending = {
        key: nextKey++,
        name: stored.name,
        status: "ready",
        stored,
        abort: new AbortController(),
        el: h("div"),
      };
      const remove = h(
        "button",
        { class: "ai-attachment-remove", type: "button", title: "Remove", ariaLabel: `Remove ${stored.name}` },
        iconSvg("close", 12),
      );
      remove.addEventListener("click", () => drop(item));
      const detail =
        stored.source === "rast"
          ? `${formatBytes(stored.size)} · in ${UPLOAD_FOLDER}`
          : `${KIND_LABEL[stored.kind] ?? "File"} · ${formatBytes(stored.size)}`;
      item.el = h(
        "div",
        { class: "ai-attachment", role: "listitem", title: stored.name },
        stored.kind === "image" && stored.id
          ? picture(fileUrl(stored.id), "", "ai-attachment-thumb")
          : h("span", { class: "ai-attachment-icon" }, iconSvg("file", 16)),
        h(
          "span",
          { class: "ai-attachment-text" },
          h("span", { class: "ai-attachment-name" }, stored.name),
          h("span", { class: "ai-attachment-detail" }, detail),
        ),
        remove,
      );
      items.push(item);
    }
    render();
  }

  return {
    tray,
    button,
    add,
    ready,
    busy: () => items.some((item) => item.status === "uploading"),
    sent: () => {
      for (const item of items.splice(0)) if (item.preview) URL.revokeObjectURL(item.preview);
      render();
      tell();
    },
    restoreReady: (files) => {
      restoreReady(files);
      tell();
    },
    share: () => {
      tell = ctx.look?.("files", { read: ready, show: (value) => follow(theirFiles(value)) }) ?? tell;
    },
    clear: () => {
      // On another page they may be waiting to be sent: RAST AI removes its
      // copies of unsent files after a day by itself.
      const shared = Boolean(ctx.look);
      for (const item of [...items]) if (!shared || !item.stored) drop(item);
      for (const item of items.splice(0)) if (item.preview) URL.revokeObjectURL(item.preview);
    },
  };
}

/** A sent message's files: pictures for images, chips for the rest.
 * Pictures, PDFs and text files open in the panel beside the chat
 * (`data-view-file`). */
export function sentFiles(files: FileBlock[]): HTMLElement | null {
  if (!files.length) return null;
  const view = (file: FileBlock): Record<string, string> =>
    file.source === "rast" && file.path ? { viewPath: file.path } : { viewFile: file.id, viewName: file.name, viewKind: file.kind };
  const href = (file: FileBlock) => (file.source === "rast" && file.path ? `/api/files/download?${new URLSearchParams({ path: file.path })}` : fileUrl(file.id));
  return h(
    "div",
    { class: "ai-msg-files" },
    ...files.map((file) =>
      file.kind === "image" && file.source !== "rast"
        ? h(
            "a",
            { class: "ai-file-picture", href: fileUrl(file.id), target: "_blank", rel: "noopener", title: file.name, dataset: view(file) },
            picture(fileUrl(file.id), file.name),
          )
        : h(
            "a",
            {
              class: "ai-file",
              href: href(file),
              download: file.name,
              title: file.kind === "pdf" || file.kind === "text" || file.source === "rast" ? `Open ${file.name}` : `Download ${file.name}`,
              dataset: file.kind === "pdf" || file.kind === "text" || file.source === "rast" ? view(file) : {},
            },
            h("span", { class: "ai-attachment-icon" }, iconSvg("file", 16)),
            h(
              "span",
              { class: "ai-attachment-text" },
              h("span", { class: "ai-attachment-name" }, file.name),
              h("span", { class: "ai-attachment-detail" }, file.source === "rast" && file.path ? `${formatBytes(file.size)} · ${file.path}` : `${KIND_LABEL[file.kind] ?? "File"} · ${formatBytes(file.size)}`),
            ),
          ),
    ),
  );
}
