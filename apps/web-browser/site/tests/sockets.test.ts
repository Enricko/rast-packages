import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { Socket, type PipeEvents } from "../src/sockets";

const soon = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 10));
const text = (value: string): Uint8Array => new TextEncoder().encode(value);

/** A frame as a server sends it. */
function frame(kind: number, payload: Uint8Array | string, final = true): Uint8Array {
  const bytes = typeof payload === "string" ? text(payload) : payload;
  const head = bytes.length < 126 ? [bytes.length] : bytes.length < 65_536 ? [126, bytes.length >> 8, bytes.length & 255] : null;
  const long = [127, 0, 0, 0, 0, bytes.length >>> 24, (bytes.length >> 16) & 255, (bytes.length >> 8) & 255, bytes.length & 255];
  return new Uint8Array([(final ? 0x80 : 0) | kind, ...(head ?? long), ...bytes]);
}

/** A socket whose server is this test. */
function start(protocols: string[] = []) {
  let events!: PipeEvents;
  const sent: Uint8Array[] = [];
  const heard: unknown[] = [];
  const pipe = { closed: false };
  const socket = new Socket(new URL("ws://a.localhost:3000/live?x=1"), protocols, [["Origin", "http://a.localhost:3000"]], {
    open: (protocol) => heard.push(["open", protocol]),
    message: (data) => heard.push(typeof data === "string" ? data : [...data]),
    error: () => heard.push("error"),
    close: (...why) => heard.push(why),
  }, (given) => {
    events = given;
    return { send: (bytes) => void sent.push(bytes.slice()), close: () => void (pipe.closed = true), waiting: () => 0 };
  });
  const greet = async (more = "", accept?: string): Promise<void> => {
    events.opened();
    const asked = new TextDecoder().decode(sent.shift());
    const key = /Sec-WebSocket-Key: (\S+)/.exec(asked)![1];
    const right = createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
    events.data(text(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: WebSocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept ?? right}\r\n${more}\r\n`));
    await soon();
  };
  /** What the page sent, unmasked. */
  const said = (): [number, string] => {
    const bytes = sent.shift()!;
    assert.equal(bytes[1] & 0x80, 0x80, "a page's frames are masked");
    const size = (bytes[1] & 127) < 126 ? 2 : (bytes[1] & 127) === 126 ? 4 : 10;
    const mask = bytes.subarray(size, size + 4);
    return [bytes[0] & 15, new TextDecoder().decode(bytes.subarray(size + 4).map((byte, at) => byte ^ mask[at & 3]))];
  };
  return { socket, say: (...frames: Uint8Array[]) => frames.forEach((one) => events.data(one)), end: () => events.closed(), sent, heard, greet, said, pipe };
}

test("a socket opens, talks both ways and closes", async () => {
  const one = start(["chat", "json"]);
  await one.greet("Sec-WebSocket-Protocol: json\r\n");
  assert.deepEqual(one.heard, [["open", "json"]]);
  one.socket.send("hello");
  one.socket.send(text("x".repeat(70_000)));
  assert.deepEqual(one.said(), [1, "hello"]);
  const long = one.said();
  assert.deepEqual([long[0], long[1].length], [2, 70_000]);
  one.say(frame(1, "hi"), frame(2, new Uint8Array([1, 2])), frame(9, "ping"));
  assert.deepEqual(one.heard.slice(1), ["hi", [1, 2]]);
  assert.deepEqual(one.said(), [10, "ping"]);
  one.socket.close(4001, "bye");
  assert.deepEqual(one.said(), [8, "\u000f\ufffdbye"]);
  one.say(frame(8, new Uint8Array([0x0f, 0xa1, ...text("bye")])));
  assert.deepEqual(one.heard.at(-1), [4001, "bye", true]);
  assert.equal(one.pipe.closed, true);
});

test("messages come in frames and pieces of any size", async () => {
  const one = start();
  await one.greet();
  const all = [frame(1, "one ", false), frame(9, ""), frame(0, "two ", false), frame(0, "three"), frame(1, "y".repeat(66_000))];
  const bytes = new Uint8Array(all.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of all) {
    bytes.set(part, at);
    at += part.length;
  }
  for (let from = 0; from < 40; from++) one.say(bytes.subarray(from, from + 1));
  for (let from = 40; from < bytes.length; from += 999) one.say(bytes.subarray(from, from + 999));
  assert.deepEqual(one.heard.slice(1), ["one two three", "y".repeat(66_000)]);
});

test("the server closes, or is gone", async () => {
  const one = start();
  await one.greet();
  one.say(frame(8, new Uint8Array([0x03, 0xe9, ...text("away")])));
  assert.deepEqual(one.heard.at(-1), [1001, "away", true]);
  assert.equal(one.said()[0], 8);
  const other = start();
  await other.greet();
  other.end();
  assert.deepEqual(other.heard, [["open", ""], [1006, "", false]]);
});

test("a server that breaks the protocol is left", async () => {
  for (const bad of [frame(1, new Uint8Array([0xff, 0xfe])), frame(0, "x"), frame(3, "x"), new Uint8Array([0xc1, 1, 0x78]), new Uint8Array([0x81, 0x81, 0, 0, 0, 0, 0x78])]) {
    const one = start();
    await one.greet();
    one.say(bad);
    assert.deepEqual(one.heard.slice(1), ["error", [1006, "", false]]);
  }
  for (const [more, accept] of [["", "wrong"], ["Sec-WebSocket-Protocol: other\r\n", undefined], ["Sec-WebSocket-Extensions: x\r\n", undefined]] as const) {
    const one = start(["chat"]);
    await one.greet(more, accept);
    assert.deepEqual(one.heard, ["error", [1006, "", false]]);
  }
});

test("a socket closed before it opened says so", async () => {
  const one = start();
  one.socket.close();
  assert.deepEqual(one.heard, []);
  await soon();
  assert.deepEqual(one.heard, ["error", [1006, "", false]]);
});
