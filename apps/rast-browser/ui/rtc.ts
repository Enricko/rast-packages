// R: the picture, sound and input over WebRTC (PROTOCOL.md, "WebRTC (R)").
// The stream program offers; this window answers over its WebSocket. When
// the `input` channel opens, the round trips of both paths are compared
// and R is used when it is quicker (LAN, Tailscale). The picture then
// plays in a <video> under the canvas (the canvas keeps the pointer and the
// keys). Input follows onto the channel once R's first picture shows. That
// picture means the stream program took `rtc.use`; before it, channel input
// would be dropped. Any failure goes back to the
// WebSocket (W); a later try follows.

type Send = (message: Record<string, unknown>) => void;

/** Round trips of the WebSocket measured before choosing. */
const PINGS = 5;
const PING_GAP_MS = 150;
/** How long the path may take to connect and report a round trip. */
const CONNECT_MS = 6000;
/** A failed or slower R is tried again after this long, at most `TRIES` times. */
const RETRY_MS = 30000;
const TRIES = 3;
/** R is used when its round trip is at most this share of W's. */
const QUICKER = 0.8;
/** After the switch a picture must come this soon, or W takes over again. */
const FIRST_FRAME_MS = 3000;

/** While R is in use, the window pings over its channel this often (ms)… */
export const CHANNEL_PING_MS = 500;
/** …and goes back to W when no pong came for this long (ms). */
export const CHANNEL_STALL_MS = 2000;

/** Whether R stalled: no pong since `lastPong` (or since R took over at
 * `since`, when none came yet) for [CHANNEL_STALL_MS]. Times in ms. */
export function rStalled(since: number, lastPong: number | null, now: number): boolean {
  return now - Math.max(since, lastPong ?? since) >= CHANNEL_STALL_MS;
}

export function rtcSupported(): boolean {
  return typeof RTCPeerConnection === "function";
}

export function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? (sorted[mid] as number) : ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2;
}

/** Whether R's round trip (ms) beats W's measured ones. */
export function chooseR(rMs: number | null, wMs: number[]): boolean {
  if (rMs === null || !Number.isFinite(rMs)) return false;
  const w = median(wMs);
  if (w === null) return true;
  return rMs <= w * QUICKER;
}

/** The round trip (ms) of the candidate pair in use, from `getStats`. */
export function selectedRtt(reports: Iterable<Record<string, unknown>>): number | null {
  const all = [...reports];
  const transport = all.find((r) => r.type === "transport" && typeof r.selectedCandidatePairId === "string");
  const pair =
    (transport && all.find((r) => r.id === transport.selectedCandidatePairId)) ||
    all.find((r) => r.type === "candidate-pair" && r.state === "succeeded" && r.nominated === true);
  const rtt = pair?.currentRoundTripTime;
  return typeof rtt === "number" && rtt >= 0 ? rtt * 1000 : null;
}

/** An SDP without `a=candidate` and `a=end-of-candidates` lines. */
export function withoutCandidates(sdp: string): string {
  return sdp
    .split(/(?<=\n)/)
    .filter((line) => !/^a=(candidate|end-of-candidates)/.test(line))
    .join("");
}

export interface RtcMessage {
  type: string;
  sdp?: unknown;
  candidate?: unknown;
  sdpMLineIndex?: unknown;
  state?: unknown;
  open?: unknown;
  t?: unknown;
}

export interface RtcLink {
  /** Starts a try when none runs (the window is the shown viewer). */
  start(): void;
  /** Ends R (hidden, not the viewer, a new session); `retry` keeps later tries. */
  stop(): void;
  /** A server message whose type starts with `rtc.`, or `pong`. */
  message(m: RtcMessage): void;
  /** Sends input over R; `false` when R is not in use. */
  input(event: Record<string, unknown>): boolean;
  /** A click or key: sound may start. */
  unlock(): void;
  readonly active: boolean;
  destroy(): void;
}

