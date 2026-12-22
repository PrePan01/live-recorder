import { mkdtemp, mkdir, rm, writeFile, readFile, rename, link, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { buildApp } from '../../src/api/server.js';
import { buildServices } from '../../src/core/services.js';
import { recordingSpoolDirectory } from '../../src/recorder/buffered-writer.js';
import { RecordingAvailability, type Target } from '../../src/storage/recording-availability.js';
import { volumeRoot, type Volume } from '../../src/storage/recording-volume.js';
import * as volumes from '../../src/storage/recording-volume.js';

import { historyDanmaku } from '../../src/storage/history-danmaku.js';
import { DanmakuStore } from '../../src/danmaku/store.js';
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
});

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'lr-history-'));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const services = buildServices({ dbPath: join(dir, 'test.db'), mode: 'fake' });
  const { app } = buildApp(services);
  cleanup.push(() => app.close());
  const room = services.rooms.create({
    platform: 'bilibili',
    url: 'https://live.bilibili.com/123',
    displayName: 'room',
  });
  function add(
    id: string,
    state: 'completed' | 'recording' | 'reconnecting' | 'processing' = 'completed',
    file = join(dir, id),
  ) {
    services.db
      .prepare(
        "INSERT INTO recordings(id,room_id,room_name,platform,state,started_at,file_path) VALUES (?,?,'room','bilibili',?,'2026',?)",
      )
      .run(id, room.id, state, file);
    return file;
  }
  const post = (ids: string[], wall = false) =>
    app.inject({
      method: 'POST',
      headers: { host: '127.0.0.1:43120' },
      url: '/api/v1/' + (wall ? 'wall-recordings' : 'recordings') + '/availability',
      payload: { ids },
    });
  async function check(ids: string[], wall = false) {
    const response = await post(ids, wall);
    expect(response.statusCode, response.body).toBe(200);
    return Object.fromEntries(
      response.json().items.map((item: { id: string; status: string }) => [item.id, item.status]),
    );
  }
  return { services, dir, add, check, post, app };
}

it('checks only finished files, preserves missing history and leaves active writes alone', async () => {
  const { services, dir, add, check, post } = await fixture();
  const file = add('ok');
  await writeFile(file, 'video');
  add('missing');
  add('recording', 'recording');
  add('reconnecting', 'reconnecting');
  add('processing', 'processing');
  add('folder', 'completed', join(dir, 'absent', 'a'));
  const buffered = add('pending-buffer', 'completed', join(dir, 'absent', 'buffered'));
  await mkdir(recordingSpoolDirectory(services.recordingBufferDirectory, buffered), { recursive: true });
  const before = services.db.prepare('SELECT * FROM recordings ORDER BY id').all();
  const ids = [
    'ok',
    'missing',
    'folder',
    'pending-buffer',
    'recording',
    'reconnecting',
    'processing',
    'no-row',
    'ok',
  ];
  expect(await check(ids)).toEqual({
    ok: 'available',
    missing: 'deleted',
    folder: 'deleted',
    'pending-buffer': 'unknown',
  });
  expect(services.db.prepare('SELECT * FROM recordings ORDER BY id').all()).toEqual(before);
  expect((await post(Array(101).fill('ok'))).statusCode).toBeGreaterThanOrEqual(400);
  await rm(file);
  expect(await check(['ok'])).toEqual({ ok: 'deleted' });
  await writeFile(file, 'restored');
  expect(await check(['ok'])).toEqual({ ok: 'available' });
});

it('checks wall recordings without running recovery or touching pending tasks', async () => {
  const { services, dir, check } = await fixture();
  const insert = services.db.prepare(
    'INSERT INTO wall_recordings(id,title,state,startedAt,filePath) VALUES (?, ?, ?, ?, ?)',
  );
  for (const state of ['completed', 'recovery_pending', 'saving'])
    insert.run(state, 't', state, '2026', join(dir, state));
  expect(await check(['completed', 'recovery_pending', 'saving'], true)).toEqual({ completed: 'deleted' });
});

