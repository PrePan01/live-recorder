import { describe, expect, it } from "vitest";
import { buildApp } from "../../src/api/server.js";
import { buildServices } from "../../src/core/services.js";
import { DEFAULT_SETTINGS } from "../../src/config/defaults.js";
import {
  DOUYIN_COOKIE_KEY,
  BILIBILI_COOKIE_KEY,
} from "../../src/security/keys.js";
const headers = { host: "127.0.0.1:43120" };
function setup() {
  const services = buildServices({ dbPath: ":memory:" });
  services.settings.save({
    ...structuredClone(DEFAULT_SETTINGS),
    recordingDirectory: "/tmp/settings-redesign-recordings",
  });
  const { app } = buildApp(services);
  return { services, app };
}
describe("settings redesign API", () => {
  it("defaults old recording folder preferences to on and saves both switches independently", async () => {
    const { services, app } = setup();
    try {
      const settings = services.settings.load()!;
      delete settings.recordingPlatformSubfolder;
      delete settings.recordingRoomSubfolder;
      services.settings.save(settings);
      const url = "/api/v1/settings";
      const change = (payload: Record<string, unknown>) => app.inject({ method: "PUT", url, headers, payload });

      expect((await app.inject({ url, headers })).json().settings).toMatchObject({
        recordingPlatformSubfolder: true,
        recordingRoomSubfolder: true,
      });
      expect((await change({ recordingPlatformSubfolder: false })).json().settings).toMatchObject({
        recordingPlatformSubfolder: false,
        recordingRoomSubfolder: true,
      });
      expect((await change({ recordingRoomSubfolder: false })).json().settings).toMatchObject({
        recordingPlatformSubfolder: false,
        recordingRoomSubfolder: false,
      });
      expect((await change({ recordingRoomSubfolder: "false" })).statusCode).toBe(422);
      expect(services.settings.load()).toMatchObject({
        recordingPlatformSubfolder: false,
        recordingRoomSubfolder: false,
      });
    } finally {
      await app.close();
    }
  });

  it("defaults older settings to 1080p and persists each wall recording quality independently", async () => {
    const { services, app } = setup();
    try {
      const settings = services.settings.load()!;
      delete settings.wallRecordingQuality;
      services.settings.save(settings);
      const url = "/api/v1/settings";
      const current = await app.inject({ url, headers });
      expect(current.json().settings.wallRecordingQuality).toBe("1080p");
      for (const wallRecordingQuality of ["720p", "1080p", "1440p", "4k"]) {
        const result = await app.inject({ method: "PUT", url, headers, payload: { wallRecordingQuality } });
        expect(result.statusCode).toBe(200);
        expect(result.json().settings).toMatchObject({ quality: settings.quality, wallRecordingQuality });
        expect(services.settings.load()?.wallRecordingQuality).toBe(wallRecordingQuality);
      }
      const invalid = await app.inject({ method: "PUT", url, headers, payload: { wallRecordingQuality: "540p" } });
      expect(invalid.statusCode).toBe(422);
      expect(services.settings.load()?.wallRecordingQuality).toBe("4k");
    } finally {
      await app.close();
    }
  });

  it("accepts 1–3600 seconds for every platform and rejects invalid writes atomically", async () => {
    const { services, app } = setup();
    try {
      for (const platform of ["default", "bilibili", "douyin", "xiaohongshu", "youtube"]) {
        for (const value of [1, 9, 3600]) {
          const response = await app.inject({ method: "PUT", url: "/api/v1/settings", headers,
            payload: { checkIntervalSec: { [platform]: value } } });
          expect(response.statusCode).toBe(200);
          expect(services.settings.load()!.checkIntervalSec[platform as "default"]).toBe(value);
        }
        for (const value of [0, 3601, 1.5, "60"]) {
          const before = services.settings.load();
          const response = await app.inject({ method: "PUT", url: "/api/v1/settings", headers,
            payload: { checkIntervalSec: { [platform]: value } } });
          expect(response.statusCode).toBe(422);
          expect(services.settings.load()).toEqual(before);
        }
      }
    } finally {
      await app.close();
      services.db.close();
    }
  });

  it("rejects fractional recording concurrency and platform intervals without persisting them", async () => {
    const { services, app } = setup();
    for (const patch of [
      { maxConcurrentRecordings: 1.5 },
      ...["default", "bilibili", "douyin"].map(platform => ({ checkIntervalSec: { [platform]: 10.5 } })),
    ]) {
      const before = services.settings.load();
      const res = await app.inject({ method: "PUT", url: "/api/v1/settings", headers, payload: patch });
      expect(res.statusCode).toBe(422);
      expect(services.settings.load()).toEqual(before);
    }
    await app.close();
  });
  it("rejects malformed nested patches without changing other settings", async () => {
    const { services, app } = setup();
    for (const patch of [
      { checkIntervalSec: null },
      { checkIntervalSec: [] },
      { danmaku: { enabled: "yes" } },
    ]) {
      const res = await app.inject({
        method: "PUT",
        url: "/api/v1/settings",
        headers,
        payload: { theme: "dark", ...patch },
      });
      expect(res.statusCode).toBeGreaterThanOrEqual(400);
      expect(services.settings.load()!.theme).toBe("system");
    }
    await app.close();
  });
  it("returns authoritative defaults without paths, account configuration or secrets", async () => {
    const { services, app } = setup();
    services.settings.save({ ...services.settings.load()!, theme: "dark" });
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/settings/defaults",
      headers,
    });
    expect(res.statusCode).toBe(200);
    const { defaults } = res.json();
    expect(defaults.settings.theme).toBe(DEFAULT_SETTINGS.theme);
    expect(defaults.settings.wallRecordingQuality).toBe("1080p");
    expect(defaults.settings).toMatchObject({ recordingPlatformSubfolder: true, recordingRoomSubfolder: true });
    expect(defaults.settings.checkIntervalSec).toEqual(
      DEFAULT_SETTINGS.checkIntervalSec,
    );
    expect(defaults.pipeline.exportCover).toBe(
      DEFAULT_SETTINGS.pipeline.exportCover,
    );
    expect(defaults.settings).not.toHaveProperty("recordingDirectory");
    expect(defaults.settings).not.toHaveProperty("mail");
    expect(defaults.pipeline).not.toHaveProperty("archiveDirectory");
    expect(defaults.email).toEqual({ enabled: false });
    await app.close();
  });
  it("merges one platform interval without overwriting its siblings or other domains", async () => {
    const { services, app } = setup();
    const res = await app.inject({
      method: "PUT",
      url: "/api/v1/settings",
      headers,
      payload: { checkIntervalSec: { douyin: 90 } },
    });
    expect(res.statusCode).toBe(200);
    expect(services.settings.load()!.checkIntervalSec).toEqual({
      ...DEFAULT_SETTINGS.checkIntervalSec,
      douyin: 90,
    });
    expect(services.settings.load()!.theme).toBe("system");
    await app.close();
  });
  it("loads historical intervals and preserves the Douyin override when editing Global and Bilibili", async () => {
    const { services, app } = setup();
    const legacyIntervals = { default: 45, bilibili: 75, douyin: 105 };
    services.settings.setRaw("settings", JSON.stringify({
      ...services.settings.load(),
      checkIntervalSec: legacyIntervals,
    }));
    try {
      const loaded = await app.inject({ method: "GET", url: "/api/v1/settings", headers });
      expect(loaded.statusCode).toBe(200);
      expect(loaded.json().settings.checkIntervalSec).toMatchObject(legacyIntervals);

      for (const patch of [{ default: 50 }, { bilibili: 80 }]) {
        const saved = await app.inject({
          method: "PUT",
          url: "/api/v1/settings",
          headers,
          payload: { checkIntervalSec: patch },
        });
        expect(saved.statusCode).toBe(200);
      }
      expect(services.settings.load()!.checkIntervalSec).toEqual({
        ...DEFAULT_SETTINGS.checkIntervalSec,
        ...legacyIntervals,
        default: 50,
        bilibili: 80,
      });
    } finally {
      await app.close();
      services.db.close();
    }
  });
  it("rejects invalid credentials before saving ordinary settings", async () => {
    const { services, app } = setup();
    for (const key of ["douyinCookie", "bilibiliCookie"]) {
      const res = await app.inject({
        method: "PUT",
        url: "/api/v1/settings",
        headers,
        payload: { theme: "dark", [key]: "invalid" },
      });
      expect(res.statusCode).toBeGreaterThanOrEqual(400);
      expect(services.settings.load()!.theme).toBe("system");
    }
    expect(await services.secretStore.has(DOUYIN_COOKIE_KEY)).toBe(false);
    expect(await services.secretStore.has(BILIBILI_COOKIE_KEY)).toBe(false);
    await app.close();
  });
  it("preserves existing secrets on unrelated changes and clears only explicitly requested secrets", async () => {
    const { services, app } = setup();
    await services.secretStore.set(DOUYIN_COOKIE_KEY, "existing-cookie");
    const saved = await app.inject({
      method: "PUT",
      url: "/api/v1/settings",
      headers,
      payload: { danmaku: { enabled: true } },
    });
    expect(saved.statusCode).toBe(200);
    expect(await services.secretStore.get(DOUYIN_COOKIE_KEY)).toBe(
      "existing-cookie",
    );
    const cleared = await app.inject({
      method: "PUT",
      url: "/api/v1/settings",
      headers,
      payload: { douyinCookie: "" },
    });
    expect(cleared.statusCode).toBe(200);
    expect(await services.secretStore.has(DOUYIN_COOKIE_KEY)).toBe(false);
    expect(services.settings.load()!.danmaku?.enabled).toBe(true);
    await app.close();
  });
});
