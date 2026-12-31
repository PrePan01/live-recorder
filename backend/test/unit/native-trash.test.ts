import { chmod, lstat, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { moveAuthorized, PackagedNativeTrash } from "../../src/storage/native-trash.js";

const temporaryDirs: string[] = [];

/** 回收站目标必须与源文件身份一致，因此测试必须提供真实指纹。 */
async function fingerprintOf(file: string): Promise<string> {
  const info = await lstat(file, { bigint: true });
  return ["file", info.ino, info.birthtimeNs, info.mtimeNs, info.size].join(":");
}

afterEach(async () => {
  for (const directory of temporaryDirs.splice(0).reverse()) {
    await rm(directory, { recursive: true, force: true });
  }
});

function helperSource(mode: string, trashDirectory: string): string {
  return `#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const MODE = ${JSON.stringify(mode)};
const TRASH = ${JSON.stringify(trashDirectory)};
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { input += chunk; });
process.stdin.on('end', () => {
  let payload;
  try { payload = JSON.parse(input); } catch (error) { console.error('bad request'); process.exit(2); }
  if (payload.command === 'probe') {
    if (MODE === 'probe_timeout') { setTimeout(() => {}, 5000); return; }
    if (MODE === 'probe_badjson') { console.log('not-json'); return; }
    if (MODE === 'probe_version') { console.log(JSON.stringify({ version: 2 })); return; }
    if (MODE === 'probe_nonzero') { console.error('probe failed'); process.exit(3); }
    console.log(JSON.stringify({ version: 1 }));
    return;
  }
  if (MODE === 'trash_timeout') { setTimeout(() => {}, 5000); return; }
  if (MODE === 'trash_nonzero') { console.error('move failed'); process.exit(3); }
  if (MODE === 'trash_badjson') { console.log('not-json'); return; }
  if (MODE === 'token') {
    if (!payload.token || payload.token.length < 8 || process.env.LIVE_RECORDER_TRASH_TOKEN !== payload.token) {
      console.error('token mismatch');
      process.exit(2);
    }
  }
  const files = Array.isArray(payload.files) ? payload.files : [];
  if (MODE === 'missing_result') { console.log(JSON.stringify({ results: [] })); return; }
  fs.mkdirSync(TRASH, { recursive: true });
  const results = [];
  for (let i = 0; i < files.length; i += 1) {
    const file = files[i];
    if (MODE === 'partial_failure' && i === 1) {
      results.push({ path: file.path, status: 'failed', reason: 'simulated write failure' });
      continue;
    }
    const target = path.join(TRASH, i + '-' + path.basename(file.path));
    fs.renameSync(file.path, target);
    if (MODE === 'no_trash_path') results.push({ path: file.path, status: 'moved' });
    else if (MODE === 'missing_trash') results.push({ path: file.path, status: 'moved', trashPath: target + '.missing' });
    else if (MODE === 'keep_source') {
      fs.copyFileSync(target, file.path);
      results.push({ path: file.path, status: 'moved', trashPath: target });
    } else if (MODE === 'wrong_result_path') {
      results.push({ path: file.path + '.wrong', status: 'moved', trashPath: target });
    } else {
      results.push({ path: file.path, status: 'moved', trashPath: target });
    }
  }
  console.log(JSON.stringify({ results }));
});
`;
}

async function setup(mode: string, options: { executable?: boolean } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "lr-native-trash-"));
  temporaryDirs.push(root);
  const helper = path.join(root, `helper-${mode}.cjs`);
  const trash = path.join(root, "fake-trash");
  await writeFile(helper, helperSource(mode, trash));
  if (options.executable !== false) await chmod(helper, 0o755);
  const source = path.join(root, "source.flv");
  await writeFile(source, "video-content");
  const native = new PackagedNativeTrash({
    platform: "darwin",
    env: { LIVE_RECORDER_TRASH_HELPER: helper },
    probeTimeoutMs: 1_500,
    moveTimeoutMs: 1_500,
  });
  return { root, helper, trash, source, native };
}

