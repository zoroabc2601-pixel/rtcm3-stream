// rtcm3-stream — zero-dependency RTCM 3.x GNSS correction stream decoder.
// Layouts follow RTCM 10403.x message definitions for the supported subset:
// station coordinates (1005/1006), descriptors (1007/1008/1033), GLONASS
// code-phase biases (1230) and Multiple Signal Messages (1071-1137).

export const PREAMBLE = 0xd3;
export const SPEED_OF_LIGHT_M_PER_MS = 299792.458;

// ---------------------------------------------------------------------------
// CRC-24Q (polynomial 0x1864CFB, init 0, no reflection, no final XOR)
// ---------------------------------------------------------------------------

function toBytes(input, name = "bytes") {
  if (typeof input === "string") return new TextEncoder().encode(input);
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  if (Array.isArray(input)) return Uint8Array.from(input);
  throw new TypeError(`${name} must be a Uint8Array, ArrayBuffer, number[] or string`);
}

/** CRC-24Q of `bytes`. Check value: crc24q("123456789") === 0xCDE703. */
export function crc24q(input) {
  const bytes = toBytes(input);
  let crc = 0;
  for (let i = 0; i < bytes.length; i++) {
    crc ^= bytes[i] << 16;
    for (let j = 0; j < 8; j++) {
      crc <<= 1;
      if (crc & 0x1000000) crc ^= 0x1864cfb;
    }
  }
  return crc & 0xffffff;
}

// ---------------------------------------------------------------------------
// Framing: 0xD3 | 6 reserved bits + 10-bit payload length | payload | CRC-24Q
// ---------------------------------------------------------------------------

/** Wrap a payload (<= 1023 bytes) in a complete RTCM 3 frame. */
export function encodeFrame(payloadInput) {
  const payload = toBytes(payloadInput, "payload");
  if (payload.length > 1023) {
    throw new RangeError(`payload is ${payload.length} bytes; RTCM 3 length field caps at 1023`);
  }
  const frame = new Uint8Array(payload.length + 6);
  frame[0] = PREAMBLE;
  frame[1] = (payload.length >> 8) & 0x03;
  frame[2] = payload.length & 0xff;
  frame.set(payload, 3);
  const crc = crc24q(frame.subarray(0, payload.length + 3));
  frame[payload.length + 3] = (crc >> 16) & 0xff;
  frame[payload.length + 4] = (crc >> 8) & 0xff;
  frame[payload.length + 5] = crc & 0xff;
  return frame;
}

/**
 * Parse exactly one complete frame. Throws on a bad preamble, non-zero
 * reserved bits, truncation, trailing bytes, or a CRC mismatch. For noisy
 * streams use RtcmDecoder, which resynchronizes instead of throwing.
 */
export function parseFrame(input) {
  const bytes = toBytes(input, "frame");
  if (bytes.length < 6) throw new RangeError(`frame is ${bytes.length} bytes; minimum is 6`);
  if (bytes[0] !== PREAMBLE) {
    throw new RangeError(`bad preamble 0x${bytes[0].toString(16)}; expected 0xd3`);
  }
  if ((bytes[1] & 0xfc) !== 0) throw new RangeError("reserved header bits must be zero");
  const payloadLength = ((bytes[1] & 0x03) << 8) | bytes[2];
  const frameLength = payloadLength + 6;
  if (bytes.length < frameLength) {
    throw new RangeError(`truncated frame: header declares ${frameLength} bytes, got ${bytes.length}`);
  }
  if (bytes.length > frameLength) {
    throw new RangeError(`trailing bytes: frame is ${frameLength} bytes, got ${bytes.length}`);
  }
  const crcOffset = payloadLength + 3;
  const transmittedCrc = (bytes[crcOffset] << 16) | (bytes[crcOffset + 1] << 8) | bytes[crcOffset + 2];
  const computedCrc = crc24q(bytes.subarray(0, crcOffset));
  if (transmittedCrc !== computedCrc) {
    throw new RangeError(
      `CRC-24Q mismatch: transmitted 0x${transmittedCrc.toString(16)}, computed 0x${computedCrc.toString(16)}`,
    );
  }
  const payload = bytes.slice(3, crcOffset);
  return {
    payload,
    payloadLength,
    frameLength,
    crc: transmittedCrc,
    messageNumber: payload.length >= 2 ? (payload[0] << 4) | (payload[1] >> 4) : null,
  };
}

// ---------------------------------------------------------------------------
// Bit-level reader / writer (MSB first, fields up to 38 bits)
// ---------------------------------------------------------------------------

class DecodeError extends Error {
  constructor(code, message, field) {
    super(message);
    this.code = code;
    this.field = field;
  }
}

