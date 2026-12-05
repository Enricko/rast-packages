// RAST Web's own module loader, for browsers whose page workers load no
// `blob:` address (Chrome 157 on a Mac refuses them in a worker of no
// origin): a page's modules run without one.
//
// acorn finds each module's top-level `import` and `export` statements;
// they come out of the code, which runs as a generator function made by
// `eval`. The generator's first step publishes the module's exports as
// getters on its namespace (importers see later changes, as with real
// modules; a `let` read too early throws, as it does there); its second
// step runs the module. The names a module imports are getters on a `with`
// object around the generator, so they stay live too, and the module's own
// code stays strict. Modules run deepest first; a module in a circle runs
// once, as in browsers.

import { parse } from "./vendor/acorn.mjs";
import { native } from "./shared.js";

/** `source(url)` → `{url, code}`; `resolve(specifier, base)` → address;
 *  `lex(code)` → es-module-lexer's imports (for `import()` and
 *  `import.meta`, which `__rastImport`/`__rastMeta` take over). */
export function ownModules({ source, resolve, lex }) {
  /** Records by address. */
  const records = new Map();

  function newRecord(url) {
    return {
      url,
      ns: Object.create(null, { [Symbol.toStringTag]: { value: "Module" } }),
      deps: [],
      bindings: [],
      forwards: [],
      stars: [],
      factory: null,
      gen: null,
      async: false,
      done: null,
      error: null,
      ready: null,
    };
  }

  function record(url) {
    let r = records.get(url);
    if (!r) {
      r = newRecord(url);
      records.set(url, r);
      r.ready = source(url).then(({ url: at, code }) => compile(r, code, at));
      r.ready.catch(() => {});
    }
    return r;
  }

  function compile(r, code, url) {
    if (code.startsWith("#!")) code = `//${code.slice(2)}`;
    let ast;
    try {
      ast = parse(code, { ecmaVersion: "latest", sourceType: "module" });
    } catch (error) {
      throw new SyntaxError(`${error.message} (${url})`);
    }
    const edits = [];
    const exported = [];
    const dep = (node) => {
      const d = record(resolve(String(node.value), url));
      r.deps.push(d);
      return d;
    };
    for (const node of ast.body) {
      if (node.type === "ImportDeclaration") {
        const d = dep(node.source);
        for (const s of node.specifiers) {
          if (s.type === "ImportDefaultSpecifier") r.bindings.push([s.local.name, d, "default"]);
          else if (s.type === "ImportNamespaceSpecifier") r.bindings.push([s.local.name, d, null]);
          else r.bindings.push([s.local.name, d, nameOf(s.imported)]);
        }
        edits.push([node.start, node.end, ""]);
      } else if (node.type === "ExportAllDeclaration") {
        const d = dep(node.source);
        if (node.exported) r.forwards.push([nameOf(node.exported), d, null]);
        else r.stars.push(d);
        edits.push([node.start, node.end, ""]);
      } else if (node.type === "ExportNamedDeclaration") {
        if (node.source) {
          const d = dep(node.source);
          for (const s of node.specifiers) r.forwards.push([nameOf(s.exported), d, nameOf(s.local)]);
          edits.push([node.start, node.end, ""]);
        } else if (node.declaration) {
          edits.push([node.start, node.declaration.start, ""]);
          for (const name of declaredNames(node.declaration)) exported.push([name, name]);
        } else {
          for (const s of node.specifiers) exported.push([nameOf(s.exported), s.local.name]);
          edits.push([node.start, node.end, ""]);
        }
      } else if (node.type === "ExportDefaultDeclaration") {
        const d = node.declaration;
        if (d.type === "FunctionDeclaration" || d.type === "ClassDeclaration") {
          edits.push([node.start, d.start, ""]);
          if (d.id) exported.push(["default", d.id.name]);
          else {
            // `export default function () {}` keeps its hoisting: it gets a name.
            const head = /^(?:async\s+function\s*\*?|function\s*\*?|class)/.exec(code.slice(d.start, d.start + 80));
            const at = d.start + (head ? head[0].length : 0);
            edits.push([at, at, " __rastDefault "]);
            exported.push(["default", "__rastDefault"]);
          }
        } else {
          edits.push([node.start, d.start, "const __rastDefault = ("]);
          edits.push([d.end, d.end, ");"]);
          exported.push(["default", "__rastDefault"]);
        }
      }
    }
    // `import()` and `import.meta` anywhere in the module.
    for (const item of lex(code)[0]) {
      if (item.d === -2) edits.push([item.s, item.e, `__rastMeta(${JSON.stringify(url)})`]);
      else if (item.d >= 0) edits.push([item.ss, item.d + 1, `__rastImport(${JSON.stringify(url)}, `]);
    }
    edits.sort((a, b) => b[0] - a[0] || b[1] - a[1]);
    let body = code;
    for (const [start, end, text] of edits) body = body.slice(0, start) + text + body.slice(end);
    r.async = awaitsAtTop(ast);
    const getters = exported.map(([name, local]) => `[${JSON.stringify(name)}]:()=>${local}`).join(",");
    // One line before the module's own first line: its line numbers hold.
    const text =
      `(function(__rastScope,__rastExports){with(__rastScope){return ${r.async ? "async " : ""}function*(){"use strict";__rastExports({${getters}});yield;` +
      `${body}\n}}})\n//# sourceURL=${url.replace(/[\s\n\r]/g, "")}`;
    r.factory = native.eval(text);
  }

  /** Loads `r` and everything it imports. */
  async function loaded(r, seen = new Set()) {
    if (seen.has(r)) return;
    seen.add(r);
    await r.ready;
    await Promise.all(r.deps.map((d) => loaded(d, seen)));
  }

  /** Publishes the exports of `r` and of what it imports, deepest first. */
  function instantiate(r, seen = new Set()) {
    if (r.gen || seen.has(r)) return;
    seen.add(r);
    for (const d of r.deps) instantiate(d, seen);
    const scope = Object.create(null);
    for (const [local, d, key] of r.bindings) {
      Object.defineProperty(scope, local, { get: key === null ? () => d.ns : () => d.ns[key], enumerable: true });
    }
    r.gen = r.factory(scope, (getters) => {
      for (const [name, get] of Object.entries(getters)) define(r.ns, name, get);
    }).call(undefined);
    // The first step: exports published (an async generator also runs it
    // before `next()` returns).
    void r.gen.next();
    for (const [name, d, key] of r.forwards) define(r.ns, name, key === null ? () => d.ns : () => d.ns[key]);
    for (const d of r.stars) {
      for (const name of Object.keys(d.ns)) if (name !== "default" && !(name in r.ns)) define(r.ns, name, () => d.ns[name]);
    }
  }

  function anyAsync(r, seen = new Set()) {
    if (seen.has(r)) return false;
    seen.add(r);
    return r.async || r.deps.some((d) => anyAsync(d, seen));
  }

  /** Runs `r` after what it imports. Modules without top-level `await` run
   *  in one go, as browsers run them. */
  function runSync(r) {
    if (r.done) {
      if (r.error) throw r.error;
      return;
    }
    r.done = true;
    try {
      for (const d of r.deps) runSync(d);
      r.gen.next();
    } catch (error) {
      r.error = error;
      throw error;
    }
  }

  function runAsync(r, stack) {
    if (r.done) return stack.has(r) || r.done === true ? (r.error ? Promise.reject(r.error) : Promise.resolve()) : r.done;
    stack.add(r);
    r.done = (async () => {
      for (const d of r.deps) await runAsync(d, stack);
      await r.gen.next();
    })();
    r.done.catch((error) => (r.error = error));
    return r.done;
  }

  async function run(r) {
    if (anyAsync(r)) await runAsync(r, new Set());
    else runSync(r);
    return r.ns;
  }

  async function prepare(r) {
    await loaded(r);
    instantiate(r);
    return r;
  }

  return {
    /** A module file, loaded with what it imports: ready to `run`. */
    load: (url) => prepare(record(url)),
    /** Inline module text (a `<script type="module">` in the page). */
    inline: (code, base) => {
      const r = newRecord(base);
      r.ready = Promise.resolve().then(() => compile(r, code, base));
      return prepare(r);
    },
    run,
    /** `import(url)`: the module's namespace once it ran. */
    namespace: async (url) => run(await prepare(record(url))),
  };
}

