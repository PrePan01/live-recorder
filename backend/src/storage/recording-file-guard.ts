import { lstat, readdir, stat } from 'node:fs/promises';
import type { BigIntStats } from 'node:fs';
import path from 'node:path';
import {
  recordingSpoolDirectory,
  recordingSpoolKey,
} from '../recorder/buffered-writer.js';
import type { Services } from '../core/services.js';
import type { Recording } from '../types/index.js';
import { AppError } from '../types/error.js';
import type { TrashMoveRequest } from './native-trash.js';
import { matchesFingerprint } from './recording-files.js';
import { inspectVolume, volumeRoot } from './recording-volume.js';
import type { DB } from '../db/connection.js';
import type { BatchPreviewFile, ManifestRow } from './cleanup/storage-cleanup-types.js';

export interface RecordingSafetyContext {
  protectedIds: Set<string>;
  pipelineBusyIds: Set<string>;
  uploadBusyIds: Set<string>;
  clipBusyIds: Set<string>;
  exportBusyIds: Set<string>;
  trashIds: Set<string>;
  quarantined: Map<string, string>;
}

export function assertIdle(row: Recording) {
  if (row.state === 'recording' || row.state === 'reconnecting' || row.state === 'pending')
    throw new AppError('RECORDING_NOT_AVAILABLE', '录制进行中，请先停止录制再删除', { recordingId: row.id });
  if (
    row.state === 'processing' ||
    row.highlightExportPending ||
    ['queued', 'running'].includes(row.pipelineStatus ?? '')
  )
    throw new AppError('RECORDING_NOT_AVAILABLE', '录像正在处理，请稍后重试');
}

async function exists(file: string): Promise<boolean> {
  return lstat(file).then(
    () => true,
    (error) => {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      return false;
    },
  );
}

/**
 * Snapshot the recorded spool root entries once so a bulk plan can check
 * thousands of recordings without one lstat per file. Returns undefined when
 * the root cannot be listed so callers fall back to direct probes.
 */
export async function readSpoolEntries(
  root: string,
): Promise<Set<string> | undefined> {
  try {
    return new Set(await readdir(root));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return new Set();
    return undefined;
  }
}

export async function assertSettled(
  services: Services,
  row: Recording,
  extraFiles: Array<string | null | undefined> = [],
  spoolEntries?: ReadonlySet<string>,
) {
  assertIdle(row);
  const files = new Set<string>();
  if (row.filePath) files.add(row.filePath);
  for (const file of extraFiles) if (file) files.add(file);
  // Spool and sidecar probes are independent; probe them concurrently so a
  // large cleanup plan is not serialized on filesystem latency per recording.
  const spoolPresent = (file: string): Promise<boolean> | boolean =>
    spoolEntries
      ? spoolEntries.has(recordingSpoolKey(file))
      : exists(recordingSpoolDirectory(services.recordingBufferDirectory, file));
  const probes = await Promise.all(
    [...files].map((file) => spoolPresent(file)),
  );
  if (probes.some(Boolean))
    throw new AppError(
      'RECORDING_NOT_AVAILABLE',
      '录像包含尚未处理的分段或暂存文件，已保留原文件',
    );
  if (row.platform === 'youtube' && row.filePath) {
    const sidecars = await Promise.all(
      ['.youtube.json', '.youtube-publish.json'].map((suffix) =>
        exists(row.filePath! + suffix),
      ),
    );
    if (sidecars.some(Boolean))
      throw new AppError(
        'RECORDING_NOT_AVAILABLE',
        '录像包含尚未处理的分段或暂存文件，已保留原文件',
      );
  }
}

/** Shared check for history delete/rename and automatic storage cleanup. */
export async function pendingFilesProblem(
  services: Services,
  row: Recording,
  files: Array<string | null | undefined>,
  spoolEntries?: ReadonlySet<string>,
): Promise<string | null> {
  try {
    await assertSettled(services, row, files, spoolEntries);
    return null;
  } catch (error) {
    return error instanceof AppError ? error.message : '录像仍有未处理文件，已保留';
  }
}