class BitReader {
  constructor(bytes) {
    this.bytes = bytes;
    this.pos = 0;
  }
  get remainingBits() {
    return this.bytes.length * 8 - this.pos;
  }
  read(bits, field = "field") {
    if (this.remainingBits < bits) {
      throw new DecodeError(
        "truncated-payload",
        `payload truncated reading ${field}: need ${bits} bits at offset ${this.pos}, ` +
          `only ${this.remainingBits} remain`,
        field,
      );
    }
    let value = 0;
    for (let i = 0; i < bits; i++) {
      const byte = this.bytes[(this.pos + i) >> 3];
      const bit = (byte >> (7 - ((this.pos + i) & 7))) & 1;
      value = value * 2 + bit;
    }
    this.pos += bits;
    return value;
  }
  readSigned(bits, field) {
    const raw = this.read(bits, field);
    const signBit = 2 ** (bits - 1);
    return raw >= signBit ? raw - 2 ** bits : raw;
  }
  readBool(field) {
    return this.read(1, field) === 1;
  }
  readCountedString(counterField, stringField) {
    const count = this.read(8, counterField);
    if (count * 8 > this.remainingBits) {
      throw new DecodeError(
        "invalid-descriptor-count",
        `${counterField} declares ${count} characters for ${stringField} but only ` +
          `${Math.floor(this.remainingBits / 8)} bytes remain in the payload`,
        stringField,
      );
    }
    let text = "";
    for (let i = 0; i < count; i++) text += String.fromCharCode(this.read(8, stringField));
    return text;
  }
}

class BitWriter {
  constructor() {
    this.bits = [];
  }
  write(value, bits, field = "field") {
    if (!Number.isInteger(value) || value < 0 || value >= 2 ** bits) {
      throw new RangeError(`${field} value ${value} does not fit in ${bits} unsigned bits`);
    }
    for (let i = bits - 1; i >= 0; i--) this.bits.push(Math.floor(value / 2 ** i) % 2);
    return this;
  }
  writeSigned(value, bits, field = "field") {
    const min = -(2 ** (bits - 1));
    const max = 2 ** (bits - 1) - 1;
    if (!Number.isInteger(value) || value < min || value > max) {
      throw new RangeError(`${field} value ${value} does not fit in ${bits} signed bits`);
    }
    return this.write(value < 0 ? value + 2 ** bits : value, bits, field);
  }
  writeBool(value, field) {
    return this.write(value ? 1 : 0, 1, field);
  }
  toBytes() {
    const out = new Uint8Array(Math.ceil(this.bits.length / 8));
    this.bits.forEach((bit, i) => {
      if (bit) out[i >> 3] |= 1 << (7 - (i & 7));
    });
    return out;
  }
}

// ---------------------------------------------------------------------------
// Signal ID tables (1-based mask positions; common signals only).
// Unknown IDs are preserved with rinexSuffix/name/frequencyMHz = null.
// ---------------------------------------------------------------------------

function signal(rinexSuffix, name, frequencyMHz) {
  return Object.freeze({ rinexSuffix, name, frequencyMHz });
}

