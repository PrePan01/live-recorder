import { describe, expect, it, vi } from 'vitest';
import { recordingSpoolDirectory } from '../../src/recorder/buffered-writer.js';
import { dirname, join } from 'node:path';
import { mkdirSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { buildApp } from '../../src/api/server.js';
import { runMigrations } from '../../src/db/migrations/index.js';
import { UploadManager, RealWebDavClient } from '../../src/core/upload-manager.js';
import { removeOwnedSource } from '../../src/core/upload/files.js';
import { identity } from '../../src/core/upload/transfer.js';
import { root, setup, wait } from './upload-fixtures.js';

const auto = { automatic: true };
describe('upload identity and ownership', () => {
  it.each(['file', 'server', 'account', 'both'])(
    'rejects a queued change of %s, including on retry',
    async (change) => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const put = vi.fn(async () => gate);
      const { s, manager, repo, add } = await setup({ put });
      await manager.enqueue(add().id);
      await manager.enqueue(add().id);
      await wait(() => expect(put).toHaveBeenCalledTimes(2));
      const rec = add(),
        job = (await manager.enqueue(rec.id, auto))!;
      if (change === 'file' || change === 'both') {
        renameSync(rec.file, rec.file + '.bak');
        writeFileSync(rec.file, Buffer.alloc(40, 9));
      }
      if (change !== 'file') {
        const settings = s.settings.load()!;
        s.settings.save({
          ...settings,
          openlist: {
            ...settings.openlist!,
            ...(change === 'account' ? { username: 'other' } : { serverUrl: 'https://other.invalid/dav' }),
          },
        });
      }
      release();
      await wait(() => expect(manager.busy).toBe(false));
      await manager.retry(job.id);
      await wait(() => expect(manager.busy).toBe(false));
      expect(put).toHaveBeenCalledTimes(2);
      expect(existsSync(rec.file)).toBe(true);
      expect(repo.get(job.id)?.error).toContain('变化');
    },
  );
  it.each(['legacy', 'replaced', 'moved', 'removed', 'owned'])(
    'honors the pipeline source identity for %s originals',
    async (change) => {
      const { s, manager, add } = await setup({ async put() {} });
      const rec = add(),
        side = rec.file + '.old';
      writeFileSync(side, 'original');
      const pr = s.pipeline.repo,
        run = pr.createRun({ recordingId: rec.id, configSnapshot: {} });
      const art = pr.createArtifact({ runId: run.id, step: 'sidecar' });
      pr.setArtifact(art.id, {
        path: side,
        status: 'ok',
        sizeBytes: 8,
        ...(change === 'legacy' ? {} : { sourceIdentity: identity(side) }),
      });
      if (change === 'replaced' || change === 'moved') renameSync(side, side + '.bak');
      if (change === 'replaced') writeFileSync(side, 'unrelated');
      if (change === 'removed') (await import('node:fs')).unlinkSync(side);
      await manager.enqueue(rec.id, auto);
      await wait(() => expect(manager.busy).toBe(false));
      expect(existsSync(rec.file)).toBe(false);
      expect(existsSync(side)).toBe(['legacy', 'replaced'].includes(change));
      if (change === 'moved' || change === 'replaced')
        expect(readFileSync(side + '.bak', 'utf8')).toBe('original');
    },
  );
  it('rechecks the isolated file if a replacement wins the rename race', async () => {
    const { add } = await setup({ async put() {} });
    const { file } = add();
    let first = true;
    await expect(
      removeOwnedSource(file, identity(file), () => {
        if (first) {
          first = false;
          renameSync(file, file + '.bak');
          writeFileSync(file, 'replacement');
        }
        return true;
      }),
    ).rejects.toThrow('变化');
    expect(readFileSync(file, 'utf8')).toBe('replacement');
  });
  it('requires explicit restart after replacement and never inherits the delete flag', async () => {
    const put = vi.fn(async () => {});
    const { manager, add, repo, s } = await setup({ put });
    const a = add(),
      creating = manager.enqueue(a.id, auto);
    renameSync(a.file, a.file + '.bak');
    writeFileSync(a.file, 'new');
    const job = (await creating)!;
    await wait(() => expect(manager.busy).toBe(false));
    expect(put).not.toHaveBeenCalled();
    expect(repo.get(job.id)?.status).toBe('failed');
    await manager.retry(job.id, 'restart');
    await wait(() => expect(manager.busy).toBe(false));
    expect(put).toHaveBeenCalledTimes(1);
    expect(repo.get(job.id)?.status).toBe('ok');
    expect(readFileSync(a.file, 'utf8')).toBe('new');
    expect(s.recordings.get(a.id)?.filePath).toBe(a.file);
  });
  it('rejects a reused sidecar path even if there was no conversion', async () => {
    const put = vi.fn(async () => {});
    const { s, manager, add } = await setup({ put });
    const a = add(),
      pr = s.pipeline.repo,
      run = pr.createRun({ recordingId: a.id, configSnapshot: {} });
    const art = pr.createArtifact({ runId: run.id, step: 'sidecar' });
    pr.setArtifact(art.id, { path: a.file, status: 'ok', sourceIdentity: identity(a.file) });
    renameSync(a.file, a.file + '.bak');
    writeFileSync(a.file, 'new');
    await manager.enqueue(a.id, auto);
    await wait(() => expect(manager.busy).toBe(false));
    expect(put).not.toHaveBeenCalled();
    expect(readFileSync(a.file, 'utf8')).toBe('new');
  });
  it('preserves the recovery target when recording bytes still await replay', async () => {
    const { s, manager, add } = await setup({ async put() {} });
    const a = add();
    s.recordingBufferDirectory = join(dirname(a.file), 'spool');
    const dir = recordingSpoolDirectory(s.recordingBufferDirectory, a.file);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, '0-abcd.buffer'), 'pending');
    await manager.enqueue(a.id, auto);
    await wait(() => expect(manager.busy).toBe(false));
    expect(existsSync(a.file)).toBe(true);
    expect(s.recordings.get(a.id)?.filePath).toBe(a.file);
  });
  it('never deletes a file referenced by another recording', async () => {
    const { s, manager, add } = await setup({ async put() {} });
    const a = add();
    s.recordings.update(add().id, { filePath: a.file });
    await manager.enqueue(a.id, auto);
    await wait(() => expect(manager.busy).toBe(false));
    expect(existsSync(a.file)).toBe(true);
  });
  it('does not resubmit a successful job on a late retry', async () => {
    const put = vi.fn(async () => {});
    const { manager, add } = await setup({ put });
    const job = (await manager.enqueue(add().id))!;
    await wait(() => expect(manager.busy).toBe(false));
    await manager.retry(job.id);
    await wait(() => expect(manager.busy).toBe(false));
    expect(put).toHaveBeenCalledTimes(1);
  });
  it.each([false, true])('persists admitted work before shutdown (app.close=%s)', async (full) => {
    const put = vi.fn(async () => {});
    const { manager, s, add, repo } = await setup({ put });
    const app = full ? buildApp(s).app : null;
    await app?.ready();
    let release!: () => void;
    vi.spyOn(s.secretStore, 'has').mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve(true);
        }),
    );
    const pending = manager.enqueue(add().id, auto);
    const shutdown = vi.spyOn(manager, 'shutdown');
    const closing = app ? app.close() : manager.shutdown();
    await wait(() => expect(shutdown).toHaveBeenCalled());
    release();
    const job = await pending;
    await closing;
    expect(job?.status).toBe('queued');
    expect(put).not.toHaveBeenCalled();
    if (!app) {
      const next = new UploadManager(s, { put });
      next.resumePending();
      next.resumePending();
      await wait(() => expect(next.busy).toBe(false));
      expect(repo.get(job!.id)?.status).toBe('ok');
      expect(put).toHaveBeenCalledTimes(1);
    }
  });
  it.each([true, false])(
    'migrates in-flight v62 without replay and only verifies the original destination (matching=%s)',
    async (matching) => {
      const { manager, s, add, repo } = await setup(new RealWebDavClient());
      const a = add(),
        remote = matching ? root + '/old-template/a%231%25.flv' : 'https://old.invalid/dav/archive/a.flv';
      const job = repo.create({
        recordingId: a.id,
        idempotencyKey: 'rec_' + a.id,
        deleteSourceAfterSuccess: true,
      })!;
      repo.update(job.id, { status: 'running', progress: 99, remotePath: remote });
      s.db.exec(
        'DROP INDEX idx_upload_active; ALTER TABLE upload_jobs DROP COLUMN transfer; ALTER TABLE upload_jobs DROP COLUMN checkpoint; ALTER TABLE upload_jobs DROP COLUMN unconfirmed; DELETE FROM schema_version WHERE version>=63',
      );
      runMigrations(s.db);
      const calls: string[] = [];
      vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
        calls.push(init.method + ' ' + url);
        return new Response(readFileSync(a.file));
      });
      manager.resumePending();
      await wait(() => expect(manager.busy).toBe(false));
      expect(calls).toEqual([]);
      expect(repo.get(job.id)).toMatchObject({ status: 'unconfirmed', remotePath: remote });
      await manager.retry(job.id, 'verify');
      await wait(() => expect(manager.busy).toBe(false));
      expect(calls).toEqual(matching ? ['GET ' + remote] : []);
      expect(repo.get(job.id)?.status).toBe(matching ? 'ok' : 'unconfirmed');
      expect(existsSync(a.file)).toBe(true);
    },
  );
});
