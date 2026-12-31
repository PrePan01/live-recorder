import { youtubeManifest } from "../recorder/youtube-media.js";
import { AppError } from "../types/error.js";
import { statSync, existsSync } from "node:fs";
import { canReadLegacyPath, cleanupUploadedSources, resolveRemotePath } from "./upload/files.js";
import type { Services } from "./services.js";
import type { OpenListConfig, UploadJob } from "../types/index.js";
import { UploadRepository } from "../db/repositories/upload.repo.js";
import { OPENLIST_TOKEN_KEY } from "../security/keys.js";

import {
  RealWebDavClient,
  OPENLIST_AUTH_FAILED,
  OPENLIST_2FA_REQUIRED,
  OPENLIST_TASK_TIMEOUT,
  type WebDavClient,
} from "./upload/client.js";
export * from "./upload/client.js";
import {
  CloudRate,
  identity,
  isDisconnected,
  PermanentFailure,
  RetryLater,
  Unconfirmed,
  safeMessage,
  type TransferContext,
  type UploadCheckpoint,
} from "./upload/transfer.js";
import { createHash } from "node:crypto";
import type { UploadTransfer } from "../types/upload.js";

function destinationKey(config: OpenListConfig, remotePath: string) {
  return createHash("sha256")
    .update(JSON.stringify([config.serverUrl, config.username, remotePath]))
    .digest("hex");
}

const MAX_RETRIES = 3;
const RETRY_DELAYS_MS = [5_000, 15_000, 45_000];
/** #16 优化②：上传泵有界并发（默认 2）——单个 As-Task 长轮询不阻塞整条队列，后续任务可并行推进。 */
const UPLOAD_PUMP_CONCURRENCY = 2;

/**
 * OpenList 自动上传：上传队列、进度、重试、取消。
 * 令牌进 SecretStore（OPENLIST_TOKEN_KEY）不落盘；远端对象用 recordingId 幂等键，失败不删本地原件。
 */
export class UploadManager {
  get finishing(): boolean {
    return this.pending.size > 0 || (this.running.size > 0 && !this.repo.active().length);
  }
  get busy(): boolean {
    return this.running.size > 0 || this.queue.length > 0 || this.pending.size > 0 || this.timers.size > 0;
  }

  resetIdleState(): void {
    this.pending2faJobs.clear();
    this.client = new RealWebDavClient();
  }
  private queue: string[] = [];
  private running = new Map<string, AbortController>();
  private timers = new Map<string, unknown>();
  private work = new Set<Promise<void>>();
  private pending = new Set<Promise<UploadJob | null>>();
  private creations = new Map<string, Promise<UploadJob | null>>();
  private stopping = false;
  failures = 0;
  resetAccount() {
    if (this.client instanceof RealWebDavClient) this.client = new RealWebDavClient();
    this.pending2faJobs.clear();
  }
  private repo: UploadRepository;
  private client: WebDavClient;
  /** 仅恢复触发当前 2FA 挑战的任务，不能把历史失败任务全部唤醒。 */
  private pending2faJobs = new Set<string>();
  challenges() {
    return [...this.pending2faJobs].flatMap((id) => this.repo.get(id) ?? []);
  }

  constructor(
    private services: Services,
    client?: WebDavClient,
  ) {
    this.repo = new UploadRepository(services.db);
    this.client = client ?? new RealWebDavClient();
  }

  get uploadRepo(): UploadRepository {
    return this.repo;
  }

  /** 是否当前 OpenList 账号需要 2FA 一次性码（最近一次 API 登录被 402 拒绝）。 */
  async needs2fa(): Promise<boolean> {
    const config = await this.config();
    if (!config?.serverUrl) return false;
    const target = this.clientTarget(config.serverUrl);
    return Boolean(target && this.client.needs2fa?.(target.root));
  }