export const SIGNAL_TABLES = Object.freeze({
  GPS: Object.freeze({
    2: signal("1C", "L1 C/A", 1575.42),
    3: signal("1P", "L1 P", 1575.42),
    4: signal("1W", "L1 P(Y)", 1575.42),
    8: signal("2C", "L2 C/A", 1227.6),
    9: signal("2P", "L2 P", 1227.6),
    10: signal("2W", "L2 P(Y)", 1227.6),
    15: signal("2S", "L2C M", 1227.6),
    16: signal("2L", "L2C L", 1227.6),
    17: signal("2X", "L2C M+L", 1227.6),
    22: signal("5I", "L5 I", 1176.45),
    23: signal("5Q", "L5 Q", 1176.45),
    24: signal("5X", "L5 I+Q", 1176.45),
    30: signal("1S", "L1C D", 1575.42),
    31: signal("1L", "L1C P", 1575.42),
    32: signal("1X", "L1C D+P", 1575.42),
  }),
  GLONASS: Object.freeze({
    // FDMA frequencies depend on the satellite channel k: G1 = 1602 + k*0.5625,
    // G2 = 1246 + k*0.4375 MHz, so no single frequency is reported.
    2: signal("1C", "G1 C/A", null),
    3: signal("1P", "G1 P", null),
    8: signal("2C", "G2 C/A", null),
    9: signal("2P", "G2 P", null),
  }),
  Galileo: Object.freeze({
    2: signal("1C", "E1 C", 1575.42),
    3: signal("1A", "E1 A", 1575.42),
    4: signal("1B", "E1 B", 1575.42),
    5: signal("1X", "E1 B+C", 1575.42),
    6: signal("1Z", "E1 A+B+C", 1575.42),
    8: signal("6C", "E6 C", 1278.75),
    9: signal("6A", "E6 A", 1278.75),
    10: signal("6B", "E6 B", 1278.75),
    11: signal("6X", "E6 B+C", 1278.75),
    12: signal("6Z", "E6 A+B+C", 1278.75),
    14: signal("7I", "E5b I", 1207.14),
    15: signal("7Q", "E5b Q", 1207.14),
    16: signal("7X", "E5b I+Q", 1207.14),
    18: signal("8I", "E5 AltBOC I", 1191.795),
    19: signal("8Q", "E5 AltBOC Q", 1191.795),
    20: signal("8X", "E5 AltBOC I+Q", 1191.795),
    22: signal("5I", "E5a I", 1176.45),
    23: signal("5Q", "E5a Q", 1176.45),
    24: signal("5X", "E5a I+Q", 1176.45),
  }),
  BeiDou: Object.freeze({
    // Modern suffixes: B1I is 2I/2Q/2X (older libraries label it 1I/1Q/1X).
    2: signal("2I", "B1I I", 1561.098),
    3: signal("2Q", "B1I Q", 1561.098),
    4: signal("2X", "B1I I+Q", 1561.098),
    8: signal("6I", "B3I I", 1268.52),
    9: signal("6Q", "B3I Q", 1268.52),
    10: signal("6X", "B3I I+Q", 1268.52),
    14: signal("7I", "B2I I", 1207.14),
    15: signal("7Q", "B2I Q", 1207.14),
    16: signal("7X", "B2I I+Q", 1207.14),
    22: signal("5D", "B2a data", 1176.45),
    23: signal("5P", "B2a pilot", 1176.45),
    24: signal("5X", "B2a data+pilot", 1176.45),
    25: signal("7D", "B2b data", 1207.14),
    26: signal("7P", "B2b pilot", 1207.14),
    27: signal("7Z", "B2b data+pilot", 1207.14),
    30: signal("1D", "B1C data", 1575.42),
    31: signal("1P", "B1C pilot", 1575.42),
    32: signal("1X", "B1C data+pilot", 1575.42),
  }),
  QZSS: Object.freeze({
    2: signal("1C", "L1 C/A", 1575.42),
    15: signal("2S", "L2C M", 1227.6),
    16: signal("2L", "L2C L", 1227.6),
    17: signal("2X", "L2C M+L", 1227.6),
    22: signal("5I", "L5 I", 1176.45),
    23: signal("5Q", "L5 Q", 1176.45),
    24: signal("5X", "L5 I+Q", 1176.45),
    30: signal("1S", "L1C D", 1575.42),
    31: signal("1L", "L1C P", 1575.42),
    32: signal("1X", "L1C D+P", 1575.42),
  }),
  SBAS: Object.freeze({
    2: signal("1C", "L1 C/A", 1575.42),
    22: signal("5I", "L5 I", 1176.45),
    23: signal("5Q", "L5 Q", 1176.45),
    24: signal("5X", "L5 I+Q", 1176.45),
  }),
  NavIC: Object.freeze({
    22: signal("5A", "L5 SPS", 1176.45),
  }),
});

/** Look up a 1-based MSM signal ID; unknown IDs come back with null fields. */
export function lookupSignal(constellation, signalId) {
  const entry = SIGNAL_TABLES[constellation]?.[signalId];
  return {
    id: signalId,
    rinexSuffix: entry?.rinexSuffix ?? null,
    name: entry?.name ?? null,
    frequencyMHz: entry?.frequencyMHz ?? null,
  };
}

// ---------------------------------------------------------------------------
// Lock-time indicator bins
// ---------------------------------------------------------------------------

/**
 * DF402 (4-bit, MSM2-5) lock-time bin: indicator 0 is 0-32 ms, each step
 * doubles, 15 is >= 524288 ms with no finite upper bound.
 */
export function lockTimeBin402(indicator) {
  if (!Number.isInteger(indicator) || indicator < 0 || indicator > 15) {
    throw new RangeError(`DF402 indicator ${indicator} out of range 0-15`);
  }
  if (indicator === 0) return { indicator, minMs: 0, maxMsExclusive: 32 };
  return {
    indicator,
    minMs: 32 * 2 ** (indicator - 1),
    maxMsExclusive: indicator === 15 ? null : 32 * 2 ** indicator,
  };
}

/**
 * DF407 (10-bit, MSM6/7) extended lock-time bin: 0-63 are 1 ms bins;
 * 64-703 widen geometrically; 704 is >= 67108864 ms; above 704 is reserved.
 */
