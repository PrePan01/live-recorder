import { parentPort, workerData } from 'node:worker_threads';
import { lstat, mkdtemp, open, rename, stat, rm, unlink, type FileHandle } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { tmpdir } from 'node:os';
import Database from 'better-sqlite3';
import { AppError } from '../types/error.js';
import { DanmakuStore } from './store.js';
import { AssRenderer, validSubtitleMessage, srtHeader, srtText } from './subtitle-renderer.js';
import { publishDanmakuFiles, publishExportFile } from './export-files.js';
import type { DanmakuExportFormat, DanmakuExportOptions, ExportOptions, ExportResult, SingleDanmakuExportOptions, SingleDanmakuExportResult } from './export.js';
import type { DanmakuMessage } from './types.js';

/** Flush at 64 KiB; even a huge group at the same timestamp never accumulates in JS. */
class SubtitleWriter {
  private parts: string[] = [];
  private bytes = 0;
  constructor(private file: FileHandle) {}
  async append(text: string): Promise<void> {
    this.parts.push(text); this.bytes += Buffer.byteLength(text);
    if (this.bytes >= 65536) await this.flush();
  }
  async flush(): Promise<void> {
    if (!this.bytes) return;
    await this.file.writeFile(this.parts.join(''), 'utf8');
    this.parts = []; this.bytes = 0;
  }
}
const input = workerData as { recordingFilePath: string; options: ExportOptions; cancellation?: Int32Array; reportProgress?: boolean };
let lastProgress = -Infinity;
function checkpoint() {
  if (input.cancellation && Atomics.load(input.cancellation, 0)) throw new Error('弹幕导出已取消');
  const now = performance.now();
  if (input.reportProgress && now - lastProgress >= 1000) {
    lastProgress = now;
    parentPort!.postMessage({ progress: true });
  }
}
type ExportRow = { seq: number; tMs: number; start: number; wallSeconds: number; text: string };

