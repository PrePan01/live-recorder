import { lstat, stat, rename, link, unlink, mkdtemp, rmdir, open, type FileHandle } from 'node:fs/promises';
import { constants, type BigIntStats } from 'node:fs';
import path from 'node:path';
import type { DB } from '../db/connection.js';
import { AppError } from '../types/error.js';
import { inspectVolume, volumeRoot, VolumeCache } from './recording-volume.js';
import { HistoryIO } from './history-io.js';

function fingerprint(info: BigIntStats) {
  return ['file', info.ino, info.birthtimeNs, info.mtimeNs, info.size].join(':');
}

export function matchesFingerprint(info: BigIntStats, stored: string) {
  // Older bindings prefix the same four fields with st_dev or "volume".
  return fingerprint(info) === stored.replace(/^(?:-?\d+|volume):/, 'file:');
}

function conflict(message = '无法确认原录像文件身份，已保留文件和历史记录') {
  return new AppError('RECORDING_NOT_AVAILABLE', message);
}
type Source = {
  id: string;
  filePath: string | null;
  state: string;
  fileSizeBytes?: number | null;
  sizeBytes?: number | null;
};
type Binding = { root: string; volume_id: string; fingerprint: string | null };
type RecordingReservation = { handle: FileHandle } | { snapshot: BigIntStats };
function tables(wall: boolean) {
  return wall
    ? { table: 'wall_recordings', column: 'filePath', bindings: 'wall_recording_volumes' }
    : { table: 'recordings', column: 'file_path', bindings: 'recording_volumes' };
}

export class RecordingFiles {
  readonly io = new HistoryIO();
  readonly volumes = new VolumeCache(inspectVolume);
  private pending = new Map<string, Promise<void>>();
  private locked = new Set<string>();
  generation = 0;
  isActive: (id: string, file: string | null) => boolean = () => false;
  private readonly ownerQuery;
  private readonly bindingQuery;
  private starts = new Map<string, Promise<RecordingReservation | null>>();
  constructor(private db: DB) {
    this.ownerQuery = db.prepare(`SELECT 1 FROM recordings WHERE file_path=? COLLATE NOCASE AND id<>?
      UNION ALL SELECT 1 FROM wall_recordings WHERE filePath=? COLLATE NOCASE AND id<>? LIMIT 1`);
    this.bindingQuery = db.prepare('SELECT * FROM recording_volumes WHERE recording_id=?');
  }

  // On macOS removable volumes, a reserved empty file can get a different inode
  // on its first write. Hold the file open so finalization can compare its
  // current identity with the path, without trusting the pre-write inode.
  begin(id: string, file: string, done: Promise<void>) {
    const start = (
      process.platform === 'darwin' && volumeRoot(file)
        ? open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
          .then((handle) => ({ handle }))
        : lstat(file, { bigint: true }).then((snapshot) => ({ snapshot }))
    ).catch(() => null);
    this.starts.set(id, start);
    const release = async () => {
      if (this.starts.get(id) === start) this.starts.delete(id);
      // A producer publishes its finished file before signaling done.
      await this.pending.get('false' + id);
      const reservation = await start;
      if (reservation && 'handle' in reservation)
        await reservation.handle.close().catch(() => undefined);
    };
    void done.then(release, release);
    return start;
  }
  invalidate() {
    this.generation++;
    this.io.invalidate();
    this.volumes.clear();
  }

