import { http } from './client';
import type { DanmakuGap, DanmakuMessage, DanmakuStatus } from '../types/danmaku';

export interface DanmakuListPage {
  messages: DanmakuMessage[];
  next: string | null;
  resumeCursor: string;
  previous?: string | null;
  rowCursors?: string[];
  cacheTruncated?: boolean;
  cacheSkipped?: boolean;
}

export async function fetchDanmakuListPage(recordingId: string, cursor: string, signal: AbortSignal): Promise<DanmakuListPage> {
  const { data } = await http.get<DanmakuListPage>(
    `/recordings/${encodeURIComponent(recordingId)}/danmaku`,
    { params: { mode: 'list', cursor }, signal },
  );
  return data;
}

/** 拉取某录制在媒体时间区间内的弹幕（时间轴查询默认不含 unmappable）。 */
export async function fetchDanmaku(
  recordingId: string,
  opts: { fromMs?: number; toMs?: number; limit?: number; includeUnmappable?: boolean; cursor?: string; signal?: AbortSignal; previewToken?: string } = {},
): Promise<{ messages: DanmakuMessage[]; gaps: DanmakuGap[]; next?: string | null; mediaNowMs?: number | null; status?: DanmakuStatus }> {
  const params = new URLSearchParams();
  if (opts.fromMs != null) params.set('fromMs', String(Math.max(0, Math.floor(opts.fromMs))));
  if (opts.toMs != null) params.set('toMs', String(Math.max(0, Math.floor(opts.toMs))));
  if (opts.limit != null) params.set('limit', String(opts.limit));
  if (opts.includeUnmappable) params.set('includeUnmappable', '1');
  if (opts.cursor != null) params.set("cursor", opts.cursor);
  if (opts.previewToken) params.set("previewToken", opts.previewToken);
  const query = params.toString();
  const { data } = await http.get<{
    messages: DanmakuMessage[];
    gaps: DanmakuGap[];
    next?: string | null; mediaNowMs?: number | null;
    status?: DanmakuStatus;
  }>(`/recordings/${recordingId}/danmaku${query ? `?${query}` : ''}`, { signal: opts.signal });
  return data;
}

export const DANMAKU_EXPORT_FORMATS = ["ass", "srt", "xml"] as const;
export type DanmakuExportFormat = (typeof DANMAKU_EXPORT_FORMATS)[number];

export interface DanmakuExportOptions {
  directory: string;
  /** 文件名主体，扩展名由 format 决定。 */
  fileName: string;
  format: DanmakuExportFormat;
  overwrite?: boolean;
  durationMs: number;
  width: number;
  height: number;
  opacity: number;
  density: number;
}

/** 导出整段录像的弹幕。 */
export async function exportDanmaku(
  recordingId: string,
  options: DanmakuExportOptions,
): Promise<{ path: string; count: number }> {
  const { data } = await http.post<{ path: string; count: number }>(`/recordings/${recordingId}/danmaku-export`, options, { timeout: 0 });
  return data;
}

export interface LiveDanmakuSnapshot {
  messages: DanmakuMessage[];
  cursor: number;
  generation: string;
  mediaNowMs: number;
  status: DanmakuStatus;
}
const previewPath = (roomId: string, token: string) => `/rooms/${encodeURIComponent(roomId)}/danmaku-preview/${encodeURIComponent(token)}`;
export async function fetchPreviewDanmakuListPage(roomId: string, token: string, cursor: string, signal: AbortSignal): Promise<DanmakuListPage> {
  const { data } = await http.get<DanmakuListPage>(`${previewPath(roomId, token)}/list`, {
    params: { cursor }, signal,
  });
  return data;
}
export async function subscribeLiveDanmaku(roomId: string, token: string, signal: AbortSignal, includeMessages = true): Promise<LiveDanmakuSnapshot> {
  const { data } = await http.post<LiveDanmakuSnapshot>(previewPath(roomId, token), undefined, {
    signal, params: { messages: includeMessages ? undefined : 0 },
  });
  return data;
}
export async function readLiveDanmaku(roomId: string, token: string, cursor: number, signal: AbortSignal, includeMessages = true): Promise<LiveDanmakuSnapshot> {
  const { data } = await http.get<LiveDanmakuSnapshot>(previewPath(roomId, token), {
    params: { cursor, messages: includeMessages ? undefined : 0 }, signal,
  });
  return data;
}
export async function unsubscribeLiveDanmaku(roomId: string, token: string): Promise<void> {
  await http.delete(previewPath(roomId, token), { timeout: 3000 });
}

export interface HeatmapPage {
  version: string;
  reset: boolean;
  counts: [number, number][];
}

export async function fetchDanmakuHeatmap(recordingId: string, since: string | undefined, signal: AbortSignal, previewToken?: string) {
  const { data } = await http.get<HeatmapPage>(
    `/recordings/${encodeURIComponent(recordingId)}/danmaku/heatmap`,
    { params: { since, previewToken }, signal },
  );
  return data;
}
