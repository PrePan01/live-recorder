import { randomUUID } from 'node:crypto';
import { mkdir, open, rename, unlink } from 'node:fs/promises';
import { platform } from 'node:os';
import { dirname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

// Windows 上旧状态或临时文件可能被短暂占用。正常启动不等待，
// 只有替换失败才退避，累计最多等待 1060 ms，超限保留原始错误。
const retryDelays = [10, 20, 40, 80, 160, 250, 250, 250];

async function replaceStateFile(tmp: string, file: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(tmp, file);
      return;
    } catch (error) {
      const wait = retryDelays[attempt];
      const code = (error as NodeJS.ErrnoException).code;
      if (platform() !== 'win32' || wait === undefined ||
          (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY')) throw error;
      await delay(wait);
    }
  }
}

// 调用方持有实例租约。始终同目录原子替换，重试期间读者仍能读取完整的旧状态。
export async function writeStateFile(file: string, value: object): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.${randomUUID()}.tmp`;
  const handle = await open(tmp, 'wx');
  try {
    try {
      await handle.writeFile(JSON.stringify(value), 'utf8');
    } finally {
      await handle.close();
    }
    await replaceStateFile(tmp, file);
  } catch (error) {
    await unlink(tmp).catch(() => undefined);
    throw error;
  }
}
