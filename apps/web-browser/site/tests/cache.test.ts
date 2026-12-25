import assert from "node:assert/strict";
import { test } from "node:test";
import { HttpCache, lifetime, mayKeep, type Kept, type Shelf, type Way } from "../src/cache";
import type { RawHeaders } from "../src/cors";

const at = Date.parse("Thu, 24 Dec 2026 12:00:00 GMT");
const way: Way = { site: "a.example", mode: "default", destination: "script" };
const url = new URL("https://cdn.example/app.js");

/** A cache whose server is this test, and its clock. */
function start(answers: ((headers: RawHeaders) => { status?: number; headers?: RawHeaders; body?: string; broken?: boolean })[], shelf: Shelf | null = null) {
  const asked: { url: string; headers: RawHeaders }[] = [];
  const clock = { now: at };
  const cache = new HttpCache(
    async (to, _method, _body, headers) => {
      const n = asked.push({ url: to.href, headers }) - 1;
      const said = answers[Math.min(n, answers.length - 1)](headers);
      await new Promise((resolve) => setTimeout(resolve, 5));
      const bytes = new TextEncoder().encode(said.body ?? "code");
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes);
          if (said.broken) controller.error(new Error("broken"));
          else controller.close();
        },
      });
      const status = said.status ?? 200;
      return { status, statusText: "", headers: said.headers ?? [], body: status === 304 ? null : body } as never;
    },
    shelf,
    () => clock.now,
  );
  const get = async (more: Partial<Way> = {}, headers: RawHeaders = [], method = "GET") => {
    const answer = await cache.request({ ...way, ...more }, url, method, null, headers);
    const text = await new Response(answer.body as BodyInit | null).text();
    await new Promise((resolve) => setTimeout(resolve, 1));
    return { text, status: answer.status, headers: answer.headers as RawHeaders };
  };
  return { cache, get, asked, clock };
}

test("answers say how long they are good", () => {
  const life = (...headers: RawHeaders): number => lifetime(headers, at);
  assert.equal(life(["Cache-Control", "public, max-age=60"]), 60_000);
  assert.equal(life(["Cache-Control", "no-cache, max-age=60"]), 0);
  assert.equal(life(["Expires", "Thu, 24 Dec 2026 12:01:00 GMT"]), 60_000);
  assert.equal(life(["Expires", "0"]), 0);
  assert.equal(life(["Date", "Thu, 24 Dec 2026 12:00:00 GMT"], ["Last-Modified", "Thu, 24 Dec 2026 02:00:00 GMT"]), 3_600_000);
  assert.equal(life(), 0);
  const may = (status: number, ...headers: RawHeaders): boolean => mayKeep(status, headers, at);
  assert.equal(may(200, ["cache-control", "max-age=60"]), true);
  assert.equal(may(200, ["cache-control", "no-store, max-age=60"]), false);
  assert.equal(may(200, ["cache-control", "max-age=60"], ["vary", "*"]), false);
  assert.equal(may(200, ["etag", '"x"']), true);
  assert.equal(may(200), false);
  assert.equal(may(404), false);
  assert.equal(may(404, ["cache-control", "max-age=60"]), true);
  assert.equal(may(302, ["cache-control", "max-age=60"]), false);
  assert.equal(may(500, ["cache-control", "max-age=60"]), false);
});

test("a fresh answer is given again, and a stale one asked about", async () => {
  const { get, asked, clock } = start([
    () => ({ headers: [["cache-control", "max-age=60"], ["etag", '"1"'], ["set-cookie", "a=1"]] }),
    (headers) => {
      assert.deepEqual(headers, [["If-None-Match", '"1"']]);
      return { status: 304, headers: [["cache-control", "max-age=30"], ["etag", '"1"'], ["set-cookie", "a=2"]] };
    },
    () => ({ body: "new" }),
  ]);
  const first = await get();
  assert.ok(first.headers.some(([name, value]) => name === "set-cookie" && value === "a=1"));
  clock.now += 10_000;
  const again = await get();
  assert.equal(again.text, "code");
  assert.ok(!again.headers.some(([name]) => name === "set-cookie"));
  assert.deepEqual(again.headers.find(([name]) => name === "age"), ["age", "10"]);
  assert.equal(asked.length, 1);
  clock.now += 60_000;
  const checked = await get();
  assert.deepEqual([checked.text, checked.status, asked.length], ["code", 200, 2]);
  assert.ok(checked.headers.some(([name, value]) => name === "set-cookie" && value === "a=2"));
  clock.now += 20_000;
  await get();
  assert.equal(asked.length, 2);
  // A reload asks all the same.
  await get({ mode: "reload" });
  assert.equal(asked.length, 3);
});

test("requests for the same thing wait for the first", async () => {
  const { get, asked } = start([() => ({ headers: [["cache-control", "max-age=60"]] })]);
  const all = await Promise.all(Array.from({ length: 20 }, () => get()));
  assert.ok(all.every(({ text }) => text === "code"));
  assert.equal(asked.length, 1);
  // Another site has its own.
  await get({ site: "b.example" });
  assert.equal(asked.length, 2);
});

test("what may not be kept is asked for each time", async () => {
  const { get, asked } = start([() => ({ headers: [["cache-control", "no-store"]] })]);
  await Promise.all([get(), get(), get()]);
  assert.equal(asked.length, 3);
  const own = start([() => ({ headers: [["cache-control", "max-age=60"]] })]);
  await own.get({}, [["Range", "bytes=0-1"]]);
  await own.get({ mode: "no-store" });
  await own.get();
  assert.equal(own.asked.length, 3);
  // A change there forgets what was kept.
  await own.get({}, [], "POST");
  await own.get();
  assert.equal(own.asked.length, 5);
});

test("an answer that broke off is not kept", async () => {
  const { get, asked } = start([() => ({ headers: [["cache-control", "max-age=60"]], broken: true }), () => ({ body: "whole" })]);
  await assert.rejects(get());
  assert.equal((await get()).text, "whole");
  assert.equal(asked.length, 2);
});

test("an answer that varies is for the same request alone", async () => {
  const { get, asked } = start([() => ({ headers: [["cache-control", "max-age=60"], ["vary", "Origin, Accept-Encoding"]] })]);
  await get({}, [["Origin", "https://a.example"]]);
  await get({}, [["Origin", "https://a.example"]]);
  assert.equal(asked.length, 1);
  await get({}, [["Origin", "https://b.example"]]);
  assert.equal(asked.length, 2);
});

test("parts of pages go on the shelf, what pages say does not", async () => {
  const kept = new Map<string, Kept>();
  const shelf: Shelf = {
    get: async (key) => kept.get(key) ?? null,
    put: (key, one) => void kept.set(key, one),
    drop: (key) => void kept.delete(key),
  };
  const long = (): { headers: RawHeaders } => ({ headers: [["cache-control", "max-age=86400"]] });
  const one = start([long], shelf);
  await one.get();
  await one.get({ destination: "" , site: "c.example" });
  assert.deepEqual([...kept.keys()], ["a.example https://cdn.example/app.js"]);
  const later = start([long], shelf);
  assert.equal((await later.get()).text, "code");
  assert.equal(later.asked.length, 0);
});
