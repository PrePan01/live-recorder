import type { DB } from '../connection.js';
import type { UploadJob, UploadJobStatus } from '../../types/index.js';
import { newId, nowIso } from '../../utils/id.js';

import type { UploadCheckpoint } from '../../core/upload/transfer.js';

interface UploadJobRow {
  unconfirmed: number;
  transfer: string | null;
  id: string;
  recording_id: string;
  status: string;
  progress: number;
  remote_path: string | null;
  error: string | null;
  retry_count: number;
  idempotency_key: string;
  delete_source_after_success: number;
  created_at: string;
  updated_at: string;
}

function rowToJob(row: UploadJobRow): UploadJob {
  return {
    id: row.id,
    recordingId: row.recording_id,
    status: row.unconfirmed ? 'unconfirmed' : row.status as UploadJobStatus,
    ...(row.transfer ? { transfer: JSON.parse(row.transfer) } : {}),
    progress: row.progress,
    remotePath: row.remote_path,
    error: row.error,
    retryCount: row.retry_count,
    idempotencyKey: row.idempotency_key,
    deleteSourceAfterSuccess: row.delete_source_after_success === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class UploadRepository {
  constructor(private db: DB) {}

  create(input: { recordingId: string; idempotencyKey: string; checkpoint?: UploadCheckpoint; remotePath?: string; deleteSourceAfterSuccess?: boolean }): UploadJob | null {
    const id = newId('upl');
    const now = nowIso();
    // INSERT OR IGNORE：idempotency_key 有 UNIQUE 约束，并发/重复插入时忽略而非抛 SQL 异常（QA #178 定位的 TOCTOU 竞态）。
    // 返回 null 表示未插入（同 key 已存在），调用方回查既有 job。
    const info = this.db
      .prepare(
        `INSERT OR IGNORE INTO upload_jobs (id, recording_id, status, progress, remote_path, error, retry_count, idempotency_key, delete_source_after_success, created_at, updated_at, checkpoint)
         VALUES (?, ?, 'queued', 0, ?, NULL, 0, ?, ?, ?, ?, ?)`,
      )
      .run(id, input.recordingId, input.remotePath ?? null, input.idempotencyKey, input.deleteSourceAfterSuccess ? 1 : 0, now, now, input.checkpoint ? JSON.stringify(input.checkpoint) : null);
    if (info.changes === 0) return null;
    return this.get(id)!;
  }

  get(id: string): UploadJob | null {
    const row = this.db.prepare('SELECT * FROM upload_jobs WHERE id = ?').get(id) as UploadJobRow | undefined;
    return row ? rowToJob(row) : null;
  }

  jobForRecording(recordingId: string): UploadJob | null {
    const row = this.db
      .prepare('SELECT * FROM upload_jobs WHERE recording_id = ? ORDER BY created_at DESC LIMIT 1')
      .get(recordingId) as UploadJobRow | undefined;
    return row ? rowToJob(row) : null;
  }

  list(opts: { limit?: number } = {}): UploadJob[] {
    const rows = this.db.prepare('SELECT * FROM upload_jobs ORDER BY created_at DESC LIMIT ?').all(opts.limit ?? 100) as UploadJobRow[];
    return rows.map(rowToJob);
  }

  active(): UploadJob[] {
    const rows = this.db.prepare("SELECT * FROM upload_jobs WHERE status IN ('running','queued') ORDER BY created_at,id").all() as UploadJobRow[];
    return rows.map(rowToJob);
  }

  checkpoint(id: string): UploadCheckpoint | null {
    const row = this.db.prepare('SELECT checkpoint FROM upload_jobs WHERE id = ?').get(id) as {checkpoint:string|null} | undefined;
    return row?.checkpoint ? JSON.parse(row.checkpoint) as UploadCheckpoint : null;
  }

  update(id: string, patch: { transfer?: UploadJob['transfer'] | null; checkpoint?: UploadCheckpoint | null; status?: UploadJobStatus; progress?: number; remotePath?: string | null; error?: string | null; retryCount?: number }): void {
    const sets: string[] = [];
    const params: (string | number | null)[] = [];
    if (patch.status !== undefined) {
      sets.push('status = ?');
      // Preserve the original CHECK and keep unconfirmed uploads out of startup replay.
      params.push(patch.status === 'unconfirmed' ? 'failed' : patch.status);
      sets.push('unconfirmed = ?');
      params.push(patch.status === 'unconfirmed' ? 1 : 0);
    }
    for (const key of ['transfer', 'checkpoint'] as const) {
      if (patch[key] !== undefined) {
        sets.push(key + ' = ?');
        params.push(patch[key] ? JSON.stringify(patch[key]) : null);
      }
    }
    if (patch.progress !== undefined) {
      sets.push('progress = ?');
      params.push(patch.progress);
    }
    if (patch.remotePath !== undefined) {
      sets.push('remote_path = ?');
      params.push(patch.remotePath);
    }
    if (patch.error !== undefined) {
      sets.push('error = ?');
      params.push(patch.error);
    }
    if (patch.retryCount !== undefined) {
      sets.push('retry_count = ?');
      params.push(patch.retryCount);
    }
    if (sets.length) {
      sets.push('updated_at = ?');
      params.push(nowIso());
      this.db.prepare(`UPDATE upload_jobs SET ${sets.join(', ')} WHERE id = ?`).run(...params, id);
    }
  }
}
