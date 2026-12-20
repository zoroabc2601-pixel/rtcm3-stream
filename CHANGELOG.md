# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.1.1] - 2026-12-17

### Added

- Real-capture validation against the public pyrtcm test logs (including
  an igs-ip.net NTRIP capture and an MSM sample stream): 345 CRC-valid
  frames across 12 files, message-type counts matching an independent
  CRC-24Q framing walk, zero diagnostic messages. No decoder gaps were
  found; synthetic fixtures replicating observed shapes (empty-mask
  NavIC MSM6/7, mixed garbage/SSR/bad-CRC stream, spaced antenna
  descriptor) added in `test/real-world.test.js`. Capture data is not
  redistributed.

## [0.1.0] - 2026-12-17

### Added

- CRC-24Q (`crc24q`), frame encoding (`encodeFrame`) and strict single-frame
  parsing (`parseFrame`).
- Incremental `RtcmDecoder` stream decoder: buffers split frames, skips
  garbage, resynchronizes one byte after a failed CRC candidate, and exposes
  diagnostics counters.
- Message decoding via `decodeMessage` with unknown types preserved verbatim
  and truncated/malformed payloads reported as diagnostics instead of
  throwing.
- Station coordinates 1005/1006 (ECEF ARP, antenna height, indicators) with
  `encodeStationCoordinates` encoder.
- Antenna descriptors 1007/1008 and receiver/antenna descriptors 1033 with
  counted-string validation.
- GLONASS code-phase biases 1230 with `encodeGlonassCodePhaseBiases` encoder.
- MSM 1-7 decoding for GPS, GLONASS, Galileo, SBAS, QZSS, BeiDou and NavIC
  (1071-1137): constellation-specific epochs, field-major satellite/cell
  arrays, unavailable-code handling, reconstructed pseudorange/phase range in
  metres, CNR, phase-range rate, half-cycle flag and DF402/DF407 lock-time
  bins.
- Common-signal ID tables with RINEX suffixes for all seven constellations;
  unknown signal IDs preserved.
- Hand-written TypeScript declarations.
