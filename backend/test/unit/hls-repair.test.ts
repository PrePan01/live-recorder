import { expect, it } from "vitest";
import { repairWindow } from "../../src/recorder/hls-repair.js";

const url = "https://cdn.test/room/index.m3u8";
const list = (tag: string) => ["#EXTM3U", "#EXT-X-MEDIA-SEQUENCE:42", tag, "#EXTINF:2,", "a.ts"].join("\r\n");

it("accepts a stable discontinuity counter without accepting an actual discontinuity", () => {
  expect(repairWindow(list("#EXT-X-DISCONTINUITY-SEQUENCE:7"), url)).toEqual({
    epoch: "7", items: [{ seq: 42, duration: 2, url: "https://cdn.test/room/a.ts" }],
  });
});

it.each(["DISCONTINUITY", "DISCONTINUITY-SEQUENCE:x", "GAP", "MAP:URI=init.mp4", "KEY:METHOD=AES-128",
  "BYTERANGE:100", "STREAM-INF:BANDWIDTH=500"])("rejects incompatible repair windows: %s", tag => {
  expect(() => repairWindow(list("#EXT-X-" + tag), url)).toThrow();
});

it("does not forward recovery requests to untrusted origins", () => {
  expect(() => repairWindow(list("https://foreign.test/seg.ts"), url)).toThrow("origin");
});
