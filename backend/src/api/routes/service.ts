import type { FastifyInstance } from 'fastify';
import { access, constants, stat } from 'node:fs/promises';
import type { Services } from '../../core/services.js';
import { DOUYIN_COOKIE_KEY, BILIBILI_COOKIE_KEY, XIAOHONGSHU_COOKIE_KEY, MAIL_PASSWORD_KEY } from '../../security/keys.js';
import { validateXiaohongshuCookie } from '../../security/xiaohongshu-cookie.js';
import { resolveBin } from '../../utils/ffmpeg.js';
import { AppError } from '../../types/error.js';

const CHECK_TIMEOUT_MS = 3_000;

export interface SelfCheckItem {
  key: string;
  label: string;
  status: 'ok' | 'fail' | 'warn';
  detail: string;
  fixHint: string;
}

/**
 * 保存目录可用性判定（监控总览/状态栏「保存目录不可用」警告的数据源）。
 * 语义仅覆盖三态：未配置 / 目录不存在（或非目录）/ 目录不可写 → false；
 * 不含磁盘空间语义（空间不足由 diskGuard 单独上报，勿混用）。
 */
export async function isDirectoryAvailable(directory: string | undefined | null): Promise<boolean> {
  if (!directory) return false;
  try {
    const st = await stat(directory);
    if (!st.isDirectory()) return false;
    await access(directory, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

export function registerServiceRoutes(app: FastifyInstance, services: Services, writingTasks = () => false): void {
  // 高频轻量采样，不触发磁盘检测或数据库查询。
  app.get('/api/v1/service/download-speed', async (_req, reply) => reply.send({
    bytesPerSecond: services.manager.recordingDownloadBytesPerSecond(),
    recordingSizes: services.manager.activeRecordingSizes(),
  }));
  // The native shell polls independently of WebView visibility. A new recording
  // or a failed upload remains observable even if it ended between two polls.
  const exitState = () => ({
    starts: services.manager.recordingStarts,
    failures: services.uploader.failures,
    recordings: services.manager.activeRecordingCount,
    uploads: services.uploader.uploadRepo.active().length,
    finishing: writingTasks() || services.uploader.finishing || (services.manager.busy && !services.manager.activeRecordingCount) || services.pipeline.busy || services.exporter.busy || services.manager.finishingForExit,
  });
  const canReserve = (owner?:string) => !writingTasks() && !services.uploader.busy && !services.uploader.uploadRepo.active().length &&
    !services.pipeline.busy && !services.exporter.busy && !services.manager.finishingForExit &&
    services.manager.reserveIdleForUpdate(owner);
  app.get('/api/v1/service/exit-status', async () => exitState());
  app.post('/api/v1/service/prepare-exit', async (req) => {
    const { starts, failures, owner } = req.body as {starts?:number; failures?:number;owner?:string} ?? {};
    const state = exitState();
    if (starts !== state.starts) return { ready:false, reason:'有新录制开始，已取消自动退出' };
    if (failures !== state.failures) return { ready:false, reason:'上传失败、被取消或结果待确认，已取消自动退出，请查看录制历史' };
    return { ready: canReserve(typeof owner === 'string' && owner ? owner : 'legacy-exit') };
  });
  app.post('/api/v1/service/release-exit', async (req) => {
    const owner = (req.body as {owner?:unknown})?.owner;
    return { released: typeof owner === 'string' && services.manager.releaseExit(owner) };
  });
  // 桌面原生电源控制使用独立轻量端点，不依赖磁盘检测或 WebView 是否可见。
  app.post('/api/v1/service/prepare-update', async (_req, reply) => reply.send({
    ready: canReserve(),
  }));
  app.get('/api/v1/service/power', async (_req, reply) => reply.send({
    preventSleep: services.manager.shouldPreventSystemSleep(),
  }));
  app.post('/api/v1/service/system-sleep', async (req, reply) => {
    const { startedAt, endedAt } = (req.body ?? {}) as { startedAt?: unknown; endedAt?: unknown };
    if (typeof startedAt !== 'number' || typeof endedAt !== 'number' ||
        !Number.isFinite(startedAt) || !Number.isFinite(endedAt) || startedAt < 0 ||
        endedAt <= startedAt || endedAt > services.clock.now() + 10_000) {
      throw new AppError('CONFIG_INVALID', '系统休眠时间无效');
    }
    services.manager.recordSystemSleep(startedAt, endedAt);
    return reply.send({ ok: true });
  });
  app.get('/api/v1/service/status', async (_req, reply) => {
    const stored = services.settings.load();
    const directory = stored?.recordingDirectory;
    const [disk, directoryAvailable] = await Promise.all([
      directory ? services.diskGuard.inspect(directory) : { freeBytes: 0, totalBytes: 0 },
      isDirectoryAvailable(directory),
    ]);
    return reply.send({
      serviceStatus: {
        state: 'running',
        version: '1.7.4',
        uptimeSeconds: Math.round((services.clock.now() - services.startedAt) / 1000),
        setupCompleted: Boolean(directory?.length),
        directoryAvailable,
        disk,
        activeRecordings: services.manager.activeRecordingCount,
      },
    });
  });

  app.get('/api/v1/service/self-check', async (_req, reply) => {
    const items: SelfCheckItem[] = [];
    const stored = services.settings.load();
    const settings = stored ?? null;

    // ① 后端可达（本身能响应即 ok）。
    items.push({ key: 'backend', label: '后端服务', status: 'ok', detail: '服务运行中', fixHint: '' });

    // ② SMTP：已配置则 dry-run 校验（不真发信）；未配置则 warn。
    items.push(await withTimeout(async () => {
      if (!settings || !settings.mail.host) {
        return { key: 'smtp', label: '邮件服务', status: 'warn', detail: 'SMTP 未配置', fixHint: '在设置页配置 SMTP 后重试' };
      }
      const passwordSet = await services.secretStore.get(MAIL_PASSWORD_KEY);
      if (!passwordSet) {
        return { key: 'smtp', label: '邮件服务', status: 'warn', detail: 'SMTP 已配置但未设密码', fixHint: '在设置页填写 SMTP 密码' };
      }
      return { key: 'smtp', label: '邮件服务', status: 'ok', detail: `已配置 ${settings.mail.host}:${settings.mail.port}，密码已设`, fixHint: '' };
    }));

    // ③ 平台 Cookie：抖音需 Cookie，B站可选。
    items.push(await withTimeout(async () => {
      const hasCookie = Boolean(await services.secretStore.get(DOUYIN_COOKIE_KEY));
      if (hasCookie) {
        return { key: 'cookie', label: '抖音授权', status: 'ok', detail: '抖音授权已配置', fixHint: '' };
      }
      return { key: 'cookie', label: '抖音授权', status: 'warn', detail: '抖音未授权，抖音房间可能受限', fixHint: '在设置页完成抖音授权' };
    }));

    // ③b B站授权只影响清晰度档位：未授权时服务端最高只提供 720p。
    items.push(await withTimeout(async () => {
      const hasCookie = Boolean(await services.secretStore.get(BILIBILI_COOKIE_KEY));
      if (hasCookie) {
        return { key: 'bilibili-cookie', label: 'B站授权', status: 'ok', detail: 'B站授权已配置，可按登录权限获取清晰度', fixHint: '' };
      }
      return { key: 'bilibili-cookie', label: 'B站授权', status: 'warn', detail: 'B站未授权，录像清晰度最高 720p', fixHint: '在设置页完成B站授权' };
    }));

    // ③c 与其它平台一致检查本地授权配置，不触发官网请求或占用取流队列。
    const xhsWarning: SelfCheckItem = {
      key: 'xiaohongshu-cookie', label: '小红书授权', status: 'warn',
      detail: '小红书未授权，直播检测和弹幕采集可能受限', fixHint: '在设置页完成小红书授权',
    };
    items.push(await withTimeout(async () => {
      let cookie: string | null;
      try { cookie = await services.secretStore.get(XIAOHONGSHU_COOKIE_KEY); }
      catch { return { ...xhsWarning, detail: '无法读取小红书授权凭据', fixHint: '检查系统钥匙串或重新完成小红书授权' }; }
      if (!cookie) return xhsWarning;
      try { validateXiaohongshuCookie(cookie); }
      catch { return { ...xhsWarning, detail: '小红书授权凭据格式无效', fixHint: '在设置页重新完成小红书授权' }; }
      return { ...xhsWarning, status: 'ok', detail: '小红书授权凭据已配置，登录有效性以平台验证结果为准', fixHint: '' };
    }, { ...xhsWarning, detail: '读取小红书授权凭据超时', fixHint: '稍后重试，或检查系统钥匙串' }));

    // ④ 磁盘空间。
    items.push(await withTimeout(async () => {
      if (!settings || !settings.recordingDirectory) {
        return { key: 'disk', label: '磁盘空间', status: 'warn', detail: '未设置录像目录', fixHint: '在设置页选择录像目录' };
      }
      const space = await services.diskGuard.inspect(settings.recordingDirectory);
      const low = space.freeBytes < settings.diskGuard.minFreeBytes || (space.freeBytes / (space.totalBytes || 1)) * 100 < settings.diskGuard.minFreePercent;
      return {
        key: 'disk', label: '磁盘空间', status: low ? 'fail' : 'ok',
        detail: `剩余 ${formatBytes(space.freeBytes)} / 总 ${formatBytes(space.totalBytes)}${low ? '（低于阈值）' : ''}`,
        fixHint: low ? '清理磁盘或增大录像目录所在分区' : '',
      };
    }));

    // ⑤ 目录可用。
    items.push(await withTimeout(async () => {
      if (!settings || !settings.recordingDirectory) {
        return { key: 'writable', label: '录像目录', status: 'warn', detail: '未设置录像目录', fixHint: '在设置页选择录像目录' };
      }
      try {
        await access(settings.recordingDirectory, constants.W_OK);
        return { key: 'writable', label: '录像目录', status: 'ok', detail: '目录可用', fixHint: '' };
      } catch {
        return { key: 'writable', label: '录像目录', status: 'fail', detail: '目录不可写', fixHint: '检查目录权限或重新选择' };
      }
    }));

    // ⑥ ffmpeg：转 MP4 / 后处理管线依赖（桌面 GUI PATH 精简可能找不到）。
    items.push(await withTimeout(async () => {
      const hasFfmpeg = resolveBin('ffmpeg') !== 'ffmpeg';
      const hasFfprobe = resolveBin('ffprobe') !== 'ffprobe';
      const has = hasFfmpeg && hasFfprobe;
      return {
        key: 'ffmpeg',
        label: '视频工具 ffmpeg',
        status: has ? 'ok' : 'warn',
        detail: has ? `ffmpeg 可用（${resolveBin('ffmpeg')}）` : '未找到 ffmpeg，录制完成后转 MP4 与后处理不可用',
        fixHint: has ? '' : process.platform === 'win32' ? '安装 ffmpeg：winget install Gyan.FFmpeg' : '安装 Homebrew 后执行：brew install ffmpeg',
      };
    }));

    return reply.send({ items });
  });
}

function withTimeout(
  fn: () => Promise<SelfCheckItem>,
  timeoutItem: SelfCheckItem = { key: 'unknown', label: '检查项', status: 'warn', detail: '超时', fixHint: '重试' },
): Promise<SelfCheckItem> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    fn(),
    new Promise<SelfCheckItem>((resolve) => { timer = setTimeout(() => resolve(timeoutItem), CHECK_TIMEOUT_MS); }),
  ]).finally(() => clearTimeout(timer));
}

function formatBytes(n: number): string {
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1)} GB`;
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${(n / 1024).toFixed(1)} KB`;
}
