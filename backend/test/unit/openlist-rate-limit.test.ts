import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../../src/api/server.js';
import { setup } from './upload-fixtures.js';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('OpenList connection rate limits', () => {
  it.each([
    ['90', 90],
    ['Thu, 01 Jan 2026 00:01:00 GMT', 60],
    ['invalid', 5],
    ['0', 5],
    [undefined, 5],
  ] as const)('propagates Retry-After %s, suppresses duplicate probes and accepts recovery', async (header, seconds) => {
    const { s } = await setup({ async put() {} });
    const { app } = buildApp(s);
    const test = () => app.inject({
      method: 'POST', url: '/api/v1/settings/openlist/test', headers: { host: '127.0.0.1:43120' },
    });
    const now = Date.parse('2026-01-01T00:00:00Z');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(now);
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response('private content', {
        status: 429, headers: header ? { 'Retry-After': header } : {},
      }))
      .mockResolvedValueOnce(new Response('', { status: 207 }));
    vi.stubGlobal('fetch', fetch);
    try {
      const response = await test();
      expect(response.statusCode).toBe(429);
      expect(response.headers['retry-after']).toBe(String(seconds));
      expect(response.json().error).toMatchObject({
        code: 'OPENLIST_RATE_LIMITED', retryable: true, details: { retryAfterMs: seconds * 1000 },
        message: expect.stringContaining('临时限流'),
      });
      expect(response.body).not.toContain('private content');
      vi.setSystemTime(now + seconds * 1000 - 500);
      const repeated = await test();
      expect(repeated.statusCode).toBe(429);
      expect(repeated.json().error.details.retryAfterMs).toBe(500);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(s.settings.load()?.openlist?.enabled).toBe(true);
      vi.setSystemTime(now + seconds * 1000);
      expect((await test()).json()).toEqual({ ok: true });
      expect(fetch).toHaveBeenCalledTimes(2);
    } finally {
      await app.close();
    }
  });
});
