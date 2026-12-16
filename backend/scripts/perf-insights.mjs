// Run after backend build. --full simulates the original Monitor request shape.
import { strict as assert } from "node:assert";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeClock } from "../dist/core/clock.js";
import { buildServices } from "../dist/core/services.js";
import { buildApp } from "../dist/api/server.js";
import { roomInsights } from "../dist/api/analytics/insights.js";

const dir = await mkdtemp(join(tmpdir(), "lr-insights-"));
const clock = new FakeClock(Date.parse("2026-12-10T04:00:00Z"));
const services = buildServices({
  clock,
  mode: "fake",
  dbPath: join(dir, "fixture.db"),
});
const { db } = services;
const rooms = Array.from({ length: 49 }, (_, i) =>
  services.rooms.create({
    platform: "bilibili",
    url: "https://live.bilibili.com/" + (10000 + i),
    displayName: "room" + i,
  }),
);
const ids = rooms.map((room) => room.id);
const insert = db.prepare(`INSERT INTO recordings
  (id,room_id,platform,stream_session_id,stream_title,state,started_at,ended_at,created_at,file_size_bytes)
  VALUES (?,?,'bilibili',?,'demo','completed',?,?,?,1000)`);
db.transaction(() => {
  for (let i = 0; i < 100000; i++) {
    const at = clock.now() - (i + 1) * 60000;
    const start = new Date(at).toISOString();
    insert.run(
      String(i),
      ids[i % ids.length],
      String(i),
      start,
      new Date(at + 30000).toISOString(),
      start,
    );
  }
})();
const { app } = buildApp(services);
const update = db.prepare(
  "UPDATE recordings SET file_size_bytes=file_size_bytes+1 WHERE id=?",
);
async function request(roomIds) {
  const res = await app.inject({
    method: "POST",
    url: "/api/v1/rooms/insights/batch",
    headers: { host: "127.0.0.1:43120" },
    payload: { roomIds },
  });
  assert.equal(res.statusCode, 200, res.body.slice(0, 120));
  return res.json().insights;
}
try {
  const merged = await request(ids);
  for (const n of [1, 5, 20, 49, 0]) {
    const times = [];
    for (let sample = 0; sample < 11; sample++) {
      for (let i = 0; i < n; i++) {
        update.run(String(i));
        services.events.emit({
          type: "recording:updated",
          data: services.recordings.get(String(i)),
        });
      }
      const start = performance.now();
      Object.assign(
        merged,
        await request(
          n && !process.argv.includes("--full") ? ids.slice(0, n) : ids,
        ),
      );
      if (sample) times.push(performance.now() - start);
    }
    assert.deepEqual(merged, roomInsights(services, ids).insights);
    times.sort((a, b) => a - b);
    console.log({
      changed: n,
      medianMs: +((times[4] + times[5]) / 2).toFixed(2),
      maxMs: +times.at(-1).toFixed(2),
    });
  }
} finally {
  await app.close();
  await rm(dir, { recursive: true, force: true });
}
