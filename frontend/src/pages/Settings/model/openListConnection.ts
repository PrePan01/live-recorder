import {
  OPENLIST_LIMIT_MESSAGE,
  openListRateLimit,
} from "../../../utils/upload/openListAutoUpload";
import { SettingsSaveQueue } from "./saveQueue";

export interface ConnectionState {
  phase: "unchecked" | "checking" | "waiting" | "ok" | "error";
  message: string;
}
type Mode = "enable" | "revalidate" | "check";
type Result = "ok" | "error" | "stale" | "waiting";

interface Operations {
  test: () => Promise<{ ok: boolean }>;
  writeEnabled: (enabled: boolean) => Promise<void>;
  rejectedEnable: () => void;
  status: (state: ConnectionState) => void;
}

/** Network probes never occupy the shared configuration write queue. */
export class OpenListConnection {
  private revision = 0;
  private queue: SettingsSaveQueue;
  private operations?: Operations;
  private active?: { mode: Mode; pending: Promise<Result> };
  private retryTimer?: ReturnType<typeof setTimeout>;

  constructor(queue: SettingsSaveQueue, operations?: Operations) {
    this.queue = queue;
    this.operations = operations;
  }
  configure(operations: Operations) {
    this.operations = operations;
  }
  invalidate() {
    this.revision++;
    if (this.retryTimer !== undefined) clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    this.active = undefined;
  }

  // 等待退避不占用保存队列，也不阻塞离开页面。待开启的开关仍由草稿保护。
  hasPendingWrites = () => !!this.active && this.active.mode !== "check";
  async waitForWrites() {
    while (this.active && this.active.mode !== "check")
      await this.active.pending;
  }
  verify(mode: Mode, prepare?: () => Promise<boolean>): Promise<Result> {
    // 保存凭证可能已经触发复检，紧接着的“测试连接”共用同一次请求。
    if (mode === "check" && this.active) return this.active.pending;
    if (this.retryTimer !== undefined) return Promise.resolve("waiting");
    this.invalidate();
    return this.attempt(mode, 0, prepare);
  }

  private attempt(
    mode: Mode,
    retries: number,
    prepare?: () => Promise<boolean>,
  ) {
    const pending = this.run(mode, retries, prepare);
    this.active = { mode, pending };
    const settled = () => {
      if (this.active?.pending === pending) this.active = undefined;
    };
    void pending.then(settled, settled);
    return pending;
  }

  private async run(
    mode: Mode,
    retries: number,
    prepare?: () => Promise<boolean>,
  ): Promise<Result> {
    const operations = this.operations;
    if (!operations) return "stale";
    const revision = this.revision;
    const current = () => revision === this.revision;
    operations.status({ phase: "checking", message: "正在验证连接…" });
    try {
      if (prepare && !(await prepare()))
        throw new Error("请先修正连接配置中的无效输入或保存错误");
      if (!current()) return "stale";
      if (!(await operations.test()).ok) throw new Error("连接异常");
    } catch (error) {
      if (!current()) return "stale";
      const limit = openListRateLimit(error, retries);
      if (limit) {
        const state =
          mode === "revalidate"
            ? "自动上传保持开启。"
            : mode === "enable"
              ? "验证通过后才会开启自动上传。"
              : "";
        if (limit.delay !== null) {
          const seconds = Math.ceil(limit.delay / 1000);
          this.retryTimer = setTimeout(() => {
            this.retryTimer = undefined;
            if (current()) void this.attempt(mode, retries + 1);
          }, limit.delay);
          operations.status({
            phase: "waiting",
            message: `${OPENLIST_LIMIT_MESSAGE}${state}${seconds} 秒后自动重试（第 ${retries + 1}/${limit.total} 次）`,
          });
          return "waiting";
        }
        if (mode === "enable") operations.rejectedEnable();
        operations.status({
          phase: "error",
          message: `${OPENLIST_LIMIT_MESSAGE}已重试 ${retries} 次。${mode === "enable" ? "自动上传尚未开启。" : state}${limit.advice}`,
        });
        return "error";
      }
      const reason = error instanceof Error ? error.message : "连接失败";
      operations.status({ phase: "error", message: reason });
      if (mode === "enable") operations.rejectedEnable();
      if (mode === "revalidate") {
        this.queue.enqueue("upload-enabled", { enabled: false }, async () => {
          if (!current()) return;
          await operations.writeEnabled(false);
          if (current())
            operations.status({
              phase: "error",
              message: `连接检测未通过，已关闭自动上传：${reason}`,
            });
        });
      }
      return "error";
    }
    if (!current()) return "stale";
    if (mode === "enable") {
      this.queue.enqueue("upload-enabled", { enabled: true }, async () => {
        if (!current()) return;
        await operations.writeEnabled(true);
        if (current())
          operations.status({
            phase: "ok",
            message: "自动上传已启用",
          });
      });
    } else
      operations.status({
        phase: "ok",
        message: "目录可访问",
      });
    return "ok";
  }
}
