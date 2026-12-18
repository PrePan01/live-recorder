import { createReadStream, statSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import {
  identity,
  openSource,
  isDisconnected,
  PermanentFailure,
  RetryLater,
  retryDelay,
  Unconfirmed,
  type TransferContext,
} from './transfer.js';

interface Snapshot {
  upload_id: string;
  path?: string;
  state: string;
  size: number;
  chunk_size: number;
  total_chunks: number;
  received: [number, number][];
  received_bytes: number;
  storage_progress?: number;
  attempt?: number;
  error?: string;
}
interface Options {
  multipartChunkSizeBytes: number;
  multipartConcurrency: number;
  uploadIdleTimeoutMs: number;
  responseTimeoutMs: number;
  taskPollIntervalMs: number;
  taskStallTimeoutMs: number;
  taskStallGraceMs: number;
}
class MissingSession extends Error {}
class Unsupported extends Error {}

// A response can have HTTP 200 and still carry an OpenList error code.
async function parse(res: Response, operation: string): Promise<Snapshot> {
  const json = (await res.json().catch(() => null)) as {
    code?: number;
    message?: string;
    data?: Snapshot;
  } | null;
  const code = res.ok ? Number(json?.code) : res.status;
  const message =
    'OpenList 分片上传（' + operation + ' ' + (code || res.status) + '）' + (json?.message ?? '');
  if (
    operation === 'init' &&
    (code === 404 || code === 405 || (code === 403 && /multipart upload is disabled/i.test(message)))
  )
    throw new Unsupported();
  if (code === 404) throw new MissingSession(message);
  if (code === 401 || code === 403 || code === 507 || code === 413) throw new PermanentFailure(message);
  if (code === 429 || code === 409) throw new RetryLater(message, retryDelay(res));
  // OpenList also returns the authoritative failed snapshot with business code 400.
  if (
    code === 400 &&
    json?.data?.upload_id &&
    ['failed_permanent', 'failed_retriable', 'aborted'].includes(json.data.state)
  )
    return json.data;
  if (code !== 200 || !json?.data?.upload_id) throw new Error(message);
  return json.data;
}

export async function multipart(
  target: { root: string; filePath: string },
  local: string,
  auth: string,
  options: Options,
  progress: (pct: number) => void,
  ctx: TransferContext,
): Promise<boolean> {
  const size = statSync(local).size;
  const { signal, checkpoint: cp } = ctx;
  const base = target.root + '/api/fs/multipart/';
  const headers = { Authorization: auth };
  const source = cp.source ?? identity(local);
  const check = () => {
    signal.throwIfAborted();
    if (identity(local) !== source) throw new PermanentFailure('上传期间源文件已变化，请检查文件后重新上传');
  };
  const request = async (op: 'init' | 'status' | 'complete', id = '', active = signal) => {
    active.throwIfAborted();
    const res = await fetch(base + op + (op === 'status' ? '?upload_id=' + encodeURIComponent(id) : ''), {
      method: op === 'status' ? 'GET' : 'POST',
      headers:
        op === 'init'
          ? {
              ...headers,
              'File-Path': encodeURIComponent(target.filePath),
              'X-File-Size': String(size),
              'X-Chunk-Size': String(options.multipartChunkSizeBytes),
              Overwrite: 'true',
              'Content-Type': 'application/octet-stream',
            }
          : { ...headers, 'X-Upload-Id': id },
      signal: AbortSignal.any([
        active,
        AbortSignal.timeout(op === 'complete' ? options.responseTimeoutMs : 20000),
      ]),
    });
    const snap = await parse(res, op);
    if (id && snap.upload_id !== id) throw new Unconfirmed('分片会话不匹配');
    return snap;
  };
  let snap: Snapshot | undefined;
  let notice: string | undefined;
  if (cp.session) {
    ctx.report('resuming', 0);
    try {
      snap = await request('status', cp.session);
    } catch (e) {
      if (!(e instanceof MissingSession)) throw e;
      if (cp.submitted || cp.verifyOnly) throw new Unconfirmed('原会话已过期，无法确认云端保存结果');
      ctx.save({ session: null });
      notice = '原会话已过期，正在重新上传';
    }
  }
  if (!snap) {
    if (cp.verifyOnly || cp.submitted) throw new Unconfirmed('没有可核验的分片会话');
    try {
      snap = await request('init');
    } catch (e) {
      if (e instanceof Unsupported) return false;
      throw e;
    }
  }
  const id = snap.upload_id,
    chunk = snap.chunk_size,
    count = snap.total_chunks;
  // Accounts may be rooted in a server-side subdirectory. Bind the exact resolved
  // path to the session so subsequent status calls cannot silently switch roots.
  const resolvedPath = cp.session && cp.sessionPath ? cp.sessionPath : snap.path;
  if (resolvedPath && !resolvedPath.endsWith(target.filePath)) throw new Unconfirmed('分片目标路径不匹配');
  if (!cp.session && (snap.received_bytes > 0 || snap.state === 'completed'))
    throw new Unconfirmed('已有同名上传，无法确认原文件，请先核对云端内容');
  const validateIdentity = (s: Snapshot) => {
    if (
      s.upload_id !== id ||
      (s.path !== undefined && s.path !== resolvedPath) ||
      s.size !== size ||
      !Number.isSafeInteger(chunk) ||
      chunk <= 0 ||
      chunk > options.multipartChunkSizeBytes ||
      s.chunk_size !== chunk ||
      (cp.session && cp.chunkSize !== chunk) ||
      count !== Math.ceil(size / chunk) ||
      s.total_chunks !== count
    )
      throw new Unconfirmed('服务端返回的文件或分片大小不匹配');
  };
  const validate = (s: Snapshot, initial = false) => {
    validateIdentity(s);
    if (s.state === 'completed' && (s.error || s.received_bytes !== size))
      throw new Unconfirmed('云端完成回执与本地大小不一致');
    if (s.state === 'failed_permanent' || s.state === 'aborted')
      throw new PermanentFailure('OpenList 后台上传失败：' + (s.error || s.state));
    if (s.state === 'failed_retriable' && !initial) {
      if (!cp.verifyOnly) ctx.save({ submitted: false });
      throw new RetryLater('云端写入中断，需要重新上传：' + (s.error || s.state));
    }
  };
  validate(snap, true);
  const refill = snap.state === 'failed_retriable';
  if (refill || (cp.attempt !== undefined && cp.attempt !== snap.attempt))
    notice = '服务端已重置分片，正在按新进度上传';
  if (snap.state === 'completed') {
    progress(100);
    return true;
  }
  const received = new Set<number>();
  for (const [a, b] of snap.received ?? []) {
    if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b) || a < 0 || b < a || b >= count)
      throw new Unconfirmed('分片范围无效');
    for (let i = a; i <= b; i++) received.add(i);
  }
  const length = (i: number) => Math.min(chunk, size - i * chunk);
  let bytes = Array.from(received).reduce((n, i) => n + length(i), 0);
  if (bytes !== snap.received_bytes || (refill ? bytes !== 0 : snap.state !== 'receiving'))
    throw new Unconfirmed('服务端未能确认已接收的分片');
  if (cp.verifyOnly) {
    if (bytes < size) {
      ctx.save({ partial: true, submitted: true });
      throw new Unconfirmed('已确认缺片，可继续上传');
    }
    throw new Unconfirmed('云端尚未确认完成，请稍后重新校验');
  }
  ctx.save({
    session: id,
    ...(resolvedPath ? { sessionPath: resolvedPath } : {}),
    ...(snap.attempt !== undefined ? { attempt: snap.attempt } : {}),
    chunkSize: chunk,
    partial: false,
    submitted: bytes === size,
  });
  const sendProgress = () => {
    ctx.report('sending', bytes, undefined, notice);
    progress(Math.min(49, Math.floor((bytes / size) * 49)));
  };
  sendProgress();
  const stop = new AbortController();
  const send = async (i: number) => {
    for (let attempt = 0; ; attempt++) {
      check();
      stop.signal.throwIfAborted();
      const timer = new AbortController();
      const active = AbortSignal.any([signal, stop.signal, timer.signal]);
      const start = i * chunk;
      let file: ReturnType<typeof createReadStream> | undefined;
      let closed = false;
      let alarm: ReturnType<typeof setTimeout>;
      function arm(ms: number) {
        clearTimeout(alarm);
        if (!closed && !active.aborted)
          alarm = setTimeout(() => timer.abort(new Error('分片上传长时间无进展')), ms).unref();
      }
      arm(options.uploadIdleTimeoutMs);
      async function* body() {
        if (closed) return;
        file = openSource(local, source, active, { start, end: start + length(i) - 1 });
        for await (const part of file) {
          arm(options.uploadIdleTimeoutMs);
          yield part;
        }
        if (file.bytesRead !== length(i)) throw new PermanentFailure('分片读取不完整，源文件可能已变化');
        arm(options.responseTimeoutMs);
      }
      try {
        const res = await fetch(base + 'chunk', {
          method: 'PUT',
          headers: {
            ...headers,
            'X-Upload-Id': id,
            'X-Chunk-Index': String(i),
            'Content-Length': String(length(i)),
          },
          body: body(),
          duplex: 'half',
          signal: active,
        });
        const current = await parse(res, 'chunk');
        validate(current);
        if (current.attempt !== snap?.attempt) throw new RetryLater('云端传输已重新开始，需要重新核对分片');
        if (!current.received?.some(([a, b]) => a <= i && i <= b) && current.state !== 'completed')
          throw new Error('服务端尚未确认当前分片');
        bytes += length(i);
        sendProgress();
        return;
      } catch (e) {
        if (
          signal.aborted ||
          stop.signal.aborted ||
          e instanceof PermanentFailure ||
          e instanceof MissingSession ||
          e instanceof Unconfirmed ||
          isDisconnected(e) ||
          attempt >= 2 ||
          (e instanceof RetryLater && (e.delayMs > 5000 || e.message.includes('重新')))
        )
          throw e;
        await delay(Math.max(500 * 2 ** attempt, e instanceof RetryLater ? e.delayMs : 0), undefined, {
          signal: AbortSignal.any([signal, stop.signal]),
        });
      } finally {
        closed = true;
        clearTimeout(alarm!);
        file?.destroy();
      }
    }
  };
  const pending: number[] = [];
  for (let i = 0; i < count; i++) if (!received.has(i)) pending.push(i);
  // A failed attempt has discarded its old window. Only chunk zero can start
  // a new attempt, so wait for that acknowledgement before starting siblings.
  // A final-batch transport error cannot tell us whether the server committed.
  // Keep submitted set across backoff so only the original session may be queried.
  const recoverBatch = (err: unknown): never => {
    if (
      cp.submitted &&
      !signal.aborted &&
      !isDisconnected(err) &&
      !(
        err instanceof PermanentFailure ||
        err instanceof Unconfirmed ||
        err instanceof MissingSession ||
        err instanceof RetryLater
      )
    )
      throw new RetryLater('末批分片确认中断，将查询原会话后继续');
    throw err;
  };
  if (refill) {
    if (count === 1) ctx.save({ submitted: true });
    await send(0).catch(recoverBatch);
    pending.shift();
  }
  // Keep parallel requests within the server's receiving window.
  const width = Math.max(1, Math.min(4, options.multipartConcurrency));
  for (let offset = 0; offset < pending.length; offset += width) {
    const batch = pending.slice(offset, offset + width);
    if (offset + width >= pending.length) ctx.save({ submitted: true });
    const work = batch.map(send);
    try {
      await Promise.all(work);
    } catch (e) {
      stop.abort();
      await Promise.allSettled(work);
      recoverBatch(e);
    }
  }
  check();
  ctx.save({ submitted: true });
  ctx.report('cloud', size);
  // Some servers hold /complete until the storage driver finishes. These
  // optional reads never decide success, change checkpoints or retry a write.
  const observeStorage = async (active: AbortSignal) => {
    while (!active.aborted) {
      await delay(options.taskPollIntervalMs, undefined, { signal: active });
      const status = await request('status', id, active);
      if (active.aborted) return;
      validateIdentity(status);
      if (status.error || status.attempt !== snap.attempt || status.state === 'completed' ||
          status.state === 'aborted' || status.state.startsWith('failed')) return;
      const pct = status.storage_progress;
      if (typeof pct !== 'number' || !Number.isFinite(pct) || pct < 0 || pct > 100) return;
      ctx.report('cloud', size, pct);
      if (pct === 100) return;
    }
  };
  const complete = async () => {
    const end = new AbortController();
    const active = AbortSignal.any([signal, end.signal]);
    // Unsupported, throttled or unavailable status: fall back to the original receipt.
    void observeStorage(active).catch(() => undefined);
    try {
      return await request('complete', id);
    } finally {
      end.abort();
    }
  };
  let last = -1,
    changed = Date.now(),
    failures = 0;
  for (let step = 0; ; step++) {
    try {
      const status = await (step === 0 ? complete() : request('status', id));
      validate(status);
      if (status.state === 'completed') {
        progress(100);
        return true;
      }
      const pct = status.storage_progress;
      if (typeof pct === 'number' && pct > last) {
        changed = Date.now();
        last = pct;
      }
      ctx.report('cloud', size, pct);
      failures = 0;
    } catch (e) {
      signal.throwIfAborted();
      if (
        e instanceof PermanentFailure ||
        e instanceof Unconfirmed ||
        e instanceof RetryLater ||
        isDisconnected(e)
      )
        throw e;
      if (++failures >= 3) throw new Unconfirmed('分片已发送，云端保存结果待确认');
    }
    if (Date.now() - changed > options.taskStallTimeoutMs + options.taskStallGraceMs)
      throw new Unconfirmed('云端保存结果待确认');
    await delay(options.taskPollIntervalMs, undefined, { signal });
  }
}