export function lockTimeBin407(indicator) {
  if (!Number.isInteger(indicator) || indicator < 0 || indicator > 1023) {
    throw new RangeError(`DF407 indicator ${indicator} out of range 0-1023`);
  }
  if (indicator <= 63) return { indicator, minMs: indicator, maxMsExclusive: indicator + 1 };
  if (indicator <= 703) {
    const b = Math.floor(indicator / 32) - 1;
    const step = 2 ** b;
    const minMs = (indicator - 32 * b) * step;
    return { indicator, minMs, maxMsExclusive: minMs + step };
  }
  if (indicator === 704) return { indicator, minMs: 67108864, maxMsExclusive: null };
  return { indicator, minMs: null, maxMsExclusive: null, reserved: true };
}

// ---------------------------------------------------------------------------
// Message decoders
// ---------------------------------------------------------------------------

function decodeStationCoordinates(reader, messageNumber) {
  const stationId = reader.read(12, "DF003 station id");
  const itrfYear = reader.read(6, "DF021 ITRF year");
  const gpsIndicator = reader.readBool("DF022 GPS indicator");
  const glonassIndicator = reader.readBool("DF023 GLONASS indicator");
  const galileoIndicator = reader.readBool("DF024 Galileo indicator");
  const referenceStationIndicator = reader.readBool("DF141 reference station indicator");
  const x = reader.readSigned(38, "DF025 ECEF X") * 0.0001;
  const singleReceiverOscillator = reader.readBool("DF142 single receiver oscillator");
  reader.read(1, "reserved bit");
  const y = reader.readSigned(38, "DF026 ECEF Y") * 0.0001;
  const quarterCycleIndicator = reader.read(2, "DF364 quarter-cycle indicator");
  const z = reader.readSigned(38, "DF027 ECEF Z") * 0.0001;
  const antennaHeight =
    messageNumber === 1006 ? reader.read(16, "DF028 antenna height") * 0.0001 : null;
  return {
    type: "station-coordinates",
    messageNumber,
    stationId,
    itrfYear,
    gpsIndicator,
    glonassIndicator,
    galileoIndicator,
    referenceStationIndicator,
    ecef: { x, y, z },
    singleReceiverOscillator,
    quarterCycleIndicator,
    antennaHeight,
  };
}

function decodeAntennaDescriptor(reader, messageNumber) {
  const stationId = reader.read(12, "DF003 station id");
  const antennaDescriptor = reader.readCountedString("DF029", "DF030 antenna descriptor");
  const antennaSetupId = reader.read(8, "DF031 antenna setup id");
  const antennaSerialNumber =
    messageNumber === 1008 ? reader.readCountedString("DF032", "DF033 antenna serial") : null;
  return {
    type: "antenna-descriptor",
    messageNumber,
    stationId,
    antennaDescriptor,
    antennaSetupId,
    antennaSerialNumber,
  };
}

function decodeReceiverAntennaDescriptors(reader, messageNumber) {
  const stationId = reader.read(12, "DF003 station id");
  const antennaDescriptor = reader.readCountedString("DF029", "DF030 antenna descriptor");
  const antennaSetupId = reader.read(8, "DF031 antenna setup id");
  const antennaSerialNumber = reader.readCountedString("DF032", "DF033 antenna serial");
  const receiverTypeDescriptor = reader.readCountedString("DF227", "DF228 receiver type");
  const receiverFirmwareVersion = reader.readCountedString("DF229", "DF230 receiver firmware");
  const receiverSerialNumber = reader.readCountedString("DF231", "DF232 receiver serial");
  return {
    type: "receiver-antenna-descriptors",
    messageNumber,
    stationId,
    antennaDescriptor,
    antennaSetupId,
    antennaSerialNumber,
    receiverTypeDescriptor,
    receiverFirmwareVersion,
    receiverSerialNumber,
  };
}

const BIAS_SIGNALS = [
  { key: "l1Ca", label: "L1CA", weight: 8 },
  { key: "l1P", label: "L1P", weight: 4 },
  { key: "l2Ca", label: "L2CA", weight: 2 },
  { key: "l2P", label: "L2P", weight: 1 },
];

function decodeGlonassBiases(reader, messageNumber) {
  const stationId = reader.read(12, "DF003 station id");
  const codePhaseBiasAligned = reader.readBool("DF421 code-phase bias aligned");
  reader.read(3, "reserved bits");
  const mask = reader.read(4, "DF422 bias mask");
  const biases = {};
  const biasList = [];
  for (const { key, label, weight } of BIAS_SIGNALS) {
    const present = (mask & weight) !== 0;
    let raw = null;
    let meters = null;
    if (present) {
      raw = reader.readSigned(16, `DF423 ${label} bias`);
      meters = raw === -32768 ? null : raw * 0.02;
    }
    biases[key] = { present, raw, meters };
    biasList.push({ signal: label, present, raw, meters });
  }
  return {
    type: "glonass-code-phase-biases",
    messageNumber,
    stationId,
    codePhaseBiasAligned,
    mask,
    biases,
    biasList,
  };
}

