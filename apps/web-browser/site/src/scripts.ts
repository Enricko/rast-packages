// The scripts every website's page starts with: the page layer, and this
// browser's part in the page (`inject.ts`). Used where pages are fetched
// (`controller.ts`) and in the pages themselves (frames they write).

import type { ScramjetConfig, ScramjetInterface, TrackedHistoryState } from "@mercuryworkshop/scramjet";
import type { RawHeaders } from "./cors";

/** The build (`scripts/build-site.mjs`). */
declare const VERSION: string;

export const PREFIX = "/~/sj/";
export const file = (name: string): string => `/lib/${name}?v=${VERSION}`;
/** The page layer for workers asks for its WebAssembly as a script. */
export const WORKER_WASM = "rast.wasm.js";

/** What a page is told as it starts; the rest it asks its window for. */
export interface PageStart {
  headers: RawHeaders;
  history: TrackedHistoryState[];
}

const encode = (url: string): string => (url ? encodeURIComponent(url) : url);
const decode = (url: string): string => (url ? decodeURIComponent(url) : url);

function asScript(code: string): string {
  const bytes = new TextEncoder().encode(code);
  let text = "";
  for (let at = 0; at < bytes.length; at += 0x8000) text += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return `data:text/javascript;charset=utf-8;base64,${btoa(text)}`;
}

export function pageInterface(prefix: URL, config: ScramjetConfig): ScramjetInterface {
  return {
    codecEncode: encode,
    codecDecode: decode,
    getInjectScripts(_meta, _handler, html, script) {
      const start: PageStart = { headers: html.headers ?? [], history: html.history ?? [] };
      return [
        script(file("scramjet.js")),
        script(file("inject.js")),
        script(asScript(`$rastBrowser(${JSON.stringify(start)})`)),
      ];
    },
    getWorkerInjectScripts(_meta, _module, script) {
      return (
        script(file("scramjet.js")) +
        script(prefix.pathname + WORKER_WASM) +
        script(file("worker.js")) +
        script(asScript(`$rastBrowser(${JSON.stringify({ prefix: prefix.href, config })})`))
      );
    },
  };
}
