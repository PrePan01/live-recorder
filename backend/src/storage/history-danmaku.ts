import type { RecordingFiles } from './recording-files.js';
import { volumeRoot } from './recording-volume.js';
import { DanmakuStore } from '../danmaku/store.js';

// Metadata only. Browsing history must never migrate or create a sidecar.
export async function historyDanmaku(
  files: RecordingFiles,
  rows: Array<{ id: string; filePath: string | null }>,
) {
  const present = new Map<string, boolean>();
  const groups = new Map<string, typeof rows>();
  for (const row of rows) {
    if (!row.filePath) {
      present.set(row.id, false);
      continue;
    }
    const root = volumeRoot(row.filePath) ?? '';
    const group = groups.get(root) ?? [];
    group.push(row);
    groups.set(root, group);
  }
  const generation = files.generation;
  const probes: Promise<unknown>[] = [];
  for (const [root, group] of groups) {
    const run = async (expired: () => boolean) => {
      const disk = root ? await files.volumes.read(root) : undefined;
      if (disk && disk.state !== 'online') return;
      while (!expired() && group.length && generation === files.generation) {
        const row = group.pop()!;
        if (disk && !files.matchesVolume(row.id, root, disk.id)) continue;
        const found = await DanmakuStore.hasSavedRows(row.filePath!);
        if (!expired()) present.set(row.id, found);
      }
    };
    probes.push(files.io.run(root, run, undefined, 900));
    if (!root && group.length > 1) probes.push(files.io.run(root, run, undefined, 900));
  }
  await Promise.all(probes);
  if (generation !== files.generation) present.clear();
  return present;
}