it('never authorizes a legacy file through a scan, even with plausible metadata', async () => {
  expect(volumeRoot('/Volumes/USB disk/test/a', 'darwin')).toBe('/Volumes/USB disk');
  expect(volumeRoot('z:\\folder\\file.mp4', 'win32')).toBe('Z:\\');
  expect(volumeRoot('/Users/a/test', 'darwin')).toBeUndefined();
  vi.spyOn(volumes, 'volumeRoot').mockReturnValue('root');
  const lookup = vi.spyOn(volumes, 'inspectVolume').mockResolvedValue({ state: 'online', id: 'original' });
  const { services, add, check } = await fixture();
  const file = add('legacy');
  await writeFile(file, 'test');
  add('missing');
  expect(await check(['legacy', 'missing'])).toEqual({ legacy: 'unknown', missing: 'deleted' });
  services.db
    .prepare("UPDATE recordings SET file_size_bytes=4,ended_at=? WHERE id='legacy'")
    .run(new Date().toISOString());
  expect(await check(['legacy'])).toEqual({ legacy: 'available' });
  expect(lookup).toHaveBeenCalledTimes(1);
  lookup.mockResolvedValue({ state: 'online' });
  services.recordingFiles.invalidate();
  expect(await check(['legacy', 'missing'])).toEqual({ legacy: 'unknown', missing: 'deleted' });
  lookup.mockResolvedValue({ state: 'offline' });
  services.recordingFiles.invalidate();
  expect(await check(['legacy', 'missing'])).toEqual({ legacy: 'offline', missing: 'offline' });
  expect(services.db.prepare('SELECT * FROM recording_volumes').all()).toEqual([]);
});

it('does not publish a delayed result after a path change', async () => {
  vi.spyOn(volumes, 'volumeRoot').mockReturnValue('root');
  const lookup = vi.spyOn(volumes, 'inspectVolume');
  const { services, add, check } = await fixture();
  await writeFile(add('old'), 'test');
  lookup.mockImplementation(async () => {
    services.recordings.update('old', { filePath: 'new' });
    return { state: 'online', id: 'a' };
  });
  expect(await check(['old'])).toEqual({});
});

it('keeps physical probes bounded even when requests are cancelled', async () => {
  const releases: Array<(result: Volume) => void> = [];
  const lookup = vi.fn(() => new Promise<Volume>((resolve) => releases.push(resolve)));
  const scanner = new RecordingAvailability('buffer', lookup, (file) => file);
  const row: Target = { id: 'r', file: 'f', platform: 'bilibili', volume: null };
  const controller = new AbortController();
  const checks = Array.from({ length: 8 }, (_, i) =>
    scanner.check([{ ...row, file: 'disk' + i }], controller.signal),
  );
  expect(lookup).toHaveBeenCalledTimes(2);
  controller.abort();
  expect((await Promise.all(checks)).every((items) => items[0]?.status === 'unknown')).toBe(true);
  const next = scanner.check([row]);
  expect(lookup).toHaveBeenCalledTimes(2);
  releases[0]!({ state: 'offline' });
  await vi.waitFor(() => expect(lookup).toHaveBeenCalledTimes(3));
  for (const release of releases) release({ state: 'offline' });
  expect((await next)[0]?.status).toBe('offline');
});

it('requires explicit recording IDs for availability checks', async () => {
  const { app } = await fixture();
  const response = await app.inject({
    method: 'POST',
    url: '/api/v1/recordings/availability',
    headers: { host: '127.0.0.1:43120' },
    payload: { after: '' },
  });
  expect(response.statusCode).toBe(400);
});

it('distinguishes known upload cleanup from legacy missing path metadata', async () => {
  const { services, add, check } = await fixture();
  add('uploaded');
  add('legacy');
  services.db.exec(`UPDATE recordings SET file_path=NULL;
    INSERT INTO upload_jobs(id,recording_id,idempotency_key,status)
      VALUES('job','uploaded','key','ok')`);
  expect(await check(['uploaded', 'legacy'])).toEqual({ uploaded: 'deleted', legacy: 'unknown' });
});

it('checks YouTube parts without finalizing, rewriting or removing them', async () => {
  const { services, add, check } = await fixture();
  const file = add('video.mkv');
  services.db.exec("UPDATE recordings SET platform='youtube'");
  const part = file + '.part-1.mkv';
  await writeFile(part, 'part');
  const manifest = file + '.youtube.json';
  await writeFile(
    manifest,
    JSON.stringify([
      { path: file, offsetMs: 0, durationMs: 0 },
      { path: part, offsetMs: 0, durationMs: 1000 },
    ]),
  );
  expect(await check(['video.mkv'])).toEqual({ 'video.mkv': 'available' });
  await rm(part);
  expect(await check(['video.mkv'])).toEqual({ 'video.mkv': 'deleted' });
  await writeFile(manifest, 'bad manifest');
  expect(await check(['video.mkv'])).toEqual({ 'video.mkv': 'unknown' });
});

