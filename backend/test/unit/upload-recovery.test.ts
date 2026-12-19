import { describe, expect, it, vi } from 'vitest';
import { writeFileSync, existsSync } from 'node:fs';
import { UploadManager, RealWebDavClient } from '../../src/core/upload-manager.js';
import {
  Unconfirmed,
  PermanentFailure,
  RetryLater,
  type TransferContext,
} from '../../src/core/upload/transfer.js';

import { fixture, root, setup, wait } from './upload-fixtures.js';
const initial = {
  upload_id: 'session',
  state: 'receiving',
  path: '/a',
  size: 40,
  chunk_size: 16,
  total_chunks: 3,
  received: [
    [0, 0],
    [2, 2],
  ],
  received_bytes: 24,
  attempt: 1,
};
function resume(
  checkpoint: TransferContext['checkpoint'],
  handle: (path: string, init: RequestInit) => Response | Promise<Response>,
) {
  const ctx: TransferContext = {
    checkpoint,
    signal: new AbortController().signal,
    report: vi.fn(),
    save(patch) {
      Object.assign(checkpoint, patch);
    },
  };
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    if (path.endsWith('/login')) return Response.json({ code: 200, data: { token: 'credential' } });
    return handle(path, init);
  });
  const client = new RealWebDavClient({
    multipartThresholdBytes: 1,
    multipartChunkSizeBytes: 16,
    taskPollIntervalMs: 1,
  });
  return client.put(root + '/a', fixture(), 'name', 'pass', () => {}, root, ctx);
}

describe('OpenList recovery protocol', () => {
  it('starts a fresh receiving window with chunk zero before sending siblings', async () => {
    let started = false;
    const sent: number[] = [];
    await resume({ session: 'session', chunkSize: 16 }, async (path, init) => {
      const base = { ...initial, path: '/home/name/a', received_bytes: 0, received: [] };
      if (path.endsWith('/status'))
        return Response.json({ code: 200, data: { ...base, state: 'failed_retriable' } });
      if (path.endsWith('/chunk')) {
        const index = Number((init.headers as Record<string, string>)['X-Chunk-Index']);
        sent.push(index);
        if (index !== 0) expect(started).toBe(true);
        for await (const part of init.body as unknown as AsyncIterable<Buffer>)
          expect(part.length).toBeGreaterThan(0);
        started = true;
        return Response.json({ code: 200, data: { ...base, received: [[index, index]] } });
      }
      return Response.json({ code: 200, data: { ...base, state: 'completed', received_bytes: 40 } });
    });
    expect(sent).toEqual([0, 1, 2]);
  });
  it('does not borrow an existing partial upload without a saved session', async () => {
    await expect(resume({}, () => Response.json({ code: 200, data: initial }))).rejects.toBeInstanceOf(
      Unconfirmed,
    );
  });
  it('sends only the missing middle range after a restart, including when acknowledgements overlap', async () => {
    const indices: string[] = [];
    const calls: string[] = [];
    await resume({ session: 'session', chunkSize: 16 }, async (path, init) => {
      calls.push(path);
      if (path.endsWith('/status'))
        return Response.json({
          code: 200,
          data: {
            ...initial,
            received: [
              [0, 0],
              [2, 2],
              [0, 0],
            ],
          },
        });
      if (path.endsWith('/chunk')) {
        indices.push((init.headers as Record<string, string>)['X-Chunk-Index']!);
        const received = [];
        for await (const buf of init.body as unknown as AsyncIterable<Buffer>) received.push(...buf);
        expect(received).toEqual(Array.from({ length: 16 }, (_, i) => i + 16));
      }
      return Response.json({
        code: 200,
        data: {
          ...initial,
          received: [[0, 2]],
          received_bytes: 40,
          state: path.endsWith('/complete') ? 'completed' : 'receiving',
        },
      });
    });
    expect(indices).toEqual(['1']);
    expect(calls).toEqual(['status', 'chunk', 'complete'].map((op) => '/api/fs/multipart/' + op));
  });
  it.each([
    { path: '/different' },
    { size: 41 },
    { received_bytes: 16 },
    { received: [[0, 3]] },
    { upload_id: 'another' },
  ])('rejects an inconsistent snapshot %j', async (change) => {
    let calls = 0;
    await expect(
      resume({ session: 'session', chunkSize: 16 }, () => {
        calls++;
        return Response.json({ code: 200, data: { ...initial, ...change } });
      }),
    ).rejects.toBeInstanceOf(Unconfirmed);
    expect(calls).toBe(1);
  });
  it('never silently restarts an expired submitted session', async () => {
    const paths: string[] = [];
    await expect(
      resume({ session: 'session', submitted: true }, (path) => {
        paths.push(path);
        return Response.json({ code: 404 });
      }),
    ).rejects.toBeInstanceOf(Unconfirmed);
    expect(paths).toEqual(['/api/fs/multipart/status']);
  });
  it('reinitializes a definitely incomplete expired session and observes business-level throttling', async () => {
    const paths: string[] = [];
    await expect(
      resume({ session: 'session' }, (path) => {
        paths.push(path);
        return path.endsWith('/status')
          ? Response.json({ code: 404 })
          : Response.json({ code: 429 }, { headers: { 'Retry-After': '60' } });
      }),
    ).rejects.toMatchObject({ delayMs: 60000 });
    expect(paths).toEqual(['/api/fs/multipart/status', '/api/fs/multipart/init']);
  });
  it('never falls back to a second PUT after a business-level denial', async () => {
    let calls = 0;
    await expect(
      resume({}, () => {
        calls++;
        return Response.json({ code: 403 });
      }),
    ).rejects.toBeInstanceOf(PermanentFailure);
    expect(calls).toBe(1);
  });
  it('falls back only after explicit lack of support and accepts numeric task completion', async () => {
    const paths: string[] = [];
    await resume({}, async (path, init) => {
      paths.push(path);
      if (path.endsWith('/init')) return new Response(null, { status: 405 });
      const task = { id: 'task', state: 2, total_bytes: 40 };
      if (path.endsWith('/put')) {
        for await (const buf of init.body as unknown as AsyncIterable<Buffer>) expect(buf.length).toBe(40);
        return Response.json({ code: 200, data: { task } });
      }
      return Response.json({ code: 200, data: task });
    });
    expect(paths).toEqual(['/api/fs/multipart/init', '/api/fs/put', '/api/task/upload/info']);
  });
  it('rejects equal-size different content on explicit recheck without writing', async () => {
    const methods: string[] = [];
    await expect(
      resume({ submitted: true, verifyOnly: true }, (_, init) => {
        methods.push(init.method!);
        return new Response(Buffer.alloc(40));
      }),
    ).rejects.toThrow('内容与本地文件不一致');
    expect(methods).toEqual(['GET']);
  });
});

