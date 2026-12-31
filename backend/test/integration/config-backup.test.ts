import { mkdtemp, readFile, writeFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync, gunzipSync } from 'node:zlib';
import { afterEach, expect, it, vi } from 'vitest';
import { buildApp } from '../../src/api/server.js';
import { buildServices } from '../../src/core/services.js';
import { StorageCleanupRepo } from '../../src/storage/cleanup/storage-cleanup.repo.js';
import { FakeClock } from '../../src/core/clock.js';
import { DEFAULT_SETTINGS } from '../../src/config/defaults.js';
import { OPENLIST_TOKEN_KEY, MAIL_PASSWORD_KEY } from '../../src/security/keys.js';
import { writeCompressedBackup } from '../../src/api/routes/config.js';

const headers = { host: '127.0.0.1:43120' };
const room = { platform: 'bilibili', url: 'https://live.bilibili.com/123', displayName: '房间 A' } as const;
const settings = { ...structuredClone(DEFAULT_SETTINGS), recordingDirectory: tmpdir() };
const schedule = { daysOfWeek: [1, 4] as [1, 4], startTime: '18:30', endTime: '19:15', timezone: 'local', enabled: true };
const keyword = { includeKeywords: ['游戏', 'Play'], excludeKeywords: ['重播'], enabled: true };
const openlist = { serverUrl: 'https://example.org', username: 'test', directoryTemplate: '/{room}', enabled: true, deleteSourceAfterUpload: true, hasToken: true };
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of cleanups.splice(0)) await close();
});

function setup() {
  const services = buildServices({ dbPath: ':memory:', clock: new FakeClock() });
  const { app } = buildApp(services);
  cleanups.push(async () => { await app.close(); services.db.close(); });
  const upload = (payload: Buffer) => app.inject({
    method: 'POST', url: '/api/v1/config/import', headers: { ...headers, 'content-type': 'application/octet-stream' }, payload,
  });
  return { services, app, upload };
}

