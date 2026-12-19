import { http } from './client';

export type UploadStatus = 'queued' | 'running' | 'ok' | 'failed' | 'cancelled' | 'unconfirmed';

export interface UploadTransfer {
  phase:
    'preparing' | 'sending' | 'cloud' | 'verifying' | 'resuming' | 'offline' | 'retrying' | 'unconfirmed';
  since: string;
  bytes: number;
  total: number;
  /** Bytes/s for the current phase only. Cloud speed is estimated from storage progress. */
  speed?: number;
  sampleAt?: number;
  cloudPercent?: number;
  retryAt?: number;
  notice?: string;
}

export interface UploadJob {
  transfer?: UploadTransfer;
  id: string;
  recordingId: string;
  status: UploadStatus;
  progress: number;
  remotePath: string | null;
  error: string | null;
  retryCount: number;
  idempotencyKey: string;
  createdAt: string;
  updatedAt: string;
}

export interface OpenListConfig {
  enabled: boolean;
  serverUrl: string;
  directoryTemplate: string;
  username: string;
  deleteSourceAfterUpload: boolean;
  hasToken: boolean;
}

export async function fetchOpenListConfig(): Promise<OpenListConfig> {
  const { data } = await http.get<{ openlist: OpenListConfig }>('/settings/openlist');
  return data.openlist;
}

export async function updateOpenListConfig(
  input: Partial<Omit<OpenListConfig, 'hasToken'>> & { token?: string },
): Promise<OpenListConfig> {
  const { data } = await http.put<{ openlist: OpenListConfig }>('/settings/openlist', input);
  return data.openlist;
}

export async function testOpenList(): Promise<{ ok: boolean }> {
  const { data } = await http.post<{ ok: boolean }>('/settings/openlist/test');
  return data;
}

/** 提交 OpenList 2FA 一次性码换取短期 token（#13）。 */
export async function submitOpenList2fa(otpCode: string): Promise<{ ok: boolean; resumed?: number }> {
  const { data } = await http.post<{ ok: boolean }>('/settings/openlist/2fa', { otpCode });
  return data;
}

export async function fetchChallenges(): Promise<UploadJob[]> {
  return (await http.get<{ uploads: UploadJob[] }>('/uploads', { params: { challenges: 1 } })).data.uploads;
}

export async function fetchUploads(limit = 20, recordingId?: string): Promise<UploadJob[]> {
  const { data } = await http.get<{ uploads: UploadJob[] }>('/uploads', { params: { limit, recordingId } });
  return data.uploads;
}

export async function retryUpload(id: string, action?: 'verify' | 'restart' | 'continue'): Promise<UploadJob> {
  const { data } = await http.post<{ upload: UploadJob }>(
    `/uploads/${id}/retry`,
    action ? { action } : undefined,
  );
  return data.upload;
}

export async function cancelUpload(id: string): Promise<UploadJob> {
  const { data } = await http.post<{ upload: UploadJob }>(`/uploads/${id}/cancel`);
  return data.upload;
}

export async function uploadRecording(recordingId: string): Promise<UploadJob> {
  const { data } = await http.post<{ upload: UploadJob }>(`/recordings/${recordingId}/upload`);
  return data.upload;
}
