// The pure parts of the picture and the input (PROTOCOL.md, "Video and
// input"): the frame header, the codec an access unit names, where the
// picture sits in the window, wheel deltas and the key mapping. No DOM here,
// so the tests run in Node.

/** The binary frame header: u8 type, u8 flags, u32 seq, f64 serverMs. */
export const FRAME_HEADER = 14;

export interface Frame {
  seq: number;
  key: boolean;
  serverMs: number;
  data: Uint8Array;
}

/** One binary message as a frame, or null when it is not an H.264 one. */
export function parseFrame(buffer: ArrayBuffer): Frame | null {
  if (buffer.byteLength <= FRAME_HEADER) return null;
  const view = new DataView(buffer);
  if (view.getUint8(0) !== 1) return null;
  return {
    key: (view.getUint8(1) & 1) === 1,
    seq: view.getUint32(2, false),
    serverMs: view.getFloat64(6, false),
    data: new Uint8Array(buffer, FRAME_HEADER),
  };
}

/** The NAL units of an Annex B access unit (start codes left out). */
export function nalUnits(data: Uint8Array): Uint8Array[] {
  const starts: Array<[number, number]> = [];
  for (let i = 0; i + 2 < data.length; i++) {
    if (data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 1) {
      starts.push([i, i + 3]);
      i += 2;
    }
  }
  return starts.map(([, begin], n) => {
    let end = starts[n + 1]?.[0] ?? data.length;
    // A four-byte start code's leading zero belongs to the next unit.
    while (end > begin && data[end - 1] === 0 && n + 1 < starts.length) end--;
    return data.subarray(begin, end);
  });
}

const hex2 = (n: number): string => n.toString(16).padStart(2, "0");

/** `avc1.PPCCLL` from the access unit's SPS, or null without one. */
export function codecFromAnnexB(data: Uint8Array): string | null {
  const sps = nalUnits(data).find((nal) => nal.length >= 4 && ((nal[0] ?? 0) & 0x1f) === 7);
  return sps ? `avc1.${hex2(sps[1] ?? 0)}${hex2(sps[2] ?? 0)}${hex2(sps[3] ?? 0)}` : null;
}

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Where a `screen` picture sits in a `box`: as large as fits, centred, its
 * shape kept. */
export function fitRect(box: { width: number; height: number }, screen: { width: number; height: number }): Rect {
  if (box.width <= 0 || box.height <= 0 || screen.width <= 0 || screen.height <= 0) return { x: 0, y: 0, width: 0, height: 0 };
  const scale = Math.min(box.width / screen.width, box.height / screen.height);
  const width = screen.width * scale;
  const height = screen.height * scale;
  return { x: (box.width - width) / 2, y: (box.height - height) / 2, width, height };
}

/** A point on the drawn picture (`drawn`, in client pixels) in the screen's
 * pixels, held to the screen. */
export function toScreen(client: { x: number; y: number }, drawn: Rect, screen: { width: number; height: number }): { x: number; y: number } {
  if (drawn.width <= 0 || drawn.height <= 0) return { x: 0, y: 0 };
  const clamp = (v: number, max: number) => Math.min(Math.max(Math.round(v), 0), Math.max(max - 1, 0));
  return {
    x: clamp(((client.x - drawn.x) * screen.width) / drawn.width, screen.width),
    y: clamp(((client.y - drawn.y) * screen.height) / drawn.height, screen.height),
  };
}

/** A wheel event's deltas in pixels (lines are 40 px, pages a screen). */
export function wheelPixels(e: { deltaX: number; deltaY: number; deltaMode: number }, pageHeight: number): { dx: number; dy: number } {
  const unit = e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? Math.max(pageHeight, 1) : 1;
  return { dx: e.deltaX * unit, dy: e.deltaY * unit };
}

export interface KeyLike {
  code: string;
  key: string;
  shiftKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  metaKey: boolean;
}

export type WindowCommand = "focusAddress" | "tab.new" | "tab.close" | "reload" | "back" | "forward";

/** What a key press does: key events to send in order, a command of the
 * window, or nothing (`events` empty and no command). `chord` means the
 * events already hold the release, so the key's own release is dropped. */
export interface KeyAction {
  events: Array<{ code: string; down: boolean }>;
  command?: WindowCommand;
  chord: boolean;
}

const MODIFIERS = new Set(["ShiftLeft", "ShiftRight", "ControlLeft", "ControlRight", "AltLeft", "AltRight"]);
const META = new Set(["MetaLeft", "MetaRight", "OSLeft", "OSRight"]);

/** A tap of `code` with `with` held around it. */
function chord(code: string, ...held: string[]): KeyAction {
  return {
    events: [...held.map((c) => ({ code: c, down: true })), { code, down: true }, { code, down: false }, ...held.slice().reverse().map((c) => ({ code: c, down: false }))],
    chord: true,
  };
}

