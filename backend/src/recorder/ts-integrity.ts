const PACKET = 188;
interface Track {
  counter: number;
  remaining: number;
  firstDts?: number;
  lastDts?: number;
}

/** Streaming TS checks. Carry at most one incomplete packet across reads.
 * No decoding and no assumptions about PID numbering or video frame rate. */
export class TsIntegrity {
  private readonly tracks = new Map<number, Track>();
  private partial?: Buffer;
  private filled = 0;
  private packets = 0;
  private valid = true;
  private discontinuity = false;

  /** Invalid bytes cannot be repaired by reading more of this response. */
  get invalid(): boolean { return !this.valid; }

  push(chunk: Buffer): void {
    if (!this.valid || !chunk.length) return;
    if (!this.packets && !this.filled && chunk[0] !== 0x47) {
      this.valid = false;
      return;
    }
    let pos = 0;
    if (this.filled) {
      pos = chunk.copy(this.partial!, this.filled, 0, Math.min(chunk.length, PACKET - this.filled));
      this.filled += pos;
      if (this.filled < PACKET) return;
      this.packet(this.partial!, 0);
      this.filled = 0;
    }
    while (this.valid && pos + PACKET <= chunk.length) {
      this.packet(chunk, pos);
      pos += PACKET;
    }
    if (this.valid && pos < chunk.length) {
      this.partial ??= Buffer.allocUnsafe(PACKET);
      this.filled = chunk.copy(this.partial, 0, pos);
    }
  }

  private packet(b: Buffer, p: number): void {
    this.packets++;
    const flags = b[p + 1]!, header = b[p + 3]!;
    const pid = ((flags & 31) << 8) | b[p + 2]!;
    if (b[p] !== 0x47 || flags & 128 || !(header & 48)) { this.valid = false; return; }
    if (pid === 8191) return;
    const extra = header & 32 ? b[p + 4]! + 1 : 0;
    if (extra > 184) { this.valid = false; return; }
    if (extra > 1 && b[p + 5]! & 128) {
      this.tracks.delete(pid);
      this.discontinuity = true;
    }
    if (!(header & 16)) return;
    const start = p + 4 + extra;
    const bytes = 184 - extra;
    const counter = header & 15;
    let track = this.tracks.get(pid);
    if (track && counter !== ((track.counter + 1) & 15)) { this.valid = false; return; }
    if (flags & 64) {
      if (track && track.remaining > 0) { this.valid = false; return; }
      // Only elementary streams with a PES header. PSI and null packets
      // have different continuity and length semantics.
      if (bytes < 6 || b.readUIntBE(start, 3) !== 1) return;
      const length = b.readUInt16BE(start + 4);
      if (!track) {
        track = { counter, remaining: 0 };
        this.tracks.set(pid, track);
      }
      track.remaining = length ? length + 6 : 0;
      const mode = bytes >= 14 ? b[start + 7]! >> 6 : 0;
      if (mode === 2 || (mode === 3 && bytes >= 19)) {
        const i = start + (mode === 3 ? 14 : 9);
        const ticks = ((b[i]! >> 1) & 7) * 2 ** 30 + (b.readUInt16BE(i + 1) >> 1) * 32768 +
          (b.readUInt16BE(i + 3) >> 1);
        track.firstDts ??= ticks;
        track.lastDts = ticks;
      }
    }
    if (track) {
      track.counter = counter;
      track.remaining = Math.max(0, track.remaining - bytes);
    }
  }

  complete(duration?: number): boolean {
    if (!this.valid || this.filled || this.packets < 3 || !this.tracks.size) return false;
    let span = 0;
    for (const track of this.tracks.values()) {
      if (track.remaining) return false;
      if (track.lastDts !== undefined && track.firstDts !== undefined)
        span = Math.max(span, (track.lastDts - track.firstDts) / 90000);
    }
    // EXTINF is rounded by some CDNs. Only reject substantial shortfalls
    // supported by a measured span, never use TARGETDURATION as a minimum.
    return !duration || this.discontinuity || !span || span + Math.max(0.5, duration * 0.2) >= duration;
  }
}

export function declaredBytes(headers: Headers): number | undefined {
  const raw = headers.get("content-length");
  if (raw === null || headers.get("content-encoding")) return;
  const size = Number(raw);
  return Number.isSafeInteger(size) && size >= 0 ? size : undefined;
}
