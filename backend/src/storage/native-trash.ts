import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { access, constants, lstat } from 'node:fs/promises';
import path from 'node:path';
import { matchesFingerprint } from './recording-files.js';

/**
 * `not_attempted` means the helper verified the request but deliberately never
 * touched the file (a precheck failed or an earlier file in the group was not
 * moved). It must never be reported as moved, missing or failed.
 */
export type TrashMoveStatus =
  | 'moved'
  | 'failed'
  | 'missing'
  | 'unsupported'
  | 'unconfirmed'
  | 'not_attempted';

export interface TrashMoveRequest {
  path: string;
  fingerprint: string | null;
}

export interface TrashMoveResult {
  path: string;
  status: TrashMoveStatus;
  trashPath?: string;
  reason?: string;
}

export interface NativeTrash {
  availability(): Promise<{ available: boolean; reason?: string }>;
  move(files: TrashMoveRequest[]): Promise<TrashMoveResult[]>;
}

const HELPER_VERSION = 1;

function helperName(platform: NodeJS.Platform): string {
  return platform === 'win32' ? 'lr-trash-helper.exe' : 'lr-trash-helper';
}

function helperCandidates(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string[] {
  const helper = helperName(platform);
  const explicit = env.LIVE_RECORDER_TRASH_HELPER;
  // An explicit override is authoritative so a configured path can never
  // silently fall back to a different helper binary.
  if (explicit && explicit.trim()) return [path.resolve(explicit.trim())];
  const list: string[] = [];
  const exeDir = path.dirname(process.execPath);
  list.push(path.join(exeDir, helper));
  list.push(path.join(exeDir, 'backend', helper));
  list.push(path.join(exeDir, 'resources', 'backend', helper));
  list.push(path.join(exeDir, '..', 'Resources', 'backend', helper));
  list.push(path.join(process.cwd(), helper));
  list.push(path.join(process.cwd(), 'resources', helper));
  // 开发构建：后端以仓库 backend/ 为工作目录，Cargo 产物位于前端 src-tauri/target。
  const devTarget = path.join(process.cwd(), '..', 'frontend', 'src-tauri', 'target');
  list.push(path.join(devTarget, 'debug', helper));
  list.push(path.join(devTarget, 'release', helper));
  return list;
}

async function locateHelper(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): Promise<string | null> {
  if (!['darwin', 'win32'].includes(platform)) return null;
  for (const candidate of helperCandidates(platform, env)) {
    try {
      await access(candidate, constants.X_OK);
      return candidate;
    } catch {
      /* try the next packaged location */
    }
  }
  return null;
}

interface HelperRun {
  stdout: string;
  stderr: string;
  code: number | null;
  signal: NodeJS.Signals | null;
  /** The helper was killed after exceeding its deadline; results are unknown. */
  timedOut: boolean;
  spawnError: string | null;
}

/**
 * Run the helper to completion. A timeout never rejects: the process is killed
 * and the caller is told the outcome is unknown, because files may already have
 * been moved while the helper was still running.
 */
function runHelper(
  executable: string,
  payload: unknown,
  timeoutMs = 30_000,
  extraEnv: Record<string, string> = {},
  baseEnv: NodeJS.ProcessEnv = process.env,
): Promise<HelperRun> {
  return new Promise((resolve) => {
    const child = spawn(executable, [], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: { ...baseEnv, LIVE_RECORDER_TRASH_HELPER: '', ...extraEnv },
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    const finish = (result: HelperRun) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(killTimer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      child.kill();
    }, timeoutMs);
    // A helper that ignores SIGTERM must not keep moving files behind our back.
    const killTimer = setTimeout(() => {
      if (settled || !timedOut) return;
      child.kill('SIGKILL');
    }, timeoutMs + 2_000);
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      if (stdout.length < 1024 * 1024) stdout += chunk;
    });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      if (stderr.length < 64 * 1024) stderr += chunk;
    });
    child.on('error', (error) => {
      finish({ stdout, stderr, code: null, signal: null, timedOut, spawnError: error.message });
    });
    child.on('close', (code, signal) => {
      finish({ stdout, stderr, code, signal: signal ?? null, timedOut, spawnError: null });
    });
    child.stdin.end(JSON.stringify(payload));
  });
}

