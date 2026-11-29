import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import type { Writable } from 'node:stream';
import { performance } from 'node:perf_hooks';
import { parentPort, workerData } from 'node:worker_threads';
import { encoderQualityArgs, softwareEncodeArgs, type HwEncoder } from './hw-encode.js';
import { trackFfmpeg } from './ffmpeg-registry.js';
import { WALL_RECORDING_RESOLUTIONS, type WallRecordingQuality } from '../types/settings.js';
import { wallTileLayout, type WallSnapshot, type WallWorkerEvent, type WallWorkerInput } from './wall-types.js';

import { MatroskaLiveParser } from './matroska-live.js';
import { WallMediaTimeline } from './wall-media-timeline.js';

const FPS = 30;
const FRAME_MS = 1000 / FPS;
const AUDIO_BYTES = 48_000 / FPS * 2 * 2;
const MAX_LAG = 90;
// The preview source can carry either FLV or MPEG-TS.
const DEMUX = [
  '-hide_banner', '-nostdin', '-loglevel', 'error', '-probesize', '262144',
  '-analyzeduration', '300000', '-fpsprobesize', '0', '-threads', '1', '-copyts', '-i', 'pipe:0',
];

const port = parentPort!;
const config = workerData as { bin: string; target: string; snapshot: WallSnapshot; encoder: HwEncoder | null; quality: WallRecordingQuality };
const { width: outputWidth, height: outputHeight } = WALL_RECORDING_RESOLUTIONS[config.quality];
const lumaBytes = outputWidth * outputHeight;

function send(message: WallWorkerEvent): void {
  port.postMessage(message);
}

function ffmpeg(args: string[], withAudioInput = false) {
  const child = spawn(config.bin, args, {
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe', withAudioInput ? 'pipe' : 'ignore'],
  }) as ChildProcessWithoutNullStreams;
  const untrack = trackFfmpeg(child);
  child.once('close', untrack);
  child.on('error', () => {});
  child.stdin.on('error', () => {});
  return child;
}

type Frame = NonNullable<ReturnType<WallMediaTimeline['videoAt']>>;

interface Decoder {
  child: ReturnType<typeof ffmpeg>;
  generation: number;
  timeline: WallMediaTimeline;
  lastDataAt: number;
}

let snapshot = config.snapshot;
let layout = wallTileLayout(snapshot.grid, outputWidth, outputHeight);
const decoders = new Map<string, Decoder>();
const connected = new Set<string>();
const canvas = Buffer.allocUnsafe(lumaBytes * 3 / 2);
const silence = Buffer.alloc(AUDIO_BYTES);
const audioMix = new Float32Array(AUDIO_BYTES / 2);
let painted: Array<Frame | null | undefined> = [];

function clearCanvas(): void {
  canvas.fill(16, 0, lumaBytes);
  canvas.fill(128, lumaBytes);
  painted = [];
}

function setConnected(roomId: string, value: boolean): void {
  if (connected.has(roomId) === value) return;
  if (value) connected.add(roomId);
  else connected.delete(roomId);
  send({ type: 'connected', roomId, connected: value });
}

function placeFrame(frame: Frame | null, index: number): void {
  const { width, height, columns } = layout;
  const col = index % columns;
  const row = Math.floor(index / columns);
  const scale = frame ? Math.min(width / frame.width, height / frame.height) : 0;
  const innerWidth = frame ? Math.floor(frame.width * scale / 2) * 2 : 0;
  const innerHeight = frame ? Math.floor(frame.height * scale / 2) * 2 : 0;
  let dstPlane = 0;
  let srcPlane = 0;
  for (let plane = 0; plane < 3; plane++) {
    const div = plane === 0 ? 1 : 2;
    const stride = outputWidth / div;
    const tileWidth = width / div;
    const tileHeight = height / div;
    const srcWidth = (frame?.width ?? 0) / div;
    const srcHeight = (frame?.height ?? 0) / div;
    const copyWidth = innerWidth / div;
    const copyHeight = innerHeight / div;
    const left = Math.floor((tileWidth - copyWidth) / 2);
    const top = Math.floor((tileHeight - copyHeight) / 2);
    const tileStart = dstPlane + (layout.top / div + row * tileHeight) * stride + layout.left / div + col * tileWidth;
    for (let y = 0; y < tileHeight; y++) {
      const dst = tileStart + y * stride;
      if (frame && copyWidth === srcWidth && copyHeight === srcHeight && !left && !top) {
        frame.bytes.copy(canvas, dst, srcPlane + y * srcWidth, srcPlane + (y + 1) * srcWidth);
        continue;
      }
      canvas.fill(plane ? 128 : 16, dst, dst + tileWidth);
      if (!frame || y < top || y >= top + copyHeight) continue;
      const src = srcPlane + Math.floor((y - top) * srcHeight / copyHeight) * srcWidth;
      for (let x = 0; x < copyWidth; x++) canvas[dst + left + x] = frame.bytes[src + Math.floor(x * srcWidth / copyWidth)]!;
    }
    dstPlane += lumaBytes / (div * div);
    srcPlane += srcWidth * srcHeight;
  }
}

