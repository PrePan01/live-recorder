export type UploadJobStatus = 'queued' | 'running' | 'ok' | 'failed' | 'cancelled' | 'unconfirmed';

export interface UploadTransfer {
  phase: 'preparing' | 'sending' | 'cloud' | 'verifying' | 'resuming' | 'offline' | 'retrying' | 'unconfirmed';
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
  status: UploadJobStatus;
  progress: number;
  remotePath: string | null;
  error: string | null;
  retryCount: number;
  idempotencyKey: string;
  /** 仅自动上传任务可设置；跨重启/重试保留，手动上传恒为 false。 */
  deleteSourceAfterSuccess: boolean;
  createdAt: string;
  updatedAt: string;
}

/** V5 OpenList 上传配置（令牌经 SecretStore，不落盘、不回显）。 */
export interface OpenListConfig {
  enabled: boolean;
  serverUrl: string;
  directoryTemplate: string;
  username: string;
  /** OpenList 确认远端落盘成功后，删除本地录制源文件。默认关闭。 */
  deleteSourceAfterUpload: boolean;
  /** 派生标记：令牌是否已配置（SecretStore 存在键）。 */
  hasToken: boolean;
}
