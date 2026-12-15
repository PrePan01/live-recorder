import type { FastifyReply } from "fastify";
import type { Services } from "../../core/services.js";
import { AnalyticsWorkerPool } from "./pool.js";
import { execute, type Query } from "./queries.js";
import { CACHE_TTL_MS } from "./stats.js";
import { InsightCache } from "./insight-cache.js";
import type { roomInsights } from "./insights.js";

export class Analytics {
  private readonly pool;
  private readonly changes;
  private revision = 0;
  private readonly insights: InsightCache;
  private latestStats = 0;

  constructor(private readonly services: Services) {
    this.pool = services.db.memory
      ? null
      : new AnalyticsWorkerPool(services.db.name);
    // All business writes use this connection. This counter also covers writes
    // without an SSE event, so later requests never join a pre-write snapshot.
    this.changes = services.db.prepare("SELECT total_changes()").pluck();
    this.insights = new InsightCache(services);
  }

  invalidate() {
    this.insights.invalidate();
    this.revision++;
  }

  private version() {
    return `${this.revision}:${this.changes.get()}`;
  }

  async request(query: Query, reply: FastifyReply) {
    const { clock, statsCache } = this.services;
    const now = clock.now();
    const key = query.kind === "stats" ? JSON.stringify(query.opts) : "";
    if (
      query.kind === "stats" &&
      statsCache?.key === key &&
      now - statsCache.cachedAt < CACHE_TTL_MS
    )
      return statsCache.body;
    const sequence = query.kind === "stats" ? ++this.latestStats : 0;
    const controller = new AbortController();
    const abort = () => controller.abort();
    reply.raw.once("close", abort);
    if (reply.raw.destroyed) abort();
    try {
      if (query.kind === "insights") {
        return await this.insights.request(
          query.roomIds,
          now,
          async (roomIds) => {
            const task = { kind: "insights", roomIds } as const;
            const result = this.pool
              ? await this.pool.run(
                  task,
                  now,
                  this.version(),
                  controller.signal,
                )
              : execute(this.services, task);
            return controller.signal.aborted
              ? undefined
              : (result as ReturnType<typeof roomInsights>);
          },
        );
      }
      const version = this.version();
      const body = this.pool
        ? await this.pool.run(query, now, version, controller.signal)
        : execute(this.services, query);
      if (
        query.kind === "stats" &&
        sequence === this.latestStats &&
        version === this.version() &&
        !controller.signal.aborted
      )
        this.services.statsCache = { key, cachedAt: clock.now(), body };
      return body;
    } catch (error) {
      if (controller.signal.aborted) return undefined;
      throw error;
    } finally {
      reply.raw.off("close", abort);
    }
  }

  async close() {
    this.insights.close();
    await this.pool?.close();
  }
}