  /** 提交 2FA 一次性码换取短期 token；成功返回 ok（token 已缓存，后续上传复用）。 */
  async submit2fa(otpCode: string): Promise<{ ok: boolean; message?: string; resumed?: number }> {
    const config = await this.config();
    if (!config?.serverUrl || !config.username) return { ok: false, message: "OpenList 配置缺失" };
    const token = await this.services.secretStore.get(OPENLIST_TOKEN_KEY);
    if (!token) return { ok: false, message: "OpenList 令牌未配置" };
    const target = this.clientTarget(config.serverUrl);
    if (!target) return { ok: false, message: "OpenList 地址无效" };
    const result = this.client.submit2fa
      ? await this.client.submit2fa(target.root, config.username, token, otpCode)
      : { ok: false, message: "当前上传实现不支持 2FA" };
    if (result.ok) return { ...result, resumed: this.resume2faJobs() };
    return result;
  }

  /** 2FA 成功后，仅恢复触发本次挑战的上传任务。 */
  private resume2faJobs() {
    let resumed = 0;
    const jobIds = [...this.pending2faJobs];
    this.pending2faJobs.clear();
    for (const jobId of jobIds) {
      const job = this.repo.get(jobId);
      if (!job || job.status !== "failed" || !job.error?.includes(OPENLIST_2FA_REQUIRED)) continue;
      if (this.services.recordingFiles.isLocked(job.recordingId)) continue;
      this.repo.update(job.id, { status: "queued", error: null });
      this.emit(job.id);
      this.enqueueJob(job.id);
      resumed++;
    }
    return resumed;
  }

  private clientTarget(serverUrl: string): { root: string } | null {
    try {
      const configured = new URL(serverUrl);
      const davIndex = configured.pathname.indexOf("/dav");
      if (davIndex < 0) return null;
      return {
        root: `${configured.origin}${configured.pathname.slice(0, davIndex)}`.replace(/\/+$/, ""),
      };
    } catch {
      return null;
    }
  }

  resumePending(): number {
    const pending = this.repo.active();
    for (const job of pending) {
      if (this.running.has(job.id)) continue;
      if (!this.repo.checkpoint(job.id) && (job.status === "running" || job.progress || job.remotePath)) {
        this.failed(job.id, new Unconfirmed("旧版任务可能已提交，请核对原上传地址并重新校验"));
        continue;
      }
      if (job.status === "running") {
        this.repo.update(job.id, { status: "queued", error: "上次上传中断，正在恢复" });
        this.emit(job.id);
      }
      const due = (job.transfer?.retryAt ?? 0) - this.services.clock.now();
      if (due > 0) this.schedule(job.id, due);
      else this.enqueueJob(job.id);
    }
    return pending.length;
  }

  async config(): Promise<OpenListConfig | null> {
    const settings = this.services.settings.load();
    const stored = settings?.openlist as Partial<OpenListConfig> | undefined;
    if (!stored) return null;
    const hasToken = await this.services.secretStore.has(OPENLIST_TOKEN_KEY);
    return {
      enabled: false,
      serverUrl: "",
      directoryTemplate: "{room}/{date}",
      username: "",
      deleteSourceAfterUpload: false,
      ...stored,
      hasToken,
    };
  }

  /**
   * automatic 仅由录制完成后的管线调用：受「自动上传」开关（全局开启且房间未关闭）约束。
   * 手动上传（录制历史页「上传」按钮）是用户显式操作，只要求 OpenList 已配置（地址 + 令牌），
   * 不受该开关影响；手动上传即使全局开关打开，也绝不获得删除资格。
   */
  async enqueue(
    recordingId: string,
    { automatic = false }: { automatic?: boolean } = {},
  ): Promise<UploadJob | null> {
    if (this.stopping) return null;
    // Concurrent triggers for the same recording share one idempotent creation
    // instead of racing each other into the cleanup lock.
    const inFlight = this.creations.get(recordingId);
    if (inFlight) return inFlight;
    const creation = this.services.recordingFiles.claim(
      [recordingId],
      false,
      () => this.createJob(recordingId, automatic),
    );
    this.creations.set(recordingId, creation);
    this.pending.add(creation);
    try {
      return await creation;
    } catch (e) {
      this.failures++;
      throw e;
    } finally {
      this.pending.delete(creation);
      if (this.creations.get(recordingId) === creation) this.creations.delete(recordingId);
    }
  }

