// Decode a few constructed RTCM frames from hex.
// Run: node examples/decode.js
import { RtcmDecoder } from "../src/index.js";

const hex = (s) => Uint8Array.from(s.match(/../g).map((b) => parseInt(b, 16)));

const frames = [
  "D300133ED02A03B9B6ACAD2E8A0300042E08F6C76101F632B5", // 1005 station
  "D300084CE02A0A000AFFEC292F7B", // 1230 GLONASS biases
  "D3003B43202A524121000000120800000000000020004000768C8E91002018003E8F06000000FA7D12013883F8AD0009C40061A8FF15A19E26896D745F50A02125", // GPS MSM4
];

const decoder = new RtcmDecoder();
// Feed in awkward 7-byte chunks to show split-frame buffering.
const stream = Uint8Array.from(frames.flatMap((f) => [...hex(f)]));
for (let i = 0; i < stream.length; i += 7) {
  for (const msg of decoder.push(stream.subarray(i, i + 7))) {
    console.log(JSON.stringify(msg, (k, v) => (v instanceof Uint8Array ? undefined : v), 2));
  }
}
console.log("diagnostics:", decoder.diagnostics);
