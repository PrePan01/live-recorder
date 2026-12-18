import type { FastifyInstance } from "fastify";
import { existsSync } from "node:fs";
import { retryDelay } from "../../core/upload/transfer.js";
import { AppError } from "../../types/error.js";
import type { Services } from "../../core/services.js";
import type { OpenListConfig } from "../../types/index.js";
import { OPENLIST_TOKEN_KEY } from "../../security/keys.js";

export function registerOpenListRoutes(
  app: FastifyInstance,
  services: Services,
): void {
  app.get("/api/v1/settings/openlist", async (_req, reply) => {
    return reply.send({ openlist: await openListView(services) });
  });

  app.put("/api/v1/settings/openlist", async (req, reply) => {
    const body = (req.body ?? {}) as Partial<OpenListConfig> & {
      token?: unknown;
    };
    const current = await openListView(services);
    const { token, ...rest } = body;
    if (
      typeof rest.enabled !== "undefined" &&
      typeof rest.enabled !== "boolean"
    ) {
      throw new AppError("CONFIG_INVALID", "enabled 必须为布尔值");
    }
    if (
      typeof rest.serverUrl !== "undefined" &&
      typeof rest.serverUrl !== "string"
    ) {
      throw new AppError("CONFIG_INVALID", "serverUrl 必须为字符串");
    }
    if (
      typeof rest.username !== "undefined" &&
      typeof rest.username !== "string"
    ) {
      throw new AppError("CONFIG_INVALID", "username 必须为字符串");
    }
    if (
      typeof rest.deleteSourceAfterUpload !== "undefined" &&
      typeof rest.deleteSourceAfterUpload !== "boolean"
    ) {
      throw new AppError("CONFIG_INVALID", "deleteSourceAfterUpload 必须为布尔值");
    }
    const merged: OpenListConfig = {
      ...current,
      ...rest,
      hasToken: current.hasToken,
    };
    const settings =
      services.settings.load() ??
      ({ recordingDirectory: "" } as Record<string, unknown>);
    services.settings.save({
      ...settings,
      openlist: {
        enabled: merged.enabled,
        serverUrl: merged.serverUrl,
        directoryTemplate: merged.directoryTemplate,
        username: merged.username,
        deleteSourceAfterUpload: merged.deleteSourceAfterUpload,
      },
    } as never);
    // 令牌写 SecretStore：空串=清除，非空=设置（不落盘、不回显）。
    if (typeof token === "string") {
      if (token.length > 0)
        await services.secretStore.set(OPENLIST_TOKEN_KEY, token);
      else await services.secretStore.delete(OPENLIST_TOKEN_KEY);
    }
    if (token!==undefined || current.username!==merged.username || current.serverUrl!==merged.serverUrl)
      services.uploader.resetAccount();
    const view = await (
      await import("./settings-view.js")
    ).settingsView(services);
    services.events.emit({ type: "settings:updated", data: view });
    return reply.send({ openlist: await openListView(services) });
  });

  // 在同一服务的冷却期内，重复点击或修改凭证触发的复检不再打到 WebDAV。
  let limited: { url: string; until: number } | undefined;
  // 连接测试：WebDAV 可达性+凭证校验（不泄露令牌）。PROPFIND Depth:0——OPTIONS 多数 WebDAV 一律 200，无法校验凭证（QA #186）。
  app.post("/api/v1/settings/openlist/test", async (_req, reply) => {
    const config = await openListView(services);
    if (!config.serverUrl)
      throw new AppError("CONFIG_LOAD_FAILED", "OpenList 地址未配置");
    if (!config.hasToken)
      throw new AppError("CONFIG_LOAD_FAILED", "OpenList 令牌未配置");
    const rateLimited = (retryAfterMs: number) => {
      const seconds = Math.ceil(retryAfterMs / 1000);
      reply.header("Retry-After", String(seconds));
      return new AppError(
        "OPENLIST_RATE_LIMITED",
        `OpenList 请求过于频繁，已被临时限流（HTTP 429）。请等待 ${seconds} 秒后再试。`,
        { retryable: true, details: { retryAfterMs } },
      );
    };
    const remaining = limited?.url === config.serverUrl ? limited.until - Date.now() : 0;
    if (remaining > 0) throw rateLimited(remaining);
    try {
      const token = await services.secretStore.get(OPENLIST_TOKEN_KEY);
      const res = await fetch(config.serverUrl, {
        method: "PROPFIND",
        headers: {
          Authorization: `Basic ${Buffer.from(`${config.username}:${token}`).toString("base64")}`,
          Depth: "0",
          "Content-Type": "application/xml",
        },
        body: '<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/></d:prop></d:propfind>',
        signal: AbortSignal.timeout(10_000),
      });
      if (res.status === 429) {
        const delay = retryDelay(res) || 5_000;
        const until = Math.max(Date.now() + delay, limited?.url === config.serverUrl ? limited.until : 0);
        limited = { url: config.serverUrl, until };
        void res.body?.cancel().catch(() => undefined);
        throw rateLimited(Math.max(delay, until - Date.now()));
      }
      await res.body?.cancel();
      if (res.ok && /text\/html|application\/json/i.test(res.headers.get('content-type') ?? ''))
        throw new AppError('CONFIG_LOAD_FAILED','未收到 WebDAV 目录响应，请检查 /dav 路径和反向代理');
      if (!res.ok) {
        const message =
          res.status === 403 ? "访问被拒绝，请检查账号和目标目录权限" : res.status === 401
            ? "OpenList 认证失败，请检查用户名与令牌"
            : res.status === 404
              ? "OpenList 地址路径无效，请检查服务器地址"
              : `OpenList 连接失败（HTTP ${res.status}）`;
        throw new AppError("CONFIG_LOAD_FAILED", message, {
          retryable: res.status >= 500,
        });
      }
      return reply.send({ ok: true });
    } catch (err) {
      if (err instanceof AppError) throw err;
      throw new AppError(
        "CONFIG_LOAD_FAILED",
        "OpenList 连接失败，请检查地址与令牌",
        { retryable: true },
      );
    }
  });

  // 提交 OpenList 2FA 一次性码换取短期 API token（#13）：登录被 402（Invalid 2FA code）后 FE 弹窗收集验证码，
  // 提交成功后 token 缓存在内存，排队/重试的上传即可复用恢复，无需改动 OpenList 令牌本身。
  app.post("/api/v1/settings/openlist/2fa", async (req, reply) => {
    const body = (req.body ?? {}) as { otpCode?: unknown };
    if (typeof body.otpCode !== "string" || !body.otpCode.trim()) {
      throw new AppError("CONFIG_INVALID", "请输入 2FA 一次性验证码");
    }
    const result = await services.uploader.submit2fa(body.otpCode.trim());
    if (!result.ok) {
      throw new AppError(
        "CONFIG_LOAD_FAILED",
        result.message ?? "OpenList 2FA 验证失败",
        { retryable: true },
      );
    }
    return reply.send({ ok: true, resumed: result.resumed ?? 0 });
  });

  // 上传任务列表。
  app.get("/api/v1/uploads", async (req, reply) => {
    const qs = req.query as Record<string, string | undefined>;
    if (qs.challenges === '1') return reply.send({ uploads: services.uploader.challenges() });
    if (qs.recordingId) {
      const job = services.uploader.uploadRepo.jobForRecording(qs.recordingId);
      return reply.send({ uploads: job ? [job] : [] });
    }
    const jobs = services.uploader.uploadRepo.list({
      limit: Number(qs.limit ?? "100"),
    });
    return reply.send({ uploads: jobs });
  });

  // 重试失败/取消的上传。
  app.post("/api/v1/uploads/:id/retry", async (req, reply) => {
    const { id } = req.params as { id: string };
    const action = (req.body as {action?:string}|null)?.action;
    const job = await services.uploader.retry(id, action==='verify'||action==='restart'||action==='continue'?action:'retry');
    if (!job)
      throw new AppError("RESOURCE_NOT_FOUND", "上传任务不存在", {
        details: { resource: "upload" },
      });
    return reply.send({ upload: job });
  });

  // 取消排队/运行中的上传（不删本地原件）。
  app.post("/api/v1/uploads/:id/cancel", async (req, reply) => {
    const { id } = req.params as { id: string };
    const job = services.uploader.cancel(id);
    if (!job)
      throw new AppError("RESOURCE_NOT_FOUND", "上传任务不存在", {
        details: { resource: "upload" },
      });
    return reply.send({ upload: job });
  });

  // 手动触发上传某录制（幂等键=recordingId）。
  app.post("/api/v1/recordings/:id/upload", async (req, reply) => {
    const { id } = req.params as { id: string };
    const rec = services.recordings.get(id);
    if (!rec)
      throw new AppError("RESOURCE_NOT_FOUND", "录制记录不存在", {
        recordingId: id,
        details: { resource: "recording" },
      });
    // #18：源文件已从磁盘删除 → 明确提示，避免静默无响应。
    if (!rec.filePath || !existsSync(rec.filePath)) {
      throw new AppError("CONFIG_LOAD_FAILED", "源文件已删除，无法上传", {
        recordingId: id,
      });
    }
    const job = await services.uploader.enqueue(id);
    if (!job)
      throw new AppError("CONFIG_LOAD_FAILED", "OpenList 未配置：请先在设置中填写服务器地址与令牌", {
        recordingId: id,
      });
    return reply.send({ upload: job });
  });
}

/** OpenList 配置视图：令牌仅回显 hasToken，不回显值。 */
export async function openListView(
  services: Services,
): Promise<OpenListConfig> {
  const settings = services.settings.load();
  const stored = settings?.openlist as Partial<OpenListConfig> | undefined;
  const hasToken = await services.secretStore.has(OPENLIST_TOKEN_KEY);
  return {
    enabled: stored?.enabled ?? false,
    serverUrl: stored?.serverUrl ?? "",
    directoryTemplate: stored?.directoryTemplate ?? "{room}/{date}",
    username: stored?.username ?? "",
    deleteSourceAfterUpload: stored?.deleteSourceAfterUpload ?? false,
    hasToken,
  };
}