it('continues checking other disks when one volume stalls and times it out as unknown', async () => {
  const blocked = Promise.withResolvers<Volume>();
  const scanner = new RecordingAvailability(
    'buffer',
    (root) => (root === 'slow' ? blocked.promise : Promise.resolve({ state: 'offline' })),
    (path) => path,
  );
  vi.useFakeTimers();
  try {
    const pending = scanner.check(
      ['slow', 'slow', 'fast'].map((file, i) => ({
        file,
        id: String(i),
        volume: null,
        platform: 'bilibili',
      })),
    );
    await vi.advanceTimersByTimeAsync(3501);
    const rows = await pending;
    expect(rows.map((item) => item.status)).toEqual(['unknown', 'unknown', 'offline']);
    blocked.resolve({ state: 'offline' });
    await vi.advanceTimersByTimeAsync(1);
    expect(rows[0]?.status).toBe('unknown');
  } finally {
    vi.useRealTimers();
  }
});

async function mediaFixture(external = false) {
  const lookup = vi.spyOn(volumes, 'inspectVolume').mockResolvedValue({ state: 'online', id: 'original' });
  const root = vi.spyOn(volumes, 'volumeRoot').mockReturnValue(undefined);
  const f = await fixture();
  const folder = join(f.dir, 'original');
  const moved = join(f.dir, 'moved');
  await mkdir(folder);
  if (external) root.mockImplementation((file) => (file.startsWith(moved) ? moved : folder));
  const file = f.add('film', 'completed', join(folder, 'film.flv'));
  await writeFile(file, 'media');
  const files = f.services.recordingFiles;
  const row = f.services.recordings.get('film')!;
  await files.capture(row);
  expect(
    f.services.db.prepare("SELECT fingerprint FROM recording_volumes WHERE recording_id='film'").get(),
  ).toMatchObject({ fingerprint: expect.any(String) });
  const call = (
    method: 'DELETE' | 'POST' | 'PATCH',
    path = 'recordings/film',
    payload?: Record<string, unknown>,
  ) =>
    f.app.inject({
      headers: { host: '127.0.0.1:43120' },
      method,
      url: '/api/v1/' + path,
      ...(payload ? { payload } : {}),
    });
  return { ...f, file, files, lookup, folder, moved, call };
}

it.each(['999999999', 'volume'])('reads legacy fingerprint prefix %s when checking and deleting', async (prefix) => {
  const { services, check, call } = await mediaFixture(prefix === 'volume');
  const db = services.db;
  const row = db.prepare("SELECT fingerprint FROM recording_volumes WHERE recording_id='film'").get() as {
    fingerprint: string;
  };
  expect(row.fingerprint).toMatch(/^file:/);
  db.prepare("UPDATE recording_volumes SET fingerprint=? WHERE recording_id='film'").run(
    row.fingerprint.replace(/^file:/, prefix + ':'),
  );
  expect(await check(['film'])).toEqual({ film: 'available' });
  expect((await call('DELETE')).statusCode).toBe(204);
});

it('blocks single, batch, wall deletion and rename on a replacement disk even during the cache TTL', async () => {
  const { services, folder, file, lookup, call, check, files } = await mediaFixture(true);
  const wall = join(folder, 'wall.mp4');
  await writeFile(wall, 'wall');
  services.db
    .prepare(
      "INSERT INTO wall_recordings(id,title,state,startedAt,filePath) VALUES ('wall','t','completed','2026',?)",
    )
    .run(wall);
  await files.capture({ id: 'wall', filePath: wall, state: 'completed' }, true);
  expect(await check(['film'])).toEqual({ film: 'available' });
  lookup.mockResolvedValue({ state: 'online', id: 'replacement' });
  expect((await call('DELETE')).statusCode).toBe(409);
  expect((await call('PATCH', undefined, { streamTitle: 'other' })).statusCode).toBe(409);
  expect((await call('DELETE', 'wall-recordings/wall')).statusCode).toBe(409);
  expect((await call('POST', 'recordings/batch-delete', { ids: ['film'] })).json()).toMatchObject({
    deleted: [],
    failed: [{ id: 'film' }],
  });
  expect((await call('POST', 'recordings/storage-changed')).statusCode).toBe(200);
  expect(await check(['film'])).toEqual({ film: 'offline' });
  expect(await check(['wall'], true)).toEqual({ wall: 'offline' });
  expect(await readFile(file, 'utf8')).toBe('media');
  expect(await readFile(wall, 'utf8')).toBe('wall');
});

