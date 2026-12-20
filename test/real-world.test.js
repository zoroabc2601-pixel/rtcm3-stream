import { test } from "node:test";
import assert from "node:assert/strict";
import { RtcmDecoder, decodeMessage, encodeFrame } from "../src/index.js";

// Synthetic fixtures replicating shapes observed in real public captures
// (pyrtcm test logs incl. an igs-ip.net NTRIP capture, USCL00CHL0, and its
// MSM sample stream; capture data is not redistributed here). Validation
// run 2026-12-17: every CRC-valid frame in 12 files (345 frames) decoded
// with counts matching an independent CRC-24Q framing walk, and no
// diagnostic messages. See README "Honest limits".

class Bits {
  constructor() { this.bits = []; }
  u(value, n) {
    for (let i = n - 1; i >= 0; i--) this.bits.push(Math.floor(value / 2 ** i) % 2);
    return this;
  }
  bytes() {
    const out = new Uint8Array(Math.ceil(this.bits.length / 8));
    this.bits.forEach((bit, i) => { if (bit) out[i >> 3] |= 1 << (7 - (i & 7)); });
    return out;
  }
}

// MSM header with empty satellite/signal masks, as a station outside a
// constellation's footprint emits (NavIC MSM6/7 in the Chile NTRIP log).
function emptyMsm(messageNumber, epochMs) {
  return new Bits()
    .u(messageNumber, 12).u(0, 12) // DF002, DF003 station 0
    .u(epochMs, 30).u(1, 1).u(0, 3).u(0, 7) // epoch, multiple, IODS, reserved
    .u(1, 2).u(0, 2).u(0, 1).u(0, 3) // clock steering/external, smoothing
    .u(0, 64).u(0, 32) // satellite mask, signal mask (cell mask is empty)
    .bytes();
}

test("empty-mask MSM6/MSM7 decode to zero satellites and cells, not a diagnostic", () => {
  for (const [messageNumber, level] of [[1136, 6], [1137, 7]]) {
    const msg = decodeMessage(emptyMsm(messageNumber, 318945000));
    assert.equal(msg.type, "msm");
    assert.equal(msg.constellation, "NavIC");
    assert.equal(msg.msmLevel, level);
    assert.equal(msg.epochMs, 318945000);
    assert.deepEqual(msg.satelliteIds, []);
    assert.deepEqual(msg.cells, []);
  }
});

test("mixed real-world stream: garbage, SSR unknown, empty MSM, bad CRC resync", () => {
  const station = encodeFrame(new Bits().u(1006, 12).u(0, 12).u(0, 6)
    .u(1, 1).u(1, 1).u(1, 1).u(0, 1) // GPS/GLONASS/Galileo/ref indicators
    .u(38036455663, 38).u(0, 1).u(0, 1)
    .u((2 ** 38) - 1487973852, 38).u(0, 2)
    .u(51006391578, 38).u(0, 16).bytes());
  const ssr = encodeFrame(new Bits().u(1059, 12).u(0, 100).bytes());
  const empty = encodeFrame(emptyMsm(1137, 318945000));
  const corrupt = Uint8Array.from(encodeFrame(emptyMsm(1077, 1000)));
  corrupt[corrupt.length - 1] ^= 0xff; // break CRC
  const stream = Uint8Array.from([
    0, 0, 0, 0, // zero padding seen between frames in the MSM sample
    ...station, ...ssr, ...empty, ...corrupt, ...station,
  ]);
  const decoder = new RtcmDecoder();
  const msgs = [];
  for (let i = 0; i < stream.length; i += 7) msgs.push(...decoder.push(stream.subarray(i, i + 7)));
  assert.deepEqual(msgs.map((m) => m.messageNumber), [1006, 1059, 1137, 1006]);
  assert.equal(msgs[1].type, "unknown"); // SSR preserved verbatim
  assert.ok(Math.abs(msgs[0].ecef.x - 3803645.5663) < 1e-9);
  assert.equal(decoder.diagnostics.crcFailures, 1);
  assert.equal(decoder.diagnostics.diagnosticMessages, 0);
  assert.equal(decoder.diagnostics.bufferedBytes, 0);
});

test("antenna descriptor with embedded spaces survives verbatim (1008 shape)", () => {
  const bits = new Bits().u(1008, 12).u(0, 12);
  const descriptor = "SEPCHOKE_B3E6   SPKE";
  bits.u(descriptor.length, 8);
  for (const ch of descriptor) bits.u(ch.charCodeAt(0), 8);
  bits.u(0, 8); // setup ID
  bits.u(4, 8);
  for (const ch of "5856") bits.u(ch.charCodeAt(0), 8);
  const msg = decodeMessage(bits.bytes());
  assert.equal(msg.type, "antenna-descriptor");
  assert.equal(msg.antennaDescriptor, descriptor);
  assert.equal(msg.antennaSerialNumber, "5856");
});