export function createRtc(send: Send, video: HTMLVideoElement, onActive: (active: boolean) => void): RtcLink {
  let pc: RTCPeerConnection | null = null;
  let channel: RTCDataChannel | null = null;
  let active = false;
  /** R's picture shows: the stream program took `rtc.use`. */
  let flowing = false;
  let running = false;
  let tries = 0;
  let retryTimer = 0;
  let giveUpTimer = 0;
  let pings: number[] = [];
  let pending: RTCIceCandidateInit[] = [];
  let remoteSet = false;
  let destroyed = false;
  /** Pings over the channel while R's picture shows; a stall ends R. */
  let watchTimer = 0;
  let lastPong: number | null = null;

  function clearTimers(): void {
    window.clearTimeout(retryTimer);
    window.clearTimeout(giveUpTimer);
  }

  function close(): void {
    window.clearTimeout(giveUpTimer);
    window.clearInterval(watchTimer);
    lastPong = null;
    flowing = false;
    if (active) {
      active = false;
      onActive(false);
    }
    channel = null;
    if (pc) {
      pc.ontrack = null;
      pc.ondatachannel = null;
      pc.onconnectionstatechange = null;
      try {
        pc.close();
      } catch {
        /* closed already */
      }
    }
    pc = null;
    pending = [];
    remoteSet = false;
    video.srcObject = null;
  }

  /** R ends here and on the server; another try comes later. */
  function fail(): void {
    if (!running) return;
    const wasActive = active;
    running = false;
    close();
    if (wasActive) send({ type: "rtc.use", on: false });
    send({ type: "rtc.stop" });
    if (!destroyed && tries < TRIES) retryTimer = window.setTimeout(link.start, RETRY_MS);
  }

  function ping(left: number): void {
    if (!running || left <= 0) return;
    send({ type: "ping", t: performance.now() });
    window.setTimeout(() => ping(left - 1), PING_GAP_MS);
  }

  async function decide(): Promise<void> {
    const until = performance.now() + CONNECT_MS;
    while (running && pc && performance.now() < until) {
      const stats = await pc.getStats().catch(() => null);
      const rtt = stats ? selectedRtt(stats.values() as Iterable<Record<string, unknown>>) : null;
      if (rtt !== null && pings.length >= Math.min(3, PINGS)) {
        if (chooseR(rtt, pings)) {
          active = true;
          window.clearTimeout(giveUpTimer);
          send({ type: "rtc.use", on: true });
          onActive(true);
          let seen = false;
          const mark = () => {
            seen = true;
            // Frames come over R only after the stream program took
            // `rtc.use` (and checked this window's certificate): input
            // follows the picture onto the channel from here.
            flowing = active;
            if (flowing) watch();
          };
          const v = video as HTMLVideoElement & { requestVideoFrameCallback?: (cb: () => void) => number };
          if (typeof v.requestVideoFrameCallback === "function") v.requestVideoFrameCallback(mark);
          else video.addEventListener("loadeddata", mark, { once: true });
          giveUpTimer = window.setTimeout(() => {
            if (active && !seen) fail();
          }, FIRST_FRAME_MS);
          void video.play().catch(() => {
            // Sound needs a click first: play without it until then.
            video.muted = true;
            void video.play().catch(() => undefined);
          });
        } else {
          fail();
        }
        return;
      }
      await new Promise((r) => window.setTimeout(r, 250));
    }
    if (running && !active) fail();
  }

  /** From R's first picture on: a ping over the channel every 0.5 s. When
   * the pongs stop for 2 s (the path broke, or the picture stalled with
   * it), W takes over with a key frame. ICE alone would say so only after
   * many seconds. */
  function watch(): void {
    window.clearInterval(watchTimer);
    const since = performance.now();
    lastPong = null;
    watchTimer = window.setInterval(() => {
      if (!active) {
        window.clearInterval(watchTimer);
        return;
      }
      const now = performance.now();
      if (rStalled(since, lastPong, now)) {
        fail();
        return;
      }
      if (channel?.readyState === "open") {
        try {
          channel.send(JSON.stringify({ type: "ping", t: now }));
        } catch {
          /* the stall check decides */
        }
      }
    }, CHANNEL_PING_MS);
  }

  async function onOffer(sdp: string): Promise<void> {
    close();
    const peer = new RTCPeerConnection({ iceServers: [], bundlePolicy: "max-bundle" });
    pc = peer;
    const stream = new MediaStream();
    peer.ontrack = (e) => {
      // The newest picture, with no jitter buffer of its own.
      const receiver = e.receiver as RTCRtpReceiver & { jitterBufferTarget?: number | null; playoutDelayHint?: number };
      try {
        receiver.jitterBufferTarget = 0;
      } catch {
        receiver.playoutDelayHint = 0;
      }
      stream.addTrack(e.track);
      video.srcObject = stream;
    };
    peer.ondatachannel = (e) => {
      if (e.channel.label !== "input") return;
      channel = e.channel;
      channel.onopen = () => {
        if (pc === peer) void decide();
      };
      channel.onclose = () => {
        if (pc === peer) fail();
      };
      channel.onmessage = (m) => {
        if (pc !== peer || typeof m.data !== "string" || m.data.length > 256) return;
        try {
          const v = JSON.parse(m.data) as { type?: unknown };
          if (v.type === "pong") lastPong = performance.now();
        } catch {
          /* not ours */
        }
      };
    };
    // This window's candidates stay here: the server takes none, and the
    // path forms from this window's checks to the server's candidates.
    peer.onconnectionstatechange = () => {
      if (pc === peer && (peer.connectionState === "failed" || peer.connectionState === "closed")) fail();
    };
    try {
      await peer.setRemoteDescription({ type: "offer", sdp });
      remoteSet = true;
      for (const c of pending) await peer.addIceCandidate(c).catch(() => undefined);
      pending = [];
      const answer = await peer.createAnswer();
      await peer.setLocalDescription(answer);
      // The answer without candidates (the server drops them anyway).
      if (pc === peer) send({ type: "rtc.answer", sdp: withoutCandidates(answer.sdp ?? "") });
    } catch {
      if (pc === peer) fail();
    }
  }

  const link: RtcLink = {
    start() {
      if (destroyed || running || !rtcSupported()) return;
      window.clearTimeout(retryTimer);
      running = true;
      tries += 1;
      pings = [];
      send({ type: "rtc.start" });
      ping(PINGS);
      giveUpTimer = window.setTimeout(() => {
        if (!active) fail();
      }, CONNECT_MS + 4000);
    },
    stop() {
      clearTimers();
      running = false;
      tries = 0;
      close();
    },
    message(m) {
      if (m.type === "pong") {
        if (typeof m.t === "number") pings.push(performance.now() - m.t);
        return;
      }
      if (!running) return;
      switch (m.type) {
        case "rtc.offer":
          if (typeof m.sdp === "string") void onOffer(m.sdp);
          break;
        case "rtc.candidate": {
          if (typeof m.candidate !== "string") break;
          const c: RTCIceCandidateInit = { candidate: m.candidate, sdpMLineIndex: typeof m.sdpMLineIndex === "number" ? m.sdpMLineIndex : 0 };
          if (pc && remoteSet) void pc.addIceCandidate(c).catch(() => undefined);
          else if (pending.length < 32) pending.push(c);
          break;
        }
        case "rtc.state":
          if (m.state === "failed" || m.state === "closed") fail();
          break;
        case "rtc.channel":
          if (m.open === false) fail();
          break;
      }
    },
    input(event) {
      if (!active || !flowing || !channel || channel.readyState !== "open") return false;
      try {
        channel.send(JSON.stringify(event));
        return true;
      } catch {
        return false;
      }
    },
    unlock() {
      if (video.muted && active) {
        video.muted = false;
        void video.play().catch(() => undefined);
      }
    },
    get active() {
      return active;
    },
    destroy() {
      destroyed = true;
      link.stop();
    },
  };
  return link;
}
