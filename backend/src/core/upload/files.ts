import { existsSync, lstatSync, linkSync, mkdtempSync, renameSync, rmdirSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import type { Services } from '../services.js';
import type { OpenListConfig } from '../../types/index.js';
import { identity } from './transfer.js';
import { hasPendingRecordingBuffer } from '../../recorder/buffered-writer.js';

// Only unlink a rechecked file inside a private directory. If the public path
// was swapped during rename, restore without overwriting a newer occupant.
export async function removeOwnedSource(file: string, expected: string, owns: () => boolean) {
  const before = lstatSync(file, { bigint: true });
  const changed = new Error('文件或归属已变化，已保留本地文件');
  if (!expected || !before.isFile() || identity(file) !== expected || !owns()) throw changed;
  const dir = mkdtempSync(path.join(path.dirname(file), '.lr-clean-'));
  const isolated = path.join(dir, 'source');
  try {
    renameSync(file, isolated);
    try {
      // Rename changes ctime. Check rename-stable fields and ownership again.
      const after = lstatSync(isolated, { bigint: true });
      if (
        !after.isFile() ||
        after.dev !== before.dev ||
        after.ino !== before.ino ||
        after.birthtimeNs !== before.birthtimeNs ||
        after.size !== before.size ||
        after.mtimeNs !== before.mtimeNs ||
        !owns()
      )
        throw changed;
      unlinkSync(isolated);
    } catch (error) {
      try {
        linkSync(isolated, file);
        unlinkSync(isolated);
      } catch {
        throw new Error('无法安全恢复原路径，文件已保留在 ' + isolated);
      }
      throw error;
    }
  } finally {
    // Never recursively remove the isolation directory.
    try {
      rmdirSync(dir);
    } catch {
      /* A preserved file may remain. */
    }
  }
}

/** 清理最终上传文件及后处理记录的初始源文件；封面、切片和归档副本不在候选范围内。 */
export async function cleanupUploadedSources(
  services: Services,
  warn: (input: Parameters<Services['alerts']['create']>[0]) => void,
  recordingId: string,
  uploadedPath: string,
  originals: Record<string, string>,
): Promise<void> {
  const candidates = Object.keys(originals);
  const failures: Array<{ path: string; message: string }> = [];
  let uploadedRemoved = false;
  for (const filePath of candidates) {
    try {
      await removeOwnedSource(filePath, originals[filePath]!, () => {
        if (
          services.recordings.get(recordingId)?.filePath !== uploadedPath ||
          services.recordings.hasOtherOwner(recordingId, filePath) ||
          hasPendingRecordingBuffer(services.recordingBufferDirectory, filePath)
        )
          return false;
        if (filePath === uploadedPath) return true;
        const artifact = services.pipeline.repo
          .runForRecording(recordingId)
          ?.artifacts.find((a) => a.step === 'sidecar' && a.status === 'ok');
        return (
          artifact?.path === filePath &&
          services.pipeline.repo.sourceIdentity(artifact.id) === originals[filePath]
        );
      });
      if (filePath === uploadedPath) uploadedRemoved = true;
    } catch (err) {
      // 文件已由用户清理时，目标状态已经满足；不把它当作上传或清理失败。
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        if (filePath === uploadedPath) uploadedRemoved = true;
        continue;
      }
      failures.push({
        path: filePath,
        message: err instanceof Error ? err.message : '未知错误',
      });
    }
  }

  if (uploadedRemoved) {
    const recording = services.recordings.get(recordingId);
    // 不覆盖用户在上传期间自行重命名/替换过的路径。
    if (recording?.filePath === uploadedPath && !existsSync(uploadedPath)) {
      const updated = services.recordings.update(recordingId, {
        filePath: null,
      });
      services.events.emit({ type: 'recording:updated', data: updated });
    }
  }
  if (failures.length > 0) {
    warn({
      level: 'warning',
      source: 'upload',
      message: `OpenList 上传成功，但本地文件清理失败（${recordingId}）：${failures.map((failure) => `${failure.path}：${failure.message}`).join('；')}`,
      occurredAt: services.clock.iso(),
    });
  }
}

/** Legacy records may predate the current directory template. Never send
 * credentials to a different origin or outside the configured DAV mount. */
export function canReadLegacyPath(base: string, remote: string | null): remote is string {
  if (!remote) return false;
  try {
    const target = new URL(remote);
    const mount = new URL(base);
    return (
      target.origin === mount.origin &&
      ['http:', 'https:'].includes(target.protocol) &&
      !target.username &&
      !target.password &&
      !target.search &&
      !target.hash &&
      target.pathname.startsWith(mount.pathname.replace(/\/+$/, '') + '/')
    );
  } catch {
    return false;
  }
}

export function resolveRemotePath(
  config: OpenListConfig,
  localPath: string,
  rec: {
    roomId: string;
    roomName: string;
    platform: string;
    startedAt?: string;
  },
): string {
  // 日期取录制 startedAt 的【本地日期】（YYYY-MM-DD），与命名规则 {date} 一致（PrePan：凌晨录制跨 UTC 日期）。
  const dt = new Date(rec.startedAt ?? path.basename(localPath));
  const date = Number.isNaN(dt.getTime())
    ? (rec.startedAt ?? path.basename(localPath)).slice(0, 10)
    : `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
  const dir = (config.directoryTemplate ?? '{room}/{date}')
    .replaceAll('{room}', (rec.roomName || rec.roomId).replace(/[\\/:*?"<>|]/g, '_'))
    .replaceAll('{date}', date)
    .replaceAll('{platform}', rec.platform)
    .replaceAll('{roomId}', rec.roomId);
  // 仅去除 serverUrl 尾部斜杠后直接拼接；不做全局 /\/+/ 折叠（会把 http:// 压成 http:/）。
  const suffix = (dir + '/' + path.basename(localPath))
    .replaceAll('%', '%25')
    .replaceAll('#', '%23')
    .replaceAll('?', '%3F');
  return `${config.serverUrl.replace(/\/+$/, '')}/${suffix}`;
}
