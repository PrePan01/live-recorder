import { describe, expect, it } from 'vitest';
import { cloudSummary, liveSpeed, transferView, redactUploadError } from './transfer';
import { classifyUploadError } from './uploadError';

const since = '2026-12-01T00:00:00.000Z';
const now = Date.parse(since) + 10000;
const sample = { bytes: 7_000_000_000, total: 10_000_000_000, since };
const cloud = {
  phase: 'cloud' as const, total: 10 * 1024 ** 3, bytes: 10 * 1024 ** 3,
  since, cloudPercent: 25, speed: 16 * 1024 ** 2, sampleAt: now,
};

describe('upload presentation', () => {
  it('shows storage bytes, speed and ETA separately from fully sent local bytes', () => {
    const view = transferView(cloud, now);
    expect(view.label).toBe('云端处理中 25%');
    expect(view.description).toBe('约 2.5 GB / 10.0 GB，约 16.0 MB/s，预计还需 8 分钟');
    expect(liveSpeed(cloud, now)).toBe(0);
    expect(transferView({ ...cloud, cloudPercent: 99.5 }, now).estimate?.eta).toBe('4 秒');
    expect(transferView({ ...cloud, cloudPercent: 100 }, now).label).toBe('最终确认');
  });
  it('weights concurrent progress by size and waits for the slower transfer', () => {
    const other = { ...cloud, total: cloud.total * 3, cloudPercent: 75, speed: cloud.speed / 2 };
    expect(cloudSummary([cloud, other], now)).toMatchObject({
      percent: 62, estimate: { rate: '约 24.0 MB/s', eta: '16 分钟' },
    });
    expect(cloudSummary([cloud, { ...other, speed: 0 }], now)?.estimate).toBeUndefined();
    expect(cloudSummary([cloud, { ...sample, phase: 'cloud' }], now)).toBeUndefined();
  });
  it('drops stale or missing cloud estimates and keeps the wait visible until a receipt', () => {
    expect(transferView(cloud, now + 9999).estimate).toBeDefined();
    for (const t of [
      { ...cloud, sampleAt: now - 10000 }, { ...cloud, sampleAt: now + 1 },
      { ...cloud, cloudPercent: 0 }, { ...cloud, cloudPercent: 100 },
      { ...cloud, speed: Infinity }, { ...cloud, phase: 'verifying' as const },
    ]) {
      const view = transferView(t, now);
      expect(view.estimate).toBeUndefined();
      expect(view.description).not.toMatch(/预计|\/s/);
      expect(view.description).toContain('已等待');
    }
    for (const pct of [-1, 101, Infinity, NaN]) {
      expect(transferView({ ...cloud, cloudPercent: pct }, now).percent).toBeUndefined();
    }
  });
  it('shows real byte progress above 4 GiB, with an ETA only if measurable', () => {
    const view = transferView({ ...sample, phase: 'sending', sampleAt: now, speed: 100_000_000 }, now);
    expect(view.label).toBe('发送中 70%');
    expect(view.description).toContain('30 秒');
    expect(transferView({ ...sample, phase: 'sending' }, now).description).not.toContain('预计');
  });
  it('expires the aggregate rate and ETA without losing confirmed bytes', () => {
    const t = { ...sample, phase: 'sending' as const, sampleAt: now, speed: 100_000_000 };
    expect(liveSpeed(t, now + 9999)).toBe(t.speed);
    expect(liveSpeed(t, now + 10000)).toBe(0);
    const stale = transferView(t, now + 10000);
    expect(stale.description).not.toMatch(/预计|\/s/);
    expect(stale.label).toBe('发送中 70%');
    expect(stale.description).toContain(' / ');
  });
  it('does not invent a percent or infer success when cloud progress is unknown', () => {
    expect(transferView({ ...sample, phase: 'cloud' }, now).percent).toBeUndefined();
    expect(transferView({ ...sample, phase: 'unconfirmed' }, now).description).toContain('本地文件已保留');
    expect(transferView({ ...sample, phase: 'offline' }, now).description).toContain('自动继续');
    expect(transferView({ ...sample, phase: 'retrying', retryAt: now + 4200 }, now).description).toContain(
      '5 秒',
    );
  });
  it('does not copy credentials or sensitive paths into diagnostics', () => {
    const message = redactUploadError(
      'Bearer token123 password=hidden https://user:pw@example.org/path?signature=private /Users/me/file.mp4',
    );
    expect(message).not.toMatch(/token123|hidden|user:pw|private|me\/file/);
  });
  it.each([
    ['403', 'WebDAV'],
    ['413', '大小'],
    ['409', '冲突'],
    ['429', '稍后'],
    ['503', '网盘'],
  ])('explains HTTP %s', (code, text) => {
    expect(classifyUploadError(code).action).toContain(text);
  });
});