export function recordingSafetyReason(
  recording: Recording,
  safety: RecordingSafetyContext,
): string | null {
  if (recording.state !== 'completed') return '录像尚未完成或仍在处理';
  if (!recording.endedAt) return '完成时间不明确';
  if (recording.highlightExportPending) return '精彩时刻导出尚未结束';
  if (recording.pipelineStatus === 'queued' || recording.pipelineStatus === 'running')
    return '后处理任务正在使用录像';
  if (safety.trashIds.has(recording.id)) return '录像已移入回收站或部分移入';
  const quarantined = safety.quarantined.get(recording.id);
  if (quarantined) return quarantined;
  if (safety.protectedIds.has(recording.id)) return '录像受保护';
  if (safety.pipelineBusyIds.has(recording.id)) return '后处理任务正在使用录像';
  if (safety.uploadBusyIds.has(recording.id)) return '上传任务正在使用录像';
  if (safety.clipBusyIds.has(recording.id)) return '剪辑任务正在使用录像';
  if (safety.exportBusyIds.has(recording.id)) return '导出任务正在使用录像';
  return null;
}

export function presentManifest(manifest: ManifestRow[]): ManifestRow[] {
  return manifest.filter((file) => file.state === 'present');
}

function normalizedPosixPath(value: string): boolean {
  if (value.charCodeAt(0) !== 47) return false;
  if (value === '/') return true;
  let end = value.length;
  if (value.charCodeAt(end - 1) === 47) {
    if (value.charCodeAt(end - 2) === 47) return false;
    end -= 1;
  }
  let start = 1;
  while (start <= end) {
    const slash = value.indexOf('/', start);
    const segmentEnd = slash === -1 || slash > end ? end : slash;
    const length = segmentEnd - start;
    if (length === 0) return false;
    if (length === 1 && value.charCodeAt(start) === 46) return false;
    if (
      length === 2 &&
      value.charCodeAt(start) === 46 &&
      value.charCodeAt(start + 1) === 46
    )
      return false;
    if (segmentEnd === end) break;
    start = segmentEnd + 1;
  }
  return true;
}

export function videoPathProblem(filePath: string): 'path_invalid' | null {
  if (process.platform !== 'win32') {
    if (!path.isAbsolute(filePath) || !normalizedPosixPath(filePath))
      return 'path_invalid';
    return null;
  }
  if (!path.isAbsolute(filePath) || path.normalize(filePath) !== filePath)
    return 'path_invalid';
  return null;
}

type OwnerStatement = { get: (...params: unknown[]) => unknown };
const ownerStatementsByDb = new WeakMap<DB, OwnerStatement>();

function ownerStatement(db: DB): OwnerStatement {
  let cached = ownerStatementsByDb.get(db);
  if (!cached) {
    cached = db.prepare(
      `SELECT 1 FROM recording_video_files
         WHERE path=? COLLATE NOCASE AND recording_id<>? AND state='present'
       UNION ALL
       SELECT 1 FROM recordings
         WHERE file_path=? COLLATE NOCASE AND id<>?
       LIMIT 1`,
    ) as unknown as OwnerStatement;
    ownerStatementsByDb.set(db, cached);
  }
  return cached;
}

/** Shared DB ownership check used by preview and execution verification. */
export function foreignPathOwner(
  services: Services,
  recordingId: string,
  filePath: string,
): boolean {
  // Planning checks ownership for every manifest file; reusing prepared
  // statements avoids reparsing both queries tens of thousands of times.
  return Boolean(
    ownerStatement(services.db).get(filePath, recordingId, filePath, recordingId),
  );
}

export interface PathOwnerIndex {
  manifest: Map<string, string>;
  recordings: Map<string, string>;
}

/** SQLite NOCASE folds ASCII letters only; mirror that exactly. */
function asciiLower(value: string): string {
  return /[A-Z]/.test(value)
    ? value.replace(/[A-Z]/g, (char) =>
        String.fromCharCode(char.charCodeAt(0) + 32),
      )
    : value;
}

