import { existsSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../../src/api/server.js';
import { setup, wait } from './upload-fixtures.js';

describe('room auto upload', () => {
  it.each([
    [true, null, true],
    [true, true, true],
    [true, false, false],
    [false, true, false],
    [false, null, false],
    [false, false, false],
  ] as const)('global=%s, room=%s admits automatic upload=%s', async (enabled, uploadEnabled, allowed) => {
    const put = vi.fn(async () => {});
    const { s, manager, add } = await setup({ put });
    const rec = add();
    const roomId = s.recordings.get(rec.id)!.roomId;
    const settings = s.settings.load()!;
    s.settings.save({ ...settings, openlist: { ...settings.openlist!, enabled } });
    if (uploadEnabled !== null) s.rooms.update(roomId, { uploadEnabled });
    const job = await manager.enqueue(rec.id, { automatic: true });
    expect(Boolean(job)).toBe(allowed);
    await wait(() => expect(manager.busy).toBe(false));
    expect(put).toHaveBeenCalledTimes(allowed ? 1 : 0);
    if (!allowed) {
      expect(existsSync(rec.file)).toBe(true);
      expect(await manager.enqueue(rec.id)).not.toBeNull();
      await wait(() => expect(manager.busy).toBe(false));
      expect(put).toHaveBeenCalledTimes(1);
      expect(existsSync(rec.file)).toBe(true);
    }
  });

  it.each(['global', 'room'])('honors a %s opt-out during credential lookup', async (scope) => {
    const put = vi.fn(async () => {});
    const { s, manager, add } = await setup({ put });
    const rec = add();
    const roomId = s.recordings.get(rec.id)!.roomId;
    vi.spyOn(s.secretStore, 'has').mockImplementationOnce(async () => {
      if (scope === 'room') s.rooms.update(roomId, { uploadEnabled: false });
      else {
        const settings = s.settings.load()!;
        s.settings.save({ ...settings, openlist: { ...settings.openlist!, enabled: false } });
      }
      return true;
    });
    expect(await manager.enqueue(rec.id, { automatic: true })).toBeNull();
    expect(put).not.toHaveBeenCalled();
    expect(existsSync(rec.file)).toBe(true);
  });

  it('exposes only the master switch and preserves room opt-outs across global changes', async () => {
    const { s, manager, add } = await setup({ async put() {} });
    const { app } = buildApp(s);
    const headers = { host: '127.0.0.1:43120' };
    const rec = add();
    const roomId = s.recordings.get(rec.id)!.roomId;
    const url = '/api/v1/rooms/' + roomId;
    try {
      const patch = (uploadEnabled: boolean | null) =>
        app.inject({ method: 'PATCH', url, headers, payload: { uploadEnabled } });
      expect((await patch(false)).statusCode).toBe(200);
      for (const enabled of [false, true]) {
        const result = await app.inject({
          method: 'PUT', url: '/api/v1/settings/openlist', headers, payload: { enabled },
        });
        expect(result.statusCode).toBe(200);
        const view = (await app.inject({ method: 'GET', url: '/api/v1/settings', headers })).json().settings;
        expect(view.autoUpload).toBe(enabled);
        expect(view).not.toHaveProperty('openlist');
        expect(s.rooms.get(roomId)?.uploadEnabled).toBe(false);
        expect(await manager.enqueue(rec.id, { automatic: true })).toBeNull();
      }
      expect((await patch(null)).json().room.uploadEnabled).toBeNull();
      expect(await manager.enqueue(rec.id, { automatic: true })).not.toBeNull();
      await wait(() => expect(manager.busy).toBe(false));
    } finally {
      await app.close();
    }
  });
});