function paint(now: number): void {
  for (let slot = 0; slot < layout.columns * layout.rows; slot++) {
    const roomId = snapshot.slots[slot];
    const visible = roomId ? decoders.get(roomId)?.timeline.videoAt(now) ?? null : null;
    if (roomId) setConnected(roomId, Boolean(visible));
    if (painted[slot] === visible) continue;
    if (!visible && painted[slot] === undefined) {
      painted[slot] = null;
      continue;
    }
    placeFrame(visible, slot);
    painted[slot] = visible;
  }
}

function dropDecoder(key: string, preservePresence = false): void {
  const source = decoders.get(key);
  if (source) {
    decoders.delete(key);
    source.child.kill('SIGKILL');
  }
  if (!preservePresence) setConnected(key, false);
}

function startDecoder(
  key: string,
  generation: number,
  width: number,
  height: number,
  timeline = new WallMediaTimeline(),
): Decoder {
  const filters = [
    'fps=30',
    `scale=${width}:${height}:force_original_aspect_ratio=decrease:flags=fast_bilinear`,
    `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2`,
    'setsar=1',
  ].join(',');
  // One demuxer carries both tracks through a timestamped pipe. The muxer
  // also accepts video-only sources. The timeline paces playback, so a decoder
  // reopened at a cached keyframe can catch up instead of replaying it in real time.
  const child = ffmpeg([
    ...DEMUX, '-map', '0:v:0', '-map', '0:a:0?',
    '-filter_threads', '1', '-vf', filters,
    '-c:v', 'rawvideo', '-pix_fmt', 'yuv420p', '-threads:v', '1',
    '-c:a', 'pcm_s16le', '-ac', '2', '-ar', '48000',
    '-max_interleave_delta', '100000', '-cluster_time_limit', '50', '-cluster_size_limit', '1000',
    '-live', '1', '-flush_packets', '1', '-f', 'matroska', 'pipe:1',
  ]);
  const decoder: Decoder = { child, generation, timeline, lastDataAt: performance.now() };
  const parser = new MatroskaLiveParser(false, block => {
    timeline.push(block, width, height, performance.now());
  });
  decoders.set(key, decoder);
  child.stderr.resume();
  child.stdout.on('data', (chunk: Buffer) => {
    if (decoders.get(key) !== decoder) return;
    decoder.lastDataAt = performance.now();
    try {
      parser.push(chunk);
      if (timeline.full) child.stdout.pause();
    } catch {
      child.kill('SIGKILL');
    }
  });
  child.once('close', () => {
    if (decoders.get(key) !== decoder) return;
    dropDecoder(key);
    send({ type: 'sourceFailed', key, generation });
  });
  return decoder;
}

let stopped = false;
let lastError: string | null = null;
let frames = 0;
let nextFrameAt = 0;
let timer: ReturnType<typeof setTimeout> | undefined;
let pendingLayout: WallSnapshot | undefined;
let writing = false;
let audio: Writable | undefined;
let output: ReturnType<typeof ffmpeg> | undefined;
let killTimer: ReturnType<typeof setTimeout> | undefined;
let stderr = '';

function nextAudio(wallTime: number): Buffer {
  audioMix.fill(0);
  let hasAudio = false;
  for (const [key, decoder] of decoders) {
    const gain = snapshot.audioGains[key] ?? 0;
    if (decoder.timeline.mixAudio(wallTime, gain, audioMix)) hasAudio = true;
    if (!decoder.timeline.full && decoder.child.stdout.isPaused()) decoder.child.stdout.resume();
  }
  if (!hasAudio) return silence;
  let peak = 32767;
  for (const sample of audioMix) peak = Math.max(peak, Math.abs(sample));
  const limit = 32767 / peak;
  const chunk = Buffer.allocUnsafe(AUDIO_BYTES);
  for (let index = 0; index < audioMix.length; index++) {
    chunk.writeInt16LE(Math.round(audioMix[index]! * limit), index * 2);
  }
  return chunk;
}

function applyLayout(): void {
  if (!pendingLayout) return;
  const changed = pendingLayout.grid !== snapshot.grid ||
    pendingLayout.slots.some((id, index) => id !== snapshot.slots[index]);
  snapshot = pendingLayout;
  pendingLayout = undefined;
  if (changed) {
    layout = wallTileLayout(snapshot.grid, outputWidth, outputHeight);
    clearCanvas();
  }
}

