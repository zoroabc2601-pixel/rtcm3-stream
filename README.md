# rtcm3-stream

Zero-dependency RTCM 3.x GNSS correction stream decoder for Node.js >= 18 (ESM).

Python has `pyrtcm`, Rust has `ados-rtcm`, Go has `go-ntrip` — but there was no
maintained npm library for decoding RTCM 3 correction streams. This fills that
gap for the messages an RTK rover/base pipeline actually consumes: station
coordinates, antenna/receiver descriptors, GLONASS code-phase biases, and
Multiple Signal Message (MSM) observations for GPS, GLONASS, Galileo, BeiDou,
QZSS, SBAS and NavIC.

## Install

```sh
npm install rtcm3-stream
```

## Usage

Feed the decoder whatever chunks your serial port or socket gives you. It
buffers split frames, skips garbage, and resynchronizes after CRC failures
(resuming one byte after the failed candidate preamble, so a valid frame
starting inside a false candidate's payload is still recovered).

```js
import { RtcmDecoder } from "rtcm3-stream";

const decoder = new RtcmDecoder();

socket.on("data", (chunk) => {
  for (const msg of decoder.push(chunk)) {
    if (msg.type === "station-coordinates") {
      console.log("base ARP ECEF", msg.ecef, "antenna height", msg.antennaHeight);
    } else if (msg.type === "msm") {
      for (const cell of msg.cells) {
        console.log(
          msg.constellation, cell.satelliteId, cell.rinexSuffix,
          cell.pseudorangeM, cell.phaseRangeM, cell.cnrDbHz,
        );
      }
    } else if (msg.type === "unknown") {
      // Preserved verbatim: msg.messageNumber, msg.payload
    } else if (msg.type === "diagnostic") {
      console.warn("bad payload", msg.diagnostic);
    }
  }
});

console.log(decoder.diagnostics);
// { framesDecoded, crcFailures, invalidHeaders, garbageBytesDiscarded,
//   unknownMessages, diagnosticMessages, bytesReceived, bufferedBytes }
```

One-shot helpers are also exported:

```js
import {
  crc24q, encodeFrame, parseFrame, decodeMessage,
  encodeStationCoordinates, encodeGlonassCodePhaseBiases,
  lookupSignal, lockTimeBin402, lockTimeBin407, SIGNAL_TABLES,
} from "rtcm3-stream";

crc24q("123456789"); // 0xCDE703

const payload = encodeStationCoordinates({
  stationId: 42,
  ecef: { x: -2700000.1234, y: 4300000.5678, z: 3850000.0001 },
  antennaHeight: 1.521, // selects message 1006
});
const frame = encodeFrame(payload); // ready for the wire
parseFrame(frame).messageNumber; // 1006
```

## Supported messages

| Message | Content |
| --- | --- |
| 1005 / 1006 | Reference station ARP ECEF coordinates (+ antenna height in 1006), ITRF year, constellation indicators, oscillator and quarter-cycle flags. Encoder included. |
| 1007 / 1008 | Antenna descriptor, setup ID (+ serial number in 1008). |
| 1033 | Antenna + receiver type/firmware/serial descriptors. |
| 1230 | GLONASS code-phase biases (L1CA/L1P/L2CA/L2P), aligned flag, unavailable values. Encoder included. |
| 1071-1137 | MSM levels 1-7 for GPS (107x), GLONASS (108x), Galileo (109x), SBAS (110x), QZSS (111x), BeiDou (112x), NavIC (113x). |

### MSM details

- Full header: station, 30-bit epoch with constellation-specific
  interpretation (GLONASS splits into day-of-week + ms-of-day; others are
  ms-of-week in their own time system), multiple-message bit, IODS, clock
  steering / external clock indicators, smoothing indicator + interval.
- Satellite (64), signal (32) and cell masks; satellite and cell data are read
  field-major exactly as transmitted.
- Satellite fields DF397 (rough range integer ms, 255 = unavailable), extended
  info (MSM5/7), DF398 (rough range modulo), DF399 (rough phase-range rate,
  -8192 = unavailable).
- Cell fields per level: MSM1 DF400; MSM2 DF401+DF402+DF420; MSM3 both;
  MSM4 +DF403 CNR; MSM5 +DF404 fine rate; MSM6 DF405+DF406+DF407+DF420+DF408;
  MSM7 MSM6+DF404. All documented unavailable codes are honoured and reported
  as `null` measurements with the raw value preserved.
- Reconstructed pseudorange / phase range in metres
  (`roughMs = DF397 + DF398/1024`, fine scales 2^-24/2^-29 ms for MSM4/5 and
  2^-29/2^-31 ms for MSM6/7, c = 299792.458 m/ms), lock-time bins for both
  DF402 and DF407, half-cycle ambiguity flag, CNR in dB-Hz, and phase-range
  rate `DF399 + DF404 * 0.0001` m/s.
- Signal ID tables (1-based) for common signals of all seven constellations
  with RINEX suffixes (e.g. GPS 2 = `1C`, 17 = `2X`). Unknown/reserved IDs
  are preserved with `rinexSuffix: null` instead of being dropped or guessed.
  GLONASS frequencies are `null` because FDMA makes them channel-dependent.

### Robustness

- `decodeMessage` never throws on malformed input: unknown message numbers
  come back as `{ type: "unknown", messageNumber, payload }`, and truncated
  payloads or descriptor counts that overrun the payload come back as
  `{ type: "diagnostic", diagnostic: { code, message, field } }`.
- `RtcmDecoder` exposes diagnostics counters (frames decoded, CRC failures,
  invalid headers, garbage bytes discarded, unknown/diagnostic messages,
  bytes received, bytes currently buffered).

## Honest limits

- **No ephemeris, SSR, or legacy observation decoding.** Message types such
  as 1001-1012 (legacy GPS/GLONASS observations), 1019/1020/1042/1044-1046
  (ephemerides) and the SSR families are preserved as `unknown` with their raw
  payload, not decoded.
- **No NTRIP transport.** This is a stream decoder, not a caster client: bring
  your own socket/serial source and feed bytes to `RtcmDecoder.push`.
- **Validated against real captures (2026-12-17), within limits.** The
  decoder was run over the public pyrtcm test logs (including an
  igs-ip.net NTRIP capture, mountpoint USCL00CHL0, and an MSM sample
  stream; capture data is not redistributed here): all 345 CRC-valid
  frames across 12 files decoded with message-type counts matching an
  independent CRC-24Q framing walk and zero diagnostic messages,
  covering MSM3/6/7 for GPS/GLONASS/Galileo/SBAS/QZSS/BeiDou, empty-mask
  NavIC MSM6/7, 1005/1006/1007/1008/1033/1230, and SSR/legacy/ephemeris
  types preserved as `unknown`. Pseudoranges fell in physical ranges per
  constellation and MSM3 fields matched pyrtcm's published expected
  values. Synthetic fixtures replicating the observed shapes are in
  `test/real-world.test.js`. This is still not a live-caster soak test
  across receiver vendors; if you find a frame it mishandles, please open
  an issue with the hex.
- Signal tables cover common signals only; newer/reserved allocations decode
  as unknown IDs (preserved, with ranges still reconstructed).
- MSM1-3 carry no rough-range integer, so their fine ranges cannot be
  reconstructed to absolute metres; `pseudorangeM`/`phaseRangeM` are `null`
  and the raw fine values are provided instead.
- Epochs are reported in each constellation's own time system; converting
  between GPS/Galileo/BeiDou/GLONASS time and handling week rollover is left
  to the caller.

## Development

```sh
npm test   # node:test suite, no dependencies to install
```

## License

MIT © Zoro
