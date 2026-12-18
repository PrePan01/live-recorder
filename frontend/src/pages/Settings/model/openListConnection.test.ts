import { ApiError } from "../../../types/error";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OpenListConnection } from "./openListConnection";
import { SettingsSaveQueue } from "./saveQueue";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function setup(test: () => Promise<{ ok: boolean }>) {
  const queue = new SettingsSaveQueue();
  const writeEnabled = vi.fn(async (_enabled: boolean) => {});
  const rejectedEnable = vi.fn();
  const status = vi.fn();
  const connection = new OpenListConnection(queue, { test, writeEnabled, rejectedEnable, status });
  return { queue, connection, writeEnabled, rejectedEnable, status };
}
describe("OpenList connection coordination", () => {
  it("tracks consequential probes for navigation while excluding read-only manual tests", async () => {
    const probe = deferred<{ ok: boolean }>();
    const { queue, connection, writeEnabled } = setup(() => probe.promise);
    const checking = connection.verify("enable");
    expect(connection.hasPendingWrites()).toBe(true);
    const waiting = connection.waitForWrites();
    probe.resolve({ ok: true });
    await checking;
    await waiting;
    await queue.flush();
    expect(connection.hasPendingWrites()).toBe(false);
    expect(writeEnabled).toHaveBeenCalledWith(true);
    await connection.verify("check");
    expect(connection.hasPendingWrites()).toBe(false);
  });
  it("does not occupy the write queue while a network probe is pending", async () => {
    const probe = deferred<{ ok: boolean }>();
    const { queue, connection, writeEnabled } = setup(() => probe.promise);
    const checking = connection.verify("revalidate");
    const save = vi.fn(async () => {});
    queue.enqueue("theme", { theme: "dark" }, save);
    queue.enqueue("quality", { quality: "720p" }, save);
    expect(await queue.flush()).toBe(true);
    expect(save).toHaveBeenCalledTimes(2);
    expect(writeEnabled).not.toHaveBeenCalled();
    probe.resolve({ ok: true });
    expect(await checking).toBe("ok");
  });
  it("enables only after the saved configuration passes verification", async () => {
    const probe = deferred<{ ok: boolean }>();
    const { queue, connection, writeEnabled } = setup(() => probe.promise);
    const checking = connection.verify("enable");
    expect(writeEnabled).not.toHaveBeenCalled();
    probe.resolve({ ok: true });
    await checking;
    await queue.flush();
    expect(writeEnabled).toHaveBeenCalledExactlyOnceWith(true);
  });
  it("rejects enabling without ever writing an enabled state on verification failure", async () => {
    const { connection, writeEnabled, rejectedEnable } = setup(async () => { throw new Error("offline"); });
    expect(await connection.verify("enable")).toBe("error");
    expect(writeEnabled).not.toHaveBeenCalled();
    expect(rejectedEnable).toHaveBeenCalledOnce();
  });
  it("ignores an older failed probe after credentials change", async () => {
    const probe = deferred<{ ok: boolean }>();
    const { queue, connection, writeEnabled, status } = setup(() => probe.promise);
    const checking = connection.verify("revalidate");
    connection.invalidate();
    probe.reject(new Error("old credentials"));
    expect(await checking).toBe("stale");
    await queue.flush();
    expect(writeEnabled).not.toHaveBeenCalled();
    expect(status).toHaveBeenCalledTimes(1);
  });
  it("rechecks the configuration version when an enable write reaches the queue", async () => {
    const gate = deferred<void>();
    const { queue, connection, writeEnabled } = setup(async () => ({ ok: true }));
    queue.enqueue("theme", {}, () => gate.promise);
    await connection.verify("enable");
    connection.invalidate();
    gate.resolve();
    await queue.flush();
    expect(writeEnabled).not.toHaveBeenCalled();
  });
  it("queues disabling on current verification failure and retains failed writes for retry", async () => {
    const { queue, connection, writeEnabled, status } = setup(async () => { throw new Error("offline"); });
    writeEnabled.mockRejectedValueOnce(new Error("write failed"));
    await connection.verify("revalidate");
    expect(await queue.flush()).toBe(false);
    expect(queue.getSnapshot()["upload-enabled"].phase).toBe("error");
    queue.retry("upload-enabled");
    expect(await queue.flush()).toBe(true);
    expect(writeEnabled).toHaveBeenLastCalledWith(false);
    expect(status).toHaveBeenLastCalledWith({ phase: "error", message: "连接检测未通过，已关闭自动上传：offline" });
  });
  it("cancels enabling if the user changes configuration while writes are flushing", async () => {
    const gate = deferred<boolean>();
    const test = vi.fn(async () => ({ ok: true }));
    const { connection, writeEnabled } = setup(test);
    const checking = connection.verify("enable", () => gate.promise);
    connection.invalidate();
    gate.resolve(true);
    expect(await checking).toBe("stale");
    expect(test).not.toHaveBeenCalled();
    expect(writeEnabled).not.toHaveBeenCalled();
  });
});

