import path from 'node:path';
import { stat, open, mkdir } from 'node:fs/promises';
import type { AppSettings, Platform, RecordingFormat } from '../types/index.js';
import { NAMING_VARS } from '../types/index.js';

type NamingVariable = (typeof NAMING_VARS)[number];
const namingVariablePattern = new RegExp(`\\{(${NAMING_VARS.join('|')})\\}`, 'g');

export function replaceNamingVariables(template: string, values: Record<NamingVariable, string>): string {
  return template.replace(namingVariablePattern, (_, variable: NamingVariable) => values[variable]);
}

/** 按 UTF-8 字节截断（不切断多字节字符）：文件名单段上限 255B，扣除模板后缀余量后取 160B。 */
function truncateBytes(input: string, maxBytes: number): string {
  const buf = Buffer.from(input, 'utf8');
  if (buf.length <= maxBytes) return input;
  let end = maxBytes;
  while (end > 0 && ((buf[end] ?? 0) & 0xc0) === 0x80) end -= 1;
  return buf.subarray(0, end).toString('utf8');
}

function sanitize(name: string): string {
  const cleaned = name.trim().replace(/[\\/:*?"<>|\s]+/g, '_').replace(/^_+|_+$/g, '');
  if (!cleaned) return 'unknown';
  // 超长房间名不再原样入路径：截到 160 字节（255B 段上限内的安全余量），防建文件时 ENAMETOOLONG 被误报成「保存目录无效」。
  return truncateBytes(cleaned, 160).replace(/_+$/g, '') || 'unknown';
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/** ISO（UTC）→ 本地时间各部分。文件名日期应反映用户本地日期（PrePan：9月3日凌晨录制不应命名为9月2日）。 */
function localParts(iso: string): { date: string; time: string; slug: string } {
  const d = new Date(iso);
  const date = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  const time = `${pad2(d.getHours())}_${pad2(d.getMinutes())}_${pad2(d.getSeconds())}`;
  const slug = `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}_${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`;
  return { date, time, slug };
}

export function timestampSlug(iso: string): string {
  return localParts(iso).slug;
}

/** 改名落盘用的基名净化：与历史改名接口同规则（保留空格、替换文件名非法字符、限长 120）。 */
export function sanitizeRenameBase(s: string): string {
  return s.replace(/[\\/:*?"<>|]/g, '_').slice(0, 120) || 'recording';
}

/**
 * 同目录唯一命名：目标已存在或在保护名单里就加 ` (1)`、` (2)`… 绝不覆盖既有文件；
 * selfPath 是文件当前所在路径（它自己不算撞名）。保护名单用于源文件等永不可被指向的路径。
 */
export async function uniqueTargetPath(
  dir: string,
  base: string,
  ext: string,
  protectPaths: string[],
  selfPath?: string,
): Promise<{ targetPath: string; base: string }> {
  const protect = new Set(protectPaths.map((p) => path.resolve(p)));
  const self = selfPath ? path.resolve(selfPath) : undefined;
  for (let n = 0; n < 1000; n++) {
    const candidateBase = n === 0 ? base : `${base} (${n})`;
    const targetPath = path.join(dir, candidateBase + ext);
    const resolved = path.resolve(targetPath);
    if (resolved === self) return { targetPath, base: candidateBase };
    if (protect.has(resolved)) continue;
    const exists = await stat(targetPath).then(() => true).catch(() => false);
    if (!exists) return { targetPath, base: candidateBase };
  }
  const targetPath = path.join(dir, `${base}-${Date.now()}${ext}`);
  return { targetPath, base: path.basename(targetPath, ext) };
}

type RecordingSubfolders = Pick<AppSettings, 'recordingPlatformSubfolder' | 'recordingRoomSubfolder'>;

export function recordingFolderPath(
  root: string,
  platform: Platform,
  displayName: string,
  settings: RecordingSubfolders = {},
): string {
  const platformFolder = settings.recordingPlatformSubfolder === false ? '' : platform;
  const roomFolder = settings.recordingRoomSubfolder === false ? '' : sanitize(displayName);
  return path.join(root, platformFolder, roomFolder === '.' || roomFolder === '..' ? 'unknown' : roomFolder);
}

/** 录制文件路径：source_flv 直写用 .flv；mp4_after 录制阶段仍落 .flv，完成后转 MP4。template 为 V5 命名规则。 */
export function recordingFilePath(recordingDirectory: string, platform: Platform, displayName: string, startedAtIso: string, format?: RecordingFormat, template?: string | null, quality?: string, roomId?: string, roomTitle?: string | null, subfolders?: RecordingSubfolders): string {
  const ext = platform === 'youtube' ? '.mkv' : '.flv';
  const base = resolveBaseName(displayName, startedAtIso, platform, quality, roomId, template, roomTitle);
  return path.join(recordingFolderPath(recordingDirectory, platform, displayName, subfolders), `${base}${ext}`);
}

/** 解析文件基名：template 为空用时间戳；否则按变量替换+过滤。 */
export function resolveBaseName(displayName: string, startedAtIso: string, platform: Platform, quality?: string, roomId?: string, template?: string | null, roomTitle?: string | null): string {
  if (!template) return timestampSlug(startedAtIso);
  const { date, time } = localParts(startedAtIso);
  const room = sanitize(displayName);
  const name = replaceNamingVariables(template, {
    room,
    platform,
    date,
    time,
    quality: quality ?? '',
    roomId: roomId ?? '',
    roomTitle: roomTitle?.replace(/[\u0000-\u001f\u007f]/g, ' ').trim() || room,
  });
  return sanitize(name);
}

/** Reserve atomically when channel and video monitors happen to choose the same name. */
export async function reserveRecordingPath(preferred: string): Promise<string> {
  const file = path.parse(preferred);
  await mkdir(file.dir, { recursive: true });
  for (let attempt = 0; attempt < 1000; attempt++) {
    const target = await uniqueTargetPath(file.dir, file.name, file.ext, []);
    try { const handle = await open(target.targetPath, 'wx'); await handle.close(); return target.targetPath; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  }
  throw new Error('Unable to reserve a recording file');
}
