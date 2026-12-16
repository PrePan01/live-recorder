import { afterEach, expect, it, vi } from "vitest";
import { InsightCache } from "../../src/api/analytics/insight-cache.js";
import { roomInsights } from "../../src/api/analytics/insights.js";
import { FakeClock } from "../../src/core/clock.js";
import { buildServices } from "../../src/core/services.js";

function fixture(start = new Date(2026, 9, 10, 12).getTime()) {
  const clock = new FakeClock(start);
  const services = buildServices({ dbPath: ":memory:", clock, mode: "fake" });
  const ids = [1, 2, 3].map(
    (i) =>
      services.rooms.create({
        platform: "bilibili",
        url: "https://live.bilibili.com/" + i,
        displayName: String(i),
      }).id,
  );
  const cache = new InsightCache(services);
  const load = vi.fn(async (keys: string[]) => roomInsights(services, keys));
  const read = (keys = ids) => cache.request(keys, clock.now(), load);
  const create = (id: string) =>
    services.recordings.create({
      roomId: id,
      roomName: id,
      platform: "bilibili",
      streamTitle: "title",
      streamSessionId: "one",
    });
  const close = () => {
    cache.close();
    services.db.close();
  };
  return { services, ids, clock, cache, load, read, create, close };
}

afterEach(() => vi.useRealTimers());

it("reuses overlapping batches, ignores cosmetic changes and tracks deletes, coverage, calibration and rollback", async () => {
  const { services, ids, clock, cache, load, read, create, close } = fixture();
  const [a, b, c] = ids as [string, string, string];
  const { db, predictionCalibration: calibration } = services;
  const changes: (string[] | null)[] = [];
  services.events.on((e) => {
    if (e.type === "insights:changed") changes.push(e.data.roomIds);
  });
  try {
    await read([a, b]);
    await read([b, c]);
    expect(load).toHaveBeenLastCalledWith([c]);
    db.prepare("UPDATE rooms SET display_name = ? WHERE id = ?").run("new", a);
    expect(() =>
      db.transaction(() => {
        create(c);
        throw Error("rollback");
      })(),
    ).toThrow("rollback");
    await read([c, b, a]);
    expect(load).toHaveBeenCalledTimes(2);
    expect(changes).toEqual([]);
    const rec = create(a);
    services.recordings.update(rec.id, {
      startedAt: clock.iso(),
      fileSizeBytes: 41,
    });
    calibration.recordCoverage(c, "2026-10-10", clock.iso());
    expect(await read()).toEqual(roomInsights(services, ids));
    expect(load).toHaveBeenLastCalledWith([a, c]);
    expect(changes.flat().sort()).toEqual([a, c].sort());
    db.prepare("DELETE FROM recordings WHERE id=?").run(rec.id);
    expect(await read()).toEqual(roomInsights(services, ids));
    expect(load).toHaveBeenLastCalledWith([a]);
    calibration.recordForecast({
      roomId: b,
      targetDate: "2026-10-10",
      probability: "low",
      rawProbability: "low",
      generatedAt: clock.iso(),
    });
    await read();
    calibration.resolve(
      calibration.pendingBefore("2026-10-11")[0]!.id,
      "hit",
      clock.iso(),
    );
    services.liveEvents.record(c, clock.iso());
    expect(await read()).toEqual(roomInsights(services, ids));
    expect(load).toHaveBeenLastCalledWith([b, c]);
    cache.invalidate();
    await read();
    expect(load).toHaveBeenLastCalledWith(ids);
    expect(changes).toContain(null);
  } finally {
    close();
  }
});

it("retains unaffected entries when a write races a worker or a newer request finishes first", async () => {
  const { services, ids, clock, cache, load, read, close } = fixture();
  const a = ids[0]!;
  try {
    const old = roomInsights(services, ids);
    let finish!: () => void;
    const pending = cache.request(
      ids,
      clock.now(),
      () =>
        new Promise((resolve) => {
          finish = () => resolve(old);
        }),
    );
    services.liveEvents.record(a, clock.iso());
    await read([a]);
    finish();
    await pending;
    expect(await read()).toEqual(roomInsights(services, ids));
    expect(load).toHaveBeenCalledTimes(1);
  } finally {
    close();
  }
});

it.each([7, 21, 60])(
  "refreshes at the inclusive %i day cutoff inside TTL",
  async (days) => {
    const { services, ids, clock, read, create, load, close } = fixture();
    const id = ids[0]!;
    try {
      const at = new Date(clock.now() - days * 86400000 + 1000).toISOString();
      if (days === 7)
        services.recordings.update(create(id).id, { startedAt: at });
      else services.liveEvents.record(id, at);
      const result = await read();
      expect(result!.insights[id]!.refreshAt).toBe(clock.now() + 1001);
      clock.advance(1000);
      await read();
      expect(load).toHaveBeenCalledTimes(1);
      clock.advance(1);
      const next = await read();
      expect(load).toHaveBeenLastCalledWith([id]);
      expect(next!.insights[id]).toEqual(
        roomInsights(services, [id]).insights[id],
      );
    } finally {
      close();
    }
  },
);

it("expires at local midnight and after 30 seconds, even without writes", async () => {
  const { clock, load, read, close } = fixture(
    new Date(2026, 9, 10, 23, 59, 59).getTime(),
  );
  try {
    await read();
    clock.advance(1000);
    await read();
    clock.advance(29999);
    await read();
    expect(load).toHaveBeenCalledTimes(2);
    clock.advance(1);
    await read();
    expect(load).toHaveBeenCalledTimes(3);
  } finally {
    close();
  }
});

it("publishes batched changes without an API request or a room event", () => {
  vi.useFakeTimers();
  const { services, ids, clock, close } = fixture();
  const emit = vi.spyOn(services.events, "emit");
  try {
    services.predictionCalibration.recordRecordingSession(
      ids[1]!,
      clock.iso(),
      null,
    );
    services.liveEvents.record(ids[1]!, clock.iso());
    vi.advanceTimersByTime(500);
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledWith({
      type: "insights:changed",
      data: { roomIds: [ids[1]] },
    });
  } finally {
    close();
  }
});

it("refreshes the selected prediction when its window closes before the TTL", async () => {
  const { clock, services, ids, read, load, close } = fixture();
  const id = ids[0]!;
  try {
    for (let day = 1; day <= 12; day++) {
      const at = new Date(clock.now() - day * 86400000 + 3600000).toISOString();
      services.liveEvents.record(id, at, {
        source: "platform",
        platformStartedAt: at,
      });
    }
    const prediction = (await read())!.insights[id]!.prediction;
    expect(prediction.kind).toBe("next");
    const end = Date.parse(prediction.windowEndTimestamp!);
    clock.advance(end - clock.now());
    const before = (await read())!.insights[id]!;
    expect(before.refreshAt).toBe(end + 1);
    clock.advance(1);
    const after = (await read())!.insights[id]!;
    expect(load).toHaveBeenLastCalledWith([id]);
    expect(after.prediction).toEqual(
      roomInsights(services, [id]).insights[id]!.prediction,
    );
    expect(after.prediction.nextDate).not.toBe(before.prediction.nextDate);
  } finally {
    close();
  }
});
