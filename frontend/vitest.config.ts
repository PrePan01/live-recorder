import { defineConfig } from "vitest/config";

// 纯函数单测运行在 node；组件测试通过文件头 `// @vitest-environment jsdom` 启用 DOM。
export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.test.{ts,tsx}"],
    setupFiles: ["src/test/setup.ts"],
  },
});