  // Only the producer may establish ownership. Scanning a pre-existing path
  // never authorizes deletion, even if another disk has a same-sized file.
  capture(row: Source, wall = false, options: { refresh?: boolean } = {}) {
    const file = row.filePath;
    if (!file || !path.isAbsolute(file)) return;
    const key = String(wall) + row.id;
    const { table, column, bindings } = tables(wall);
    const root = volumeRoot(file);
    const allowRefresh = options.refresh === true;
    let work!: Promise<void>;
    work = (async () => {
      if (!wall && !allowRefresh && this.db.open) {
        const existing = this.db
          .prepare(
            "SELECT fingerprint, state FROM recording_video_files WHERE recording_id=? AND path=?",
          )
          .get(row.id, file) as
          | { fingerprint: string | null; state: string }
          | undefined;
        // An existing trusted identity must never be refreshed by incidental
        // recording updates (state/metadata changes during post-processing
        // resume would otherwise re-trust a replaced file).
        if (existing?.fingerprint && existing.state === "present") return;
      }
      const start = !wall && this.starts.get(row.id);
      const before = await lstat(file, { bigint: true });
      if (start) {
        const reservation = await start;
        const owner = reservation && ('handle' in reservation
          ? await reservation.handle.stat({ bigint: true })
          : reservation.snapshot);
        if (
          !owner?.isFile() ||
          owner.dev !== before.dev ||
          owner.ino !== before.ino ||
          owner.birthtimeNs !== before.birthtimeNs
        )
          return;
      }
      const size = row.fileSizeBytes ?? row.sizeBytes;
      if (size && before.size !== BigInt(size)) return;
      if (!before.isFile() || before.size === 0n || !before.ino) return;
      let id = '';
      if (root) {
        const volume = await inspectVolume(root);
        if (
          volume.state !== 'online' ||
          !volume.id ||
          (await stat(root, { bigint: true })).dev !== before.dev
        )
          return;
        id = volume.id;
      }
      const after = await lstat(file, { bigint: true });
      if (
        !after.isFile() ||
        before.dev !== after.dev ||
        fingerprint(before) !== fingerprint(after)
      )
        return;
      if (!this.db.open || this.pending.get(key) !== work) return;
      const stored = this.db
        .prepare(
          `INSERT INTO ${bindings}(recording_id,root,volume_id,fingerprint)
        SELECT id,?,?,? FROM ${table} WHERE id=? AND ${column}=? AND state NOT IN ('recording','reconnecting')
        ON CONFLICT(recording_id) DO UPDATE SET root=excluded.root,volume_id=excluded.volume_id,fingerprint=excluded.fingerprint`,
        )
        .run(root ?? '', id, fingerprint(after), row.id, file);
      if (!wall && stored.changes > 0) {
        this.upsertVideoFile(
          row.id,
          file,
          'primary',
          fingerprint(after),
          Number(after.size),
          root ?? '',
          id || null,
        );
      }
    })()
      .catch(() => {
        /* Unavailable evidence must leave destructive actions disabled. */
      })
      .finally(() => {
        if (this.pending.get(key) === work) this.pending.delete(key);
      });
    this.pending.set(key, work);
    return work;
  }

  matchesVolume(id: string, root: string, volume: string | undefined) {
    const binding = this.bindingQuery.get(id) as Binding | undefined;
    return !!volume && (!binding || (binding.root === root && binding.volume_id === volume));
  }

  relocate(id: string, wall: boolean, from: string, to: string) {
    const { table, column, bindings } = tables(wall);
    const root = volumeRoot(to);
    if (
      !root ||
      this.locked.has(String(wall) + id) ||
      this.pending.has(String(wall) + id) ||
      this.isActive(id, to) ||
      this.occupied(id, to, wall)
    )
      return false;
    if (
      !wall &&
      this.db
        .prepare("SELECT 1 FROM recordings WHERE id=? AND pipeline_status IN ('queued','running')")
        .get(id)
    )
      return false;
    return this.db.transaction(() => {
      const moved = this.db
        .prepare(`UPDATE ${table} SET ${column}=? WHERE id=? AND state='completed' AND ${column}=?`)
        .run(to, id, from);
      if (!moved.changes) return false;
      this.db.prepare(`UPDATE ${bindings} SET root=? WHERE recording_id=?`).run(root, id);
      if (!wall) this.syncManifestPath(id, from, to, root);
      return true;
    })();
  }

