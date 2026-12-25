// What the page layer leaves out of a website's looks: styles that scripts
// write as text or into a rule, sets of pictures, and a few addresses that
// scripts give an element. (What it reads and gets wrong,
// scripts/build-site.mjs puts right.)

import { rewriteCss, unrewriteCss, type ScramjetClient } from "@mercuryworkshop/scramjet";

type AnyWindow = Window & typeof globalThis;
type Known = Record<string, { prototype: object } | undefined>;

/** Only styles with addresses in them are read. */
const NAMES = /url\(|image-set\(|@import/i;
const STYLE = /^style$/i;

export function completeLooks(client: ScramjetClient, own: AnyWindow): void {
  const { context } = client;
  const known = own as unknown as Known;
  /** A website's style with addresses of ours, and the other way. */
  const ours = (css: string): string => (NAMES.test(css) ? rewriteCss(css, context, client.meta) : css);
  const theirs = (css: string): string => (css.includes(context.prefix.pathname) ? unrewriteCss(css, context) : css);

  /** Put another accessor in place of a prototype's. */
  const accessor = (
    name: string,
    property: string,
    change: (before: Required<Pick<PropertyDescriptor, "get" | "set">>) => Pick<PropertyDescriptor, "get" | "set">,
  ): void => {
    const prototype = known[name]?.prototype;
    const before = prototype && Object.getOwnPropertyDescriptor(prototype, property);
    if (!before?.get) return;
    const { get, set = () => {} } = before;
    Object.defineProperty(prototype, property, { ...before, ...change({ get, set }) });
  };
  /** Look at a method's arguments first. */
  const method = (name: string, called: string, change: (self: unknown, args: unknown[]) => unknown[]): void => {
    const prototype = known[name]?.prototype as Record<string, unknown> | undefined;
    const before = prototype?.[called];
    if (typeof before !== "function") return;
    prototype![called] = new Proxy(before, { apply: (target, self, args) => Reflect.apply(target, self, change(self, args)) as unknown });
  };

  // ---------------------------------------------------- texts in <style>
  const text = Object.getOwnPropertyDescriptor(own.CharacterData.prototype, "data")!;
  const inStyle = (node: Node): boolean => STYLE.test(node.parentNode?.nodeName ?? "");
  const written = (what: unknown): unknown => {
    if (typeof what === "string") return ours(what);
    const { nodeType, childNodes } = (what ?? {}) as Partial<Node>;
    if (nodeType === 3 || nodeType === 4) {
      const before = text.get!.call(what) as string;
      const after = ours(before);
      if (after !== before) text.set!.call(what, after);
    } else if (nodeType === 11) {
      for (const one of childNodes!) written(one);
    }
    return what;
  };
  const into = (self: unknown, args: unknown[]): unknown[] =>
    STYLE.test((self as Partial<Node> | null)?.nodeName ?? "") ? args.map(written) : args;
  for (const called of ["appendChild", "insertBefore", "replaceChild"]) method("Node", called, into);
  for (const called of ["append", "prepend", "replaceChildren"]) method("Element", called, into);
  for (const [name, property] of [["CharacterData", "data"], ["Node", "nodeValue"]] as const) {
    accessor(name, property, ({ get, set }) => ({
      get(this: Node) {
        const value = get.call(this) as string | null;
        return value !== null && this.nodeType === 3 && inStyle(this) ? theirs(value) : value;
      },
      set(this: Node, value: unknown) {
        set.call(this, value !== null && this.nodeType === 3 && inStyle(this) ? ours(String(value)) : value);
      },
    }));
  }

  // ---------------------------------------------- the style of a rule
  const rules = new WeakMap<object, CSSStyleDeclaration>();
  const styleOf = (style: CSSStyleDeclaration): CSSStyleDeclaration => {
    const made = rules.get(style);
    if (made) return made;
    const proxy: CSSStyleDeclaration = new Proxy(style, {
      get(target, key) {
        const value = Reflect.get(target, key, target) as unknown;
        if (typeof value === "string") return theirs(value);
        if (typeof value !== "function") return value;
        return new Proxy(value, { apply: (called, self, args) => Reflect.apply(called, self === proxy ? target : self, args) as unknown });
      },
      set: (target, key, value) => Reflect.set(target, key, typeof value === "string" ? ours(value) : value, target),
    });
    rules.set(style, proxy);
    return proxy;
  };
  for (const name of ["CSSStyleRule", "CSSPageRule", "CSSKeyframeRule", "CSSFontFaceRule", "CSSNestedDeclarations"]) {
    accessor(name, "style", ({ get, set }) => ({
      get(this: unknown) {
        return styleOf(get.call(this) as CSSStyleDeclaration);
      },
      set,
    }));
  }
  for (const called of ["set", "append"]) {
    method("StylePropertyMap", called, (_, [property, ...values]) => [property, ...values.map((one) => (typeof one === "string" ? ours(one) : one))]);
  }
  accessor("StyleSheet", "href", ({ get }) => ({
    get(this: unknown) {
      const href = get.call(this) as string | null;
      return href?.startsWith(context.prefix.href) ? client.unrewriteUrl(href) : href;
    },
  }));

  // ------------------------------------------------------- animations
  const frames = (value: unknown): unknown => {
    if (typeof value === "string") return ours(value);
    if (Array.isArray(value)) return value.map(frames);
    if (value === null || typeof value !== "object") return value;
    return Object.fromEntries(Object.entries(value).map(([name, one]) => [name, frames(one)]));
  };
  // (They are read once more only where a picture is in them.)
  const moving = (value: unknown): unknown => {
    try {
      return NAMES.test(JSON.stringify(value) ?? "") ? frames(value) : value;
    } catch {
      return value;
    }
  };
  method("Element", "animate", (_, [keyframes, ...rest]) => [moving(keyframes), ...rest]);
  method("KeyframeEffect", "setKeyframes", (_, [keyframes]) => [moving(keyframes)]);

  // ------------------------------ addresses that scripts give elements
  for (const [name, property] of [
    ["HTMLImageElement", "srcset"],
    ["HTMLSourceElement", "srcset"],
    ["HTMLLinkElement", "imageSrcset"],
  ] as const) {
    accessor(name, property, ({ get }) => ({
      get(this: Element) {
        get.call(this);
        return this.getAttribute(property) ?? "";
      },
      set(this: Element, value: unknown) {
        this.setAttribute(property, String(value));
      },
    }));
  }
  for (const [name, property] of [
    ["HTMLInputElement", "src"],
    ["HTMLTrackElement", "src"],
    ["HTMLVideoElement", "poster"],
    ["HTMLAreaElement", "href"],
  ] as const) {
    accessor(name, property, ({ get }) => ({
      get(this: unknown) {
        const address = get.call(this) as string;
        return address.startsWith(context.prefix.href) ? client.unrewriteUrl(address) : address;
      },
      set(this: Element, value: unknown) {
        this.setAttribute(property, String(value));
      },
    }));
  }
}
