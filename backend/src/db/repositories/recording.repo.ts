import type { DB } from '../connection.js';
import { ensureCriticalColumns } from '../migrations/index.js';
import type { ErrorObject, Platform, Quality, Recording, RecordingEndReason, RecordingIntegrity, RecordingMetadata, RecordingOrigin, RecordingState, PipelineStatus, UploadJobStatus } from '../../types/index.js';
import { newId, nowIso } from '../../utils/id.js';

export interface RecordingRow {
  id: string;
  room_id: string;
  room_name: string;
  platform: string;
  stream_session_id: string | null;
  stream_title: string;
  state: string;
  started_at: string;
  ended_at: string | null;
  file_path: string | null;
  file_size_bytes: number | null;
  failure_reason: string | null;
  retry_count: number | null;
  quality: string | null;
  expected_quality: string | null;
  integrity: string | null;
  integrity_state: string | null;
  integrity_attempts: number;
  integrity_last_attempt: string | null;
  integrity_error: string | null;
  gap_count: number | null;
  pipeline_status: string | null;
  metadata: string | null;
  cover_path: string | null;
  end_reason: string | null;
  missing_ms: number | null;
  highlight_export_pending: number | null;
  highlight_confirmation_decision: number | null;
  highlight_confirmation_file_name: string | null;
  origin: string | null;
  created_at: string;
  upload?: { transfer?: import('../../types/upload.js').UploadTransfer; status: string; progress: number; remotePath: string | null; error: string | null; updatedAt: string };
}

function parseError(raw: string | null): ErrorObject | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as ErrorObject;
  } catch {
    return null;
  }
}

function parseMetadata(raw: string | null): RecordingMetadata | undefined {
  if (!raw) return undefined;
  try {
    return JSON.parse(raw) as RecordingMetadata;
  } catch {
    return undefined;
  }
}

/** quality 为内部字段（阶段 C 清晰度追踪），v2.0 起输出到 API 供历史页展示。 */
export function rowToRecording(row: RecordingRow): Recording {
  const rec: Recording = {
    id: row.id,
    roomId: row.room_id,
    roomName: row.room_name ?? '',
    platform: row.platform as Platform,
    streamSessionId: row.stream_session_id,
    streamTitle: row.stream_title,
    state: row.state as RecordingState,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    filePath: row.file_path,
    fileSizeBytes: row.file_size_bytes ?? 0,
    failureReason: parseError(row.failure_reason),
    retryCount: row.retry_count ?? 0,
    createdAt: row.created_at,
  };
  if (row.quality) rec.quality = row.quality as Quality;
  if (row.expected_quality) rec.expectedQuality = row.expected_quality as Quality;
  if (row.integrity) rec.integrity = row.integrity as RecordingIntegrity;
  if (row.integrity_state) rec.integrityState = row.integrity_state as NonNullable<Recording['integrityState']>;
  if (row.integrity_attempts) rec.integrityAttempts = row.integrity_attempts;
  if (row.integrity_last_attempt) rec.integrityLastAttempt = row.integrity_last_attempt;
  if (row.integrity_error) rec.integrityError = row.integrity_error;
  if (row.gap_count != null) rec.gapCount = row.gap_count;
  if (row.pipeline_status) rec.pipelineStatus = row.pipeline_status as PipelineStatus;
  const metadata = parseMetadata(row.metadata);
  if (metadata) rec.metadata = metadata;
  if (row.cover_path) rec.coverPath = row.cover_path;
  if (row.end_reason) rec.endReason = row.end_reason as RecordingEndReason;
  if (row.missing_ms !== null) rec.missingMs = row.missing_ms;
  if (row.highlight_export_pending) rec.highlightExportPending = true;
  if (row.highlight_confirmation_decision !== null) rec.highlightConfirmationDecision = Boolean(row.highlight_confirmation_decision);
  if (row.highlight_confirmation_file_name !== null) rec.highlightConfirmationFileName = row.highlight_confirmation_file_name;
  if (row.origin) rec.origin = row.origin as RecordingOrigin;
  if (row.upload) rec.upload = { ...row.upload, status: row.upload.status as UploadJobStatus };
  return rec;
}

interface RecordingFilters {
  title?: string | undefined;
  roomId?: string | undefined;
  state?: RecordingState | undefined;
  sessionId?: string | undefined;
  dateFrom?: string | undefined;
  dateTo?: string | undefined;
}

