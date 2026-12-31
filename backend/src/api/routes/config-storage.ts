import type { Services } from '../../core/services.js';
import { StorageCleanupRepo } from '../../storage/cleanup/storage-cleanup.repo.js';
import { AppError } from '../../types/error.js';

export interface StorageBackup {
  enabled: boolean;
  paused: boolean;
  globalLimit: number;
  roomLimits: Record<string, number>;
  protectedIds?: string[];
}

export function exportStorage(services: Services, full: boolean): StorageBackup {
  const repo = new StorageCleanupRepo(services.db);
  const limits = services.db.prepare("SELECT substr(scope,6) id, limit_bytes bytes FROM storage_limits WHERE scope LIKE 'room:%'").all() as { id: string; bytes: number }[];
  const storage: StorageBackup = {
    ...repo.cleanupState(),
    globalLimit: repo.limit('global'),
    roomLimits: Object.fromEntries(limits.map(row => [row.id, row.bytes])),
  };
  if (full) {
    storage.protectedIds = services.db.prepare('SELECT recording_id FROM storage_protected').pluck().all() as string[];
  }
  return storage;
}

// 只合并保护标记和未配置的额度，不覆盖本机上限，不激活自动清理或搬运任务。
export function restoreStorage(services: Services, storage: StorageBackup | undefined, roomIds: Map<string, string>, verifiedIds: Set<string>) {
  if (!storage) return;
  if (!storage.roomLimits || typeof storage.roomLimits !== 'object' || Array.isArray(storage.roomLimits)) {
    throw new AppError('CONFIG_INVALID', '存储上限格式错误');
  }
  const repo = new StorageCleanupRepo(services.db);
  const now = services.clock.iso();
  if (Array.isArray(storage.protectedIds)) {
    for (const id of storage.protectedIds) {
      if (verifiedIds.has(id)) repo.insertProtected(id, now);
    }
  }
  if (repo.cleanupState().enabled) return 'preserved';
  let preserved = false;
  function apply(scope: string, bytes: number) {
    if (!Number.isSafeInteger(bytes) || bytes < 0) throw new AppError('CONFIG_INVALID', '存储上限格式错误');
    if (!bytes) return;
    const current = repo.limit(scope);
    if (!current) repo.saveLimit(scope, bytes, now);
    else if (current !== bytes) preserved = true;
  }
  apply('global', storage.globalLimit);
  for (const [source, bytes] of Object.entries(storage.roomLimits)) {
    const roomId = roomIds.get(source);
    if (roomId) apply('room:' + roomId, bytes);
  }
  if (preserved) return 'preserved';
  return storage.enabled ? 'disabled' : undefined;
}
