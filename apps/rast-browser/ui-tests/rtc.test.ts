import { test } from "node:test";
import assert from "node:assert/strict";
import { chooseR, median, rtcSupported, selectedRtt, withoutCandidates } from "../src/apps/rastbrowser/rtc";

test("the median of the round trips", () => {
  assert.equal(median([]), null);
  assert.equal(median([30]), 30);
  assert.equal(median([90, 10, 60]), 60);
  assert.equal(median([10, 20, 30, 40]), 25);
});

test("R is used only when clearly quicker than the WebSocket", () => {
  assert.equal(chooseR(5, [60, 62, 90]), true, "LAN against the Tunnel");
  assert.equal(chooseR(55, [60, 62, 90]), false, "about the same");
  assert.equal(chooseR(120, [60, 62, 90]), false, "a relayed path");
  assert.equal(chooseR(null, [60]), false, "no round trip yet");
  assert.equal(chooseR(5, []), true, "nothing measured on W");
});

test("the round trip comes from the pair in use", () => {
  const reports = [
    { id: "T1", type: "transport", selectedCandidatePairId: "P2" },
    { id: "P1", type: "candidate-pair", state: "succeeded", nominated: false, currentRoundTripTime: 0.5 },
    { id: "P2", type: "candidate-pair", state: "succeeded", nominated: true, currentRoundTripTime: 0.004 },
  ];
  assert.equal(selectedRtt(reports), 4);
  assert.equal(selectedRtt([{ id: "P", type: "candidate-pair", state: "succeeded", nominated: true, currentRoundTripTime: 0.012 }]), 12);
  assert.equal(selectedRtt([{ id: "P", type: "candidate-pair", state: "in-progress" }]), null);
});

test("node has no WebRTC: the window stays on the WebSocket", () => {
  assert.equal(rtcSupported(), false);
});

test("the answer goes without this window's candidates", () => {
  const sdp = "v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=candidate:1 1 udp 1 abc.local 5000 typ host\r\na=end-of-candidates\r\na=recvonly\r\n";
  assert.equal(withoutCandidates(sdp), "v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=recvonly\r\n");
});
