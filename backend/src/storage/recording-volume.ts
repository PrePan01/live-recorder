import { execFile } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { win32 } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
export type Volume = { state: 'online'; id?: string } | { state: 'offline' | 'unknown' };

export function volumeRoot(file: string, platform: NodeJS.Platform = process.platform): string | undefined {
  if (platform === 'darwin') return file.match(/^\/Volumes\/[^/]+(?=\/)/)?.[0];
  if (platform === 'win32' && /^[a-z]:[\\/]/i.test(file)) {
    const drive = file.slice(0, 2).toUpperCase();
    if (drive !== process.env.SystemDrive?.toUpperCase()) return drive + '\\';
  }
  return undefined;
}

// Device numbers and drive letters can be reused after ejection. Only persist
// a filesystem UUID / Windows volume GUID, never a transient device number.
export async function inspectVolume(root: string): Promise<Volume> {
  try {
    const info = await stat(root);
    if (!info.isDirectory()) return { state: 'unknown' };
    if (process.platform === 'darwin' && info.dev === (await stat('/Volumes')).dev) {
      // A stale mount directory may remain on the system disk.
      return { state: 'offline' };
    }
  } catch (error) {
    return { state: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'offline' : 'unknown' };
  }
  try {
    const options = { timeout: 1500, windowsHide: true };
    const windows = process.platform === 'win32';
    const { stdout } = windows
      ? await run(
          win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'mountvol.exe'),
          [root, '/L'],
          options,
        )
      : await run('/usr/sbin/diskutil', ['info', '-plist', root], options);
    const id = windows
      ? stdout.match(/Volume\{([\da-f-]+)\}/i)?.[1]
      : stdout.match(/<key>VolumeUUID<\/key>\s*<string>([\da-f-]+)<\/string>/i)?.[1];
    if (id) return { state: 'online', id: id.toLowerCase() };
  } catch {
    /* Some network and virtual volumes have no local UUID. */
  }
  return { state: 'online' };
}

// Resolve a previously observed UUID, never a label or the next free drive.
export async function locateVolume(id: string): Promise<string | undefined> {
  if (!/^[a-f0-9-]{8,64}$/i.test(id)) return;
  const options = { timeout: 1500, windowsHide: true };
  if (process.platform === 'win32') {
    const { stdout } = await run(
      win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'mountvol.exe'),
      [],
      options,
    );
    const paths: string[] = [];
    let match = false;
    for (const line of stdout.split(/\r?\n/)) {
      const guid = line.match(/Volume\{([\da-f-]+)\}/i);
      if (guid) match = guid[1]?.toLowerCase() === id;
      else if (match && /^[a-z]:\\$/i.test(line.trim())) paths.push(line.trim().toUpperCase());
    }
    return paths.length === 1 ? paths[0] : undefined;
  }
  if (process.platform === 'darwin') {
    const { stdout } = await run('/usr/sbin/diskutil', ['info', '-plist', id], options);
    const mount = stdout.match(/<key>MountPoint<\/key>\s*<string>(\/Volumes\/[^/<]+)<\/string>/)?.[1];
    return mount?.replaceAll('&amp;', '&');
  }
}

export class VolumeCache {
  private cache = new Map<string, { until: number; value: Promise<Volume> }>();
  private locations = new Map<string, { until: number; value: Promise<string | undefined> }>();
  constructor(private inspect = inspectVolume) {}
  read(root: string) {
    const entry = this.cache.get(root);
    if (entry && entry.until > Date.now()) return entry.value;
    const value = this.inspect(root).catch(() => ({ state: 'unknown' as const }));
    this.cache.set(root, { until: Date.now() + 2000, value });
    return value;
  }
  locate(id: string) {
    const entry = this.locations.get(id);
    if (entry && entry.until > Date.now()) return entry.value;
    const value = locateVolume(id).catch(() => undefined);
    this.locations.set(id, { until: Date.now() + 2000, value });
    return value;
  }
  clear() {
    this.cache.clear();
    this.locations.clear();
  }
}
