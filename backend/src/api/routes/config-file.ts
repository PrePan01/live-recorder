import { randomUUID } from 'node:crypto';
import { constants, copyFile, link, open, unlink } from 'node:fs/promises';
import { promisify } from 'node:util';
import { gzip, gunzip } from 'node:zlib';
import type { FastifyInstance } from 'fastify';
import { AppError } from '../../types/error.js';

const compress = promisify(gzip);
const decompress = promisify(gunzip);
// 同时约束写出和读取，给不可压缩的 gzip 数据留出封装开销。
const JSON_LIMIT = 256 * 1024 * 1024;
export const FILE_LIMIT = JSON_LIMIT + 1024 * 1024;

export async function encodeBackup(config: unknown, compressed = true) {
  const json = JSON.stringify({ config });
  if (Buffer.byteLength(json) > JSON_LIMIT) {
    throw new AppError('CONFIG_INVALID', '备份超过 256 MiB，未写入文件');
  }
  return compressed ? compress(json) : Buffer.from(json);
}

export function registerBackupParser(app: FastifyInstance, checkIdle: () => void) {
  const parse = app.getDefaultJsonParser('error', 'error');
  app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer' }, (req, body, done) => {
    // 文件类型由内容决定。旧 JSON 可以直接上传，不要求浏览器解析、重编码。
    if (typeof body === 'string') return parse(req, body, done);
    const bytes = body[0] === 0x1f && body[1] === 0x8b
      ? decompress(body, { maxOutputLength: JSON_LIMIT })
      : Promise.resolve(body);
    void bytes.then(buffer => {
      checkIdle();
      if (buffer.length > JSON_LIMIT) throw new RangeError();
      const json = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
      parse(req, json, done);
    }).catch((error: unknown) => {
      if (error instanceof AppError) return done(error);
      const over = error instanceof RangeError || (error as NodeJS.ErrnoException)?.code === 'ERR_BUFFER_TOO_LARGE';
      done(new AppError('CONFIG_INVALID', over ? '备份解压后超过 256 MiB' : '备份损坏或文件格式不正确'));
    });
  });
}

// 以排他方式发布完整文件。补后缀、并发保存或同名软链接都不能覆盖已有备份。
export async function saveBackup(path: string, bytes: Buffer) {
  const temp = path + '.' + randomUUID() + '.tmp';
  const handle = await open(temp, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      await link(temp, path);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') throw new AppError('CONFIG_EXPORT_FAILED', '备份文件已存在，请选择其他文件名');
      if (!['ENOTSUP', 'EPERM', 'ENOSYS', 'EINVAL'].includes(code ?? '')) throw err;
      // FAT 等文件系统没有硬链接，仍须排他创建。
      await copyFile(temp, path, constants.COPYFILE_EXCL);
    }
  } finally {
    await unlink(temp).catch(() => undefined);
  }
}
