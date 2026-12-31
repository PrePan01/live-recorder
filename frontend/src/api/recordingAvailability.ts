import { http } from "./client";
import type { Availability } from "../types/recording";

export type HistorySource = "recordings" | "wall-recordings";
export type FileCheck = {
  id: string;
  file: string | null;
  status: Availability;
  relocated?: string;
  recordOnly?: boolean;
};

export async function invalidateVolumes() {
  await http.post("/recordings/storage-changed");
}

export async function checkRecordingFiles(
  source: HistorySource,
  body: { ids: string[] },
  signal: AbortSignal,
) {
  const { data } = await http.post<{ items: FileCheck[] }>(
    `/${source}/availability`,
    body,
    { signal },
  );
  if (!Array.isArray(data?.items)) throw new Error("无法读取录像状态");
  return data;
}
