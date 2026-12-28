// Replies that are still being written: the page adds what came since, and must
// show exactly what drawing the whole text again would.
import assert from "node:assert/strict";
import { test } from "node:test";

import { growMarkdown, renderMarkdown } from "../src/apps/agent/markdown";

/** As much of a page as the renderer uses. */
class Node {
  parent: El | null = null;
  remove(): void {
    if (this.parent) this.parent.childNodes = this.parent.childNodes.filter((node) => node !== this);
    this.parent = null;
  }
}
class Text extends Node {
  constructor(public data: string) {
    super();
  }
  appendData(more: string): void {
    this.data += more;
  }
}
class El extends Node {
  childNodes: Node[] = [];
  dataset: Record<string, string> = {};
  style: Record<string, string> = {};
  attributes: Record<string, string> = {};
  [key: string]: unknown;
  constructor(public tag: string) {
    super();
  }
  className = "";
  classList = { add: (name: string) => void (this.className = `${this.className} ${name}`.trim()) };
  get firstChild(): Node | null {
    return this.childNodes[0] ?? null;
  }
  set textContent(text: string) {
    this.childNodes = [];
    if (text) this.appendChild(new Text(text));
  }
  appendChild(node: Node): void {
    node.remove();
    node.parent = this;
    this.childNodes.push(node);
  }
  append(...nodes: Node[]): void {
    for (const node of nodes) this.appendChild(node);
  }
  replaceChildren(...nodes: Node[]): void {
    this.childNodes = [];
    this.append(...nodes);
  }
  setAttribute(name: string, value: string): void {
    this.attributes[name] = value;
  }
  addEventListener(): void {}
  /** A class, a tag, or one inside the other. */
  querySelector(selector: string): El | null {
    const [first, ...rest] = selector.split(" ");
    for (const node of this.childNodes) {
      if (!(node instanceof El)) continue;
      const hit = first!.startsWith(".") ? node.className.split(" ").includes(first!.slice(1)) : node.tag === first;
      const found = hit ? (rest.length ? node.querySelector(rest.join(" ")) : node) : node.querySelector(selector);
      if (found) return found;
    }
    return null;
  }
}

/** What a person would see and click, as text. */
function shown(node: Node): string {
  if (node instanceof Text) return JSON.stringify(node.data);
  const el = node as El;
  const extra = JSON.stringify([el.className, el.dataset, el.style, el.attributes, el.href ?? "", el.title ?? "", el.start ?? ""]);
  return `<${el.tag} ${extra}>${el.childNodes.map(shown).join("")}</${el.tag}>`;
}

const SAMPLE = `# A plan

First **bold** and *soft* words, \`code\`, a [link](https://example.com/a) and /reports/q3.pdf here.
Same paragraph, next line.

- one
- two with \`path/to\`
  - inside
- [x] done

1. first
2. second

\`\`\`ts
const a = 1;

const b = 2;
\`\`\`

> a quote
> goes on

| Name | Size |
| :--- | ---: |
| a    | 1    |
| b    | 2    |

---

~~~
no language
two lines

  three
~~~

The end, with \`\`\` inside.`;

function onAPage(run: (make: () => HTMLElement) => void): void {
  const globals = globalThis as unknown as { document?: unknown };
  const kept = globals.document;
  globals.document = { createElement: (tag: string) => new El(tag), createTextNode: (text: string) => new Text(text) };
  try {
    run(() => new El("div") as unknown as HTMLElement);
  } finally {
    globals.document = kept;
  }
}

test("text that grows shows what drawing it whole shows, at every letter", () => {
  onAPage((make) => {
    const options = { onCopy: () => {} };
    // One letter at a time, and in pieces as a model sends them.
    for (const step of [1, 7, 60]) {
      const growing = make();
      for (let end = 0; end < SAMPLE.length + step; end += step) {
        const text = SAMPLE.slice(0, end);
        growMarkdown(growing, text, options);
        const whole = make();
        renderMarkdown(whole, text, options);
        assert.equal(shown(growing as unknown as Node), shown(whole as unknown as Node), `after ${JSON.stringify(text.slice(-30))}`);
      }
    }
  });
});

test("what is above the last words keeps its elements", () => {
  onAPage((make) => {
    const growing = make() as HTMLElement & { childNodes: unknown };
    const nodes = (): unknown[] => [...(growing.childNodes as unknown as unknown[])];
    growMarkdown(growing, "One.\n\n```\na\nb\n```\n\nThr");
    const before = nodes();
    growMarkdown(growing, "One.\n\n```\na\nb\n```\n\nThree.\n\nFour");
    const after = nodes();
    assert.equal(after.length, 4);
    assert.ok(after[0] === before[0] && after[1] === before[1]);
    // A code block that is being written is the same element from its second line on.
    growMarkdown(growing, "One.\n\n```\na\nb\n");
    const code = nodes()[1];
    growMarkdown(growing, "One.\n\n```\na\nb\nc\nd");
    assert.ok(nodes()[1] === code);
    assert.match(shown(code as Node), /"a\\nb\\nc\\nd"/);
    assert.match(shown(code as Node), /4 lines/);
  });
});

test("another text in the same place is drawn as that text", () => {
  onAPage((make) => {
    const target = make();
    for (const text of ["# One\n\ntwo", "```\na\nb", "```js\na\nb\nc", "```js\nx\ny\nz", "", "# One"]) {
      growMarkdown(target, text);
      const whole = make();
      renderMarkdown(whole, text);
      assert.equal(shown(target as unknown as Node), shown(whole as unknown as Node), text);
    }
  });
});
