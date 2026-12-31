import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AnalyticsWorkerPool } from "../../src/api/analytics/pool.js";
import { expect, it, vi } from "vitest";
import { buildApp } from "../../src/api/server.js";
import { buildServices } from "../../src/core/services.js";
import { FakeClock } from "../../src/core/clock.js";
import {
  livePrediction,
  roomInsights,
} from "../../src/api/analytics/insights.js";
import { aggregateStats } from "../../src/api/analytics/stats.js";

it("runs all analytics routes on a file-backed worker with the same snapshots as synchronous readers", async () => {
  const dir = mkdtempSync(join(tmpdir(), "analytics-"));
  const clock = new FakeClock();
  const services = buildServices({
    dbPath: join(dir, "test.db"),
    clock,
    mode: "fake",
  });
  const room = services.rooms.create({
    platform: "bilibili",
    url: "https://live.bilibili.com/123",
    displayName: "worker",
  });
  const { app } = buildApp(services);
  const headers = { host: "127.0.0.1:43120" };
  const add = (session: string) => {
    const rec = services.recordings.create({
      roomId: room.id,
      roomName: room.displayName,
      platform: room.platform,
      streamSessionId: session,
      streamTitle: "demo",
    });
    services.recordings.update(rec.id, {
      startedAt: new Date(clock.now() - 10000).toISOString(),
      endedAt: clock.iso(),
      state: "completed",
    });
  };
  try {
    add("one");
    add("one");
    add("two");
    services.liveEvents.record(room.id, clock.iso());
    const insights = () =>
      app.inject({
        method: "POST",
        url: "/api/v1/rooms/insights/batch",
        headers,
        payload: { roomIds: [room.id] },
      });
    const initial = await insights();
    expect(initial.statusCode, initial.body).toBe(200);
    expect(initial.json()).toEqual(roomInsights(services, [room.id]));
    const get = async (url: string) =>
      (await app.inject({ url: "/api/v1/" + url, headers })).json();
    expect(await get("rooms/" + room.id + "/live-prediction")).toEqual(
      livePrediction(services, room.id),
    );
    const stats = await get("stats/recordings");
    services.statsCache = undefined;
    expect(stats).toEqual(
      aggregateStats(services, {
        from: new Date(clock.now() - 30 * 86400000).toISOString(),
        to: clock.iso(),
      }),
    );
    for (const groupBy of ["room", "session"] as const) {
      const groups = await get(
        "recordings/groups?groupBy=" + groupBy + "&pageSize=1&page=20",
      );
      expect(groups).toEqual(
        services.recordings.listGroups(groupBy, { pageSize: 1, page: 20 }),
      );
      expect(groups).toMatchObject({ items: [{ platform: room.platform }] });
    }
    add("three");
    services.events.emit({
      type: "room:updated",
      data: services.manager.enrichRoom(room),
    });
    expect((await insights()).json().insights[room.id].totalRecordings).toBe(4);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("does not cache results from before an invalidation or a concurrent write", async () => {
  const dir = mkdtempSync(join(tmpdir(), "analytics-cache-"));
  const services = buildServices({
    dbPath: join(dir, "test.db"),
    mode: "fake",
  });
  const { app } = buildApp(services);
  const headers = { host: "127.0.0.1:43120" };
  const room = services.rooms.create({
    platform: "bilibili",
    url: "https://live.bilibili.com/222",
    displayName: "race",
  });
  const request = () =>
    app.inject({
      method: "POST",
      url: "/api/v1/rooms/insights/batch",
      headers,
      payload: { roomIds: [room.id] },
    });
  const run = vi.spyOn(AnalyticsWorkerPool.prototype, "run");
  try {
    const missing = await app.inject({
      url: "/api/v1/rooms/missing/live-prediction",
      headers,
    });
    expect(missing.statusCode).toBe(404);
    run.mockClear();
    run.mockImplementationOnce(async () => {
      services.events.emit({
        type: "room:updated",
        data: services.manager.enrichRoom(room),
      });
      return { insights: {} };
    });
    await request();
    expect((await request()).json().insights[room.id]).toBeDefined();
    await request();
    expect(run).toHaveBeenCalledTimes(2);
    run.mockImplementationOnce(async () => {
      services.recordings.create({
        roomId: room.id,
        roomName: room.displayName,
        platform: room.platform,
        streamSessionId: "new",
        streamTitle: "live",
      });
      return { totals: { recordings: 0 } };
    });
    await app.inject({ url: "/api/v1/stats/recordings", headers });
    expect(services.statsCache).toBeUndefined();
  } finally {
    run.mockRestore();
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("sends only missing rooms to the real worker across overlapping requests and silent writes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "analytics-batches-"));
  const clock = new FakeClock();
  const services = buildServices({
    dbPath: join(dir, "test.db"),
    clock,
    mode: "fake",
  });
  const ids = [1, 2, 3].map(
    (i) =>
      services.rooms.create({
        platform: "bilibili",
        url: "https://live.bilibili.com/" + i,
        displayName: String(i),
      }).id,
  );
  const { app } = buildApp(services);
  const run = vi.spyOn(AnalyticsWorkerPool.prototype, "run");
  const request = async (roomIds: string[]) => {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/rooms/insights/batch",
      headers: { host: "127.0.0.1:43120" },
      payload: { roomIds },
    });
    expect(res.json()).toEqual(roomInsights(services, roomIds));
  };
  try {
    await request(ids.slice(0, 2));
    await request(ids.slice(1));
    await request(ids);
    services.liveEvents.record(ids[1]!, clock.iso());
    await request(ids);
    expect(run.mock.calls.map(([query]) => query)).toEqual([
      { kind: "insights", roomIds: ids.slice(0, 2) },
      { kind: "insights", roomIds: ids.slice(2) },
      { kind: "insights", roomIds: [ids[1]] },
    ]);
  } finally {
    run.mockRestore();
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
