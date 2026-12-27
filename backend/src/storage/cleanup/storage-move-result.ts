import path from 'node:path';
import type { Recording } from '../../types/index.js';
import type { TrashMoveResult } from '../native-trash.js';
import type { ExecutorHost } from './storage-cleanup-executor.js';
import type { BatchItemRow, ManifestRow } from './storage-cleanup-types.js';

export const UNCERTAIN_REASON =
  '回收站移动结果不确定，已停止本轮清理并暂停自动清理，录像进入待核对';

const partialReason = '录像仅部分移入回收站，已停止本轮清理并暂停自动清理，剩余文件保留等待核对';

/** The pending journal is already committed. Leave it intact on ANY error here. */
export function commitTrashMove(
  host: ExecutorHost,
  item: BatchItemRow,
  recording: Recording,
  files: ManifestRow[],
  opIds: Map<string, string>,
  results: TrashMoveResult[],
) {
  const replies = new Map(results.map((result) => [result.path, result]));
  if (replies.size !== results.length || results.some((result) => !opIds.has(result.path)))
    throw new Error('回收站响应与请求不一致');
  const entries = files.map((file) => {
    const reply = replies.get(file.path);
    const result: TrashMoveResult =
      reply &&
      ['moved', 'failed', 'missing', 'unsupported', 'not_attempted', 'unconfirmed'].includes(
        reply.status,
      )
        ? reply
        : { path: file.path, status: 'unconfirmed', reason: '回收站结果缺失或无效' };
    return { file, result };
  });
  const moved = entries.filter((entry) => entry.result.status === 'moved');
  const movedPaths = moved.map((entry) => entry.file.path);
  const movedBytes = moved.reduce((sum, entry) => sum + entry.file.size_bytes, 0);
  const complete = moved.length === files.length;
  const partial = moved.length > 0 && !complete;
  const uncertain = entries.find(({ result }) =>
    ['missing', 'unconfirmed'].includes(result.status),
  );
  const unsupported = entries.find(
    ({ result }) =>
      result.status === 'unsupported' ||
      (result.status === 'failed' &&
        /permission|denied|权限|access|volume|disk|not supported/i.test(result.reason ?? '')),
  );
  const pause = partial || !!uncertain || !!unsupported;
  const reason = uncertain
    ? UNCERTAIN_REASON + '：' + (uncertain.result.reason ?? '')
    : unsupported
      ? (unsupported.result.reason ?? '当前磁盘不支持系统回收站')
      : partial
        ? partialReason
        : complete
          ? '视频已移入系统回收站，磁盘空间需清空回收站后释放'
          : (entries.find((entry) => entry.result.reason)?.result.reason ??
            '未能移入系统回收站，文件已保留');
  const { repo } = host;
  const now = host.iso();
  let committedRevision = '';
  repo.transaction(() => {
    for (const { file, result } of entries) {
      const status = result.status;
      if (status === 'moved') repo.markManifestTrashed(file, now);
      if (status === 'missing') repo.markManifestMissing(recording.id, file.path, now);
      repo.updateTrashOp(opIds.get(file.path)!, status, result.reason ?? null, now);
    }
    if (moved.length) {
      repo.insertRecordingTrash(
        recording.id,
        complete ? 'complete' : 'partial',
        item.hit_scope,
        movedPaths,
        now,
      );
    }
    host.recordResult({
      batchId: item.batch_id,
      recordingId: recording.id,
      roomId: recording.roomId,
      recordingTitle: recording.streamTitle || item.title || null,
      roomName: recording.roomName || item.room_name || null,
      fileNames: (moved.length ? movedPaths : files.map((file) => file.path)).map((file) =>
        path.basename(file),
      ),
      status: complete ? 'trashed' : partial ? 'partial' : 'not_moved',
      movedFiles: moved.length,
      totalFiles: files.length,
      movedBytes,
      reason: partial ? '部分视频已移入系统回收站，其余文件等待核对' : reason,
    });
    if (pause) host.setPaused(true, reason);
    committedRevision = repo.stateDigest();
  });
  return { fatal: !complete, failed: !complete, reason, movedPaths, movedBytes, committedRevision };
}
