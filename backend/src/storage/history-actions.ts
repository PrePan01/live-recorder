import type { Services } from '../core/services.js';
import type { Recording } from '../types/index.js';
import { removeMarkerSidecar, moveMarkerSidecar } from './recording-markers.js';
import { removeSeekIndexSidecar, moveSeekIndexSidecar } from './seek-index.js';
import { assertIdle, assertSettled } from './recording-file-guard.js';

export { assertIdle } from './recording-file-guard.js';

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
    files.syncManifestPath(row.id, from, to);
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
      await assertSettled(services, row, filePath ? [filePath] : []);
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