it.each(['config', 'full'] as const)('round trips %s through both compressed paths, preserving counts and remapping IDs', async mode => {
  const { services: s, app } = setup();
  s.settings.save({ ...settings, openlist });
  await s.secretStore.set(OPENLIST_TOKEN_KEY, 'private-key');
  const a = s.rooms.create(room);
  const b = s.rooms.create({ ...room, url: room.url + '4', displayName: '房间 B' });
  s.rooms.update(a.id, { favorited: true });
  s.rooms.reorder([a.id, b.id]);
  const tag = s.tags.create({ name: '游戏', color: '#123456' });
  s.tags.setRoomTags(a.id, [tag.id]);
  for (const enabled of [true, false, true]) {
    s.schedules.create({ roomId: a.id, ...schedule, enabled });
    s.keywordPlans.create(a.id, { ...keyword, enabled });
  }
  const now = s.clock.iso();
  for (let i = 0; i < 105; i++) {
    const alert = s.alerts.create({ source: 'test', level: 'warning', message: String(i), roomId: a.id, occurredAt: now, errorCode: 'test', retryable: false });
    s.alerts.markRead(alert.id);
  }
  s.alerts.resolveForRoom(a.id);
  s.liveEvents.record(a.id, now, { source: 'transition' });
  s.db.prepare("INSERT INTO recordings (id, room_id, platform, started_at, state) VALUES ('example', ?, 'bilibili', ?, 'failed')").run(a.id, now);
  const storage = new StorageCleanupRepo(s.db);
  storage.saveLimit('global', 123456789, now);
  storage.saveLimit('room:' + a.id, 123456, now);
  storage.insertProtected('example', now);
  storage.setEnabled(true, now);
  const options = { mode, appearance: { showGlobalSearch: true }, preferences: { wall: { roomIds: [a.id] } } };
  const download = await app.inject({ method: 'POST', url: '/api/v1/config/download', headers, payload: options });
  expect(download.statusCode).toBe(200);
  expect(download.headers['content-type']).toContain('application/gzip');
  const json = gunzipSync(download.rawPayload).toString();
  expect(json).not.toContain('private-key');
  const { config } = JSON.parse(json);
  expect(config.rooms[0]).not.toHaveProperty('lastError');
  expect(config.settings).not.toHaveProperty('detectionLoad');
  expect(config.openlist).not.toHaveProperty('hasToken');
  expect(config.openlist.enabled).toBe(true);
  expect(config.mode).toBe(mode);
  for (const key of ['alerts', 'prediction', 'recordings']) expect(key in config).toBe(mode === 'full');
  const dir = await mkdtemp(join(tmpdir(), 'lr-test-backup-'));
  const file = await writeCompressedBackup(s, join(dir, 'chosen.json.gz'), options);
  expect(file).toBe(join(dir, 'chosen.json.gz'));
  expect(gunzipSync(await readFile(file)).toString()).toEqual(json);
  const { services: t, upload } = setup();
  const local = t.rooms.create({ ...room, url: room.url + '5' });
  const existing = t.rooms.create(room);
  t.liveEvents.record(local.id, now, { source: 'transition' });
  for (const bytes of [download.rawPayload, await readFile(file)]) {
    const res = await upload(bytes);
    expect(res.statusCode, res.body).toBe(200);
    const result = res.json();
    expect(t.storageCleanup.globalLimit()).toBe(123456789);
    expect(t.storageCleanup.roomLimit(existing.id)).toBe(123456);
    expect(new StorageCleanupRepo(t.db).cleanupState().enabled).toBe(false);
    expect(t.db.prepare('SELECT count(*) n FROM storage_protected').get()).toEqual({ n: mode === 'full' ? 1 : 0 });
    expect(result.roomIds[a.id]).toBe(existing.id);
    expect(result.tagIds[tag.id]).toBe(t.tags.list()[0]?.id);
    expect(result.appearance.showGlobalSearch).toBe(true);
    expect(result.preferences).toEqual(options.preferences);
    expect(t.settings.load()?.openlist).toEqual({ ...openlist, enabled: false, hasToken: false });
    expect(t.rooms.list().map(r => r.url)).toEqual([a.url, b.url, local.url]);
    expect(t.rooms.get(existing.id)?.favorited).toBe(true);
    expect(t.schedules.listForRoom(existing.id)).toHaveLength(3);
    expect(t.schedules.listEnabled()).toHaveLength(2);
    expect(t.schedules.listEnabled()[0]?.nextRunAt).toBeTruthy();
    expect(t.keywordPlans.listForRoom(existing.id)).toHaveLength(3);
    expect(t.keywordPlans.matches(existing.id, 'PLAY')).toBe(true);
    expect(t.keywordPlans.matches(existing.id, '游戏重播')).toBe(false);
    const alerts = t.alerts.list({ limit: -1 });
    expect(alerts).toHaveLength(mode === 'full' ? 105 : 0);
    if (mode === 'full') expect(alerts[0]).toMatchObject({ roomId: existing.id, resolved: true, read: true, retryable: false });
    expect(t.db.prepare('SELECT count(*) n FROM live_events').get()).toEqual({ n: mode === 'full' ? 2 : 1 });
    expect(t.db.prepare('SELECT count(*) n FROM recordings').get()).toEqual({ n: mode === 'full' ? 1 : 0 });
  }
});

it('restores old UTF-8 JSON without replacing local OpenList, room plans or favorites', async () => {
  const { services: t, upload } = setup();
  t.settings.save({ ...settings, openlist });
  await t.secretStore.set(OPENLIST_TOKEN_KEY, 'local-key');
  const r = t.rooms.create(room);
  t.rooms.update(r.id, { favorited: true });
  t.keywordPlans.create(r.id, keyword);
  for (const config of [
    { rooms: [{ ...room, liveEmailNotificationEnabled: true, tags: [{ name: '旧标签' }] }] },
    { version: 1, settings: { theme: 'light', autoUpload: false }, rooms: [room] },
    { settings: { openlist: { serverUrl: 'invalid' } }, openlist: { ...openlist, serverUrl: 'https://other.example' } },
  ]) {
    const res = await upload(Buffer.from('\uFEFF' + JSON.stringify({ config }, null, 2)));
    expect(res.statusCode, res.body).toBe(200);
  }
  expect(t.settings.load()?.theme).toBe('light');
  expect(t.settings.load()?.openlist).toEqual(openlist);
  expect(t.rooms.get(r.id)).toMatchObject({ favorited: true, liveNotificationEnabled: true, tags: [{ name: '旧标签' }] });
  expect(t.keywordPlans.listForRoom(r.id)).toHaveLength(1);
});

