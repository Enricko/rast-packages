// RAST Web's own module loader (ui/page/ownmodules.js): modules keep their
// meaning (live bindings, circles, re-exports, defaults, top-level await)
// where a browser loads no `blob:` script in a page's worker.
import { test } from "node:test";
import assert from "node:assert/strict";

// The page runtime's shared.js reads the worker's globals as it loads.
globalThis.self = globalThis;
globalThis.postMessage ??= () => {};
globalThis.addEventListener ??= () => {};
globalThis.importScripts ??= () => {};

const { ownModules } = await import("../ui/page/ownmodules.js");
const { parse: lex } = await import("../ui/page/vendor/es-module-lexer.js");

function loaderFor(files) {
  const order = [];
  globalThis.__order = order;
  const loader = ownModules({
    source: async (url) => {
      if (!(url in files)) throw new TypeError(`Failed to fetch dynamically imported module: ${url}`);
      return { url, code: files[url] };
    },
    resolve: (specifier, base) => new URL(specifier, base).href,
    lex,
  });
  globalThis.__rastMeta = (url) => ({ url });
  globalThis.__rastImport = (base, specifier) => loader.namespace(new URL(specifier, base).href);
  return { loader, order };
}

const at = (name) => `https://site.test/${name}`;

test("imports stay live and modules run deepest first", async () => {
  const { loader } = loaderFor({
    [at("count.js")]: `__order.push("count"); export let n = 1; export function inc() { n++; }`,
    [at("main.js")]: `import { n, inc } from "./count.js"; __order.push("main"); inc(); export const seen = n; export const strict = (function () { return this; })() === undefined;`,
  });
  const ns = await loader.namespace(at("main.js"));
  assert.equal(ns.seen, 2);
  assert.equal(ns.strict, true);
  assert.deepEqual(globalThis.__order, ["count", "main"]);
  assert.equal(Object.prototype.toString.call(ns), "[object Module]");
});

test("modules in a circle see each other's functions", async () => {
  const { loader } = loaderFor({
    [at("a.js")]: `import { b } from "./b.js"; export function a() { return "a"; } export const both = b();`,
    [at("b.js")]: `import { a } from "./a.js"; export function b() { return "b" + a(); }`,
  });
  const ns = await loader.namespace(at("a.js"));
  assert.equal(ns.both, "ba");
});

test("re-exports, namespaces and defaults", async () => {
  const { loader } = loaderFor({
    [at("lib.js")]: `export const x = 1; export function f() { return 2; } export default "lib";`,
    [at("hub.js")]: `export * from "./lib.js"; export { f as g } from "./lib.js"; export * as all from "./lib.js"; export { default as libName } from "./lib.js";`,
    [at("fn.js")]: `export default function () { return 5; }`,
    [at("cls.js")]: `export default class { hi() { return "hi"; } }`,
    [at("expr.js")]: `export default 1 + 2;`,
    [at("main.js")]: `import * as hub from "./hub.js"; import five, * as fnNs from "./fn.js"; import Cls from "./cls.js"; import three from "./expr.js";
      export const got = [hub.x, hub.g(), hub.all.f(), hub.libName, "default" in hub, five(), new Cls().hi(), three, typeof fnNs.default];
      const { x: renamed, ...rest } = { x: 7, y: 8 }; export { renamed, rest as others };`,
  });
  const ns = await loader.namespace(at("main.js"));
  assert.deepEqual(ns.got, [1, 2, 2, "lib", false, 5, "hi", 3, "function"]);
  assert.equal(ns.renamed, 7);
  assert.deepEqual(ns.others, { y: 8 });
});

test("top-level await, import.meta and import()", async () => {
  const { loader } = loaderFor({
    [at("slow.js")]: `export const v = await Promise.resolve(9);`,
    [at("lazy.js")]: `export const lazy = "lazy";`,
    [at("main.js")]: `import { v } from "./slow.js"; export const seen = v; export const where = import.meta.url; export const later = (await import("./lazy.js")).lazy;`,
  });
  const ns = await loader.namespace(at("main.js"));
  assert.equal(ns.seen, 9);
  assert.equal(ns.where, at("main.js"));
  assert.equal(ns.later, "lazy");
});

test("an error in a module fails what imports it", async () => {
  const { loader } = loaderFor({
    [at("bad.js")]: `throw new RangeError("bad module");`,
    [at("main.js")]: `import "./bad.js"; export const ran = true;`,
  });
  await assert.rejects(loader.namespace(at("main.js")), /bad module/);
  await assert.rejects(loader.namespace(at("missing.js")), /Failed to fetch/);
  await assert.rejects(loader.inline(`import { nope } from "./x.js"; export const =`, at("page.html")), SyntaxError);
});

test("inline modules run once their imports have", async () => {
  const { loader } = loaderFor({ [at("dep.js")]: `__order.push("dep"); export const d = "d";` });
  const r = await loader.inline(`import { d } from "./dep.js"; __order.push("inline:" + d);`, at("page.html"));
  await loader.run(r);
  assert.deepEqual(globalThis.__order, ["dep", "inline:d"]);
});