// MSM constellation families: message-number base -> constellation / time system.
const MSM_FAMILIES = [
  { base: 1070, constellation: "GPS", timeSystem: "GPS" },
  { base: 1080, constellation: "GLONASS", timeSystem: "GLONASS" },
  { base: 1090, constellation: "Galileo", timeSystem: "Galileo" },
  { base: 1100, constellation: "SBAS", timeSystem: "GPS" },
  { base: 1110, constellation: "QZSS", timeSystem: "GPS" },
  { base: 1120, constellation: "BeiDou", timeSystem: "BeiDou" },
  { base: 1130, constellation: "NavIC", timeSystem: "NavIC" },
];

function msmFamily(messageNumber) {
  for (const family of MSM_FAMILIES) {
    const level = messageNumber - family.base;
    if (level >= 1 && level <= 7) return { ...family, level };
  }
  return null;
}

function decodeMsm(reader, messageNumber, family) {
  const { constellation, timeSystem, level } = family;
  const stationId = reader.read(12, "DF003 station id");
  const epochRaw = reader.read(30, "epoch");
  const multipleMessage = reader.readBool("DF393 multiple message bit");
  const iods = reader.read(3, "DF409 IODS");
  reader.read(7, "reserved bits");
  const clockSteeringIndicator = reader.read(2, "DF411 clock steering indicator");
  const externalClockIndicator = reader.read(2, "DF412 external clock indicator");
  const smoothingIndicator = reader.readBool("DF417 smoothing indicator");
  const smoothingIntervalIndicator = reader.read(3, "DF418 smoothing interval indicator");

  const satelliteIds = [];
  for (let id = 1; id <= 64; id++) {
    if (reader.read(1, "DF394 satellite mask")) satelliteIds.push(id);
  }
  const signalIds = [];
  for (let id = 1; id <= 32; id++) {
    if (reader.read(1, "DF395 signal mask")) signalIds.push(id);
  }
  // Cell mask: satellite-major, then signal; zero entries occupy a bit but
  // carry no measurement data in the field arrays that follow.
  const cellKeys = [];
  for (const satelliteId of satelliteIds) {
    for (const signalId of signalIds) {
      if (reader.read(1, "DF396 cell mask")) cellKeys.push({ satelliteId, signalId });
    }
  }

  // Satellite data, field-major: one field for every satellite, then the next.
  const hasRoughInteger = level >= 4; // DF397 in MSM4-7
  const hasExtendedInfo = level === 5 || level === 7;
  const hasRoughRate = level === 5 || level === 7; // DF399
  const roughIntegers = hasRoughInteger
    ? satelliteIds.map(() => reader.read(8, "DF397 rough range integer"))
    : satelliteIds.map(() => null);
  const extendedInfos = hasExtendedInfo
    ? satelliteIds.map(() => reader.read(4, "extended satellite info"))
    : satelliteIds.map(() => null);
  const roughModulos = satelliteIds.map(() => reader.read(10, "DF398 rough range modulo"));
  const roughRates = hasRoughRate
    ? satelliteIds.map(() => reader.readSigned(14, "DF399 rough phase-range rate"))
    : satelliteIds.map(() => null);

  const satellites = satelliteIds.map((id, i) => {
    const roughInteger = roughIntegers[i];
    const roughRangeIntegerMs =
      roughInteger === null || roughInteger === 255 ? null : roughInteger;
    const roughRangeModuloMs = roughModulos[i] / 1024;
    return {
      id,
      roughRangeIntegerMs,
      roughRangeModuloRaw: roughModulos[i],
      roughRangeModuloMs,
      roughRangeMs: roughRangeIntegerMs === null ? null : roughRangeIntegerMs + roughRangeModuloMs,
      extendedInfo: extendedInfos[i],
      roughPhaseRangeRateRaw: roughRates[i],
      roughPhaseRangeRateMps:
        roughRates[i] === null || roughRates[i] === -8192 ? null : roughRates[i],
    };
  });
  const satelliteById = new Map(satellites.map((sat) => [sat.id, sat]));

  // Cell data, field-major in active-cell order. Field sets per level:
  // MSM1: DF400. MSM2: DF401 DF402 DF420. MSM3: DF400 DF401 DF402 DF420.
  // MSM4: +DF403. MSM5: +DF404. MSM6: DF405 DF406 DF407 DF420 DF408.
  // MSM7: MSM6 + DF404.
  const n = cellKeys.length;
  const readCells = (bits, signed, field) =>
    Array.from({ length: n }, () =>
      signed ? reader.readSigned(bits, field) : reader.read(bits, field),
    );

  let finePseudorange = null; // {raw[], scaleMs, unavailable}
  let finePhase = null;
  let lockIndicators = null; // {raw[], extended}
  let halfCycle = null;
  let cnr = null; // {raw[], scaleDbHz}
  let fineRate = null;

  if (level <= 5) {
    if (level !== 2) {
      finePseudorange = {
        raw: readCells(15, true, "DF400 fine pseudorange"),
        scaleMs: 2 ** -24,
        unavailable: -16384,
      };
    }
    if (level !== 1) {
      finePhase = {
        raw: readCells(22, true, "DF401 fine phase range"),
        scaleMs: 2 ** -29,
        unavailable: -2097152,
      };
      lockIndicators = { raw: readCells(4, false, "DF402 lock time"), extended: false };
      halfCycle = readCells(1, false, "DF420 half-cycle ambiguity");
    }
    if (level >= 4) cnr = { raw: readCells(6, false, "DF403 CNR"), scaleDbHz: 1 };
    if (level === 5) fineRate = readCells(15, true, "DF404 fine phase-range rate");
  } else {
    finePseudorange = {
      raw: readCells(20, true, "DF405 extended fine pseudorange"),
      scaleMs: 2 ** -29,
      unavailable: -524288,
    };
    finePhase = {
      raw: readCells(24, true, "DF406 extended fine phase range"),
      scaleMs: 2 ** -31,
      unavailable: -8388608,
    };
    lockIndicators = { raw: readCells(10, false, "DF407 extended lock time"), extended: true };
    halfCycle = readCells(1, false, "DF420 half-cycle ambiguity");
    cnr = { raw: readCells(10, false, "DF408 extended CNR"), scaleDbHz: 2 ** -4 };
    if (level === 7) fineRate = readCells(15, true, "DF404 fine phase-range rate");
  }

  const reconstruct = (fine, i, satellite) => {
    if (!fine) return { raw: null, meters: null };
    const raw = fine.raw[i];
    if (raw === fine.unavailable || satellite.roughRangeMs === null) {
      return { raw, meters: null };
    }
    return { raw, meters: (satellite.roughRangeMs + raw * fine.scaleMs) * SPEED_OF_LIGHT_M_PER_MS };
  };

  const cells = cellKeys.map((key, i) => {
    const satellite = satelliteById.get(key.satelliteId);
    const signalInfo = lookupSignal(constellation, key.signalId);
    const pseudorange = reconstruct(finePseudorange, i, satellite);
    const phase = reconstruct(finePhase, i, satellite);
    const lockRaw = lockIndicators ? lockIndicators.raw[i] : null;
    const cnrRaw = cnr ? cnr.raw[i] : null;
    const fineRateRaw = fineRate ? fineRate[i] : null;
    const phaseRangeRateMps =
      fineRateRaw !== null &&
      fineRateRaw !== -16384 &&
      satellite.roughPhaseRangeRateMps !== null
        ? satellite.roughPhaseRangeRateMps + fineRateRaw * 0.0001
        : null;
    return {
      satelliteId: key.satelliteId,
      signalId: key.signalId,
      rinexSuffix: signalInfo.rinexSuffix,
      signalName: signalInfo.name,
      frequencyMHz: signalInfo.frequencyMHz,
      pseudorangeM: pseudorange.meters,
      finePseudorangeRaw: pseudorange.raw,
      phaseRangeM: phase.meters,
      finePhaseRangeRaw: phase.raw,
      lockTimeIndicator: lockRaw,
      lockTime:
        lockRaw === null
          ? null
          : lockIndicators.extended
            ? lockTimeBin407(lockRaw)
            : lockTimeBin402(lockRaw),
      halfCycleAmbiguity: halfCycle ? halfCycle[i] === 1 : null,
      cnrRaw,
      cnrDbHz: cnrRaw === null || cnrRaw === 0 ? null : cnrRaw * cnr.scaleDbHz,
      finePhaseRangeRateRaw: fineRateRaw,
      phaseRangeRateMps,
    };
  });

  const epoch =
    constellation === "GLONASS"
      ? {
          raw: epochRaw,
          kind: "glonass-day-and-milliseconds",
          timeSystem,
          dayOfWeek: Math.floor(epochRaw / 2 ** 27),
          millisecondsOfDay: epochRaw % 2 ** 27,
          millisecondsOfWeek: null,
        }
      : {
          raw: epochRaw,
          kind: "milliseconds-of-week",
          timeSystem,
          dayOfWeek: null,
          millisecondsOfDay: null,
          millisecondsOfWeek: epochRaw,
        };

  return {
    type: "msm",
    messageNumber,
    constellation,
    msmLevel: level,
    stationId,
    epoch,
    epochMs: epoch.millisecondsOfWeek,
    multipleMessage,
    iods,
    clockSteeringIndicator,
    externalClockIndicator,
    smoothingIndicator,
    smoothingIntervalIndicator,
    satelliteIds,
    signals: signalIds.map((id) => lookupSignal(constellation, id)),
    satellites,
    cells,
  };
}

