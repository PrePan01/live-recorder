import { constants } from 'node:fs';
import { copyFile, link, unlink } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';
import { AppError } from '../types/error.js';

export async function publishExportFile(source: string, target: string): Promise<void> {
  await link(source, target).catch(async (error: NodeJS.ErrnoException) => {
    // Some network shares and removable filesystems cannot create hard links.
    if (!['ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EXDEV', 'EPERM'].includes(error.code ?? '')) throw error;
    await copyFile(source, target, constants.COPYFILE_EXCL);
  });
}

/** Give all formats the same suffix and leave existing files intact. */
export async function publishDanmakuFiles(sources: string[], videoPath: string, directory = dirname(videoPath)): Promise<string[]> {
  const stem = basename(videoPath, extname(videoPath))
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').replace(/[. ]+$/g, '') || '录像';
  for (let index = 0; index < 10000; index++) {
    const base = index ? `${stem} (${index})` : stem;
    const published: string[] = [];
    try {
      for (const source of sources) {
        const target = join(directory, base + extname(source));
        await publishExportFile(source, target);
        published.push(target);
      }
      return published;
    } catch (error) {
      await Promise.all(published.map(file => unlink(file)));
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  throw new AppError('RECORDING_WRITE_FAILED', '导出目录中同名文件过多');
}
