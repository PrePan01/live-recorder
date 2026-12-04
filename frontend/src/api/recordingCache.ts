import { http } from "./client";

type CacheKind = "danmaku" | "markers" | "seek";
export type CacheStatus = "keep" | "cleanable" | "review";
export type CacheBulkFilter = Exclude<CacheStatus, "keep"> | "all";
type CacheCleanSelection =
  { groups: number[] } | { all: CacheBulkFilter; except: number[] };
type CacheUsage = { files: number; bytes: number };
export type CacheGroup = CacheUsage & {
  id: number;
  kind: CacheKind;
  status: CacheStatus;
  reason: string;
  paths: string[];
};

export interface CacheSnapshot {
  id: string;
  directory: string;
  usage: Record<CacheKind, Record<CacheStatus, CacheUsage>>;
  selectable: CacheUsage & { groups: number };
  unreadableDirectories: number;
  total: number;
  pageSize: number;
  groups: CacheGroup[];
}

export interface CacheCleanResult {
  removed: CacheUsage;
  skipped: string[];
  failed: string[];
}

const route = "/settings/recording-cache";

export async function scanRecordingCache(): Promise<CacheSnapshot> {
  const { data } = await http.post<CacheSnapshot>(`${route}/scan`, undefined, {
    timeout: 120_000,
  });
  return data;
}

export async function listRecordingCache(
  id: string,
  page: number,
  status?: CacheStatus,
): Promise<CacheSnapshot> {
  const { data } = await http.get<CacheSnapshot>(route, {
    params: { id, page, status },
  });
  return data;
}

export async function cleanRecordingCache(
  id: string,
  selection: CacheCleanSelection,
): Promise<CacheCleanResult> {
  const { data } = await http.post<CacheCleanResult>(
    `${route}/clean`,
    { id, ...selection },
    { timeout: 120_000 },
  );
  return data;
}
