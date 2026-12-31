import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { buildWindowsIntegrity } from '../frontend/scripts/windows-integrity.mjs';

test('Windows recovery archive covers the staged backend and excludes large tools', t => {
  const root = mkdtempSync(join(tmpdir(), 'lr-integrity-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const files = ['node.exe', 'WebView2Loader.dll', 'yt-dlp.exe', 'ffmpeg/ffmpeg.exe',
    'ffmpeg/ffprobe.exe', 'backend/dist/index.js', 'backend/node_modules/ws/wrapper.mjs',
    'backend/node_modules/keytar/keytar.node', 'backend/package.json', 'backend/lr-trash-helper.exe'];
  for (const file of files) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), file);
  }
  buildWindowsIntegrity(root);
  const entries = JSON.parse(readFileSync(join(root, 'integrity.json')));
  assert.deepEqual(entries.map(e => e.path).sort(), files.sort());
  for (const {path, size, sha256} of entries) {
    assert.equal(size, Buffer.byteLength(path));
    assert.equal(sha256, createHash('sha256').update(path).digest('hex'));
  }
  assert.equal(gunzipSync(readFileSync(join(root, 'repair.gz'))).toString(),
    entries.filter(e => e.path.startsWith('backend/')).map(e => e.path).join(''));
  writeFileSync(join(root, 'backend/node_modules/ws/wrapper.mjs'), Buffer.alloc(554));
  assert.throws(() => buildWindowsIntegrity(root), /Zero-filled runtime file/);
});
