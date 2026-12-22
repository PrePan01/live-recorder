import { lstat } from 'node:fs/promises';
import { recordingSpoolDirectory } from '../recorder/buffered-writer.js';
import type { Services } from '../core/services.js';
import type { Recording } from '../types/index.js';
import { AppError } from '../types/error.js';
import { removeMarkerSidecar, moveMarkerSidecar } from './recording-markers.js';
import { removeSeekIndexSidecar, moveSeekIndexSidecar } from './seek-index.js';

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

async function assertSettled(services: Services, row: Recording) {
  assertIdle(row);
  if (!row.filePath) return;
  const pending = [recordingSpoolDirectory(services.recordingBufferDirectory, row.filePath)];
  if (row.platform === 'youtube')
    pending.push(row.filePath + '.youtube.json', row.filePath + '.youtube-publish.json');
  for (const file of pending) {
    if (
      await lstat(file).catch((error) => {
        if (error.code !== 'ENOENT') throw error;
        return null;
      })
    )
      throw new AppError('RECORDING_NOT_AVAILABLE', '录像包含尚未处理的分段或暂存文件，已保留原文件');
  }
}

export async function renameHistoryFile(services: Services, row: Recording, to: string, title: string) {
  const from = row.filePath;
  const files = services.recordingFiles;
  await files.exclusive(row, false, async () => {
    const generation = files.generation;
    await assertSettled(services, row);
    if (!from || from === to || !(await files.mutate(row, false, to))) {
      services.recordings.update(row.id, { streamTitle: title });
      return;
    }
    services.recordings.update(row.id, { filePath: to, streamTitle: title });
    if (!(await files.canCleanSidecars(row, generation))) return;
    await services.danmaku.moveSidecar(row.id, from, to);
    await moveMarkerSidecar(from, to);
    await moveSeekIndexSidecar(from, to);
  });
}

export async function deleteHistoryFile(services: Services, row: Recording, recordOnly = false) {
  const files = services.recordingFiles;
  const { id, filePath } = row;
  assertIdle(row);
  await files.exclusive(row, false, async () => {
    if (!recordOnly) {
      await assertSettled(services, row);
      const generation = files.generation;
      const removed = await files.mutate(row, false);
      if (removed && filePath) {
        files.assertOwner(row, false);
        await services.danmaku.stopForRecording(id);
        if (await files.canCleanSidecars(row, generation)) {
          await services.danmaku.removeSidecar(filePath);
          await removeMarkerSidecar(filePath);
          await removeSeekIndexSidecar(filePath);
        }
      }
    }
    files.assertOwner(row, false);
    await services.clipQueueManager.removeByRecording(id);
    files.assertOwner(row, false);
    services.pipeline.cancel(id, '录制已删除');
    const upload = services.uploader.uploadRepo.jobForRecording(id);
    if (upload) services.uploader.cancel(upload.id);
    services.manager.cancelClipExport(id);
    services.recordingMarkers.removeForRecording(id);
    services.recordings.remove(id);
    services.events.emit({ type: 'recording:deleted', data: { id } });
  });
}
