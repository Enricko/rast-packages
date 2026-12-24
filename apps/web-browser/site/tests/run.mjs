// Bundle every *.test.ts here and run them with Node's test runner.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = dirname(fileURLToPath(import.meta.url));
const out = mkdtempSync(join(tmpdir(), "rast-browser-tests-"));
const tests = readdirSync(here).filter((name) => name.endsWith(".test.ts"));
await build({
  entryPoints: tests.map((name) => join(here, name)),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  outdir: out,
  outExtension: { ".js": ".mjs" },
  logLevel: "warning",
  define: { VERSION: '"test"', OPEN: "false" },
});
// The page layer uses a form of regular expression Node 22 knows by a flag.
const args = ["--js-regexp-modifiers", "--import", join(here, "layer.mjs"), "--test", join(out, "*.mjs")];
const { status } = spawnSync(process.execPath, args, { stdio: "inherit" });
rmSync(out, { recursive: true, force: true });
process.exit(status ?? 1);