export interface RecordingListQuery extends RecordingFilters {
  page?: number | undefined;
  pageSize?: number | undefined;
  groupBy?: 'session' | undefined;
  recordingId?: string | undefined;
}

export type RecordingGroupBy = 'room' | 'session';

interface RecordingGroup {
  platform: Platform;
  roomId: string;
  roomName: string;
  sessionId: string | null;
  recordingId: string | null;
  streamTitle: string;
  startedAt: string;
  count: number;
}

function recordingFilters(query: RecordingFilters) {
  const where: string[] = [];
  const params: string[] = [];
  const title = query.title?.trim();
  if (title) {
    where.push('instr(lower(stream_title), lower(?)) > 0');
    params.push(title);
  }
  for (const [filter, condition] of [
    [query.roomId, 'room_id = ?'],
    [query.state, 'state = ?'],
    [query.sessionId, 'stream_session_id = ?'],
    [query.dateFrom, 'started_at >= ?'],
    [query.dateTo, 'started_at <= ?'],
  ] as const) {
    if (filter) {
      where.push(condition);
      params.push(filter);
    }
  }
  return { where, params };
}

function whereClause(where: string[]): string {
  return where.length ? `WHERE ${where.join(' AND ')}` : '';
}

export interface RecordingExportCursor { startedAt: string; id: string }

export class RecordingRepository {
  constructor(private db: DB, private onSaved?: (row: Recording) => void) {}

  create(input: {
    roomId: string;
    roomName: string;
    platform: Platform;
    streamSessionId: string | null;
    streamTitle: string;
    quality?: string;
    expectedQuality?: string;
    origin?: RecordingOrigin;
  }): Recording {
    const now = nowIso();
    const rec: Recording = {
      id: newId('rec'),
      roomId: input.roomId,
      roomName: input.roomName,
      platform: input.platform,
      streamSessionId: input.streamSessionId,
      streamTitle: input.streamTitle,
      state: 'pending',
      startedAt: now,
      endedAt: null,
      filePath: null,
      fileSizeBytes: 0,
      failureReason: null,
      retryCount: 0,
      createdAt: now,
    };
    this.db
      .prepare(
        `INSERT INTO recordings (id, room_id, room_name, platform, stream_session_id, stream_title, state, started_at, created_at, quality, expected_quality, origin)
         VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?)`,
      )
      .run(rec.id, rec.roomId, rec.roomName, rec.platform, rec.streamSessionId, rec.streamTitle, now, now, input.quality ?? null, input.expectedQuality ?? null, input.origin ?? 'automatic');
    rec.origin = input.origin ?? 'automatic';
    return rec;
  }

  get(id: string): Recording | null {
    const row = this.db.prepare("SELECT * FROM recordings WHERE id = ?").get(id) as RecordingRow | undefined;
    if (!row) return null;
    const rec = rowToRecording(row);
    this.attachGapSummaries([rec]);
    this.attachTrash([rec]);
    return rec;
  }

  private attachTrash(recs: Recording[]): void {
    if (!recs.length) return;
    const table = this.db
      .prepare("SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name='recording_trash'")
      .get();
    if (!table) return;
    const ids = recs.map((rec) => rec.id);
    const rows = this.db
      .prepare(
        `SELECT recording_id, status, trashed_at, moved_files FROM recording_trash
         WHERE recording_id IN (${ids.map(() => '?').join(',')})`,
      )
      .all(...ids) as Array<{ recording_id: string; status: 'complete' | 'partial'; trashed_at: string; moved_files: string }>;
    const byId = new Map(rows.map((row) => [row.recording_id, row]));
    for (const rec of recs) {
      const trash = byId.get(rec.id);
      if (!trash) continue;
      let movedFiles: string[] = [];
      try {
        const parsed = JSON.parse(trash.moved_files) as unknown;
        if (Array.isArray(parsed)) movedFiles = parsed.filter((v): v is string => typeof v === 'string');
      } catch {
        movedFiles = [];
      }
      rec.trash = { status: trash.status, trashedAt: trash.trashed_at, movedFiles };
    }
  }

  missingIds(ids: readonly string[]): string[] {
    if (ids.length === 0) return [];
    const placeholders = ids.map(() => '?').join(',');
    const rows = this.db.prepare(`SELECT id FROM recordings WHERE id IN (${placeholders})`).all(...ids) as { id: string }[];
    const existing = new Set(rows.map(({ id }) => id));
    return ids.filter((id) => !existing.has(id));
  }