  /** Expose the manifest mutation to the producer and explicit history actions. */
  upsertVideoFile(
    recordingId: string,
    file: string,
    role: string,
    storedFingerprint: string | null,
    sizeBytes: number,
    root: string,
    volumeId: string | null,
    state = 'present',
  ) {
    if (!this.db.open || !storedFingerprint) return;
    this.db
      .prepare(
        `INSERT INTO recording_video_files(recording_id,path,role,fingerprint,size_bytes,volume_root,volume_id,state,updated_at)
         VALUES (?,?,?,?,?,?,?,?,?)
         ON CONFLICT(recording_id,path) DO UPDATE SET
           role=excluded.role, fingerprint=excluded.fingerprint, size_bytes=excluded.size_bytes,
           volume_root=excluded.volume_root, volume_id=excluded.volume_id,
           state=CASE WHEN excluded.state='present' THEN 'present' ELSE recording_video_files.state END,
           updated_at=excluded.updated_at`,
      )
      .run(
        recordingId,
        file,
        role,
        storedFingerprint,
        Math.max(0, Math.trunc(sizeBytes)),
        root,
        volumeId,
        state,
        new Date().toISOString(),
      );
  }

  syncManifestPath(recordingId: string, from: string, to: string, root?: string) {
    if (!this.db.open || from === to) return;
    const nextRoot = root ?? volumeRoot(to) ?? '';
    this.db
      .prepare(
        `UPDATE recording_video_files SET path=?, volume_root=?, updated_at=?
         WHERE recording_id=? AND path=?`,
      )
      .run(to, nextRoot, new Date().toISOString(), recordingId, from);
  }

  untrackVideoFile(recordingId: string, file: string) {
    if (!this.db.open) return;
    this.db
      .prepare('DELETE FROM recording_video_files WHERE recording_id=? AND path=?')
      .run(recordingId, file);
  }

  /** Register a secondary or replaced video produced by post-processing. */
  async trackVideoFile(recordingId: string, file: string, role = 'derived') {
    try {
      const info = await lstat(file, { bigint: true });
      if (!info.isFile() || info.size === 0n || !info.ino) return;
      const root = volumeRoot(file) ?? '';
      let volumeId: string | null = null;
      if (root) {
        const volume = await inspectVolume(root);
        if (volume.state !== 'online' || !volume.id) return;
        volumeId = volume.id;
      }
      if (!this.db.open) return;
      this.upsertVideoFile(
        recordingId,
        file,
        role,
        fingerprint(info),
        Number(info.size),
        root,
        volumeId,
      );
    } catch {
      /* Optional derived tracking must not fail the pipeline. */
    }
  }

  /**
   * Verify that a reused historical artifact is still the exact file that was
   * previously trusted for this recording. Never writes or refreshes a
   * fingerprint; missing identity or any mismatch keeps the existing record
   * and the file untouched.
   */
  async verifyTrackedVideoFile(
    recordingId: string,
    file: string,
  ): Promise<{ ok: true; sizeBytes: number } | { ok: false; reason: string }> {
    if (!this.db.open) return { ok: false, reason: '数据库不可用' };
    const row = this.db
      .prepare(
        'SELECT * FROM recording_video_files WHERE recording_id=? AND path=?',
      )
      .get(recordingId, file) as
      | {
          fingerprint: string | null;
          size_bytes: number;
          volume_root: string;
          volume_id: string | null;
          state: string;
        }
      | undefined;
    if (!row || row.state !== 'present' || !row.fingerprint)
      return { ok: false, reason: '历史产物缺少可信身份记录' };
    let info: BigIntStats;
    try {
      info = await lstat(file, { bigint: true });
    } catch {
      return { ok: false, reason: '历史产物无法访问或已缺失' };
    }
    if (
      !info.isFile() ||
      info.isSymbolicLink() ||
      info.nlink !== 1n ||
      info.size !== BigInt(row.size_bytes) ||
      !matchesFingerprint(info, row.fingerprint)
    )
      return { ok: false, reason: '历史产物文件身份或大小已变化' };
    const root = volumeRoot(file) ?? '';
    if (root !== (row.volume_root ?? ''))
      return { ok: false, reason: '历史产物所在卷已变化' };
    if (root) {
      if (row.volume_id) {
        const volume = await inspectVolume(root).catch(() => null);
        if (!volume || volume.state !== 'online' || volume.id !== row.volume_id)
          return { ok: false, reason: '历史产物所在存储设备不可用' };
      }
      const rootInfo = await stat(root, { bigint: true }).catch(() => null);
      if (!rootInfo || rootInfo.dev !== info.dev)
        return { ok: false, reason: '历史产物所在存储设备不可用' };
    }
    return { ok: true, sizeBytes: row.size_bytes };
  }

