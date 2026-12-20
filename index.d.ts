// Hand-written type declarations for rtcm3-stream.

export const PREAMBLE: 0xd3;
export const SPEED_OF_LIGHT_M_PER_MS: 299792.458;

export type ByteInput = Uint8Array | ArrayBuffer | ArrayBufferView | number[] | string;

/** CRC-24Q (poly 0x1864CFB, init 0). crc24q("123456789") === 0xCDE703. */
export function crc24q(bytes: ByteInput): number;

/** Wrap a payload (<= 1023 bytes) in a complete RTCM 3 frame. */
export function encodeFrame(payload: ByteInput): Uint8Array;

export interface ParsedFrame {
  payload: Uint8Array;
  payloadLength: number;
  frameLength: number;
  crc: number;
  messageNumber: number | null;
}

/** Parse exactly one frame; throws on bad preamble/reserved bits/CRC/truncation. */
export function parseFrame(frame: ByteInput): ParsedFrame;

// ---------------------------------------------------------------------------
// Signal tables
// ---------------------------------------------------------------------------

export type Constellation =
  | "GPS"
  | "GLONASS"
  | "Galileo"
  | "BeiDou"
  | "QZSS"
  | "SBAS"
  | "NavIC";

export interface SignalInfo {
  id: number;
  /** Two-character RINEX observation suffix, e.g. "1C"; null if unknown/reserved. */
  rinexSuffix: string | null;
  name: string | null;
  /** Null for unknown IDs and for GLONASS FDMA signals (channel-dependent). */
  frequencyMHz: number | null;
}

export const SIGNAL_TABLES: Readonly<
  Record<
    Constellation,
    Readonly<Record<number, Readonly<Omit<SignalInfo, "id">>>>
  >
>;

export function lookupSignal(constellation: Constellation, signalId: number): SignalInfo;

// ---------------------------------------------------------------------------
// Lock-time bins
// ---------------------------------------------------------------------------

export interface LockTimeBin {
  indicator: number;
  /** Lower bound in ms; null for reserved DF407 indicators above 704. */
  minMs: number | null;
  /** Exclusive upper bound in ms; null when unbounded or reserved. */
  maxMsExclusive: number | null;
  reserved?: boolean;
}

export function lockTimeBin402(indicator: number): LockTimeBin;
export function lockTimeBin407(indicator: number): LockTimeBin;

// ---------------------------------------------------------------------------
// Decoded messages
// ---------------------------------------------------------------------------

interface MessageBase {
  messageNumber: number;
  payload: Uint8Array;
}

export interface StationCoordinatesMessage extends MessageBase {
  type: "station-coordinates";
  messageNumber: 1005 | 1006;
  stationId: number;
  itrfYear: number;
  gpsIndicator: boolean;
  glonassIndicator: boolean;
  galileoIndicator: boolean;
  referenceStationIndicator: boolean;
  /** Antenna reference point ECEF coordinates in metres. */
  ecef: { x: number; y: number; z: number };
  singleReceiverOscillator: boolean;
  quarterCycleIndicator: number;
  /** Metres; only present in 1006, otherwise null. */
  antennaHeight: number | null;
}

export interface AntennaDescriptorMessage extends MessageBase {
  type: "antenna-descriptor";
  messageNumber: 1007 | 1008;
  stationId: number;
  antennaDescriptor: string;
  antennaSetupId: number;
  /** Only present in 1008, otherwise null. */
  antennaSerialNumber: string | null;
}

export interface ReceiverAntennaDescriptorsMessage extends MessageBase {
  type: "receiver-antenna-descriptors";
  messageNumber: 1033;
  stationId: number;
  antennaDescriptor: string;
  antennaSetupId: number;
  antennaSerialNumber: string;
  receiverTypeDescriptor: string;
  receiverFirmwareVersion: string;
  receiverSerialNumber: string;
}

export interface GlonassBias {
  present: boolean;
  /** Raw int16; null when absent, -32768 when present-but-unavailable. */
  raw: number | null;
  /** Metres; null when absent or unavailable. */
  meters: number | null;
}

export interface GlonassCodePhaseBiasesMessage extends MessageBase {
  type: "glonass-code-phase-biases";
  messageNumber: 1230;
  stationId: number;
  codePhaseBiasAligned: boolean;
  /** DF422 mask; weights 8/4/2/1 = L1CA/L1P/L2CA/L2P. */
  mask: number;
  biases: { l1Ca: GlonassBias; l1P: GlonassBias; l2Ca: GlonassBias; l2P: GlonassBias };
  biasList: Array<{ signal: string } & GlonassBias>;
}

export interface MsmEpoch {
  raw: number;
  kind: "milliseconds-of-week" | "glonass-day-and-milliseconds";
  timeSystem: string;
  /** GLONASS only (0 = Sunday); null otherwise. */
  dayOfWeek: number | null;
  /** GLONASS only; null otherwise. */
  millisecondsOfDay: number | null;
  /** Null for GLONASS, whose epoch is day + ms-of-day. */
  millisecondsOfWeek: number | null;
}

