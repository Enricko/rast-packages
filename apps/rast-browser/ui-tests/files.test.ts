import { test } from "node:test";
import assert from "node:assert/strict";
import { CHOOSER_MAX_BYTES, IN_FLIGHT, PIECE, PIECE_TYPE, chooserFailure, createUploadSender, deviceFilesFit, downloadStatus, parseDownload } from "../src/apps/rastbrowser/files";
import { parseServerMessage } from "../src/apps/rastbrowser/session";

test("download messages are checked and read as lines for people", () => {
  assert.equal(parseDownload({ id: "", state: "done" }), null);
  assert.equal(parseDownload({ id: "a", state: "exploded" }), null);
  const item = parseDownload({ id: "a", name: "report.pdf", state: "downloading", received: 1024 * 1024, total: 4 * 1024 * 1024 })!;
  assert.equal(downloadStatus(item), "Downloading · 1.0 MiB of 4.0 MiB");
  assert.equal(downloadStatus({ ...item, state: "saving", received: 1, total: 4 }), "Saving to Downloads · 25%");
  assert.equal(downloadStatus({ ...item, state: "done", total: 2048 }), "In Downloads · 2.0 KiB");
  assert.equal(downloadStatus({ ...item, state: "failed", code: "quota" }), "Your storage is full. Free some space, then download it again.");
  assert.equal(parseDownload({ id: "a", state: "done", name: "x".repeat(400), received: -5 })!.name.length, 255);
  assert.equal(parseDownload({ id: "a", state: "done", received: -5 })!.received, 0);
});

test("chooser messages carry a whole id", () => {
  assert.deepEqual(parseServerMessage(JSON.stringify({ type: "chooser", id: 3, multiple: true, accept: ".pdf" })), { type: "chooser", id: 3, multiple: true, accept: ".pdf" });
  assert.equal(parseServerMessage(JSON.stringify({ type: "chooser", id: 1.5 })), null);
  assert.equal(parseServerMessage(JSON.stringify({ type: "chooser", id: 0 })), null);
  assert.deepEqual(parseServerMessage(JSON.stringify({ type: "chooser.closed", id: 3, done: false, code: "too_large" })), { type: "chooser.closed", id: 3, done: false, code: "too_large" });
  assert.deepEqual(parseServerMessage(JSON.stringify({ type: "upload.progress", id: 3, received: 10, total: 20 })), { type: "upload.progress", id: 3, received: 10, total: 20 });
  assert.equal(parseServerMessage(JSON.stringify({ type: "download", id: "g", state: "done", name: "a" }))?.type, "download");
  assert.match(chooserFailure("too_large"), /2 GB/);
  assert.match(chooserFailure("anything"), /Choose them again/);
});

test("the device's files fit one chooser or say why not", () => {
  assert.equal(deviceFilesFit([], true), "too_many_files");
  assert.equal(deviceFilesFit([{ size: 1 }, { size: 1 }], false), "too_many_files");
  assert.equal(deviceFilesFit(Array.from({ length: 101 }, () => ({ size: 1 })), true), "too_many_files");
  assert.equal(deviceFilesFit([{ size: CHOOSER_MAX_BYTES }, { size: 1 }], true), "too_large");
  assert.equal(deviceFilesFit([{ size: 5 }], false), "ok");
});

test("the device's bytes go in order, in pieces, paced by the acknowledgements", async () => {
  const a = new Uint8Array(PIECE * 3 + 10).map((_, i) => i % 251);
  const b = new Uint8Array(0);
  const c = new Uint8Array(PIECE * 3).map((_, i) => (i * 7) % 253);
  const sent: Uint8Array[] = [];
  const sender = createUploadSender(9, [new Blob([a]), new Blob([b]), new Blob([c])], (data) => {
    sent.push(data);
    return true;
  });
  const settle = async () => {
    for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 1));
  };
  await settle();
  // Pieces go until IN_FLIGHT bytes wait for their acknowledgement.
  const waiting = sent.reduce((sum, m) => sum + m.length - 5, 0);
  assert.ok(waiting >= IN_FLIGHT && waiting < IN_FLIGHT + PIECE, String(waiting));
  for (const m of sent) {
    assert.equal(m[0], PIECE_TYPE);
    assert.equal(new DataView(m.buffer).getUint32(1), 9);
  }
  let acked = 0;
  for (let round = 0; round < 10; round++) {
    acked = sent.reduce((sum, m) => sum + m.length - 5, 0);
    sender.acked(acked);
    await settle();
  }
  const bytes = Buffer.concat(sent.map((m) => m.subarray(5)));
  assert.deepEqual(bytes, Buffer.concat([a, c]));
  // A piece never crosses into the next file.
  assert.equal(sent[3].length - 5, 10);
  // Stopped: nothing more.
  const more: Uint8Array[] = [];
  const stopped = createUploadSender(1, [new Blob([c])], (data) => {
    more.push(data);
    return true;
  });
  stopped.stop();
  await settle();
  stopped.acked(PIECE * 4);
  await settle();
  assert.ok(more.length <= 1);
  // The socket gone: the sender stops by itself.
  let tries = 0;
  createUploadSender(1, [new Blob([c])], () => {
    tries += 1;
    return false;
  });
  await settle();
  assert.equal(tries, 1);
});