it('rolls back settings, tags, plans and indexes on late failure, and rejects corrupted files', async () => {
  const { services: t, upload } = setup();
  const r = t.rooms.create(room);
  t.settings.save(settings);
  const config = { settings: { theme: 'dark' }, tags: [{ name: '新标签' }], rooms: [
    { ...room, favorited: true, schedules: [schedule], keywordPlans: [keyword] },
    { ...room, url: room.url + '6', schedules: [{ ...schedule, startTime: '26:00' }] },
  ] };
  const bytes = gzipSync(JSON.stringify({ config }));
  for (const payload of [bytes, bytes.subarray(0, -3), Buffer.from('invalid')]) {
    expect((await upload(payload)).statusCode).toBeGreaterThanOrEqual(400);
    expect(t.rooms.list()).toHaveLength(1);
    expect(t.rooms.get(r.id)?.favorited).toBe(false);
    expect(t.settings.load()?.theme).toBe('system');
    expect(t.tags.list()).toHaveLength(0);
    expect(t.keywordPlans.hasEnabledForRoom(r.id)).toBe(false);
    expect(t.schedules.hasEnabledForRoom(r.id)).toBe(false);
    expect(t.schedules.listForRoom(r.id)).toHaveLength(0);
  }
});

it('accepts both old plain and gzip files over 64 MiB uncompressed, including the final room', async () => {
  const { upload, services } = setup();
  const raw = Buffer.concat([Buffer.from('{"config":{'), Buffer.alloc(64 * 1024 * 1024, 32), Buffer.from('"rooms":[' + JSON.stringify(room) + ']}}')]);
  for (const bytes of [gzipSync(raw), raw]) {
    const response = await upload(bytes);
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().importedRooms + response.json().skippedRooms).toBe(1);
    expect(services.rooms.list()).toHaveLength(1);
  }
}, 30000);

it('refuses incomplete new backups and rolls back late invalid storage limits', async () => {
  const { services, upload } = setup();
  const config = { mode: 'full', rooms: [room], tags: [], settings, alerts: [], recordings: { rooms: [] } };
  const incomplete = await upload(gzipSync(JSON.stringify({ config })));
  expect(incomplete.statusCode).toBe(422);
  const storage = { globalLimit: 1234, roomLimits: { source: -10 } };
  const broken = { ...config, rooms: [{ ...room, id: 'source', schedules: [schedule] }], prediction: { rooms: [] }, storage };
  expect((await upload(gzipSync(JSON.stringify({ config: broken })))).statusCode).toBe(422);
  expect(services.rooms.list()).toEqual([]);
  expect(services.settings.load()).toBeNull();
  expect(services.storageCleanup.globalLimit()).toBe(0);
  expect(services.schedules.listEnabled()).toEqual([]);
});

it('keeps enabled local storage policies and omits credentials from server URLs', async () => {
  const { services, app, upload } = setup();
  const repo = new StorageCleanupRepo(services.db);
  repo.saveLimit('global', 9000, services.clock.iso());
  repo.setEnabled(true, services.clock.iso());
  services.settings.save({ ...settings, openlist: { ...openlist, serverUrl: 'https://user:private-key@example.org/sub?token=private-key' } });
  const response = await app.inject({ method: 'POST', url: '/api/v1/config/download', headers, payload: { mode: 'config' } });
  const json = gunzipSync(response.rawPayload).toString();
  expect(json).not.toContain('private-key');
  expect(JSON.parse(json).config.openlist.serverUrl).toBe('https://example.org/sub');
  const storage = { enabled: true, globalLimit: 10, roomLimits: { source: 10 } };
  const res = await upload(Buffer.from(JSON.stringify({ config: { rooms: [{ ...room, id: 'source' }], storage } })));
  expect(res.json().storage).toBe('preserved');
  expect(services.storageCleanup.globalLimit()).toBe(9000);
  expect(services.storageCleanup.roomLimit(res.json().roomIds.source)).toBe(0);
  expect(repo.cleanupState().enabled).toBe(true);
});

