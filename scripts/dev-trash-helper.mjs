import { execFileSync } from 'node:child_process';
import { isAbsolute, join } from 'node:path';
import { repositoryRoot } from './project-utils.mjs';

// Ask Cargo for the actual executable, including when using a cached build
// or a custom target directory. Never infer freshness from file timestamps.
function buildHelper(env, run) {
  const output = run('cargo', [
    'build', '--locked', '--package', 'lr-trash-helper', '--message-format=json-render-diagnostics',
  ], {
    cwd: join(repositoryRoot, 'frontend', 'src-tauri'),
    env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'],
  });
  for (const line of output.trim().split('\n')) {
    if (!line) continue;
    const { reason, target, executable } = JSON.parse(line);
    if (reason === 'compiler-artifact' && target.name === 'lr-trash-helper'
        && target.kind.includes('bin') && executable && isAbsolute(executable)) return executable;
  }
  throw new Error('Cargo 未返回回收站助手的可执行文件路径');
}

export function prepareDevTrashHelper({
  required = false, env = process.env, platform = process.platform, run = execFileSync,
} = {}) {
  if (!['darwin', 'win32'].includes(platform) || env.LIVE_RECORDER_TRASH_HELPER?.trim()) return;
  try {
    env.LR_DEV_TRASH_HELPER = buildHelper(env, run);
  } catch (error) {
    if (required) throw error;
    // Web development also works without Rust. Do not use stale local builds.
    env.LR_DEV_TRASH_HELPER = '';
    console.warn(`[dev] 回收站助手构建失败，本次停用自动清理（${error.message}）`);
  }
}
