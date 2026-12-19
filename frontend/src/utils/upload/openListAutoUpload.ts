// OpenList 连接验证共用的限流策略。
import { testOpenList, updateOpenListConfig } from '../../api/openlist';
import { ApiError } from '../../types/error';

export interface AutoUploadCheckResult {
  /** 仅限流时保留已保存的开关状态。 */
  enabled: boolean;
  /** 需要提示给用户的原因；通过时为 undefined。 */
  error?: string;
}

/** 影响 WebDAV 连通性的字段：改动它们需要重新检测连接（目录模板、删除策略等不影响）。 */
export const CONNECTION_FIELDS = ['serverUrl', 'username', 'token'] as const;

/** 本次变更是否动了地址/凭证（开关已开时才需要复检）。 */
export function affectsConnection(changed: Record<string, unknown>): boolean {
  return CONNECTION_FIELDS.some((field) => field in changed);
}

const BACKOFF_MS = [5_000, 10_000, 20_000];
export const OPENLIST_LIMIT_MESSAGE = 'OpenList 请求过于频繁，已被临时限流（HTTP 429）。';

/** 兼容旧服务端将 429 包在 CONFIG_LOAD_FAILED 中的响应。 */
export function openListRateLimit(error: unknown, retries: number) {
  if (!(error instanceof ApiError && (error.code === 'OPENLIST_RATE_LIMITED' || error.status === 429)) &&
      !(error instanceof Error && /OpenList 连接失败\s*[（(]HTTP 429[）)]/.test(error.message))) return null;
  const hint = error instanceof ApiError ? error.details?.retryAfterMs : undefined;
  const minimum = typeof hint === 'number' && Number.isFinite(hint) && hint > 0
    ? Math.min(hint, 86_400_000) : 0;
  const delay = BACKOFF_MS[retries];
  return {
    delay: delay === undefined ? null : Math.max(delay, minimum),
    total: BACKOFF_MS.length,
    advice: minimum ? `请至少等待 ${Math.ceil(minimum / 1000)} 秒再测试连接。` : '请稍后再测试连接。',
  };
}

/** 服务端 message 比按码映射的通用文案更具体（认证失败/地址无效/网络不可达），优先展示。 */
function reason(error: unknown, fallback: string): string {
  return error instanceof ApiError && error.message ? error.message : fallback;
}

/**
 * 「自动上传」的连接检测：先保存当前配置，再探测 WebDAV，临时限流时保留开关，其他失败才关闭，
 * 避免「开关开着但连不上」——录制完成后上传只会一直失败。
 *
 * 两个场景共用：① 打开开关时；② 开关已开但改动地址/凭证后复检。
 * 先保存再检测，保证检测用的是刚填写的地址/令牌（逐字段自动保存是异步的，不能依赖已落盘）。
 */
export async function saveAndVerifyAutoUpload(
  save: () => Promise<void>,
): Promise<AutoUploadCheckResult> {
  try {
    await save();
  } catch (error) {
    return { enabled: false, error: reason(error, '保存失败') };
  }
  try {
    for (let retries = 0; ; retries++) {
      try {
        await testOpenList();
        break;
      } catch (error) {
        const limit = openListRateLimit(error, retries);
        if (!limit) throw error;
        const delay = limit.delay;
        if (delay === null)
          return { enabled: true, error: OPENLIST_LIMIT_MESSAGE + limit.advice };
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
  } catch (error) {
    // 关闭动作本身也可能失败（服务不可用等），仍然要把开关交回关闭态，不能抛出中断。
    await updateOpenListConfig({ enabled: false }).catch(() => undefined);
    return {
      enabled: false,
      error: `连接检测未通过，已自动关闭自动上传：${reason(error, '未知错误')}`,
    };
  }
  return { enabled: true };
}
