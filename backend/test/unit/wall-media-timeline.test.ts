import { expect, it } from 'vitest';
import { WallMediaTimeline } from '../../src/recorder/wall-media-timeline.js';

it('preserves the source delay when FFmpeg emits later audio before the first video', () => {
  const timeline = new WallMediaTimeline();
  const audio = Buffer.alloc(4, 1);
  const video = Buffer.alloc(6);
  timeline.push({ type: 'audio', timestampMs: 2900, bytes: audio }, 2, 2, 0);
  timeline.push({ type: 'video', timestampMs: 1400, bytes: video }, 2, 2, 10);

  const mix = new Float32Array(2);
  expect(timeline.videoAt(120)?.bytes).toBe(video);
  expect(timeline.mixAudio(120, 1, mix)).toBe(false);
  expect(timeline.mixAudio(1620, 1, mix)).toBe(true);
});

it('does not rewind playback when an older block arrives after startup', () => {
  const timeline = new WallMediaTimeline();
  const video = Buffer.alloc(6);
  timeline.push({ type: 'video', timestampMs: 1400, bytes: video }, 2, 2, 0);
  expect(timeline.videoAt(120)?.bytes).toBe(video);
  timeline.push({ type: 'audio', timestampMs: 0, bytes: Buffer.alloc(4) }, 2, 2, 130);
  const next = Buffer.alloc(6);
  timeline.push({ type: 'video', timestampMs: 1433, bytes: next }, 2, 2, 140);
  expect(timeline.videoAt(153)?.bytes).toBe(next);
});
