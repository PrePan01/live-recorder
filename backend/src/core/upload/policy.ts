export interface WebDavClientOptions {
  /** 请求体仍在发送时，连续无数据的最大时间。 */
  uploadIdleTimeoutMs: number;
  /** 请求体发送完毕后，等待 OpenList/存储端确认的最大时间。 */
  responseTimeoutMs: number;
  /** 兼容旧调用方。结果不明确时只允许用户主动校验，不自动读回大文件。 */
  verifyDelaysMs: number[];
  verifyTimeoutMs: number;
  /** 优先使用 OpenList 官方后台任务上传，以获得服务端落盘进度。 */
  taskApiEnabled: boolean;
  taskPollIntervalMs: number;
  /** 总等待上限，只作兜底：真正的失败判据是「进度长期无变化 + 确认期仍无文件」。 */
  taskPollTimeoutMs: number;
  /** 后台任务进度无变化的判定窗口；超过则先做远端核验。 */
  taskStallTimeoutMs: number;
  /** 卡滞后的确认期：云端往往仍在写入，这期间周期性核验，仍无文件才算失败。 */
  taskStallGraceMs: number;
  /** 确认期内两次远端核验的最小间隔，避免每秒 PROPFIND。 */
  taskVerifyIntervalMs: number;
  /** #229 分片并发上传：启用开关与参数（大小单位字节）。 */
  multipartEnabled: boolean;
  multipartThresholdBytes: number;
  multipartChunkSizeBytes: number;
  multipartConcurrency: number;
}

export const DEFAULT_WEBDAV_OPTIONS: WebDavClientOptions = {
  uploadIdleTimeoutMs: 120_000,
  // OpenList 挂载网盘时，PUT body 收完后还需要服务端完成远端落盘；这不是上传停滞。
  responseTimeoutMs: 10 * 60_000,
  verifyDelaysMs: [0, 2_000, 5_000, 10_000],
  verifyTimeoutMs: 20_000,
  taskApiEnabled: true,
  taskPollIntervalMs: 1_000,
  taskPollTimeoutMs: 6 * 60 * 60_000,
  taskStallTimeoutMs: 10 * 60_000,
  taskStallGraceMs: 30 * 60_000,
  taskVerifyIntervalMs: 60_000,
  multipartEnabled: true,
  multipartThresholdBytes: 50 * 1024 * 1024,
  multipartChunkSizeBytes: 8 * 1024 * 1024,
  multipartConcurrency: 4,
};

export interface OpenListTaskInfo {
  id: string;
  state: string | number;
  status?: string;
  progress: number;
  total_bytes?: number;
  error?: string;
}

/** OpenList 需要 2FA 一次性码时抛出的标识错误。 */
export const OPENLIST_2FA_REQUIRED = 'OpenList 需要 2FA 验证';

/**
 * OpenList 账号/密码（令牌）被拒时抛出的标识错误：重试必然再次被拒，
 * 任务应直接落 failed 并点明凭据问题，而不是退避重试（用户只会一直看到「等待重试」）。
 */
export const OPENLIST_AUTH_FAILED = 'OpenList 认证失败';

/** 401/403 = 凭据/权限被拒，重试无意义 → 抛标识错误交给 pump 直接判失败。 */
export function throwIfAuthFailure(res: Response, context: string): void {
  if (res.status !== 401 && res.status !== 403) return;
  const hint =
    res.status === 401
      ? '账号或密码（令牌）错误，请到设置中核对后重新上传'
      : '账号被拒绝访问，请检查 WebDAV 写入权限和目标目录权限';
  throw new Error(`${OPENLIST_AUTH_FAILED}：${hint}（${context} HTTP ${res.status}）`);
}

/**
 * 等待云端落盘超时的标识错误。此时 OpenList 侧往往仍在后台上传，
 * 自动重试只会把整个大文件再传一遍，因此交给用户核对后再决定（pump 据此不重试）。
 */
export const OPENLIST_TASK_TIMEOUT = 'OpenList 等待云端落盘超时';

/** 兜底上限的人话写法：不足一小时按分钟说，避免出现「等待超过 0 小时」。 */
export function describeWaitCeiling(ms: number): string {
  const hours = Math.round(ms / 3_600_000);
  return hours >= 1 ? `${hours} 小时` : `${Math.max(1, Math.round(ms / 60_000))} 分钟`;
}

/**
 * 「OpenList 后台落盘」的等待策略。
 *
 * 传输进展会重置停滞时间。确认期结束后转入待确认，保留原任务编号。
 *
 * 时间函数可注入，便于按时间去确定性测试这套判定。
 */
export class TaskWaitPolicy {
  private stalledSince: number | null = null;
  private lastVerifyAt = 0;

  constructor(
    private readonly stallMs: number,
    private readonly graceMs: number,
    private readonly verifyIntervalMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  /** 每次轮询后调用；progressive 表示本次进度有变化（有进展就重新开始计时）。 */
  observe(progressive: boolean): void {
    this.stalledSince = progressive ? null : (this.stalledSince ?? this.now());
  }

  /** 卡滞后按间隔取一次远端核验机会；未卡滞或间隔未到返回 false。 */
  dueForVerify(): boolean {
    if (this.stalledSince === null) return false;
    const now = this.now();
    if (now - this.stalledSince < this.stallMs) return false;
    if (now - this.lastVerifyAt < this.verifyIntervalMs) return false;
    this.lastVerifyAt = now;
    return true;
  }

  /** 卡滞与确认期都过完，才算真的失败。 */
  get exhausted(): boolean {
    return this.stalledSince !== null && this.now() - this.stalledSince >= this.stallMs + this.graceMs;
  }
}
