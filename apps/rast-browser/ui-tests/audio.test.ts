import { test } from "node:test";
import assert from "node:assert/strict";
import { AUDIO_TYPE, LEAD, MAX_AHEAD, audioSupported, isAudioFrame, nextStart } from "../src/apps/rastbrowser/audio";
import { startMessage } from "../src/apps/rastbrowser/session";
import { parseFrame } from "../src/apps/rastbrowser/video";

function frame(type: number, payload = 2): ArrayBuffer {
  const buffer = new ArrayBuffer(14 + payload);
  new DataView(buffer).setUint8(0, type);
  return buffer;
}

test("audio frames are told apart from video frames", () => {
  assert.equal(isAudioFrame(frame(AUDIO_TYPE)), true);
  assert.equal(isAudioFrame(frame(1)), false);
  assert.equal(isAudioFrame(frame(AUDIO_TYPE, 0)), false, "a header alone");
  assert.equal(parseFrame(frame(AUDIO_TYPE)), null, "the video path refuses audio");
});

test("chunks play back to back, start after a gap, and skip when far ahead", () => {
  assert.equal(nextStart(10, 0), 10 + LEAD, "the first chunk");
  assert.equal(nextStart(10, 10.04), 10.04, "right after the one before");
  assert.equal(nextStart(10, 9.9), 10 + LEAD, "after a gap");
  assert.equal(nextStart(10, 10 + MAX_AHEAD + 0.01), null, "too far ahead");
});

test("the start asks for sound only when the browser can play it", () => {
  assert.equal(audioSupported(), false, "node has no AudioDecoder");
  assert.equal(JSON.parse(startMessage({ width: 800, height: 600 })).audio, false);
  assert.equal(JSON.parse(startMessage({ width: 800, height: 600 }, 1, true)).audio, true);
});