/**
 * Decode one RTCM payload (without frame header/CRC) by its 12-bit message
 * number. Unknown types are preserved verbatim; truncated or malformed
 * payloads of known types return a diagnostic object instead of throwing,
 * so one bad message never crashes a stream.
 */
export function decodeMessage(payloadInput) {
  const payload = toBytes(payloadInput, "payload").slice();
  if (payload.length < 2) {
    const diagnostic = {
      code: "truncated-payload",
      message: `payload is ${payload.length} byte(s); a 12-bit message number needs 2`,
      field: "DF002 message number",
    };
    return { type: "diagnostic", messageNumber: null, payload, diagnostic, diagnostics: [diagnostic] };
  }
  const messageNumber = (payload[0] << 4) | (payload[1] >> 4);
  const reader = new BitReader(payload);
  reader.read(12, "DF002 message number");
  try {
    let decoded;
    if (messageNumber === 1005 || messageNumber === 1006) {
      decoded = decodeStationCoordinates(reader, messageNumber);
    } else if (messageNumber === 1007 || messageNumber === 1008) {
      decoded = decodeAntennaDescriptor(reader, messageNumber);
    } else if (messageNumber === 1033) {
      decoded = decodeReceiverAntennaDescriptors(reader, messageNumber);
    } else if (messageNumber === 1230) {
      decoded = decodeGlonassBiases(reader, messageNumber);
    } else {
      const family = msmFamily(messageNumber);
      if (!family) return { type: "unknown", messageNumber, payload };
      decoded = decodeMsm(reader, messageNumber, family);
    }
    decoded.payload = payload;
    return decoded;
  } catch (error) {
    if (error instanceof DecodeError) {
      const diagnostic = { code: error.code, message: error.message, field: error.field ?? null };
      return { type: "diagnostic", messageNumber, payload, diagnostic, diagnostics: [diagnostic] };
    }
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Encoders (payloads; wrap with encodeFrame for the wire)
// ---------------------------------------------------------------------------

function requireFinite(value, field) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new TypeError(`${field} must be a finite number`);
  }
  return value;
}