  manifestEntries(recordingId: string) {
    return this.db
      .prepare(
        'SELECT * FROM recording_video_files WHERE recording_id=? ORDER BY role=\'primary\' DESC, path',
      )
      .all(recordingId) as Array<{
      recording_id: string;
      path: string;
      role: string;
      fingerprint: string | null;
      size_bytes: number;
      volume_root: string;
      volume_id: string | null;
      state: string;
      moved_at: string | null;
    }>;
  }

  async settle(id: string, wall = false) {
    await this.pending.get(String(wall) + id);
  }

  occupied(id: string, file: string, wall: boolean) {
    return !!this.ownerQuery.get(file, wall ? '' : id, file, wall ? id : '');
  }

  isLocked(id: string, wall = false): boolean {
    return this.locked.has(String(wall) + id);
  }

  /**
   * Reserve one or more recordings for an operation that changes their task
   * state (export/pipeline/upload/clip). Shares the same lock as exclusive()
   * so automatic cleanup and user actions cannot start on the same recording
   * concurrently. Does not call assertOwner: callers such as clip export and
   * upload intentionally operate on recordings that are not idle for deletion.
   */
  async claim<T>(
    ids: string | string[],
    wall: boolean,
    job: () => Promise<T>,
  ): Promise<T> {
    const list = Array.isArray(ids) ? [...new Set(ids)] : [ids];
    const keys = list.map((id) => String(wall) + id);
    if (keys.some((key) => this.locked.has(key)))
      throw conflict('录像正在操作，请稍后重试');
    for (const key of keys) this.locked.add(key);
    try {
      return await job();
    } finally {
      for (const key of keys) this.locked.delete(key);
    }
  }

  async exclusive<T>(row: Source, wall: boolean, job: () => Promise<T>): Promise<T> {
    const key = String(wall) + row.id;
    if (this.locked.has(key)) throw conflict('录像正在操作，请稍后重试');
    this.locked.add(key);
    try {
      await this.pending.get(key);
      this.assertOwner(row, wall);
      return await job();
    } finally {
      this.locked.delete(key);
    }
  }

  assertOwner(row: Source, wall: boolean) {
    const { table, column } = tables(wall);
    if (
      !this.db
        .prepare(`SELECT 1 FROM ${table} WHERE id=? AND state=? AND ${column} IS ?`)
        .get(row.id, row.state, row.filePath)
    )
      throw conflict();
    if (
      !wall &&
      this.db
        .prepare("SELECT 1 FROM recordings WHERE id=? AND pipeline_status IN ('queued','running')")
        .get(row.id)
    )
      throw conflict('录像正在处理');
    if (this.isActive(row.id, row.filePath)) throw conflict('录像正在使用中');
    if (row.filePath && this.occupied(row.id, row.filePath, wall))
      throw conflict('文件由其他录像占用，操作已取消');
  }

  // After media removal, a new recording can already be using the old name.
  async canCleanSidecars(row: Source, generation: number) {
    const file = row.filePath;
    if (!file || this.generation !== generation) return false;
    const root = volumeRoot(file);
    if (root) {
      const disk = await inspectVolume(root);
      if (disk.state !== 'online' || !this.matchesVolume(row.id, root, disk.id)) return false;
    }
    const vacant = await lstat(file).then(
      () => false,
      (e) => e.code === 'ENOENT',
    );
    return (
      vacant &&
      this.generation === generation &&
      !this.occupied(row.id, file, false) &&
      !this.isActive(row.id, file)
    );
  }

