import { describe, expect, it } from 'vitest';
import { sameAudioConfig, sameVideoConfig, sameVideoFraming, videoParameterSets, withParameterSets } from '../../src/recorder/flv-config.js';

describe('FLV AAC sequence headers', () => {
  it.each(['af001210', 'af001190', 'af001208'])('accepts a disabled SBR extension in either direction for %s', hex => {
    const short = Buffer.from(hex, 'hex');
    const long = Buffer.from(hex + '56e500', 'hex');
    expect(sameAudioConfig(short, long)).toBe(true);
    expect(sameAudioConfig(long, short)).toBe(true);
  });

  it.each([
    ['af001210', 'af00119056e500'], // different sampling rate
    ['af001210', 'af00120856e500'], // different channel count
    ['af001210', 'af00121056e580'], // SBR present
    ['af001210', 'af00121056e5'],   // truncated
    ['af001210', 'af00121056e50001'],
    ['af001210', 'af001210000000'],
    ['af001210', 'ae00121056e500'],
    ...['af001200', 'af001790', 'af001214', 'af002a10', 'af011210', '2f001210']
      .map(hex => [hex, hex + '56e500']),
  ])('keeps different or unsupported headers distinct: %s vs %s', (x, y) => {
    const a = Buffer.from(x!, 'hex');
    const b = Buffer.from(y!, 'hex');
    expect(sameAudioConfig(a, b)).toBe(false);
    expect(sameAudioConfig(b, a)).toBe(false);
    expect(sameAudioConfig(b, Buffer.from(b))).toBe(true);
  });
});

const avc = Buffer.from('1700000000 01640028ff e100026701 0100026802'.replaceAll(' ', ''), 'hex');
const hevc = Buffer.concat([
  Buffer.from('9068766331', 'hex'), // enhanced RTMP hvc1
  Buffer.from([1]), Buffer.alloc(20), Buffer.from([0xff, 4]),
  Buffer.from('a0000100024001 a1000100024201 a2000100024401 a7000100024e01'.replaceAll(' ', ''), 'hex'),
]);

describe('FLV parameter changes in one recording', () => {
  it('matches optional AVC hints only after complete identical parameter sets', () => {
    const plain = Buffer.concat([avc, Buffer.from('fcf8f800', 'hex')]);
    const other = Buffer.concat([avc, Buffer.from('fdf8f800', 'hex')]);
    expect(sameVideoConfig(plain, other)).toBe(true);
    expect(sameVideoConfig(other, avc)).toBe(true);
    const changed = Buffer.from(plain);
    changed[14] = 3;
    expect(sameVideoConfig(changed, other)).toBe(false);
    expect(sameVideoConfig(plain, Buffer.concat([avc, Buffer.from('fdf8f801', 'hex')]))).toBe(false);
    const truncated = Buffer.from(plain);
    truncated[12] = 255;
    expect(sameVideoConfig(truncated, truncated.subarray(0, -4))).toBe(false);
  });

  it('extracts AVC and HEVC parameter sets without embedding HEVC SEI', () => {
    expect(videoParameterSets(avc)?.toString('hex')).toBe('000000026701000000026802');
    expect(videoParameterSets(hevc)?.toString('hex')).toBe('000000024001000000024201000000024401');
    for (const config of [avc, hevc]) {
      expect(videoParameterSets(config.subarray(0, -1))).toBeUndefined();
      expect(videoParameterSets(config.subarray(0, 5))).toBeUndefined();
    }
  });

  it('distinguishes a new profile from a change of codec or packet framing', () => {
    const other = Buffer.from(avc);
    other[8] = 50;
    expect(sameVideoFraming(avc, other)).toBe(true);
    other[9] = 0xfd;
    expect(sameVideoFraming(avc, other)).toBe(false);
    expect(sameVideoFraming(avc, hevc)).toBe(false);
  });

  it.each(['1701000000', '9168766331000001', '9368766331'])('preserves the packet header for %s', hex => {
    const header = Buffer.from(hex, 'hex');
    const payload = Buffer.from('000000026501', 'hex');
    const tag = Buffer.concat([Buffer.alloc(11), header, payload, Buffer.alloc(4)]);
    tag[0] = 9;
    const sets = videoParameterSets(header[0] === 0x17 ? avc : hevc)!;
    const updated = withParameterSets(tag, sets);
    expect(updated.subarray(11, -4)).toEqual(Buffer.concat([header, sets, payload]));
    expect(updated.readUIntBE(1, 3)).toBe(updated.length - 15);
    expect(updated.readUInt32BE(updated.length - 4)).toBe(updated.length - 4);
    expect(withParameterSets(updated, sets)).toBe(updated);
  });
});
