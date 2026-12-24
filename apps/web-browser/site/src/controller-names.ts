// Names that pages and the controller agree on (kept apart, so a page's
// script does not carry the controller along).

/** Finds a tab from a page in it: set on the tab's frame. */
export const TAB = Symbol.for("rast browser tab");
/** `XMLHttpRequest` says with this header whether it sends cookies along. */
export const XHR = "x-rast-xhr";
/** Marks an answer the page may not read, so that it looks as in any browser. */
export const BLIND = "x-rast-blind";