  list(query: RecordingListQuery = {}): { items: Recording[]; total: number; page: number; pageSize: number } {
    const page = Math.max(1, query.page ?? 1);
    const pageSize = Math.min(100, Math.max(1, query.pageSize ?? 20));
    const { where, params } = recordingFilters(query);
    if (query.recordingId) {
      where.push('id = ?');
      params.push(query.recordingId);
    }
    const whereSql = whereClause(where);
    const total = (this.db.prepare(`SELECT COUNT(*) AS c FROM recordings ${whereSql}`).get(...params) as { c: number }).c;
    const sql = `SELECT * FROM recordings ${whereSql} ORDER BY started_at DESC, id DESC LIMIT ? OFFSET ?`;
    const rows = this.db.prepare(sql).all(...params, pageSize, (page - 1) * pageSize) as RecordingRow[];
    if (query.groupBy === 'session') {
      // 同场直播多段（重连续录）合并为一组，取每组最新状态代表
      const bySession = new Map<string, RecordingRow>();
      for (const row of rows) {
        const key = `${row.room_id}|${row.stream_session_id ?? row.id}`;
        const prev = bySession.get(key);
        if (!prev || row.started_at > prev.started_at) bySession.set(key, row);
      }
      rows.length = 0;
      rows.push(...bySession.values());
    }
    this.attachUploadSnapshots(rows);
    const items = rows.map(rowToRecording);
    this.attachGapSummaries(items);
    this.attachTrash(items);
    return { items, total, page, pageSize };
  }

  listGroups(groupBy: RecordingGroupBy, query: Omit<RecordingListQuery, 'groupBy' | 'recordingId'>) {
    const pageSize = Math.min(100, Math.max(1, query.pageSize ?? 20));
    const { where, params } = recordingFilters(query);
    const whereSql = whereClause(where);
    // Legacy rows without a session ID form individual groups, even if their
    // recording ID happens to match another group's session ID.
    const session = groupBy === 'session' ? "NULLIF(stream_session_id, '')" : 'NULL';
    const recording = groupBy === 'session'
      ? `CASE WHEN ${session} IS NULL THEN id END`
      : 'NULL';
    const partition = groupBy === 'session' ? `room_id, ${session}, ${recording}` : 'room_id';
    const { total } = this.db.prepare(`
      SELECT COUNT(*) AS total FROM (
        SELECT 1 FROM recordings ${whereSql} GROUP BY ${partition}
      )
    `).get(...params) as { total: number };
    const page = Math.min(Math.max(1, query.page ?? 1), Math.max(1, Math.ceil(total / pageSize)));
    const items = this.db.prepare(`
      SELECT roomId, roomName, platform, sessionId, recordingId, streamTitle, startedAt, count
      FROM (
        SELECT room_id AS roomId, room_name AS roomName, platform, ${session} AS sessionId,
          ${recording} AS recordingId, stream_title AS streamTitle, started_at AS startedAt, id,
          COUNT(*) OVER (PARTITION BY ${partition}) AS count,
          ROW_NUMBER() OVER (PARTITION BY ${partition} ORDER BY started_at DESC, id DESC) AS position
        FROM recordings ${whereSql}
      )
      WHERE position = 1
      ORDER BY startedAt DESC, id DESC LIMIT ? OFFSET ?
    `).all(...params, pageSize, (page - 1) * pageSize) as RecordingGroup[];
    return { items, total, page, pageSize };
  }

  /** Narrow projection for associating sidecars without decoding recording metadata. */
  hasOtherOwner(id: string, path: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM recordings WHERE file_path = ? AND id <> ? LIMIT 1').get(path, id);
  }

  listCacheReferences(activeOnly = false): { file_path: string; active: number }[] {
    const active = "(state IN ('pending', 'recording', 'reconnecting', 'processing', 'awaiting_confirmation') OR COALESCE(pipeline_status IN ('queued', 'running'), 0))";
    return this.db.prepare(`SELECT file_path, ${active} AS active FROM recordings
      WHERE file_path IS NOT NULL ${activeOnly ? `AND ${active}` : ''}`).all() as { file_path: string; active: number }[];
  }

