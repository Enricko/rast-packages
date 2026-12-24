// One of the browser's two pages (site/), in a frame of this window: at the
// address websites have, or at the one localhost has. It starts when the
// first tab needs it.

import { HELLO, START, type FromPage, type Place, type ToPage } from "./messages";
import type { Relay } from "./relay";

/** The page has this long to say hello. */
const PATIENCE = 15_000;

/** What frames of websites may do. Windows and tabs of their own are not in it: the page asks this window for them. */
const SANDBOX = "allow-scripts allow-same-origin allow-forms allow-modals allow-downloads allow-pointer-lock allow-presentation";
const ALLOW =
  "autoplay; fullscreen; encrypted-media; picture-in-picture; clipboard-write; focus-without-user-activation";

export interface PlaceEvents {
  heard(message: FromPage): void;
  /** It runs, or why it does not. */
  state(state: "starting" | "ready" | "silent" | { unable: string }): void;
  /** It began anew: the tabs in it are gone. */
  lost(): void;
}

export class PlacePage {
  readonly element = document.createElement("iframe");
  private readonly origin: string;
  private port: MessagePort | null = null;
  private ready = false;
  private waiting: ToPage[] = [];
  private timer = 0;

  constructor(
    private readonly place: Place,
    address: string,
    /** The relays this page may use. */
    private readonly relays: Partial<Record<Place, Relay>>,
    private readonly events: PlaceEvents,
  ) {
    this.origin = new URL(address).origin;
    this.element.className = "rwb-place";
    this.element.title = place === "web" ? "Website" : "Program on this server";
    this.element.setAttribute("sandbox", SANDBOX);
    this.element.allow = ALLOW;
    window.addEventListener("message", this.hear);
  }

  start(): void {
    this.events.state("starting");
    this.element.src = `${this.origin}/`;
    this.wait();
  }

  private wait(): void {
    window.clearTimeout(this.timer);
    this.timer = window.setTimeout(() => {
      if (!this.ready) this.events.state("silent");
    }, PATIENCE);
  }

  private readonly hear = (event: MessageEvent): void => {
    if (event.source !== this.element.contentWindow || event.origin !== this.origin) return;
    if ((event.data as { type?: unknown } | null)?.type !== HELLO) return;
    const before = this.port;
    before?.close();
    if (before && this.ready) {
      this.ready = false;
      this.waiting = [];
      this.events.lost();
    }
    const { port1, port2 } = new MessageChannel();
    this.port = port1;
    port1.onmessage = ({ data }: MessageEvent<FromPage>) => {
      if (this.port === port1) this.said(data);
    };
    this.wait();
    this.element.contentWindow?.postMessage({ type: START, place: this.place }, this.origin, [port2]);
  };

  private said(message: FromPage): void {
    if (message.is === "unable") {
      window.clearTimeout(this.timer);
      this.events.state({ unable: String(message.message).slice(0, 200) });
      return;
    }
    if (message.is !== "ready") {
      this.events.heard(message);
      return;
    }
    window.clearTimeout(this.timer);
    this.ready = true;
    for (const [name, relay] of Object.entries(this.relays) as [Place, Relay][]) {
      relay.attach(this.place === "web" ? 0 : 1, (port) => {
        if (port) this.port?.postMessage({ do: "relay", place: name } satisfies ToPage, [port]);
        else this.port?.postMessage({ do: "relay-gone", place: name } satisfies ToPage);
      });
    }
    this.events.state("ready");
    for (const one of this.waiting.splice(0)) this.port?.postMessage(one);
  }

  tell(message: ToPage): void {
    if (this.ready) this.port?.postMessage(message);
    else this.waiting.push(message);
  }

  end(): void {
    window.clearTimeout(this.timer);
    window.removeEventListener("message", this.hear);
    this.port?.close();
    this.element.remove();
  }
}
