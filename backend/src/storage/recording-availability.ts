import { access, constants, lstat, stat } from 'node:fs/promises';
import { dirname, join, relative, isAbsolute, sep } from 'node:path';
import { readYoutubeParts } from '../recorder/youtube-media.js';
import { recordingSpoolDirectory } from '../recorder/buffered-writer.js';
import { inspectVolume, volumeRoot, VolumeCache } from './recording-volume.js';
import { matchesFingerprint } from './recording-files.js';
import { HistoryIO } from './history-io.js';

export type Availability = 'available' | 'offline' | 'deleted' | 'unknown';
export interface Target {
  id: string;
  file: string | null;
  platform: string;
  volume: string | null;
  fingerprint?: string | null;
  expectedSize?: number | null;
  endedAt?: string | null;
}

const absent = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';

async function checkFile(file: string, buffer: string, target?: Target): Promise<Availability> {
  try {
    const info = await lstat(file, { bigint: true });
    if (!info.isFile() || !info.size) return 'unknown';
    const root = volumeRoot(file);
    if (target?.fingerprint && !matchesFingerprint(info, target.fingerprint)) return 'unknown';
    if (target && !target.fingerprint) {
      if (target.expectedSize && BigInt(target.expectedSize) !== info.size) return 'unknown';
      if (root && !target.volume) {
        // Unbound legacy media is readable only with corroborating metadata.
        const ended = Date.parse(target.endedAt ?? '');
        if (
          !target.expectedSize ||
          !Number.isFinite(ended) ||
          Math.abs(ended - Number(info.mtimeMs)) > 300000
        )
          return 'unknown';
      }
    }
    await access(file, constants.R_OK);
    return 'available';
  } catch (error) {
    if (!absent(error)) return 'unknown';
  }
  // A missing parent also makes the recorded path missing. Permission and
  // other I/O errors still leave availability unknown.
  const parent = dirname(file);
  try {
    if (!(await stat(parent)).isDirectory()) return 'unknown';
    await access(parent, constants.R_OK | constants.X_OK);
  } catch (error) {
    if (!absent(error)) return 'unknown';
  }
  try {
    await lstat(recordingSpoolDirectory(buffer, file));
    return 'unknown';
  } catch (error) {
    if (!absent(error)) return 'unknown';
  }
  try {
    await lstat(file);
    return 'unknown';
  } catch (error) {
    return absent(error) ? 'deleted' : 'unknown';
  }
}

async function checkMedia(
  target: Target,
  file: string,
  buffer: string,
  stopped: () => boolean,
): Promise<Availability> {
  if (target.platform === 'youtube' && file.endsWith('.mkv')) {
    const parts = await readYoutubeParts(file);
    if (parts.length) {
      let found = false;
      let incomplete = false;
      for (const part of parts) {
        if (stopped()) return 'unknown';
        const state = await checkFile(part.path, buffer);
        if (state === 'available') found = true;
        else if (state !== 'deleted') return 'unknown';
        else if (part.durationMs > 0) incomplete = true;
      }
      if (found) return incomplete ? 'unknown' : 'available';
      return (await checkFile(file, buffer)) === 'deleted' ? 'deleted' : 'unknown';
    }
  }
  return checkFile(file, buffer, target);
}

export interface Checked extends Target {
  status: Availability;
  relocated?: string;
}

export class RecordingAvailability {
  constructor(
    private buffer: string,
    private inspect = inspectVolume,
    private root = volumeRoot,
    private io = new HistoryIO(),
    private cache = new VolumeCache(inspect),
  ) {}

  async check(rows: Target[], signal?: AbortSignal): Promise<Checked[]> {
    const result: Checked[] = rows.map((row) => ({ ...row, status: 'unknown' }));
    const groups = new Map<string, Checked[]>();
    for (const item of result) {
      if (!item.file) continue;
      const root = this.root(item.file) ?? '';
      const group = groups.get(root) ?? [];
      group.push(item);
      groups.set(root, group);
    }
    const jobs: Promise<unknown>[] = [];
    const relocated = new Map<string, { item: Checked; next: string }[]>();
    for (const [root, entries] of groups) {
      const run = async (expired: () => boolean) => {
        const volume = root ? await this.cache.read(root) : undefined;
        while (!expired() && entries.length) {
          const item = entries.pop()!;
          const file = item.file!;
          try {
            if (volume) {
              if (volume.state === 'unknown' || (volume.state === 'online' && !volume.id && item.volume)) continue;
              if (volume.state !== 'online' || (item.volume && item.volume !== volume.id)) {
                item.status = 'offline';
                if (!item.volume || !item.fingerprint) continue;
                const mount = await this.cache.locate(item.volume);
                if (!mount || mount === root || expired()) continue;
                const suffix = relative(root, file);
                if (!suffix || isAbsolute(suffix) || suffix === '..' || suffix.startsWith('..' + sep))
                  continue;
                const next = join(mount, suffix);
                const group = relocated.get(mount) ?? [];
                group.push({ item, next });
                relocated.set(mount, group);
                continue;
              }
            }
            const status = await checkMedia(item, file, this.buffer, expired);
            // An online volume without an ID can establish absence at this
            // path, but cannot confirm the identity of an existing recording.
            if (!expired() && (volume?.state !== 'online' || volume.id || status === 'deleted'))
              item.status = status;
          } catch {
            /* Preserve unknown on incomplete probes. */
          }
        }
      };
      jobs.push(this.io.run(root, run, signal));
      if (!root && entries.length > 1) jobs.push(this.io.run(root, run, signal));
    }
    await Promise.all(jobs);
    // Release the old disk before queuing probes on the new mount.
    await Promise.all(
      Array.from(relocated, ([mount, group]) =>
        this.io.run(
          mount,
          async (expired) => {
            const disk = await this.cache.read(mount);
            if (disk.state !== 'online') return;
            for (const { item, next } of group) {
              if (expired()) break;
              if (disk.id !== item.volume) continue;
              const status = await checkFile(next, this.buffer, item);
              if (!expired() && status === 'available') item.relocated = next;
            }
          },
          signal,
        ),
      ),
    );
    return result;
  }
}