describe("PackagedNativeTrash 契约", () => {
  it("不支持的平台返回不可用，move 返回 unsupported 且不触碰文件", async () => {
    const native = new PackagedNativeTrash({ platform: "linux" });
    expect(await native.availability()).toEqual({
      available: false,
      reason: "当前系统不支持系统回收站自动清理",
    });
    const result = await native.move([{ path: "/tmp/a.flv", fingerprint: "fp" }]);
    expect(result).toEqual([
      { path: "/tmp/a.flv", status: "unsupported", reason: "当前系统不支持系统回收站自动清理" },
    ]);
  });

  it("开发环境只使用当次构建的助手，失败时不回退到其他版本", async () => {
    const { helper } = await setup("ok");
    const probe = (dev: string, explicit = "") => new PackagedNativeTrash({
      platform: "darwin",
      env: { LIVE_RECORDER_TRASH_HELPER: explicit, LR_DEV_TRASH_HELPER: dev },
    }).availability();
    expect((await probe(helper)).available).toBe(true);
    expect((await probe("")).available).toBe(false);
    expect((await probe(helper + ".missing")).available).toBe(false);
    expect((await probe("", helper)).available).toBe(true);
  });

  it("缺少助手或不可执行时返回明确原因", async () => {
    const missing = new PackagedNativeTrash({
      platform: "darwin",
      env: { LIVE_RECORDER_TRASH_HELPER: "/tmp/lr-helper-does-not-exist" },
    });
    expect(await missing.availability()).toEqual({
      available: false,
      reason: "本机回收站助手缺失，自动清理已停用",
    });
    if (process.platform === "win32") return;
    const setupResult = await setup("ok", { executable: false });
    expect(await setupResult.native.availability()).toEqual({
      available: false,
      reason: "本机回收站助手缺失，自动清理已停用",
    });
  });

  it.each([
    ["probe_version", "本机回收站助手版本不匹配"],
    ["probe_badjson", "本机回收站助手不可用"],
    ["probe_nonzero", "本机回收站助手不可用"],
  ])("probe 异常 %s 时返回不可用", async (mode, reason) => {
    const { native } = await setup(mode);
    expect(await native.availability()).toEqual({ available: false, reason });
  });

  it("probe 超时返回超时原因", async () => {
    const { helper } = await setup("probe_timeout");
    const nativeWithShortTimeout = new PackagedNativeTrash({
      platform: "darwin",
      env: { LIVE_RECORDER_TRASH_HELPER: helper },
      probeTimeoutMs: 120,
    });
    const availability = await nativeWithShortTimeout.availability();
    expect(availability.available).toBe(false);
    expect(availability.reason).toContain("超时");
  });

  it("成功移动时校验源文件消失、回收站文件身份与一次性 token", async () => {
    const { native, source, trash } = await setup("token");
    expect(await native.availability()).toEqual({ available: true });
    const results = await native.move([
      { path: source, fingerprint: await fingerprintOf(source) },
    ]);
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ path: source, status: "moved" });
    expect(results[0]?.trashPath).toBeTruthy();
    await expect(readFile(source)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(results[0]!.trashPath!, "utf8")).toBe("video-content");
    expect(results[0]!.trashPath!.startsWith(trash)).toBe(true);
  });

  it("部分文件失败时保留逐条结果，不把失败项当 moved", async () => {
    const { native, root } = await setup("partial_failure");
    const second = path.join(root, "second.flv");
    await writeFile(second, "second");
    const first = await firstFile(root);
    const results = await native.move([
      { path: first, fingerprint: await fingerprintOf(first) },
      { path: second, fingerprint: await fingerprintOf(second) },
    ]);
    expect(results.map((item) => item.status)).toEqual(["moved", "failed"]);
    expect(results[1]?.reason).toContain("simulated write failure");
    await expect(readFile(second)).resolves.toBeTruthy();
  });

  it.each([
    ["no_trash_path", "无法确认文件已进入系统回收站"],
    ["missing_trash", "在系统回收站中找不到对应文件"],
    ["keep_source", "源文件仍在原位置"],
    ["wrong_result_path", "回收站结果缺失"],
    ["missing_result", "回收站结果缺失"],
    ["trash_badjson", "JSON"],
  ])("响应异常 %s 标记 unconfirmed", async (mode, reason) => {
    const { native, source } = await setup(mode);
    const results = await native.move([
      { path: source, fingerprint: await fingerprintOf(source) },
    ]);
    expect(results).toHaveLength(1);
    expect(results[0]?.status).toBe("unconfirmed");
    expect(results[0]?.reason).toContain(reason);
  });

  it("助手非 0 退出时全部标记 unconfirmed 并带上 stderr 原因", async () => {
    const { native, source } = await setup("trash_nonzero");
    const results = await native.move([
      { path: source, fingerprint: await fingerprintOf(source) },
    ]);
    // 助手可能已经移动了部分文件，绝不能把异常退出当成"未移动"。
    expect(results).toEqual([
      { path: source, status: "unconfirmed", reason: "move failed" },
    ]);
  });

  it("移动超时标记 unconfirmed 且不误报 moved", async () => {
    const { native, source, helper } = await setup("trash_timeout");
    const short = new PackagedNativeTrash({
      platform: "darwin",
      env: { LIVE_RECORDER_TRASH_HELPER: helper },
      probeTimeoutMs: 1_000,
      moveTimeoutMs: 120,
    });
    const results = await short.move([
      { path: source, fingerprint: await fingerprintOf(source) },
    ]);
    expect(results).toEqual([
      {
        path: source,
        status: "unconfirmed",
        reason: "原生回收站操作超时，移动结果无法确认",
      },
    ]);
    expect(await readFile(source, "utf8")).toBe("video-content");
    void native;
  });

  it("拒绝相对路径、通配符和问号路径，且不触碰任何文件", async () => {
    const { native, source, root } = await setup("ok");
    const results = await native.move([
      { path: source, fingerprint: await fingerprintOf(source) },
      { path: "relative/file.flv", fingerprint: "fp" },
      { path: path.join(root, "*.flv"), fingerprint: "fp" },
      { path: path.join(root, "a?b.flv"), fingerprint: "fp" },
    ]);
    expect(results).toHaveLength(4);
    expect(results.every((item) => item.status === "failed" && item.reason === "文件清单不合法")).toBe(true);
    expect(await readFile(source, "utf8")).toBe("video-content");
  });

  it("文件路径含 shell 元字符时通过 JSON/stdin 安全传递，不执行 shell", async () => {
    const { native, root } = await setup("ok");
    const tricky = path.join(root, "safe;touch injected.flv");
    await writeFile(tricky, "tricky");
    const results = await native.move([
      { path: tricky, fingerprint: await fingerprintOf(tricky) },
    ]);
    expect(results[0]?.status).toBe("moved");
    await expect(readFile(path.join(root, "injected.flv"))).rejects.toMatchObject({ code: "ENOENT" });
  });
});