export interface MsmSatellite {
  id: number;
  /** DF397; null in MSM1-3 or when transmitted as 255 (unavailable). */
  roughRangeIntegerMs: number | null;
  roughRangeModuloRaw: number;
  roughRangeModuloMs: number;
  /** DF397 + DF398/1024; null when the integer part is unavailable. */
  roughRangeMs: number | null;
  /** MSM5/7 only; null otherwise. */
  extendedInfo: number | null;
  roughPhaseRangeRateRaw: number | null;
  /** DF399 in m/s; null when absent or -8192 (unavailable). */
  roughPhaseRangeRateMps: number | null;
}

export interface MsmCell {
  satelliteId: number;
  signalId: number;
  rinexSuffix: string | null;
  signalName: string | null;
  frequencyMHz: number | null;
  /** Reconstructed pseudorange in metres; null if unavailable/unreconstructable. */
  pseudorangeM: number | null;
  finePseudorangeRaw: number | null;
  phaseRangeM: number | null;
  finePhaseRangeRaw: number | null;
  lockTimeIndicator: number | null;
  lockTime: LockTimeBin | null;
  /** Null in MSM1 (no phase). */
  halfCycleAmbiguity: boolean | null;
  cnrRaw: number | null;
  /** dB-Hz; null when absent or transmitted as 0 (unavailable). */
  cnrDbHz: number | null;
  finePhaseRangeRateRaw: number | null;
  /** DF399 + DF404 * 0.0001 m/s (MSM5/7); null otherwise/unavailable. */
  phaseRangeRateMps: number | null;
}

export interface MsmMessage extends MessageBase {
  type: "msm";
  constellation: Constellation;
  msmLevel: 1 | 2 | 3 | 4 | 5 | 6 | 7;
  stationId: number;
  epoch: MsmEpoch;
  /** Milliseconds of week; null for GLONASS. */
  epochMs: number | null;
  multipleMessage: boolean;
  iods: number;
  clockSteeringIndicator: number;
  externalClockIndicator: number;
  smoothingIndicator: boolean;
  smoothingIntervalIndicator: number;
  satelliteIds: number[];
  signals: SignalInfo[];
  satellites: MsmSatellite[];
  cells: MsmCell[];
}

export interface UnknownMessage extends MessageBase {
  type: "unknown";
}

export interface Diagnostic {
  code: "truncated-payload" | "invalid-descriptor-count" | string;
  message: string;
  field: string | null;
}

export interface DiagnosticMessage {
  type: "diagnostic";
  messageNumber: number | null;
  payload: Uint8Array;
  diagnostic: Diagnostic;
  diagnostics: Diagnostic[];
}

export type RtcmMessage =
  | StationCoordinatesMessage
  | AntennaDescriptorMessage
  | ReceiverAntennaDescriptorsMessage
  | GlonassCodePhaseBiasesMessage
  | MsmMessage
  | UnknownMessage
  | DiagnosticMessage;

/**
 * Decode one payload by message number. Unknown types are preserved;
 * truncated/malformed known payloads return a DiagnosticMessage.
 */
export function decodeMessage(payload: ByteInput): RtcmMessage;

// ---------------------------------------------------------------------------
// Encoders
// ---------------------------------------------------------------------------

export interface StationCoordinatesOptions {
  messageNumber?: 1005 | 1006;
  stationId?: number;
  itrfYear?: number;
  gpsIndicator?: boolean;
  glonassIndicator?: boolean;
  galileoIndicator?: boolean;
  referenceStationIndicator?: boolean;
  singleReceiverOscillator?: boolean;
  quarterCycleIndicator?: number;
  ecef?: { x: number; y: number; z: number };
  x?: number;
  y?: number;
  z?: number;
  /** Metres; providing it selects 1006 unless messageNumber is set. */
  antennaHeight?: number;
}

export function encodeStationCoordinates(options: StationCoordinatesOptions): Uint8Array;

export interface GlonassCodePhaseBiasesOptions {
  stationId?: number;
  codePhaseBiasAligned?: boolean;
  /** Metres per signal; null = present-but-unavailable, absent key = not sent. */
  biases?: Partial<Record<"l1Ca" | "l1P" | "l2Ca" | "l2P", number | null>>;
}

export function encodeGlonassCodePhaseBiases(
  options: GlonassCodePhaseBiasesOptions,
): Uint8Array;

// ---------------------------------------------------------------------------
// Stream decoder
// ---------------------------------------------------------------------------

export interface DecoderDiagnostics {
  framesDecoded: number;
  crcFailures: number;
  invalidHeaders: number;
  garbageBytesDiscarded: number;
  unknownMessages: number;
  diagnosticMessages: number;
  bytesReceived: number;
  bufferedBytes: number;
}

export class RtcmDecoder {
  constructor();
  readonly diagnostics: DecoderDiagnostics;
  /** Feed a chunk; returns messages completed by it. Resyncs past garbage/CRC failures. */
  push(chunk: ByteInput): RtcmMessage[];
  reset(): void;
}