function file(config: unknown) {
  return gzipSync(JSON.stringify({ config }));
}

it('serializes concurrent imports, retains edited plans and does not replay settings or favorites', async () => {
  const { services: s, upload } = setup();
  const config = { settings, rooms: [{ ...room, favorited: true, schedules: [{ ...schedule, id: 'sch_1' }], keywordPlans: [{ ...keyword, id: 'kwp_1' }] }] };
  const responses = await Promise.all([upload(file(config)), upload(Buffer.from(JSON.stringify({ config }, null, 2)))]);
  expect(responses.map(r => r.json().repeated).sort()).toEqual([false, true]);
  const id = s.rooms.list()[0]!.id;
  s.schedules.update('sch_1', { enabled: false, startTime: '22:00' });
  s.keywordPlans.update(s.keywordPlans.get(id, 'kwp_1')!, { ...keyword, enabled: false, includeKeywords: ['本地修改'] });
  s.settings.save({ ...settings, theme: 'dark' });
  s.rooms.update(id, { favorited: false });
  const same = await upload(file(config));
  expect(same.json().repeated).toBe(true);
  expect(s.settings.load()?.theme).toBe('dark');
  expect(s.rooms.get(id)?.favorited).toBe(false);
  const newer = await upload(file({ ...config, exportedAt: s.clock.iso() }));
  expect(newer.json().preservedPlans).toBe(2);
  expect(s.schedules.listForRoom(id)).toMatchObject([{ enabled: false, startTime: '22:00' }]);
  expect(s.keywordPlans.listForRoom(id)).toMatchObject([{ enabled: false, includeKeywords: ['本地修改'] }]);
  expect(s.keywordPlans.hasEnabledForRoom(id)).toBe(false);
  expect(s.schedules.hasEnabledForRoom(id)).toBe(false);
});

it('merges legacy plans by rule despite a local disable and keeps distinct identical legacy events', async () => {
  const { services: s, upload } = setup();
  const id = s.rooms.create(room).id;
  s.schedules.create({ ...schedule, roomId: id, enabled: false });
  s.keywordPlans.create(id, { ...keyword, enabled: false });
  const event = { detectedAt: s.clock.iso() };
  const config = { rooms: [{ ...room, schedules: [schedule], keywordPlans: [keyword] }],
    prediction: { rooms: [{ ...room, events: [event, event] }] }, alerts: [{ message: '告警' }] };
  for (const version of [undefined, 1]) {
    const response = await upload(file({ ...config, version }));
    expect(response.statusCode, response.body).toBe(200);
    expect(s.schedules.listForRoom(id)).toMatchObject([{ enabled: false }]);
    expect(s.keywordPlans.listForRoom(id)).toMatchObject([{ enabled: false }]);
    expect(s.alerts.list()).toHaveLength(1);
    expect(s.db.prepare('SELECT count(*) n FROM live_events').get()).toEqual({ n: 2 });
  }
});

it('keeps local SMTP credentials bound to the local account and requires new accounts to be enabled manually', async () => {
  const { services: s, upload } = setup();
  const mail = { ...settings.mail, enabled: true, host: 'smtp.local', username: 'local', recipients: ['local@example.org'] };
  const remote = { ...mail, host: 'smtp.remote', username: 'remote', recipients: ['remote@example.org'], password: 'ignored' };
  s.settings.save({ ...settings, mail });
  await s.secretStore.set(MAIL_PASSWORD_KEY, 'existing');
  const bytes = file({ version: 1, settings: { ...settings, mail: remote } });
  expect((await upload(bytes)).json().mail).toBe('preserved');
  expect(s.settings.load()?.mail).toEqual(mail);
  expect(await s.secretStore.get(MAIL_PASSWORD_KEY)).toBe('existing');
  const fresh = setup();
  expect((await fresh.upload(bytes)).json().mail).toBe('disabled');
  expect(fresh.services.settings.load()?.mail).toMatchObject({ enabled: false, host: remote.host });
  expect(fresh.services.settings.getRaw('settings')).not.toContain('ignored');
  expect(await fresh.services.secretStore.has(MAIL_PASSWORD_KEY)).toBe(false);
});