async function sourceGone(file: string): Promise<boolean> {
  return lstat(file).then(
    () => false,
    (error) => (error as NodeJS.ErrnoException).code === 'ENOENT',
  );
}

async function sourceMatches(file: string, fingerprint: string | null): Promise<boolean> {
  try {
    const info = await lstat(file, { bigint: true });
    if (!info.isFile() || info.isSymbolicLink()) return false;
    return fingerprint ? matchesFingerprint(info, fingerprint) : true;
  } catch {
    return false;
  }
}

/**
 * Reconcile every helper answer with the filesystem. A result is only trusted
 * when the disk agrees with it; any disagreement is reported as unconfirmed so
 * the caller stops the batch instead of assuming a safe outcome.
 */
async function reconcileResult(
  file: TrashMoveRequest,
  raw: TrashMoveResult | undefined,
): Promise<TrashMoveResult> {
  if (!raw) {
    return { path: file.path, status: 'unconfirmed', reason: '回收站结果缺失' };
  }
  if (raw.status === 'unconfirmed') return { ...raw, path: file.path };
  if (raw.status === 'moved') {
    if (!(await sourceGone(file.path))) {
      return { path: file.path, status: 'unconfirmed', reason: '源文件仍在原位置，移动结果无法确认' };
    }
    if (!raw.trashPath || raw.trashPath === file.path) {
      return { path: file.path, status: 'unconfirmed', reason: '无法确认文件已进入系统回收站' };
    }
    let target;
    try {
      target = await lstat(raw.trashPath, { bigint: true });
    } catch {
      return { path: file.path, status: 'unconfirmed', trashPath: raw.trashPath, reason: '在系统回收站中找不到对应文件' };
    }
    // The recycle bin may already hold a historical file with the same name;
    // only an identity match proves this move produced that entry.
    if (
      !target.isFile() ||
      target.isSymbolicLink() ||
      (file.fingerprint !== null && !matchesFingerprint(target, file.fingerprint))
    ) {
      return {
        path: file.path,
        status: 'unconfirmed',
        trashPath: raw.trashPath,
        reason: '系统回收站中的文件身份与原文件不一致',
      };
    }
    return { path: file.path, status: 'moved', trashPath: raw.trashPath };
  }
  if (raw.status === 'not_attempted') {
    // Nothing was attempted, so the file must still be exactly where we left
    // it; anything else means the outcome cannot be explained.
    if (!(await sourceMatches(file.path, file.fingerprint))) {
      return { path: file.path, status: 'unconfirmed', reason: '文件状态与报告不一致，移动结果无法确认' };
    }
    return { ...raw, path: file.path };
  }
  if (raw.status === 'missing') {
    if (!(await sourceGone(file.path))) {
      return { path: file.path, status: 'unconfirmed', reason: '文件状态与报告不一致，移动结果无法确认' };
    }
    return { ...raw, path: file.path };
  }
  // failed / unsupported: the file must still be exactly where we left it.
  if (!(await sourceMatches(file.path, file.fingerprint))) {
    return { path: file.path, status: 'unconfirmed', reason: '文件状态与报告不一致，移动结果无法确认' };
  }
  return { ...raw, path: file.path };
}

/**
 * Packaged native helper only. It receives an explicit file list plus a
 * one-time operation token from the backend; no generic path-based HTTP/CLI
 * deletion endpoint is exposed to the renderer.
 */
export interface PackagedNativeTrashOptions {
  /** Test seam; production always uses process.platform. */
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  probeTimeoutMs?: number;
  moveTimeoutMs?: number;
}

