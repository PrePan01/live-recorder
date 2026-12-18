import { Readable } from 'node:stream';
import { createReadStream, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { multipart } from './multipart.js';
import {
  PermanentFailure,
  RetryLater,
  Unconfirmed,
  retryDelay,
  isDisconnected,
  openSource,
  type TransferContext,
} from './transfer.js';
export interface WebDavClient {
  put(
    remotePath: string,
    localPath: string,
    username: string,
    token: string,
    onProgress: (pct: number) => void,
    serverUrl?: string,
    ctx?: TransferContext,
  ): Promise<void>;
  /** 提交 2FA 一次性码换取短期 API token。 */
  submit2fa?(
    root: string,
    username: string,
    password: string,
    otpCode: string,
  ): Promise<{ ok: boolean; message?: string }>;
  /** 该 root 是否需要 2FA 一次性码。 */
  needs2fa?(root: string): boolean;
}

import {
  DEFAULT_WEBDAV_OPTIONS,
  describeWaitCeiling,
  OPENLIST_AUTH_FAILED,
  OPENLIST_2FA_REQUIRED,
  OPENLIST_TASK_TIMEOUT,
  TaskWaitPolicy,
  throwIfAuthFailure,
  type OpenListTaskInfo,
  type WebDavClientOptions,
} from './policy.js';
export {
  OPENLIST_2FA_REQUIRED,
  OPENLIST_AUTH_FAILED,
  OPENLIST_TASK_TIMEOUT,
  TaskWaitPolicy,
} from './policy.js';

/** 真实 WebDAV 上传：PUT 直传 OpenList（HTTP 基本认证，令牌作密码）。 */
export class RealWebDavClient implements WebDavClient {
  private apiTokens = new Map<string, string | null>();
  private pending2fa = new Set<string>();

  private options: WebDavClientOptions;

  constructor(options: Partial<WebDavClientOptions> = {}) {
    this.options = { ...DEFAULT_WEBDAV_OPTIONS, ...options };
  }

  private accounts = new Map<string, string>();
  private selectAccount(root: string, user: string, password: string) {
    const key = createHash('sha256')
      .update(JSON.stringify([user, password]))
      .digest('hex');
    if (this.accounts.get(root) !== key) {
      this.apiTokens.delete(root);
      this.pending2fa.delete(root);
      this.accounts.set(root, key);
    }
  }
  private apiTarget(serverUrl: string, remotePath: string): { root: string; filePath: string } | null {
    try {
      const configured = new URL(serverUrl);
      const remote = new URL(remotePath);
      if (configured.origin !== remote.origin) return null;
      const davIndex = configured.pathname.indexOf('/dav');
      if (davIndex < 0) return null;
      const davPrefix = configured.pathname.slice(0, davIndex + 4);
      if (remote.pathname !== davPrefix && !remote.pathname.startsWith(`${davPrefix}/`)) return null;
      return {
        root: `${configured.origin}${configured.pathname.slice(0, davIndex)}`.replace(/\/+$/, ''),
        filePath: decodeURIComponent(remote.pathname.slice(davPrefix.length)) || '/',
      };
    } catch {
      return null;
    }
  }

  /** WebDAV 密码也是 OpenList 账号密码；无 2FA 时可换取短期 API JWT，仅缓存在内存。 */
  private async apiToken(
    root: string,
    username: string,
    password: string,
    signal?: AbortSignal,
  ): Promise<string | null> {
    this.selectAccount(root, username, password);
    if (this.apiTokens.has(root)) return this.apiTokens.get(root) ?? null;
    try {
      const res = await fetch(`${root}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password }),
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000),
      });
      if (!res.ok) await res.body?.cancel();
      const payload = res.ok ? ((await res.json()) as { code?: number; data?: { token?: string } }) : null;
      const code = res.ok ? payload?.code : res.status;
      if (code === 402) this.pending2fa.add(root);
      // Cache only a known challenge or explicit lack of API support.
      if (code === 402 || code === 404 || code === 405) {
        this.apiTokens.set(root, null);
        return null;
      }
      if (code === 429) throw new RetryLater('登录被限流（429）', retryDelay(res));
      if (code && code >= 400 && code < 500 && code !== 408)
        throw new PermanentFailure(OPENLIST_AUTH_FAILED + '（登录 ' + code + '）');
      const token = payload?.data?.token;
      if (code !== 200 || typeof token !== 'string' || !token)
        throw new RetryLater('OpenList 登录服务暂不可用（' + (code ?? res.status) + '）', retryDelay(res));
      this.apiTokens.set(root, token);
      return token;
    } catch (err) {
      signal?.throwIfAborted();
      if (isDisconnected(err) || err instanceof RetryLater || err instanceof PermanentFailure) throw err;
      throw new RetryLater('OpenList 登录暂时失败，请检查网络与服务地址');
    }
  }

  /** 提交 2FA 一次性码换取短期 API token；成功缓存并清除待验证标记，返回是否成功。 */
  async submit2fa(
    root: string,
    username: string,
    password: string,
    otpCode: string,
  ): Promise<{ ok: boolean; message?: string }> {
    this.selectAccount(root, username, password);
    if (!otpCode || !otpCode.trim()) {
      return { ok: false, message: '请输入 2FA 一次性验证码' };
    }
    try {
      const res = await fetch(`${root}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password, otp_code: otpCode.trim() }),
        signal: AbortSignal.timeout(15_000),
      });
      const payload = (await res.json()) as {
        code?: number;
        message?: string;
        data?: { token?: string };
      };
      if (payload.code === 200 && typeof payload.data?.token === 'string') {
        this.apiTokens.set(root, payload.data.token);
        this.pending2fa.delete(root);
        return { ok: true };
      }
      return {
        ok: false,
        message: payload.message || `OpenList 2FA 验证失败（HTTP ${res.status}）`,
      };
    } catch {
      return { ok: false, message: '无法连接 OpenList，请检查服务地址与网络' };
    }
  }

  /** 该 root 是否需要 2FA 一次性码（最近一次登录被 402 拒绝）。 */
  needs2fa(root: string): boolean {
    return this.pending2fa.has(root);
  }

  private async ensureParentCollections(
    remotePath: string,
    authorization: string,
    serverUrl: string | undefined,
    signal: AbortSignal,
  ): Promise<void> {
    const target = new URL(remotePath);
    const parentParts = target.pathname.split('/').filter(Boolean).slice(0, -1);
    const baseParts = serverUrl ? new URL(serverUrl).pathname.split('/').filter(Boolean) : [];
    const parts = parentParts.slice(baseParts.length);
    let pathname = baseParts.length > 0 ? `/${baseParts.join('/')}` : '';
    for (const part of parts) {
      pathname += `/${part}`;
      const collection = new URL(target.origin);
      collection.pathname = pathname;
      const url = collection.toString().replace(/\/$/, '');
      const res = await fetch(url, {
        method: 'MKCOL',
        headers: { Authorization: authorization },
        signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
      });
      // 405 是 WebDAV 对“目录已存在”的标准响应；2xx 表示创建成功。
      await res.body?.cancel();
      if (res.status === 429) throw new RetryLater('目录创建被限流（429）', retryDelay(res));
      if (res.status === 507) throw new PermanentFailure('云端空间不足（507）');
      throwIfAuthFailure(res, '创建目录');
      if (!res.ok && res.status !== 405) throw new Error(`WebDAV MKCOL ${res.status}`);
    }
  }

  private async poll(
    root: string,
    token: string,
    id: string,
    size: number,
    progress: (n: number) => void,
    ctx: TransferContext,
  ) {
    const opts = this.options;
    const wait = new TaskWaitPolicy(
      opts.taskStallTimeoutMs,
      opts.taskStallGraceMs,
      opts.taskVerifyIntervalMs,
    );
    let failures = 0,
      last = -1;
    const started = Date.now();
    while (Date.now() - started < opts.taskPollTimeoutMs) {
      await delay(opts.taskPollIntervalMs, undefined, { signal: ctx.signal });
      try {
        const res = await fetch(root + '/api/task/upload/info?tid=' + encodeURIComponent(id), {
          method: 'POST',
          headers: { Authorization: token },
          signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(20000)]),
        });
        const json = (await res.json()) as { code: number; data?: OpenListTaskInfo };
        if (res.status === 401 || json.code === 401) this.apiTokens.delete(root);
        const task = json.data;
        if (ctx.checkpoint.verifyOnly && (res.status === 404 || json.code === 404))
          throw new Unconfirmed('后台任务已过期');
        if (!res.ok || json.code !== 200 || !task || task.id !== id)
          throw new Error('无法读取 OpenList 后台上传进度');
        failures = 0;
        const pct = Math.min(100, Math.max(0, Number(task.progress) || 0));
        if (task.state === 'succeeded' || task.state === 2) {
          if (task.error) throw new Unconfirmed('云端任务同时返回成功和错误，请核对保存结果');
          if (task.total_bytes !== undefined && task.total_bytes !== size)
            throw new Unconfirmed('云端大小与本地文件不一致');
          progress(100);
          return;
        }
        if (task.error || ['failed', 'canceled', 'cancelled', 4, 7].includes(task.state)) {
          throw new PermanentFailure('OpenList 后台上传失败：' + (task.error || task.status || task.state));
        }
        ctx.report(
          pct >= 100 ? 'verifying' : 'cloud',
          size,
          Number.isFinite(task.progress) ? pct : undefined,
        );
        progress(Math.min(99, 50 + Math.floor(pct * 0.49)));
        wait.observe(pct !== last);
        last = pct;
        if (wait.exhausted || ctx.checkpoint.verifyOnly)
          throw new Unconfirmed(OPENLIST_TASK_TIMEOUT + '，文件可能仍在写入');
      } catch (err) {
        ctx.signal.throwIfAborted();
        if (err instanceof PermanentFailure || err instanceof Unconfirmed || isDisconnected(err)) throw err;
        if (++failures >= 10) throw new Unconfirmed('无法读取 OpenList 后台上传进度，请重新校验');
      }
    }
    throw new Unconfirmed(OPENLIST_TASK_TIMEOUT + '，等待超过' + describeWaitCeiling(opts.taskPollTimeoutMs));
  }

  // Verification never sends the file again. A matching length alone does not identify its contents.
  private async verify(url: string, file: string, authorization: string, ctx: TransferContext) {
    const size = statSync(file).size;
    ctx.report('verifying', size);
    const controller = new AbortController();
    const signal = AbortSignal.any([ctx.signal, controller.signal]);
    const alarm = (ms: number) =>
      setTimeout(() => controller.abort(new Unconfirmed('远端校验超时，请重新校验')), ms).unref();
    const remote = createHash('sha256');
    let bytes = 0;
    let timer = alarm(this.options.verifyTimeoutMs);
    try {
      const response = await fetch(url, {
        method: 'GET',
        headers: { Authorization: authorization },
        redirect: 'error',
        signal,
      });
      if (response.status !== 200 || !response.body) {
        await response.body?.cancel();
        throw new Unconfirmed('无法读取远端文件，请核对云端保存结果');
      }
      clearTimeout(timer);
      timer = alarm(this.options.responseTimeoutMs);
      for await (const part of response.body) {
        if (!part.length) continue;
        timer.refresh();
        bytes += part.length;
        if (bytes > size) throw new Unconfirmed('云端大小与本地文件不一致');
        remote.update(part);
      }
      if (bytes !== size) throw new Unconfirmed('云端大小与本地文件不一致');
    } catch (error) {
      signal.throwIfAborted();
      throw error;
    } finally {
      clearTimeout(timer);
    }
    const local = createHash('sha256');
    for await (const part of openSource(file, ctx.checkpoint.source, ctx.signal)) local.update(part);
    if (!remote.digest().equals(local.digest()))
      throw new Unconfirmed('云端内容与本地文件不一致，请核对后决定是否重新上传');
  }

  async put(
    remotePath: string,
    localPath: string,
    username: string,
    password: string,
    progress: (pct: number) => void,
    serverUrl?: string,
    ctx: TransferContext = {
      signal: new AbortController().signal,
      checkpoint: {},
      save(patch) {
        Object.assign(this.checkpoint, patch);
      },
      report() {},
    },
  ): Promise<void> {
    const { checkpoint: cp, signal } = ctx;
    signal.throwIfAborted();
    let size: number;
    try {
      size = statSync(localPath).size;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT')
        throw new PermanentFailure('源文件已删除，无法上传');
      throw err;
    }
    const auth = 'Basic ' + Buffer.from(username + ':' + password).toString('base64');
    const target = serverUrl ? this.apiTarget(serverUrl, remotePath) : null;
    if (!cp.submitted && !cp.session && !cp.task && !cp.verifyOnly)
      await this.ensureParentCollections(remotePath, auth, serverUrl, signal);
    if (cp.verifyOnly && !cp.task && !cp.session) {
      await this.verify(remotePath, localPath, auth, ctx);
      progress(100);
      return;
    }
    const useApi =
      cp.session ||
      cp.task ||
      this.options.taskApiEnabled ||
      (this.options.multipartEnabled && size >= this.options.multipartThresholdBytes);
    const token = target && useApi ? await this.apiToken(target.root, username, password, signal) : null;
    signal.throwIfAborted();
    if (target && useApi && this.needs2fa(target.root)) throw new Error(OPENLIST_2FA_REQUIRED);
    if (cp.task) {
      if (!target || !token) throw new Unconfirmed('无法查询原上传任务，请检查账号');
      ctx.report('resuming', size);
      try {
        return await this.poll(target.root, token, cp.task, size, progress, ctx);
      } catch (err) {
        if (!cp.verifyOnly || !(err instanceof Unconfirmed) || !err.message.includes('过期')) throw err;
        await this.verify(remotePath, localPath, auth, ctx);
        progress(100);
        return;
      }
    }
    if (cp.session && (!target || !token)) throw new Unconfirmed('无法读取原分片会话，请检查账号');
    if (!cp.session && cp.submitted) throw new Unconfirmed('文件已发送，尚未确认云端保存结果');
    if (
      target &&
      token &&
      (cp.session || (this.options.multipartEnabled && size >= this.options.multipartThresholdBytes))
    ) {
      try {
        if (await multipart(target, localPath, token, this.options, progress, ctx)) return;
      } catch (err) {
        if ((err as Error).message?.includes('401')) this.apiTokens.delete(target.root);
        if (cp.verifyOnly && err instanceof Unconfirmed && err.message.includes('过期')) {
          await this.verify(remotePath, localPath, auth, ctx);
          progress(100);
          return;
        }
        throw err;
      }
    }
    if (cp.verifyOnly || cp.submitted) throw new Unconfirmed('文件已发送，尚未确认云端保存结果');
    const api = target && token && this.options.taskApiEnabled ? target : null;
    const controller = new AbortController();
    const active = AbortSignal.any([controller.signal, signal]);
    const opts = this.options;
    let closed = false;
    let timer: ReturnType<typeof setTimeout>;
    const arm = (ms: number, message: string) => {
      clearTimeout(timer);
      if (!closed) timer = setTimeout(() => controller.abort(new Error(message)), ms).unref();
    };
    arm(Math.max(100, opts.uploadIdleTimeoutMs), 'WebDAV 上传数据长时间停滞');
    let bytes = 0,
      last = -1;
    let file: ReturnType<typeof createReadStream> | undefined;
    const notice = size >= opts.multipartThresholdBytes ? '未使用分片，本次为整文件上传' : undefined;
    async function* stream() {
      if (closed) return;
      file = openSource(localPath, cp.source, active);
      for await (const part of file) {
        bytes += part.length;
        if (bytes > size) throw new PermanentFailure('源文件已变化');
        arm(opts.uploadIdleTimeoutMs, 'WebDAV 上传数据长时间停滞');
        ctx.report('sending', bytes, undefined, notice);
        const pct = Math.min(api ? 49 : 99, Math.floor((bytes / Math.max(1, size)) * (api ? 50 : 100)));
        if (pct !== last) {
          last = pct;
          progress(pct);
        }
        if (bytes === size) {
          ctx.save({ submitted: true });
          arm(opts.responseTimeoutMs, 'WebDAV 服务端确认超时');
        }
        yield part;
      }
      if (bytes !== size) throw new PermanentFailure('源文件读取不完整');
      ctx.report('verifying', size);
    }
    try {
      const headers: Record<string, string> = {
        Authorization: api ? token! : auth,
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(size),
      };
      if (api)
        Object.assign(headers, {
          'File-Path': encodeURIComponent(api.filePath),
          'As-Task': 'true',
          Overwrite: 'true',
          'Last-Modified': String(statSync(localPath).mtimeMs),
        });
      const res = await fetch(api ? api.root + '/api/fs/put' : remotePath, {
        method: 'PUT',
        headers,
        body: Readable.from(stream()),
        duplex: 'half',
        signal: active,
        redirect: 'error',
      });
      if (res.status === 401 && target) this.apiTokens.delete(target.root);
      if (res.status === 507) {
        ctx.save({ submitted: false });
        throw new PermanentFailure('云端空间不足（507）');
      }
      if (res.status === 429) {
        ctx.save({ submitted: false });
        throw new RetryLater('服务端限流（429）', retryDelay(res));
      }
      if (res.status >= 400 && res.status < 500 && res.status !== 408) {
        ctx.save({ submitted: false });
        throwIfAuthFailure(res, 'WebDAV PUT');
        throw new PermanentFailure('WebDAV PUT ' + res.status);
      }
      if (!api) {
        if (!res.ok && !cp.submitted) throw new Error('WebDAV PUT ' + res.status);
        if (
          ![200, 201, 204].includes(res.status) ||
          /text\/html|application\/json/i.test(res.headers.get('content-type') ?? '') ||
          bytes !== size
        )
          throw new Unconfirmed('WebDAV PUT ' + res.status + '，云端保存结果待确认');
        // Proxies sometimes send a JSON error or an HTML sign-in page as text/plain.
        // Accept only an empty reply or a short standard DAV status phrase.
        let reply = '';
        if (res.body)
          for await (const part of res.body) {
            if (reply.length + part.length > 64) throw new Unconfirmed('WebDAV 回执异常，请重新校验');
            reply += Buffer.from(part).toString('utf8');
          }
        if (!/^(OK|Created|No Content)?$/i.test(reply.trim()))
          throw new Unconfirmed('WebDAV 回执异常，请重新校验');
        progress(100);
        return;
      }
      const data = (await res.json()) as {
        code: number;
        message?: string;
        data?: { task?: OpenListTaskInfo };
      };
      if (data.code === 401) this.apiTokens.delete(api.root);
      if (!res.ok || data.code !== 200 || !data.data?.task?.id) {
        const message = 'OpenList 创建上传任务失败：' + (data.message || data.code || res.status);
        if (data.code === 429) {
          ctx.save({ submitted: false });
          throw new RetryLater('服务端限流（429）', retryDelay(res));
        }
        if ([401, 403, 413, 507].includes(data.code)) {
          ctx.save({ submitted: false });
          throw new PermanentFailure(message + ' (' + data.code + ')');
        }
        throw new Error(message);
      }
      if (bytes !== size) throw new Unconfirmed('服务端提前返回成功，文件尚未发送完整');
      ctx.save({ task: data.data.task.id, submitted: true });
      progress(50);
      ctx.report('cloud', size);
      clearTimeout(timer!);
      return await this.poll(api.root, token!, data.data.task.id, size, progress, ctx);
    } catch (e) {
      signal.throwIfAborted();
      if (
        e instanceof PermanentFailure ||
        e instanceof Unconfirmed ||
        e instanceof RetryLater ||
        isDisconnected(e)
      )
        throw e;
      if (cp.submitted) throw new Unconfirmed('文件已发送，云端保存结果待确认：' + (e as Error).message);
      throw e;
    } finally {
      closed = true;
      clearTimeout(timer!);
      file?.destroy();
    }
  }
}
