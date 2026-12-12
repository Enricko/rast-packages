// The phone's screen on a canvas: its H.264 video decoded by the browser
// (WebCodecs), or a picture twice a second where that is missing (a browser
// without H.264, RAST opened without https).

import { codecOf } from "./keys";

export interface PhoneScreen {
  frame(key: boolean, unit: Uint8Array): void;
  /** Whether the phone is on (pictures are asked for only then). */
  on(ready: boolean): void;
  close(): void;
}

const PICTURE_EVERY_MS = 500;
/** Android 14's screen recording: High profile. */
const USUAL_CODEC = "avc1.640028";

export async function showsVideo(): Promise<boolean> {
  if (typeof VideoDecoder === "undefined") return false;
  try {
    return (await VideoDecoder.isConfigSupported({ codec: USUAL_CODEC, optimizeForLatency: true })).supported === true;
  } catch {
    return false;
  }
}

/** `lost`: the decoder gave up; a new key frame is needed. */
export function createScreen(canvas: HTMLCanvasElement, video: boolean, lost: () => void): PhoneScreen {
  const paint = canvas.getContext("2d");
  let decoder: VideoDecoder | null = null;
  let codec = "";
  let at = 0;
  let closed = false;
  let ready = false;
  let timer = 0;

  function draw(image: CanvasImageSource, width: number, height: number): void {
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    paint?.drawImage(image, 0, 0, width, height);
  }

  function open(): VideoDecoder {
    return new VideoDecoder({
      output: (frame) => {
        if (!closed) draw(frame, frame.displayWidth, frame.displayHeight);
        frame.close();
      },
      // The next key frame starts again.
      error: () => {
        decoder = null;
        if (!closed) lost();
      },
    });
  }

  async function picture(): Promise<void> {
    if (closed || !ready) return;
    try {
      const answer = await fetch("/api/android/phone/screenshot", { cache: "no-store" });
      if (answer.ok) {
        const image = await createImageBitmap(await answer.blob());
        if (!closed) draw(image, image.width, image.height);
        image.close();
      }
    } catch {
      // The next one may arrive.
    }
    if (!closed && ready) timer = window.setTimeout(() => void picture(), PICTURE_EVERY_MS);
  }

  return {
    frame(key, unit) {
      if (closed || !video) return;
      if (key) {
        const named = codecOf(unit) ?? codec;
        if (!decoder || decoder.state === "closed" || named !== codec) {
          if (decoder && decoder.state !== "closed") decoder.close();
          codec = named;
          decoder = open();
          decoder.configure({ codec: named || USUAL_CODEC, optimizeForLatency: true });
        }
      }
      if (!decoder || decoder.state !== "configured") return;
      at += 16_667;
      decoder.decode(new EncodedVideoChunk({ type: key ? "key" : "delta", timestamp: at, data: unit }));
    },
    on(now) {
      if (now === ready) return;
      ready = now;
      window.clearTimeout(timer);
      if (ready && !video) void picture();
    },
    close() {
      closed = true;
      window.clearTimeout(timer);
      if (decoder && decoder.state !== "closed") decoder.close();
      decoder = null;
    },
  };
}