  /** Stable keyset page used by CSV export: no OFFSET scan and no 100-row cap. */
  listExportPage(query: RecordingFilters, cursor?: RecordingExportCursor, pageSize = 500): Recording[] {
    const { where, params } = recordingFilters(query);
    if (cursor) {
      where.push('(started_at < ? OR (started_at = ? AND id < ?))');
      params.push(cursor.startedAt, cursor.startedAt, cursor.id);
    }
    const whereSql = whereClause(where);
    const rows = this.db.prepare(`SELECT * FROM recordings ${whereSql} ORDER BY started_at DESC, id DESC LIMIT ?`)
      .all(...params, Math.min(500, Math.max(1, pageSize))) as RecordingRow[];
    const items = rows.map(rowToRecording);
    this.attachTrash(items);
    return items;
  }

  /** 批量附最近上传任务快照：单次窗口函数查询取每录制最新任务，避免 N+1。 */
  private attachUploadSnapshots(rows: RecordingRow[]): void {
    if (rows.length === 0) return;
    const ids = rows.map((r) => r.id);
    const marks = ids.map(() => '?').join(',');
    const latest = this.db
      .prepare(
        `SELECT recording_id, status, progress, remote_path, error, updated_at, unconfirmed, transfer FROM (
           SELECT recording_id, status, progress, remote_path, error, updated_at, unconfirmed, transfer,
                  ROW_NUMBER() OVER (PARTITION BY recording_id ORDER BY updated_at DESC, created_at DESC, id DESC) AS rn
           FROM upload_jobs WHERE recording_id IN (${marks})
         ) WHERE rn = 1`,
      )
      .all(...ids) as Array<{ transfer: string|null; unconfirmed:number; recording_id: string; status: string; progress: number; remote_path: string | null; error: string | null; updated_at: string }>;
    const byRec = new Map(latest.map((u) => [u.recording_id, u]));
    for (const row of rows) {
      const u = byRec.get(row.id);
      if (u) row.upload = { status: u.unconfirmed ? 'unconfirmed' : u.status, ...(u.transfer ? {transfer: JSON.parse(u.transfer)} : {}), progress: u.progress, remotePath: u.remote_path, error: u.error, updatedAt: u.updated_at };
    }
  }

  /**
   * 同一场直播去重依据：该 room+session 是否已有"录过"的录制。
   * 排除 failed（没录成）与 end_reason=interrupted（网络中断停止，网络恢复后应当继续录完剩下的直播），
   * 否则一次网络中断会导致这场直播剩下的内容再也不录。
   * service_restart 不排除——服务重启不算网络问题，不自动续录。
   * 手动重录由 maybeStartRecording 的 manual 标志处理，此处不排除。
   */
  hasSession(roomId: string, streamSessionId: string): boolean {
    const row = this.db
      .prepare(
        `SELECT 1 AS x FROM recordings
         WHERE room_id = ? AND stream_session_id = ?
           AND state != 'failed'
           AND (end_reason IS NULL OR end_reason != 'interrupted')
         LIMIT 1`,
      )
      .get(roomId, streamSessionId) as { x: number } | undefined;
    return row !== undefined;
  }

  /**
   * 本次开播周期内是否已有一次有效录制。平台会复用 stream session id，
   * 因此自动录制绝不能以全历史 session id 去重。failed/interrupted
   * 仍允许在同一场直播中由后续检测恢复录制；手动停止会保留 completed，
   * 从而阻止本次直播再次自动开始。
   */
  hasRecordingSince(roomId: string, liveStartedAt: string): boolean {
    const row = this.db
      .prepare(
        `SELECT 1 AS x FROM recordings
         WHERE room_id = ? AND started_at >= ?
           AND state != 'failed'
           AND (end_reason IS NULL OR end_reason != 'interrupted')
         LIMIT 1`,
      )
      .get(roomId, liveStartedAt) as { x: number } | undefined;
    return row !== undefined;
  }

  listActive(): Recording[] {
    return (this.db.prepare("SELECT * FROM recordings WHERE state IN ('pending', 'recording', 'reconnecting')").all() as RecordingRow[]).map(rowToRecording);
  }

  /** 启动恢复用：被重启打断的片段导出（origin=clip 且仍 processing）。 */
  listClipExporting(): Recording[] {
    return (this.db.prepare("SELECT * FROM recordings WHERE origin = 'clip' AND state = 'processing'").all() as RecordingRow[]).map(rowToRecording);
  }

  activeCount(): number {
    const row = this.db
      .prepare(`SELECT COUNT(*) AS c FROM recordings WHERE state IN ('pending', 'recording', 'reconnecting')`)
      .get() as { c: number };
    return row.c;
  }

