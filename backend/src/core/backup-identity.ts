import { createHash } from 'node:crypto';

// 早期或第三方备份可能没有行 ID。按内容和出现次数保留同一毫秒的多条观测。
export function legacyIdentity(prefix: string) {
  const counts = new Map<string, number>();
  return (...fields: unknown[]) => {
    const digest = createHash('sha256').update(JSON.stringify(fields)).digest('hex');
    const occurrence = counts.get(digest) ?? 0;
    counts.set(digest, occurrence + 1);
    return prefix + '_legacy_' + digest + '_' + occurrence;
  };
}