/**
 * Encode a 1005 (or 1006, when antennaHeight is given / messageNumber is
 * 1006) station-coordinates payload. Coordinates are ECEF metres, quantized
 * to 0.0001 m. Accepts either {ecef:{x,y,z}} or flat {x,y,z}.
 */
export function encodeStationCoordinates(options = {}) {
  const ecef = options.ecef ?? options;
  const messageNumber =
    options.messageNumber ?? (options.antennaHeight != null ? 1006 : 1005);
  if (messageNumber !== 1005 && messageNumber !== 1006) {
    throw new RangeError(`messageNumber must be 1005 or 1006, got ${messageNumber}`);
  }
  const writer = new BitWriter();
  writer.write(messageNumber, 12, "DF002 message number");
  writer.write(options.stationId ?? 0, 12, "DF003 station id");
  writer.write(options.itrfYear ?? 0, 6, "DF021 ITRF year");
  writer.writeBool(options.gpsIndicator ?? false, "DF022 GPS indicator");
  writer.writeBool(options.glonassIndicator ?? false, "DF023 GLONASS indicator");
  writer.writeBool(options.galileoIndicator ?? false, "DF024 Galileo indicator");
  writer.writeBool(options.referenceStationIndicator ?? false, "DF141 reference station indicator");
  writer.writeSigned(Math.round(requireFinite(ecef.x, "ecef.x") / 0.0001), 38, "DF025 ECEF X");
  writer.writeBool(options.singleReceiverOscillator ?? false, "DF142 single receiver oscillator");
  writer.write(0, 1, "reserved bit");
  writer.writeSigned(Math.round(requireFinite(ecef.y, "ecef.y") / 0.0001), 38, "DF026 ECEF Y");
  writer.write(options.quarterCycleIndicator ?? 0, 2, "DF364 quarter-cycle indicator");
  writer.writeSigned(Math.round(requireFinite(ecef.z, "ecef.z") / 0.0001), 38, "DF027 ECEF Z");
  if (messageNumber === 1006) {
    const height = requireFinite(options.antennaHeight ?? 0, "antennaHeight");
    writer.write(Math.round(height / 0.0001), 16, "DF028 antenna height");
  }
  return writer.toBytes();
}

