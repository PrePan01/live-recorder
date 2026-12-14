import { expect, it } from 'vitest';
import { startupErrorCode } from '../../src/sidecar/start.js';

it.each([
  [{ code: 'SQLITE_CORRUPT_INDEX' }, 'DATABASE_CORRUPT'],
  [{ code: 'SQLITE_NOTADB' }, 'DATABASE_CORRUPT'],
  [{ code: 'SQLITE_LOCKED_SHAREDCACHE' }, 'DATABASE_BUSY'],
  [{ code: 'SQLITE_BUSY' }, 'DATABASE_BUSY'],
  [{ code: 'SQLITE_CANTOPEN' }, 'DATABASE_OPEN_FAILED'],
  [{ code: 'SQLITE_FULL' }, 'DISK_FULL'],
  [{ code: 'ENOSPC' }, 'DISK_FULL'],
  [{ code: 'EPERM', syscall: 'mkdir' }, 'DATA_ACCESS'],
  [{ code: 'EACCES', syscall: 'listen' }, 'PORT_UNAVAILABLE'],
  [{ code: 'EACCES', syscall: 'connect' }, 'START_FAILED'],
  [new Error('another live-recorder instance is running (pid=42)'), 'INSTANCE_BUSY'],
  [new Error('unrelated SQLITE_BUSY text'), 'START_FAILED'],
] as const)('classifies startup failure %o', (error, expected) => {
  expect(startupErrorCode(error)).toBe(expected);
});
