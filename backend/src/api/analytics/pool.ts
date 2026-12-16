import { Worker } from "node:worker_threads";
import { AppError } from "../../types/error.js";
import type { Message, Query } from "./queries.js";

type Listener = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
};
type Job = Message & {
  key: string;
  listeners: Set<Listener>;
  timer?: NodeJS.Timeout;
  queuedAt: number;
};

const priority = { insights: 0, prediction: 0, groups: 1, stats: 2 };
const timeoutMs = {
  insights: 8000,
  prediction: 5000,
  groups: 8000,
  stats: 9000,
};

function unavailable(message: string) {
  return new AppError("SERVICE_UNAVAILABLE", message, { retryable: true });
}

function startWorker(path: string) {
  // Source runs under tsx/Vitest. Register the resolver inside the worker as
  // well, so relative .js imports resolve to .ts without a prior build.
  const entry = import.meta.url.endsWith(".js")
    ? "./worker.js"
    : "./worker-dev.mjs";
  return new Worker(new URL(entry, import.meta.url), {
    workerData: { path },
    execArgv: [],
  });
}

export class AnalyticsWorkerPool {
  private worker?: Worker | undefined;
  private running?: Job | undefined;
  private retiring?: Promise<number> | undefined;
  private queue: Job[] = [];
  private sequence = 0;
  private closed = false;

  constructor(
    private readonly path: string,
    private readonly create = startWorker,
  ) {}

  run(
    query: Query,
    now: number,
    revision: string,
    signal: AbortSignal,
  ): Promise<unknown> {
    if (this.closed) return Promise.reject(unavailable("查询服务已关闭"));
    if (signal.aborted) return Promise.reject(signal.reason);
    const key = JSON.stringify([
      revision,
      query.kind === "insights"
        ? { ...query, roomIds: [...query.roomIds].sort() }
        : query,
    ]);
    let job =
      this.running?.key === key && this.running.listeners.size
        ? this.running
        : this.queue.find((item) => item.key === key);
    if (!job) {
      if (this.queue.length >= 8)
        return Promise.reject(unavailable("查询队列已满，请稍后重试"));
      job = {
        id: ++this.sequence,
        key,
        query,
        now,
        listeners: new Set(),
        cancelled: new Int32Array(new SharedArrayBuffer(4)),
        queuedAt: performance.now(),
      };
      this.queue.push(job);
    }
    return this.subscribe(job, signal);
  }

  private subscribe(job: Job, signal: AbortSignal) {
    return new Promise<unknown>((resolve, reject) => {
      const abort = () => {
        job.listeners.delete(listener);
        reject(signal.reason);
        if (job.listeners.size) return;
        if (this.running === job) Atomics.store(job.cancelled, 0, 1);
        else this.queue = this.queue.filter((item) => item !== job);
      };
      const listener: Listener = {
        resolve: (value) => {
          signal.removeEventListener("abort", abort);
          resolve(value);
        },
        reject: (error) => {
          signal.removeEventListener("abort", abort);
          reject(error);
        },
      };
      job.listeners.add(listener);
      signal.addEventListener("abort", abort, { once: true });
      this.pump();
    });
  }

  private pump() {
    if (this.closed || this.running || this.retiring || !this.queue.length)
      return;
    // Promote waiting jobs one level per second. Equal priority stays FIFO.
    const score = (job: Job) => job.queuedAt + priority[job.query.kind] * 1000;
    this.queue.sort((a, b) => score(a) - score(b));
    const job = (this.running = this.queue.shift()!);
    try {
      if (!this.worker) {
        const worker = (this.worker = this.create(this.path));
        worker.on("message", ({ id, result, error }) => {
          if (worker !== this.worker || id !== this.running?.id) return;
          this.finish(error ? new Error(error) : undefined, result);
        });
        worker.on("error", (error) => {
          if (worker === this.worker) this.fail(error);
        });
        worker.on("exit", () => {
          if (worker !== this.worker) return;
          this.worker = undefined;
          this.finish(unavailable("查询线程意外退出"));
        });
      }
      job.timer = setTimeout(
        () => this.fail(unavailable("查询超时，请缩小查询范围后重试")),
        timeoutMs[job.query.kind],
      );
      const { id, query, now, cancelled } = job;
      this.worker.postMessage({ id, query, now, cancelled } satisfies Message);
    } catch (error) {
      this.fail(error instanceof Error ? error : new Error(String(error)));
    }
  }

  private finish(error?: Error, result?: unknown) {
    const job = this.running;
    this.running = undefined;
    if (job) {
      clearTimeout(job.timer);
      for (const listener of job.listeners) {
        if (error) listener.reject(error);
        else listener.resolve(result);
      }
    }
    this.pump();
  }

  private fail(error: Error) {
    const worker = this.worker;
    this.worker = undefined;
    if (worker) {
      this.retiring = worker.terminate();
      const resume = () => {
        this.retiring = undefined;
        this.pump();
      };
      void this.retiring.then(resume, resume);
    }
    this.finish(error);
  }

  async close() {
    this.closed = true;
    const error = unavailable("查询服务已关闭");
    for (const job of this.queue)
      for (const listener of job.listeners) listener.reject(error);
    this.queue = [];
    this.fail(error);
    await this.retiring;
  }
}
