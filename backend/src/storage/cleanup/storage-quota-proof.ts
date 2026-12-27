import type { OccupancyState, OccupancyWatch } from './storage-occupancy.js';
import type { ManifestRow } from './storage-cleanup-types.js';
import { fileIdentityProblem } from '../recording-file-guard.js';

/**
 * A lower bound suffices to authorize a move. Never infer a lower bound
 * from a missing, inaccessible, unmanaged or stale file. The actual group
 * and just enough additional files must be verified at dispatch time.
 */
export class StorageQuotaProof {
  private readonly global = new Map<string, ManifestRow>();
  private readonly rooms = new Map<string, Map<string, ManifestRow>>();
  private readonly owners = new Map<string, string>();

  constructor(state: OccupancyState) {
    const files: ManifestRow[] = [];
    const identities = new Set<string>();
    for (const { recording, files: evaluated } of state.recordings.values()) {
      for (const { row, info, availability } of evaluated.values()) {
        if (availability !== 'available' || !info || fileIdentityProblem(row, info)) continue;
        const key = info.dev + ':' + info.ino;
        if (identities.has(key)) continue;
        identities.add(key);
        this.owners.set(row.path, recording.roomId);
        files.push(row);
      }
    }
    for (const file of files.sort((a, b) => b.size_bytes - a.size_bytes)) {
      this.global.set(file.path, file);
      const room = this.owners.get(file.path)!;
      let entries = this.rooms.get(room);
      if (!entries) this.rooms.set(room, (entries = new Map()));
      entries.set(file.path, file);
    }
  }

  remove(paths: string[]) {
    for (const file of paths) {
      this.global.delete(file);
      this.rooms.get(this.owners.get(file)!)?.delete(file);
    }
  }

  select(
    group: ManifestRow[],
    roomId: string | null,
    limit: number,
    revision: string,
  ): OccupancyWatch | null {
    const source = roomId === null ? this.global : this.rooms.get(roomId);
    if (!source || limit <= 0) return null;
    const files: OccupancyWatch['files'] = new Map();
    let bytes = 0;
    const add = (file: ManifestRow) => {
      if (files.has(file.path)) return;
      files.set(file.path, { fingerprint: file.fingerprint, sizeBytes: file.size_bytes });
      bytes += file.size_bytes;
    };
    for (const file of group) {
      const row = source.get(file.path);
      if (!row || row.recording_id !== file.recording_id || row.fingerprint !== file.fingerprint)
        return null;
      add(row);
    }
    for (const file of source.values()) {
      if (bytes > limit) break;
      add(file);
    }
    return bytes > limit && Number.isSafeInteger(bytes)
      ? { files, directories: new Map(), stateDigest: revision }
      : null;
  }
}
