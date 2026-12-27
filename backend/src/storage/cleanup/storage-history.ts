import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import type { DB } from '../../db/connection.js';

const compress = promisify(gzip);
const RETENTION_MS = 30 * 86_400_000;
const PAGE = 64;

// Only the hot tables are compacted. Manifests, recording history, restoration
// data and abnormal operation logs remain accessible in their original tables.
const eligible = `b.updated_at < ? AND (
    (b.status='completed' AND b.reason IS NULL) OR b.status IN ('cancelled','dismissed')
  ) AND NOT EXISTS (
    SELECT 1 FROM storage_trash_ops o WHERE o.batch_id=b.id
      AND (o.status <> 'moved' OR o.error IS NOT NULL OR b.status <> 'completed')
  ) AND NOT EXISTS (
    SELECT 1 FROM storage_cleanup_results r WHERE r.batch_id=b.id
  )`;

export async function archiveStorageHistory(db: DB, now: number, idle: () => boolean) {
  if (!idle()) return;
  const cutoff = new Date(now - RETENTION_MS).toISOString();
  const batch = db
    .prepare(
      `SELECT b.id FROM storage_trash_batches b WHERE ${eligible}
    ORDER BY b.updated_at LIMIT 1`,
    )
    .get(cutoff) as { id: string } | undefined;
  if (!batch) return;
  const read = () => {
    const header = db
      .prepare(`SELECT * FROM storage_trash_batches b WHERE b.id=? AND ${eligible}`)
      .get(batch.id, cutoff);
    if (!header) return null;
    const items = db
      .prepare('SELECT * FROM storage_trash_batch_items WHERE batch_id=? ORDER BY position LIMIT ?')
      .all(batch.id, PAGE) as { recording_id: string }[];
    const operations = db
      .prepare('SELECT * FROM storage_trash_ops WHERE batch_id=? LIMIT ?')
      .all(batch.id, PAGE) as { id: string }[];
    return { header, items, operations };
  };
  const page = read();
  if (!page) return;
  const json = JSON.stringify(page);
  const payload = await compress(json);
  if (!idle()) return;
  db.transaction(() => {
    // A reset, recovery or another writer may have intervened during compression.
    if (JSON.stringify(read()) !== json) return;
    db.prepare(
      'INSERT INTO storage_batch_archive(id,batch_id,archived_at,payload) VALUES (?,?,?,?)',
    ).run(randomUUID(), batch.id, new Date(now).toISOString(), payload);
    const item = db.prepare(
      'DELETE FROM storage_trash_batch_items WHERE batch_id=? AND recording_id=?',
    );
    for (const row of page.items) item.run(batch.id, row.recording_id);
    const op = db.prepare(
      "DELETE FROM storage_trash_ops WHERE batch_id=? AND id=? AND status='moved'",
    );
    for (const row of page.operations) op.run(batch.id, row.id);
    db.prepare(
      `DELETE FROM storage_trash_batches WHERE id=?
      AND NOT EXISTS (SELECT 1 FROM storage_trash_batch_items WHERE batch_id=?)
      AND NOT EXISTS (SELECT 1 FROM storage_trash_ops WHERE batch_id=?)`,
    ).run(batch.id, batch.id, batch.id);
  }).immediate();
}
