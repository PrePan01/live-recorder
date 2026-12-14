import type { FastifyReply } from "fastify";
import type { Services } from "../../core/services.js";
import { AnalyticsWorkerPool } from "./pool.js";
import { execute, type Query } from "./queries.js";
import { CACHE_TTL_MS } from "./stats.js";

const INSIGHT_CACHE_TTL_MS = 30_000;

export class Analytics {
  private readonly pool;
  private readonly changes;
  private revision = 0;
  private readonly unsubscribe;
  private insights?:
    { key: string; expiresAt: number; body: unknown } | undefined;
  private latest = { stats: 0, insights: 0 };

  constructor(private readonly services: Services) {
    this.pool = services.db.memory
      ? null
      : new AnalyticsWorkerPool(services.db.name);
    // All business writes use this connection. This counter also covers writes
    // without an SSE event, so later requests never join a pre-write snapshot.
    this.changes = services.db.prepare("SELECT total_changes()").pluck();
    this.unsubscribe = services.events.on((event) => {
      if (
        event.type === "room:updated" ||
        event.type === "recording:updated" ||
        event.type === "recording:deleted"
      ) {
        this.invalidate();
      }
    });
  }

  invalidate() {
    this.insights = undefined;
    this.revision++;
  }

  private version() {
    return `${this.revision}:${this.changes.get()}`;
  }

  async request(query: Query, reply: FastifyReply) {
    const { clock, statsCache } = this.services;
    const now = clock.now();
    let key = "";
    if (query.kind === "insights") {
      key = JSON.stringify([...query.roomIds].sort());
      if (this.insights?.key === key && this.insights.expiresAt > now)
        return this.insights.body;
    } else if (query.kind === "stats") {
      key = JSON.stringify(query.opts);
      if (statsCache?.key === key && now - statsCache.cachedAt < CACHE_TTL_MS)
        return statsCache.body;
    }
    const version = this.version();
    const sequence =
      query.kind === "stats" || query.kind === "insights"
        ? ++this.latest[query.kind]
        : 0;
    const controller = new AbortController();
    const abort = () => controller.abort();
    reply.raw.once("close", abort);
    if (reply.raw.destroyed) abort();
    try {
      // SQLite in-memory databases cannot be reopened by another connection.
      const body = this.pool
        ? await this.pool.run(query, now, version, controller.signal)
        : execute(this.services, query);
      if (query.kind === "stats" || query.kind === "insights") {
        if (
          sequence === this.latest[query.kind] &&
          version === this.version() &&
          !controller.signal.aborted
        ) {
          if (query.kind === "insights")
            this.insights = {
              key,
              expiresAt: now + INSIGHT_CACHE_TTL_MS,
              body,
            };
          else this.services.statsCache = { key, cachedAt: clock.now(), body };
        }
      }
      return body;
    } catch (error) {
      if (controller.signal.aborted) return undefined;
      throw error;
    } finally {
      reply.raw.off("close", abort);
    }
  }

  async close() {
    this.unsubscribe();
    await this.pool?.close();
  }
}