describe('durable upload queue', () => {
  it('frees one slot as soon as it finishes and ignores the cancelled attempt on immediate retry', async () => {
    let complete!: () => void;
    let first = true;
    const { manager, repo, add } = await setup({
      async put(_r, _f, _u, _p, onProgress, _url, ctx) {
        if (!first) return;
        first = false;
        await new Promise<void>((resolve) => {
          complete = resolve;
        });
        expect(ctx!.signal.aborted).toBe(true);
        onProgress(100);
      },
    });
    const recording = add();
    const initial = (await manager.enqueue(recording.id, { automatic: true }))!;
    const b = (await manager.enqueue(add().id))!;
    const c = (await manager.enqueue(add().id))!;
    await wait(() => expect([repo.get(b.id)?.status, repo.get(c.id)?.status]).toEqual(['ok', 'ok']));
    expect(manager.cancel(initial.id)?.status).toBe('cancelled');
    await manager.retry(initial.id);
    expect(existsSync(recording.file)).toBe(true);
    complete();
    await wait(() => expect(repo.get(initial.id)?.status).toBe('ok'));
    expect(manager.failures).toBe(1);
    await manager.shutdown();
  });
  it('remains busy during asynchronous job creation and cleanup after cloud success', async () => {
    const { manager, add, repo } = await setup({ async put() {} });
    const original = manager.config.bind(manager);
    let release!: () => void;
    const pause = () =>
      new Promise<void>((resolve) => {
        release = resolve;
      });
    const config = vi.spyOn(manager, 'config');
    config
      .mockImplementationOnce(async () => {
        await pause();
        return original();
      })
      .mockImplementationOnce(original)
      .mockImplementationOnce(async () => {
        await pause();
        return original();
      });
    const creating = manager.enqueue(add().id, { automatic: true });
    expect(manager.finishing).toBe(true);
    release();
    const job = (await creating)!;
    await wait(() => expect(repo.get(job.id)?.status).toBe('ok'));
    expect(manager.busy).toBe(true);
    expect(manager.finishing).toBe(true);
    release();
    await wait(() => expect(manager.busy).toBe(false));
    config.mockRestore();
  });
  it.each(['ENETDOWN', 'EAI_AGAIN'])(
    'waits through an hour offline (%s), keeps the retry budget and resumes on connectivity',
    async (code) => {
      let attempts = 0,
        offline = true;
      const down = Object.assign(new Error('offline'), { code });
      const probe = vi.fn(async () => {
        if (offline) throw down;
        return new Response(null, { status: 207 });
      });
      vi.stubGlobal('fetch', probe);
      const { manager, repo, add, clock } = await setup({
        async put() {
          attempts++;
          if (offline) throw down;
        },
      });
      const job = (await manager.enqueue(add().id))!;
      await wait(() => expect(repo.get(job.id)?.transfer?.phase).toBe('offline'));
      clock.advance(3600000);
      await wait(() => expect(probe).toHaveBeenCalledTimes(1));
      expect(repo.get(job.id)?.retryCount).toBe(0);
      expect(manager.failures).toBe(0);
      offline = false;
      clock.advance(10000);
      await wait(() => expect(repo.get(job.id)?.status).toBe('ok'));
      expect(attempts).toBe(2);
      await manager.shutdown();
    },
  );
  it('does not retransmit or clean up an unconfirmed file on resume or ordinary retry', async () => {
    let sends = 0;
    const { manager, repo, add } = await setup({
      async put(remote, _f, _u, _p, _progress, _server, ctx) {
        expect(remote).toContain('a%231%25.flv');
        if (ctx!.checkpoint.verifyOnly) return;
        sends++;
        ctx!.save({ submitted: true });
        throw new Error('504');
      },
    });
    const rec = add();
    const job = (await manager.enqueue(rec.id, { automatic: true }))!;
    await wait(() => expect(repo.get(job.id)?.status).toBe('unconfirmed'));
    expect(existsSync(rec.file)).toBe(true);
    expect(manager.resumePending()).toBe(0);
    expect((await manager.retry(job.id))?.status).toBe('unconfirmed');
    await manager.retry(job.id, 'verify');
    await wait(() => expect(existsSync(rec.file)).toBe(false));
    expect(sends).toBe(1);
    expect(repo.checkpoint(job.id)).toBeNull();
    await manager.shutdown();
  });
  it('protects a replacement file at the same path and does not remove it after a late success', async () => {
    const { manager, add, repo } = await setup({
      async put(_, file) {
        writeFileSync(file, 'replacement');
      },
    });
    const rec = add();
    await manager.enqueue(rec.id, { automatic: true });
    await wait(() => expect(manager.busy).toBe(false));
    expect(existsSync(rec.file)).toBe(true);
    expect(repo.jobForRecording(rec.id)?.status).toBe('ok');
  });
  it('aborts work on shutdown and resumes the same checkpoint once beyond a thousand newer jobs', async () => {
    const { s, manager, repo, add } = await setup({
      async put(_r, _f, _u, _p, _cb, _url, ctx) {
        ctx!.save({ session: 'test', chunkSize: 16 });
        await new Promise((resolve) => ctx!.signal.addEventListener('abort', resolve, { once: true }));
      },
    });
    const rec = add();
    const job = (await manager.enqueue(rec.id, { automatic: true }))!;
    await wait(() => expect(repo.checkpoint(job.id)?.session).toBe('test'));
    await manager.shutdown();
    expect(existsSync(rec.file)).toBe(true);
    expect(JSON.stringify(repo.checkpoint(job.id))).not.toContain('secret');
    for (let i = 0; i < 1001; i++) {
      const j = repo.create({ recordingId: rec.id, idempotencyKey: 'hist' + i })!;
      repo.update(j.id, { status: 'ok' });
    }
    const sessions: unknown[] = [];
    const next = new UploadManager(s, {
      async put(_r, _f, _u, _p, _cb, _url, ctx) {
        sessions.push(ctx!.checkpoint.session);
      },
    });
    next.resumePending();
    next.resumePending();
    await wait(() => expect(repo.get(job.id)?.status).toBe('ok'));
    expect(sessions).toEqual(['test']);
    await next.shutdown();
  });
  it('honors retry-after across restart and refuses a changed source before sending', async () => {
    const { s, clock, repo, manager, add } = await setup({
      async put() {
        throw new RetryLater('429', 60000);
      },
    });
    const rec = add();
    const job = (await manager.enqueue(rec.id))!;
    await wait(() => expect(repo.get(job.id)?.transfer?.phase).toBe('retrying'));
    await manager.shutdown();
    writeFileSync(rec.file, 'changed');
    const put = vi.fn();
    const next = new UploadManager(s, { put });
    next.resumePending();
    clock.advance(59999);
    expect(repo.get(job.id)?.status).toBe('queued');
    clock.advance(1);
    await wait(() => expect(repo.get(job.id)?.status).toBe('failed'));
    expect(put).not.toHaveBeenCalled();
    expect(existsSync(rec.file)).toBe(true);
    await next.shutdown();
  });
});
