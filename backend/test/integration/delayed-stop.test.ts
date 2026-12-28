import { DEFAULT_SETTINGS } from "../../src/config/defaults.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { buildApp } from "../../src/api/server.js";
import { FakeClock } from "../../src/core/clock.js";
import { buildServices } from "../../src/core/services.js";

it("延迟停止可改期或取消，旧录制的请求与计时均不会停止新录制", async () => {
  const clock = new FakeClock();
  const dir = await mkdtemp(join(tmpdir(), "lr-delay-"));
  const services = buildServices({ dbPath: ":memory:", clock });
  services.settings.save({ ...DEFAULT_SETTINGS, recordingDirectory: dir });
  const { manager } = services;
  const { app } = buildApp(services);
  const room = services.rooms.create({
    platform: "bilibili",
    url: "https://live.bilibili.com/905",
    displayName: "测试",
  });
  const current = () => manager.activeRecordingFor(room.id);
  const toggle = (delayedStopEnabled: unknown) =>
    app.inject({
      method: "PUT",
      url: "/api/v1/settings",
      headers: { host: "127.0.0.1:43120" },
      payload: { delayedStopEnabled },
    });
  const schedule = (recordingId: string, minutes: number | null) =>
    app.inject({
      method: "POST",
      url: `/api/v1/rooms/${room.id}/delayed-stop`,
      headers: { host: "127.0.0.1:43120" },
      payload: { recordingId, minutes },
    });
  try {
    await manager.maybeStartRecording(room, {}, { manual: true });
    const first = current()!.recordingId;
    await vi.waitFor(() =>
      expect(manager.activeRecordingSizes()[first]).toBeGreaterThan(13),
    );
    expect((await schedule(first, 1)).json().error.code).toBe("CONFIG_INVALID");
    expect((await toggle("true")).json().error.code).toBe("CONFIG_INVALID");
    expect((await toggle(true)).json().settings.delayedStopEnabled).toBe(true);
    expect((await schedule(first, 1)).statusCode).toBe(200);
    await manager.stopRecording(room.id);
    await manager.maybeStartRecording(
      services.rooms.get(room.id)!,
      {},
      { manual: true },
    );
    const second = current()!.recordingId;
    await vi.waitFor(() =>
      expect(manager.activeRecordingSizes()[second]).toBeGreaterThan(13),
    );
    expect(second).not.toBe(first);
    expect((await schedule(first, 1)).json().error.code).toBe(
      "PREVIEW_NOT_RECORDING",
    );
    const stop = vi.spyOn(manager, "stopRecording");
    await schedule(second, 1);
    expect((await toggle(false)).json().settings.delayedStopEnabled).toBe(false);
    expect(current()?.scheduledStopAt).toBeUndefined();
    await toggle(true);
    clock.advance(60_000);
    expect(stop).not.toHaveBeenCalled();
    await schedule(second, 1);
    await schedule(second, null);
    expect(current()?.scheduledStopAt).toBeUndefined();
    clock.advance(60_000);
    expect(stop).not.toHaveBeenCalled();
    await schedule(second, 1);
    const at = new Date(clock.now() + 120_000).toISOString();
    expect((await schedule(second, 2)).json().scheduledStopAt).toBe(at);
    for (const invalid of [0, -1, 0.5, 6000]) {
      expect((await schedule(second, invalid)).json().error.code).toBe(
        "CONFIG_INVALID",
      );
    }
    expect(manager.enrichRoom(room).activeRecording?.scheduledStopAt).toBe(at);
    clock.advance(119_999);
    expect(stop).not.toHaveBeenCalled();
    clock.advance(1);
    expect(stop).toHaveBeenCalledTimes(1);
    await stop.mock.results[0]!.value;
    expect(current()).toBeNull();
    expect(services.recordings.get(second)?.endReason).toBe("stopped");
  } finally {
    await manager.stopRecording(room.id);
    await manager.shutdown();
    await app.close();
    services.db.close();
    await rm(dir, { recursive: true, force: true });
  }
});