  private allowsAutomaticUpload(roomId: string): boolean {
    // 旧版房间的 null 和 true 均跟随全局，只有 false 单独退出自动上传。
    return this.services.settings.load()?.openlist?.enabled === true &&
      this.services.rooms.get(roomId)?.uploadEnabled !== false;
  }

  private async createJob(recordingId: string, automatic: boolean) {
    const rec = this.services.recordings.get(recordingId);
    if (!rec?.filePath || (automatic && !this.allowsAutomaticUpload(rec.roomId))) return null;
    // Bind the input before credential lookup can yield. Shutdown drains admitted
    // creations and leaves them queued for startup, while reset discards them.
    const file = rec.filePath;
    let source = existsSync(file) ? identity(file) : "";
    const config = await this.config();
    if (this.services.resetting || !this.services.recordings.get(recordingId)) return null;
    // 等待凭证期间用户可能关闭了总开关或房间开关，入队前重新确认。
    if (automatic && !this.allowsAutomaticUpload(rec.roomId)) return null;
    if (rec.platform === "youtube" && existsSync(youtubeManifest(rec.filePath)))
      throw new AppError("RECORDING_NOT_AVAILABLE", "YouTube 分段尚未合并，请先重试处理后上传");
    if (!config?.hasToken || !config.serverUrl) {
      if (automatic) {
        this.failures++;
        this.warn({
          level: "warning",
          source: "upload",
          message: "自动上传未启动，请在设置中补全 OpenList 地址和登录凭证",
          occurredAt: this.services.clock.iso(),
        });
      }
      return null;
    }
    const existing = this.repo.jobForRecording(recordingId);
    // 幂等：recording 已有上传任务（任何状态，含 ok/failed/cancelled）→ 直接返回既有 job，不新建。
    if (existing) {
      // queued 记录可能来自异常中断或早期泵失败；再次触发时应自愈入队，不能永久停在“排队”。
      if (existing.status === "queued" && existing.transfer?.phase !== "offline")
        this.enqueueJob(existing.id);
      return existing;
    }
    // 原子幂等（QA #178）：INSERT OR IGNORE——并发窗口内对方已插入同 idempotency_key 时返回 null，
    // 回查既有 job，绝不抛 UNIQUE 500。
    const remotePath = resolveRemotePath(config, file, rec);
    const cleanup = automatic && config.deleteSourceAfterUpload;
    const originals: Record<string, string> = cleanup ? { [file]: source } : {};
    if (automatic) {
      const side = this.services.pipeline.repo
        .runForRecording(rec.id)
        ?.artifacts.find((a) => a.step === "sidecar" && a.status === "ok");
      if (side?.path) {
        const originalIdentity = this.services.pipeline.repo.sourceIdentity(side.id);
        if (side.path === file && originalIdentity) source = originalIdentity;
        if (cleanup) originals[side.path] = originalIdentity ?? "";
      }
    }
    const created = this.repo.create({
      recordingId,
      remotePath,
      checkpoint: {
        source,
        destination: destinationKey(config, remotePath),
        originals,
        cleanupBound: cleanup,
      },
      idempotencyKey: `rec_${recordingId}`,
      // 在创建时快照资格，防止手动任务在后来打开开关后被意外升级为清理任务。
      deleteSourceAfterSuccess: cleanup,
    });
    if (!created) return this.repo.jobForRecording(recordingId);
    this.services.events.emit({ type: "upload:updated", data: created });
    this.enqueueJob(created.id);
    return created;
  }

  async retry(
    jobId: string,
    action: "retry" | "verify" | "restart" | "continue" = "retry",
  ): Promise<UploadJob | null> {
    const initial = this.repo.get(jobId);
    if (!initial) return null;
    return this.services.recordingFiles.claim(
      [initial.recordingId],
      false,
      () => this.retryClaimed(jobId, action),
    );
  }

