import { test } from "node:test";
import assert from "node:assert/strict";
import {
  crc24q,
  encodeFrame,
  parseFrame,
  decodeMessage,
  RtcmDecoder,
  encodeStationCoordinates,
  encodeGlonassCodePhaseBiases,
  lookupSignal,
  lockTimeBin402,
  lockTimeBin407,
  SIGNAL_TABLES,
} from "../src/index.js";

const hex = (s) => Uint8Array.from(s.match(/../g).map((b) => parseInt(b, 16)));
const toHex = (bytes) =>
  [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("").toUpperCase();
const approx = (actual, expected, tol = 1e-6) =>
  assert.ok(Math.abs(actual - expected) <= tol, `${actual} !~= ${expected}`);

// Independent bit-writer used only by the tests to construct payloads
// without going through the library's own encoders.
class Bits {
  constructor() {
    this.bits = [];
  }
  u(value, n) {
    for (let i = n - 1; i >= 0; i--) this.bits.push(Math.floor(value / 2 ** i) % 2);
    return this;
  }
  s(value, n) {
    return this.u(value < 0 ? value + 2 ** n : value, n);
  }
  str(text) {
    this.u(text.length, 8);
    for (const ch of text) this.u(ch.charCodeAt(0), 8);
    return this;
  }
  bytes() {
    const out = new Uint8Array(Math.ceil(this.bits.length / 8));
    this.bits.forEach((bit, i) => {
      if (bit) out[i >> 3] |= 1 << (7 - (i & 7));
    });
    return out;
  }
}

const FRAME_1005 = "D300133ED02A03B9B6ACAD2E8A0300042E08F6C76101F632B5";
const FRAME_1006 = "D300153EE02A03B9B6ACAD2E8A0300042E08F6C761013B6A974F61";
const FRAME_1230 = "D300084CE02A0A000AFFEC292F7B";
const FRAME_MSM4 =
  "D3003B43202A524121000000120800000000000020004000768C8E91002018003E8F06000000FA7D12013883F8AD0009C40061A8FF15A19E26896D745F50A02125";

test("crc24q check value for 123456789", () => {
  assert.equal(crc24q("123456789"), 0xcde703);
  assert.equal(crc24q(new TextEncoder().encode("123456789")), 0xcde703);
  assert.equal(crc24q(new Uint8Array(0)), 0);
});

test("encodeFrame/parseFrame round-trip and strict errors", () => {
  const payload = hex("3ED02A03");
  const frame = encodeFrame(payload);
  assert.equal(frame[0], 0xd3);
  const parsed = parseFrame(frame);
  assert.deepEqual([...parsed.payload], [...payload]);
  assert.equal(parsed.messageNumber, 1005);
  assert.equal(parsed.payloadLength, 4);
  assert.throws(() => parseFrame(hex("0000")), /minimum/);
  assert.throws(() => parseFrame(hex("D300013E000000")), /CRC/);
  const good = encodeFrame(payload);
  assert.throws(() => parseFrame(Uint8Array.from([...good, 0])), /trailing/);
  assert.throws(() => encodeFrame(new Uint8Array(1024)), /1023/);
});

test("1005 vector: station coordinates", () => {
  const [msg] = new RtcmDecoder().push(hex(FRAME_1005));
  assert.equal(msg.type, "station-coordinates");
  assert.equal(msg.messageNumber, 1005);
  assert.equal(msg.stationId, 42);
  approx(msg.ecef.x, -2700000.1234, 1e-9);
  approx(msg.ecef.y, 4300000.5678, 1e-9);
  approx(msg.ecef.z, 3850000.0001, 1e-9);
  assert.equal(msg.antennaHeight, null);
});

test("1006 vector: same coordinates plus antenna height", () => {
  const [msg] = new RtcmDecoder().push(hex(FRAME_1006));
  assert.equal(msg.messageNumber, 1006);
  assert.equal(msg.stationId, 42);
  approx(msg.ecef.x, -2700000.1234, 1e-9);
  approx(msg.antennaHeight, 1.521, 1e-9);
});

test("station encoder round-trips and reproduces the 1005/1006 vectors", () => {
  const base = {
    stationId: 42,
    ecef: { x: -2700000.1234, y: 4300000.5678, z: 3850000.0001 },
  };
  // Flags in the constructed vectors: read them back and re-encode exactly.
  const [decoded] = new RtcmDecoder().push(hex(FRAME_1005));
  const payload = encodeStationCoordinates({ ...base, ...decoded, ecef: decoded.ecef });
  assert.equal(toHex(encodeFrame(payload)), FRAME_1005);

  const [decoded6] = new RtcmDecoder().push(hex(FRAME_1006));
  const payload6 = encodeStationCoordinates({ ...decoded6, ecef: decoded6.ecef });
  assert.equal(toHex(encodeFrame(payload6)), FRAME_1006);

  const rt = decodeMessage(
    encodeStationCoordinates({
      stationId: 7,
      itrfYear: 20,
      gpsIndicator: true,
      galileoIndicator: true,
      referenceStationIndicator: true,
      singleReceiverOscillator: true,
      quarterCycleIndicator: 2,
      x: 1.2345,
      y: -2.3456,
      z: 3.4567,
      antennaHeight: 0.5,
    }),
  );
  assert.equal(rt.messageNumber, 1006);
  assert.equal(rt.stationId, 7);
  assert.equal(rt.itrfYear, 20);
  assert.equal(rt.gpsIndicator, true);
  assert.equal(rt.glonassIndicator, false);
  assert.equal(rt.quarterCycleIndicator, 2);
  approx(rt.ecef.y, -2.3456, 1e-9);
  approx(rt.antennaHeight, 0.5, 1e-9);
  assert.throws(() => encodeStationCoordinates({ x: 1e12, y: 0, z: 0 }), /38 signed/);
});

test("1230 vector: GLONASS code-phase biases", () => {
  const [msg] = new RtcmDecoder().push(hex(FRAME_1230));
  assert.equal(msg.type, "glonass-code-phase-biases");
  assert.equal(msg.stationId, 42);
  assert.equal(msg.codePhaseBiasAligned, false);
  assert.equal(msg.mask, 0b1010);
  approx(msg.biases.l1Ca.meters, 0.2, 1e-9);
  assert.equal(msg.biases.l1P.present, false);
  assert.equal(msg.biases.l1P.meters, null);
  approx(msg.biases.l2Ca.meters, -0.4, 1e-9);
  assert.equal(msg.biases.l2P.present, false);
});

test("1230 encoder round-trip incl. unavailable bias", () => {
  const payload = encodeGlonassCodePhaseBiases({
    stationId: 42,
    biases: { l1Ca: 0.2, l2Ca: -0.4 },
  });
  assert.equal(toHex(encodeFrame(payload)), FRAME_1230);

  const rt = decodeMessage(
    encodeGlonassCodePhaseBiases({
      stationId: 9,
      codePhaseBiasAligned: true,
      biases: { l1Ca: null, l1P: -1.0, l2P: 2.5 },
    }),
  );
  assert.equal(rt.codePhaseBiasAligned, true);
  assert.equal(rt.mask, 0b1101);
  assert.equal(rt.biases.l1Ca.present, true);
  assert.equal(rt.biases.l1Ca.raw, -32768);
  assert.equal(rt.biases.l1Ca.meters, null);
  approx(rt.biases.l1P.meters, -1.0, 1e-9);
  assert.equal(rt.biases.l2Ca.present, false);
  approx(rt.biases.l2P.meters, 2.5, 1e-9);
});

test("MSM4 1074 vector: header, masks, cells, reconstructed ranges", () => {
  const [msg] = new RtcmDecoder().push(hex(FRAME_MSM4));
  assert.equal(msg.type, "msm");
  assert.equal(msg.constellation, "GPS");
  assert.equal(msg.msmLevel, 4);
  assert.equal(msg.stationId, 42);
  assert.equal(msg.epochMs, 345000000);
  assert.equal(msg.epoch.millisecondsOfWeek, 345000000);
  assert.deepEqual(msg.satelliteIds, [3, 6, 12]);
  assert.deepEqual(
    msg.signals.map((s) => [s.id, s.rinexSuffix]),
    [
      [2, "1C"],
      [17, "2X"],
    ],
  );
  assert.equal(msg.cells.length, 5);
  assert.deepEqual(
    msg.cells.map((c) => [c.satelliteId, c.signalId]),
    [
      [3, 2],
      [3, 17],
      [6, 2],
      [12, 2],
      [12, 17],
    ],
  );
  approx(msg.cells[0].pseudorangeM, 21135386.158, 0.001);
  approx(msg.cells[0].phaseRangeM, 21135379.457, 0.001);
  assert.equal(msg.cells[2].halfCycleAmbiguity, true);
  assert.equal(msg.cells[0].halfCycleAmbiguity, false);
  assert.equal(msg.cells[0].cnrDbHz, 45);
  assert.equal(msg.satellites[0].roughRangeMs, 70.5);
});

test("stream split at every byte boundary yields the same message", () => {
  const frame = hex(FRAME_MSM4);
  for (let split = 0; split <= frame.length; split++) {
    const decoder = new RtcmDecoder();
    const out = [...decoder.push(frame.subarray(0, split)), ...decoder.push(frame.subarray(split))];
    assert.equal(out.length, 1, `split ${split}`);
    assert.equal(out[0].messageNumber, 1074);
    assert.equal(decoder.diagnostics.framesDecoded, 1);
    assert.equal(decoder.diagnostics.bufferedBytes, 0);
  }
  // Byte-at-a-time too.
  const decoder = new RtcmDecoder();
  let out = [];
  for (const byte of hex(FRAME_1005)) out = out.concat(decoder.push(Uint8Array.of(byte)));
  assert.equal(out.length, 1);
  assert.equal(out[0].stationId, 42);
});

test("garbage and corrupt CRC recovery resyncs to the next valid frame", () => {
  const corrupt = hex(FRAME_1005);
  corrupt[corrupt.length - 1] ^= 0xff; // break the CRC
  const stream = Uint8Array.from([
    0x00, 0x11, 0x22, // leading garbage
    ...corrupt,
    0xd3, 0xff, 0xff, // false candidate with reserved bits set
    ...hex(FRAME_1230),
    ...hex(FRAME_1006),
  ]);
  const decoder = new RtcmDecoder();
  const out = decoder.push(stream);
  assert.deepEqual(
    out.map((m) => m.messageNumber),
    [1230, 1006],
  );
  const d = decoder.diagnostics;
  assert.equal(d.framesDecoded, 2);
  assert.ok(d.crcFailures >= 1);
  assert.ok(d.garbageBytesDiscarded > 0);
  assert.equal(d.bufferedBytes, 0);
});

test("valid frame embedded after a false candidate is recovered", () => {
  // A false 0xD3 whose declared length swallows the start of the real frame;
  // CRC failure must resume one byte later and find the real preamble.
  const real = hex(FRAME_1230);
  const stream = Uint8Array.from([0xd3, 0x00, 0x08, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, ...real]);
  const out = new RtcmDecoder().push(stream);
  assert.deepEqual(
    out.map((m) => m.messageNumber),
    [1230],
  );
});

test("unknown message types are preserved verbatim", () => {
  const payload = new Bits().u(1019, 12).u(0xabc, 12).u(0x1234, 16).bytes();
  const [msg] = new RtcmDecoder().push(encodeFrame(payload));
  assert.equal(msg.type, "unknown");
  assert.equal(msg.messageNumber, 1019);
  assert.deepEqual([...msg.payload], [...payload]);
  // Legacy observation message 1004 is likewise preserved, not decoded.
  const legacy = decodeMessage(new Bits().u(1004, 12).u(0, 20).bytes());
  assert.equal(legacy.type, "unknown");
  assert.equal(legacy.messageNumber, 1004);
});

test("truncated payloads produce diagnostics, never throw", () => {
  const short1005 = parseFrame(hex(FRAME_1005)).payload.subarray(0, 10);
  const msg = decodeMessage(short1005);
  assert.equal(msg.type, "diagnostic");
  assert.equal(msg.messageNumber, 1005);
  assert.equal(msg.diagnostic.code, "truncated-payload");

  assert.equal(decodeMessage(new Uint8Array(0)).type, "diagnostic");
  assert.equal(decodeMessage(Uint8Array.of(0x3e)).messageNumber, null);

  const shortMsm = parseFrame(hex(FRAME_MSM4)).payload.subarray(0, 30);
  const msmMsg = decodeMessage(shortMsm);
  assert.equal(msmMsg.type, "diagnostic");
  assert.equal(msmMsg.messageNumber, 1074);

  // And through the stream decoder, a truncated-but-CRC-valid frame does not
  // stop later frames.
  const decoder = new RtcmDecoder();
  const out = decoder.push(
    Uint8Array.from([...encodeFrame(short1005), ...hex(FRAME_1230)]),
  );
  assert.deepEqual(
    out.map((m) => m.type),
    ["diagnostic", "glonass-code-phase-biases"],
  );
  assert.equal(decoder.diagnostics.diagnosticMessages, 1);
});

test("1007/1008 antenna descriptor and serial, incl. empty strings", () => {
  const p1007 = new Bits().u(1007, 12).u(42, 12).str("LEIAR25.R4").u(3, 8).bytes();
  const m1007 = decodeMessage(p1007);
  assert.equal(m1007.type, "antenna-descriptor");
  assert.equal(m1007.antennaDescriptor, "LEIAR25.R4");
  assert.equal(m1007.antennaSetupId, 3);
  assert.equal(m1007.antennaSerialNumber, null);

  const p1008 = new Bits().u(1008, 12).u(42, 12).str("").u(0, 8).str("SN123").bytes();
  const m1008 = decodeMessage(p1008);
  assert.equal(m1008.antennaDescriptor, "");
  assert.equal(m1008.antennaSerialNumber, "SN123");
});

test("1033 receiver/antenna descriptors", () => {
  const payload = new Bits()
    .u(1033, 12)
    .u(42, 12)
    .str("TRM59800.00")
    .u(1, 8)
    .str("ANT-SN")
    .str("TRIMBLE NETR9")
    .str("5.37")
    .str("REC-SN")
    .bytes();
  const msg = decodeMessage(payload);
  assert.equal(msg.type, "receiver-antenna-descriptors");
  assert.equal(msg.stationId, 42);
  assert.equal(msg.antennaDescriptor, "TRM59800.00");
  assert.equal(msg.antennaSetupId, 1);
  assert.equal(msg.antennaSerialNumber, "ANT-SN");
  assert.equal(msg.receiverTypeDescriptor, "TRIMBLE NETR9");
  assert.equal(msg.receiverFirmwareVersion, "5.37");
  assert.equal(msg.receiverSerialNumber, "REC-SN");
});

test("descriptor count overrunning the payload is a diagnostic", () => {
  const payload = new Bits().u(1007, 12).u(42, 12).u(200, 8).u(0x41, 8).bytes();
  const msg = decodeMessage(payload);
  assert.equal(msg.type, "diagnostic");
  assert.equal(msg.diagnostic.code, "invalid-descriptor-count");
});

// Construct an MSM payload with the test bit-writer. masks are arrays of ids.
function buildMsm({ messageNumber, stationId = 42, epoch = 0, satellites, signals, cells, satFields, cellFields }) {
  const b = new Bits();
  b.u(messageNumber, 12).u(stationId, 12).u(epoch, 30);
  b.u(0, 1).u(0, 3).u(0, 7).u(0, 2).u(0, 2).u(0, 1).u(0, 3); // flags/reserved
  for (let id = 1; id <= 64; id++) b.u(satellites.includes(id) ? 1 : 0, 1);
  for (let id = 1; id <= 32; id++) b.u(signals.includes(id) ? 1 : 0, 1);
  for (const sat of satellites) {
    for (const sig of signals) b.u(cells.some(([s, g]) => s === sat && g === sig) ? 1 : 0, 1);
  }
  for (const [values, bits, signed] of satFields) {
    for (const v of values) signed ? b.s(v, bits) : b.u(v, bits);
  }
  for (const [values, bits, signed] of cellFields) {
    for (const v of values) signed ? b.s(v, bits) : b.u(v, bits);
  }
  return b.bytes();
}

test("MSM7 constructed vector: unavailable codes, CNR scale, phase rate", () => {
  // GPS MSM7, 1 satellite (5), signals 2 (1C) and 24 (5X), both cells active.
  const payload = buildMsm({
    messageNumber: 1077,
    epoch: 100000000,
    satellites: [5],
    signals: [2, 24],
    cells: [
      [5, 2],
      [5, 24],
    ],
    satFields: [
      [[70], 8, false], // DF397
      [[9], 4, false], // extended info
      [[512], 10, false], // DF398 -> rough 70.5 ms
      [[-800], 14, true], // DF399 rough rate m/s
    ],
    cellFields: [
      [[100000, -524288], 20, true], // DF405, second unavailable
      [[2000000, -8388608], 24, true], // DF406, second unavailable
      [[100, 704], 10, false], // DF407 lock
      [[0, 1], 1, false], // DF420
      [[720, 0], 10, false], // DF408 CNR raw; 720/16 = 45 dB-Hz, 0 unavailable
      [[12345, -16384], 15, true], // DF404 fine rate; second unavailable
    ],
  });
  const msg = decodeMessage(payload);
  assert.equal(msg.type, "msm");
  assert.equal(msg.msmLevel, 7);
  assert.equal(msg.satellites[0].extendedInfo, 9);
  assert.equal(msg.satellites[0].roughPhaseRangeRateMps, -800);

  const [c1, c2] = msg.cells;
  approx(c1.pseudorangeM, (70.5 + 100000 * 2 ** -29) * 299792.458, 1e-6);
  approx(c1.phaseRangeM, (70.5 + 2000000 * 2 ** -31) * 299792.458, 1e-6);
  assert.equal(c1.cnrDbHz, 45);
  approx(c1.phaseRangeRateMps, -800 + 12345 * 0.0001, 1e-9);
  assert.deepEqual(c1.lockTime, { indicator: 100, minMs: 144, maxMsExclusive: 148 });

  assert.equal(c2.pseudorangeM, null);
  assert.equal(c2.finePseudorangeRaw, -524288);
  assert.equal(c2.phaseRangeM, null);
  assert.equal(c2.cnrDbHz, null);
  assert.equal(c2.phaseRangeRateMps, null);
  assert.equal(c2.halfCycleAmbiguity, true);
  assert.deepEqual(c2.lockTime, { indicator: 704, minMs: 67108864, maxMsExclusive: null });
});

test("MSM5 phase rate and MSM1/2/3 compact layouts", () => {
  const msm5 = decodeMessage(
    buildMsm({
      messageNumber: 1095, // Galileo MSM5
      epoch: 5000,
      satellites: [11],
      signals: [2],
      cells: [[11, 2]],
      satFields: [
        [[80], 8, false],
        [[0], 4, false],
        [[0], 10, false],
        [[300], 14, true],
      ],
      cellFields: [
        [[0], 15, true],
        [[0], 22, true],
        [[5], 4, false],
        [[0], 1, false],
        [[40], 6, false],
        [[-5000], 15, true],
      ],
    }),
  );
  assert.equal(msm5.constellation, "Galileo");
  assert.equal(msm5.cells[0].rinexSuffix, "1C");
  approx(msm5.cells[0].pseudorangeM, 80 * 299792.458, 1e-6);
  approx(msm5.cells[0].phaseRangeRateMps, 300 - 0.5, 1e-9);

  // MSM1: code only, no rough integer -> range cannot be reconstructed.
  const msm1 = decodeMessage(
    buildMsm({
      messageNumber: 1071,
      satellites: [3],
      signals: [2],
      cells: [[3, 2]],
      satFields: [[[512], 10, false]],
      cellFields: [[[1000], 15, true]],
    }),
  );
  assert.equal(msm1.cells[0].pseudorangeM, null);
  assert.equal(msm1.cells[0].finePseudorangeRaw, 1000);
  assert.equal(msm1.cells[0].phaseRangeM, null);
  assert.equal(msm1.cells[0].halfCycleAmbiguity, null);
  assert.equal(msm1.satellites[0].roughRangeMs, null);
  assert.equal(msm1.satellites[0].roughRangeModuloMs, 0.5);

  // MSM2: phase only. MSM3: both, still no rough integer.
  const msm2 = decodeMessage(
    buildMsm({
      messageNumber: 1072,
      satellites: [3],
      signals: [2],
      cells: [[3, 2]],
      satFields: [[[512], 10, false]],
      cellFields: [
        [[20000], 22, true],
        [[6], 4, false],
        [[1], 1, false],
      ],
    }),
  );
  assert.equal(msm2.cells[0].finePhaseRangeRaw, 20000);
  assert.equal(msm2.cells[0].halfCycleAmbiguity, true);
  assert.deepEqual(msm2.cells[0].lockTime, { indicator: 6, minMs: 1024, maxMsExclusive: 2048 });

  const msm3 = decodeMessage(
    buildMsm({
      messageNumber: 1123, // BeiDou MSM3
      satellites: [20],
      signals: [2],
      cells: [[20, 2]],
      satFields: [[[0], 10, false]],
      cellFields: [
        [[-16384], 15, true], // DF400 unavailable
        [[-2097152], 22, true], // DF401 unavailable
        [[0], 4, false],
        [[0], 1, false],
      ],
    }),
  );
  assert.equal(msm3.constellation, "BeiDou");
  assert.equal(msm3.cells[0].rinexSuffix, "2I");
  assert.equal(msm3.cells[0].pseudorangeM, null);
  assert.equal(msm3.cells[0].phaseRangeM, null);

  // MSM6: high resolution, no rate fields.
  const msm6 = decodeMessage(
    buildMsm({
      messageNumber: 1116, // QZSS MSM6
      satellites: [1],
      signals: [17],
      cells: [[1, 17]],
      satFields: [
        [[255], 8, false], // DF397 unavailable
        [[100], 10, false],
      ],
      cellFields: [
        [[5000], 20, true],
        [[6000], 24, true],
        [[63], 10, false],
        [[0], 1, false],
        [[16], 10, false],
      ],
    }),
  );
  assert.equal(msm6.constellation, "QZSS");
  assert.equal(msm6.cells[0].rinexSuffix, "2X");
  assert.equal(msm6.satellites[0].roughRangeIntegerMs, null);
  assert.equal(msm6.cells[0].pseudorangeM, null); // rough integer unavailable
  assert.equal(msm6.cells[0].cnrDbHz, 1);
  assert.equal(msm6.cells[0].phaseRangeRateMps, null);
});

test("GLONASS MSM epoch splits into day + milliseconds of day", () => {
  const epoch = 3 * 2 ** 27 + 45000000;
  const msg = decodeMessage(
    buildMsm({
      messageNumber: 1084,
      epoch,
      satellites: [7],
      signals: [2],
      cells: [[7, 2]],
      satFields: [
        [[70], 8, false],
        [[0], 10, false],
      ],
      cellFields: [
        [[0], 15, true],
        [[0], 22, true],
        [[1], 4, false],
        [[0], 1, false],
        [[38], 6, false],
      ],
    }),
  );
  assert.equal(msg.constellation, "GLONASS");
  assert.equal(msg.epoch.kind, "glonass-day-and-milliseconds");
  assert.equal(msg.epoch.dayOfWeek, 3);
  assert.equal(msg.epoch.millisecondsOfDay, 45000000);
  assert.equal(msg.epochMs, null);
  assert.equal(msg.cells[0].rinexSuffix, "1C");
  assert.equal(msg.cells[0].frequencyMHz, null); // FDMA channel dependent
});

test("all MSM families 1071-1137 dispatch with the right constellation/level", () => {
  const expected = {
    107: "GPS",
    108: "GLONASS",
    109: "Galileo",
    110: "SBAS",
    111: "QZSS",
    112: "BeiDou",
    113: "NavIC",
  };
  for (const [prefix, constellation] of Object.entries(expected)) {
    for (let level = 1; level <= 7; level++) {
      const messageNumber = Number(prefix) * 10 + level;
      // Empty masks: header only, zero satellites/signals/cells.
      const msg = decodeMessage(
        buildMsm({
          messageNumber,
          satellites: [],
          signals: [],
          cells: [],
          satFields: [],
          cellFields: [],
        }),
      );
      assert.equal(msg.type, "msm", `${messageNumber}`);
      assert.equal(msg.constellation, constellation);
      assert.equal(msg.msmLevel, level);
      assert.equal(msg.cells.length, 0);
    }
  }
});

test("signal tables cover common signals; unknown IDs preserved", () => {
  assert.equal(lookupSignal("GPS", 2).rinexSuffix, "1C");
  assert.equal(lookupSignal("GPS", 17).rinexSuffix, "2X");
  assert.equal(lookupSignal("Galileo", 22).rinexSuffix, "5I");
  assert.equal(lookupSignal("BeiDou", 30).rinexSuffix, "1D");
  assert.equal(lookupSignal("QZSS", 24).rinexSuffix, "5X");
  assert.equal(lookupSignal("SBAS", 2).rinexSuffix, "1C");
  assert.equal(lookupSignal("NavIC", 22).rinexSuffix, "5A");
  assert.deepEqual(lookupSignal("GPS", 1), {
    id: 1,
    rinexSuffix: null,
    name: null,
    frequencyMHz: null,
  });
  for (const table of Object.values(SIGNAL_TABLES)) {
    for (const id of Object.keys(table)) {
      assert.ok(Number(id) >= 1 && Number(id) <= 32);
    }
  }
  // Unknown signal ID inside an MSM message is kept, not dropped.
  const msg = decodeMessage(
    buildMsm({
      messageNumber: 1074,
      satellites: [3],
      signals: [1],
      cells: [[3, 1]],
      satFields: [
        [[70], 8, false],
        [[0], 10, false],
      ],
      cellFields: [
        [[0], 15, true],
        [[0], 22, true],
        [[1], 4, false],
        [[0], 1, false],
        [[30], 6, false],
      ],
    }),
  );
  assert.equal(msg.cells[0].signalId, 1);
  assert.equal(msg.cells[0].rinexSuffix, null);
  approx(msg.cells[0].pseudorangeM, 70 * 299792.458, 1e-6);
});

test("lock-time bins DF402 and DF407", () => {
  assert.deepEqual(lockTimeBin402(0), { indicator: 0, minMs: 0, maxMsExclusive: 32 });
  assert.deepEqual(lockTimeBin402(1), { indicator: 1, minMs: 32, maxMsExclusive: 64 });
  assert.deepEqual(lockTimeBin402(14), {
    indicator: 14,
    minMs: 262144,
    maxMsExclusive: 524288,
  });
  assert.deepEqual(lockTimeBin402(15), { indicator: 15, minMs: 524288, maxMsExclusive: null });
  assert.throws(() => lockTimeBin402(16), RangeError);

  assert.deepEqual(lockTimeBin407(0), { indicator: 0, minMs: 0, maxMsExclusive: 1 });
  assert.deepEqual(lockTimeBin407(63), { indicator: 63, minMs: 63, maxMsExclusive: 64 });
  assert.deepEqual(lockTimeBin407(64), { indicator: 64, minMs: 64, maxMsExclusive: 66 });
  assert.deepEqual(lockTimeBin407(100), { indicator: 100, minMs: 144, maxMsExclusive: 148 });
  assert.deepEqual(lockTimeBin407(704), {
    indicator: 704,
    minMs: 67108864,
    maxMsExclusive: null,
  });
  assert.equal(lockTimeBin407(705).reserved, true);
  assert.equal(lockTimeBin407(705).minMs, null);
  assert.throws(() => lockTimeBin407(1024), RangeError);
});

test("diagnostics counters and reset", () => {
  const decoder = new RtcmDecoder();
  const unknown = encodeFrame(new Bits().u(1019, 12).u(0, 12).bytes());
  decoder.push(Uint8Array.from([9, 9, ...hex(FRAME_1005), ...unknown]));
  decoder.push(hex(FRAME_1230).subarray(0, 5)); // incomplete, stays buffered
  const d = decoder.diagnostics;
  assert.equal(d.framesDecoded, 2);
  assert.equal(d.unknownMessages, 1);
  assert.equal(d.garbageBytesDiscarded, 2);
  assert.equal(d.bufferedBytes, 5);
  decoder.reset();
  assert.equal(decoder.diagnostics.framesDecoded, 0);
  assert.equal(decoder.diagnostics.bufferedBytes, 0);
});
