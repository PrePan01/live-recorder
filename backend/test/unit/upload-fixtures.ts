import { afterEach, vi } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FakeClock } from '../../src/core/clock.js';
import { buildServices } from '../../src/core/services.js';
import { DEFAULT_SETTINGS } from '../../src/config/defaults.js';
import { UploadManager, type WebDavClient } from '../../src/core/upload-manager.js';
const folders: string[] = [];
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'upload-resume-'));
  folders.push(dir);
  const file = join(dir, 'a#1%.flv');
  writeFileSync(file, Buffer.from(Array.from({ length: 40 }, (_, i) => i)));
  return file;
}
afterEach(() => {
  vi.unstubAllGlobals();
  for (const dir of folders.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const root = 'http://localhost/dav';
async function setup(client: WebDavClient) {
  const clock = new FakeClock();
  const s = buildServices({ dbPath: ':memory:', clock });
  s.settings.save({
    ...structuredClone(DEFAULT_SETTINGS),
    openlist: {
      hasToken: true,
      enabled: true,
      serverUrl: root,
      username: 'u',
      directoryTemplate: '{room}',
      deleteSourceAfterUpload: true,
    },
  });
  await s.secretStore.set('openlist.token', 'secret');
  const room = s.rooms.create({
    platform: 'bilibili',
    url: 'https://live.bilibili.com/1',
    displayName: 'test',
  });
  const add = () => {
    const rec = s.recordings.create({
      roomId: room.id,
      roomName: 'test',
      platform: 'bilibili',
      streamTitle: 'demo',
      streamSessionId: null,
    });
    const file = fixture();
    s.recordings.update(rec.id, { state: 'completed', filePath: file });
    return { id: rec.id, file };
  };
  const manager = (s.uploader = new UploadManager(s, client));
  return { s, manager, clock, repo: manager.uploadRepo, add };
}
const wait = (fn: () => void) => vi.waitFor(fn, { interval: 5, timeout: 2000 });

export { fixture, root, setup, wait };