  private async retryClaimed(
    jobId: string,
    action: "retry" | "verify" | "restart" | "continue",
  ): Promise<UploadJob | null> {
    const job = this.repo.get(jobId);
    if (!job) return null;
    if (job.status === "ok" || (job.status === "unconfirmed" && action === "retry")) return job;
    if (action === "continue" && !this.repo.checkpoint(jobId)?.partial) return job;
    const changed = job.status === "failed" && job.error?.includes("已变化");
    if (action !== "retry" && job.status !== "unconfirmed" && !(action === "restart" && changed)) return job;
    if (action === "retry" && changed) return job;
    // A retry cannot satisfy a two-factor challenge. Keep the explicit marker
    // visible and re-emit it so every caller can immediately open the OTP UI
    // instead of briefly clearing the error and waiting for a later SSE frame.
    const needs2fa = job.status !== "unconfirmed" && (await this.needs2fa());
    if (this.stopping || this.repo.get(jobId)?.status !== job.status) return this.repo.get(jobId);
    if (job.status === "failed" && job.error?.includes(OPENLIST_2FA_REQUIRED) && needs2fa) {
      this.pending2faJobs.add(jobId);
      this.emit(jobId);
      return job;
    }
    // Once the real client has learned that this account needs 2FA, avoid a
    // redundant queued upload; surface the challenge synchronously to retry
    // callers as well as to the eventual worker path.
    if (needs2fa && job.status !== "running") {
      this.pending2faJobs.add(jobId);
      this.repo.update(jobId, {
        status: "failed",
        error: OPENLIST_2FA_REQUIRED,
      });
      const blocked = this.repo.get(jobId);
      this.emit(jobId);
      return blocked;
    }
    this.stopTimer(jobId);
    if (job.status === "queued") {
      this.enqueueJob(jobId);
      return this.repo.get(jobId);
    }
    if (job.status === "running") {
      if (!this.running.has(jobId)) {
        this.repo.update(jobId, {
          status: "queued",
          error: "上传任务已自动恢复",
        });
        this.emit(jobId);
        this.enqueueJob(jobId);
      }
      return this.repo.get(jobId);
    }
    let cp = this.repo.checkpoint(jobId);
    let remotePath = job.remotePath;
    if (action === "restart" || (!cp && action === "verify")) {
      const rec = this.services.recordings.get(job.recordingId);
      const source = rec?.filePath && existsSync(rec.filePath) ? identity(rec.filePath) : null;
      const config = await this.config();
      if (this.stopping || this.repo.get(jobId)?.status !== job.status) return this.repo.get(jobId);
      if (!rec?.filePath || !source || !config?.serverUrl) return job;
      if (action === "verify" && !canReadLegacyPath(config.serverUrl, remotePath)) {
        this.repo.update(jobId, { error: "请先恢复原 OpenList 服务地址与挂载目录，再重新校验" });
        this.emit(jobId, false);
        return this.repo.get(jobId);
      }
      const target = action === "verify" ? remotePath! : resolveRemotePath(config, rec.filePath, rec);
      remotePath = target;
      // Explicit restarts and unverifiable legacy inputs never inherit delete permission.
      cp = { source, destination: destinationKey(config, target), originals: {} };
    } else if (cp && job.error?.includes("后台上传失败") && action === "retry") {
      cp = {
        source: cp.source,
        destination: cp.destination,
        originals: cp.originals,
        cleanupBound: !!cp.cleanupBound,
      };
    }
    this.repo.update(jobId, {
      status: "queued",
      error: null,
      retryCount: 0,
      transfer: null,
      remotePath,
      checkpoint: cp
        ? {
            ...cp,
            partial: false,
            verifyOnly: action === "verify" || (action !== "continue" && !!cp.verifyOnly),
          }
        : null,
    });
    this.emit(jobId);
    this.enqueueJob(jobId);
    return this.repo.get(jobId);
  }

  private stopTimer(id: string) {
    if (this.timers.has(id)) this.services.clock.clearTimeout(this.timers.get(id));
    this.timers.delete(id);
  }

  private schedule(id: string, ms: number) {
    this.stopTimer(id);
    this.timers.set(
      id,
      this.services.clock.setTimeout(() => {
        this.timers.delete(id);
        if (!this.stopping && this.repo.get(id)?.status === "queued") this.enqueueJob(id);
      }, ms),
    );
  }

