// Putting nodes in place without taking the ones that stay out of the page.

/**
 * Make `next` the children of `parent`. Unlike `replaceChildren`, the ones
 * that were there stay attached, which keeps scroll positions inside a
 * `<pre>`, a text selection and the focus while others come and go.
 */
export function reconcileChildren(parent: HTMLElement, next: readonly HTMLElement[]): void {
  const keep = new Set<Element>(next);
  for (let i = parent.children.length - 1; i >= 0; i -= 1) {
    const child = parent.children[i]!;
    if (!keep.has(child)) child.remove();
  }
  for (let i = 0; i < next.length; i += 1) {
    const want = next[i]!;
    const cur = parent.children[i] ?? null;
    if (cur !== want) parent.insertBefore(want, cur);
  }
}
