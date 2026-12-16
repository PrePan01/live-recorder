import type { Services } from "../../core/services.js";
import type { RoomInsight, roomInsights } from "./insights.js";

const TTL = 30_000;
const MAX_ENTRIES = 4096;
type Result = ReturnType<typeof roomInsights>;
type Entry = { value?: RoomInsight; at: number };

// Connection-local, transactional change set. OLD identifies deleted recordings
// even after their history page has been unloaded. Rollbacks discard marks too.
const sources = {
  rooms: ["id", "live_started_at"],
  recordings: [
    "room_id",
    "state",
    "file_size_bytes",
    "started_at",
    "ended_at",
    "stream_session_id",
  ],
  live_events: [
    "room_id",
    "detected_at",
    "source",
    "lower_bound_at",
    "platform_started_at",
  ],
  prediction_recording_sessions: ["room_id", "started_at", "stream_session_id"],
  prediction_coverage_intervals: ["room_id", "start_at", "end_at"],
  prediction_forecasts: [
    "room_id",
    "target_date",
    "raw_probability",
    "outcome",
  ],
};

export class InsightCache {
  private readonly entries = new Map<string, Entry>();
  private readonly drain;
  private scheduled: NodeJS.Immediate | undefined;
  private closed = false;

  constructor(private readonly services: Services) {
    const { db } = services;
    db.exec(
      "CREATE TEMP TABLE dirty_insights (id TEXT PRIMARY KEY) WITHOUT ROWID",
    );
    for (const [table, columns] of Object.entries(sources)) {
      const mark = (row: string) =>
        `INSERT INTO dirty_insights VALUES (${row}.${columns[0]}) ON CONFLICT DO NOTHING;`;
      const changed = columns
        .map((c) => `OLD.${c} IS NOT NEW.${c}`)
        .join(" OR ");
      db.exec(`
        CREATE TEMP TRIGGER dirty_${table}_insert AFTER INSERT ON main.${table}
          BEGIN ${mark("NEW")} END;
        CREATE TEMP TRIGGER dirty_${table}_delete AFTER DELETE ON main.${table}
          BEGIN ${mark("OLD")} END;
        CREATE TEMP TRIGGER dirty_${table}_update AFTER UPDATE OF ${columns.join(",")} ON main.${table}
          WHEN ${changed} BEGIN ${mark("OLD")} ${mark("NEW")} END;
      `);
    }
    this.drain = db.prepare("DELETE FROM dirty_insights RETURNING id").pluck();
    // Never re-enter SQLite or broadcast from inside a write transaction.
    // Schedule once per burst, including coverage writes with no room event.
    db.function("schedule_insight_flush", () => {
      if (!this.closed && !this.scheduled) {
        this.scheduled = setImmediate(() => this.flush());
      }
      return null;
    });
    db.exec(`CREATE TEMP TRIGGER notify_insight_write AFTER INSERT ON dirty_insights
      BEGIN SELECT schedule_insight_flush(); END`);
  }

  private flush() {
    const { db, events } = this.services;
    if (!this.scheduled || !db.open || db.inTransaction) return;
    clearImmediate(this.scheduled);
    this.scheduled = undefined;
    const roomIds = this.drain.all() as string[];
    if (!roomIds.length) return;
    for (const id of roomIds) this.entries.delete(id);
    events.emit({ type: "insights:changed", data: { roomIds } });
  }

  invalidate() {
    this.entries.clear();
    this.services.events.emit({
      type: "insights:changed",
      data: { roomIds: null },
    });
  }

  async request(
    ids: string[],
    now: number,
    load: (missing: string[]) => Promise<Result | undefined>,
  ) {
    this.flush();
    const insights: Record<string, RoomInsight> = Object.create(null);
    const pending = new Map<string, Entry>();
    for (const id of ids) {
      const entry = this.entries.get(id);
      if (
        entry?.value &&
        now >= entry.at &&
        now - entry.at < TTL &&
        now < entry.value.refreshAt
      ) {
        insights[id] = entry.value;
      } else {
        // Object identity is the per-room request generation. Invalidating A
        // while [A,B] runs must not discard B or let stale A populate the cache.
        const token = { at: now };
        pending.set(id, token);
        this.entries.set(id, token);
      }
    }
    while (this.entries.size > MAX_ENTRIES)
      this.entries.delete(this.entries.keys().next().value!);
    if (pending.size) {
      const result = await load([...pending.keys()]);
      if (!result) return;
      this.flush();
      for (const [id, token] of pending) {
        const value = result.insights[id];
        if (!value) continue;
        insights[id] = value;
        if (this.entries.get(id) === token) token.value = value;
      }
    }
    return { insights, generatedAt: new Date(now).toISOString() };
  }

  close() {
    this.closed = true;
    clearImmediate(this.scheduled);
  }
}
