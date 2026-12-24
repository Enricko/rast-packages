// Build the pages of the browser's own addresses into site-build/ (the
// package's site/ folder):
//
//   index.html, sw.js        the page and its service worker
//   lib/                     what they load: ours, the page layer, libcurl
//
//   node scripts/build-site.mjs [out dir] [--open]
//
// `--open` leaves the page's insides open to tests: never for a package.
// Needs `npm ci --ignore-scripts` in site/. The build's number is a hash of
// everything that goes in, so the same files give the same build, and
// browsers load new ones at once.
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const site = resolve(dirname(fileURLToPath(import.meta.url)), "../site");
const args = process.argv.slice(2);
const open = args.includes("--open");
const out = resolve(args.find((one) => !one.startsWith("--")) ?? join(site, "../site-build"));
const { build } = createRequire(join(site, "package.json"))("esbuild");
const from = (path) => join(site, "node_modules", path);

const copied = {
  "lib/scramjet.js": from("@mercuryworkshop/scramjet/dist/scramjet.js"), // changed: see below
  "lib/scramjet.wasm": from("@mercuryworkshop/scramjet/dist/scramjet.wasm"),
  "lib/libcurl.wasm": from("libcurl.js/libcurl.wasm"),
};
const sources = [
  ...readdirSync(join(site, "src")).sort().map((name) => join(site, "src", name)),
  join(site, "index.html"),
  join(site, "package-lock.json"),
  fileURLToPath(import.meta.url),
  ...Object.values(copied),
];
const hash = createHash("sha256");
for (const path of sources) hash.update(readFileSync(path));
if (open) hash.update("open");
const version = hash.digest("hex").slice(0, 12);
const files = ["scramjet.js", "scramjet.wasm", "libcurl.wasm", "page.js", "inject.js", "worker.js"].map((name) => `lib/${name}`);

rmSync(out, { recursive: true, force: true });
mkdirSync(join(out, "lib"), { recursive: true });
const options = {
  bundle: true,
  target: "es2022",
  minify: true,
  legalComments: "none",
  logLevel: "warning",
  define: { VERSION: JSON.stringify(version), OPEN: String(open) },
};
await build({ ...options, format: "esm", entryPoints: [join(site, "src/page.ts")], outfile: join(out, "lib/page.js") });
await build({
  ...options,
  format: "iife",
  entryPoints: { "lib/inject": join(site, "src/inject.ts"), "lib/worker": join(site, "src/worker.ts"), sw: join(site, "src/sw.ts") },
  outdir: out,
});
for (const [name, path] of Object.entries(copied)) cpSync(path, join(out, name));

// One change of ours in the page layer: scripts in addresses
// (`javascript:…`). It knows one way to write them, reads `%22` as it
// stands where a browser takes it for a quote, and lets them run in every
// website's page that a link, a form or a frame names. Now each begins with
// the site that wrote it, and a page of another one refuses it
// (`$rast$from` in inject.ts).
const scripts = {
  before: `if(e=(0,o.Qf)(e),(0,o.Yl)(e,"javascript:"))return"javascript:"+(0,i.o)(e.slice(11),"(javascript: url)",t,r);`,
  after: `e=(0,o.Qf)(e);{let n=/^[\\0- ]*${[..."javascript"].join("[\\t\\n\\r]*")}[\\t\\n\\r]*:/i.exec(e);if(n){
let a=e.slice(n[0].length).replace(/[\\t\\n\\r]/g,"").replace(/(?:%[0-9a-f]{2})+/gi,e=>{try{return decodeURIComponent(e)}catch{return e}});
a="$rast$from("+JSON.stringify(r.origin.origin)+");"+(0,i.o)(a,"(javascript: url)",t,r);
return"javascript:"+a.replace(/[%\\t\\n\\r]/g,e=>"%"+e.charCodeAt(0).toString(16).padStart(2,"0"))}}`.replace(/\n/g, ""),
};
// Its source map is not part of the package.
const layer = join(out, "lib/scramjet.js");
const parts = readFileSync(layer, "utf8").replace(/\n?\/\/# sourceMappingURL=\S+\s*$/, "\n").split(scripts.before);
if (parts.length !== 2) throw new Error("the page layer is another one: look at how it treats javascript: addresses");
writeFileSync(layer, parts.join(scripts.after));
const page = readFileSync(join(site, "index.html"), "utf8").replaceAll("__VERSION__", version);
writeFileSync(join(out, "index.html"), page);

let total = 0;
for (const name of ["index.html", "sw.js", ...files]) {
  const { size } = statSync(join(out, name));
  total += size;
  console.log(`${name}  ${(size / 1024).toFixed(1)} KB`);
}
console.log(`build ${version}, ${(total / 1024 / 1024).toFixed(1)} MB`);
