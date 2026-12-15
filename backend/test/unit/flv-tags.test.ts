import { expect, it } from 'vitest';
import { isFlvSequenceHeader, isFlvVideoKeyframe } from '../../src/recorder/flv-tags.js';
import { FlvTimestampNormalizer, type FlvTagInfo } from '../../src/recorder/stream-recorder.js';

const header = Buffer.from([70, 76, 86, 1, 5, 0, 0, 0, 9, 0, 0, 0, 0]);
function tag(payload: Buffer, timestamp = 0, type = 9) {
  const value = Buffer.alloc(payload.length + 15);
  value[0] = type;
  value.writeUIntBE(payload.length, 1, 3);
  value.writeUIntBE(timestamp, 4, 3);
  payload.copy(value, 11);
  value.writeUInt32BE(payload.length + 11, payload.length + 11);
  return value;
}

it.each([7, 12])('legacy codec %s distinguishes configuration, media and sequence end', codec => {
  expect(isFlvSequenceHeader(tag(Buffer.from([0x10 | codec, 0])))).toBe(true);
  expect(isFlvVideoKeyframe(tag(Buffer.from([0x10 | codec, 0])))).toBe(false);
  expect(isFlvVideoKeyframe(tag(Buffer.from([0x10 | codec, 1])))).toBe(true);
  expect(isFlvVideoKeyframe(tag(Buffer.from([0x10 | codec, 2])))).toBe(false);
  expect(isFlvVideoKeyframe(tag(Buffer.from([0x20 | codec, 1])))).toBe(false);
});

it('does not read an empty tag payload from PreviousTagSize or the next tag', () => {
  expect(isFlvVideoKeyframe(tag(Buffer.alloc(0)))).toBe(false);
  expect(isFlvSequenceHeader(tag(Buffer.from([0xaf]), 0, 8))).toBe(false);
  expect(isFlvSequenceHeader(tag(Buffer.from([0x90])))).toBe(false);
});

it.each(['hvc1', 'av01', 'vp09'])('indexes enhanced %s configuration and keyframes without treating sequence end as media', codec => {
  const payload = (first: number) => Buffer.concat([Buffer.from([first]), Buffer.from(codec), Buffer.alloc(4)]);
  const seq = tag(payload(0x90));
  const end = tag(payload(0x92), 100000);
  const delta = tag(payload(0xa1), 100020);
  const key = tag(payload(0x93), 100040);
  const next = tag(payload(0xa1), 100080);
  const noted: FlvTagInfo[] = [];
  const normalizer = new FlvTimestampNormalizer({ rebaseFromFirstMedia: true, requireKeyframe: true, onTag: info => noted.push(info) });
  const input = Buffer.concat([header, seq, end, delta, key, next]);
  const parts: Buffer[] = [];
  for (let i = 0; i < input.length; i += 3) parts.push(...normalizer.push(input.subarray(i, i + 3)));
  expect(noted.map(info => [info.seqHeader, info.keyframe, info.ts])).toEqual([[true, false, 0], [false, true, 0]]);
  expect(noted.map(info => info.fileOffset)).toEqual([header.length, header.length + seq.length]);
  expect(Buffer.concat(parts).length).toBe(header.length + seq.length + key.length + next.length);
  expect(normalizer.lastTimestampMs).toBe(40);
});

it('preserves output boundaries, timestamps and seek offsets at every FLV split point', () => {
  const config = tag(Buffer.from([0x17, 0]));
  const delta = tag(Buffer.from([0x27, 1]), 89990);
  const key = tag(Buffer.from([0x17, 1, 3]), 90000);
  const audio = tag(Buffer.from([0xaf, 1]), 90017, 8);
  const input = Buffer.concat([header, config, delta, key, audio]);
  const expected = [
    tag(Buffer.from([0x17, 0]), 500),
    tag(Buffer.from([0x17, 1, 3]), 500),
    tag(Buffer.from([0xaf, 1]), 517, 8),
  ];
  const ends = [header.length + config.length, input.length - audio.length, input.length];
  for (let split = 0; split <= input.length; split++) {
    const noted: FlvTagInfo[] = [];
    const norm = new FlvTimestampNormalizer({
      skipHeader: true, requireKeyframe: true, offsetMs: 500, appendBaseBytes: 700,
      onTag: info => noted.push(info),
    });
    const first = norm.push(Buffer.from(input.subarray(0, split)));
    expect(first.length).toBe(ends.filter(end => end <= split).length);
    const second = norm.push(Buffer.from(input.subarray(split)));
    expect([...first, ...second]).toEqual(expected);
    expect(noted.map(info => [info.ts, info.fileOffset])).toEqual([[500, 700], [500, 700 + config.length]]);
    expect(norm.lastTimestampMs).toBe(517);
    expect(norm.remaining()).toHaveLength(0);
  }
});

it('assembles a large keyframe from reused input buffers without overwriting earlier output', () => {
  const payload = Buffer.alloc(1024 * 1024 + 31, 0x55);
  payload.set([0x17, 1]);
  const key = tag(payload, 123);
  const norm = new FlvTimestampNormalizer();
  expect(norm.push(header)).toEqual([header]);
  const scratch = Buffer.alloc(4093);
  const parts: Buffer[] = [];
  for (let i = 0; i < key.length; i += scratch.length) {
    const size = key.copy(scratch, 0, i, i + scratch.length);
    parts.push(...norm.push(scratch.subarray(0, size)));
    scratch.fill(0);
  }
  expect(parts).toHaveLength(1);
  expect(parts[0]!.equals(key)).toBe(true);
  expect(norm.remaining()).toHaveLength(0);
});

it('discards truncated headers, payloads and trailers without emitting them or indexing them', () => {
  const key = tag(Buffer.from([0x17, 1, 2, 3]));
  const input = Buffer.concat([header, key]);
  for (let end = 0; end < input.length; end++) {
    const noted: FlvTagInfo[] = [];
    const norm = new FlvTimestampNormalizer({ onTag: info => noted.push(info) });
    const parts: Buffer[] = [];
    for (let i = 0; i < end; i++) parts.push(...norm.push(input.subarray(i, i + 1)));
    expect(parts).toEqual(end >= header.length ? [header] : []);
    expect(norm.remaining()).toHaveLength(0);
    expect(noted).toHaveLength(0);
    expect(norm.hasMedia).toBe(false);
  }
});
