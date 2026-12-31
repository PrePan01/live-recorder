/**
 * Some CDNs append the optional sync extension (0x2b7, type 5, SBR absent)
 * to an otherwise identical two-byte AAC-LC AudioSpecificConfig. Compare the
 * original FLV payloads without modifying the headers written to the file.
 */
export function sameAudioConfig(a: Buffer, b: Buffer): boolean {
  if (a.equals(b)) return true;
  const short = a.length < b.length ? a : b;
  const long = short === a ? b : a;
  if (short.length !== 4 || long.length !== 7 || short[0]! >> 4 !== 10 || short[1] !== 0 ||
      !long.subarray(0, 4).equals(short) || long.readUIntBE(4, 3) !== 0x56e500) return false;

  // Indexed sample rate, explicit channel layout and ordinary GASpecificConfig.
  // PCE, explicit rates and unknown or active extensions require exact equality.
  const asc = short.readUInt16BE(2);
  const rateIndex = (asc >> 7) & 15;
  const channels = (asc >> 3) & 15;
  return (asc >> 11) === 2 && rateIndex <= 12 && channels >= 1 && channels <= 7 && (asc & 7) === 0;
}

/** FLV sequence header payload, excluding the tag header and PreviousTagSize. */
function codec(config: Buffer): string {
  if (config[0]! & 0x80) return config.toString("ascii", 1, 5);
  return (config[0]! & 15) === 7 ? "avc1" : "hvc1";
}

function lengthSize(config: Buffer): number {
  const index = codec(config) === "avc1" ? 9 : 26;
  return config.length > index ? (config[index]! & 3) + 1 : 0;
}

/** High-profile AVC can carry four optional avcC fields after the PPS.
 * Some CDNs omit them or disagree on the chroma hint. Require the complete
 * SPS/PPS (including the actual chroma/bit depth) and framing to match. */
function avcWithoutHints(config: Buffer): Buffer {
  if (config.length < 16 || config[0] !== 0x17 || config[5] !== 1 || config[6] !== 100) return config;
  const suffix = config.readUInt32BE(config.length - 4);
  if (suffix !== 0xfcf8f800 && suffix !== 0xfdf8f800) return config;
  let offset = 11;
  for (let group = 0; group < 2; group++) {
    const count = group === 0 ? config[10]! & 31 : config[offset++]!;
    if (!count) return config;
    for (let n = 0; n < count; n++) {
      if (offset + 2 > config.length) return config;
      const size = config.readUInt16BE(offset);
      if (!size) return config;
      offset += 2 + size;
    }
  }
  return offset === config.length - 4 ? config.subarray(0, offset) : config;
}

export function sameVideoConfig(a: Buffer, b: Buffer): boolean {
  return a.equals(b) || avcWithoutHints(a).equals(avcWithoutHints(b));
}

/** A single MP4 sample entry cannot switch codec or NAL length framing. */
export function sameVideoFraming(previous: Buffer, next: Buffer): boolean {
  return codec(previous) === codec(next) && lengthSize(previous) === lengthSize(next);
}

/**
 * Older FFmpeg stream-copy muxers keep only the initial avcC/hvcC. Carry
 * replacement parameter sets in-band at random access points too, so seeking
 * after a resolution/encoder change does not require playing through the join.
 */
export function videoParameterSets(config: Buffer): Buffer | undefined {
  const width = lengthSize(config);
  if (!width || config[5] !== 1) return;
  const units: Buffer[] = [];
  let offset = 0;
  function readUnits(count: number, include = true): boolean {
    for (let i = 0; i < count; i++) {
      if (offset + 2 > config.length) return false;
      const size = config.readUInt16BE(offset);
      offset += 2;
      if (!size || offset + size > config.length || size >= 256 ** width) return false;
      if (include) {
        const length = Buffer.allocUnsafe(width);
        length.writeUIntBE(size, 0, width);
        units.push(length, config.subarray(offset, offset + size));
      }
      offset += size;
    }
    return true;
  }
  if (codec(config) === "avc1") {
    offset = 11;
    if (!readUnits(config[10]! & 31) || offset >= config.length) return;
    if (!readUnits(config[offset++]!)) return;
  } else if (codec(config) === "hvc1") {
    offset = 28;
    for (let i = 0; i < config[27]!; i++) {
      if (offset + 3 > config.length) return;
      const type = config[offset]! & 63;
      const count = config.readUInt16BE(offset + 1);
      offset += 3;
      if (!readUnits(count, type >= 32 && type <= 34)) return;
    }
  }
  return units.length ? Buffer.concat(units) : undefined;
}

export function withParameterSets(tag: Buffer, sets: Buffer): Buffer {
  const first = tag[11]!;
  const offset = 11 + (first & 0x80 && (first & 15) === 1 ? 8 : 5);
  const size = tag.length - 15 + sets.length;
  if (size > 0xffffff || tag.length <= offset + 4 || tag.subarray(offset, offset + sets.length).equals(sets))
    return tag;
  const result = Buffer.concat([tag.subarray(0, offset), sets, tag.subarray(offset)]);
  result.writeUIntBE(size, 1, 3);
  result.writeUInt32BE(size + 11, result.length - 4);
  return result;
}

/** Only infer packet duration for the common 1024-sample AAC-LC format. */
export function aacFrameMs(config?: Buffer): number | undefined {
  if (!config || config.length < 4 || config[0]! >> 4 !== 10 ||
      config[2]! >> 3 !== 2 || (config[3]! & 7)) return;
  const rate = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050,
    16000, 12000, 11025, 8000, 7350][(config.readUInt16BE(2) >> 7) & 15];
  return rate ? 1024000 / rate : undefined;
}
