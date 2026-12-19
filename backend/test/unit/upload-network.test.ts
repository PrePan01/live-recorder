import { describe, expect, it, vi } from 'vitest';
import { existsSync, writeFileSync } from 'node:fs';
import { RealWebDavClient, UploadManager } from '../../src/core/upload-manager.js';
import { fixture, root, setup, wait } from './upload-fixtures.js';
const json = (data: unknown) => Response.json({ code: 200, data });
async function consume(init: RequestInit) {
  let bytes = 0;
  for await (const part of init.body as unknown as AsyncIterable<Buffer>) bytes += part.length;
  return bytes;
}
describe('upload confirmation and recovery', () => {
  it.each([{ total_bytes: 0, error: 'upload failed' }, { total_bytes: 0 }, { error: 'failed' }, {}])(
    'checks task receipt %j after a full body',
    async (receipt) => {
      const { manager, repo, add } = await setup(new RealWebDavClient({ taskPollIntervalMs: 1 }));
      const a = add();
      const size = 8 * 1024 * 1024;
      writeFileSync(a.file, Buffer.alloc(size));
      let received = 0;
      vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
        if (init.method === 'MKCOL') return new Response(null, { status: 201 });
        if (url.endsWith('/login')) return json({ token: 'x' });
        if (url.endsWith('/put')) {
          received += await consume(init);
          return json({ task: { id: 'job' } });
        }
        return json({ id: 'job', state: 2, ...receipt });
      });
      const job = (await manager.enqueue(a.id, { automatic: true }))!;
      await wait(() => expect(manager.busy).toBe(false));
      const conflict = Object.keys(receipt).length > 0;
      expect(repo.get(job.id)?.status).toBe(conflict ? 'unconfirmed' : 'ok');
      expect(existsSync(a.file)).toBe(conflict);
      expect(received).toBe(size);
    },
  );
  it.each([
    [200, '{"code":500}'],
    [200, '<html>login</html>'],
    [201, null],
    [204, null],
  ] as const)('checks DAV %i %s regardless of MIME', async (status, body) => {
    const { manager, repo, add } = await setup(
      new RealWebDavClient({ multipartEnabled: false, taskApiEnabled: false }),
    );
    const a = add();
    let sent = 0;
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      if (init.method === 'MKCOL') return new Response(null, { status: 201 });
      if (url.endsWith('/login')) return new Response(null, { status: 404 });
      sent += await consume(init);
      return new Response(body, { status });
    });
    const job = (await manager.enqueue(a.id, { automatic: true }))!;
    await wait(() => expect(manager.busy).toBe(false));
    expect(repo.get(job.id)?.status).toBe(body ? 'unconfirmed' : 'ok');
    expect(existsSync(a.file)).toBe(!!body);
    expect(sent).toBe(40);
  });
  it.each(['new', 'resume', 'reset'])(
    'recovers from transient login or final batch failure (%s)',
    async (mode) => {
      const client = () =>
        new RealWebDavClient({
          multipartThresholdBytes: 1,
          multipartChunkSizeBytes: 16,
          multipartConcurrency: 1,
          taskPollIntervalMs: 1,
        });
      const { manager, s, repo, clock, add } = await setup(client());
      let failLogin = mode === 'new',
        statusCalls = 0,
        initCalls = 0;
      const sent: number[] = [];
      const snap = {
        upload_id: 'test',
        size: 40,
        chunk_size: 16,
        total_chunks: 3,
        state: 'receiving',
        attempt: 0,
        received: [] as number[][],
        received_bytes: 0,
      };
      vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
        if (init.method === 'MKCOL') return new Response(null, { status: 201 });
        if (url.endsWith('/login')) {
          if (failLogin) {
            failLogin = false;
            return new Response(null, { status: 502 });
          }
          return json({ token: 'x' });
        }
        if (url.endsWith('/init')) {
          initCalls++;
          return json(snap);
        }
        if (url.includes('/status?')) {
          statusCalls++;
          return json(snap);
        }
        if (url.endsWith('/complete')) return json({ ...snap, state: 'completed' });
        const index = Number((init.headers as Record<string, string>)['X-Chunk-Index']);
        sent.push(index);
        if (index === 2 && mode === 'reset' && sent.length <= 5)
          throw Object.assign(Error('reset'), { code: 'ECONNRESET' });
        await consume(init);
        snap.received = [[0, index]];
        snap.received_bytes = Math.min(40, 16 * (index + 1));
        return json(snap);
      });
      const a = add();
      let job;
      if (mode === 'resume') {
        const creation = manager.enqueue(a.id);
        await manager.shutdown();
        job = (await creation)!;
        snap.received = [[0, 1]];
        snap.received_bytes = 32;
        failLogin = true;
        repo.update(job.id, {
          status: 'running',
          checkpoint: { ...repo.checkpoint(job.id)!, session: 'test', chunkSize: 16, submitted: true },
        });
        s.uploader = new UploadManager(s, client());
        s.uploader.resumePending();
      } else job = (await manager.enqueue(a.id))!;
      await vi.waitFor(() => expect(repo.get(job.id)?.transfer?.phase).toBe('retrying'), {
        interval: 10,
        timeout: 3000,
      });
      expect(sent).toEqual(mode === 'reset' ? [0, 1, 2, 2, 2] : []);
      clock.advance(5000);
      await wait(() => expect(repo.get(job.id)?.status).toBe('ok'));
      expect(sent).toEqual(mode === 'reset' ? [0, 1, 2, 2, 2, 2] : mode === 'resume' ? [2] : [0, 1, 2]);
      expect(statusCalls).toBe(mode === 'new' ? 0 : 1);
      expect(initCalls).toBe(mode === 'resume' ? 0 : 1);
    },
  );
  it('never accepts an early task receipt when the body was not sent', async () => {
    const { manager, repo, add } = await setup(new RealWebDavClient({ taskPollIntervalMs: 1 }));
    const a = add();
    let puts = 0;
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      if (init.method === 'MKCOL') return new Response(null, { status: 201 });
      if (url.endsWith('/login')) return json({ token: 'x' });
      if (init.method === 'PUT') {
        puts++;
        return json({ task: { id: 'job' } });
      }
      return json({ id: 'job', state: 2, total_bytes: 0, error: 'incomplete' });
    });
    const job = (await manager.enqueue(a.id, { automatic: true }))!;
    await wait(() => expect(manager.busy).toBe(false));
    expect(repo.get(job.id)?.status).toBe('unconfirmed');
    expect(puts).toBe(1);
    expect(existsSync(a.file)).toBe(true);
  });
  it.each([401, 403])('does not switch to DAV on login refusal %i', async (status) => {
    const { manager, repo, add } = await setup(new RealWebDavClient());
    const methods: string[] = [];
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      methods.push(init.method!);
      return new Response(null, { status: init.method === 'MKCOL' ? 201 : status });
    });
    const a = add(),
      job = (await manager.enqueue(a.id, { automatic: true }))!;
    await wait(() => expect(manager.busy).toBe(false));
    expect(repo.get(job.id)?.status).toBe('failed');
    expect(methods).toEqual(['MKCOL', 'POST']);
    expect(existsSync(a.file)).toBe(true);
  });
  it('keeps verification read-only and resumes only a proven missing range on explicit continue', async () => {
    const { manager, s, repo, add } = await setup(
      new RealWebDavClient({ multipartThresholdBytes: 1, multipartChunkSizeBytes: 16 }),
    );
    const a = add(),
      creating = manager.enqueue(a.id);
    await manager.shutdown();
    const job = (await creating)!;
    repo.update(job.id, {
      status: 'unconfirmed',
      checkpoint: { ...repo.checkpoint(job.id)!, session: 'test', chunkSize: 16, submitted: true },
    });
    const next = new UploadManager(
      s,
      new RealWebDavClient({ multipartThresholdBytes: 1, multipartChunkSizeBytes: 16 }),
    );
    const snap = {
      upload_id: 'test',
      size: 40,
      chunk_size: 16,
      total_chunks: 3,
      state: 'receiving',
      attempt: 0,
      received: [[0, 1]],
      received_bytes: 32,
    };
    const sent: string[] = [];
    let statusCalls = 0;
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      if (url.endsWith('/login')) return json({ token: 'x' });
      if (url.includes('/status?')) {
        statusCalls++;
        return json(snap);
      }
      if (url.endsWith('/chunk')) {
        sent.push((init.headers as Record<string, string>)['X-Chunk-Index']!);
        await consume(init);
        snap.received = [[0, 2]];
        snap.received_bytes = 40;
        return json(snap);
      }
      if (url.endsWith('/complete')) return json({ ...snap, state: 'completed' });
      throw Error('unexpected request');
    });
    await next.retry(job.id, 'continue');
    expect(statusCalls).toBe(0);
    await next.retry(job.id, 'verify');
    await wait(() => expect(next.busy).toBe(false));
    expect(repo.get(job.id)?.status).toBe('unconfirmed');
    expect(statusCalls).toBe(1);
    expect(sent).toEqual([]);
    await next.retry(job.id, 'continue');
    await wait(() => expect(next.busy).toBe(false));
    expect(repo.get(job.id)?.status).toBe('ok');
    expect(statusCalls).toBe(2);
    expect(sent).toEqual(['2']);
  });
  it.each([true, false])('uses an inactivity deadline while verifying (flow=%s)', async (flow) => {
    const file = fixture();
    writeFileSync(file, Buffer.alloc(65536));
    let delivered = 0;
    vi.stubGlobal(
      'fetch',
      async (_url: string, { signal }: RequestInit) =>
        new Response(
          new ReadableStream({
            start(controller) {
              const timer = setInterval(() => {
                if (!flow) return;
                delivered += 4096;
                controller.enqueue(Buffer.alloc(4096));
                if (delivered === 65536) {
                  clearInterval(timer);
                  controller.close();
                }
              }, 15);
              signal!.addEventListener(
                'abort',
                () => {
                  clearInterval(timer);
                  controller.error(signal!.reason);
                },
                { once: true },
              );
            },
          }),
        ),
    );
    const result = new RealWebDavClient({ responseTimeoutMs: 100 }).put(
      root + '/a',
      file,
      'u',
      'p',
      () => {},
      undefined,
      { signal: new AbortController().signal, checkpoint: { verifyOnly: true }, save() {}, report() {} },
    );
    if (flow) await expect(result).resolves.toBeUndefined();
    else await expect(result).rejects.toThrow(/超时|停滞/);
  });
});
