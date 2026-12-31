import fs, { mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { platform, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { InstanceLock } from '../../src/sidecar/instance-lock.js';
import { readReadyFile, writeReadyFile } from '../../src/sidecar/ready-file.js';

vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof import('node:fs/promises')>();
  return { ...fs, rename: vi.fn() };
});
vi.mock('node:os', async (original) => ({
  ...await original<typeof import('node:os')>(), platform: vi.fn(),
}));

const instance = {
  instanceId: 'new', pid: process.pid, host: '127.0.0.1', port: 43121,
  baseUrl: 'http://127.0.0.1:43121', apiVersion: 'v1', startedAt: 't',
} as const;
const stale = { ...instance, instanceId: 'old', pid: 98765 };
const failure = (code: string) => Object.assign(new Error(code), { code, syscall: 'rename' });
let dir: string;
let ready: string;

beforeEach(async () => {
  vi.mocked(rename).mockReset().mockImplementation(fs.rename);
  vi.mocked(platform).mockReset().mockReturnValue('win32');
  dir = await mkdtemp(join(tmpdir(), 'lr startup 中文 '));
  ready = join(dir, 'ready.json');
  await writeFile(ready, JSON.stringify(stale));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true, maxRetries: 3 });
});

it('崩溃恢复遇到 Windows 短暂占用时，旧 ready 保持完整，重试只发布新实例', async () => {
  vi.mocked(rename).mockRejectedValueOnce(failure('EPERM')).mockImplementationOnce(async (tmp, dest) => {
    expect(dest).toBe(ready);
    expect(await readReadyFile(ready)).toEqual(stale);
    expect(JSON.parse(await readFile(tmp, 'utf8'))).toEqual(instance);
    throw failure('EBUSY');
  });
  await writeReadyFile(ready, instance);
  expect(rename).toHaveBeenCalledTimes(3);
  expect(await readReadyFile(ready)).toEqual(instance);
  expect(await readdir(dir)).toEqual(['ready.json']);
});

it('持久拒绝访问时保留原文件、清理本次临时文件并返回原始错误', async () => {
  const error = failure('EPERM');
  vi.mocked(rename).mockRejectedValue(error);
  await expect(writeReadyFile(ready, instance)).rejects.toBe(error);
  expect(rename).toHaveBeenCalledTimes(9);
  expect(await readReadyFile(ready)).toEqual(stale);
  expect(await readdir(dir)).toEqual(['ready.json']);
});

it.each([['win32', 'ENOSPC'], ['darwin', 'EPERM']] as const)('%s 下的 %s 不重试', async (os, code) => {
  vi.mocked(platform).mockReturnValueOnce(os);
  const error = failure(code);
  vi.mocked(rename).mockRejectedValueOnce(error);
  await expect(writeReadyFile(ready, instance)).rejects.toBe(error);
  expect(rename).toHaveBeenCalledTimes(1);
  expect(await readReadyFile(ready)).toEqual(stale);
  expect(await readdir(dir)).toEqual(['ready.json']);
});

it('替换遗留 instance.lock 时短暂被拒绝，仍能取得并释放唯一租约', async () => {
  await writeFile(join(dir, 'instance.lock'), JSON.stringify({ ...stale, leaseVersion: 1 }));
  vi.mocked(rename).mockRejectedValueOnce(failure('EACCES'));
  const lock = await InstanceLock.acquire(dir, 'new');
  try {
    expect(lock.acquired).toBe(true);
    expect(await lock.handle.held()).toBe(true);
    expect((await InstanceLock.acquire(dir, 'another')).acquired).toBe(false);
  } finally {
    await lock.handle.release();
  }
});
