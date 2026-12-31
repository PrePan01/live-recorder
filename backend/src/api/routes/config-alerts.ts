import type { Services } from '../../core/services.js';
import type { Alert } from '../../types/alert.js';
import { legacyIdentity } from '../../core/backup-identity.js';
import { AppError } from '../../types/error.js';

export function restoreAlerts(services: Services, alerts: Partial<Alert>[] | undefined, roomIds: Map<string, string>) {
  if (!Array.isArray(alerts)) return 0;
  const insert = services.db.prepare(`INSERT INTO alerts
    (id, level, source, message, occurred_at, resolved, room_id, error_code, retryable, read)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`);
  const legacy = legacyIdentity('alr');
  let count = 0;
  for (const item of alerts) {
    if (typeof item?.message !== 'string') continue;
    const roomId = roomIds.get(item.roomId ?? '') ?? null;
    const id = item.id ?? legacy(roomId, item.source, item.message, item.level, item.occurredAt);
    const existing = services.alerts.get(id);
    if (existing && (existing.roomId !== roomId || existing.source !== (item.source ?? 'import'))) {
      throw new AppError('CONFIG_INVALID', '告警 ID 与本机记录冲突，未应用更改');
    }
    count += insert.run(
      id,
      item.level === 'warning' || item.level === 'error' ? item.level : 'info',
      typeof item.source === 'string' ? item.source : 'import', item.message,
      typeof item.occurredAt === 'string' ? item.occurredAt : services.clock.iso(),
      Number(item.resolved === true), roomId,
      typeof item.errorCode === 'string' ? item.errorCode : null,
      typeof item.retryable === 'boolean' ? Number(item.retryable) : null, Number(item.read === true),
    ).changes;
  }
  return count;
}