it('distinguishes pre-commit failure from post-commit notification and scheduler failure', async () => {
  const { services: s, upload } = setup();
  const bytes = file({ settings, rooms: [room] });
  const has = vi.spyOn(s.secretStore, 'has').mockRejectedValueOnce(new Error('keychain'));
  expect((await upload(bytes)).statusCode).toBeGreaterThanOrEqual(400);
  expect(s.settings.load()).toBeNull();
  expect(s.rooms.list()).toEqual([]);
  has.mockResolvedValueOnce(false).mockRejectedValueOnce(new Error('keychain after commit'));
  vi.spyOn(s.scheduler, 'reschedule').mockImplementationOnce(() => { throw new Error('reschedule'); });
  const result = await upload(bytes);
  expect(result.statusCode).toBe(200);
  expect(result.json()).toMatchObject({ ok: true, repeated: false, warnings: ['监控调度', '设置通知'] });
  expect(s.rooms.list()).toHaveLength(1);
  expect((await upload(bytes)).json().repeated).toBe(true);
});

it('rejects malformed history, predictions and duplicate IDs before applying changes', async () => {
  const { services: s, upload } = setup();
  for (const invalid of [
    { rooms: [{ ...room, id: 'same' }, { ...room, url: room.url + '4', id: 'same' }] },
    { prediction: { rooms: [{ ...room, intervals: [{ startAt: 'bad', endAt: s.clock.iso() }] }] } },
    { prediction: { rooms: [{ ...room, forecasts: [{ targetDate: 'bad' }] }] } },
    { recordings: { rooms: [{ ...room, recordings: [{ id: 'a', state: 'completed', startedAt: 'bad', endedAt: null }] }] } },
    { alerts: [{ message: 'A', id: 'dup' }, { message: 'B', id: 'dup' }] },
    { mode: 'config', tags: [], alerts: [{ message: 'incorrect' }] },
  ]) {
    expect((await upload(file({ settings, rooms: [room], ...invalid }))).statusCode).toBe(422);
    expect(s.rooms.list()).toEqual([]);
    expect(s.settings.load()).toBeNull();
  }
});

it('rolls back a recording ID collision including protection flags and permits a corrected retry', async () => {
  const { services: s, upload } = setup();
  const local = s.rooms.create({ ...room, url: room.url + '5' });
  const now = s.clock.iso();
  s.db.prepare("INSERT INTO recordings (id, room_id, platform, started_at, state) VALUES ('same', ?, 'bilibili', ?, 'completed')").run(local.id, now);
  const row = { id: 'same', startedAt: now, endedAt: now, state: 'completed' };
  const config = { settings, rooms: [room], storage: { roomLimits: {}, globalLimit: 0, protectedIds: ['same'] },
    recordings: { rooms: [{ ...room, recordings: [row] }] } };
  expect((await upload(file(config))).statusCode).toBe(422);
  expect(s.rooms.list()).toHaveLength(1);
  expect(s.settings.load()).toBeNull();
  expect(s.db.prepare('SELECT count(*) n FROM storage_protected').get()).toEqual({ n: 0 });
  row.id = 'other';
  config.storage.protectedIds = ['other'];
  expect((await upload(file(config))).statusCode).toBe(200);
  expect(s.db.prepare('SELECT recording_id FROM storage_protected').all()).toEqual([{ recording_id: 'other' }]);
});

