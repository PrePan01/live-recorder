// Sparkle is packaged only for macOS. Its SDK archive is pinned independently of the update feed.
import { execFileSync } from 'node:child_process';
import { createHash, createPrivateKey, createPublicKey } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const sdkVersion = '2.10.1';
const digest = '1a856d2a9edb8e628de88121d7be04cf0e2167f8641650b78fca00b14244cf27';
const cache = fileURLToPath(new URL('../src-tauri/target/sparkle/', import.meta.url));

export function signingPublicKey() {
  const secret = process.env.SPARKLE_PRIVATE_KEY?.trim();
  if (!secret) {
    if (process.env.LR_REQUIRE_SIGNATURE === '1') throw new Error('macOS release requires SPARKLE_PRIVATE_KEY (base64 Ed25519 seed)');
    return process.env.SPARKLE_PUBLIC_KEY || null;
  }
  if (!/^[A-Za-z0-9+/]{43}=$/.test(secret)) throw new Error('Invalid Sparkle Ed25519 seed');
  const key = createPrivateKey({
    key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.from(secret, 'base64')]),
    type: 'pkcs8', format: 'der',
  });
  const pub = createPublicKey(key).export({ format: 'jwk' });
  const value = Buffer.from(pub.x, 'base64url').toString('base64');
  if (process.env.SPARKLE_PUBLIC_KEY && process.env.SPARKLE_PUBLIC_KEY !== value)
    throw new Error('Sparkle release key differs from SPARKLE_PUBLIC_KEY');
  return value;
}

export function withSdk(callback) {
  mkdirSync(cache, { recursive: true });
  const archive = join(cache, `Sparkle-${sdkVersion}.tar.xz`);
  const work = mkdtempSync(join(tmpdir(), 'lr-sparkle-'));
  try {
    if (!existsSync(archive))
      execFileSync('/usr/bin/curl', ['--fail', '--location', '--retry', '3', '--output', archive,
        `https://github.com/sparkle-project/Sparkle/releases/download/${sdkVersion}/Sparkle-${sdkVersion}.tar.xz`]);
    if (createHash('sha256').update(readFileSync(archive)).digest('hex') !== digest) {
      rmSync(archive);
      throw new Error('Sparkle SDK checksum mismatch');
    }
    execFileSync('/usr/bin/tar', ['-xf', archive, '-C', work]);
    return callback(work);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

export function sparkleBundleConfig(sdk, publicKey) {
  if (!/^[A-Za-z0-9+/]{43}=$/.test(publicKey)) throw new Error('Invalid Sparkle public key');
  const bridge = join(sdk, 'libLiveRecorderUpdater.dylib');
  execFileSync('/usr/bin/clang', ['-dynamiclib', '-fobjc-arc', '-mmacosx-version-min=12.0',
    '-F', sdk, '-framework', 'Sparkle', '-framework', 'Cocoa', '-Wl,-rpath,@loader_path',
    fileURLToPath(new URL('../src-tauri/src/platform/sparkle.m', import.meta.url)), '-o', bridge]);
  const plist = join(sdk, 'LiveRecorderInfo.plist');
  writeFileSync(plist, `<?xml version="1.0" encoding="utf-8"?><plist version="1.0"><dict>
<key>SUPublicEDKey</key><string>${publicKey}</string>
<key>SUEnableAutomaticChecks</key><false/><key>SUAllowsAutomaticUpdates</key><false/>
<key>SUVerifyUpdateBeforeExtraction</key><true/><key>SURequireSignedFeed</key><true/>
</dict></plist>`);
  return { bundle: { macOS: {
    frameworks: [join(sdk, 'Sparkle.framework')],
    files: {
      'Frameworks/libLiveRecorderUpdater.dylib': bridge,
      'Resources/Sparkle-LICENSE.txt': join(sdk, 'LICENSE'),
    },
    infoPlist: plist,
  } } };
}

export function writeAppcast(sdk, dmg, version, notes = []) {
  const tool = join(sdk, 'bin/sign_update');
  const input = process.env.SPARKLE_PRIVATE_KEY.trim() + '\n';
  const signature = execFileSync(tool, ['--ed-key-file', '-', '-p', dmg], { input, encoding: 'utf8' }).trim();
  execFileSync(tool, ['--ed-key-file', '-', '--verify', dmg, signature], { input });
  const name = basename(dmg).replaceAll(' ', '.');
  if (!/^\d+\.\d+\.\d+$/.test(version) || !/^[\w.-]+\.dmg$/.test(name)) throw new Error('Invalid appcast asset');
  const description = [...notes, '录制和保存任务结束后将安装并重启。'].join('\n')
    .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  const feed = join(dirname(dmg), `Live.Recorder_${version}_appcast.xml`);
  writeFileSync(feed, `<?xml version="1.0" encoding="utf-8"?>
<rss version="2.0" xmlns:sparkle="http://www.andymatuschak.org/xml-namespaces/sparkle">
<channel><title>Live Recorder</title><item>
<title>Live Recorder ${version}</title><sparkle:version>${version}</sparkle:version>
<sparkle:minimumSystemVersion>12.0</sparkle:minimumSystemVersion>
<description sparkle:format="plain-text">${description}</description>
<enclosure url="https://cdn.live-rec.bspartner.top/${name}" length="${statSync(dmg).size}" type="application/octet-stream" sparkle:edSignature="${signature}" />
</item></channel></rss>\n`);
  execFileSync(tool, ['--ed-key-file', '-', feed], { input });
  execFileSync(tool, ['--ed-key-file', '-', '--verify', feed], { input });
  return feed;
}
