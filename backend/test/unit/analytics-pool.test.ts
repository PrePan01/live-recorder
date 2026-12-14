import { EventEmitter } from "node:events";
import type { Worker } from "node:worker_threads";
import { afterEach, expect, it, vi } from "vitest";
import { AnalyticsWorkerPool } from "../../src/api/analytics/pool.js";
import type { Message, Query } from "../../src/api/analytics/queries.js";

class ControlledWorker extends EventEmitter {
  sent: Message[] = [];
  terminate = vi.fn(async () => 0);
  postMessage(message: Message) {
    this.sent.push(message);
  }
  complete(result: unknown) {
    this.emit("message", { id: this.sent.at(-1)!.id, result });
  }
}

function fixture() {
  const workers: ControlledWorker[] = [];
  const pool = new AnalyticsWorkerPool("unused", () => {
    const worker = new ControlledWorker();
    workers.push(worker);
    return worker as unknown as Worker;
  });
  const run = (
    roomId: string,
    controller = new AbortController(),
    revision = "1",
  ) => pool.run({ kind: "prediction", roomId }, 0, revision, controller.signal);
  return { pool, workers, run };
}

afterEach(() => {
  vi.useRealTimers();
});

it("shares work only within a revision and cancels subscribers independently", async () => {
  const { pool, workers, run } = fixture();
  const a = new AbortController();
  const first = run("a", a);
  const shared = run("a");
  const fresh = run("a", undefined, "2");
  const worker = workers[0]!;
  a.abort();
  await expect(first).rejects.toMatchObject({ name: "AbortError" });
  expect(worker.sent[0]!.cancelled[0]).toBe(0);
  worker.complete(1);
  await expect(shared).resolves.toBe(1);
  worker.complete(2);
  await expect(fresh).resolves.toBe(2);
  expect(worker.sent).toHaveLength(2);
  expect(workers).toHaveLength(1);
  await pool.close();
});

it("drops abandoned jobs without restarting the worker or reusing cancelled results", async () => {
  const { pool, workers, run } = fixture();
  const a = new AbortController();
  const abandoned = Promise.allSettled([run("a", a), run("b", a)]);
  a.abort();
  const retry = run("a");
  const worker = workers[0]!;
  expect(worker.sent[0]!.cancelled[0]).toBe(1);
  worker.complete("stale");
  worker.complete("new");
  expect(await retry).toBe("new");
  expect((await abandoned).map((x) => x.status)).toEqual([
    "rejected",
    "rejected",
  ]);
  expect(worker.sent).toHaveLength(2);
  expect(worker.terminate).not.toHaveBeenCalled();
  await pool.close();
});

it("bounds the queue, prioritizes interactive work and rejects remaining callers at shutdown", async () => {
  const { pool, workers, run } = fixture();
  const stats: Query = { kind: "stats", opts: { from: "a", to: "b" } };
  const first = run("first");
  const pending = Promise.allSettled([
    pool.run(stats, 0, "1", new AbortController().signal),
    ...Array.from({ length: 7 }, (_, i) => run(String(i))),
  ]);
  await expect(run("overflow")).rejects.toThrow("队列已满");
  const worker = workers[0]!;
  worker.complete(1);
  expect(await first).toBe(1);
  expect(worker.sent[1]!.query).toEqual({ kind: "prediction", roomId: "0" });
  await pool.close();
  expect((await pending).every((x) => x.status === "rejected")).toBe(true);
  await expect(run("closed")).rejects.toThrow("关闭");
});

it("recovers after timeout and unexpected exit, ignoring late replies", async () => {
  vi.useFakeTimers();
  const { pool, workers, run } = fixture();
  const timeout = expect(run("a")).rejects.toThrow("超时");
  const exit = expect(run("b")).rejects.toThrow("退出");
  const next = run("c");
  await vi.advanceTimersByTimeAsync(5000);
  await timeout;
  workers[0]!.emit("exit", 1);
  workers[1]!.emit("exit", 1);
  await exit;
  workers[1]!.emit("message", { id: 3, result: "stale" });
  workers[2]!.complete("ok");
  expect(await next).toBe("ok");
  await pool.close();
});
