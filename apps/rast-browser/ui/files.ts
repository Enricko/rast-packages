// Downloads and file choosers in the window (PROTOCOL.md, "Downloads" and
// "File choosers"). Pure apart from reading the device's files, so the tests
// run without a DOM.

import { formatBytes } from "../../core/format";

export interface DownloadItem {
  id: string;
  name: string;
  /** `downloading`, `saving`, `done`, `failed` or `cancelled`. */
  state: string;
  received: number;
  total: number;
  path: string;
  code: string;
}

/** A piece of a device upload carries at most this many file bytes. */
export const PIECE = 512 * 1024;
/** Bytes sent and not yet acknowledged, at most. */
export const IN_FLIGHT = 4 * PIECE;
/** The binary message type of a piece. */
export const PIECE_TYPE = 4;
/** One chooser takes at most this much, in at most this many files. */
export const CHOOSER_MAX_BYTES = 2 * 1024 ** 3;
export const CHOOSER_MAX_FILES = 100;

const DOWNLOAD_STATES = new Set(["downloading", "saving", "done", "failed", "cancelled"]);

const count = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);
const text = (v: unknown, max: number): string => (typeof v === "string" ? v.slice(0, max) : "");

/** A `download` message's fields, or null. */
export function parseDownload(v: Record<string, unknown>): DownloadItem | null {
  const id = text(v.id, 64);
  const state = text(v.state, 16);
  if (!id || !DOWNLOAD_STATES.has(state)) return null;
  return { id, name: text(v.name, 255) || "download", state, received: count(v.received), total: count(v.total), path: text(v.path, 4096), code: text(v.code, 32) };
}

/** Whether the download is still on its way. */
export function downloadActive(item: DownloadItem): boolean {
  return item.state === "downloading" || item.state === "saving";
}

/** The download's line under its name. */
export function downloadStatus(item: DownloadItem): string {
  const part = item.total > 0 ? `${formatBytes(item.received)} of ${formatBytes(item.total)}` : formatBytes(item.received);
  switch (item.state) {
    case "downloading":
      return `Downloading · ${part}`;
    case "saving":
      return item.total > 0 ? `Saving to Downloads · ${Math.floor((item.received / item.total) * 100)}%` : "Saving to Downloads";
    case "done":
      return `In Downloads · ${formatBytes(item.total)}`;
    case "cancelled":
      return "Stopped";
    default:
      return downloadFailure(item.code);
  }
}

/** Why a download stopped, in words for people. */
export function downloadFailure(code: string): string {
  switch (code) {
    case "too_large":
      return "Downloads move into your files up to 4 GB each.";
    case "quota":
      return "Your storage is full. Free some space, then download it again.";
    case "too_many":
      return "20 downloads are under way. Start this one again when one finishes.";
    case "unsafe_file":
      return "The browser saved something other than a plain file, so it was set aside.";
    case "unavailable":
      return "RAST was busy. Download it again in a moment.";
    case "no_access":
      return "Your account saves only where it has access.";
    default:
      return "The download stopped. Try it again.";
  }
}

/** Why a chooser closed without its files, in words for people. */
export function chooserFailure(code: string): string {
  switch (code) {
    case "too_many_files":
      return "Choose fewer files: one where the page takes one, up to 100 elsewhere.";
    case "too_large":
      return "Choose up to 2 GB of files at a time.";
    case "interrupted":
      return "The upload stopped when its window closed. Choose the files again.";
    case "page_gone":
      return "The page moved on before the files arrived.";
    case "not_found":
      return "That file has moved. Choose it again.";
    case "no_access":
      return "Your account opens only files it has access to.";
    case "unavailable":
      return "RAST was busy. Choose the files again in a moment.";
    default:
      return "The files arrived incomplete. Choose them again.";
  }
}

/** Whether the device's files fit one chooser. */
export function deviceFilesFit(files: ReadonlyArray<{ size: number }>, multiple: boolean): "ok" | "too_many_files" | "too_large" {
  if (files.length === 0 || files.length > CHOOSER_MAX_FILES || (!multiple && files.length > 1)) return "too_many_files";
  const total = files.reduce((sum, f) => sum + f.size, 0);
  return total > CHOOSER_MAX_BYTES ? "too_large" : "ok";
}

export interface UploadSender {
  /** The server's `upload.progress`: bytes written so far. */
  acked(received: number): void;
  stop(): void;
}

/**
 * Sends the device's files for chooser `id` in pieces, in order, keeping at
 * most `IN_FLIGHT` bytes unacknowledged. `sendBinary` returns false once the
 * socket is gone.
 */
export function createUploadSender(id: number, files: ReadonlyArray<Blob>, sendBinary: (data: Uint8Array) => boolean): UploadSender {
  let index = 0;
  let offset = 0;
  let sent = 0;
  let acked = 0;
  let stopped = false;
  let reading = false;
  const pump = async (): Promise<void> => {
    if (reading || stopped) return;
    reading = true;
    try {
      while (!stopped && sent - acked < IN_FLIGHT) {
        while (index < files.length && offset >= (files[index]?.size ?? 0)) {
          index += 1;
          offset = 0;
        }
        const file = files[index];
        if (!file) break;
        const end = Math.min(offset + PIECE, file.size);
        const bytes = new Uint8Array(await file.slice(offset, end).arrayBuffer());
        if (stopped) break;
        const message = new Uint8Array(5 + bytes.length);
        message[0] = PIECE_TYPE;
        new DataView(message.buffer).setUint32(1, id);
        message.set(bytes, 5);
        if (!sendBinary(message)) {
          stopped = true;
          break;
        }
        sent += bytes.length;
        offset = end;
      }
    } catch {
      stopped = true;
    } finally {
      reading = false;
    }
  };
  void pump();
  return {
    acked(received) {
      acked = Math.max(acked, received);
      void pump();
    },
    stop() {
      stopped = true;
    },
  };
}
