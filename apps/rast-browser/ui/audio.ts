// The session's sound: Opus packets (binary type 3, 20 ms each) decoded by
// WebCodecs' `AudioDecoder` and played through Web Audio, each chunk
// scheduled right after the one before. Browsers start sound only after a
// click or a key in the page, so `unlock` runs on those.

/** The W frame type of an audio packet, and the header in front of it. */
export const AUDIO_TYPE = 3;
const HEADER = 14;
/** Sound starts this far behind the newest packet after a gap (seconds). */
export const LEAD = 0.06;
/** Queued further ahead than this, a chunk is skipped to catch up (seconds). */
export const MAX_AHEAD = 0.25;
/** Packets the decoder may hold before more are dropped. */
const DECODE_QUEUE = 10;
const RATE = 48000;
const CHANNELS = 2;
/** Microseconds of one packet: the chunks' timestamps. */
const PACKET_US = 20000;

export interface AudioPlayer {
  /** One binary message of type 3. */
  packet(buffer: ArrayBuffer): void;
  /** A click or key in the window: sound may start. */
  unlock(): void;
  destroy(): void;
}

/** Whether this browser can play the session's sound. */
export function audioSupported(): boolean {
  return typeof AudioDecoder !== "undefined" && typeof AudioContext !== "undefined" && typeof EncodedAudioChunk !== "undefined";
}

export function isAudioFrame(buffer: ArrayBuffer): boolean {
  return buffer.byteLength > HEADER && new DataView(buffer).getUint8(0) === AUDIO_TYPE;
}

/** When the next chunk plays: right after the queued sound, or `LEAD` from
 * now after a gap; `null` when the queue runs too far ahead (skip it). */
export function nextStart(now: number, queuedEnd: number): number | null {
  if (queuedEnd < now + 0.005) return now + LEAD;
  if (queuedEnd > now + MAX_AHEAD) return null;
  return queuedEnd;
}

/** The decoded sound as one array per channel. */
function planes(data: AudioData, channels: number): Float32Array<ArrayBuffer>[] {
  const frames = data.numberOfFrames;
  const out: Float32Array<ArrayBuffer>[] = [];
  try {
    for (let c = 0; c < channels; c++) {
      const plane = new Float32Array(frames);
      data.copyTo(plane, { planeIndex: c, format: "f32-planar" });
      out.push(plane);
    }
    return out;
  } catch {
    // A browser without format conversion: interleaved floats by hand.
    if (data.format !== "f32") return [];
    const all = new Float32Array(frames * data.numberOfChannels);
    data.copyTo(all, { planeIndex: 0 });
    return Array.from({ length: channels }, (_, c) => {
      const plane = new Float32Array(frames);
      for (let i = 0; i < frames; i++) plane[i] = all[i * data.numberOfChannels + c] ?? 0;
      return plane;
    });
  }
}

export function createAudio(): AudioPlayer {
  let context: AudioContext | null = null;
  let decoder: AudioDecoder | null = null;
  let queuedEnd = 0;
  let timestamp = 0;
  let destroyed = false;

  function play(data: AudioData): void {
    if (!context || destroyed) return;
    const start = nextStart(context.currentTime, queuedEnd);
    if (start === null) return;
    const channels = Math.min(data.numberOfChannels, CHANNELS);
    const samples = planes(data, channels);
    if (samples.length === 0 || data.numberOfFrames === 0) return;
    const buffer = context.createBuffer(samples.length, data.numberOfFrames, data.sampleRate);
    samples.forEach((plane, c) => buffer.copyToChannel(plane, c));
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(context.destination);
    source.start(start);
    queuedEnd = start + buffer.duration;
  }

  function openDecoder(): AudioDecoder | null {
    if (decoder && decoder.state === "configured") return decoder;
    const d = new AudioDecoder({
      output: (data) => {
        try {
          if (decoder === d) play(data);
        } finally {
          data.close();
        }
      },
      error: () => {
        if (decoder === d) decoder = null;
      },
    });
    try {
      d.configure({ codec: "opus", sampleRate: RATE, numberOfChannels: CHANNELS });
    } catch {
      d.close();
      return null;
    }
    decoder = d;
    return d;
  }

  return {
    packet(buffer) {
      if (destroyed || !context || context.state !== "running" || !isAudioFrame(buffer)) return;
      const d = openDecoder();
      if (!d || d.decodeQueueSize > DECODE_QUEUE) return;
      try {
        d.decode(new EncodedAudioChunk({ type: "key", timestamp, data: new Uint8Array(buffer, HEADER) }));
        timestamp += PACKET_US;
      } catch {
        decoder = null;
      }
    },
    unlock() {
      if (destroyed || !audioSupported()) return;
      if (!context) {
        try {
          context = new AudioContext({ sampleRate: RATE, latencyHint: "interactive" });
        } catch {
          return;
        }
      }
      if (context.state === "suspended") void context.resume().catch(() => undefined);
    },
    destroy() {
      destroyed = true;
      if (decoder && decoder.state !== "closed") {
        try {
          decoder.close();
        } catch {
          /* closed already */
        }
      }
      decoder = null;
      void context?.close().catch(() => undefined);
      context = null;
    },
  };
}
