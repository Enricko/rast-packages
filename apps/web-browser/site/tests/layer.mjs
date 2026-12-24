// The page layer as its global, as on a page.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const path = createRequire(import.meta.url).resolve("@mercuryworkshop/scramjet/path").replace(/lib\/index\.cjs$/, "dist/scramjet.js");
globalThis.self ??= globalThis;
(0, eval)(readFileSync(path, "utf8"));
