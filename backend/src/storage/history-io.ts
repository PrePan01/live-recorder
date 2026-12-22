// The physical slot belongs to the underlying operation, even after HTTP timeout.
// Never queue a second request for a busy disk ahead of an unrelated disk.
export class HistoryIO {
  private running = 0;
  private busy = new Set<string>();
  private cooldown = new Map<string, number>();
  private queue = new Set<{ root: string; start(): void }>();

  run<T>(
    root: string,
    work: (expired: () => boolean) => Promise<T>,
    signal?: AbortSignal,
    budget = 3500,
  ): Promise<T | undefined> {
    if (signal?.aborted || (this.cooldown.get(root) ?? 0) > Date.now()) return Promise.resolve(undefined);
    return new Promise((resolve) => {
      let done = false;
      let started = false;
      const finish = (value?: T) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.queue.delete(job);
        signal?.removeEventListener('abort', abort);
        resolve(value);
      };
      const abort = () => finish();
      const timer = setTimeout(() => {
        if (root && started) {
          this.cooldown.set(root, Date.now() + 15000);
          for (const queued of this.queue) if (queued.root === root) queued.start();
        }
        finish();
      }, budget);
      const job = {
        root,
        start: () => {
          this.queue.delete(job);
          if ((this.cooldown.get(root) ?? 0) > Date.now()) return finish();
          started = true;
          this.running++;
          if (root) this.busy.add(root);
          void work(() => done)
            .then(finish, abort)
            .finally(() => {
              this.running--;
              this.busy.delete(root);
              this.pump();
            });
        },
      };
      signal?.addEventListener('abort', abort, { once: true });
      this.queue.add(job);
      this.pump();
    });
  }
  invalidate() {
    this.cooldown.clear();
  }
  private pump() {
    for (const job of this.queue) {
      if (this.running >= 2) break;
      if (!this.busy.has(job.root)) job.start();
    }
  }
}
