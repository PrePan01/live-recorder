import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { convertToMp4 } from '../../src/recorder/pipeline-ffmpeg.js';
import { StreamRecordingEngine } from '../../src/recorder/stream-recorder.js';
import { videoParameterSets, withParameterSets } from '../../src/recorder/flv-config.js';
import { flvTagTimestamp, type FlvJoinState } from '../../src/recorder/flv-handoff.js';
import { isFlvSequenceHeader, isFlvVideoKeyframe } from '../../src/recorder/flv-tags.js';
import type { RecordingResumeOptions } from '../../src/recorder/engine.js';
import { PreviewManager } from '../../src/api/websocket.js';
import { resolveBin } from '../../src/utils/ffmpeg.js';
import { BilibiliAdapter } from '../../src/platform/bilibili/adapter.js';
import { trackedFfmpegCount } from '../../src/recorder/ffmpeg-registry.js';
import { buildServices, type Services } from '../../src/core/services.js';
import { DEFAULT_SETTINGS } from '../../src/config/defaults.js';

function flvFixture(directory: string, name: string, dimensions: string, sampleRate: number, longGop = false): string {
  const file = path.join(directory, name);
  execFileSync(resolveBin('ffmpeg'), [
    '-v', 'error', '-f', 'lavfi', '-i', `testsrc2=size=${dimensions}:rate=20`,
    '-f', 'lavfi', '-i', `sine=frequency=440:sample_rate=${sampleRate}`,
    '-t', longGop ? '6' : '3', '-c:v', 'libx264', '-preset', 'ultrafast', '-threads', '1',
    '-g', longGop ? '80' : '20', '-sc_threshold', '0', '-bf', '0',
    ...(longGop ? ['-b:v', '12M', '-minrate', '12M', '-maxrate', '12M', '-bufsize', '12M', '-x264-params', 'nal-hrd=cbr:filler=1'] : []),
    '-c:a', 'aac', '-f', 'flv', file,
  ], { timeout: 10_000 });
  return file;
}

