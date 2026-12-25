// What a browser saves instead of showing it, and under which name. The
// addresses here are ours, so every saved file is told its name.

/** Texts that browsers hand over as files. */
const FILES = /csv|comma-separated|tab-separated|tsv|calendar|vcard|vcf|rtf|directory|ldif|qif|ofx/;

/** Whether a browser shows this type of answer in a page. (An answer without a type is looked into by the browser itself.) */
export function isShown(type: string): boolean {
  if (type === "") return true;
  if (type.startsWith("text/")) return !FILES.test(type);
  return /^(image|audio|video|font)\/|^application\/(json|ld\+json|javascript|x-javascript|ecmascript|xml|xhtml\+xml|[\w.-]+\+(json|xml))$/.test(type);
}

export function isAttached(disposition: string | null): boolean {
  return /^\s*attachment\s*(;|$)/i.test(disposition ?? "");
}

/** `Content-Disposition` for something to save: the name its site gave it, or else this one. */
export function attachment(disposition: string | null, name: string): string {
  if (/;\s*filename\*?\s*=/i.test(disposition ?? "")) return disposition!.replace(/^[^;]*/, "attachment");
  const plain = encodeURIComponent(name).replace(/['()*]/g, (one) => `%${one.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename*=UTF-8''${plain}`;
}

/** What to call a file that has no name but its address. */
export function fileName(url: URL): string {
  if (url.protocol === "data:") return "download";
  const last = url.pathname.split("/").filter(Boolean).pop();
  if (!last) return url.hostname || "download";
  try {
    return decodeURIComponent(last);
  } catch {
    return last;
  }
}