const nothing = (): KeyAction => ({ events: [], chord: false });

/** Neither the press nor the release reaches the server. */
const swallowed = (): KeyAction => ({ events: [], chord: true });

/** The keys that open developer tools: F12, Ctrl+Shift+I/J/C, and on a Mac
 * Cmd+Option+I/J/C or Cmd+Shift+C. They stay closed in the session. */
function devtoolsKey(e: KeyLike, mac: boolean): boolean {
  if (e.code === "F12") return true;
  if (e.code !== "KeyI" && e.code !== "KeyJ" && e.code !== "KeyC") return false;
  const ctrlShift = e.ctrlKey && e.shiftKey;
  const macTools = mac && e.metaKey && (e.altKey || e.shiftKey);
  return ctrlShift || macTools;
}

/**
 * A key going down. On a Mac, Cmd shortcuts become the Ctrl ones Chrome on
 * Linux knows, and a few act on the window itself (BROWSER-DESIGN.md
 * §18.9). `altHeld` says whether an Alt key is down on the server, for
 * Option+arrow (word moves), which needs it let go around the chord.
 */
export function keyDown(e: KeyLike, mac: boolean, altHeld: boolean): KeyAction {
  if (META.has(e.code)) return nothing();
  if (MODIFIERS.has(e.code)) return { events: [{ code: e.code, down: true }], chord: false };
  // A new window would sit outside the window's tabs: a new tab instead,
  // and no private window.
  if (e.code === "KeyN" && (e.ctrlKey || (mac && e.metaKey))) return e.shiftKey ? nothing() : { ...nothing(), command: "tab.new" };
  if (devtoolsKey(e, mac)) return swallowed();
  if (mac && e.metaKey) {
    switch (e.code) {
      case "KeyL":
        return { ...nothing(), command: "focusAddress" };
      case "KeyT":
        return { ...nothing(), command: "tab.new" };
      case "KeyW":
        return { ...nothing(), command: "tab.close" };
      case "KeyR":
        return { ...nothing(), command: "reload" };
      case "BracketLeft":
        return { ...nothing(), command: "back" };
      case "BracketRight":
        return { ...nothing(), command: "forward" };
      case "ArrowLeft":
        return chord("Home");
      case "ArrowRight":
        return chord("End");
      case "ArrowUp":
        return chord("Home", "ControlLeft");
      case "ArrowDown":
        return chord("End", "ControlLeft");
      case "Backspace": {
        // Delete to the line's start: select to Home, then delete.
        const select = e.shiftKey ? chord("Home") : chord("Home", "ShiftLeft");
        return { events: [...select.events, { code: "Backspace", down: true }, { code: "Backspace", down: false }], chord: true };
      }
      default:
        return chord(e.code, "ControlLeft");
    }
  }
  if (mac && e.altKey && !e.ctrlKey && (e.code === "ArrowLeft" || e.code === "ArrowRight" || e.code === "Backspace" || e.code === "Delete")) {
    const word = chord(e.code, "ControlLeft");
    if (!altHeld) return word;
    return { events: [{ code: "AltLeft", down: false }, ...word.events, { code: "AltLeft", down: true }], chord: true };
  }
  return { events: [{ code: e.code, down: true }], chord: false };
}

/** The paste shortcut (Cmd+V on a Mac, Ctrl+V or Shift+Insert elsewhere):
 * the browser's own `paste` event brings the device's text. */
export function isPaste(e: KeyLike, mac: boolean): boolean {
  if (e.altKey) return false;
  if (e.code === "KeyV") return mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
  return !mac && e.code === "Insert" && e.shiftKey && !e.ctrlKey && !e.metaKey;
}

/** A key going up: its release, unless it was a Meta key or a chord. */
export function keyUp(code: string, chorded: boolean): Array<{ code: string; down: boolean }> {
  if (META.has(code) || chorded) return [];
  return [{ code, down: false }];
}

/** The buttons the server takes: 0 left, 1 middle, 2 right, 3 back, 4 forward. */
export function serverButton(button: number): number | null {
  return Number.isInteger(button) && button >= 0 && button <= 4 ? button : null;
}

/** A Mac by the platform the browser reports. */
export function isMac(platform: string): boolean {
  return /mac|iphone|ipad|ipod/i.test(platform);
}

/** Straight-alpha RGBA bytes from base64, or null when the size is wrong. */
export function cursorPixels(rgba: string, width: number, height: number): Uint8ClampedArray<ArrayBuffer> | null {
  if (!(width >= 1 && width <= 128 && height >= 1 && height <= 128)) return null;
  let bytes: Uint8Array;
  try {
    const text = atob(rgba);
    bytes = new Uint8Array(text.length);
    for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i);
  } catch {
    return null;
  }
  if (bytes.length !== width * height * 4) return null;
  const pixels = new Uint8ClampedArray(bytes.length);
  pixels.set(bytes);
  return pixels;
}
