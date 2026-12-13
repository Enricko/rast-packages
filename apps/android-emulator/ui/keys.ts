// What the person's keyboard and wheel mean on the phone.

/** Browser keys → the phone's (names the phone program knows). */
const KEYS: Record<string, string> = {
  Enter: "enter",
  Backspace: "backspace",
  Delete: "delete",
  Tab: "tab",
  Escape: "back",
  ArrowLeft: "left",
  ArrowRight: "right",
  ArrowUp: "up",
  ArrowDown: "down",
  PageUp: "pageup",
  PageDown: "pagedown",
  Home: "movehome",
  End: "end",
};

/** The keys RAST AI may name (`ui.key`), beyond the browser's names. */
const NAMED: Record<string, string> = {
  back: "back",
  home: "home",
  recents: "recents",
  power: "power",
  volumeup: "volumeup",
  volumedown: "volumedown",
  menu: "menu",
  space: "space",
  left: "left",
  right: "right",
  up: "up",
  down: "down",
  return: "enter",
  esc: "back",
};

export type Typed = { key: string } | { text: string } | null;

/** A key press in the window: a key of the phone, a letter, or nothing of the phone's. */
export function typed(event: { key: string; ctrlKey?: boolean; metaKey?: boolean; altKey?: boolean; isComposing?: boolean }): Typed {
  if (event.isComposing || event.ctrlKey || event.metaKey) return null;
  const key = KEYS[event.key];
  if (key) return event.altKey ? null : { key };
  return [...event.key].length === 1 ? { text: event.key } : null;
}

/** `ui.key`'s key on the phone, or null for one it has not. */
export function phoneKey(name: string): string | null {
  for (const [browser, key] of Object.entries(KEYS)) {
    if (browser !== "Home" && browser.toLowerCase() === name.toLowerCase()) return key;
  }
  return NAMED[name.toLowerCase()] ?? null;
}

/** Where a point of the shown picture is on the phone. */
export function phonePoint(
  at: { clientX: number; clientY: number },
  box: { left: number; top: number; width: number; height: number },
  phone: { width: number; height: number },
): { x: number; y: number } {
  const scale = (value: number, size: number, full: number) => Math.min(Math.max(Math.round((value / Math.max(size, 1)) * full), 0), full - 1);
  return {
    x: scale(at.clientX - box.left, box.width, phone.width),
    y: scale(at.clientY - box.top, box.height, phone.height),
  };
}

/** The codec a key frame's parameter set names (`avc1.64001f`), or null. */
export function codecOf(unit: Uint8Array): string | null {
  for (let i = 0; i + 6 < unit.length; i += 1) {
    if (unit[i] === 0 && unit[i + 1] === 0 && unit[i + 2] === 1 && ((unit[i + 3] ?? 0) & 31) === 7) {
      return `avc1.${[unit[i + 4], unit[i + 5], unit[i + 6]].map((b) => (b ?? 0).toString(16).padStart(2, "0")).join("")}`;
    }
  }
  return null;
}

/** What the toolbar does, also from the keyboard. */
export type Action =
  | "power"
  | "volumeup"
  | "volumedown"
  | "rotateLeft"
  | "rotateRight"
  | "screenshot"
  | "back"
  | "home"
  | "overview"
  | "menu"
  | "zoomIn"
  | "zoomOut"
  | "fit"
  | "controls";

/**
 * Android Studio's emulator shortcuts (Ctrl, or ⌘ on a Mac): Ctrl+P power,
 * Ctrl+= and Ctrl+- volume, Ctrl+← and Ctrl+→ rotate, Ctrl+S screenshot,
 * Ctrl+H home, Ctrl+Backspace back, Ctrl+O overview, Ctrl+M menu, Ctrl+Shift+A
 * extended controls; RAST adds Ctrl+Shift+= / - / 0 to zoom. Copy, paste and
 * the like stay the browser's.
 */
export function shortcut(event: { key: string; ctrlKey?: boolean; metaKey?: boolean; altKey?: boolean; shiftKey?: boolean }): Action | null {
  if (!(event.ctrlKey || event.metaKey) || event.altKey) return null;
  const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
  if (event.shiftKey) {
    if (key === "a") return "controls";
    if (key === "=" || key === "+") return "zoomIn";
    if (key === "-" || key === "_") return "zoomOut";
    if (key === "0" || key === ")") return "fit";
    return null;
  }
  const actions: Record<string, Action> = {
    p: "power",
    "=": "volumeup",
    "+": "volumeup",
    "-": "volumedown",
    ArrowLeft: "rotateLeft",
    ArrowRight: "rotateRight",
    s: "screenshot",
    h: "home",
    Backspace: "back",
    o: "overview",
    m: "menu",
  };
  return actions[key] ?? null;
}

/** The shortcut as a tooltip shows it. */
export function shortcutLabel(action: Action, mac: boolean): string {
  const mod = mac ? "⌘" : "Ctrl+";
  const keys: Partial<Record<Action, string>> = {
    power: "P",
    volumeup: "=",
    volumedown: "-",
    rotateLeft: "←",
    rotateRight: "→",
    screenshot: "S",
    home: "H",
    back: "Backspace",
    overview: "O",
    menu: "M",
    controls: mac ? "⇧A" : "Shift+A",
    zoomIn: mac ? "⇧=" : "Shift+=",
    zoomOut: mac ? "⇧-" : "Shift+-",
    fit: mac ? "⇧0" : "Shift+0",
  };
  const key = keys[action];
  return key ? `${mod}${key}` : "";
}