it.each([
  'keyframe boundary', 'mid-GOP', 'equivalent AVC packets', 'equivalent AAC headers', 'late AAC configuration', '12 Mbps with 4 second GOPs',
] as const)('preserves decoded video and audio through a FLV handoff at %s', async scenario => {
  const directory = await mkdtemp(path.join(tmpdir(), 'lr-flv-handoff-'));
  try {
    const longGop = scenario === '12 Mbps with 4 second GOPs';
    const boundary = scenario === 'keyframe boundary';
    const source = flvFixture(directory, 'source.flv', longGop ? '1920x1080' : '160x90', 44100, longGop);
    const changed = boundary ? await readFile(flvFixture(directory, 'changed.flv', '192x108', 48000)) : null;
    const recording = path.join(directory, 'recording.flv');
    const bytes = await readFile(source);
    const tags: Buffer[] = [];
    for (let offset = 13; offset + 15 <= bytes.length;) {
      const end = offset + bytes.readUIntBE(offset + 1, 3) + 15;
      tags.push(bytes.subarray(offset, end));
      offset = end;
    }
    const keys = tags.filter(tag => isFlvVideoKeyframe(tag));
    expect(keys).toHaveLength(longGop ? 2 : 3);
    const video = tags.filter(tag => tag[0] === 9 && tag[12] === 1);
    const joinFrame = longGop ? 76 : boundary || scenario === 'late AAC configuration' ? 40 : 30;
    const joinTag = tags.indexOf(video[joinFrame]!);
    const repeatedKey = tags.indexOf(keys[longGop ? 0 : 1]!);
    const primary = Buffer.concat([bytes.subarray(0, 13), ...tags.slice(0, joinTag)]);
    const config = tags.filter(tag => isFlvSequenceHeader(tag));
    const lateAudio = scenario === 'late AAC configuration';
    const replay = tags.slice(repeatedKey);
    if (scenario === 'equivalent AVC packets') {
      // Mirror the CDN repeating SPS/PPS, inserting a timing SEI and rounding CTS
      // while replaying the same compressed pictures before the first new frame.
      const header = config.find(tag => tag[0] === 9)!;
      const sets = videoParameterSets(header.subarray(11, -4))!;
      replay[0] = withParameterSets(replay[0]!, sets);
      const at = replay.indexOf(video[joinFrame - 2]!);
      const packet = Buffer.from(replay[at]!);
      packet.writeUIntBE(1, 13, 3);
      const padded = Buffer.concat([packet.subarray(0, 16), Buffer.from('00000003068000', 'hex'), packet.subarray(16)]);
      padded.writeUIntBE(padded.length - 15, 1, 3);
      padded.writeUInt32BE(padded.length - 4, padded.length - 4);
      replay[at] = padded;
    }
    if (scenario === 'equivalent AAC headers') {
      const index = config.findIndex(tag => tag[0] === 8);
      const original = config[index]!;
      // Switch to the other representation on reconnect, then repeat the original
      // header mid-GOP while inspectFlv is still checking overlapping packets.
      const size = original.readUIntBE(1, 3) === 4 ? 7 : 4;
      const alternate = Buffer.alloc(15 + size);
      original.copy(alternate, 0, 0, 15);
      alternate.writeUIntBE(size, 1, 3);
      if (size === 7) alternate.writeUIntBE(0x56e500, 15, 3);
      alternate.writeUInt32BE(11 + size, 11 + size);
      config[index] = alternate;
      replay.splice(3, 0, original);
    }
    if (lateAudio) replay.splice(3, 0, config.find(tag => tag[0] === 8)!);
    const lateHeader = lateAudio ? replay[3] : undefined;
    const backup = Buffer.concat([
      bytes.subarray(0, 13), ...config.filter(tag => !lateAudio || tag[0] === 9),
      ...replay.map(tag => {
        if (!lateAudio || (tag[0] !== 8 && tag[0] !== 9) || isFlvSequenceHeader(tag)) return tag;
        // The backup can also use a different raw clock origin.
        const packet = Buffer.from(tag);
        const timestamp = flvTagTimestamp(tag, 0) + 120_000;
        packet.writeUIntBE(timestamp & 0xffffff, 4, 3);
        packet[7] = timestamp >>> 24;
        return packet;
      }),
    ]);
    if (longGop) {
      expect(primary.length).toBeGreaterThan(4 * 1024 * 1024);
      expect(backup.indexOf(keys[1]!)).toBeGreaterThan(4 * 1024 * 1024);
    }
    const requests: string[] = [];
    const fetcher = (async (url: string | URL | Request) => {
      const name = new URL(String(url)).pathname;
      requests.push(name);
      if (name === '/missing') return new Response(null, { status: 404 });
      if (name === '/limited') return new Response(null, { status: 429 });
      if (name === '/bad-gateway') return new Response(null, { status: 502 });
      if (name === '/unavailable') return new Response(null, { status: 503 });
      let data = name === '/original' ? primary : name === '/backup' ? backup : name === '/return' ? bytes : changed!;
      if (name === '/other-codec') {
        data = Buffer.from(bytes);
        data[data.indexOf(config.find(tag => tag[0] === 9)!) + 11] = 0x1c; // legacy HEVC
      }
      return new Response(new ReadableStream({
        start(controller) {
          // Make the keyframe and delayed AAC header arrive on different reads.
          const chunkSize = longGop ? 32768 : 401;
          const split = name === '/backup' && lateHeader ? data.indexOf(lateHeader) : -1;
          for (let offset = 0; offset < data.length;) {
            const end = Math.min(offset + chunkSize, offset < split ? split : data.length);
            controller.enqueue(data.subarray(offset, end));
            offset = end;
          }
          controller.close();
        },
      }));
    }) as typeof fetch;
    const state: FlvJoinState = { keyframes: [] };
    let end = 0;
    const attempts: string[] = [];
    const flvJoin: NonNullable<RecordingResumeOptions['flvJoin']> = {
      state,
      sameBroadcast: true,
      attempt: event => attempts.push(`${new URL(event.url).pathname}:${event.stage}:${event.error?.details?.httpStatus ?? ''}`),
    };
    async function pull(name: string, append: boolean, alternates: string[] = []) {
      const events = [];
      for await (const event of new StreamRecordingEngine(fetcher).start(
        {
          url: `https://media.example${name}`, format: 'flv',
          alternateUrls: alternates.map(alternate => `https://media.example${alternate}`),
        },
        recording, { append, timestampOffsetMs: end, flvJoin },
      )) {
        if (event.type === 'completed') end = event.endTimestampMs ?? 0;
        events.push(event);
      }
      return events;
    }
    await pull('/original', false);
    const failedRoute = scenario === 'mid-GOP' ? '/bad-gateway' : lateAudio ? '/unavailable' : '/missing';
    const errorStatus = failedRoute === '/bad-gateway' ? 502 : failedRoute === '/unavailable' ? 503 : 404;
    const recovered = await pull(failedRoute, true, ['/backup']);
    expect(recovered.at(-1)?.type).toBe('completed');
    expect(recovered.some(event => event.type === 'flv_audio_changed')).toBe(false);
    expect(requests).toEqual(['/original', failedRoute, '/backup']);
    expect(attempts).toContain(`${failedRoute}:failed:${errorStatus}`);
    const joined = await readFile(recording);

    const frameHashes = (file: string) => execFileSync(resolveBin('ffmpeg'), [
      '-v', 'error', '-xerror', '-i', file, '-map', '0:v:0', '-f', 'framemd5', '-',
    ], { encoding: 'utf8', timeout: 10_000 }).split('\n')
      .filter(line => /^0,/.test(line)).map(line => line.split(',').at(-1)?.trim());
    // Pixel hashes catch both corrupt frames and duplicates around the splice.
    const expectedFrames = frameHashes(source);
    expect(expectedFrames).toHaveLength(longGop ? 120 : 60);
    expect(frameHashes(recording)).toEqual(expectedFrames);
    execFileSync(resolveBin('ffmpeg'), [
      '-v', 'error', '-xerror', '-i', recording, '-f', 'null', '-',
    ], { timeout: 10_000 });
    const packets = (file: string): { codec_type: string; dts_time: string; pts_time: string; data_hash: string }[] =>
      JSON.parse(execFileSync(resolveBin('ffprobe'), [
        '-v', 'error', '-show_packets', '-show_data_hash', 'sha256',
        '-show_entries', 'packet=codec_type,dts_time,pts_time,data_hash', '-of', 'json', file,
      ], { encoding: 'utf8', timeout: 10_000 })).packets;
    const expectedPackets = packets(source);
    const actualPackets = packets(recording);
    for (const kind of ['audio', 'video']) {
      const before = expectedPackets.filter(packet => packet.codec_type === kind);
      const after = actualPackets.filter(packet => packet.codec_type === kind);
      expect(after.map(packet => packet.data_hash)).toEqual(before.map(packet => packet.data_hash));
      const times = after.map(packet => Number(packet.dts_time));
      expect(times.slice(1).every((time, i) => time > times[i]!)).toBe(true);
      for (let i = 0; i < after.length; i++) {
        expect(Number(after[i]!.dts_time)).toBeCloseTo(Number(before[i]!.dts_time), 3);
        expect(Number(after[i]!.pts_time)).toBeCloseTo(Number(before[i]!.pts_time), 3);
      }
    }

    if (!boundary) return;
    expect((await pull('/limited', true, ['/backup'])).at(-1)).toMatchObject({ type: 'error', error: { details: { httpStatus: 429 } } });
    expect(requests.at(-1)).toBe('/limited');
    expect((await pull('/missing', true, ['/missing?second'])).at(-1)).toMatchObject({ type: 'error', error: { details: { httpStatus: 404 } } });
    // A different codec needs another line, never a second file or mixed codec bytes.
    const events = await pull('/other-codec', true, ['/changed']);
    expect(attempts).toContain('/other-codec:failed:');
    expect(events.at(-1)?.type).toBe('completed');
    expect(events.some(event => event.type === 'flv_audio_changed')).toBe(true);
    // Once the platform omits the broadcast ID, resume at a keyframe without guessing an overlap.
    flvJoin.sameBroadcast = false;
    expect((await pull('/return', true)).at(-1)?.type).toBe('completed');
    const resumed = await readFile(recording);
    expect(resumed.subarray(0, joined.length).equals(joined)).toBe(true);
    for (let at = 13; at < resumed.length;) {
      expect([8, 9, 18]).toContain(resumed[at]);
      const size = resumed.readUIntBE(at + 1, 3) + 11;
      expect(resumed.readUInt32BE(at + size)).toBe(size);
      at += size + 4;
    }
    // In-band parameter sets alter keyframe bytes. Compare decoded pixels across both
    // transitions and verify the same result after the normal conversion pipeline.
    const pixels = (file: string) => execFileSync(resolveBin('ffmpeg'), [
      '-v', 'error', '-xerror', '-i', file, '-map', '0:v', '-vf', 'scale=160:90',
      '-enc_time_base', '1:1000', '-f', 'framemd5', '-',
    ], { encoding: 'utf8', timeout: 10_000 }).split('\n')
      .filter(line => /^0,/.test(line)).map(line => line.split(',').at(-1)?.trim());
    const expected = [...pixels(source), ...pixels(path.join(directory, 'changed.flv')), ...pixels(source)];
    expect(expected).toHaveLength(180);
    const converted = await convertToMp4(recording, { normalizeAudio: true });
    expect(converted).not.toBeNull();
    for (const file of [recording, converted!.outPath]) {
      expect(pixels(file)).toEqual(expected);
      const media = packets(file);
      const ends = ['video', 'audio'].map(kind => {
        const times = media.filter(packet => packet.codec_type === kind).map(packet => Number(packet.dts_time));
        expect(times.length).toBeGreaterThan(170);
        expect(times.slice(1).every((time, i) => time > times[i]!)).toBe(true);
        return times.at(-1)!;
      });
      expect(Math.abs(ends[0]! - ends[1]!)).toBeLessThan(0.1);
      execFileSync(resolveBin('ffmpeg'), ['-v', 'error', '-xerror', '-i', file, '-f', 'null', '-'], { timeout: 10_000 });
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}, 20_000);

it.each(['bilibili', 'douyin', 'huya', 'douyu', 'xiaohongshu'] as const)('keeps one recording and history entry when a cached %s line changes AVC and AAC settings', async platform => {
  const directory = await mkdtemp(path.join(tmpdir(), 'lr-recording-resume-'));
  const services = buildServices({ dbPath: ':memory:', mode: 'fake' });
  try {
    const primary = await readFile(flvFixture(directory, 'source.flv', '160x90', 44100));
    const backup = await readFile(flvFixture(directory, 'changed.flv', '192x108', 48000));
    services.settings.save({ ...structuredClone(DEFAULT_SETTINGS), recordingDirectory: directory });
    const url = {
      bilibili: 'https://live.bilibili.com/123', douyin: 'https://live.douyin.com/123',
      huya: 'https://www.huya.com/123', douyu: 'https://www.douyu.com/123',
      xiaohongshu: 'https://www.xiaohongshu.com/livestream/123',
    }[platform];
    const room = services.rooms.create({ platform, url, displayName: 'handoff' });
    const adapter = services.adapterFor(platform);
    const resolve = vi.spyOn(adapter, 'getStreamUrl').mockResolvedValue({
      url: 'https://primary.test/live.flv', alternateUrls: ['https://backup.test/live.flv?token=private-test'],
      format: 'flv', actualQuality: 'original', streamSessionId: 'same-broadcast',
    });
    const requests: string[] = [];
    services.engineFor = () => new StreamRecordingEngine((async (url, options) => {
      const host = new URL(String(url)).hostname;
      requests.push(host);
      if (host === 'primary.test') return new Response(primary);
      return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(backup);
          options?.signal?.addEventListener('abort', () => controller.close(), { once: true });
        },
      }));
    }) as typeof fetch);
    const log = vi.spyOn(console, 'log');
    try {
      expect(await services.manager.maybeStartRecording(room, { streamSessionId: 'same-broadcast' })).toBe(true);
      await vi.waitFor(() => {
        const records = services.recordings.list({ roomId: room.id }).items;
        expect(records).toHaveLength(1);
        expect(records.filter(record => record.state === 'recording')).toHaveLength(1);
        expect(log.mock.calls.some(call => String(call[0]).includes('host=backup.test stage=first_media'))).toBe(true);
      });
      expect(services.manager.isRoomActive(room.id)).toBe(true);
      expect(requests).toEqual(['primary.test', 'backup.test']);
      expect(resolve).toHaveBeenCalledTimes(1);
      expect(log.mock.calls.every(call => !String(call[0]).includes('private-test'))).toBe(true);
      const original = services.recordings.list({ roomId: room.id }).items[0]!;
      expect(original.metadata?.flvAudioChanged).toBe(true);
      await services.manager.stopRecording(room.id);
      const records = services.recordings.list({ roomId: room.id }).items;
      expect(records).toHaveLength(1);
      const file = original.filePath!;
      expect(records[0]).toMatchObject({
        id: original.id, filePath: file, streamSessionId: 'same-broadcast',
        state: 'completed', fileSizeBytes: (await stat(file)).size,
      });
      expect(file).not.toContain('续录');
      expect((await readdir(path.dirname(file))).filter(name => name.endsWith('.flv'))).toEqual([path.basename(file)]);
      expect(records[0]!.fileSizeBytes).toBeGreaterThan(primary.length);
      execFileSync(resolveBin('ffmpeg'), ['-v', 'error', '-xerror', '-i', file, '-f', 'null', '-'], { timeout: 10_000 });
    } finally {
      log.mockRestore();
    }
  } finally {
    await services.manager.shutdown();
    services.db.close();
    await rm(directory, { recursive: true, force: true });
  }
}, 20_000);

