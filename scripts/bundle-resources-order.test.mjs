import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const scriptPath = path.join(root, "frontend/scripts/bundle-resources.mjs");
const windowsConfPath = path.join(root, "frontend/src-tauri/tauri.windows.conf.json");
const statusbarPath = path.join(root, "frontend/src/styles/components/statusbar.css");

test("Windows 在独立构建并复制回收站助手、准备加载器后生成完整性清单", () => {
  const script = readFileSync(scriptPath, "utf8");
  const loaderCalls = [...script.matchAll(/await ensureWebView2Loader\(\)/g)].map(
    (match) => match.index ?? -1,
  );
  assert.equal(loaderCalls.length, 1, "bundle-resources 应只调用一次 ensureWebView2Loader()");
  const helperBuild = script.indexOf("'--package', 'lr-trash-helper'");
  const helperCopy = script.indexOf("copyFileSync(helperSource, helperDest)");
  const integrity = script.indexOf("buildWindowsIntegrity(destDir)");
  assert.ok(helperBuild >= 0 && helperBuild < helperCopy, "必须先独立构建助手再复制");
  assert.ok(helperCopy < integrity && loaderCalls[0] < integrity, "生成清单前必须备齐助手和加载器");

  const windowsConf = JSON.parse(readFileSync(windowsConfPath, "utf8"));
  const resources = windowsConf.bundle?.resources ?? {};
  assert.ok(
    Object.prototype.hasOwnProperty.call(resources, ".bundle/WebView2Loader.dll"),
    "tauri.windows.conf.json 的 bundle.resources 必须包含 .bundle/WebView2Loader.dll",
  );
});

test("statusbar.css 文件末尾只保留单个换行", () => {
  const css = readFileSync(statusbarPath, "utf8");
  assert.ok(css.endsWith("\n"), "statusbar.css 应以换行结尾");
  assert.ok(!css.endsWith("\n\n"), "statusbar.css 末尾不应存在多余空行");
  assert.equal(css, css.trimEnd() + "\n", "statusbar.css 末尾不应存在多余空白或空行");
});
