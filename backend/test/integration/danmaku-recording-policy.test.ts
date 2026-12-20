import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { buildApp } from '../../src/api/server.js';
import { DEFAULT_SETTINGS } from '../../src/config/defaults.js';
import { FakeClock } from '../../src/core/clock.js';
import { buildServices } from '../../src/core/services.js';
import { DanmakuManager } from '../../src/danmaku/manager.js';
import { DanmakuStore } from '../../src/danmaku/store.js';
import { buildMinimalFlv } from '../../src/platform/fake-adapter.js';
import { FakeRecordingEngine } from '../../src/recorder/fake-engine.js';

it.each([false, true])('keeps video and danmaku unchanged when switching global saving from %s', async enabled => {
  const clock = new FakeClock();
  const timers = vi.spyOn(clock, 'setTimeout');
  const directory = await mkdtemp(path.join(tmpdir(), 'lr-danmaku-policy-'));
  const services = buildServices({ dbPath: ':memory:', clock });
  services.settings.save({ ...structuredClone(DEFAULT_SETTINGS), recordingDirectory: directory, danmaku: { enabled } });
  services.engineFor = () => new FakeRecordingEngine(clock, { frames: 100 });
  services.danmaku = new DanmakuManager(services, () => ({
    platform: 'fake',
    async *collect(_url, _cookie, signal, ready) {
      ready?.();
      yield { id: '1', text: '测试', tMs: null, wallMs: clock.now() };
      if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
    },
  }));
  const room = services.rooms.create({
    platform: 'bilibili', url: 'https://live.bilibili.com/123', displayName: 'room', danmakuEnabled: true,
  });
  const { app } = buildApp(services);
  try {
    await services.manager.maybeStartRecording(room, {}, { manual: true });
    const current = () => services.recordings.list({ roomId: room.id }).items[0]!;
    const frame = buildMinimalFlv();
    await vi.waitFor(() => expect(timers).toHaveBeenCalledWith(expect.any(Function), 500));
    const { id, filePath } = current();
    expect((await stat(filePath!)).size).toBe(frame.length);
    if (enabled) await vi.waitFor(() => expect(services.danmaku.statusFor(id)?.state).toBe('collecting'));
    const response = await app.inject({
      method: 'PUT', url: '/api/v1/settings', headers: { host: '127.0.0.1:43120' },
      payload: { danmaku: { enabled: !enabled } },
    });
    expect(response.statusCode).toBe(200);
    const snapshot = services.manager.enrichRoom(services.rooms.get(room.id)!);
    expect(snapshot).toMatchObject({
      danmakuEnabled: true, effective: { danmakuEnabled: { value: !enabled } },
    });
    expect(snapshot.activeRecording?.danmakuStatus?.state).toBe(enabled ? 'collecting' : undefined);
    // 同一文件继续写入，仅追加帧，不得重复文件头或另起录制。
    clock.advance(500);
    await vi.waitFor(async () => expect(await readFile(filePath!)).toEqual(Buffer.concat([frame, frame.subarray(13)])));
    expect(current()).toMatchObject({ id, filePath, state: 'recording' });
    expect(services.manager.recordingStarts).toBe(1);
    expect(services.danmaku.statusFor(id)?.state).toBe(enabled ? 'collecting' : undefined);
    await services.manager.stopRecording(room.id);
    expect(current()).toMatchObject({ id, state: 'completed', endReason: 'stopped' });
    const store = await DanmakuStore.openExisting(filePath!);
    if (enabled) expect((await store!.readListPage('0', 10)).messages).toMatchObject([{ text: '测试' }]);
    else expect(store).toBeNull();
  } finally {
    await services.manager.shutdown();
    await app.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it('keeps live preview visible without saving when a room opted in before the global switch was turned off', async () => {
  const clock = new FakeClock();
  const directory = await mkdtemp(path.join(tmpdir(), 'lr-danmaku-preview-policy-'));
  const services = buildServices({ dbPath: ':memory:', clock });
  services.settings.save({ ...structuredClone(DEFAULT_SETTINGS), recordingDirectory: directory, danmaku: { enabled: true } });
  const room = services.rooms.create({
    platform: 'bilibili', url: 'https://live.bilibili.com/123', displayName: 'room', danmakuEnabled: true,
  });
  const { app } = buildApp(services);
  services.manager.preview = {
    canAccept: () => true, hasClients: () => true, recordingBootstrap: buildMinimalFlv,
    broadcastFrame: vi.fn(), closeRoom: vi.fn(), resetRoom: vi.fn(),
  };
  const token = '12345678-1234-1234';
  const message = Promise.withResolvers<void>();
  services.danmaku = new DanmakuManager(services, () => ({
    platform: 'fake',
    async *collect(_url, _cookie, signal, ready) {
      ready?.();
      await message.promise;
      yield { id: 'live', text: '只预览', tMs: null, wallMs: clock.now() };
      if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
    },
  }));
  try {
    const response = await app.inject({
      method: 'PUT', url: '/api/v1/settings', headers: { host: '127.0.0.1:43120' },
      payload: { danmaku: { enabled: false } },
    });
    expect(response.statusCode).toBe(200);
    expect(services.rooms.get(room.id)?.danmakuEnabled).toBe(true);
    services.rooms.setLiveStatus(room.id, 'live');
    services.danmaku.subscribePreview(room, token);
    await services.manager.ensurePreviewStream(room.id);
    await vi.waitFor(() => expect(services.manager.isPreviewReadyForRecording(room.id)).toBe(true));
    const lookup = vi.spyOn(services.adapterFor(room.platform), 'getStreamUrl');
    expect(await services.manager.maybeStartRecording(room, {}, { manual: true })).toBe(true);
    expect(lookup).not.toHaveBeenCalled();
    const rec = services.recordings.list({ roomId: room.id }).items[0]!;
    // 共享预览异步刷出首批视频后才有可定位的媒体时间。
    await vi.waitFor(() => expect(services.manager.healthProbe()[0]?.mediaTsMs).toBeGreaterThan(0));
    message.resolve();
    await vi.waitFor(() => {
      expect(services.danmaku.readPreview(room.id, token, 0)).toMatchObject({
        status: { state: 'collecting' }, messages: [{ text: '只预览' }],
      });
    });
    expect(services.danmaku.statusFor(rec.id)).toBeNull();
    expect(services.manager.enrichRoom(room).activeRecording?.danmakuStatus).toBeUndefined();
    const read = async (url: string) => {
      const res = await app.inject({ method: 'GET', url, headers: { host: '127.0.0.1:43120' } });
      expect(res.statusCode).toBe(200);
      return res.json();
    };
    const list = await read(`/api/v1/rooms/${room.id}/danmaku-preview/${token}/list?cursor=latest`);
    expect(list.messages).toMatchObject([{ text: '只预览', tMs: expect.any(Number) }]);
    const url = `/api/v1/recordings/${rec.id}/danmaku`;
    const temporary = await read(`${url}?previewToken=${token}`);
    expect(temporary.messages).toEqual(list.messages);
    expect(temporary.status).toBeUndefined();
    expect((await read(`${url}/heatmap?previewToken=${token}`)).counts).toEqual([[0, 1]]);
    expect((await read(`${url}?previewToken=other`)).messages).toEqual([]);
    expect((await read(url)).messages).toEqual([]);
    expect((await read(`${url}/heatmap`)).counts).toEqual([]);
    expect((await read(`${url}?mode=list`)).messages).toEqual([]);
    await services.manager.stopRecording(room.id);
    expect((await read(`${url}?previewToken=${token}`)).messages).toEqual([]);
    expect((await stat(rec.filePath!)).size).toBeGreaterThan(13);
    expect(await DanmakuStore.openExisting(rec.filePath!)).toBeNull();
  } finally {
    message.resolve();
    await services.manager.shutdown();
    await app.close();
    await rm(directory, { recursive: true, force: true });
  }
});
