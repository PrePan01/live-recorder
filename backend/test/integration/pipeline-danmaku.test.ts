import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { buildApp } from '../../src/api/server.js';
import { DEFAULT_SETTINGS } from '../../src/config/defaults.js';
import { buildServices } from '../../src/core/services.js';
import { DanmakuStore } from '../../src/danmaku/store.js';
import * as danmakuExport from '../../src/danmaku/export.js';
import { resolveBin } from '../../src/utils/ffmpeg.js';

const headers = { host: '127.0.0.1:43120' };

it('exports after audio, follows the final video name and preserves existing files', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'lr-pipeline-danmaku-'));
  const services = buildServices({ dbPath: ':memory:' });
  const { app } = buildApp(services);
  try {
    const file = path.join(directory, 'sample.flv');
    execFileSync(resolveBin('ffmpeg'), [
      '-v', 'error', '-f', 'lavfi', '-i', 'color=s=96x64:r=10:d=2',
      '-f', 'lavfi', '-i', 'sine=duration=2', '-c:v', 'libx264', '-c:a', 'aac', file,
    ], { timeout: 10_000 });
    // The historical sidecar sits beside the video rather than in .danmaku.
    await writeFile(path.join(directory, 'sample.danmaku.jsonl'), JSON.stringify({
      id: 'a', tMs: 500, wallMs: 1000, text: '录制弹幕',
    }) + '\n');
    await writeFile(path.join(directory, 'sample_c.srt'), 'existing output');
    const room = services.rooms.create({ platform: 'bilibili', url: 'https://live.bilibili.com/1', displayName: '样例' });
    const recording = services.recordings.create({
      roomId: room.id, roomName: room.displayName, platform: room.platform, streamSessionId: null, streamTitle: '样例',
    });
    services.recordings.update(recording.id, { state: 'completed', filePath: file });
    services.settings.save({ ...structuredClone(DEFAULT_SETTINGS), encodingMode: 'software', pipeline: {
      ...services.pipeline.pipelineConfig(), enabled: true, verify: false, exportCover: false, exportAudio: true,
      exportDanmaku: true, danmakuFormats: ['xml', 'ass', 'srt'], outputFormat: 'mp4', crf: 23,
    } });
    services.pipeline.enqueue(recording.id);
    await vi.waitFor(() => expect(services.pipeline.busy).toBe(false), { timeout: 10_000 });

    const run = services.pipeline.repo.runForRecording(recording.id)!;
    expect(run.status).toBe('ok');
    const afterAudio = run.artifacts.map(artifact => artifact.step);
    expect(afterAudio.slice(afterAudio.indexOf('audio'), afterAudio.indexOf('compress') + 1))
      .toEqual(['audio', 'danmaku', 'convert', 'compress']);
    const artifact = run.artifacts.find(item => item.step === 'danmaku')!;
    const videoPath = path.join(directory, 'sample_c.mp4');
    const paths = ['xml', 'ass', 'srt'].map(format => path.join(directory, `sample_c (1).${format}`));
    expect(services.recordings.get(recording.id)?.filePath).toBe(videoPath);
    expect(artifact).toMatchObject({ status: 'ok', path: paths[0], outputFiles: { videoPath, paths } });
    const [xml, ass, srt] = await Promise.all(paths.map(output => readFile(output, 'utf8')));
    expect(xml).toContain('录制弹幕</d>');
    expect(ass).toContain('PlayResX: 96\nPlayResY: 64');
    expect(ass).toContain('录制弹幕');
    expect(srt).toMatch(/00:00:00,500 --> 00:00:02,\d{3}\n录制弹幕/);
    expect(await readFile(path.join(directory, 'sample_c.srt'), 'utf8')).toBe('existing output');
    expect(await readdir(directory)).not.toContain('sample.xml');
    const url = `/api/v1/recordings/${recording.id}/pipeline/artifacts/${artifact.id}/open`;
    expect((await app.inject({ method: 'POST', url, headers, payload: { target: 'file' } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url, headers, payload: { target: 'file', outputIndex: 2 } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url, headers, payload: { target: 'file', outputIndex: 3 } })).statusCode).toBe(404);
  } finally {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  }
}, 15_000);

it('handles single-format export, unavailable input, write failure and older snapshots', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'lr-pipeline-danmaku-skipped-'));
  const services = buildServices({ dbPath: ':memory:' });
  const { app } = buildApp(services);
  try {
    const room = services.rooms.create({ platform: 'bilibili', url: 'https://live.bilibili.com/1', displayName: '样例' });
    const config = { enabled: true, verify: false, exportCover: false };
    services.settings.save({ ...structuredClone(DEFAULT_SETTINGS), pipeline: {
      ...services.pipeline.pipelineConfig(), ...config, exportDanmaku: true, danmakuFormats: ['xml'],
    } });
    for (const [name, status, reason] of [
      ['missing', 'skipped', '该录像没有可用的弹幕录制文件'],
      ['empty', 'skipped', '该录像没有可定位到视频时间的弹幕'],
      ['legacy', null, null],
      ['single', 'ok', null],
      ['failed', 'failed', '磁盘写入失败'],
    ] as const) {
      const file = path.join(directory, `${name}.flv`);
      await writeFile(file, 'fixture');
      if (name !== 'missing') {
        const store = await DanmakuStore.open(file);
        if (name !== 'empty') store.append({ id: 'a', tMs: 100, wallMs: 1000, text: '历史弹幕' });
        await store.close();
      }
      const recording = services.recordings.create({
        roomId: room.id, roomName: room.displayName, platform: room.platform, streamSessionId: null, streamTitle: name,
      });
      services.recordings.update(recording.id, { state: 'completed', filePath: file });
      if (name === 'legacy') {
        const existing = services.pipeline.repo.createRun({ recordingId: recording.id, configSnapshot: config });
        expect(await services.pipeline.resumeRunById(existing.id)).toBe(true);
      } else {
        if (name === 'failed') {
          vi.spyOn(danmakuExport, 'exportDanmakuFiles').mockRejectedValueOnce(new Error(reason!));
        }
        services.pipeline.enqueue(recording.id);
      }
      await vi.waitFor(() => expect(services.pipeline.busy).toBe(false), { timeout: 5_000 });
      const run = services.pipeline.repo.runForRecording(recording.id)!;
      expect(run.status).toBe(status === 'failed' ? 'partial' : 'ok');
      const danmaku = run.artifacts.find(item => item.step === 'danmaku');
      if (status) expect(danmaku).toMatchObject({ status, error: reason });
      else expect(danmaku).toBeUndefined();
      expect(run.artifacts.some(item => item.step === 'convert')).toBe(true);
    }
    expect((await readdir(directory)).filter(file => /\.(xml|ass|srt)$/.test(file))).toEqual(['single.xml']);
    expect(await readFile(path.join(directory, 'single.xml'), 'utf8')).toContain('历史弹幕');
  } finally {
    vi.restoreAllMocks();
    await app.close();
    await rm(directory, { recursive: true, force: true });
  }
}, 15_000);