it('never overwrites an existing normalized destination, even with concurrent writers', async () => {
  const { services: s } = setup();
  const dir = await mkdtemp(join(tmpdir(), 'lr-exclusive-'));
  const target = join(dir, 'existing.json.gz');
  await writeFile(target, 'previous');
  for (const name of ['existing', 'existing.json', 'existing.gz', 'existing.json.gz']) {
    await expect(writeCompressedBackup(s, join(dir, name), {})).rejects.toMatchObject({ code: 'CONFIG_EXPORT_FAILED' });
    expect(await readFile(target, 'utf8')).toBe('previous');
  }
  const race = await Promise.allSettled(['next', 'next.json'].map(name => writeCompressedBackup(s, join(dir, name), {})));
  expect(race.filter(r => r.status === 'fulfilled')).toHaveLength(1);
  expect((await readdir(dir)).sort()).toEqual(['existing.json.gz', 'next.json.gz']);
  expect(JSON.parse(gunzipSync(await readFile(join(dir, 'next.json.gz'))).toString()).config.version).toBe(1);
});

it('rejects an import if recording starts during credential lookup or is already running', async () => {
  const { services: s, upload } = setup();
  const dir = await mkdtemp(join(tmpdir(), 'lr-import-active-'));
  s.settings.save({ ...settings, recordingDirectory: dir, delayedStopEnabled: true });
  const r = s.rooms.create(room);
  const bytes = file({ settings: { ...settings, theme: 'dark' }, rooms: [{ ...room, enabled: false }] });
  const original = s.secretStore.has.bind(s.secretStore);
  vi.spyOn(s.secretStore, 'has').mockImplementationOnce(async key => {
    await s.manager.maybeStartRecording(r, {}, { manual: true });
    return original(key);
  });
  try {
    expect((await upload(bytes)).statusCode).toBe(409);
    const id = s.manager.activeRecordingFor(r.id)!.recordingId;
    await vi.waitFor(() => expect(s.manager.activeRecordingSizes()[id]).toBeGreaterThan(13));
    expect((await upload(bytes)).statusCode).toBe(409);
    expect(s.manager.activeRecordingFor(r.id)?.recordingId).toBe(id);
    expect(s.rooms.get(r.id)?.enabled).toBe(true);
    expect(s.settings.load()).toMatchObject({ theme: 'system', recordingDirectory: dir, delayedStopEnabled: true });
  } finally {
    await s.manager.stopRecording(r.id);
    await s.manager.shutdown();
  }
});

it('does not bind an unverified protection flag to a local recording with the same ID', async () => {
  const { services: s, upload } = setup();
  const id = s.rooms.create(room).id;
  s.db.prepare("INSERT INTO recordings (id, room_id, platform, started_at, state) VALUES ('orphan', ?, 'bilibili', ?, 'completed')").run(id, s.clock.iso());
  const result = await upload(file({ storage: { roomLimits: {}, globalLimit: 0, protectedIds: ['orphan'] } }));
  expect(result.json().unmatchedProtections).toBe(1);
  expect(s.db.prepare('SELECT count(*) n FROM storage_protected').get()).toEqual({ n: 0 });
});

it('rolls back duplicate plan IDs in different rooms and conflicts with local live events or alerts', async () => {
  const { services: s, upload } = setup();
  const local = s.rooms.create(room);
  const other = { ...room, url: room.url + '7', id: 'incoming' };
  const now = s.clock.iso();
  const plan = s.schedules.create({ ...schedule, roomId: local.id });
  const alert = s.alerts.create({ roomId: local.id, source: 'test', message: 'local', level: 'info', occurredAt: now });
  s.db.prepare('INSERT INTO live_events (id, room_id, detected_at) VALUES (?, ?, ?)').run('evt', local.id, now);
  for (const conflict of [
    { rooms: [{ ...other, schedules: [plan] }] },
    { alerts: [{ ...alert, roomId: other.id }] },
    { prediction: { rooms: [{ ...other, events: [{ id: 'evt', detectedAt: now }] }] } },
  ]) {
    const response = await upload(file({ settings, rooms: [other], ...conflict }));
    expect(response.statusCode, response.body).toBe(422);
    expect(s.settings.load()).toBeNull();
    expect(s.rooms.list()).toHaveLength(1);
    expect(s.schedules.hasEnabledForRoom(local.id)).toBe(true);
  }
});
