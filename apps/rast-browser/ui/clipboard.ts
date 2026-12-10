// The clipboard (PROTOCOL.md, "Clipboard"): plain text both ways.
// Device → page: the paste shortcut lets the browser fire `paste` on the
// hidden text box; its text goes to the server, which owns X's clipboard
// with it and types Ctrl+V. Page → device: the page's copied text comes as
// `clipboard {text}`. It is written to the device's clipboard at once only
// right after the person's own click or key in this window (as a copy is);
// otherwise, or when the browser refuses or asks first, on the next click
// or key here. A text that waits too long is dropped.

/** RAST's socket takes at most 1 MiB from the window; a little stays free. */
export const CLIPBOARD_MESSAGE_MAX = 1024 * 1024 - 1024;

/** The paste message, or null when it would not fit the socket. */
export function pasteMessage(text: string): Record<string, unknown> | null {
  if (!text) return null;
  const message = { type: "clipboard", text, paste: true };
  return new TextEncoder().encode(JSON.stringify(message)).length <= CLIPBOARD_MESSAGE_MAX ? message : null;
}

export interface ClipboardWriter {
  /** Text the page copied. */
  write(text: string): void;
  /** A click or key in the window: a waiting text is written now. */
  gesture(): void;
}

/** How recent the person's click or key must be for a write at once. */
export const GESTURE_MS = 5000;
/** How long a text waits for the next click or key before it is dropped. */
export const WAIT_MS = 60_000;

/**
 * `recent` tells whether the person clicked or typed in this window within
 * `GESTURE_MS` (and the browser still counts it as a gesture).
 */
export function createClipboardWriter(
  writeText: ((text: string) => Promise<void>) | null,
  recent: () => boolean,
  now: () => number = () => performance.now(),
): ClipboardWriter {
  let waiting: string | null = null;
  let since = 0;
  const hold = (text: string) => {
    if (waiting !== text) since = now();
    waiting = text;
  };
  const tryWrite = (text: string) => {
    // Kept until written: a refusal, or a prompt that never settles, leaves
    // it for the next gesture.
    hold(text);
    if (!writeText) return;
    writeText(text).then(
      () => {
        if (waiting === text) waiting = null;
      },
      () => undefined,
    );
  };
  return {
    write(text) {
      waiting = null;
      if (recent()) tryWrite(text);
      else hold(text);
    },
    gesture() {
      if (waiting === null) return;
      if (now() - since > WAIT_MS) {
        waiting = null;
        return;
      }
      tryWrite(waiting);
    },
  };
}
