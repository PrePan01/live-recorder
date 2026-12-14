import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

// Both files are compiled into the desktop executable. Never restore code from
// an unsigned manifest or backup in a writable installation directory.
export function buildWindowsIntegrity(root) {
  const files = [];
  const sources = [];
  function add(path) {
    const bytes = readFileSync(join(root, path));
    if (/\.(?:[cm]?js|json|node|exe|dll)$/i.test(path) && !bytes.some(byte => byte !== 0))
      throw new Error(`Zero-filled runtime file: ${path}`);
    files.push({ path, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
    if (path.startsWith('backend/')) sources.push(bytes);
  }
  function walk(folder) {
    for (const entry of readdirSync(join(root, folder), { withFileTypes: true })) {
      const path = folder + '/' + entry.name;
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) add(path);
      else throw new Error(`Unsupported packaged resource: ${path}`);
    }
  }
  for (const path of ['node.exe', 'WebView2Loader.dll', 'yt-dlp.exe', 'ffmpeg/ffmpeg.exe', 'ffmpeg/ffprobe.exe']) add(path);
  walk('backend');
  if (!files.some(file => file.path === 'backend/dist/index.js')) throw new Error('Missing backend entry');
  const archive = gzipSync(Buffer.concat(sources));
  writeFileSync(join(root, 'repair.gz'), archive);
  writeFileSync(join(root, 'integrity.json'), JSON.stringify(files));
  console.log(`[integrity] ${files.length} resources, ${archive.length} recovery bytes`);
}