function addOwner(index: Map<string, string>, key: string, ownerId: string): void {
  const existing = index.get(key);
  if (existing === undefined) index.set(key, ownerId);
  else if (existing !== ownerId) index.set(key, '');
}

/**
 * In-memory equivalent of foreignPathOwner for a whole planning snapshot,
 * avoiding per-file SQL lookups across large manifests.
 */
export function buildPathOwnerIndex(
  recordings: Iterable<Recording>,
  manifests: Iterable<ManifestRow>,
): PathOwnerIndex {
  const index: PathOwnerIndex = {
    manifest: new Map(),
    recordings: new Map(),
  };
  for (const recording of recordings) {
    if (recording.filePath)
      addOwner(index.recordings, asciiLower(recording.filePath), recording.id);
  }
  for (const manifest of manifests) {
    if (manifest.state === 'present')
      addOwner(index.manifest, asciiLower(manifest.path), manifest.recording_id);
  }
  return index;
}

function indexedOwnerConflict(
  owners: PathOwnerIndex,
  recordingId: string,
  filePath: string,
): boolean {
  const key = asciiLower(filePath);
  const manifestOwner = owners.manifest.get(key);
  if (manifestOwner !== undefined && manifestOwner !== recordingId) return true;
  const recordingOwner = owners.recordings.get(key);
  return recordingOwner !== undefined && recordingOwner !== recordingId;
}

/** Path ownership, fingerprint completeness and volume binding checks. */
export function manifestStructureProblem(
  services: Services,
  recording: Recording,
  manifest: ManifestRow[],
  pathOwners?: PathOwnerIndex,
): string | null {
  if (recording.filePath) {
    if (services.recordingFiles.isActive(recording.id, recording.filePath))
      return '录制或导出正在使用录像';
    if (services.recordingFiles.occupied(recording.id, recording.filePath, false))
      return '文件由其他录像占用';
  }
  const present = presentManifest(manifest);
  if (!present.length) return '没有可信归属的视频文件';
  if (present.some((file) => !file.fingerprint)) return '视频文件身份信息不完整';
  for (const file of present) {
    if (videoPathProblem(file.path)) return '视频文件路径不合法';
    if ((volumeRoot(file.path) ?? '') !== (file.volume_root ?? ''))
      return '视频文件所在卷已变化，已保留';
    const foreign = pathOwners
      ? indexedOwnerConflict(pathOwners, recording.id, file.path)
      : foreignPathOwner(services, recording.id, file.path);
    if (foreign) return '视频文件同时归属其他录像';
  }
  return null;
}

export function fileIdentityProblem(
  file: ManifestRow,
  info: BigIntStats | null,
): string | null {
  if (
    !info ||
    !info.isFile() ||
    info.isSymbolicLink() ||
    info.nlink !== 1n ||
    !file.fingerprint ||
    !matchesFingerprint(info, file.fingerprint) ||
    info.size !== BigInt(file.size_bytes)
  )
    return '视频文件身份或位置已变化，已保留';
  return null;
}

/**
 * The directory that holds the file must still be a real directory on the same
 * device. A parent replaced by a symlink (or re-mounted elsewhere) would let a
 * different file answer to the recorded path.
 */
export async function parentIdentityProblem(
  file: string,
  info: BigIntStats,
): Promise<string | null> {
  const dir = path.dirname(file);
  let parent: BigIntStats;
  try {
    parent = await lstat(dir, { bigint: true });
  } catch {
    return '无法确认视频文件所在目录，已保留';
  }
  if (parent.isSymbolicLink() || !parent.isDirectory())
    return '视频文件所在目录已变化，已保留';
  if (parent.dev !== info.dev) return '视频文件所在目录已变化，已保留';
  return null;
}

/** The volume root must still be the device the file lives on. */
export async function volumeDeviceProblem(
  root: string,
  info: BigIntStats,
): Promise<string | null> {
  const rootInfo = await stat(root, { bigint: true }).catch(() => null);
  if (!rootInfo || !rootInfo.isDirectory() || rootInfo.dev !== info.dev)
    return '视频文件所在存储设备已变化，已保留';
  return null;
}

