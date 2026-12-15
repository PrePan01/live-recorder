import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { buildApp } from "../../src/api/server.js";
import { FakeClock } from "../../src/core/clock.js";
import { buildServices } from "../../src/core/services.js";
import type { Room } from "../../src/types/room.js";

it("keeps broadcast history across restart but confirms each room only on actual status results", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lr-room-status-"));
  const clock = new FakeClock();
  const options = {
    dbPath: join(dir, "rooms.db"),
    mode: "fake" as const,
    clock,
  };
  const previous = buildServices(options);
  const started = clock.iso();
  const ids = Array.from({ length: 49 }, (_, i) => {
    const room = previous.rooms.create({
      platform: "bilibili",
      url: "https://live.bilibili.com/" + (1000 + i),
      displayName: "room" + i,
    });
    previous.rooms.setLiveStatus(room.id, "live", started);
    previous.rooms.setAutoRecordStopped(room.id, started);
    previous.rooms.setState(room.id, "idle", { lastCheckedAt: started });
    return room.id;
  });
  await buildApp(previous).app.close();
  clock.advance(3600000);
  const services = buildServices(options);
  const { app } = buildApp(services);
  const list = async () =>
    (
      await app.inject({
        url: "/api/v1/rooms",
        headers: { host: "127.0.0.1:43120" },
      })
    ).json().rooms as Room[];
  const a = ids[0]!;
  const adapter = services.adapterFor("bilibili");
  const probe = vi.spyOn(adapter, "checkLiveStatus");
  const events: Room[] = [];
  services.events.on((e) => {
    if (e.type === "room:updated") events.push(e.data);
  });
  try {
    const initial = await list();
    expect(initial).toHaveLength(49);
    expect(
      initial.every(
        (r) => r.liveStatusObservedAt === null && r.lastLiveStatus === "live",
      ),
    ).toBe(true);
    expect(probe).not.toHaveBeenCalled();
    const check = () =>
      services.scheduler.checkRoom(services.rooms.get(a)!, { nameOnly: true });
    probe.mockResolvedValueOnce({ status: "error" });
    await check();
    expect(events[0]).toMatchObject({
      monitorState: "checking",
      lastCheckedAt: clock.iso(),
      liveStatusObservedAt: null,
    });
    expect(events.every((r) => r.liveStatusObservedAt === null)).toBe(true);
    probe.mockResolvedValueOnce({ status: "live", streamSessionId: "same" });
    await check();
    expect(events.at(-1)).toMatchObject({
      lastLiveStatus: "live",
      liveStatusObservedAt: clock.now(),
      liveStartedAt: started,
      autoRecordStoppedSession: started,
    });
    expect(services.liveEvents.list(a, started)).toHaveLength(0);
    expect(
      (await list())
        .filter((r) => r.liveStatusObservedAt !== null)
        .map((r) => r.id),
    ).toEqual([a]);
    clock.advance(1000);
    probe.mockResolvedValueOnce({ status: "offline" });
    await check();
    expect(events.at(-1)).toMatchObject({
      lastLiveStatus: "offline",
      liveStatusObservedAt: clock.now(),
      liveStartedAt: null,
      autoRecordStoppedSession: null,
    });
    expect(probe).toHaveBeenCalledTimes(3);
    services.rooms.update(a, { enabled: false });
    services.rooms.update(a, { enabled: true });
    expect(
      (await list()).find((r) => r.id === a)?.liveStatusObservedAt,
    ).toBeNull();
  } finally {
    probe.mockRestore();
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