function xmlLine(row: ExportRow): string {
  const text = row.text.replace(/[^\u0009\u000A\u000D\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  // Bilibili uses playback seconds, mode, size, RGB, sent seconds, pool, sender hash and row ID.
  return `  <d p="${(row.tMs / 1000).toFixed(6)},1,25,16777215,${row.wallSeconds},0,0,${row.seq}">${text}</d>\n`;
}

async function render(db: Database.Database, options: DanmakuExportOptions, files: Partial<Record<DanmakuExportFormat, FileHandle>>): Promise<number> {
  const ass = files.ass && new AssRenderer(options);
  const assFile = files.ass && new SubtitleWriter(files.ass);
  const srtFile = files.srt && new SubtitleWriter(files.srt);
  const xmlFile = files.xml && new SubtitleWriter(files.xml);
  if (ass && assFile) await assFile.append(ass.header());
  await xmlFile?.append('<?xml version="1.0" encoding="UTF-8"?>\n<i>\n');
  const starts = srtFile
    ? db.prepare('SELECT DISTINCT start FROM messages ORDER BY start').iterate() as IterableIterator<{ start: number }>
    : undefined;
  try {
    starts?.next(); // The first start comes from the first row.
    let nextStart = starts?.next().value?.start ?? Infinity;
    let previous = -1, group = 0;
    let processed = 0;
    for (const row of db.prepare('SELECT seq,tMs,start,wallSeconds,text FROM messages ORDER BY start,tMs,seq').iterate() as IterableIterator<ExportRow>) {
      if (processed++ % 256 === 0) checkpoint();
      if (srtFile) {
        if (row.start !== previous) {
          if (group) {
            await srtFile.append('\n');
            nextStart = starts?.next().value?.start ?? Infinity;
          }
          await srtFile.append(srtHeader(++group, row.start, nextStart, options.durationMs));
          previous = row.start;
        }
        await srtFile.append(srtText(row.text) + '\n');
      }
      const line = ass?.line({ tMs: row.tMs, text: row.text } as DanmakuMessage);
      if (line) await assFile?.append(line);
      if (xmlFile) await xmlFile.append(xmlLine(row));
    }
  } finally {
    starts?.return?.();
  }
  await xmlFile?.append('</i>\n');
  await Promise.all([assFile?.flush(), srtFile?.flush(), xmlFile?.flush()]);
  return ass?.count ?? 0;
}

function fileExistsError(): AppError {
  return new AppError('DANMAKU_EXPORT_FILE_EXISTS', '导出目录中已存在同名文件');
}

async function writeSingle(db: Database.Database, options: SingleDanmakuExportOptions, outputPath: string, count: number): Promise<SingleDanmakuExportResult> {
  const stage = await mkdtemp(join(options.directory, '.lr-danmaku-export-'));
  const temporary = join(stage, 'subtitle');
  try {
    const file = await open(temporary, 'wx');
    let assCount: number;
    try {
      assCount = await render(db, options, { [options.format]: file });
    } finally {
      await file.close();
    }
    if (options.overwrite) {
      await rename(temporary, outputPath);
    } else {
      try {
        await publishExportFile(temporary, outputPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw fileExistsError();
        throw error;
      }
    }
    return { path: outputPath, count: options.format === 'ass' ? assCount : count };
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

async function writeBatch(db: Database.Database, options: DanmakuExportOptions, recordingFilePath: string, formats: DanmakuExportFormat[]) {
  const stage = await mkdtemp(join(options.directory, '.lr-danmaku-export-'));
  const files: Partial<Record<DanmakuExportFormat, FileHandle>> = {};
  const sources = formats.map(format => join(stage, 'subtitle.' + format));
  let paths: string[] = [];
  try {
    let assCount: number;
    try {
      for (const [index, format] of formats.entries()) files[format] = await open(sources[index]!, 'wx');
      assCount = await render(db, options, files);
    } finally {
      await Promise.all(Object.values(files).map(file => file.close()));
    }
    checkpoint();
    paths = await publishDanmakuFiles(sources, recordingFilePath, options.directory);
    checkpoint();
    return { paths, assCount };
  } catch (error) {
    await Promise.allSettled(paths.map(path => unlink(path)));
    throw error;
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

async function run(recordingFilePath: string, options: ExportOptions): Promise<ExportResult> {
  checkpoint();
  if (!isAbsolute(options.directory) || !(await stat(options.directory).catch(() => null))?.isDirectory()) {
    throw new AppError('RECORDING_DIRECTORY_INVALID', '请选择有效的导出目录');
  }
  let outputPath: string | undefined;
  if ('format' in options) {
    outputPath = join(options.directory, `${options.fileName}.${options.format}`);
    const target = await lstat(outputPath).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (target && !target.isFile()) throw new AppError('RECORDING_WRITE_FAILED', '导出位置已被目录或特殊文件占用');
    if (target && !options.overwrite) throw fileExistsError();
  }
  const store = await DanmakuStore.openExisting(recordingFilePath);
  if (!store) {
    throw new AppError('RECORDING_EMPTY', 'formats' in options ? '该录像没有可用的弹幕录制文件' : '该录像没有可导出的弹幕');
  }
  const scratch = await mkdtemp(join(tmpdir(), 'lr-danmaku-export-'));
  let db: Database.Database | undefined;
  try {
    db = new Database(join(scratch, 'sort.sqlite'));
    // Sorting and ordered traversal use disk, with a fixed SQLite page cache.
    db.pragma('journal_mode = OFF'); db.pragma('synchronous = OFF');
    db.pragma('temp_store = FILE'); db.pragma('cache_size = -2048');
    db.exec('CREATE TABLE messages (seq INTEGER PRIMARY KEY, tMs REAL NOT NULL, start INTEGER NOT NULL, wallSeconds INTEGER NOT NULL, text TEXT NOT NULL)');
    const insert = db.prepare('INSERT INTO messages (tMs,start,wallSeconds,text) VALUES (?,?,?,?)');
    const gaps = await store.readGaps();
    let count = 0;
    db.exec('BEGIN');
    let processed = 0;
    for await (const m of store.readMessages()) {
      if (processed++ % 256 === 0) checkpoint();
      if (!validSubtitleMessage(m, gaps, options)) continue;
      const wallSeconds = Number.isFinite(m.wallMs) && m.wallMs > 0 ? Math.floor(m.wallMs / 1000) : 0;
      insert.run(m.tMs, Math.floor(m.tMs!), wallSeconds, m.text);
      if (++count % 1000 === 0) db.exec('COMMIT; BEGIN');
    }
    db.exec('COMMIT');
    if (!count) throw new AppError('RECORDING_EMPTY', '该录像没有可定位到视频时间的弹幕');
    db.exec('CREATE INDEX ordered_messages ON messages(start,tMs,seq)');
    if ('format' in options) return await writeSingle(db, options, outputPath!, count);
    if ('formats' in options) {
      if (!options.formats.length) throw new AppError('PIPELINE_CONFIG_INVALID', '未选择弹幕导出格式');
      const { paths } = await writeBatch(db, options, recordingFilePath, options.formats);
      return { paths };
    }
    const { paths: [assPath, srtPath], assCount } = await writeBatch(db, options, recordingFilePath, ['ass', 'srt']);
    return { assPath: assPath!, srtPath: srtPath!, count, assCount };
  } finally {
    db?.close();
    await rm(scratch, { recursive: true, force: true });
  }
}
run(input.recordingFilePath, input.options).then(
  result => parentPort!.postMessage({ result }),
  error => parentPort!.postMessage({ error: { code: error instanceof AppError ? error.code : 'RECORDING_WRITE_FAILED', message: error instanceof Error ? error.message : '弹幕导出失败' } }),
);
