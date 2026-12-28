import { expect, it } from "vitest";
import { declaredBytes, TsIntegrity } from "../../src/recorder/ts-integrity.js";

function segment() {
  const bytes = Buffer.alloc(188 * 5);
  for (let i = 0; i < 5; i++) bytes.set([0x47, i ? 1 : 0x41, 0, 0x10 | ((14 + i) % 16)], i * 188);
  bytes.set([0, 0, 1, 0xc0], 4);
  bytes.writeUInt16BE(5 * 184 - 6, 8);
  return bytes;
}

function complete(bytes: Buffer, duration?: number) {
  const check = new TsIntegrity();
  for (let i = 0; i < bytes.length; i += 71) check.push(bytes.subarray(i, i + 71));
  return check.complete(duration);
}

it("checks packet counters through wraparound and rejects incomplete PES across reads", () => {
  const bytes = segment();
  expect(complete(bytes)).toBe(true);
  for (const size of [1, 187, 188, 200, 376, 564, 752, 939]) expect(complete(bytes.subarray(0, size))).toBe(false);
  expect(complete(Buffer.concat([bytes.subarray(0, 376), bytes.subarray(564)]))).toBe(false);
  bytes[189] = 0x81;
  expect(complete(bytes)).toBe(false);
});

it("detects a short time span even for unbounded video PES packets", () => {
  const bytes = segment();
  for (let i = 0; i < 5; i++) {
    const start = 188 * i;
    bytes[start + 1] = 0x41;
    bytes.set([0, 0, 1, 0xe0, 0, 0, 0x80, 0x80, 5, 0x21, 0, 1], start + 4);
    bytes.writeUInt16BE(((i * 4500) << 1) | 1, start + 16);
  }
  expect(complete(bytes, 0.25)).toBe(true);
  expect(complete(bytes, 2)).toBe(false);
});

it("uses content length only when it measures the received bytes", () => {
  const headers = new Headers({ "Content-Length": "752" });
  expect(declaredBytes(headers)).toBe(752);
  headers.set("content-encoding", "gzip");
  expect(declaredBytes(headers)).toBeUndefined();
});
