import assert from "node:assert/strict";
import { test } from "node:test";
import { End, FROM_PAGE, PIECE, Wire } from "../src/wire";
import { FAILED, pour, poured } from "../src/pour";

const soon = (ms = 20): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** The relay's side of a wire. */
function relay() {
  const { port1, port2 } = new MessageChannel();
  const frames: { kind: number; id: number; rest: Uint8Array }[] = [];
  port2.onmessage = ({ data }) => {
    const view = new DataView(data as ArrayBuffer);
    frames.push({ kind: view.getUint8(0), id: view.getUint32(1, true), rest: new Uint8Array(data as ArrayBuffer, 5) });
  };
  const say = (kind: number, id: number, rest: Uint8Array): void => {
    const frame = new Uint8Array(5 + rest.length);
    frame[0] = kind;
    new DataView(frame.buffer).setUint32(1, id, true);
    frame.set(rest, 5);
    port2.postMessage(frame.buffer, [frame.buffer]);
  };
  return { wire: new Wire(port1), frames, say, end: () => port2.close() };
}

test("a connection opens, talks and ends", async () => {
  const { wire, frames, say, end } = relay();
  const heard: string[] = [];
  const line = wire.open("example.com", 443, {
    opened: () => heard.push("opened"),
    data: (bytes) => heard.push(new TextDecoder().decode(bytes)),
    closed: (why) => heard.push(`closed ${why}`),
  });
  await soon();
  assert.equal(frames[0].kind, 1);
  assert.equal(new DataView(frames[0].rest.buffer, 5).getUint16(0, true), 443);
  assert.equal(new TextDecoder().decode(frames[0].rest.subarray(2)), "example.com");
  say(1, line.id, new Uint8Array());
  say(2, line.id, new TextEncoder().encode("hello"));
  say(4, line.id, new Uint8Array([End.Done]));
  say(2, line.id, new TextEncoder().encode("late"));
  await soon();
  assert.deepEqual(heard, ["opened", "hello", "closed 0"]);
  wire.drop();
  end();
});

test("a page sends what there is room for, and makes room for what it took", async () => {
  const { wire, frames, say, end } = relay();
  const line = wire.open("example.com", 443, { opened() {}, data() {}, closed() {} });
  line.send(new Uint8Array(FROM_PAGE + 3 * PIECE));
  await soon();
  const sent = (): number => frames.filter(({ kind }) => kind === 2).reduce((all, { rest }) => all + rest.length, 0);
  assert.equal(sent(), FROM_PAGE);
  assert.equal(line.waiting, 3 * PIECE);
  const room = new Uint8Array(4);
  new DataView(room.buffer).setUint32(0, 2 * PIECE, true);
  say(3, line.id, room);
  await soon();
  assert.equal(sent(), FROM_PAGE + 2 * PIECE);
  // What it took is given back as room, in steps.
  say(2, line.id, new Uint8Array(200 * 1024));
  await soon();
  assert.equal(frames.filter(({ kind }) => kind === 3).length, 0);
  say(2, line.id, new Uint8Array(100 * 1024));
  await soon();
  const made = frames.find(({ kind }) => kind === 3)!;
  assert.equal(new DataView(made.rest.buffer, 5).getUint32(0, true), 300 * 1024);
  wire.drop();
  end();
});

test("connections end with the relay", async () => {
  const { wire, end } = relay();
  const ends: End[] = [];
  const events = { opened() {}, data() {}, closed: (why: End) => void ends.push(why) };
  wire.open("a.example", 443, events);
  wire.drop();
  wire.open("b.example", 443, events);
  await soon();
  assert.deepEqual(ends, [End.Broken, End.Broken]);
  end();
});

test("an answer's bytes follow as they are read, and stop with the reader", async () => {
  const { port1, port2 } = new MessageChannel();
  let given = 0;
  let cancelled = false;
  const source = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        given += 1;
        controller.enqueue(new Uint8Array(256 * 1024).fill(given));
      },
      cancel() {
        cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  void pour(source, port1);
  const reader = poured(port2).getReader();
  const first = await reader.read();
  assert.equal(first.value?.[0], 1);
  await soon(50);
  assert.ok(given <= 6, `only what fits is read ahead (${given})`);
  await reader.cancel();
  await soon(50);
  assert.equal(cancelled, true);
});

test("an answer ends whole, or says that it broke", async () => {
  const whole = new MessageChannel();
  void pour(new Blob(["hello ", "there"]).stream() as ReadableStream<Uint8Array>, whole.port1);
  assert.equal(await new Response(poured(whole.port2)).text(), "hello there");
  const broken = new MessageChannel();
  void pour(new ReadableStream({ pull: (controller) => controller.error(new Error("x")) }), broken.port1);
  await assert.rejects(new Response(poured(broken.port2)).text());
  assert.equal(FAILED, "failed");
});
