// The browser's picture in the window and the person's input to it
// (PROTOCOL.md, "Video and input"): H.264 frames decoded with WebCodecs and
// drawn on a canvas, and the pointer, wheel and keys sent back as the
// screen's pixels and key codes.

import { h } from "../../core/dom";
import { codecFromAnnexB, cursorPixels, fitRect, isMac, isPaste, keyDown, keyUp, parseFrame, serverButton, toScreen, wheelPixels, type WindowCommand } from "./video";

type Send = (message: Record<string, unknown>) => void;

export interface CursorMessage {
  serial: number;
  width?: number;
  height?: number;
  xhot?: number;
  yhot?: number;
  rgba?: string;
}

export interface Picture {
  /** The canvas and the hidden text box that takes the keys. */
  element: HTMLElement;
  /** R's picture and sound, under the canvas (which keeps the input). */
  video: HTMLVideoElement;
  /** Shows R's video instead of the canvas's frames. */
  useVideo(on: boolean): void;
  /** A binary message from the server. */
  frame(buffer: ArrayBuffer): void;
  cursor(message: CursorMessage): void;
  /** The screen's size from `ready`. */
  setScreen(width: number, height: number): void;
  /** Whether a frame has been drawn since the last reset. */
  readonly drawn: boolean;
  /** Forgets the picture (a new session, or another window has it). */
  reset(): void;
  focus(): void;
  destroy(): void;
}

/** Whether this browser can decode the video. */
export function canDecode(): boolean {
  return typeof VideoDecoder === "function" && typeof EncodedVideoChunk === "function";
}

