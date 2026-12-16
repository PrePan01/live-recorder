// 验证最终安装包中的资源、运行时和后端启动。
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
  rmSync,
} from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { repositoryRoot as root, readProjectJson } from './project-utils.mjs';
import { createHash } from 'node:crypto';
import { YTDLP_ASSETS, YTDLP_VERSION } from '../frontend/scripts/bundle-youtube.mjs';
import { verifyOptimizedYoutubeRuntime } from '../frontend/scripts/optimize-youtube-runtime.mjs';
import { signingPublicKey } from '../frontend/scripts/sparkle.mjs';
import { detachDmg } from './dmg-cleanup.mjs';
const release = path.join(root, 'release');
const expected = readProjectJson('package.json').version;
let temporary;
let uninstaller;
let mounted = false;
let validationError;
function run(command, args, timeout = 60000) {
  const result = spawnSync(command, args, {
    stdio: 'inherit',
    timeout,
    windowsHide: true,
  });
  if (result.status !== 0 || result.error)
    throw new Error(
      `installation check failed: ${command} (${result.error ?? result.signal ?? result.status})`,
    );
}
function findResources(directory) {
  if (
    existsSync(path.join(directory, 'node.exe')) &&
    existsSync(path.join(directory, 'WebView2Loader.dll')) &&
    existsSync(path.join(directory, 'backend/package.json'))
  )
    return directory;
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      const found = findResources(path.join(directory, entry.name));
      if (found) return found;
    }
  }
}
try {
  let resources;
  if (process.platform === 'win32') {
    temporary = mkdtempSync(path.join(tmpdir(), 'lr-nsis-verify-'));
    const setup = readdirSync(release).find(
      (name) => name.includes(`_${expected}_`) && name.endsWith('-setup.exe'),
    );
    if (!setup) throw new Error('Windows NSIS setup installer missing');
    // NSIS 的 /D 必须放在最后；安装到临时目录，避免影响用户环境。
    run(path.join(release, setup), ['/S', `/D=${temporary}`], 120000);
    uninstaller = path.join(temporary, 'uninstall.exe');
    if (!existsSync(uninstaller)) throw new Error('NSIS installer did not create an uninstaller');
    resources = findResources(temporary);
    if (!resources) throw new Error('Missing Windows installation');
    // This is the isolated NSIS test installation. Exercise both recovery from
    // same-size corruption and the /UPDATE path without auto-launching the UI.
    const entry = path.join(resources, 'backend/dist/index.js');
    const module = path.join(resources, 'backend/node_modules/ws/lib/websocket.js');
    const original = readFileSync(entry);
    const library = readFileSync(module);
    writeFileSync(entry, Buffer.alloc(original.length));
    rmSync(module);
    run(path.join(resources, 'app.exe'), ['--lr-verify-install'], 120000);
    if (!readFileSync(entry).equals(original) || !readFileSync(module).equals(library))
      throw new Error('Embedded backend recovery failed');
    writeFileSync(module, Buffer.alloc(library.length));
    run(path.join(release, setup), ['/S', '/UPDATE', `/D=${temporary}`], 120000);
    if (!readFileSync(module).equals(library)) throw new Error('NSIS update did not restore dependency');
  } else if (process.platform === 'darwin') {
    const dmg = readdirSync(release).filter((name) => name.includes(`_${expected}_`) && name.endsWith('.dmg'));
    if (dmg.length !== 1) throw new Error('Expected one final DMG installer');
    temporary = mkdtempSync(path.join(tmpdir(), 'lr-dmg-verify-'));
    run('hdiutil', ['attach', '-readonly', '-nobrowse', '-noautoopen', '-mountpoint', temporary, path.join(release, dmg[0])]);
    mounted = true;
    const app = path.join(temporary, 'Live Recorder.app');
    run('codesign', ['--verify', '--deep', '--strict', app]);
    if (process.env.SPARKLE_PRIVATE_KEY || process.env.SPARKLE_PUBLIC_KEY) {
      const frameworks = path.join(app, 'Contents/Frameworks');
      const bridge = path.join(frameworks, 'libLiveRecorderUpdater.dylib');
      if (!existsSync(bridge) || !existsSync(path.join(frameworks, 'Sparkle.framework/Sparkle')))
        throw new Error('Installed Sparkle framework or bridge missing');
      const key = spawnSync('/usr/bin/plutil', ['-extract', 'SUPublicEDKey', 'raw', path.join(app, 'Contents/Info.plist')], { encoding: 'utf8' });
      if (key.status !== 0 || key.stdout.trim() !== signingPublicKey()) throw new Error('Installed Sparkle key mismatch');
    }
    resources = path.join(app, 'Contents', 'Resources');
  } else {
    throw new Error('installation validation supports macOS and Windows');
  }
  if (!resources) throw new Error('bundled Node/backend layout is invalid');
  const backend = path.join(resources, 'backend');
  const node = path.join(
    resources,
    process.platform === 'win32' ? 'node.exe' : 'node',
  );
  const version = JSON.parse(
    readFileSync(path.join(backend, 'package.json'), 'utf8'),
  ).version;
  if (version !== expected)
    throw new Error(`stale bundled backend: ${version}, expected ${expected}`);
  run(node, [
    '--expose-gc',
    path.join(backend, 'scripts/check-runtime.mjs'),
    backend,
    '--packaged',
  ]);
  run(node, [path.join(backend, 'scripts/check-startup.mjs'), backend]);
  if (process.platform === 'darwin') {
    // 以构建时另存的摘要为准，不能只信任安装包内的清单。
    const receipt = JSON.parse(readFileSync(path.join(root, 'frontend/src-tauri/.bundle', `youtube-optimized-${process.arch}.json`), 'utf8'));
    const youtube = path.join(resources, 'youtube-runtime');
    if (!await verifyOptimizedYoutubeRuntime(youtube, receipt, process.arch))
      throw new Error('Installed YouTube runtime integrity mismatch');
    run(path.join(youtube, 'yt-dlp_macos'), ['--ignore-config', '--version']);
  } else {
    const youtube = path.join(resources, 'yt-dlp.exe');
    if (createHash('sha256').update(readFileSync(youtube)).digest('hex') !== YTDLP_ASSETS.win32[1])
      throw new Error(`Installed yt-dlp ${YTDLP_VERSION} integrity mismatch`);
    run(youtube, ['--ignore-config', '--version']);
  }
} catch (error) {
  validationError = error;
  throw error;
} finally {
  if (uninstaller && existsSync(uninstaller)) {
    try {
      run(uninstaller, ['/S'], 120000);
    } catch (error) {
      console.warn(`NSIS uninstall cleanup failed: ${error.message}`);
    }
  }
  try {
    if (mounted) {
      await detachDmg(temporary);
      mounted = false;
    }
    // 确认镜像已卸载后才能删除挂载目录。
    if (temporary) rmSync(temporary, { recursive: true, force: true, maxRetries: 5 });
  } catch (error) {
    if (!validationError) throw error;
    // 清理也失败时，保留原始验证错误。
    console.error(`Installation cleanup also failed: ${error.message}`);
  }
}
console.log(`installation payload verified: ${expected}, ${process.platform}/${process.arch}`);
