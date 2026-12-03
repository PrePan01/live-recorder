import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { buildServices } from '../../src/core/services.js';
import { buildApp } from '../../src/api/server.js';
import { DanmakuStore } from '../../src/danmaku/store.js';
const headers = { host: '127.0.0.1:43120' };

it('exports both formats from completed history and rejects invalid export requests', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'lr-export-api-'));
  const services = buildServices({ dbPath: ':memory:' }), { app } = buildApp(services);
  try {
    const room = services.rooms.create({ platform: 'bilibili', url: 'https://live.bilibili.com/1', displayName: 'room' });
    const rec = services.recordings.create({ roomId: room.id, roomName: 'room', platform: 'bilibili', streamSessionId: null, streamTitle: 'recording' });
    const file = path.join(dir, '录播.第1段.mp4'), directory = path.join(dir, 'export');
    await mkdir(directory);
    services.recordings.update(rec.id, { state: 'completed', filePath: file });
    const store = await DanmakuStore.open(file);
    store.append({ id: 'a', tMs: 1000, wallMs: 1, text: '导出测试' });
    await store.close();
    const payload = { directory, durationMs: 10000, width: 1920, height: 1080, opacity: 0.9, density: 40 };
    const url = `/api/v1/recordings/${rec.id}/danmaku-export`;
    const response = await app.inject({ method: 'POST', url, headers, payload });
    expect(response.statusCode).toBe(200);
    const result = response.json();
    expect(result).toMatchObject({ count: 1, assCount: 1 });
    expect(await readFile(result.assPath, 'utf8')).toContain('\\move(');
    expect(await readFile(result.srtPath, 'utf8')).toContain('00:00:01,000');
    for (const invalid of [{ durationMs: 0 }, { width: -1 }, { opacity: 2 }, { density: 100 }, { directory: '' },
      { format: 'txt', fileName: 'test' }, { format: 'xml', fileName: '../test' },
      { format: 'xml', fileName: '..\\test' }, { format: 'xml', fileName: 'test', overwrite: 'true' }]) {
      const bad = await app.inject({ method: 'POST', url, headers, payload: { ...payload, ...invalid } });
      expect(bad.statusCode).toBe(422);
      expect(bad.json().error.code).toBe('CONFIG_INVALID');
    }
    const xmlPath = path.join(dir, '录播.第1段.xml');
    const xml = { ...payload, directory: dir, format: 'xml', fileName: '录播.第1段' };
    await writeFile(xmlPath, 'existing');
    const collision = await app.inject({ method: 'POST', url, headers, payload: xml });
    expect(collision.statusCode).toBe(409);
    expect(collision.json().error.code).toBe('DANMAKU_EXPORT_FILE_EXISTS');
    expect(await readFile(xmlPath, 'utf8')).toBe('existing');
    const replaced = await app.inject({ method: 'POST', url, headers, payload: { ...xml, overwrite: true } });
    expect(replaced.statusCode).toBe(200);
    expect(replaced.json()).toEqual({ path: xmlPath, count: 1 });
    expect(await readFile(xmlPath, 'utf8')).toContain('<d p="1.000000,1,25,16777215,0,0,0,1">导出测试</d>');
    expect((await readdir(dir)).sort()).toEqual(['.danmaku', 'export', '录播.第1段.xml']);
    services.recordings.update(rec.id, { state: 'recording' });
    const active = await app.inject({ method: 'POST', url, headers, payload });
    expect(active.statusCode).not.toBe(200);
    expect(active.json().error.code).toBe('RECORDING_NOT_AVAILABLE');
    expect((await readdir(directory)).sort()).toEqual(['录播.第1段.ass', '录播.第1段.srt']);
  } finally {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  }
});