  async shutdown() {
    this.stopping = true;
    for (const id of this.timers.keys()) this.stopTimer(id);
    for (const c of this.running.values()) c.abort();
    await Promise.allSettled([...this.work, ...this.pending]);
  }

  cancel(jobId: string): UploadJob | null {
    const job = this.repo.get(jobId);
    if (!job || job.status === "ok" || job.status === "unconfirmed" || job.status === "cancelled") return job;
    this.queue = this.queue.filter((id) => id !== jobId);
    this.stopTimer(jobId);
    this.pending2faJobs.delete(jobId);
    this.running.get(jobId)?.abort();
    this.repo.update(jobId, { status: "cancelled", transfer: null, error: null });
    this.emit(jobId, job.status !== "failed");
    return this.repo.get(jobId);
  }

  private enqueueJob(id: string) {
    if (this.stopping || this.timers.has(id)) return;
    if (!this.queue.includes(id) && !this.running.has(id)) this.queue.push(id);
    this.pump();
  }

  private pump() {
    while (!this.stopping && this.running.size < UPLOAD_PUMP_CONCURRENCY && this.queue.length) {
      const id = this.queue.shift()!;
      if (this.running.has(id) || this.repo.get(id)?.status !== "queued") continue;
      const c = new AbortController();
      this.running.set(id, c);
      const promise = this.run(id, c.signal)
        .catch((err) => {
          if (!c.signal.aborted) this.failed(id, err);
        })
        .finally(() => {
          this.running.delete(id);
          this.work.delete(promise);
          if (!this.stopping && this.repo.get(id)?.status === "queued" && !this.timers.has(id))
            this.enqueueJob(id);
          this.pump();
        });
      this.work.add(promise);
    }
  }

  private failed(id: string, err: unknown) {
    const job = this.repo.get(id);
    if (!job || job.status === "cancelled" || job.status === "ok") return;
    const message = safeMessage(err);
    const cp = this.repo.checkpoint(id);
    const t = job.transfer;
    const base = { since: this.services.clock.iso(), bytes: t?.bytes ?? 0, total: t?.total ?? 0 };
    const auth = message.includes(OPENLIST_2FA_REQUIRED);
    if (auth) this.pending2faJobs.add(id);
    const ambiguous =
      err instanceof Unconfirmed ||
      message.includes(OPENLIST_TASK_TIMEOUT) ||
      message.includes("后台上传任务等待超时") ||
      message.includes("无法读取 OpenList 后台上传进度") ||
      cp?.verifyOnly ||
      (cp?.submitted && !(err instanceof PermanentFailure || err instanceof RetryLater));
    const count = job.retryCount + 1;
    const permanent =
      err instanceof PermanentFailure ||
      auth ||
      message.includes(OPENLIST_AUTH_FAILED) ||
      /源文件已删除|OpenList 后台上传|配置或文件缺失|令牌未配置|配额不足|空间不足|ENOSPC/.test(message);
    if (isDisconnected(err)) {
      this.repo.update(id, {
        status: "queued",
        error: "网络已断开，恢复后将自动继续",
        transfer: { ...base, phase: "offline" },
      });
      this.schedule(id, 10000);
    } else if ((ambiguous || (cp?.submitted && err instanceof RetryLater && count > MAX_RETRIES)) && !auth) {
      this.repo.update(id, {
        status: "unconfirmed",
        error: message,
        transfer: { ...base, phase: "unconfirmed" },
      });
    } else if (!permanent && count <= MAX_RETRIES) {
      const ms = Math.max(RETRY_DELAYS_MS[count - 1]!, err instanceof RetryLater ? err.delayMs : 0);
      this.repo.update(id, {
        status: "queued",
        retryCount: count,
        error: message + "；" + Math.ceil(ms / 1000) + " 秒后自动重试",
        transfer: { ...base, phase: "retrying", retryAt: this.services.clock.now() + ms },
      });
      this.schedule(id, ms);
    } else {
      this.repo.update(id, {
        status: "failed",
        retryCount: /源文件已删除|令牌未配置/.test(message) ? job.retryCount : count,
        error: message,
        transfer: null,
      });
    }
    this.emit(id);
  }