/**
 * Encode a 1230 GLONASS code-phase-bias payload. `biases` maps
 * l1Ca/l1P/l2Ca/l2P to metres (quantized to 0.02 m); a key set to null is
 * transmitted as present-but-unavailable (-32768), an absent key clears its
 * mask bit.
 */
export function encodeGlonassCodePhaseBiases(options = {}) {
  const biases = options.biases ?? {};
  let mask = 0;
  for (const { key, weight } of BIAS_SIGNALS) {
    if (key in biases) mask |= weight;
  }
  const writer = new BitWriter();
  writer.write(1230, 12, "DF002 message number");
  writer.write(options.stationId ?? 0, 12, "DF003 station id");
  writer.writeBool(options.codePhaseBiasAligned ?? false, "DF421 code-phase bias aligned");
  writer.write(0, 3, "reserved bits");
  writer.write(mask, 4, "DF422 bias mask");
  for (const { key, label, weight } of BIAS_SIGNALS) {
    if (!(mask & weight)) continue;
    const value = biases[key];
    if (value === null) {
      writer.writeSigned(-32768, 16, `DF423 ${label} bias`);
    } else {
      writer.writeSigned(
        Math.round(requireFinite(value, `biases.${key}`) / 0.02),
        16,
        `DF423 ${label} bias`,
      );
    }
  }
  return writer.toBytes();
}

// ---------------------------------------------------------------------------
// Incremental stream decoder
// ---------------------------------------------------------------------------

/**
 * Incremental RTCM 3 stream decoder. Feed arbitrary chunks (serial/socket
 * reads); each push returns the messages completed by that chunk. Garbage
 * bytes are skipped, split frames are buffered, and after a CRC failure
 * scanning resumes one byte after the failed candidate preamble, so a valid
 * frame embedded after corruption is still recovered.
 */
export class RtcmDecoder {
  #buffer = new Uint8Array(0);
  #counters = {
    framesDecoded: 0,
    crcFailures: 0,
    invalidHeaders: 0,
    garbageBytesDiscarded: 0,
    unknownMessages: 0,
    diagnosticMessages: 0,
    bytesReceived: 0,
  };

  /** Snapshot of the diagnostics counters, including currently buffered bytes. */
  get diagnostics() {
    return { ...this.#counters, bufferedBytes: this.#buffer.length };
  }

  reset() {
    this.#buffer = new Uint8Array(0);
    for (const key of Object.keys(this.#counters)) this.#counters[key] = 0;
  }

  push(chunkInput) {
    const chunk = toBytes(chunkInput, "chunk");
    this.#counters.bytesReceived += chunk.length;
    const merged = new Uint8Array(this.#buffer.length + chunk.length);
    merged.set(this.#buffer, 0);
    merged.set(chunk, this.#buffer.length);
    this.#buffer = merged;

    const messages = [];
    for (;;) {
      const buf = this.#buffer;
      if (buf.length === 0) break;
      const start = buf.indexOf(PREAMBLE);
      if (start === -1) {
        this.#counters.garbageBytesDiscarded += buf.length;
        this.#buffer = new Uint8Array(0);
        break;
      }
      if (start > 0) {
        this.#counters.garbageBytesDiscarded += start;
        this.#buffer = buf.slice(start);
        continue;
      }
      if (buf.length < 3) break; // wait for the full header
      if ((buf[1] & 0xfc) !== 0) {
        this.#counters.invalidHeaders += 1;
        this.#counters.garbageBytesDiscarded += 1;
        this.#buffer = buf.slice(1);
        continue;
      }
      const payloadLength = ((buf[1] & 0x03) << 8) | buf[2];
      const frameLength = payloadLength + 6;
      if (buf.length < frameLength) break; // split frame: wait for more bytes
      const crcOffset = payloadLength + 3;
      const transmittedCrc =
        (buf[crcOffset] << 16) | (buf[crcOffset + 1] << 8) | buf[crcOffset + 2];
      if (transmittedCrc !== crc24q(buf.subarray(0, crcOffset))) {
        this.#counters.crcFailures += 1;
        this.#counters.garbageBytesDiscarded += 1;
        // Resume one byte after the candidate preamble: the real frame may
        // start inside what this false candidate claimed as its payload.
        this.#buffer = buf.slice(1);
        continue;
      }
      const payload = buf.slice(3, crcOffset);
      this.#buffer = buf.slice(frameLength);
      this.#counters.framesDecoded += 1;
      const message = decodeMessage(payload);
      if (message.type === "unknown") this.#counters.unknownMessages += 1;
      if (message.type === "diagnostic") this.#counters.diagnosticMessages += 1;
      messages.push(message);
    }
    return messages;
  }
}