function define(ns, name, get) {
  Object.defineProperty(ns, name, { get, enumerable: true, configurable: true });
}

function nameOf(node) {
  return node.type === "Literal" ? String(node.value) : node.name;
}

function declaredNames(declaration) {
  if (declaration.type !== "VariableDeclaration") return declaration.id ? [declaration.id.name] : [];
  const out = [];
  const walk = (p) => {
    if (!p) return;
    if (p.type === "Identifier") out.push(p.name);
    else if (p.type === "ObjectPattern") for (const prop of p.properties) walk(prop.type === "RestElement" ? prop.argument : prop.value);
    else if (p.type === "ArrayPattern") for (const element of p.elements) walk(element);
    else if (p.type === "RestElement") walk(p.argument);
    else if (p.type === "AssignmentPattern") walk(p.left);
  };
  for (const d of declaration.declarations) walk(d.id);
  return out;
}

const FUNCTIONS = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"]);

/** Whether the module uses `await` outside its functions (top-level await). */
function awaitsAtTop(ast) {
  const stack = [...ast.body];
  while (stack.length) {
    const node = stack.pop();
    if (!node || typeof node.type !== "string" || FUNCTIONS.has(node.type)) continue;
    if (node.type === "AwaitExpression" || (node.type === "ForOfStatement" && node.await)) return true;
    for (const key in node) {
      if (key === "loc" || key === "range") continue;
      const value = node[key];
      if (Array.isArray(value)) for (const v of value) v && typeof v.type === "string" && stack.push(v);
      else if (value && typeof value.type === "string") stack.push(value);
    }
  }
  return false;
}
