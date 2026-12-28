import type { MatroskaMediaBlock } from './matroska-live.js';

const SAMPLE_RATE = 48_000;
const SAMPLES_PER_MS = SAMPLE_RATE / 1000;
const PCM_FRAME_BYTES = 4; // Stereo signed 16-bit.
const PLAYOUT_BUFFER_MS = 120;
const MAX_VIDEO_QUEUE = 8;
const MAX_AUDIO_QUEUE = 24;
const VIDEO_STALE_MS = 2500;

interface VideoFrame {
  bytes: Buffer;
  width: number;
  height: number;
  sample: number;
}

interface AudioPacket {
  start: number;
  end: number;
  bytes: Buffer;
}

export class WallMediaTimeline {
  private clock?: { sourceSample: number; wallTime: number };
  private videoQueue: VideoFrame[] = [];
  private audioQueue: AudioPacket[] = [];
  private displayed: VideoFrame | null = null;
  private lastAudioEnd: number | undefined;

  get full(): boolean {
    return this.videoQueue.length >= MAX_VIDEO_QUEUE || this.audioQueue.length >= MAX_AUDIO_QUEUE;
  }

  resized(): void {
    // The new decoder starts from a cached keyframe, on the same source clock.
    this.videoQueue = [];
  }

  push(block: MatroskaMediaBlock, width: number, height: number, now: number): void {
    const sample = Math.round(block.timestampMs * SAMPLES_PER_MS);
    this.clock ??= { sourceSample: sample, wallTime: now + PLAYOUT_BUFFER_MS };
    // FFmpeg can emit delayed audio before earlier video. Keep the playout
    // deadline fixed and only adjust the source origin before playback starts.
    if (now < this.clock.wallTime && sample < this.clock.sourceSample) {
      this.clock.sourceSample = sample;
    }
    if (block.type === 'video') {
      if (block.bytes.length === width * height * 3 / 2 && sample > (this.displayed?.sample ?? -Infinity))
        this.videoQueue.push({ bytes: block.bytes, width, height, sample });
      return;
    }
    const count = Math.floor(block.bytes.length / PCM_FRAME_BYTES);
    const previous = this.lastAudioEnd;
    // Matroska timestamps are rounded to milliseconds. Snap adjacent PCM
    // packets to their exact sample boundary without erasing real gaps.
    const start = previous !== undefined && Math.abs(sample - previous) <= SAMPLES_PER_MS ? previous : sample;
    const end = start + count;
    if (previous !== undefined && end <= previous) return;
    const retainedStart = Math.max(start, previous ?? start);
    this.audioQueue.push({
      start: retainedStart, end,
      bytes: block.bytes.subarray((retainedStart - start) * PCM_FRAME_BYTES),
    });
    this.lastAudioEnd = end;
  }

  videoAt(wallTime: number): VideoFrame | null {
    const sample = this.sampleAt(wallTime);
    while (this.videoQueue[0] && this.videoQueue[0].sample <= sample) {
      this.displayed = this.videoQueue.shift()!;
    }
    return this.displayed && sample - this.displayed.sample < VIDEO_STALE_MS * SAMPLES_PER_MS
      ? this.displayed : null;
  }

  mixAudio(wallTime: number, gain: number, into: Float32Array): boolean {
    const start = this.sampleAt(wallTime);
    if (!Number.isFinite(start)) return false;
    const end = start + into.length / 2;
    while (this.audioQueue[0] && this.audioQueue[0].end <= start) this.audioQueue.shift();
    if (!gain) return false;
    let mixed = false;
    for (const packet of this.audioQueue) {
      if (packet.start >= end) break;
      const first = Math.max(packet.start, start);
      const last = Math.min(packet.end, end);
      for (let sample = first; sample < last; sample++) {
        const input = (sample - packet.start) * PCM_FRAME_BYTES;
        const output = (sample - start) * 2;
        into[output] = into[output]! + packet.bytes.readInt16LE(input) * gain;
        into[output + 1] = into[output + 1]! + packet.bytes.readInt16LE(input + 2) * gain;
        mixed = true;
      }
    }
    return mixed;
  }

  private sampleAt(wallTime: number): number {
    if (!this.clock) return -Infinity;
    return this.clock.sourceSample + Math.round((wallTime - this.clock.wallTime) * SAMPLES_PER_MS);
  }
}