  // Revalidate without cache, before touching the filesystem and again after
  // isolation. Never unlink the public name, which another writer can reuse.
  async mutate(row: Source, wall: boolean, destination?: string): Promise<boolean> {
    const file = row.filePath;
    if (!file) return false;
    if (!path.isAbsolute(file) || path.normalize(file) !== file) throw conflict();
    const root = volumeRoot(file);
    const { bindings } = tables(wall);
    const binding = this.db.prepare(`SELECT * FROM ${bindings} WHERE recording_id=?`).get(row.id) as
      Binding | undefined;
    const verifyVolume = async () => {
      if (
        (binding && binding.root !== (root ?? '')) ||
        (!root && process.platform === 'win32' && file.startsWith('\\\\'))
      )
        throw conflict();
      if (root) {
        const current = await inspectVolume(root);
        if (!binding?.volume_id || current.state !== 'online' || current.id !== binding.volume_id)
          throw conflict();
      }
    };
    await verifyVolume();
    const before = await lstat(file, { bigint: true }).catch(async (e) => {
      if (e.code !== 'ENOENT' || !(await stat(path.dirname(file)).catch(() => null))?.isDirectory())
        throw conflict();
      return null;
    });
    if (!before) return false;
    if (
      !binding?.fingerprint ||
      !before.isFile() ||
      before.nlink !== 1n ||
      !matchesFingerprint(before, binding.fingerprint)
    )
      throw conflict();
    if (root && (await stat(root, { bigint: true })).dev !== before.dev) throw conflict();
    if (
      destination &&
      (this.isActive(row.id, destination) ||
        this.occupied(row.id, destination, wall) ||
        (await lstat(destination).catch((e) => {
          if (e.code !== 'ENOENT') throw conflict();
          return null;
        })))
    )
      throw conflict('目标路径已被占用，已保留原文件');
    const isolatedDir = await mkdtemp(path.join(path.dirname(file), '.lr-history-'));
    const isolated = path.join(isolatedDir, 'media');
    try {
      this.assertOwner(row, wall);
      // A hard link provides exclusive destination creation. Unsupported filesystems
      // must fail here, while the original name is still intact.
      if (destination) {
        await link(file, destination).catch(() => {
          throw conflict('目标已存在或磁盘不支持安全改名，原文件已保留');
        });
        const linked = await lstat(destination, { bigint: true });
        if (
          !linked.isFile() ||
          linked.dev !== before.dev ||
          !matchesFingerprint(linked, binding.fingerprint)
        )
          throw conflict();
        this.assertOwner(row, wall);
      }
      await rename(file, isolated);
      try {
        await verifyVolume();
        const after = await lstat(isolated, { bigint: true });
        this.assertOwner(row, wall);
        if (
          !after.isFile() ||
          after.dev !== before.dev ||
          after.nlink !== (destination ? 2n : 1n) ||
          !matchesFingerprint(after, binding.fingerprint)
        )
          throw conflict();
        if (destination) {
          if (this.isActive(row.id, destination) || this.occupied(row.id, destination, wall))
            throw conflict();
          const linked = await lstat(destination, { bigint: true });
          if (linked.dev !== after.dev || linked.ino !== after.ino) throw conflict();
          this.assertOwner(row, wall);
        }
        await unlink(isolated);
        return true;
      } catch (error) {
        try {
          await link(isolated, file);
          await unlink(isolated);
        } catch {
          throw conflict('无法安全恢复原路径，文件保留在 ' + isolated);
        }
        throw error instanceof AppError ? error : conflict('目标文件已存在或无法安全操作，已保留原录像');
      }
    } finally {
      await rmdir(isolatedDir).catch(() => {});
    }
  }
}