it('only follows a verified remount, leaving an unrelated file at the former path untouched', async () => {
  const { services, folder, moved, file, lookup, call, check, files } = await mediaFixture(true);
  await rename(folder, moved);
  await mkdir(folder);
  await writeFile(file, 'wrong');
  lookup.mockImplementation(async (path) => ({ state: 'online', id: path === moved ? 'original' : 'new' }));
  vi.spyOn(files.volumes, 'locate').mockResolvedValue(moved);
  expect(await check(['film'])).toEqual({ film: 'available' });
  expect(services.recordings.get('film')?.filePath).toBe(join(moved, 'film.flv'));
  expect((await call('DELETE')).statusCode).toBe(204);
  expect(await readFile(file, 'utf8')).toBe('wrong');
  await expect(readFile(join(moved, 'film.flv'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it.each(['replacement', 'zero', 'hardlink', 'symlink', 'active', 'legacy', 'recovery'] as const)(
  'protects files and sidecars for %s',
  async (kind) => {
    const { services, file, add, call, check, post } = await mediaFixture();
    const extra = file + '.copy';
    const sidecar = DanmakuStore.sidecarPathFor(file);
    await mkdir(join(sidecar, '..'), { recursive: true });
    await writeFile(sidecar, 'keep');
    if (kind === 'active') add('active', 'recording', file);
    if (kind === 'replacement') {
      await rename(file, extra);
      await writeFile(file, 'other');
    }
    if (kind === 'zero') await writeFile(file, '');
    if (kind === 'hardlink') await link(file, extra);
    if (kind === 'symlink') {
      await rename(file, extra);
      await symlink(extra, file);
    }
    if (kind === 'legacy' || kind === 'recovery') {
      services.db.exec('DELETE FROM recording_volumes');
      if (kind === 'recovery')
        services.recordings.update('film', {
          state: 'completed',
          endReason: 'service_restart',
          fileSizeBytes: 5,
        });
      expect((await post(['film'])).json().items[0].recordOnly).toBe(true);
    } else if (kind !== 'hardlink') expect(await check(['film'])).toEqual({ film: 'unknown' });
    const before = await readFile(file);
    expect((await call('DELETE')).statusCode).toBe(409);
    expect(services.recordings.get('film')).toBeTruthy();
    if (kind === 'legacy') {
      expect((await call('POST', 'recordings/film/remove-history')).statusCode).toBe(204);
      expect(services.recordings.get('film')).toBeFalsy();
    }
    expect(await readFile(file)).toEqual(before);
    expect(await readFile(sidecar, 'utf8')).toBe('keep');
  },
);

it('rechecks active ownership after asynchronous device inspection and rejects a mixed active batch before starting', async () => {
  const { file, lookup, call, add } = await mediaFixture(true);
  lookup.mockImplementationOnce(async () => {
    add('writer', 'recording', file);
    return { state: 'online', id: 'original' };
  });
  expect((await call('DELETE')).statusCode).toBe(409);
  expect((await call('POST', 'recordings/batch-delete', { ids: ['film', 'writer'] })).statusCode).toBe(409);
  expect(await readFile(file, 'utf8')).toBe('media');
});

it('renames without clobbering another file and retains identity through rename', async () => {
  const { call, folder, file, check } = await mediaFixture();
  const other = join(folder, 'other.flv');
  await writeFile(other, 'other');
  expect((await call('PATCH', undefined, { streamTitle: 'other' })).statusCode).toBe(409);
  expect(await readFile(other, 'utf8')).toBe('other');
  expect(await readFile(file, 'utf8')).toBe('media');
  expect((await call('PATCH', undefined, { streamTitle: 'renamed' })).statusCode).toBe(200);
  expect(await check(['film'])).toEqual({ film: 'available' });
  expect((await call('DELETE')).statusCode).toBe(204);
  await expect(readFile(join(folder, 'renamed.flv'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it('limits concurrent sidecar checks across requests and skips offline disks', async () => {
  const { files, lookup } = await mediaFixture(true);
  const rows = Array.from({ length: 100 }, (_, i) => ({ id: String(i), filePath: String(i) }));
  let active = 0,
    peak = 0;
  const probe = vi.spyOn(DanmakuStore, 'hasSavedRows').mockImplementation(async () => {
    peak = Math.max(peak, ++active);
    await Promise.resolve();
    active--;
    return true;
  });
  await Promise.all([historyDanmaku(files, rows), historyDanmaku(files, rows)]);
  expect(peak).toBe(1);
  expect(probe).toHaveBeenCalledTimes(200);
  files.invalidate();
  lookup.mockResolvedValue({ state: 'offline' });
  await historyDanmaku(files, rows);
  expect(probe).toHaveBeenCalledTimes(200);
});

it('a stalled disk across requests leaves a slot for local work and cools down', async () => {
  const blocked = Promise.withResolvers<Volume>();
  const lookup = vi.fn(() => blocked.promise);
  const scanner = new RecordingAvailability('buffer', lookup, (file) => (file === 'slow' ? file : undefined));
  const row = { file: 'slow', id: 'test', volume: null, platform: 'bilibili' };
  vi.useFakeTimers();
  try {
    const pending = Array.from({ length: 6 }, () => scanner.check([row]));
    expect(
      (await scanner.check([{ ...row, file: join(tmpdir(), 'lr-nonexistent-file.flv') }]))[0]?.status,
    ).toBe('deleted');
    await vi.advanceTimersByTimeAsync(3501);
    await Promise.all(pending);
    blocked.resolve({ state: 'offline' });
    await vi.advanceTimersByTimeAsync(2);
    expect((await scanner.check([row]))[0]?.status).toBe('unknown');
    expect(lookup).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});

it('does not claim a same-size replacement at the end of a recording', async () => {
  const { services, add } = await fixture();
  const file = add('writer', 'recording');
  await writeFile(file, 'start');
  const finished = Promise.withResolvers<void>();
  await services.recordingFiles.begin('writer', file, finished.promise);
  await rename(file, file + '.old');
  await writeFile(file, 'other');
  services.recordings.update('writer', { state: 'completed', fileSizeBytes: 5 });
  finished.resolve();
  await expect(
    services.recordingFiles.exclusive(services.recordings.get('writer')!, false, () =>
      services.recordingFiles.mutate(services.recordings.get('writer')!, false),
    ),
  ).rejects.toThrow(/身份/);
  expect(await readFile(file, 'utf8')).toBe('other');
  expect(await readFile(file + '.old', 'utf8')).toBe('start');
});

it('restores an isolated file when the second volume check fails', async () => {
  const { file, lookup, call, services } = await mediaFixture(true);
  lookup
    .mockResolvedValueOnce({ state: 'online', id: 'original' })
    .mockResolvedValueOnce({ state: 'unknown' });
  expect((await call('DELETE')).statusCode).toBe(409);
  expect(services.recordings.get('film')).toBeTruthy();
  expect(await readFile(file, 'utf8')).toBe('media');
});

it('preserves unsigned v65 bindings and files even when the old volume id matches', async () => {
  const { services, file, call, post } = await mediaFixture(true);
  services.db.exec('UPDATE recording_volumes SET fingerprint=NULL');
  expect((await post(['film'])).json().items[0].recordOnly).toBe(true);
  expect((await call('DELETE')).statusCode).toBe(409);
  expect(await readFile(file, 'utf8')).toBe('media');
  expect(services.db.prepare('SELECT fingerprint FROM recording_volumes').get()).toEqual({
    fingerprint: null,
  });
});

it('drops stale checks after an invalidation and does not update the stored path', async () => {
  const { services, file, lookup, files, check } = await mediaFixture(true);
  lookup.mockImplementationOnce(async () => {
    files.invalidate();
    return { state: 'online', id: 'original' };
  });
  expect(await check(['film'])).toEqual({ film: 'unknown' });
  expect(services.recordings.get('film')?.filePath).toBe(file);
});