export type ExecutionVerification =
  | { ok: true; movable: Array<{ file: ManifestRow; request: TrashMoveRequest }> }
  | { ok: false; reason: string; fatal?: boolean; failed?: boolean; refresh?: boolean };

/** Fresh verification immediately before moving, inside the recording lock. */
export async function verifyExecutionFiles(
  services: Services,
  current: Recording,
  manifest: ManifestRow[],
  previewFiles: BatchPreviewFile[],
  markMissing: (filePath: string) => void,
): Promise<ExecutionVerification> {
  const present = presentManifest(manifest);
  if (
    present.length !== previewFiles.length ||
    present.some((file) => !previewFiles.some((preview) => preview.path === file.path))
  )
    return {
      ok: false,
      reason: '录像的视频文件与预告时不一致，已保留并重新核对',
    };
  const movable: Array<{ file: ManifestRow; request: TrashMoveRequest }> = [];
  for (const preview of previewFiles) {
    const file = present.find((row) => row.path === preview.path);
    if (!file || !file.fingerprint) {
      return { ok: false, reason: '视频文件归属清单不完整，已保留' };
    }
    if (
      preview.fingerprint !== file.fingerprint ||
      preview.sizeBytes !== file.size_bytes ||
      (preview.volumeRoot !== undefined &&
        preview.volumeRoot !== (file.volume_root ?? '')) ||
      (preview.volumeId !== undefined &&
        preview.volumeId !== (file.volume_id ?? null))
    )
      return {
        ok: false,
        reason: '录像的视频文件与预告时不一致，已保留并重新核对',
      };
    if (videoPathProblem(file.path))
      return { ok: false, reason: '视频文件路径不合法，已保留' };
    if (
      services.recordingFiles.occupied(current.id, file.path, false) ||
      foreignPathOwner(services, current.id, file.path)
    )
      return { ok: false, reason: '视频文件同时归属其他录像，已保留' };
    const root = volumeRoot(file.path) ?? '';
    if (root !== (file.volume_root ?? ''))
      return { ok: false, reason: '视频文件所在卷已变化，已保留' };
    if (root) {
      // A removable volume can be swapped or re-mounted under the same path.
      // Without a recorded UUID there is nothing that proves this is still the
      // disk the manifest was built on, so the file is kept.
      if (!file.volume_id)
        return { ok: false, reason: '视频文件缺少可信存储设备身份，已保留' };
      const volume = await inspectVolume(root);
      if (
        volume.state !== 'online' ||
        !volume.id ||
        volume.id !== file.volume_id
      )
        return {
          ok: false,
          reason: '视频文件所在存储设备不可用，已停止本轮',
          fatal: true,
          failed: true,
        };
    }
    let info: BigIntStats;
    try {
      info = await lstat(file.path, { bigint: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        // A group is all-or-nothing. A file that disappeared means the
        // occupancy this move was justified by is no longer true, so the
        // remaining files must stay and the caller re-plans from real
        // occupancy instead of moving a shrunken list.
        markMissing(file.path);
        return {
          ok: false,
          reason: '同组视频文件已不在原位置，整组保留并重新核对占用',
          refresh: true,
        };
      }
      // An access error or an offline device is never a missing file.
      return {
        ok: false,
        reason: '无法访问视频文件，已保留',
        fatal: true,
        failed: true,
      };
    }
    const identity = fileIdentityProblem(file, info);
    if (identity) return { ok: false, reason: identity };
    const parentProblem = await parentIdentityProblem(file.path, info);
    if (parentProblem) return { ok: false, reason: parentProblem };
    if (root) {
      const deviceProblem = await volumeDeviceProblem(root, info);
      if (deviceProblem)
        return { ok: false, reason: deviceProblem, fatal: true, failed: true };
    }
    movable.push({
      file,
      request: { path: file.path, fingerprint: file.fingerprint },
    });
  }
  if (!movable.length)
    return {
      ok: false,
      reason: '视频文件已不在原位置，已记录为缺失',
      refresh: true,
    };
  return { ok: true, movable };
}
