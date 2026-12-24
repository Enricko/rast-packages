// A page's connections over one port, as frames for the relay (PROTOCOL.md).
// The port leads to the window, and through RAST to the relay on the server.

const OPEN = 1;
const DATA = 2;
const ROOM = 3;
const CLOSE = 4;
const HEAD = 5;

/** Why a connection did not open, or how it ended (`End` in rules.rs). */
export enum End {
  Done = 0,
  Broken = 1,
  NoName = 2,
  Refused = 3,
  TooSlow = 4,
  Closed = 5,
  TooMany = 6,
  NotWeb = 7,
}

/** What may be sent on a connection before the relay says there is room. */
export const FROM_PAGE = 1024 * 1024;
/** One frame's bytes at most. */
export const PIECE = 64 * 1024;
/** Room is made again in steps of this. */
const STEP = 256 * 1024;

export interface LineEvents {
  opened(): void;
  data(bytes: Uint8Array): void;
  closed(end: End): void;
}

/** One connection. */
export class Line {
  /** Bytes taken but not sent yet. */
  waiting = 0;
  private queue: Uint8Array[] = [];
  private room = FROM_PAGE;
  private taken = 0;

  constructor(
    private wire: Wire,
    readonly id: number,
    private events: LineEvents,
  ) {}

  send(bytes: Uint8Array): void {
    this.waiting += bytes.byteLength;
    for (let at = 0; at < bytes.byteLength; at += PIECE) this.queue.push(bytes.slice(at, at + PIECE));
    this.flush();
  }

  close(): void {
    this.wire.leave(this);
  }

  private flush(): void {
    while (this.queue.length > 0 && this.queue[0].byteLength <= this.room) {
      const bytes = this.queue.shift()!;
      this.room -= bytes.byteLength;
      this.waiting -= bytes.byteLength;
      this.wire.say(DATA, this.id, bytes);
    }
  }

  /** The relay said something about this connection. */
  heard(kind: number, bytes: Uint8Array): void {
    switch (kind) {
      case OPEN:
        this.events.opened();
        break;
      case DATA:
        this.taken += bytes.byteLength;
        if (this.taken >= STEP) {
          const room = new Uint8Array(4);
          new DataView(room.buffer).setUint32(0, this.taken, true);
          this.taken = 0;
          this.wire.say(ROOM, this.id, room);
        }
        this.events.data(bytes);
        break;
      case ROOM:
        this.room += new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0, true);
        this.flush();
        break;
    }
  }

  ended(end: End): void {
    this.queue = [];
    this.waiting = 0;
    this.events.closed(end);
  }
}

/** Every connection to one relay. */
export class Wire {
  private lines = new Map<number, Line>();
  private next = 1;
  gone = false;

  constructor(private port: MessagePort) {
    port.onmessage = (event: MessageEvent) => {
      if (event.data instanceof ArrayBuffer) this.heard(new Uint8Array(event.data));
    };
  }

  open(host: string, port: number, events: LineEvents): Line {
    const line = new Line(this, this.next++, events);
    if (this.gone) {
      queueMicrotask(() => line.ended(End.Broken));
      return line;
    }
    this.lines.set(line.id, line);
    const name = new TextEncoder().encode(host);
    const rest = new Uint8Array(2 + name.byteLength);
    new DataView(rest.buffer).setUint16(0, port, true);
    rest.set(name, 2);
    this.say(OPEN, line.id, rest);
    return line;
  }

  /** The relay is gone, and every connection with it. */
  drop(): void {
    if (this.gone) return;
    this.gone = true;
    this.port.close();
    const lines = [...this.lines.values()];
    this.lines.clear();
    for (const line of lines) line.ended(End.Broken);
  }

  say(kind: number, id: number, rest: Uint8Array): void {
    if (this.gone) return;
    const frame = new Uint8Array(HEAD + rest.byteLength);
    frame[0] = kind;
    new DataView(frame.buffer).setUint32(1, id, true);
    frame.set(rest, HEAD);
    this.port.postMessage(frame.buffer, [frame.buffer]);
  }

  leave(line: Line): void {
    if (this.lines.delete(line.id)) this.say(CLOSE, line.id, new Uint8Array(0));
  }

  private heard(frame: Uint8Array): void {
    if (frame.byteLength < HEAD) return;
    const id = new DataView(frame.buffer, frame.byteOffset).getUint32(1, true);
    const line = this.lines.get(id);
    if (!line) return; // it was closed here meanwhile
    const rest = frame.subarray(HEAD);
    if (frame[0] === CLOSE) {
      this.lines.delete(id);
      line.ended(rest[0] ?? End.Broken);
    } else {
      line.heard(frame[0], rest);
    }
  }
}