  private probes = new Map<string, Promise<void>>();
  private probe(config: OpenListConfig, token: string) {
    const key = config.serverUrl;
    let probe = this.probes.get(key);
    if (!probe) {
      probe = fetch(key, {
        method: "PROPFIND",
        headers: {
          Depth: "0",
          Authorization: "Basic " + Buffer.from(config.username + ":" + token).toString("base64"),
        },
        redirect: "error",
        signal: AbortSignal.timeout(8000),
      })
        .then(async (r) => {
          await r.body?.cancel();
        })
        .finally(() => this.probes.delete(key));
      this.probes.set(key, probe);
    }
    return probe;
  }

  private async run(jobId: string, signal: AbortSignal) {
    const job = this.repo.get(jobId)!;
    const config = await this.config();
    const token = await this.services.secretStore.get(OPENLIST_TOKEN_KEY);
    signal.throwIfAborted();
    const rec = this.services.recordings.get(job.recordingId);
    if (!rec || !config?.serverUrl) throw new PermanentFailure("配置或文件缺失");
    const file = rec.filePath;
    if (!file || !existsSync(file)) throw new PermanentFailure("源文件已删除，无法上传");
    if (!token) throw new PermanentFailure("OpenList 令牌未配置");
    if (rec.platform === "youtube" && existsSync(youtubeManifest(file)))
      throw new PermanentFailure("YouTube 分段尚未合并，请先重试处理后上传");
    const source = identity(file);
    const saved = this.repo.checkpoint(jobId);
    const remotePath =
      saved?.verifyOnly && !saved.session && !saved.task && job.remotePath
        ? job.remotePath
        : resolveRemotePath(config, file, rec);
    const destination = destinationKey(config, remotePath);
    if (!saved && (job.remotePath || job.progress))
      throw new Unconfirmed("旧版任务可能已提交，请核对原上传地址并重新校验");
    if (saved && (saved.source !== source || saved.destination !== destination))
      throw new PermanentFailure("源文件、账号或目标已变化，请核对后重新上传");
    if (job.transfer?.phase === "offline") {
      try {
        await this.probe(config, token);
      } catch (err) {
        // A timeout while reconnecting is not evidence that the network is back.
        if (
          isDisconnected(err) ||
          (err as Error).name === "TimeoutError" ||
          /^(EHOSTUNREACH|ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT)$/.test(
            (err as { cause?: { code?: string } }).cause?.code ?? "",
          )
        )
          throw Object.assign(new Error("网络尚未恢复"), { code: "ENETDOWN" });
        throw err;
      }
    }
    signal.throwIfAborted();
    const currentSettings = this.services.settings.load()?.openlist;
    if (
      !currentSettings ||
      currentSettings.username !== config.username ||
      currentSettings.serverUrl !== config.serverUrl ||
      currentSettings.directoryTemplate !== config.directoryTemplate ||
      this.services.recordings.get(job.recordingId)?.filePath !== file
    )
      throw new PermanentFailure("源文件、账号或目标已变化，请核对后重新上传");
    const checkpoint: UploadCheckpoint = saved ?? { source, destination, originals: {} };
    const resuming = !!(saved?.task || saved?.session || saved?.submitted || saved?.verifyOnly);
    const total = statSync(file).size;
    const clock = this.services.clock;
    const cloudRate = new CloudRate();
    let transfer: UploadTransfer = {
      phase: resuming ? "resuming" : "preparing",
      since: clock.iso(),
      bytes: 0,
      total,
    };
    this.repo.update(jobId, {
      status: "running",
      progress: resuming ? job.progress : 0,
      remotePath,
      error: null,
      checkpoint,
      transfer,
    });
    this.emit(jobId);
    let persisted = -Infinity,
      last = -1,
      previous = 0,
      start = clock.now(),
      speed = 0;
    const live = () => !signal.aborted;
    const persist = (pct: number, force = false) => {
      if (!live()) return;
      const progress = Math.max(0, Math.min(99, Math.floor(pct)));
      const now = clock.now();
      if (!force && (progress === last || (this.services.mode !== "fake" && now - persisted < 500))) return;
      last = progress;
      persisted = now;
      this.repo.update(jobId, { progress, transfer });
      this.emit(jobId);
    };
    const ctx: TransferContext = {
      signal,
      checkpoint,
      save: (patch) => {
        signal.throwIfAborted();
        Object.assign(checkpoint, patch);
        this.repo.update(jobId, { checkpoint });
      },
      report: (phase, bytes, cloudPercent, notice) => {
        if (!live()) return;
        const now = clock.now();
        const changed = phase !== transfer.phase;
        if (changed) {
          start = now;
          previous = bytes;
          speed = 0;
        }
        if (!changed && now - persisted < 500) return;
        if (cloudPercent !== undefined && (!Number.isFinite(cloudPercent) || cloudPercent < 0 || cloudPercent > 100))
          cloudPercent = undefined;
        const cloudSample = cloudRate.observe(phase === "cloud" ? cloudPercent : undefined, total, now);
        if (phase === "sending" && now > start) {
          const sample = (Math.max(0, bytes - previous) * 1000) / (now - start);
          speed = Math.round(speed ? speed * 0.7 + sample * 0.3 : sample);
          previous = bytes;
          start = now;
        }
        transfer = {
          phase,
          bytes,
          total,
          since: changed ? clock.iso() : transfer.since,
          ...(phase === "sending" && speed ? { speed, sampleAt: now } : cloudSample),
          ...(cloudPercent !== undefined ? { cloudPercent } : {}),
          ...(notice ? { notice } : {}),
        };
        persist(
          phase === "sending"
            ? Math.floor((bytes / Math.max(total, 1)) * 49)
            : phase === "cloud"
              ? 50 + (cloudPercent ?? 0) * 0.49
              : phase === "verifying"
                ? 99
                : job.progress,
          true,
        );
      },
    };
    await this.client.put(
      remotePath,
      file,
      config.username,
      token,
      (pct) => persist(pct),
      config.serverUrl,
      ctx,
    );
    signal.throwIfAborted();
    this.repo.update(jobId, { status: "ok", progress: 100, error: null, transfer: null, checkpoint: null });
    try {
      const current = job.deleteSourceAfterSuccess && checkpoint.cleanupBound ? await this.config() : null;
      if (
        current?.deleteSourceAfterUpload &&
        live() &&
        destinationKey(current, resolveRemotePath(current, file, rec)) === destination
      )
        await cleanupUploadedSources(
          this.services,
          (input) => this.warn(input),
          rec.id,
          file,
          checkpoint.originals,
        );
    } catch (err) {
      this.warn({
        level: "warning",
        source: "upload",
        message: "上传完成，本地清理失败：" + safeMessage(err),
        occurredAt: clock.iso(),
      });
    }
    this.emit(jobId);
  }

  private warn(input: Parameters<Services["alerts"]["create"]>[0]) {
    const data = this.services.alerts.create(input);
    this.services.events.emit({ type: "alert:created", data });
  }

  private emit(jobId: string, countFailure = true): void {
    const job = this.repo.get(jobId);
    if (!job) return;
    this.services.events.emit({ type: "upload:updated", data: job });
    if (
      countFailure &&
      (job.status === "failed" || job.status === "unconfirmed" || job.status === "cancelled")
    )
      this.failures++;
    if (job.status === "unconfirmed") {
      this.warn({
        level: "warning",
        source: "upload",
        message: "云端保存结果待确认，本地文件已保留。请到录制历史中重新校验。",
        occurredAt: this.services.clock.iso(),
      });
    }
    if (job.status === "failed" && !job.error?.includes(OPENLIST_2FA_REQUIRED)) {
      const recording = this.services.recordings.get(job.recordingId);
      void this.services.notifier.notify("upload_failed", recording?.roomId ?? job.recordingId, {
        platform: recording?.platform,
        title: recording?.roomName ?? recording?.streamTitle ?? job.recordingId,
      });
    }
  }
}
