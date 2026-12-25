import { lstat, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import type { BigIntStats } from 'node:fs';
import type { Services } from '../../core/services.js';
import type { Recording } from '../../types/index.js';
import { matchesFingerprint } from '../recording-files.js';
import { inspectVolume, type Volume } from '../recording-volume.js';
import {
  RecordingAvailability,
  type Availability,
  type Target,
} from '../recording-availability.js';
import {
  fileIdentityProblem,
  parentIdentityProblem,
  volumeDeviceProblem,
} from '../recording-file-guard.js';
import type { StorageCleanupRepo } from './storage-cleanup.repo.js';
import {
  parseJsonArray,
  type ManifestRow,
  type StorageOccupancy,
} from './storage-cleanup-types.js';

export interface EvaluatedFile {
  row: ManifestRow;
  availability: Availability;
  info: BigIntStats | null;
  createdAt: string | null;
}

export interface EvaluatedRecording {
  recording: Recording;
  heldBytes: number;
  manifest: ManifestRow[];
  files: Map<string, EvaluatedFile>;
  unmanagedBytes: number;
}

export interface OccupancyState {
  occupancy: StorageOccupancy;
  heldByRoom: Map<string, number>;
  roomHeld: Map<string, number>;
  recordings: Map<string, EvaluatedRecording>;
}

interface ScanTask {
  target: Target;
  recordingId: string;
  kind: 'managed' | 'unmanaged';
  file?: ManifestRow;
}

const DIRECTORY_CHECK_CONCURRENCY = 32;
const DIRECTORY_SNAPSHOT_CONCURRENCY = 16;
const FILE_CHECK_CONCURRENCY = 32;

export class StorageOccupancyService {
  constructor(
    private readonly services: Services,
    private readonly repo: StorageCleanupRepo,
    private readonly inspect: (root: string) => Promise<Volume> = inspectVolume,
  ) {}

  async collect(recordingRows?: Recording[]): Promise<OccupancyState> {
    await this.reconcileRestoredFiles();
    const recs = recordingRows ?? this.repo.allRecordings();
    await Promise.all(recs.map((recording) => this.services.recordingFiles.settle(recording.id)));
    const trashByRec = new Map(
      this.repo.allTrashRows().map((row) => [row.recording_id, row]),
    );
    const manifestByRec = new Map<string, ManifestRow[]>();
    for (const row of this.repo.allManifests()) {
      const list = manifestByRec.get(row.recording_id) ?? [];
      list.push(row);
      manifestByRec.set(row.recording_id, list);
    }
    // Backfill trusted legacy manifests lazily, in small concurrent batches.
    const missing = recs.filter((recording) => !(manifestByRec.get(recording.id)?.length));
    let cursor = 0;
    const workers = Array.from(
      { length: Math.min(8, missing.length) },
      async () => {
        while (cursor < missing.length) {
          const recording = missing[cursor++]!;
          const rows = await this.resolveManifest(recording);
          if (rows.length) manifestByRec.set(recording.id, rows);
        }
      },
    );
    await Promise.all(workers);

    const occupancy: StorageOccupancy = {
      heldBytes: 0,
      completedBytes: 0,
      recordingBytes: 0,
      unavailableBytes: 0,
      unmanagedBytes: 0,
      unmanagedFiles: 0,
      pendingTrashBytes: 0,
      files: 0,
    };
    const working = new Map<
      string,
      { recording: Recording; heldBytes: number; manifest: ManifestRow[]; files: Map<string, EvaluatedFile>; unmanagedBytes: number }
    >();
    const tasks: ScanTask[] = [];
    for (const recording of recs) {
      const trash = trashByRec.get(recording.id);
      const moved = new Set(parseJsonArray<string>(trash?.moved_files));
      const manifest = (manifestByRec.get(recording.id) ?? []).slice();
      const active = ['pending', 'recording', 'reconnecting'].includes(recording.state);
      const entry = {
        recording,
        heldBytes: 0,
        manifest,
        files: new Map<string, EvaluatedFile>(),
        unmanagedBytes: 0,
      };
      working.set(recording.id, entry);
      const knownPaths = new Set<string>();
      for (const file of manifest) {
        if (file.state === 'trashed' || moved.has(file.path)) {
          occupancy.pendingTrashBytes += Math.max(0, Number(file.size_bytes) || 0);
          continue;
        }
        if (file.state === 'missing') continue;
        knownPaths.add(file.path);
        if (active) {
          const size = Math.max(0, Number(file.size_bytes) || 0);
          entry.heldBytes += size;
          occupancy.recordingBytes += size;
          occupancy.files += 1;
          continue;
        }
        const id = `f${tasks.length}`;
        tasks.push({
          recordingId: recording.id,
          kind: 'managed',
          file,
          target: {
            id,
            file: file.path,
            platform: recording.platform,
            volume: file.volume_id,
            fingerprint: file.fingerprint,
            expectedSize: file.size_bytes,
            endedAt: recording.endedAt,
            raw: true,
          },
        });
      }
      if (active) {
        // Recording-in-progress has not registered its manifest yet; count
        // bytes already written so limits include growing recordings.
        const current =
          recording.filePath && !knownPaths.has(recording.filePath)
            ? await lstat(recording.filePath).then(
                (info) => info.size,
                () => 0,
              )
            : 0;
        const bytes = Math.max(recording.fileSizeBytes || 0, current);
        if (bytes > 0 && !knownPaths.has(recording.filePath ?? '')) {
          entry.heldBytes += bytes;
          occupancy.recordingBytes += bytes;
          occupancy.files += 1;
        }
      } else if (!manifest.length && recording.filePath) {
        const binding = this.repo.legacyBinding(recording.id);
        tasks.push({
          recordingId: recording.id,
          kind: 'unmanaged',
          target: {
            id: `f${tasks.length}`,
            file: recording.filePath,
            platform: recording.platform,
            volume: binding?.volume_id ?? null,
            fingerprint: null,
            expectedSize: recording.fileSizeBytes || null,
            endedAt: recording.endedAt,
            raw: true,
          },
        });
      }
    }
    if (tasks.length) {
      const scanner = new RecordingAvailability(
        this.services.recordingBufferDirectory,
        undefined,
        undefined,
        this.services.recordingFiles.io,
        this.services.recordingFiles.volumes,
      );
      const checked = await scanner.check(
        tasks.map((task) => task.target),
        undefined,
        { requireReadable: false },
      );
      tasks.forEach((task, index) => {
        const result = checked[index]!;
        const entry = working.get(task.recordingId);
        if (!entry) return;
        if (result.status === 'deleted') return;
        const info = result.info ?? null;
        if (task.kind === 'managed') {
          const file = task.file!;
          const birthMs = info ? Number(info.birthtimeMs) : NaN;
          const createdAt =
            Number.isFinite(birthMs) && birthMs > 0
              ? new Date(birthMs).toISOString()
              : null;
          entry.files.set(file.path, {
            row: file,
            availability: result.status,
            info,
            createdAt,
          });
          const size = Math.max(0, Number(file.size_bytes) || 0);
          entry.heldBytes += size;
          occupancy.files += 1;
          if (result.status === 'available') occupancy.completedBytes += size;
          else occupancy.unavailableBytes += size;
          return;
        }
        const size =
          info?.isFile() && info.size > 0n
            ? Number(info.size)
            : Math.max(0, entry.recording.fileSizeBytes || 0);
        if (size <= 0) return;
        entry.heldBytes += size;
        entry.unmanagedBytes += size;
        occupancy.unmanagedBytes += size;
        occupancy.unmanagedFiles += 1;
        occupancy.files += 1;
      });
    }
    const heldByRoom = new Map<string, number>();
    const roomHeld = new Map<string, number>();
    const recordings = new Map<string, EvaluatedRecording>();
    for (const entry of working.values()) {
      occupancy.heldBytes += entry.heldBytes;
      heldByRoom.set(
        entry.recording.roomId,
        (heldByRoom.get(entry.recording.roomId) ?? 0) + entry.heldBytes,
      );
      roomHeld.set(entry.recording.id, entry.heldBytes);
      recordings.set(entry.recording.id, entry);
    }
    return { occupancy, heldByRoom, roomHeld, recordings };
  }

  async resolveManifest(recording: Recording): Promise<ManifestRow[]> {
    await this.services.recordingFiles.settle(recording.id);
    let rows = this.services.recordingFiles.manifestEntries(recording.id);
    if (rows.length === 0 && recording.filePath) {
      // Legacy recordings can still be trusted only when the producer stored
      // a volume binding fingerprint. Never adopt an arbitrary path by name.
      const binding = this.repo.legacyBinding(recording.id);
      if (binding?.fingerprint && recording.state === 'completed') {
        try {
          const info = await lstat(recording.filePath, { bigint: true });
          if (
            info.isFile() &&
            info.size > 0n &&
            matchesFingerprint(info, binding.fingerprint)
          ) {
            this.services.recordingFiles.upsertVideoFile(
              recording.id,
              recording.filePath,
              'primary',
              binding.fingerprint,
              Number(info.size),
              binding.root,
              binding.volume_id,
            );
            rows = this.services.recordingFiles.manifestEntries(recording.id);
          }
        } catch {
          /* Unverifiable legacy files stay unmanaged. */
        }
      }
    }
    return rows;
  }

  private async reconcileRestoredFiles(): Promise<void> {
    const rows = this.repo.restorableFileRows();
    if (!rows.length) return;
    const manifests = new Map(
      this.repo
        .allManifests()
        .map((row) => [row.recording_id + '\0' + row.path, row] as const),
    );
    const now = this.services.clock.iso();
    // Volume identity (diskutil/mountvol) is expensive and identical for every
    // row on the same volume; resolve each volume root at most once per scan.
    const volumes = new Map<string, Promise<Volume>>();
    const inspect = (root: string): Promise<Volume> => {
      let pending = volumes.get(root);
      if (!pending) {
        pending = this.inspect(root).catch(() => ({ state: 'unknown' as const }));
        volumes.set(root, pending);
      }
      return pending;
    };
    for (const file of rows) {
      const full = manifests.get(file.recording_id + '\0' + file.path);
      if (!full) continue;
      await this.verifyAndRestoreFile(full, now, inspect);
    }
  }

  /**
   * Inspect the file at the manifest's original path without mutating any
   * state. Distinguishes present-with-identity, missing, and a protection
   * problem (mismatched identity or unavailable volume).
   */
  async inspectManifestFile(
    row: ManifestRow,
    inspect?: (root: string) => Promise<Volume>,
  ): Promise<ManifestFileCheck> {
    const inspectVolumeFn = inspect ?? this.inspect;
    if (!row.fingerprint)
      return { status: 'problem', reason: '视频文件归属清单不完整，无法解除保护' };
    if (row.volume_root) {
      const volume = await inspectVolumeFn(row.volume_root).catch(() => null);
      if (
        !volume ||
        volume.state !== 'online' ||
        !volume.id ||
        (row.volume_id && volume.id !== row.volume_id)
      )
        return { status: 'problem', reason: '视频文件所在存储设备不可用，无法解除保护' };
    }
    let info: BigIntStats;
    try {
      info = await lstat(row.path, { bigint: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT')
        return { status: 'missing' };
      return { status: 'problem', reason: '无法访问视频文件，已继续保护' };
    }
    if (fileIdentityProblem(row, info))
      return { status: 'problem', reason: '视频文件身份或完整性不一致，已继续保护' };
    const parentProblem = await parentIdentityProblem(row.path, info);
    if (parentProblem) return { status: 'problem', reason: parentProblem };
    if (row.volume_root) {
      const deviceProblem = await volumeDeviceProblem(row.volume_root, info);
      if (deviceProblem) return { status: 'problem', reason: deviceProblem };
    }
    return { status: 'present' };
  }

  /** Apply manifest/trash bookkeeping after a verified file is restored. */
  applyRestoredFile(row: ManifestRow, iso: string): void {
    this.repo.restoreManifestPresent(row.recording_id, row.path, iso);
    const trash = this.repo.recordingTrashRow(row.recording_id);
    if (trash) {
      const moved = parseJsonArray<string>(trash.moved_files);
      if (moved.includes(row.path)) {
        const remaining = moved.filter((filePath) => filePath !== row.path);
        if (!remaining.length) this.repo.deleteRecordingTrash(row.recording_id);
        else
          this.repo.updateRecordingTrashMoved(
            row.recording_id,
            remaining,
            'partial',
            iso,
          );
      }
    }
  }

  /**
   * Re-adopt a trashed or missing manifest entry only when the file at the
   * original path still matches the recorded volume, fingerprint and size.
   * Returns a human-readable reason when identity cannot be confirmed.
   */
  async verifyAndRestoreFile(
    row: ManifestRow,
    iso: string,
    inspect?: (root: string) => Promise<Volume>,
  ): Promise<string | null> {
    const check = await this.inspectManifestFile(row, inspect);
    if (check.status === 'missing') return '视频文件不在原位置，无法解除保护';
    if (check.status === 'problem') return check.reason;
    this.applyRestoredFile(row, iso);
    return null;
  }

  // --- Lightweight directory watch for batch execution ---------------------

  private async directorySignature(dir: string): Promise<string> {
    try {
      const info = await stat(dir, { bigint: true });
      return info.isDirectory()
        ? `dir:${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`
        : `other:${info.dev}:${info.ino}:${info.mtimeNs}:${info.ctimeNs}`;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
      throw error;
    }
  }

  private async readDirectorySnapshot(
    dir: string,
  ): Promise<DirectorySnapshot | null> {
    const before = await this.directorySignature(dir);
    if (before === 'missing') return { signature: before, entries: new Set() };
    let entries: Set<string>;
    try {
      entries = new Set(await readdir(dir));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT')
        return { signature: 'missing', entries: new Set() };
      throw error;
    }
    const after = await this.directorySignature(dir);
    if (after !== before) return null;
    return { signature: after, entries };
  }

  private watchDirectoriesForState(state: OccupancyState): Set<string> {
    const dirs = new Set<string>();
    for (const entry of state.recordings.values()) {
      for (const row of entry.manifest) dirs.add(path.dirname(row.path));
      if (entry.recording.filePath)
        dirs.add(path.dirname(entry.recording.filePath));
    }
    return dirs;
  }

  private watchDirectoriesFromDatabase(): Set<string> {
    const dirs = new Set<string>();
    for (const row of this.repo.allManifests()) dirs.add(path.dirname(row.path));
    for (const recording of this.repo.allRecordings()) {
      if (recording.filePath) dirs.add(path.dirname(recording.filePath));
    }
    return dirs;
  }

  private async snapshotDirectories(
    dirs: Iterable<string>,
  ): Promise<OccupancyWatch | null> {
    const list = [...new Set(dirs)];
    const watch: OccupancyWatch = {
      directories: new Map(),
      files: new Map(),
      stateDigest: this.repo.stateDigest(),
    };
    let cursor = 0;
    let failed = false;
    const worker = async (): Promise<void> => {
      while (!failed) {
        const index = cursor;
        cursor += 1;
        if (index >= list.length) return;
        const dir = list[index]!;
        const snapshot = await this.readDirectorySnapshot(dir).catch(() => null);
        if (!snapshot) {
          failed = true;
          return;
        }
        watch.directories.set(dir, snapshot);
      }
    };
    const workers = Math.min(DIRECTORY_SNAPSHOT_CONCURRENCY, list.length);
    await Promise.all(Array.from({ length: workers }, () => worker()));
    return failed ? null : watch;
  }

  private sameDirectorySnapshot(
    left: DirectorySnapshot,
    right: DirectorySnapshot,
  ): boolean {
    if (left.signature !== right.signature) return false;
    if (left.entries.size !== right.entries.size) return false;
    return [...left.entries].every((name) => right.entries.has(name));
  }

  /**
   * Produce an occupancy snapshot whose directory state is verified unchanged
   * before and after the scan. Retries a bounded number of times when files
   * change concurrently; returns null when no consistent view can be obtained.
   */
  async collectConsistent(
    maxAttempts = 3,
  ): Promise<{ state: OccupancyState; watch: OccupancyWatch } | null> {
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const before = await this.snapshotDirectories(
        this.watchDirectoriesFromDatabase(),
      );
      if (!before) continue;
      const state = await this.collect();
      // Keep calling the public seam so tests/hooks observe watch creation.
      const after = await this.createWatch(state).catch(() => null);
      if (!after) continue;
      const stateDirs = this.watchDirectoriesForState(state);
      if (after.directories.size !== stateDirs.size) continue;
      let consistent = true;
      for (const dir of stateDirs) {
        const left = before.directories.get(dir);
        const right = after.directories.get(dir);
        if (!left || !right || !this.sameDirectorySnapshot(left, right)) {
          consistent = false;
          break;
        }
      }
      if (!consistent) continue;
      return { state, watch: after };
    }
    return null;
  }

  /** Capture the directories that can affect the current occupancy snapshot. */
  async createWatch(state: OccupancyState): Promise<OccupancyWatch | null> {
    const watch = await this.snapshotDirectories(
      this.watchDirectoriesForState(state),
    );
    if (!watch) return null;
    // The files that actually make up the counted occupancy. A directory entry
    // list is not an authority for occupancy: unrelated files in the same
    // folder can come and go without changing it, and a stale entry list is
    // exactly what makes a batch move one recording too many.
    for (const entry of state.recordings.values()) {
      for (const [filePath, evaluated] of entry.files) {
        watch.files.set(filePath, {
          fingerprint: evaluated.row.fingerprint,
          sizeBytes: evaluated.row.size_bytes,
        });
      }
      // Bytes counted without a verified manifest identity (an in-progress
      // recording or an unmanaged legacy file) only have to still exist. A
      // file that is not counted at all must never be required to exist.
      const active = ['pending', 'recording', 'reconnecting'].includes(
        entry.recording.state,
      );
      if (active) {
        for (const row of entry.manifest) {
          if (row.state !== 'present' || watch.files.has(row.path)) continue;
          watch.files.set(row.path, { fingerprint: null, sizeBytes: 0 });
        }
      }
      const primary = entry.recording.filePath;
      if (
        primary &&
        !watch.files.has(primary) &&
        (active || entry.unmanagedBytes > 0)
      )
        watch.files.set(primary, { fingerprint: null, sizeBytes: 0 });
    }
    return watch;
  }

  /**
   * Re-verify every file that contributes to the counted occupancy. This is the
   * authoritative freshness check: a removed, replaced, re-linked or resized
   * file invalidates the snapshot, while unrelated files in the same directory
   * never do.
   */
  private async filesIntact(watch: OccupancyWatch): Promise<boolean> {
    const entries = [...watch.files.entries()];
    if (!entries.length) return true;
    let cursor = 0;
    let broken = false;
    const worker = async (): Promise<void> => {
      while (!broken) {
        const index = cursor;
        cursor += 1;
        if (index >= entries.length) return;
        const [file, baseline] = entries[index]!;
        let info = await lstat(file, { bigint: true }).catch(() => null);
        if (!info) {
          // A transient descriptor or permission error must not be mistaken for
          // a missing file, but an unverified file can never be trusted either.
          const error = await lstat(file, { bigint: true }).then(
            () => null,
            (reason: NodeJS.ErrnoException) => reason.code ?? 'UNKNOWN',
          );
          if (error === 'ENOENT') {
            broken = true;
            return;
          }
          info = await lstat(file, { bigint: true }).catch(() => null);
          if (!info) {
            broken = true;
            return;
          }
        }
        if (!info.isFile() || info.isSymbolicLink()) {
          broken = true;
          return;
        }
        if (!baseline.fingerprint) continue;
        if (
          info.nlink !== 1n ||
          info.size !== BigInt(baseline.sizeBytes) ||
          !matchesFingerprint(info, baseline.fingerprint)
        ) {
          broken = true;
          return;
        }
      }
    };
    const workers = Math.min(FILE_CHECK_CONCURRENCY, entries.length);
    await Promise.all(Array.from({ length: workers }, () => worker()));
    return !broken;
  }

  /**
   * Freshness check called before each quota decision.
   *
   * A directory signature alone is not a safety boundary: coarse mtime
   * granularity (exFAT and other external formats) and same-tick changes can
   * hide an external removal, and a stale baseline is what makes a batch move
   * one recording too many. The signature is therefore only a cheap early
   * reject; the authoritative check re-verifies the identity of every file that
   * makes up the counted occupancy, plus the manifest/recording digest for
   * changes that never touch a watched directory.
   */
  async watchFresh(watch: OccupancyWatch): Promise<boolean> {
    if (this.repo.stateDigest() !== watch.stateDigest) return false;
    const entries = [...watch.directories.entries()];
    let cursor = 0;
    let stale = false;
    const worker = async (): Promise<void> => {
      while (!stale) {
        const index = cursor;
        cursor += 1;
        if (index >= entries.length) return;
        const [dir, snapshot] = entries[index]!;
        try {
          if ((await this.directorySignature(dir)) !== snapshot.signature) {
            stale = true;
            return;
          }
        } catch {
          stale = true;
          return;
        }
      }
    };
    if (entries.length) {
      const workers = Math.min(DIRECTORY_CHECK_CONCURRENCY, entries.length);
      await Promise.all(Array.from({ length: workers }, () => worker()));
    }
    if (stale) return false;
    return this.filesIntact(watch);
  }

  /**
   * Fold a successful move of our own into the baselines. The files we moved
   * must be gone and every remaining occupancy file must still be the exact
   * file the snapshot counted; anything else (an external deletion, a
   * re-created file with the same name, a replaced file) is reported as
   * inconsistent so the caller re-scans instead of trusting a patched
   * baseline. Directory baselines are only refreshed for the fast reject and
   * are never used to decide occupancy.
   */
  async applyWatchMoves(
    watch: OccupancyWatch,
    movedPaths: string[],
  ): Promise<boolean> {
    const byDir = new Map<string, Set<string>>();
    for (const file of movedPaths) {
      if (!watch.files.delete(file)) return false;
      const dir = path.dirname(file);
      const names = byDir.get(dir) ?? new Set<string>();
      names.add(path.basename(file));
      byDir.set(dir, names);
    }
    for (const file of movedPaths) {
      const stillThere = await lstat(file).then(
        () => true,
        (error) => (error as NodeJS.ErrnoException).code !== 'ENOENT',
      );
      if (stillThere) return false;
    }
    for (const [dir, movedNames] of byDir) {
      const snapshot = watch.directories.get(dir);
      if (!snapshot || snapshot.signature === 'missing') return false;
      for (const name of movedNames) snapshot.entries.delete(name);
      const signature = await this.directorySignature(dir).catch(() => null);
      if (!signature || signature === 'missing') return false;
      snapshot.signature = signature;
    }
    if (!(await this.filesIntact(watch))) return false;
    // Our own manifest writes are part of the new baseline; any other writer
    // is caught by the next freshness check.
    watch.stateDigest = this.repo.stateDigest();
    return true;
  }
}

export type ManifestFileCheck =
  | { status: 'present' }
  | { status: 'missing' }
  | { status: 'problem'; reason: string };

interface DirectorySnapshot {
  signature: string;
  entries: Set<string>;
}

export interface OccupancyWatch {
  directories: Map<string, DirectorySnapshot>;
  /** Every file that makes up the counted occupancy, with its trusted identity. */
  files: Map<string, { fingerprint: string | null; sizeBytes: number }>;
  /** Manifest/recording digest captured with the baselines. */
  stateDigest: string;
}
