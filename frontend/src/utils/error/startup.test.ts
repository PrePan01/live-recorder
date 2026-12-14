import { describe, expect, it } from 'vitest';
import { diagnosticSummary, startupIssue, startupSteps } from './startup';
import { updateMessage } from './update';

describe('启动诊断', () => {
  it.each([
    ['INSTALLATION_CORRUPTED', ['download']],
    ['INSTALL_DISK_FULL', ['retry']],
    ['INSTALL_ACCESS', ['retry']],
    ['INSTALL_BUSY', ['retry']],
    ['INSTALL_IO_FAILED', ['retry']],
    ['DATABASE_CORRUPT', ['logs']],
    ['DATABASE_BUSY', ['retry']],
    ['DISK_FULL', ['retry']],
    ['DATA_ACCESS', ['data', 'retry']],
    ['START_TIMEOUT', ['retry', 'restart']],
    ['REPEATED_EXIT', ['restart']],
    ['BROWSER_OFFLINE', ['retry']],
  ] as const)('only offers applicable actions for %s', (code, actions) => {
    expect(startupIssue({ key: 'service', message: '', code }).actions).toEqual(actions);
  });
  it('keeps untrusted log data and credentials out of the summary', () => {
    const detail = 'Cookie: secret; Token=abc /Users/private https://user:pass@host/';
    const summary = diagnosticSummary([
      { key: 'service', code: 'DATABASE_BUSY', message: detail, detail },
      { key: 'verified', message: '本次校验已完成，修复了 12 个文件 ' + detail },
    ], { version: '1.2.3', os: 'windows', arch: 'x86_64' }, false);
    expect(summary).toContain('Windows');
    expect(summary).toContain('DATABASE_BUSY');
    expect(summary).toContain('已修复文件数：12');
    expect(summary).not.toMatch(/Cookie|secret|Token|Users|host|pass/);
    expect(startupIssue({ key: 'service', message: detail, code: '__proto__' }).code).toBe('START_FAILED');
  });
  it('tracks actual startup phases without adding a verification step to healthy launches', () => {
    expect(startupSteps('health').steps).not.toContain('校验与修复文件');
    const { current, steps } = startupSteps('verify');
    expect(steps[current]).toBe('校验与修复文件');
  });
});

describe('更新提示', () => {
  it.each(['UNTRUSTED_PACKAGE', 'DOWNLOAD_INTERRUPTED', 'DOWNLOAD_TIMEOUT', 'PACKAGE_CORRUPT', 'STOP_FAILED', 'UPDATE_NETWORK'])('does not append platform exceptions for %s', code => {
    const text = updateMessage({ code, detail: 'secret' }, 'install');
    expect(text).not.toContain('secret');
    expect(text).not.toContain('安装更新失败');
  });
  it('does not display raw error strings from a native update', () => {
    expect(updateMessage('https://secret', 'install')).toContain('安装更新失败');
  });
});