describe("OpenList temporary rate limits", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  function limited(retryAfterMs?: number) {
    return new ApiError({
      code: "OPENLIST_RATE_LIMITED", message: "限流", retryable: true,
      occurredAt: new Date().toISOString(), details: { retryAfterMs },
    }, 429);
  }

  it.each(["enable", "revalidate", "check"] as const)("backs off and stops safely for %s", async (mode) => {
    const test = vi.fn().mockRejectedValue(limited());
    const { connection, writeEnabled, rejectedEnable, status, queue } = setup(test);
    expect(await connection.verify(mode)).toBe("waiting");
    expect(connection.hasPendingWrites()).toBe(false);
    await connection.waitForWrites();
    const save = vi.fn(async () => {});
    queue.enqueue("theme", {}, save);
    expect(await queue.flush()).toBe(true);
    expect(save).toHaveBeenCalledOnce();
    for (const [index, seconds] of [5, 10, 20].entries()) {
      expect(status).toHaveBeenLastCalledWith({
        phase: "waiting", message: expect.stringContaining(seconds + " 秒后自动重试"),
      });
      expect(await connection.verify("check")).toBe("waiting");
      await vi.advanceTimersByTimeAsync(seconds * 1000 - 1);
      expect(test).toHaveBeenCalledTimes(index + 1);
      await vi.advanceTimersByTimeAsync(1);
    }
    expect(status).toHaveBeenLastCalledWith({
      phase: "error", message: expect.stringContaining(mode === "revalidate" ? "保持开启" : "429"),
    });
    await vi.advanceTimersByTimeAsync(300_000);
    expect(test).toHaveBeenCalledTimes(4);
    expect(writeEnabled).not.toHaveBeenCalled();
    expect(rejectedEnable).toHaveBeenCalledTimes(mode === "enable" ? 1 : 0);
  });

  it("respects the server delay and only enables once after success", async () => {
    const test = vi.fn().mockRejectedValueOnce(limited(90_000)).mockResolvedValue({ ok: true });
    const prepare = vi.fn(async () => true);
    const { connection, writeEnabled, status, queue } = setup(test);
    await connection.verify("enable", prepare);
    await vi.advanceTimersByTimeAsync(89_999);
    expect(test).toHaveBeenCalledTimes(1);
    expect(writeEnabled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await queue.flush();
    expect(prepare).toHaveBeenCalledOnce();
    expect(writeEnabled).toHaveBeenCalledExactlyOnceWith(true);
    expect(status).toHaveBeenLastCalledWith(expect.objectContaining({ phase: "ok" }));
  });

  it("shares a manual test with a pending revalidation and cancels stale retries", async () => {
    const probe = deferred<{ ok: boolean }>();
    const test = vi.fn(() => probe.promise);
    const { connection, writeEnabled } = setup(test);
    const checking = connection.verify("revalidate");
    const manual = connection.verify("check");
    probe.reject(new Error("OpenList 连接失败 (HTTP 429)"));
    expect(await checking).toBe("waiting");
    expect(await manual).toBe("waiting");
    connection.invalidate();
    await vi.runAllTimersAsync();
    expect(test).toHaveBeenCalledOnce();
    expect(writeEnabled).not.toHaveBeenCalled();
  });

  it("cannot turn the switch back on when an in-flight retry is superseded", async () => {
    const late = deferred<{ ok: boolean }>();
    const test = vi.fn().mockRejectedValueOnce(limited()).mockReturnValueOnce(late.promise);
    const { connection, writeEnabled, queue } = setup(test);
    await connection.verify("enable");
    await vi.advanceTimersByTimeAsync(5000);
    expect(test).toHaveBeenCalledTimes(2);
    connection.invalidate();
    late.resolve({ ok: true });
    await queue.flush();
    expect(writeEnabled).not.toHaveBeenCalled();
  });

  it("still handles invalid credentials if the next probe confirms an auth failure", async () => {
    const test = vi.fn().mockRejectedValueOnce(limited()).mockRejectedValueOnce(new Error("认证失败"));
    const { connection, writeEnabled, queue } = setup(test);
    await connection.verify("revalidate");
    await vi.advanceTimersByTimeAsync(5000);
    await queue.flush();
    expect(writeEnabled).toHaveBeenCalledExactlyOnceWith(false);
    expect(test).toHaveBeenCalledTimes(2);
  });
});
