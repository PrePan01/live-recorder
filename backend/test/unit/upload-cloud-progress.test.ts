import { existsSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { RealWebDavClient } from '../../src/core/upload-manager.js';
import { CloudRate } from '../../src/core/upload/transfer.js';
import type { UploadJob } from '../../src/types/upload.js';
import { setup, wait } from './upload-fixtures.js';

describe('OpenList cloud upload telemetry', () => {
  it('samples only progress after resume and never refreshes a stalled rate from identical polls', () => {
    const rate = new CloudRate();
    const size = 10 * 1024 ** 3;
    expect(rate.observe(60, size, 0)).toBeUndefined();
    const sample = { speed: 16 * 1024 ** 2, sampleAt: 1000 };
    expect(rate.observe(60.15625, size, 1000)).toEqual(sample);
    expect(rate.observe(60.15625, size, 10999)).toEqual(sample);
    expect(rate.observe(60.15625, size, 11000)).toBeUndefined();
    expect(rate.observe(60.46875, size, 13000)).toBeUndefined();
    expect(rate.observe(60.625, size, 14000)).toEqual({ ...sample, sampleAt: 14000 });
  });

  it.each([undefined, -1, NaN, Infinity, 120, 100, 10])('resets on missing, invalid, finished or regressed progress %s', (value) => {
    const rate = new CloudRate();
    rate.observe(50, 1000, 0);
    expect(rate.observe(60, 1000, 1000)?.speed).toBe(100);
    expect(rate.observe(value, 1000, 2000)).toBeUndefined();
    expect(rate.observe(5, 1000, 3000)).toBeUndefined();
    expect(rate.observe(15, 1000, 4000)?.speed).toBe(100);
    expect(rate.observe(25, 1000, 2000)).toBeUndefined();
  });

  it.each(['multipart', 'task'])('uses existing %s responses and waits for a receipt even at 100%', async (path) => {
    const { manager, repo, clock, add } = await setup(new RealWebDavClient({
      multipartEnabled: path === 'multipart',
      multipartThresholdBytes: 1,
      multipartChunkSizeBytes: 40,
      taskPollIntervalMs: 1,
    }));
    const rec = add();
    const snap = {
      upload_id: 'test', size: 40, chunk_size: 40, total_chunks: 1, state: 'receiving',
      attempt: 0, received: [] as number[][], received_bytes: 0,
    };
    const json = (data: unknown) => Response.json({ code: 200, data });
    const progress = [undefined, 25, 50, 50, 100];
    const observed: UploadJob[] = [];
    let sent = 0, polls = 0, sourceBeforeReceipt = false;
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      if (init.method === 'MKCOL') return new Response(null, { status: 201 });
      if (url.endsWith('/login')) return json({ token: 'x' });
      if (url.endsWith('/init')) return json(snap);
      if (url.endsWith('/put') || url.endsWith('/chunk')) {
        for await (const part of init.body as unknown as AsyncIterable<Buffer>) sent += part.length;
        if (url.endsWith('/put')) return json({ task: { id: 'job' } });
        snap.received = [[0, 0]];
        snap.received_bytes = 40;
        return json(snap);
      }
      if (!/\/complete$|\/status\?|\/task\/upload\/info\?/.test(url)) throw Error('unexpected request');
      if (polls > 0) observed.push(repo.active()[0]!);
      clock.advance(1000);
      const value = progress[polls++];
      const done = polls > progress.length;
      if (done) sourceBeforeReceipt = existsSync(rec.file);
      return path === 'task'
        ? json({ id: 'job', state: done ? 2 : 1, total_bytes: 40, progress: value })
        : json({ ...snap, state: done ? 'completed' : 'uploading', storage_progress: value });
    });
    const job = (await manager.enqueue(rec.id, { automatic: true }))!;
    await wait(() => expect(manager.busy).toBe(false));
    expect(polls).toBe(6);
    expect(sent).toBe(40);
    expect(observed.map(j => j.transfer?.cloudPercent)).toEqual(progress);
    expect(observed.map(j => j.transfer?.speed)).toEqual([undefined, undefined, 10, 10, undefined]);
    expect(observed[3]?.transfer?.sampleAt).toBe(observed[2]?.transfer?.sampleAt);
    expect(observed[4]?.status).toBe('running');
    expect(sourceBeforeReceipt).toBe(true);
    expect(repo.get(job.id)?.status).toBe('ok');
    expect(repo.get(job.id)?.transfer).toBeUndefined();
  });

  it.each(['progress', 'unsupported', 'limited', 'wrong-session', 'late', 'false-success'])(
    'observes a blocking multipart completion without affecting its result (%s)',
    async (mode) => {
      const { manager, repo, clock, add } = await setup(new RealWebDavClient({
        multipartThresholdBytes: 1, multipartChunkSizeBytes: 40, taskPollIntervalMs: 5,
      }));
      const rec = add();
      const snap = {
        upload_id: 'session', size: 40, chunk_size: 40, total_chunks: 1, attempt: 1,
        state: 'receiving', received: [[0, 0]], received_bytes: 40,
      };
      const json = (data: unknown) => Response.json({ code: 200, data });
      let polls = 0, writes = 0, commits = 0;
      let release!: (res: Response) => void;
      let lateReply: ((res: Response) => void) | undefined;
      let statusSignal: AbortSignal | null | undefined;
      vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
        if (init.method === 'MKCOL') return new Response(null, { status: 201 });
        if (url.endsWith('/login')) return json({ token: 'x' });
        if (url.endsWith('/init')) return json({ ...snap, received: [], received_bytes: 0 });
        if (url.endsWith('/chunk')) {
          writes++;
          for await (const _ of init.body as unknown as AsyncIterable<Buffer>) { /* consume */ }
          return json(snap);
        }
        if (url.endsWith('/complete')) {
          commits++;
          return new Promise<Response>(resolve => { release = resolve; });
        }
        if (!url.endsWith('/status?upload_id=session')) throw Error('unexpected request');
        polls++;
        clock.advance(1000);
        statusSignal = init.signal;
        if (mode === 'late') return new Promise<Response>(resolve => { lateReply = resolve; });
        if (mode === 'unsupported') return new Response(null, { status: 404 });
        if (mode === 'limited') return Response.json({ code: 429 });
        if (mode === 'wrong-session') return json({ ...snap, upload_id: 'other', storage_progress: 90 });
        if (mode === 'false-success') return json({ ...snap, state: 'completed', storage_progress: 100 });
        return json({ ...snap, storage_progress: Math.min(50, polls * 25) });
      });
      const job = (await manager.enqueue(rec.id, { automatic: true }))!;
      await wait(() => expect(polls).toBeGreaterThanOrEqual(mode === 'progress' ? 2 : 1));
      const pending = repo.get(job.id);
      expect(pending?.status).toBe('running');
      expect(existsSync(rec.file)).toBe(true);
      if (mode === 'progress') {
        expect(pending?.transfer).toMatchObject({ phase: 'cloud', cloudPercent: 50, speed: 10 });
      } else {
        expect(pending?.transfer?.cloudPercent).toBeUndefined();
        await new Promise(resolve => setTimeout(resolve, 20));
        expect(polls).toBe(1);
      }
      release(json({ ...snap, state: 'completed', received_bytes: mode === 'false-success' ? 39 : 40 }));
      await wait(() => expect(manager.busy).toBe(false));
      if (mode === 'late') expect(statusSignal?.aborted).toBe(true);
      lateReply?.(json({ ...snap, storage_progress: 88 }));
      const count = polls;
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(polls).toBe(count);
      expect([writes, commits]).toEqual([1, 1]);
      expect(repo.get(job.id)?.status).toBe(mode === 'false-success' ? 'unconfirmed' : 'ok');
      expect(repo.get(job.id)?.transfer?.cloudPercent).toBeUndefined();
      if (mode === 'false-success') expect(existsSync(rec.file)).toBe(true);
    },
  );
});