let firstFileCounter = 0;
async function firstFile(root: string): Promise<string> {
  firstFileCounter += 1;
  const file = path.join(root, `first-${firstFileCounter}.flv`);
  await writeFile(file, "first");
  return file;
}

it.each(["stop-first", "stop-second", "throw", "all", "wrong-index"])(
  "逐文件许可 %s，助手只能移动已获许可的文件",
  async mode => {
    const { native, root, source, helper } = await setup("controlled");
    const second = path.join(root, "second.mp4");
    await writeFile(second, "second");
    await writeFile(helper, `#!/usr/bin/env node
const fs = require('fs');
const lines = require('readline').createInterface({input:process.stdin});
let request, index = 0;
const results = [];
function next() {
  if (index < request.files.length) console.log('READY ' + (process.env.WRONG ? 99 : index));
}
lines.on('line', line => {
  if (!request) {
    request = JSON.parse(line);
    if (request.command === 'probe') return;
    if (request.command !== 'trash-controlled' || request.files.length !== 2) process.exit(2);
    return next();
  }
  if (line !== 'GO ' + index) process.exit(2);
  const path = request.files[index++].path;
  const trashPath = path + '.fake';
  fs.renameSync(path, trashPath);
  results.push({path, status:'moved', trashPath});
  next();
});
lines.on('close', () => {
  if (request.command === 'probe') return console.log(JSON.stringify({version:1, controlled:true}));
  for (const file of request.files.slice(index)) results.push({path:file.path, status:'not_attempted'});
  console.log(JSON.stringify({results}));
});`.replace("process.env.WRONG", String(mode === "wrong-index")));
    const files = await Promise.all([source, second].map(async path => ({
      path, fingerprint: await fingerprintOf(path),
    })));
    const dispatch = await native.prepareMove();
    let calls = 0;
    const results = await moveAuthorized(dispatch, files, [], () => {
      calls++;
      if (mode === "throw") throw Error("gate unavailable");
      return mode === "all" || (mode === "stop-second" && calls === 1);
    });
    const moved = mode === "all" ? 2 : mode === "stop-second" ? 1 : 0;
    expect(calls).toBe(mode === "wrong-index" ? 0 : moved ? 2 : 1);
    expect(results.map(result => result.status)).toEqual(
      files.map((_, index) => index < moved ? "moved" : "not_attempted"),
    );
    for (const [index, file] of files.entries()) {
      expect(await fingerprintOf(file.path + (index < moved ? ".fake" : ""))).toBe(file.fingerprint);
    }
  },
);

it("旧助手仅收到单个目标，首个请求保留完整的只读预检清单", async () => {
  const files = ["a", "b", "c"].map(path => ({ path, fingerprint: "fingerprint" }));
  const witnesses = [{ path: "other", fingerprint: "other" }];
  let calls = 0;
  const replies = await moveAuthorized(async (targets, proof) => {
    calls++;
    expect(targets).toEqual([files[0]]);
    expect(proof?.witnesses).toEqual([...witnesses, ...files.slice(1)]);
    return [{ path: "a", status: "moved" }];
  }, files, witnesses, index => index === 0);
  expect(calls).toBe(1);
  expect(replies.map(reply => reply.status)).toEqual(["moved", "not_attempted", "not_attempted"]);
});
