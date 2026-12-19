import { closeSync, createReadStream, fstatSync, openSync, statSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { createHash } from 'node:crypto';
import type { UploadTransfer } from '../../types/upload.js';

export interface UploadCheckpoint {
  source: string;
  destination: string;
  originals: Record<string, string>;
  cleanupBound?: boolean;
  session?: string | null;
  sessionPath?: string;
  attempt?: number;
  chunkSize?: number;
  task?: string | null;
  submitted?: boolean;
  partial?: boolean;
  verifyOnly?: boolean;
}

export interface TransferContext {
  checkpoint: Partial<UploadCheckpoint>;
  signal: AbortSignal;
  save(change: Partial<UploadCheckpoint>): void;
  report(phase: UploadTransfer['phase'], bytes: number, cloudPercent?: number, notice?: string): void;
}

// The first storage sample may already include work done during local sending
// or before a resume. Only measure subsequent increases in this attempt.
export class CloudRate {
  private baseline: { percent: number; at: number } | undefined;
  private speed = 0;

  observe(percent: number | undefined, total: number, now: number) {
    const prev = this.baseline;
    if (percent === undefined || !Number.isFinite(percent) || percent < 0 || percent >= 100 || total <= 0) {
      this.baseline = undefined;
      this.speed = 0;
      return;
    }
    if (!prev || percent < prev.percent || now < prev.at) {
      this.baseline = { percent, at: now };
      this.speed = 0;
      return;
    }
    // Identical polls must not extend the lifetime of a stale speed sample.
    const elapsed = now - prev.at;
    if (elapsed >= 10_000) {
      this.speed = 0;
      // Wait for the first change before starting a new interval, otherwise
      // one large jump after a long stall looks like a burst at line speed.
      if (percent > prev.percent) this.baseline = { percent, at: now };
      return;
    }
    if (percent > prev.percent && elapsed >= 500) {
      const deltaBytes = (total * (percent - prev.percent)) / 100;
      const rate = (deltaBytes * 1000) / elapsed;
      this.speed = this.speed ? this.speed * 0.7 + rate * 0.3 : rate;
      this.baseline = { percent, at: now };
    }
    const speed = Math.round(this.speed);
    if (speed > 0 && this.baseline) return { speed, sampleAt: this.baseline.at };
  }
}

export class Unconfirmed extends Error {}
export class PermanentFailure extends Error {}
export class RetryLater extends Error {
  constructor(
    message: string,
    readonly delayMs = 0,
  ) {
    super(message);
  }
}

export function identity(path: string, fd?: number) {
  const st = fd === undefined ? statSync(path, { bigint: true }) : fstatSync(fd, { bigint: true });
  if (!st.isFile()) throw new PermanentFailure('源文件不可用');
  return createHash('sha256')
    .update([path, st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join('\0'))
    .digest('hex');
}

// Check the actual descriptor used by the stream, including after login and
// directory preparation. A later path replacement cannot redirect its reads.
export function openSource(
  path: string,
  expected: string | undefined,
  signal: AbortSignal,
  range?: { start: number; end: number },
) {
  signal.throwIfAborted();
  const fd = openSync(path, 'r');
  try {
    if (expected && identity(path, fd) !== expected)
      throw new PermanentFailure('源文件已变化，请核对后重新上传');
    return createReadStream(path, { fd, signal, ...range, highWaterMark: 256 * 1024 });
  } catch (err) {
    closeSync(fd);
    throw err;
  }
}

export function isDisconnected(error: unknown) {
  const e = error as { code?: string; cause?: { code?: string } };
  const code = e?.cause?.code ?? e?.code;
  if (code === 'EAI_AGAIN' || code === 'ENETDOWN' || code === 'ENETUNREACH') return true;
  if (!code || !/^(EHOSTUNREACH|ENOTFOUND|ETIMEDOUT|ECONNRESET|UND_ERR_CONNECT_TIMEOUT)$/.test(code))
    return false;
  try {
    return !Object.values(networkInterfaces()).some((list) =>
      list?.some((a) => !a.internal && !a.address.startsWith('fe80:') && !a.address.startsWith('169.254.')),
    );
  } catch {
    return false;
  }
}

export function retryDelay(response: Response) {
  const value = response.headers.get('retry-after');
  if (!value) return 0;
  const ms = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
  return Number.isFinite(ms) ? Math.max(0, Math.min(ms, 86400000)) : 0;
}

export function safeMessage(error: unknown) {
  return (error instanceof Error ? error.message : '上传失败')
    .replace(/(Bearer|Basic)\s+[^\s]+/gi, '$1 ***')
    .replace(/(https?:\/\/)[^/\s]+@/gi, '$1***@')
    .replace(/(https?:\/\/[^?\s]+)\?\S+/gi, '$1?***')
    .replace(
      /((?:token|password|authorization|otp_code|signature|secret)["']?\s*[:=]\s*["']?)[^\s"',}]+/gi,
      '$1***',
    )
    .slice(0, 1000);
}
