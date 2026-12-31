import { http } from './client';
import type { ServiceStatus } from '../types/service';

export type SelfCheckStatus = 'ok' | 'fail' | 'warn' | 'pending';

export interface SelfCheckItem {
  key: string;
  label: string;
  status: SelfCheckStatus;
  detail?: string;
  fixHint?: string;
}

export async function fetchServiceStatus(): Promise<ServiceStatus> {
  const { data } = await http.get<{ serviceStatus: ServiceStatus }>('/service/status');
  return data.serviceStatus;
}

export interface RecordingStats {
  bytesPerSecond: number;
  recordingSizes: Record<string, number>;
}

export async function fetchRecordingStats(signal: AbortSignal): Promise<RecordingStats> {
  const { data } = await http.get<RecordingStats>('/service/download-speed', { signal });
  return data;
}

export async function fetchSelfCheck(): Promise<SelfCheckItem[]> {
  const { data } = await http.get<{ items: SelfCheckItem[] }>('/service/self-check');
  return data.items;
}