  /** 中断事件存证（缺失降噪的数据层）：一次中断一行，主表聚合展示。 */
  insertGap(input: { recordingId: string; startedAt: string; endedAt: string; missingMs: number; kind: string; evidence?: string | null }): void {
    // 写点防御（P0 三层之三）：写 gap_count 前条件补列，中间版库缺列不再把录制打崩。
    ensureCriticalColumns(this.db);
    this.db
      .prepare('INSERT INTO recording_gaps (id, recording_id, started_at, ended_at, missing_ms, kind, evidence) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(newId('gap'), input.recordingId, input.startedAt, input.endedAt, input.missingMs, input.kind, input.evidence ?? null);
    this.db
      .prepare('UPDATE recordings SET gap_count = COALESCE(gap_count, 0) + 1 WHERE id = ?')
      .run(input.recordingId);
  }

  /** 主表保留原始统计，历史列表与录制状态推送统一排除未恢复的末尾静默。 */
  private attachGapSummaries(items: Recording[]): void {
    if (!items.length) return;
    const rows = this.db.prepare(`SELECT recording_id AS recordingId,
      COUNT(*) FILTER (WHERE kind <> 'recording_tail') AS gapCount,
      COALESCE(SUM(missing_ms) FILTER (WHERE kind <> 'recording_tail'), 0) AS detailMs,
      SUM(missing_ms) FILTER (WHERE kind = 'recording_tail') AS tailMs,
      MAX(kind = 'system_sleep') AS sleep
      FROM recording_gaps WHERE recording_id IN (${items.map(() => '?').join(',')})
      GROUP BY recording_id`).all(...items.map(item => item.id)) as {
        recordingId: string; gapCount: number; detailMs: number; tailMs: number | null; sleep: number;
      }[];
    const byId = new Map(rows.map(row => [row.recordingId, row]));
    for (const item of items) {
      const detail = byId.get(item.id);
      if (!detail) continue;
      if (detail.sleep) item.systemSleepInterrupted = true;
      // 主表还可能含未单独存证的短中断，只扣除有明确记录的尾段。
      const totalMissingMs = Math.max(detail.detailMs, (item.missingMs ?? 0) - (detail.tailMs ?? 0));
      if (detail.tailMs != null) {
        item.gapCount = detail.gapCount;
        if (item.missingMs != null) item.missingMs = totalMissingMs;
      }
      item.gapSummary = { gapCount: detail.gapCount, totalMissingMs, estimated: item.missingMs == null };
    }
  }

  listGaps(recordingId: string): Array<{ id: string; startedAt: string; endedAt: string; missingMs: number; kind: string; evidence: string | null }> {
    const rows = this.db
      .prepare('SELECT id, started_at AS startedAt, ended_at AS endedAt, missing_ms AS missingMs, kind, evidence FROM recording_gaps WHERE recording_id = ? ORDER BY started_at')
      .all(recordingId) as Array<{ id: string; startedAt: string; endedAt: string; missingMs: number; kind: string; evidence: string | null }>;
    return rows;
  }

  markSystemSleepGaps(startedAt: string, endedAt: string): string[] {
    const rows = this.db.prepare(`SELECT DISTINCT recording_id AS id FROM recording_gaps
      WHERE started_at < ? AND ended_at > ?`).all(endedAt, startedAt) as Array<{ id: string }>;
    this.db.prepare(`UPDATE recording_gaps SET kind = 'system_sleep'
      WHERE started_at < ? AND ended_at > ?`).run(endedAt, startedAt);
    return rows.map(row => row.id);
  }

  update(id: string, patch: Partial<{ state: RecordingState; endedAt: string; startedAt: string; filePath: string | null; fileSizeBytes: number; failureReason: ErrorObject | null; retryCount: number; streamTitle: string; integrity: string; integrityState: string | null; integrityAttempts: number; integrityLastAttempt: string; integrityError: string | null; gapCount: number;
 pipelineStatus: PipelineStatus; metadata: RecordingMetadata | null; coverPath: string | null; endReason: RecordingEndReason | null; missingMs: number | null; highlightExportPending: boolean; highlightConfirmationDecision: boolean | null; highlightConfirmationFileName: string | null }>): Recording {
    const sets: string[] = [];
    const params: (string | number | null)[] = [];
    if (
      patch.gapCount !== undefined ||
      patch.integrityState !== undefined ||
      patch.integrityAttempts !== undefined ||
      patch.integrityLastAttempt !== undefined ||
      patch.integrityError !== undefined
    ) {
      // 写点防御（P0 三层之三）：写 42 批就地加过的列前条件补列，中间版库缺列不再把链路打崩。
      ensureCriticalColumns(this.db);
    }
    if (patch.gapCount !== undefined) {
      sets.push('gap_count = ?');
      params.push(patch.gapCount);
    }
    if (patch.integrityState !== undefined) {
      sets.push('integrity_state = ?');
      params.push(patch.integrityState);
    }
    if (patch.integrityAttempts !== undefined) {
      sets.push('integrity_attempts = ?');
      params.push(patch.integrityAttempts);
    }
    if (patch.integrityLastAttempt !== undefined) {
      sets.push('integrity_last_attempt = ?');
      params.push(patch.integrityLastAttempt);
    }
    if (patch.integrityError !== undefined) {
      sets.push('integrity_error = ?');
      params.push(patch.integrityError);
    }
    if (patch.endReason !== undefined) {
      sets.push('end_reason = ?');
      params.push(patch.endReason);
    }
    if (patch.missingMs !== undefined) {
      sets.push('missing_ms = ?');
      params.push(patch.missingMs);
    }
    if (patch.state !== undefined) {
      sets.push('state = ?');
      params.push(patch.state);
    }
    if (patch.integrity !== undefined) {
      sets.push('integrity = ?');
      params.push(patch.integrity);
    }
    if (patch.pipelineStatus !== undefined) {
      sets.push('pipeline_status = ?');
      params.push(patch.pipelineStatus);
    }
    if (patch.metadata !== undefined) {
      sets.push('metadata = ?');
      params.push(patch.metadata ? JSON.stringify(patch.metadata) : null);
    }
    if (patch.coverPath !== undefined) {
      sets.push('cover_path = ?');
      params.push(patch.coverPath);
    }
    if (patch.startedAt !== undefined) {
      sets.push('started_at = ?');
      params.push(patch.startedAt);
    }
    if (patch.endedAt !== undefined) {
      sets.push('ended_at = ?');
      params.push(patch.endedAt);
    }
    if (patch.filePath !== undefined) {
      sets.push('file_path = ?');
      params.push(patch.filePath);
    }
    if (patch.fileSizeBytes !== undefined) {
      sets.push('file_size_bytes = ?');
      params.push(patch.fileSizeBytes);
    }
    if (patch.failureReason !== undefined) {
      sets.push('failure_reason = ?');
      params.push(patch.failureReason ? JSON.stringify(patch.failureReason) : null);
    }
    if (patch.retryCount !== undefined) {
      sets.push('retry_count = ?');
      params.push(patch.retryCount);
    }
    if (patch.streamTitle !== undefined) {
      sets.push('stream_title = ?');
      params.push(patch.streamTitle);
    }
    if (patch.highlightExportPending !== undefined) {
      sets.push('highlight_export_pending = ?');
      params.push(patch.highlightExportPending ? 1 : 0);
    }
    if (patch.highlightConfirmationDecision !== undefined) {
      sets.push('highlight_confirmation_decision = ?');
      params.push(patch.highlightConfirmationDecision === null ? null : patch.highlightConfirmationDecision ? 1 : 0);
    }
    if (patch.highlightConfirmationFileName !== undefined) {
      sets.push('highlight_confirmation_file_name = ?');
      params.push(patch.highlightConfirmationFileName);
    }
    if (sets.length) {
      this.db.prepare(`UPDATE recordings SET ${sets.join(', ')} WHERE id = ?`).run(...params, id);
    }
    const saved = this.get(id)!;
    // Only a producer publishing an output may establish its identity.
    // Metadata edits and progress notifications must never refresh the proof.
    if (saved?.filePath && patch.endReason !== 'service_restart' && (saved.state === 'completed' || saved.state === 'awaiting_confirmation' || saved.state === 'processing')
      && ((patch.state && patch.filePath && !patch.highlightExportPending && saved.state !== 'processing')
        || (patch.fileSizeBytes !== undefined && (patch.filePath || patch.state === 'completed')))) {
      this.onSaved?.(saved);
    }
    return saved;
  }

  remove(id: string): void {
    this.db.prepare('DELETE FROM recordings WHERE id = ?').run(id);
  }
}