function tick(): void {
  if (stopped || !output) return;
  const now = performance.now();
  if (now - nextFrameAt > MAX_LAG * FRAME_MS) {
    stop('编码持续跟不上实时录制，请减少直播路数');
    return;
  }
  if (!writing && !audio?.writableNeedDrain && now >= nextFrameAt) {
    applyLayout();
    for (const [key, decoder] of decoders) {
      if (now - decoder.lastDataAt < 12_000) continue;
      dropDecoder(key);
      send({ type: 'sourceFailed', key, generation: decoder.generation });
    }
    paint(nextFrameAt);
    writing = true;
    audio?.write(nextAudio(nextFrameAt));
    frames++;
    nextFrameAt += FRAME_MS;
    output.stdin.write(canvas, error => {
      if (!error) writing = false;
    });
  }
  timer = setTimeout(tick, Math.max(1, Math.min(8, nextFrameAt - performance.now())));
}

function stop(reason: string | null): void {
  if (stopped) return;
  stopped = true;
  lastError = reason;
  clearTimeout(timer);
  for (const key of decoders.keys()) dropDecoder(key);
  output?.stdin.end();
  audio?.end();
  if (output) killTimer = setTimeout(() => output?.kill('SIGKILL'), 4500);
  else finish();
}

function finish(): void {
  clearTimeout(killTimer);
  audio?.destroy();
  send({ type: 'done', frames, error: lastError });
  port.close();
}

function startOutput(encoder: HwEncoder | null): void {
  output = ffmpeg([
    '-hide_banner', '-nostdin', '-loglevel', 'error', '-y',
    // Both raw inputs have explicit formats. Probing PCM can wait for another
    // audio chunk while the compositor is waiting for FFmpeg to read video.
    '-thread_queue_size', '4', '-nofind_stream_info',
    '-f', 'rawvideo', '-pix_fmt', 'yuv420p', '-s', `${outputWidth}x${outputHeight}`, '-r', String(FPS), '-i', 'pipe:0',
    '-thread_queue_size', '16', '-nofind_stream_info',
    '-f', 's16le', '-ar', '48000', '-ac', '2', '-i', 'pipe:3',
    '-map', '0:v:0', '-map', '1:a:0',
    ...(encoder ? ['-c:v', encoder, ...encoderQualityArgs(encoder, 23)] : [...softwareEncodeArgs(23, 'ultrafast'), '-threads:v', '3']),
    '-pix_fmt', 'yuv420p', '-g', '30', '-bf', '0', '-c:a', 'aac', '-b:a', '128k',
    '-movflags', '+empty_moov+frag_keyframe+default_base_moof', '-flush_packets', '1', '-f', 'mp4', config.target,
  ], true);
  audio = output.stdio[3] as Writable;
  audio.on('error', () => {
    // The encoder close handler decides whether the output can be salvaged or retried.
  });
  output.stdout.resume();
  stderr = '';
  output.stderr.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-2048); });
  output.once('close', code => {
    clearTimeout(timer);
    clearTimeout(killTimer);
    if (!stopped && encoder && frames <= FPS * 2 && !/no space|permission denied/i.test(stderr)) {
      audio?.destroy();
      audio = undefined;
      frames = 0;
      startOutput(null);
      return;
    }
    if (!stopped) {
      lastError = /no space/i.test(stderr) ? '磁盘空间不足' : '直播墙编码已中断';
      stopped = true;
      for (const key of decoders.keys()) dropDecoder(key);
    } else if (code !== 0 && !lastError) {
      lastError = /no space/i.test(stderr) ? '磁盘空间不足' : '录像写入未正常结束';
    }
    finish();
  });
  writing = false;
  nextFrameAt = performance.now();
  tick();
}

clearCanvas();
startOutput(config.encoder);

port.on('message', (message: WallWorkerInput) => {
  if (message.type === 'stop') {
    stop(null);
    return;
  }
  if (stopped) return;
  if (message.type === 'layout') {
    pendingLayout = message.snapshot;
    return;
  }
  if (message.type === 'reset') {
    dropDecoder(message.key);
    return;
  }
  // Source messages follow their layout update on the same channel.
  let decoder = decoders.get(message.key);
  if (decoder?.generation !== message.generation) {
    const timeline = decoder?.timeline;
    timeline?.resized();
    dropDecoder(message.key, Boolean(timeline));
    const intended = wallTileLayout((pendingLayout ?? snapshot).grid, outputWidth, outputHeight);
    decoder = startDecoder(message.key, message.generation, intended.width, intended.height, timeline);
  }
  decoder.child.stdin.write(message.chunk, () => {
    send({ type: 'ack', key: message.key, generation: message.generation, bytes: message.chunk.byteLength });
  });
});