export function createPicture(send: Send, opts: { onDrawn: () => void; onCommand: (command: WindowCommand) => void; onPaste: (text: string) => void }): Picture {
  const canvas = h("canvas", { class: "rbr-canvas", tabIndex: -1 }) as HTMLCanvasElement;
  canvas.width = 1;
  canvas.height = 1;
  // Keys arrive in a text box so that input methods (accents, Chinese,
  // Japanese, emoji) can compose text; the box is empty between keys.
  const keys = h("textarea", { class: "rbr-keys", ariaLabel: "Browser page", spellcheck: false, autocomplete: "off" }) as HTMLTextAreaElement;
  keys.setAttribute("autocapitalize", "off");
  keys.setAttribute("autocorrect", "off");
  const video = h("video", { class: "rbr-video" }) as HTMLVideoElement;
  video.autoplay = true;
  video.playsInline = true;
  video.disablePictureInPicture = true;
  const element = h("div", { class: "rbr-screen" }, video, canvas, keys);
  const draw = canvas.getContext("2d", { alpha: false, desynchronized: true }) as CanvasRenderingContext2D | null;
  const mac = isMac(navigator.platform || navigator.userAgent);

  let screen = { width: 0, height: 0 };
  let decoder: VideoDecoder | null = null;
  let codec = "";
  /** Delta frames wait for a key frame after a start or a decoding error. */
  let needKey = true;
  let drawn = false;
  let destroyed = false;
  const cursors = new Map<number, string>();

  // ------------------------------------------------------------ video
  function closeDecoder(): void {
    if (decoder && decoder.state !== "closed") {
      try {
        decoder.close();
      } catch {
        /* closed already */
      }
    }
    decoder = null;
    codec = "";
  }

  /** When this window last asked for a key frame. */
  let askedKey = 0;
  function askKey(): void {
    const now = performance.now();
    if (now - askedKey < 600) return;
    askedKey = now;
    send({ type: "keyframe" });
  }

  function startOver(): void {
    closeDecoder();
    needKey = true;
    askKey();
  }

  function openDecoder(wanted: string): boolean {
    closeDecoder();
    const d = new VideoDecoder({
      output: (frame) => {
        const seq = frame.timestamp;
        if (!destroyed && draw) {
          if (canvas.width !== frame.displayWidth || canvas.height !== frame.displayHeight) {
            canvas.width = frame.displayWidth;
            canvas.height = frame.displayHeight;
          }
          draw.drawImage(frame, 0, 0);
          if (!drawn) {
            drawn = true;
            opts.onDrawn();
          }
        }
        frame.close();
        send({ type: "ack", seq });
      },
      error: () => {
        if (decoder === d && !destroyed) startOver();
      },
    });
    try {
      d.configure({ codec: wanted, optimizeForLatency: true, hardwareAcceleration: "no-preference" });
    } catch {
      d.close();
      return false;
    }
    decoder = d;
    codec = wanted;
    return true;
  }

  function frame(buffer: ArrayBuffer): void {
    if (destroyed || !canDecode()) return;
    const f = parseFrame(buffer);
    if (!f) return;
    if (needKey && !f.key) {
      // Taken and skipped: the ack keeps the flow open, and the ask is
      // repeated until a key frame comes.
      send({ type: "ack", seq: f.seq });
      askKey();
      return;
    }
    if (f.key) {
      const wanted = codecFromAnnexB(f.data);
      if (wanted && (wanted !== codec || !decoder || decoder.state === "closed")) {
        if (!openDecoder(wanted)) {
          needKey = true;
          return;
        }
      }
    }
    if (!decoder || decoder.state !== "configured") return;
    // A decoder far behind drops to the next key frame.
    if (decoder.decodeQueueSize > 8) {
      startOver();
      return;
    }
    try {
      decoder.decode(new EncodedVideoChunk({ type: f.key ? "key" : "delta", timestamp: f.seq, data: f.data }));
      needKey = false;
    } catch {
      startOver();
    }
  }

  // ------------------------------------------------------------ cursor
  function cursor(m: CursorMessage): void {
    let css = cursors.get(m.serial);
    if (!css && m.rgba && m.width && m.height) {
      const pixels = cursorPixels(m.rgba, m.width, m.height);
      if (!pixels) return;
      const c = document.createElement("canvas");
      c.width = m.width;
      c.height = m.height;
      c.getContext("2d")?.putImageData(new ImageData(pixels, m.width, m.height), 0, 0);
      css = `url(${c.toDataURL("image/png")}) ${Math.min(m.xhot ?? 0, m.width - 1)} ${Math.min(m.yhot ?? 0, m.height - 1)}, default`;
      if (cursors.size >= 64) cursors.clear();
      cursors.set(m.serial, css);
    }
    if (css) canvas.style.cursor = css;
  }

  // ------------------------------------------------------------ input
  const at = (e: { clientX: number; clientY: number }) => {
    const rect = canvas.getBoundingClientRect();
    const fit = fitRect(rect, screen);
    return toScreen({ x: e.clientX - rect.left, y: e.clientY - rect.top }, fit, screen);
  };
  const input = (event: Record<string, unknown>) => send({ type: "input", ...event });

  let pendingMove: { x: number; y: number } | null = null;
  let moveFrame = 0;
  const flushMove = () => {
    moveFrame = 0;
    if (pendingMove) input({ kind: "move", ...pendingMove });
    pendingMove = null;
  };
  canvas.addEventListener("pointermove", (e) => {
    pendingMove = at(e);
    if (!moveFrame) moveFrame = requestAnimationFrame(flushMove);
  });
  canvas.addEventListener("pointerdown", (e) => {
    const button = serverButton(e.button);
    if (button === null) return;
    e.preventDefault();
    keys.focus({ preventScroll: true });
    try {
      canvas.setPointerCapture(e.pointerId);
    } catch {
      /* a pointer that left already */
    }
    flushMove();
    input({ kind: "button", button, down: true, ...at(e) });
  });
  canvas.addEventListener("pointerup", (e) => {
    const button = serverButton(e.button);
    if (button === null) return;
    e.preventDefault();
    flushMove();
    input({ kind: "button", button, down: false, ...at(e) });
  });
  // Back and forward buttons go to the page, not to RAST's window history.
  canvas.addEventListener("auxclick", (e) => e.preventDefault());
  canvas.addEventListener("contextmenu", (e) => e.preventDefault());
  canvas.addEventListener(
    "wheel",
    (e) => {
      e.preventDefault();
      const { dx, dy } = wheelPixels(e, screen.height);
      if (dx || dy) input({ kind: "wheel", dx, dy, ...at(e) });
    },
    { passive: false },
  );

  /** Keys down on the server, and the ones whose release a chord sent. */
  const down = new Set<string>();
  const chorded = new Set<string>();
  keys.addEventListener("keydown", (e) => {
    // An input method is composing: its text arrives when it ends.
    if (e.isComposing || e.key === "Process" || e.key === "Dead" || e.keyCode === 229) return;
    // The paste shortcut goes on to the browser: its `paste` event below
    // brings the device's text (no key reaches the page from here).
    if (isPaste(e, mac)) return;
    const action = keyDown(e, mac, down.has("AltLeft") || down.has("AltRight"));
    e.preventDefault();
    if (action.command) {
      opts.onCommand(action.command);
      return;
    }
    if (action.chord) chorded.add(e.code);
    for (const k of action.events) {
      if (k.down) down.add(k.code);
      else down.delete(k.code);
      input({ kind: "key", code: k.code, down: k.down });
    }
  });
  keys.addEventListener("keyup", (e) => {
    if (e.isComposing) return;
    const wasChord = chorded.delete(e.code);
    e.preventDefault();
    for (const k of keyUp(e.code, wasChord)) {
      if (!down.has(k.code)) continue;
      down.delete(k.code);
      input({ kind: "key", code: k.code, down: false });
    }
  });
  const sendText = (text: string) => {
    // Cut by characters, so a pair of surrogates stays whole.
    const chars = Array.from(text).filter((c) => c >= " " && c !== "\u007f");
    for (let i = 0; i < chars.length; i += 1000) send({ type: "text", text: chars.slice(i, i + 1000).join("") });
  };
  keys.addEventListener("paste", (e) => {
    e.preventDefault();
    const text = e.clipboardData?.getData("text/plain") ?? "";
    if (text) opts.onPaste(text);
  });
  keys.addEventListener("compositionend", (e) => {
    if (e.data) sendText(e.data);
    keys.value = "";
  });
  keys.addEventListener("input", (e) => {
    const ie = e as InputEvent;
    if (ie.isComposing) return;
    // Text the keys did not send (a dead key's accent, an emoji picker).
    if (keys.value) sendText(keys.value);
    keys.value = "";
  });
  const releaseAll = () => {
    down.clear();
    chorded.clear();
    input({ kind: "release" });
  };
  keys.addEventListener("blur", releaseAll);

  return {
    element,
    video,
    useVideo(on: boolean) {
      element.classList.toggle("r", on);
      if (!on) askKey();
    },
    frame,
    cursor,
    setScreen(width: number, height: number) {
      screen = { width, height };
    },
    get drawn() {
      return drawn;
    },
    reset() {
      closeDecoder();
      needKey = true;
      drawn = false;
      canvas.style.cursor = "";
    },
    focus() {
      keys.focus({ preventScroll: true });
    },
    destroy() {
      destroyed = true;
      cancelAnimationFrame(moveFrame);
      closeDecoder();
      video.srcObject = null;
    },
  };
}