export class PackagedNativeTrash implements NativeTrash {
  constructor(private readonly options: PackagedNativeTrashOptions = {}) {}

  private platform(): NodeJS.Platform {
    return this.options.platform ?? process.platform;
  }

  private env(): NodeJS.ProcessEnv {
    return { ...process.env, ...this.options.env };
  }

  async availability(): Promise<{ available: boolean; reason?: string }> {
    const platform = this.platform();
    if (!['darwin', 'win32'].includes(platform)) {
      return { available: false, reason: '当前系统不支持系统回收站自动清理' };
    }
    const env = this.env();
    const executable = await locateHelper(platform, env);
    if (!executable) return { available: false, reason: '本机回收站助手缺失，自动清理已停用' };
    const result = await runHelper(
      executable,
      { version: HELPER_VERSION, command: 'probe' },
      this.options.probeTimeoutMs ?? 5_000,
      {},
      env,
    );
    if (result.spawnError || result.timedOut || result.signal || result.code !== 0) {
      return {
        available: false,
        reason: result.timedOut ? '本机回收站助手探测超时' : '本机回收站助手不可用',
      };
    }
    try {
      const parsed = JSON.parse(result.stdout) as { version?: number };
      if (parsed.version !== HELPER_VERSION) return { available: false, reason: '本机回收站助手版本不匹配' };
      return { available: true };
    } catch {
      return { available: false, reason: '本机回收站助手不可用' };
    }
  }

  async move(files: TrashMoveRequest[]): Promise<TrashMoveResult[]> {
    const status = await this.availability();
    if (!status.available) {
      return files.map((file) => ({ path: file.path, status: 'unsupported', reason: status.reason ?? '当前系统不支持系统回收站自动清理' }));
    }
    const platform = this.platform();
    const env = this.env();
    const executable = await locateHelper(platform, env);
    if (!executable) {
      return files.map((file) => ({
        path: file.path,
        status: 'unsupported',
        reason: '本机回收站助手缺失，自动清理已停用',
      }));
    }
    for (const file of files) {
      if (!path.isAbsolute(file.path) || file.path.includes('*') || file.path.includes('?')) {
        // Nothing was attempted, so no file can have been moved.
        return files.map((item) => ({ path: item.path, status: 'failed' as const, reason: '文件清单不合法' }));
      }
    }
    const token = randomUUID();
    let parsed: { results?: TrashMoveResult[] };
    const run = await runHelper(
      executable,
      {
        version: HELPER_VERSION,
        command: 'trash',
        token,
        files: files.map(({ path: filePath, fingerprint }) => ({ path: filePath, fingerprint })),
      },
      this.options.moveTimeoutMs ?? 30_000,
      { LIVE_RECORDER_TRASH_TOKEN: token },
      env,
    );
    // A helper that timed out, crashed, was killed or exited non-zero may have
    // moved some files already. Never report those as a plain failure.
    if (run.spawnError || run.timedOut || run.signal || run.code !== 0) {
      const reason = run.timedOut
        ? '原生回收站操作超时，移动结果无法确认'
        : run.spawnError
          ? `回收站助手无法启动：${run.spawnError}`
          : (run.stderr.trim() || '回收站助手异常退出，移动结果无法确认');
      return Promise.all(
        files.map((file) => reconcileResult(file, { path: file.path, status: 'unconfirmed', reason })),
      );
    }
    try {
      parsed = JSON.parse(run.stdout) as { results?: TrashMoveResult[] };
    } catch {
      return Promise.all(
        files.map((file) =>
          reconcileResult(file, {
            path: file.path,
            status: 'unconfirmed',
            reason: '回收站助手返回的 JSON 结果无法解析',
          }),
        ),
      );
    }
    const byPath = new Map((parsed.results ?? []).map((item) => [item.path, item]));
    return Promise.all(files.map((file) => reconcileResult(file, byPath.get(file.path))));
  }
}