it('decodes a real fragmented AVC/AAC stream after recording and late preview bootstrap', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'lr-live-parser-'));
  try {
    const source = path.join(directory, 'source.flv');
    const recording = path.join(directory, 'recording.flv');
    const late = path.join(directory, 'late.flv');
    execFileSync(resolveBin('ffmpeg'), [
      '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=20',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100',
      '-t', '2', '-c:v', 'libx264', '-preset', 'ultrafast', '-threads', '1',
      '-g', '20', '-bf', '0', '-c:a', 'aac', '-f', 'flv', source,
    ], { timeout: 10_000 });
    const bytes = await readFile(source);
    const preview = new PreviewManager({} as Services);
    const fetcher = (async () => new Response(new ReadableStream({
      start(controller) {
        // Deliberately split headers, audio packets and video keyframes.
        for (let offset = 0; offset < bytes.length; offset += 137)
          controller.enqueue(bytes.subarray(offset, offset + 137));
        controller.close();
      },
    }))) as typeof fetch;
    const engine = new StreamRecordingEngine(fetcher);
    let completed = false;
    for await (const event of engine.start({ url: 'https://example.test/live.flv', format: 'flv' }, recording)) {
      if (event.type === 'preview_data') preview.broadcastFrame('r', event.chunk);
      if (event.type === 'error') throw new Error(event.error.message);
      if (event.type === 'completed') completed = true;
    }
    expect(completed).toBe(true);
    const sent: Buffer[] = [];
    const client = Object.assign(new EventEmitter(), {
      readyState: WebSocket.OPEN, bufferedAmount: 0,
      send(chunk: Buffer) { sent.push(Buffer.from(chunk)); },
    });
    preview.addClient('r', client as unknown as WebSocket);
    expect(sent.length).toBeGreaterThanOrEqual(2);
    await writeFile(late, Buffer.concat(sent));
    const delayedAudio = path.join(directory, 'delayed-audio.flv');
    const rearranged = new PreviewManager({} as Services);
    const delayed: Buffer[] = [];
    const waiting = Object.assign(new EventEmitter(), {
      readyState: WebSocket.OPEN, bufferedAmount: 0,
      send(chunk: Buffer) { delayed.push(chunk); },
      close(code: number) { throw new Error(`Unexpected preview close: ${code}`); },
    });
    rearranged.addClient('r', waiting as unknown as WebSocket);
    rearranged.broadcastFrame('r', bytes.subarray(0, 13));
    let audioConfig: Buffer | undefined;
    for (let offset = 13; offset < bytes.length;) {
      const tag = bytes.subarray(offset, offset + bytes.readUIntBE(offset + 1, 3) + 15);
      offset += tag.length;
      if (tag[0] === 8 && tag[12] === 0 && !audioConfig) {
        audioConfig = tag;
        continue;
      }
      rearranged.broadcastFrame('r', tag);
      if (audioConfig && tag[0] === 9 && tag[11] === 0x17 && tag[12] === 1) {
        expect(delayed).toHaveLength(0);
        rearranged.broadcastFrame('r', audioConfig);
        expect(delayed).toHaveLength(2);
        // Input only contains one AAC sequence header. Release it once.
        audioConfig = undefined;
      }
    }
    await writeFile(delayedAudio, Buffer.concat(delayed));
    for (const [file, expectedFrames] of [[recording, 40], [late, 20], [delayedAudio, 40]] as const) {
      // Decode the packets, not only container metadata, to catch missing SPS,
      // lost fragment bytes and undecodable GOP starts.
      execFileSync(resolveBin('ffmpeg'), ['-v', 'error', '-xerror', '-i', file, '-f', 'null', '-'], { timeout: 10_000 });
      const info = JSON.parse(execFileSync(resolveBin('ffprobe'), [
        '-v', 'error', '-count_frames', '-select_streams', 'v:0',
        '-show_entries', 'stream=codec_name,nb_read_frames', '-of', 'json', file,
      ], { encoding: 'utf8', timeout: 10_000 }));
      expect(info.streams[0].codec_name).toBe('h264');
      const frames = Number(info.streams[0].nb_read_frames);
      expect(frames).toBe(expectedFrames);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('remuxes a Bilibili fMP4 HLS playlist into decodable preview and recording FLV', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'lr-hls-fmp4-'));
  const requested = new Set<string>();
  const referers = new Set<string | undefined>();
  const server = createServer((request, response) => {
    const name = request.url?.split('?')[0]?.slice(1) ?? '';
    if (!/^(live\.m3u8|init\.mp4|live\d+\.m4s)$/.test(name)) {
      response.writeHead(404).end();
      return;
    }
    requested.add(name);
    referers.add(request.headers.referer);
    void readFile(path.join(directory, name)).then(
      bytes => response.end(bytes), () => response.writeHead(404).end(),
    );
  });
  const initialProcessCount = trackedFfmpegCount();
  try {
    execFileSync(resolveBin('ffmpeg'), [
      '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=20',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100',
      '-t', '2', '-c:v', 'libx264', '-preset', 'ultrafast', '-threads', '1',
      '-g', '20', '-bf', '0', '-c:a', 'aac',
      '-f', 'hls', '-hls_time', '1', '-hls_segment_type', 'fmp4', path.join(directory, 'live.m3u8'),
    ], { timeout: 10_000 });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const host = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const adapter = new BilibiliAdapter(async () => Response.json({
      code: 0, data: { live_status: 1, playurl_info: { playurl: { stream: [{
        protocol_name: 'http_hls', format: [{ format_name: 'fmp4', codec: [{
          codec_name: 'avc', current_qn: 250, base_url: '/live.m3u8', url_info: [{ host }],
        }] }],
      }] } } },
    }));
    const source = await adapter.getStreamUrl('https://live.bilibili.com/26924998', 'original');
    expect(source.format).toBe('hls-fmp4');
    const engine = new StreamRecordingEngine();
    const recording = path.join(directory, 'recording.flv');
    const preview = new PreviewManager({} as Services);
    const sent: Buffer[] = [];
    const client = Object.assign(new EventEmitter(), {
      readyState: WebSocket.OPEN, bufferedAmount: 0,
      send(chunk: Buffer) { sent.push(Buffer.from(chunk)); },
    });
    preview.addClient('r', client as unknown as WebSocket);
    let completed = false;
    for await (const event of engine.start(source, recording)) {
      if (event.type === 'preview_data') preview.broadcastFrame('r', event.chunk);
      if (event.type === 'error') throw new Error(event.error.message);
      if (event.type === 'completed') completed = true;
    }
    expect(completed).toBe(true);
    expect(trackedFfmpegCount()).toBe(initialProcessCount);
    expect(requested).toEqual(new Set(['live.m3u8', 'init.mp4', 'live0.m4s', 'live1.m4s']));
    expect(referers).toEqual(new Set(['https://live.bilibili.com/26924998']));
    expect(sent[0]?.subarray(0, 3).toString()).toBe('FLV');
    const previewPath = path.join(directory, 'preview.flv');
    await writeFile(previewPath, Buffer.concat(sent));
    for (const file of [recording, previewPath]) {
      execFileSync(resolveBin('ffmpeg'), ['-v', 'error', '-xerror', '-i', file, '-f', 'null', '-'], { timeout: 10_000 });
      const info = JSON.parse(execFileSync(resolveBin('ffprobe'), [
        '-v', 'error', '-show_entries', 'stream=codec_name', '-of', 'json', file,
      ], { encoding: 'utf8', timeout: 10_000 }));
      expect(info.streams.map((stream: { codec_name: string }) => stream.codec_name).sort()).toEqual(['aac', 'h264']);
    }

    const outcomes = [];
    for await (const event of engine.start({ ...source, url: `${host}/missing.m3u8` }))
      outcomes.push(event);
    expect(outcomes).toMatchObject([{ type: 'error', error: { code: 'NETWORK_UNAVAILABLE', retryable: true } }]);
    expect(trackedFfmpegCount()).toBe(initialProcessCount);
  } finally {
    if (server.listening) await new Promise<void>(resolve => { server.close(() => resolve()); });
    await rm(directory, { recursive: true, force: true });
  }
}, 20_000);
