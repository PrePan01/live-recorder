import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { prepareDevTrashHelper } from './dev-trash-helper.mjs';

for (const platform of ['darwin', 'win32']) {
  test(`${platform} 开发启动使用 Cargo 指定的助手，包括自定义目录和缓存命中`, () => {
    const env = { LR_DEV_TRASH_HELPER: 'old' };
    const executable = resolve('custom target', 'debug', platform === 'win32' ? 'lr-trash-helper.exe' : 'lr-trash-helper');
    const run = (cmd, args) => {
      assert.equal(cmd, 'cargo');
      assert.deepEqual(args, ['build', '--locked', '--package', 'lr-trash-helper', '--message-format=json-render-diagnostics']);
      return [
        { reason: 'compiler-artifact', target: { name: 'other', kind: ['bin'] }, executable: resolve('other') },
        { reason: 'compiler-artifact', target: { name: 'lr-trash-helper', kind: ['bin'] }, executable, fresh: true },
      ].map(item => JSON.stringify(item)).join('\r\n');
    };
    prepareDevTrashHelper({ platform, env, run, required: true });
    assert.equal(env.LR_DEV_TRASH_HELPER, executable);
  });
}

test('缺少 Rust、构建失败或产物缺失时，Web 禁止旧助手，桌面停止启动', t => {
  t.mock.method(console, 'warn', () => {});
  for (const run of [() => { throw new Error('ENOENT'); }, () => '', () => 'invalid']) {
    const env = { LR_DEV_TRASH_HELPER: 'stale' };
    const options = { platform: 'darwin', env, run };
    prepareDevTrashHelper(options);
    assert.equal(env.LR_DEV_TRASH_HELPER, '');
    assert.throws(() => prepareDevTrashHelper({ ...options, required: true }));
  }
});

test('保留显式助手，并跳过不支持的平台', () => {
  const env = { LIVE_RECORDER_TRASH_HELPER: '/custom/helper' };
  const run = () => assert.fail('unexpected cargo invocation');
  prepareDevTrashHelper({ platform: 'darwin', env, run, required: true });
  assert.deepEqual(env, { LIVE_RECORDER_TRASH_HELPER: '/custom/helper' });
  prepareDevTrashHelper({ platform: 'linux', env: {}, run, required: true });
});
