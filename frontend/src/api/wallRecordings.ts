import type { RecordingAvailability } from '../types/recording';
import type { WallGrid } from '../stores/wallStore';
import { http } from './client';

export interface WallSnapshot {
  grid: WallGrid;
  slots: Array<string | null>;
  audioGains: Record<string, number>;
  revision: number;
}

export interface WallRecording {
  availability?: RecordingAvailability;
  recordOnly?: boolean;
  id: string;
  title: string;
  state: 'recording' | 'saving' | 'recovery_pending' | 'completed' | 'failed';
  startedAt: string;
  endedAt: string | null;
  durationMs: number;
  sizeBytes: number;
  filePath: string | null;
  error: string | null;
}

export interface WallTask extends WallRecording {
  snapshot: WallSnapshot;
  connectedRoomIds: string[];
}

const BASE = '/wall-recordings';

export async function fetchWallTask(): Promise<WallTask | null> {
  return (await http.get<{ task: WallTask | null }>(`${BASE}/current`)).data.task;
}

export async function startWallRecording(snapshot: WallSnapshot): Promise<WallTask> {
  return (await http.post<{ task: WallTask }>(BASE, snapshot)).data.task;
}

export async function updateWallRecording(id: string, snapshot: WallSnapshot): Promise<WallTask> {
  return (await http.patch<{ task: WallTask }>(`${BASE}/${id}`, snapshot)).data.task;
}

export async function stopWallRecording(id: string): Promise<WallTask> {
  return (await http.post<{ task: WallTask }>(`${BASE}/${id}/stop`)).data.task;
}

export async function listWallRecordings(page: number, pageSize: number, signal?: AbortSignal) {
  return (await http.get<{ items: WallRecording[]; total: number }>(BASE, { params: { page, pageSize }, signal })).data;
}

export async function openWallRecording(id: string, target: 'open' | 'play'): Promise<void> {
  await http.post(`${BASE}/${id}/${target}`);
}

export async function removeWallRecording(id: string,recordOnly=false): Promise<void> {
  if(recordOnly) {
    await http.post(`${BASE}/${id}/remove-history`);
    return;
  }
  await http.delete(`${BASE}/${id}`);
}
