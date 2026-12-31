import { renameSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { archiveStorageHistory } from '../../../src/storage/cleanup/storage-history.js';
import { rename, readFile, truncate } from 'node:fs/promises';
import { afterEach, expect, it, vi } from 'vitest';
import { confirmGlobalLimit } from './storage-cleanup-confirm.js';
import {
  createStorageFixture,
  HOST,
  MB,
  waitFor,
  type StorageFixture,
} from './storage-cleanup-suite.js';
import { PackagedNativeTrash } from '../../../src/storage/native-trash.js';

let f: StorageFixture;
afterEach(async () => {
  vi.restoreAllMocks();
  await f?.close();
});

async function setup(count = 3, limit = 2 * MB) {
  f = await createStorageFixture();
  const cleanup = f.services.storageCleanup;
  const files: string[] = [];
  for (let i = 0; i < count; i++) {
    const start = Date.UTC(2026, 1, 1, 0, 0, i);
    const rec = await f.makeRecording(
      i + '.flv',
      count > 10 ? 0.002 : 2,
      new Date(start).toISOString(),
      new Date(start + 500).toISOString(),
    );
    files.push(rec.file);
  }
  await cleanup.setEnabled(true);
  await confirmGlobalLimit(cleanup, limit);
  const batch = cleanup.batchView()!;
  const execute = async () => {
    await cleanup.executeBatchNow(batch.id);
    await waitFor(() => !cleanup.busy, 10000);
  };
  return { cleanup, batch, files, execute };
}

it.each(['rename', 'truncate'])(
  'rechecks other files after choosing B and before dispatch (%s)',
  async (mode) => {
    const { files, execute, batch } = await setup(3, 2.5 * MB);
    const owner = f.services.recordingFiles;
    const original = owner.exclusive.bind(owner);
    vi.spyOn(owner, 'exclusive').mockImplementation(async (row, wall, work) => {
      if (row.id === batch.items[1]!.recordingId) {
        if (mode === 'rename') await rename(files[2]!, f.temporary + '/outside');
        else await truncate(files[2]!, 10);
      }
      return original(row, wall, work);
    });
    await execute();
    expect(f.trash.moved.map((x) => x.path)).toEqual([files[0]]);
    expect((await readFile(files[1]!)).length).toBe(2 * MB);
  },
);

it.each(['move', 'summary', 'result'])(
  'stops after uncertain %s and preserves the journal',
  async (mode) => {
    const { cleanup, execute, files } = await setup();
    if (mode === 'move') {
      const move = f.trash.move.bind(f.trash);
      vi.spyOn(f.trash, 'move').mockImplementationOnce(async (files) => {
        await move(files);
        throw Error('lost reply');
      });
    } else {
      vi.spyOn(
        cleanup['repo'],
        mode === 'summary' ? 'insertRecordingTrash' : 'insertResult',
      ).mockImplementationOnce(() => {
        throw Error('write failed');
      });
    }
    await execute();
    expect(f.trash.moved.map((x) => x.path)).toEqual([files[0]]);
    expect((await cleanup.snapshot()).paused).toBe(true);
    expect(f.services.db.prepare('SELECT status FROM storage_trash_ops').all()).toEqual([
      { status: 'pending' },
    ]);
    expect(f.services.db.prepare('SELECT * FROM recording_trash').all()).toHaveLength(0);
    expect(
      f.services.db.prepare("SELECT * FROM recording_video_files WHERE state='trashed'").all(),
    ).toHaveLength(0);
  },
);

it('does not dispatch if pause completes during native preparation', async () => {
  const { cleanup, execute } = await setup();
  const native = new PackagedNativeTrash({ env: { LIVE_RECORDER_TRASH_HELPER: process.execPath } });
  const dispatch = vi.fn(f.trash.move.bind(f.trash));
  vi.spyOn(native, 'availability').mockResolvedValue({ available: true });
  vi.spyOn(native, 'prepareMove').mockImplementation(async () => {
    await cleanup.pause();
    return dispatch;
  });
  cleanup.setNative(native);
  await execute();
  expect(native.prepareMove).toHaveBeenCalled();
  expect(dispatch).not.toHaveBeenCalled();
});

it('keeps unchanged ticks compact and reloads changed items', async () => {
  const { cleanup, batch } = await setup();
  const tick = async () =>
    (
      await f.app.inject({
        method: 'POST',
        headers: HOST,
        url: '/api/v1/settings/storage/batch/' + batch.id + '/tick?revision=' + batch.revision,
      })
    ).json().batch;
  const reads = vi.spyOn(cleanup['repo'], 'batchItems');
  expect(await tick()).not.toHaveProperty('items');
  expect(reads).not.toHaveBeenCalled();
  await cleanup.removeBatchItem(batch.id, batch.items[0]!.recordingId);
  expect((await tick()).items).toHaveLength(1);
});

it('archives only confirmed history atomically and retains file ownership for restoration', async () => {
  const { execute, batch, files } = await setup();
  await execute();
  const { db } = f.services;
  const now = f.clock.now() + 31 * 86400000;
  const rows = () => db.prepare('SELECT * FROM storage_trash_ops WHERE batch_id=?').all(batch.id);
  const original = rows();
  expect(original).toHaveLength(2);
  await archiveStorageHistory(db, now, () => true);
  expect(rows()).toEqual(original); // still in recent results
  db.exec("DELETE FROM storage_cleanup_results; UPDATE storage_trash_ops SET status='unconfirmed'");
  await archiveStorageHistory(db, now, () => true);
  expect(rows()).toHaveLength(2);
  db.exec("UPDATE storage_trash_ops SET status='moved'");
  await archiveStorageHistory(db, now, () => false);
  expect(rows()).toEqual(original);
  db.exec(
    "CREATE TRIGGER abort_archive BEFORE DELETE ON storage_trash_ops BEGIN SELECT RAISE(ABORT,'rollback'); END",
  );
  await expect(archiveStorageHistory(db, now, () => true)).rejects.toThrow('rollback');
  expect(rows()).toEqual(original);
  expect(db.prepare('SELECT * FROM storage_batch_archive').all()).toHaveLength(0);
  db.exec('DROP TRIGGER abort_archive');
  await archiveStorageHistory(db, now, () => true);
  expect(rows()).toHaveLength(0);
  const archived = db
    .prepare('SELECT payload FROM storage_batch_archive WHERE batch_id=?')
    .get(batch.id) as { payload: Buffer };
  const page = JSON.parse(gunzipSync(archived.payload).toString());
  expect(page.items).toHaveLength(2);
  expect(page.operations).toEqual(original);
  expect(db.prepare('SELECT * FROM recording_trash').all()).toHaveLength(2);
  await rename(f.trash.targets.get(files[0]!)!, files[0]!);
  expect((await f.services.storageCleanup.snapshot()).occupancy.heldBytes).toBe(4 * MB);
});

it('checks only the necessary files and reads the immutable batch a bounded number of times', async () => {
  const { cleanup, execute } = await setup(80, 1);
  const reads = vi.spyOn(cleanup['repo'], 'batchItems');
  const checks = vi.spyOn(cleanup['occupancyService'], 'watchFresh');
  await execute();
  expect(f.trash.moved).toHaveLength(80);
  expect(reads.mock.calls.length).toBeLessThanOrEqual(6);
  expect(checks.mock.calls.reduce((n, [watch]) => n + watch.files.size, 0)).toBe(80);
});

it('ignores progress, paused and pending events without reading occupancy', async () => {
  const { cleanup } = await setup();
  const scan = vi.spyOn(cleanup['occupancyService'], 'collect');
  const emit = (status: string) =>
    f.services.events.emit({ type: 'upload:updated', data: { status } as never });
  emit('ok');
  expect(cleanup['reconcileTimer']).toBeNull();
  f.services.db.exec("UPDATE storage_trash_batches SET status='cancelled'");
  for (let i = 0; i < 100; i++) emit('running');
  expect(cleanup['reconcileTimer']).toBeNull();
  expect(scan).not.toHaveBeenCalled();
  await cleanup.pause();
  scan.mockClear();
  emit('ok');
  expect(cleanup['reconcileTimer']).toBeNull();
  expect(scan).not.toHaveBeenCalled();
});

it('rejects a changed batch even if the active candidate is unchanged', async () => {
  const { cleanup, execute, batch } = await setup();
  const occupancy = cleanup['occupancyService'];
  const check = occupancy.watchFresh.bind(occupancy);
  vi.spyOn(occupancy, 'watchFresh').mockImplementationOnce(async (watch) => {
    f.services.db
      .prepare("UPDATE storage_trash_batch_items SET files='[]' WHERE recording_id=?")
      .run(batch.items[1]!.recordingId);
    return check(watch);
  });
  await execute();
  expect(f.trash.calls).toEqual([]);
});

it('keeps the emergency pause even when the result and pause writes both fail', async () => {
  const { cleanup, execute } = await setup();
  vi.spyOn(cleanup['repo'], 'insertResult').mockImplementationOnce(() => {
    throw Error('disk full');
  });
  vi.spyOn(cleanup['repo'], 'setPaused').mockImplementationOnce(() => {
    throw Error('disk full');
  });
  await execute();
  expect(f.trash.calls).toHaveLength(1);
  expect((await cleanup.manualCheck()).paused).toBe(true);
  expect(cleanup.batchView()).toBeNull();
  expect(cleanup['repo'].hasPendingOperations()).toBe(true);
});

it('rolls back a stale manifest write after a helper reply', async () => {
  const { cleanup, execute, batch } = await setup();
  const original = f.trash.move.bind(f.trash);
  vi.spyOn(f.trash, 'move').mockImplementationOnce(async (files) => {
    const results = await original(files);
    f.services.db
      .prepare("UPDATE recording_video_files SET fingerprint='changed' WHERE recording_id=?")
      .run(batch.items[0]!.recordingId);
    return results;
  });
  await execute();
  expect((await cleanup.snapshot()).paused).toBe(true);
  expect(f.trash.calls).toHaveLength(1);
  expect(cleanup['repo'].hasPendingOperations()).toBe(true);
});

it('does not infer a room quota from another room after a concurrent removal', async () => {
  const { cleanup, files } = await setup(3, 20 * MB);
  const other = f.services.rooms.create({
    platform: 'bilibili',
    url: 'https://live.bilibili.com/6789',
    displayName: 'other',
  });
  await f.makeRecording('other.flv', 5, '2026-02-09T00:00:00Z', '2026-02-09T00:01:00Z', {
    roomId: other.id,
  });
  const preview = await cleanup.updateRoomLimit(f.roomId, 4 * MB, false);
  if (preview.status !== 'confirmation_required') throw Error('missing preview');
  await cleanup.updateRoomLimit(f.roomId, 4 * MB, true, preview.confirmationId);
  const batch = cleanup.batchView()!;
  const journal = cleanup['repo'].insertTrashOp.bind(cleanup['repo']);
  vi.spyOn(cleanup['repo'], 'insertTrashOp').mockImplementationOnce((...args) => {
    journal(...args);
    renameSync(files[2]!, f.temporary + '/outside');
  });
  await cleanup.executeBatchNow(batch.id);
  await waitFor(() => !cleanup.busy);
  expect(f.trash.calls).toHaveLength(0);
});

it.each(['pause', 'disable'])('revokes execution before a queued %s can write policy', async (action) => {
  const { cleanup, batch, files } = await setup();
  const occupancy = cleanup['occupancyService'];
  const check = occupancy.watchFresh.bind(occupancy);
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  let stop: Promise<unknown> | undefined;
  let scan: Promise<unknown> | undefined;
  vi.spyOn(occupancy, 'watchFresh').mockImplementationOnce(async watch => {
    const fresh = await check(watch);
    const collect = occupancy.collect.bind(occupancy);
    let started = false;
    vi.spyOn(occupancy, 'collect').mockImplementationOnce(async (...args) => {
      started = true;
      await hold;
      return collect(...args);
    });
    scan = cleanup.manualCheck();
    await waitFor(() => started);
    stop = action === 'pause' ? cleanup.pause() : cleanup.setEnabled(false);
    return fresh;
  });
  try {
    await cleanup.executeBatchNow(batch.id);
    await waitFor(() => cleanup.batchView() === null);
    expect(stop).toBeDefined();
    expect(cleanup['repo'].cleanupState()).toMatchObject({ enabled: true, paused: false });
    expect(f.trash.calls).toEqual([]);
    for (const file of files) expect(await readFile(file)).toHaveLength(2 * MB);
    expect(f.services.db.prepare('SELECT status FROM storage_trash_ops').all())
      .toEqual([{ status: 'not_attempted' }]);
  } finally {
    release();
    await Promise.all([scan, stop]);
  }
  expect(await cleanup.snapshot()).toMatchObject(action === 'pause' ? { paused: true } : { enabled: false });
});

it('blocks an execute request queued before pause, even with a pending resume', async () => {
  const { cleanup, batch } = await setup();
  const executing = cleanup.executeBatchNow(batch.id);
  const pause = cleanup.pause();
  const resume = cleanup.resume();
  await Promise.all([executing, pause, resume]);
  await waitFor(() => !cleanup.busy);
  expect(f.trash.calls).toEqual([]);
});
