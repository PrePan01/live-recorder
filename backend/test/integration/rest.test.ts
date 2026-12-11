import { ok } from "node:assert/strict";
import { chmod, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from 'node:path';
import { describe, expect, it, vi } from "vitest";
import { buildApp } from "../../src/api/server.js";
import { buildServices, type Services } from "../../src/core/services.js";
import { FakeClock } from "../../src/core/clock.js";
import { FakeMailer } from "../../src/mail/mailer.js";
import { FakePlatformAdapter } from "../../src/platform/fake-adapter.js";
import { DouyinAdapter } from "../../src/platform/douyin/index.js";
import { DEFAULT_SETTINGS } from "../../src/config/defaults.js";
import { AppError } from "../../src/types/error.js";

function newServices(): Services {
  return buildServices({ dbPath: ":memory:", clock: new FakeClock() });
}

async function waitFor(predicate: () => boolean, timeoutMs = 1_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("waitFor timeout");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe("REST contract v1.1 (fake stack)", () => {
  it("persists a room recording directory and rejects changes while starting or recording", async () => {
    const services = newServices();
    const { app } = buildApp(services);
    const room = services.rooms.create({ platform: "bilibili", url: "https://live.bilibili.com/903", displayName: "主播" });
    const directory = path.join(tmpdir(), "custom-recordings");
    const patch = (payload: Record<string, unknown>) => app.inject({
      method: "PATCH",
      url: `/api/v1/rooms/${room.id}`,
      headers: { host: "127.0.0.1:43120" },
      payload,
    });
    try {
      expect((await patch({ recordingDirectory: "relative/path" })).statusCode).toBe(422);
      expect((await patch({ recordingDirectory: directory })).json().room.recordingDirectory).toBe(directory);
      const isStarting = vi.spyOn(services.manager, "isRoomStarting").mockReturnValue(true);
      expect((await patch({ recordingDirectory: null })).statusCode).toBe(409);
      isStarting.mockRestore();
      const isActive = vi.spyOn(services.manager, "isRoomActive").mockReturnValue(true);
      expect((await patch({ recordingDirectory: null })).statusCode).toBe(409);
      expect((await patch({ quality: "720p" })).json().room).toMatchObject({ quality: "720p", recordingDirectory: directory });
      isActive.mockRestore();
      expect((await patch({ recordingDirectory: null })).json().room.recordingDirectory).toBeNull();
    } finally {
      await app.close();
    }
  });

  it('adds root/live Douyin links and deduplicates both webpage formats', async () => {
    const { app } = buildApp(newServices());
    const headers = { host: '127.0.0.1:43120' };
    try {
      const added = await app.inject({
        method: 'POST', url: '/api/v1/rooms', headers,
        payload: { url: 'https://www.douyin.com/root/live/123456/?from=web#live', displayName: '主播' },
      });
      expect(added.statusCode).toBe(201);
      expect(added.json().room).toMatchObject({ platform: 'douyin', url: 'https://live.douyin.com/123456' });
      const duplicate = await app.inject({
        method: 'POST', url: '/api/v1/rooms', headers,
        payload: { url: 'https://live.douyin.com/123456' },
      });
      expect(duplicate.statusCode).toBe(409);
      expect(duplicate.json().error.code).toBe('ROOM_LINK_DUPLICATE');
      const batch = await app.inject({
        method: 'POST', url: '/api/v1/rooms/batch', headers,
        payload: { urls: [
          'https://www.douyin.com/root/live/123456',
          'https://www.douyin.com/root/live/789',
          'https://live.douyin.com/789',
        ] },
      });
      expect(batch.statusCode).toBe(200);
      expect(batch.json().succeeded).toHaveLength(1);
      expect(batch.json().succeeded[0]).toMatchObject({ platform: 'douyin', url: 'https://live.douyin.com/789' });
      expect(batch.json().failed).toHaveLength(2);
      const edited = await app.inject({
        method: 'PATCH', url: `/api/v1/rooms/${added.json().room.id}`, headers,
        payload: { url: 'https://www.douyin.com/root/live/24680' },
      });
      expect(edited.statusCode).toBe(200);
      expect(edited.json().room.url).toBe('https://live.douyin.com/24680');
    } finally {
      await app.close();
    }
  });

  it("health + service status", async () => {
    const { app } = buildApp(newServices());
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/health",
      headers: { host: "127.0.0.1:43120" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().serviceStatus.state).toBe("running");
    expect(res.json().serviceStatus.setupCompleted).toBe(false);

    const status = await app.inject({
      method: "GET",
      url: "/api/v1/service/status",
      headers: { host: "127.0.0.1:43120" },
    });
    expect(status.json().serviceStatus.setupCompleted).toBe(false);
    await app.close();
  });

  it("service status directoryAvailable: 未配置/存在可写/不存在/只读 四态判定", async () => {
    const { app } = buildApp(newServices());
    const statusOf = async (): Promise<boolean> => {
      const res = await app.inject({
        method: "GET",
        url: "/api/v1/service/status",
        headers: { host: "127.0.0.1:43120" },
      });
      expect(res.statusCode).toBe(200);
      return res.json().serviceStatus.directoryAvailable;
    };
    const putDir = async (directory: string) =>
      app.inject({
        method: "PUT",
        url: "/api/v1/settings",
        headers: { host: "127.0.0.1:43120" },
        payload: { recordingDirectory: directory },
      });

    // ① 未配置 → false
    expect(await statusOf()).toBe(false);

    const dir = await mkdtemp(path.join(tmpdir(), "lr-diravail-"));
    expect((await putDir(dir)).statusCode).toBe(200);
    // ② 已配置且可写 → true
    expect(await statusOf()).toBe(true);

    // ③ 目录不存在 → false
    const missing = path.join(dir, "missing-child");
    expect((await putDir(missing)).statusCode).toBe(200);
    expect(await statusOf()).toBe(false);

    // ④ 目录只读（chmod 555）→ false；恢复后回到 true
    if (process.platform !== "win32") {
      const ro = await mkdtemp(path.join(tmpdir(), "lr-dirro-"));
      await chmod(ro, 0o555);
      expect((await putDir(ro)).statusCode).toBe(200);
      expect(await statusOf()).toBe(false);
      await chmod(ro, 0o755); // 还原权限便于清理
    }

    expect((await putDir(dir)).statusCode).toBe(200);
    expect(await statusOf()).toBe(true);
    await app.close();
  });

  it("empty body with JSON Content-Type returns 400 (FST_ERR_CTP_*), not 500", async () => {
    const { app } = buildApp(newServices());
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/rooms",
      headers: { host: "127.0.0.1:43120", "content-type": "application/json" },
      payload: "",
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe("CONFIG_INVALID");
    expect(res.json().error.retryable).toBe(false);
    await app.close();
  });

  it("service self-check returns per-item status without leaking secrets", async () => {
    const { app } = buildApp(newServices());
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/service/self-check",
      headers: { host: "127.0.0.1:43120" },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(Array.isArray(body.items)).toBe(true);
    expect(body.items.length).toBeGreaterThanOrEqual(5);
    const keys = body.items.map((i: { key: string }) => i.key);
    expect(keys).toEqual(
      expect.arrayContaining(["backend", "smtp", "cookie", "bilibili-cookie", "xiaohongshu-cookie", "disk", "writable"]),
    );
    for (const item of body.items) {
      expect(["ok", "fail", "warn"]).toContain(item.status);
      expect(typeof item.detail).toBe("string");
      expect(typeof item.fixHint).toBe("string");
      // 不泄漏 Cookie/密码明文
      const raw = JSON.stringify(item);
      expect(raw).not.toMatch(/SESSDATA|buvid3|password|@|smtp\./i);
    }
    await app.close();
  });

  it("rejects non-local host and unknown origin, allows dev origin when configured", async () => {
    const { app } = buildApp(newServices(), {
      extraOrigins: ["http://localhost:5173"],
    });
    const badHost = await app.inject({
      method: "GET",
      url: "/api/v1/health",
      headers: { host: "evil.example.com" },
    });
    expect(badHost.statusCode).toBe(403);
    const badOrigin = await app.inject({
      method: "GET",
      url: "/api/v1/health",
      headers: { host: "127.0.0.1:43120", origin: "http://evil.example.com" },
    });
    expect(badOrigin.statusCode).toBe(403);
    const devOrigin = await app.inject({
      method: "GET",
      url: "/api/v1/health",
      headers: { host: "127.0.0.1:43120", origin: "http://localhost:5173" },
    });
    expect(devOrigin.statusCode).toBe(200);
    await app.close();
  });

  it("allows 127.0.0.1:5173 dev origin (IP access) with ACAO", async () => {
    const { app } = buildApp(newServices(), {
      extraOrigins: ["http://localhost:5173", "http://127.0.0.1:5173"],
    });
    const ip = await app.inject({
      method: "GET",
      url: "/api/v1/health",
      headers: { host: "127.0.0.1:43120", origin: "http://127.0.0.1:5173" },
    });
    expect(ip.statusCode).toBe(200);
    expect(ip.headers["access-control-allow-origin"]).toBe(
      "http://127.0.0.1:5173",
    );
    await app.close();
  });

  it("allows Tauri WebView origin/host and returns CORS headers + OPTIONS 204 (#140)", async () => {
    const { app } = buildApp(newServices(), {
      extraOrigins: ["http://tauri.localhost", "tauri://localhost"],
    });
    // macOS WebView：Host=tauri.localhost，Origin=http://tauri.localhost。
    const tauri = await app.inject({
      method: "GET",
      url: "/api/v1/health",
      headers: { host: "tauri.localhost", origin: "http://tauri.localhost" },
    });
    expect(tauri.statusCode).toBe(200);
    expect(tauri.headers["access-control-allow-origin"]).toBe(
      "http://tauri.localhost",
    );
    expect(tauri.headers["access-control-allow-methods"]).toContain("OPTIONS");
    // Windows WebView：tauri://localhost。
    const win = await app.inject({
      method: "GET",
      url: "/api/v1/health",
      headers: { host: "tauri://localhost", origin: "tauri://localhost" },
    });
    expect(win.statusCode).toBe(200);
    expect(win.headers["access-control-allow-origin"]).toBe(
      "tauri://localhost",
    );
    // OPTIONS 预检 → 204 不 404。
    const preflight = await app.inject({
      method: "OPTIONS",
      url: "/api/v1/rooms",
      headers: { host: "tauri.localhost", origin: "http://tauri.localhost" },
    });
    expect(preflight.statusCode).toBe(204);
    // 白名单外的 Origin 即使 Host 合法也拒绝。
    const bad = await app.inject({
      method: "GET",
      url: "/api/v1/health",
      headers: { host: "tauri.localhost", origin: "http://evil.example.com" },
    });
    expect(bad.statusCode).toBe(403);
    await app.close();
  });

  it("rooms CRUD with 409/422 and enable toggle", async () => {
    const services = newServices();
    const { app } = buildApp(services);
    const created = await app.inject({
      method: "POST",
      url: "/api/v1/rooms",
      headers: { host: "127.0.0.1:43120" },
      payload: {
        platform: "bilibili",
        url: "https://live.bilibili.com/123?spm=x",
        displayName: "主播",
      },
    });
    expect(created.statusCode).toBe(201);
    const room = created.json().room;
    expect(room.url).toBe("https://live.bilibili.com/123");
    expect(room.liveNotificationEnabled).toBe(false);

    const enableLiveNotification = await app.inject({
      method: "PATCH",
      url: `/api/v1/rooms/${room.id}`,
      headers: { host: "127.0.0.1:43120" },
      payload: { liveNotificationEnabled: true },
    });
    expect(enableLiveNotification.statusCode).toBe(200);
    expect(enableLiveNotification.json().room.liveNotificationEnabled).toBe(
      true,
    );
    const invalidLiveNotification = await app.inject({
      method: "PATCH",
      url: `/api/v1/rooms/${room.id}`,
      headers: { host: "127.0.0.1:43120" },
      payload: { liveNotificationEnabled: "yes" },
    });
    expect(invalidLiveNotification.statusCode).toBe(422);
    expect(invalidLiveNotification.json().error.code).toBe("ROOM_LINK_INVALID");

    const dup = await app.inject({
      method: "POST",
      url: "/api/v1/rooms",
      headers: { host: "127.0.0.1:43120" },
      payload: {
        platform: "bilibili",
        url: "https://live.bilibili.com/123#t",
        displayName: "dup",
      },
    });
    expect(dup.statusCode).toBe(409);
    expect(dup.json().error.code).toBe("ROOM_LINK_DUPLICATE");
    expect(dup.json().error.roomId).toBe(room.id);
    expect(dup.json().error.retryable).toBe(false);

    const invalid = await app.inject({
      method: "POST",
      url: "/api/v1/rooms",
      headers: { host: "127.0.0.1:43120" },
      payload: { platform: "youtube", url: "https://yt.live/1" },
    });
    expect(invalid.statusCode).toBe(422);
    expect(invalid.json().error.code).toBe("ROOM_LINK_INVALID");

    // M2（QA 指派）：platform 缺省时按 URL 自动识别平台，有效链接不再被误拒 422。
    const autoDetect = await app.inject({
      method: "POST",
      url: "/api/v1/rooms",
      headers: { host: "127.0.0.1:43120" },
      payload: { url: "https://live.bilibili.com/456" },
    });
    expect(autoDetect.statusCode).toBe(201);
    expect(autoDetect.json().room.platform).toBe("bilibili");
    expect(autoDetect.json().room.url).toBe("https://live.bilibili.com/456");

    const autoDetectDouyin = await app.inject({
      method: "POST",
      url: "/api/v1/rooms",
      headers: { host: "127.0.0.1:43120" },
      payload: { url: "https://live.douyin.com/789" },
    });
    expect(autoDetectDouyin.statusCode).toBe(201);
    expect(autoDetectDouyin.json().room.platform).toBe("douyin");

    // 缺 platform 的有效重复链接 → 409 ROOM_LINK_DUPLICATE（此前卡在 422 到不了重复检测）。
    const autoDup = await app.inject({
      method: "POST",
      url: "/api/v1/rooms",
      headers: { host: "127.0.0.1:43120" },
      payload: { url: "https://live.bilibili.com/456" },
    });
    expect(autoDup.statusCode).toBe(409);
    expect(autoDup.json().error.code).toBe("ROOM_LINK_DUPLICATE");

    const invalidUrlNoPlatform = await app.inject({
      method: "POST",
      url: "/api/v1/rooms",
      headers: { host: "127.0.0.1:43120" },
      payload: { url: "https://example.com/foo" },
    });
    expect(invalidUrlNoPlatform.statusCode).toBe(422);
    expect(invalidUrlNoPlatform.json().error.code).toBe("ROOM_LINK_INVALID");

    const list = await app.inject({
      method: "GET",
      url: "/api/v1/rooms",
      headers: { host: "127.0.0.1:43120" },
    });
    expect(list.json().rooms).toHaveLength(3);
    const orderedIds = list
      .json()
      .rooms.map((item: { id: string }) => item.id)
      .reverse();
    const reordered = await app.inject({
      method: "PUT",
      url: "/api/v1/rooms/order",
      headers: { host: "127.0.0.1:43120" },
      payload: { roomIds: orderedIds },
    });
    expect(reordered.statusCode).toBe(200);
    expect(
      reordered.json().rooms.map((item: { id: string }) => item.id),
    ).toEqual(orderedIds);
    const invalidOrder = await app.inject({
      method: "PUT",
      url: "/api/v1/rooms/order",
      headers: { host: "127.0.0.1:43120" },
      payload: { roomIds: orderedIds.slice(1) },
    });
    expect(invalidOrder.statusCode).toBe(422);
    const afterInvalid = await app.inject({
      method: "GET",
      url: "/api/v1/rooms",
      headers: { host: "127.0.0.1:43120" },
    });
    expect(
      afterInvalid.json().rooms.map((item: { id: string }) => item.id),
    ).toEqual(orderedIds);

    const off = await app.inject({
      method: "PATCH",
      url: `/api/v1/rooms/${room.id}/enable`,
      headers: { host: "127.0.0.1:43120" },
      payload: { enabled: false },
    });
    expect(off.json().room.monitorState).toBe("disabled");

    const check = await app.inject({
      method: "POST",
      url: `/api/v1/rooms/${room.id}/check`,
      headers: { host: "127.0.0.1:43120" },
    });
    expect(check.statusCode).toBe(200);
    expect(check.json().ok).toBe(true);

    const del = await app.inject({
      method: "DELETE",
      url: `/api/v1/rooms/${room.id}`,
      headers: { host: "127.0.0.1:43120" },
    });
    expect(del.statusCode).toBe(204);
    expect(del.body).toBe("");
    const delUnknown = await app.inject({
      method: "DELETE",
      url: "/api/v1/rooms/room_none",
      headers: { host: "127.0.0.1:43120" },
    });
    expect(delUnknown.statusCode).toBe(404);
    expect(delUnknown.json().error.code).toBe("RESOURCE_NOT_FOUND");
    const patchUnknown = await app.inject({
      method: "PATCH",
      url: "/api/v1/rooms/room_none",
      headers: { host: "127.0.0.1:43120" },
      payload: { displayName: "x" },
    });
    expect(patchUnknown.statusCode).toBe(404);
    await app.close();
  });

  it("checks every enabled room through the bulk live-status endpoint", async () => {
    const services = newServices();
    const { app } = buildApp(services);
    const enabled = services.rooms.create({
      platform: "bilibili",
      url: "https://live.bilibili.com/301",
      displayName: "启用",
    });
    const disabled = services.rooms.create({
      platform: "bilibili",
      url: "https://live.bilibili.com/302",
      displayName: "停用",
      enabled: false,
    });
    (services.adapterFor("bilibili") as FakePlatformAdapter).setScript([
      { status: "offline" },
    ]);

    const res = await app.inject({
      method: "POST",
      url: "/api/v1/rooms/check-enabled",
      headers: { host: "127.0.0.1:43120" },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ok: true, queued: 1, alreadyRunning: false });
    await waitFor(() => services.rooms.get(enabled.id)!.lastCheckedAt !== null);
    expect(services.rooms.get(enabled.id)!.lastCheckedAt).not.toBeNull();
    expect(services.rooms.get(disabled.id)!.lastCheckedAt).toBeNull();
    await app.close();
  });

  it("favorites a room and surfaces activeRecording in room responses", async () => {
    const services = newServices();
    const { app } = buildApp(services);
    const created = await app.inject({
      method: "POST",
      url: "/api/v1/rooms",
      headers: { host: "127.0.0.1:43120" },
      payload: {
        platform: "bilibili",
        url: "https://live.bilibili.com/456",
        displayName: "收藏",
      },
    });
    const room = created.json().room;
    expect(room.favorited).toBe(false);
    expect(room.activeRecording).toBeNull();

    const fav = await app.inject({
      method: "PATCH",
      url: `/api/v1/rooms/${room.id}/favorite`,
      headers: { host: "127.0.0.1:43120" },
      payload: { favorited: true },
    });
    expect(fav.json().room.favorited).toBe(true);

    const badFav = await app.inject({
      method: "PATCH",
      url: `/api/v1/rooms/${room.id}/favorite`,
      headers: { host: "127.0.0.1:43120" },
      payload: { favorited: "yes" },
    });
    expect(badFav.statusCode).toBe(422);

    const list = await app.inject({
      method: "GET",
      url: "/api/v1/rooms",
      headers: { host: "127.0.0.1:43120" },
    });
    expect(
      list.json().rooms.find((r: { id: string }) => r.id === room.id).favorited,
    ).toBe(true);

    services.rooms.setState(room.id, "recording");
    await services.manager.maybeStartRecording(services.rooms.get(room.id)!, {
      streamSessionId: "s9",
    });
    const during = await app.inject({
      method: "GET",
      url: "/api/v1/rooms",
      headers: { host: "127.0.0.1:43120" },
    });
    const active = during
      .json()
      .rooms.find((r: { id: string }) => r.id === room.id).activeRecording;
    expect(active).not.toBeNull();
    expect(active.recordingId).toMatch(/^rec_/);
    expect(active.startedAt).toBeTruthy();

    // #40：录制中收藏，SSE room:updated 应带 activeRecording，不覆盖前端时长显示
    const sseRooms: Array<{ activeRecording: unknown; favorited: boolean }> =
      [];
    const unsub = services.events.on((e) => {
      if (e.type === "room:updated" && "favorited" in e.data)
        sseRooms.push(
          e.data as { activeRecording: unknown; favorited: boolean },
        );
    });
    const favDuring = await app.inject({
      method: "PATCH",
      url: `/api/v1/rooms/${room.id}/favorite`,
      headers: { host: "127.0.0.1:43120" },
      payload: { favorited: true },
    });
    expect(favDuring.json().room.favorited).toBe(true);
    expect(sseRooms.at(-1)).toMatchObject({
      favorited: true,
      activeRecording: { recordingId: active.recordingId },
    });
    unsub();

    await services.manager.stopRecording(room.id);
    await new Promise((r) => setTimeout(r, 50));
    await app.close();
  });

  it("batch adds rooms with partial success (valid+duplicate+invalid mixed)", async () => {
    const services = newServices();
    const { app } = buildApp(services);
    // 预置一个现库房间，验证去重。
    await app.inject({
      method: "POST",
      url: "/api/v1/rooms",
      headers: { host: "127.0.0.1:43120" },
      payload: {
        platform: "bilibili",
        url: "https://live.bilibili.com/777",
        displayName: "已有",
      },
    });

    const res = await app.inject({
      method: "POST",
      url: "/api/v1/rooms/batch",
      headers: { host: "127.0.0.1:43120" },
      payload: {
        urls: [
          "https://live.bilibili.com/778?x=1", // 新增 bilibili（规范化去 query）
          "https://live.douyin.com/100", // 新增 douyin
          "https://live.bilibili.com/777", // 现库重复
          "https://live.bilibili.com/778", // 批内重复
          "https://example.com/bad", // 无效
          "", // 空行
        ],
      },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.succeeded).toHaveLength(2);
    expect(body.failed).toHaveLength(4);
    expect(body.succeeded.map((r: { url: string }) => r.url).sort()).toEqual(
      ["https://live.bilibili.com/778", "https://live.douyin.com/100"].sort(),
    );
    expect(
      body.failed.some(
        (f: { url: string; reason: string }) =>
          f.url === "https://live.bilibili.com/777" &&
          f.reason.includes("已存在"),
      ),
    ).toBe(true);
    expect(
      body.failed.some(
        (f: { url: string; reason: string }) =>
          f.url === "https://live.bilibili.com/778" &&
          f.reason.includes("已存在"),
      ),
    ).toBe(true);
    expect(
      body.failed.some(
        (f: { url: string }) => f.url === "https://example.com/bad",
      ),
    ).toBe(true);

    // 批量后现库共 3 个（1 已有 + 2 新增）。
    const list = await app.inject({
      method: "GET",
      url: "/api/v1/rooms",
      headers: { host: "127.0.0.1:43120" },
    });
    expect(list.json().rooms).toHaveLength(3);
    expect(
      list
        .json()
        .rooms.slice(0, 2)
        .map((room: { url: string }) => room.url),
    ).toEqual(["https://live.bilibili.com/778", "https://live.douyin.com/100"]);

    const badReq = await app.inject({
      method: "POST",
      url: "/api/v1/rooms/batch",
      headers: { host: "127.0.0.1:43120" },
      payload: { urls: [] },
    });
    expect(badReq.statusCode).toBe(422);
    await app.close();
  });

  it("settings expose recordingFormat and validate allowed values (#60)", async () => {
    const services = newServices();
    const { app } = buildApp(services);
    const dir = await mkdtemp(path.join(tmpdir(), "lr-fmt-"));
    const base = {
      recordingDirectory: dir,
      maxConcurrentRecordings: 2,
      quality: "original",
      recordingFormat: "source_flv",
      checkIntervalSec: { default: 60, bilibili: 60, douyin: 120 },
      retry: { maxAttempts: 3, delaysSeconds: [5, 15, 45] },
      diskGuard: { minFreeBytes: 0, minFreePercent: 0 },
      mail: {
        enabled: false,
        host: "",
        port: 465,
        secure: true,
        username: "",
        from: "",
        recipients: [],
      },
      dedupeWindowMinutes: 30,
    };

    const put = await app.inject({
      method: "PUT",
      url: "/api/v1/settings",
      headers: { host: "127.0.0.1:43120" },
      payload: base,
    });
    expect(put.statusCode).toBe(200);
    expect(put.json().settings.recordingFormat).toBe("source_flv");

    const putMp4 = await app.inject({
      method: "PUT",
      url: "/api/v1/settings",
      headers: { host: "127.0.0.1:43120" },
      payload: { ...base, recordingFormat: "mp4_after" },
    });
    expect(putMp4.statusCode).toBe(200);
    expect(putMp4.json().settings.recordingFormat).toBe("mp4_after");

    const bad = await app.inject({
      method: "PUT",
      url: "/api/v1/settings",
      headers: { host: "127.0.0.1:43120" },
      payload: { ...base, recordingFormat: "avi" },
    });
    expect(bad.statusCode).toBe(422);
    expect(bad.json().error.code).toBe("CONFIG_INVALID");
    await app.close();
  });

  it("settings: password write-only, passwordSet derived, validate-directory semantics", async () => {
    const services = newServices();
    const { app } = buildApp(services);
    const get = await app.inject({
      method: "GET",
      url: "/api/v1/settings",
      headers: { host: "127.0.0.1:43120" },
    });
    expect(get.statusCode).toBe(200);
    expect(get.json().settings.mail.passwordSet).toBe(false);
    expect(get.json().settings.checkIntervalSec).toEqual({
      default: 60,
      bilibili: 60,
      douyin: 120,
      youtube: 120, xiaohongshu: 120, douyu: 60, huya: 60,
    });
    expect(JSON.stringify(get.json())).not.toContain('password":');

    const dir = await mkdtemp(path.join(tmpdir(), "lr-set-"));
    const put = await app.inject({
      method: "PUT",
      url: "/api/v1/settings",
      headers: { host: "127.0.0.1:43120" },
      payload: {
        recordingDirectory: dir,
        maxConcurrentRecordings: 2,
        quality: "original",
        checkIntervalSec: { default: 60, bilibili: 60, douyin: 120 },
        retry: { maxAttempts: 3, delaysSeconds: [5, 15, 45] },
        diskGuard: { minFreeBytes: 1024, minFreePercent: 5 },
        mail: {
          enabled: true,
          host: "smtp.x.com",
          port: 465,
          secure: true,
          username: "u",
          from: "f",
          recipients: ["a@b.c"],
          password: "secret",
        },
      },
    });
    expect(put.statusCode).toBe(200);
    expect(put.json().settings.mail.passwordSet).toBe(true);

    const afterPut = await app.inject({
      method: "GET",
      url: "/api/v1/settings",
      headers: { host: "127.0.0.1:43120" },
    });
    expect(JSON.stringify(afterPut.json())).not.toContain("secret");

    const validate = await app.inject({
      method: "POST",
      url: "/api/v1/settings/validate-directory",
      headers: { host: "127.0.0.1:43120" },
      payload: { directory: dir },
    });
    expect(validate.json().ok).toBe(true);
    const validateBad = await app.inject({
      method: "POST",
      url: "/api/v1/settings/validate-directory",
      headers: { host: "127.0.0.1:43120" },
      payload: { directory: "relative/path" },
    });
    expect(validateBad.statusCode).toBe(422);
    expect(validateBad.json().error.code).toBe("DIRECTORY_NOT_WRITABLE");

    const smtpOk = await app.inject({
      method: "POST",
      url: "/api/v1/settings/test-smtp",
      headers: { host: "127.0.0.1:43120" },
    });
    expect(smtpOk.json().ok).toBe(true);
    ok(services.mailer instanceof FakeMailer);
    services.mailer.failNext = true;
    const smtpFail = await app.inject({
      method: "POST",
      url: "/api/v1/settings/test-smtp",
      headers: { host: "127.0.0.1:43120" },
    });
    expect(smtpFail.statusCode).toBe(502);
    expect(smtpFail.json().error.code).toBe("SMTP_SEND_FAILED");
    expect(smtpFail.json().error.retryable).toBe(true);
    await app.close();
  });

  it("settings: douyin cookie is writable, never echoed and reports hasCookie (v1.3)", async () => {
    const services = newServices();
    const { app } = buildApp(services);
    const dir = await mkdtemp(path.join(tmpdir(), "lr-cookie-"));
    const base = {
      recordingDirectory: dir,
      maxConcurrentRecordings: 2,
      quality: "original" as const,
      checkIntervalSec: { default: 60, bilibili: 60, douyin: 120 },
      retry: { maxAttempts: 3, delaysSeconds: [5, 15, 45] },
      diskGuard: { minFreeBytes: 1024, minFreePercent: 5 },
      mail: {
        enabled: false,
        host: "",
        port: 465,
        secure: true,
        username: "",
        from: "",
        recipients: [],
      },
    };
    const before = await app.inject({
      method: "GET",
      url: "/api/v1/settings",
      headers: { host: "127.0.0.1:43120" },
    });
    expect(before.json().settings.douyinCookie.hasCookie).toBe(false);

    const put = await app.inject({
      method: "PUT",
      url: "/api/v1/settings",
      headers: { host: "127.0.0.1:43120" },
      payload: { ...base, douyinCookie: "sessionid=abc123;ttwid=xyz" },
    });
    expect(put.statusCode).toBe(200);
    expect(put.json().settings.douyinCookie.hasCookie).toBe(true);
    expect(JSON.stringify(put.json())).not.toContain("abc123");

    const after = await app.inject({
      method: "GET",
      url: "/api/v1/settings",
      headers: { host: "127.0.0.1:43120" },
    });
    expect(after.json().settings.douyinCookie.hasCookie).toBe(true);
    expect(JSON.stringify(after.json())).not.toContain("sessionid");
    expect(services.settings.getRaw("settings")).not.toContain("douyinCookie");

    const clear = await app.inject({
      method: "PUT",
      url: "/api/v1/settings",
      headers: { host: "127.0.0.1:43120" },
      payload: { ...base, douyinCookie: "" },
    });
    expect(clear.json().settings.douyinCookie.hasCookie).toBe(false);
    await app.close();
  });

  it("settings: saving a new douyin cookie immediately checks every douyin room", async () => {
    const services = newServices();
    const { app } = buildApp(services);
    const dir = await mkdtemp(path.join(tmpdir(), "lr-cookie-check-"));
    const enabledDouyin = services.rooms.create({
      platform: "douyin",
      url: "https://live.douyin.com/1",
      displayName: "enabled",
    });
    const disabledDouyin = services.rooms.create({
      platform: "douyin",
      url: "https://live.douyin.com/2",
      displayName: "disabled",
      enabled: false,
    });
    const bilibili = services.rooms.create({
      platform: "bilibili",
      url: "https://live.bilibili.com/3",
      displayName: "bilibili",
    });

    const put = await app.inject({
      method: "PUT",
      url: "/api/v1/settings",
      headers: { host: "127.0.0.1:43120" },
      payload: {
        recordingDirectory: dir,
        maxConcurrentRecordings: 2,
        quality: "original",
        checkIntervalSec: { default: 60, bilibili: 60, douyin: 120 },
        retry: { maxAttempts: 3, delaysSeconds: [5, 15, 45] },
        diskGuard: { minFreeBytes: 1024, minFreePercent: 5 },
        mail: {
          enabled: false,
          host: "",
          port: 465,
          secure: true,
          username: "",
          from: "",
          recipients: [],
        },
        douyinCookie: "sessionid=abc123;ttwid=xyz",
      },
    });

    expect(put.statusCode).toBe(200);
    expect(services.rooms.get(enabledDouyin.id)?.lastCheckedAt).toBeTruthy();
    expect(services.rooms.get(disabledDouyin.id)?.lastCheckedAt).toBeTruthy();
    expect(services.rooms.get(bilibili.id)?.lastCheckedAt).toBeNull();
    await app.close();
  });

  it("settings: desktop authorization replaces a Douyin cookie only with a complete one", async () => {
    const services = newServices();
    const previous = "ttwid=old-visitor; sessionid=old-login; odin_tt=old-extra";
    await services.secretStore.set("douyin.cookie", previous);
    const { app } = buildApp(services);
    const request = (cookie: unknown) =>
      app.inject({
        method: "POST",
        url: "/api/v1/settings/douyin-cookie",
        headers: { host: "127.0.0.1:43120" },
        payload: { cookie },
      });

    const missingLogin = await request("ttwid=xyz");
    expect(missingLogin.statusCode).toBe(422);
    expect(missingLogin.json().error.message).toContain("sessionid");
    expect(await services.platformCookie("douyin")).toBe(previous);

    const replacement = "ttwid=xyz; sessionid=abc123";
    const saved = await request(replacement);
    expect(saved.statusCode).toBe(200);
    expect(saved.json().settings.douyinCookie.hasCookie).toBe(true);
    expect(JSON.stringify(saved.json())).not.toContain("abc123");
    expect(await services.platformCookie("douyin")).toBe(replacement);
    await app.close();
  });

  it("settings: reports an explicitly expired Douyin login as invalid", async () => {
    const services = newServices();
    await services.secretStore.set(
      "douyin.cookie",
      "ttwid=xyz;sessionid=expired",
    );
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        new Response(JSON.stringify({ status_code: 8 }), { status: 200 }),
      );
    vi.stubGlobal("fetch", fetchMock);
    const { app } = buildApp(services);
    try {
      const result = await app.inject({
        method: "GET",
        url: "/api/v1/settings/douyin-cookie-status",
        headers: { host: "127.0.0.1:43120" },
      });
      expect(result.statusCode).toBe(200);
      expect(result.json().status).toBe("invalid");
      expect(fetchMock).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
      await app.close();
    }
  });

  it("settings: douyin cookie validation rejects incomplete cookies (missing ttwid/sessionid) (#30)", async () => {
    const services = newServices();
    const { app } = buildApp(services);
    const dir = await mkdtemp(path.join(tmpdir(), "lr-cookie-val-"));
    const base = {
      recordingDirectory: dir,
      maxConcurrentRecordings: 2,
      quality: "original" as const,
      checkIntervalSec: { default: 60, bilibili: 60, douyin: 120 },
      retry: { maxAttempts: 3, delaysSeconds: [5, 15, 45] },
      diskGuard: { minFreeBytes: 1024, minFreePercent: 5 },
      mail: {
        enabled: false,
        host: "",
        port: 465,
        secure: true,
        username: "",
        from: "",
        recipients: [],
      },
    };
    const put = (douyinCookie: string) =>
      app.inject({
        method: "PUT",
        url: "/api/v1/settings",
        headers: { host: "127.0.0.1:43120" },
        payload: { ...base, douyinCookie },
      });

    // 方式一 document.cookie 取不到 HttpOnly 的 ttwid → 缺少关键字段被拒。
    const noTtwid = await put("passport_csrf_token=t;odin_tt=x");
    expect(noTtwid.statusCode).toBe(422);
    expect(noTtwid.json().error.code).toBe("CONFIG_INVALID");
    expect(noTtwid.json().error.message).toContain("ttwid");

    // 有 ttwid 但未登录（缺 sessionid）→ 拒绝并提示登录。
    const noSession = await put("ttwid=xyz;odin_tt=x");
    expect(noSession.statusCode).toBe(422);
    expect(noSession.json().error.message).toContain("sessionid");

    // 完整 Cookie（含 ttwid + sessionid）→ 接受。
    const ok = await put("ttwid=xyz;sessionid=abc123;odin_tt=x");
    expect(ok.statusCode).toBe(200);
    expect(ok.json().settings.douyinCookie.hasCookie).toBe(true);
    await app.close();
  });

  it("settings: bilibili cookie is stored in the secret store and never echoed back", async () => {
    const services = newServices();
    const { app } = buildApp(services);
    const dir = await mkdtemp(path.join(tmpdir(), "lr-bili-cookie-"));
    const base = {
      recordingDirectory: dir,
      maxConcurrentRecordings: 2,
      quality: "original" as const,
      checkIntervalSec: { default: 60, bilibili: 60, douyin: 120 },
      retry: { maxAttempts: 3, delaysSeconds: [5, 15, 45] },
      diskGuard: { minFreeBytes: 1024, minFreePercent: 5 },
      mail: {
        enabled: false,
        host: "",
        port: 465,
        secure: true,
        username: "",
        from: "",
        recipients: [],
      },
    };
    const before = await app.inject({
      method: "GET",
      url: "/api/v1/settings",
      headers: { host: "127.0.0.1:43120" },
    });
    expect(before.json().settings.bilibiliCookie.hasCookie).toBe(false);

    const put = await app.inject({
      method: "PUT",
      url: "/api/v1/settings",
      headers: { host: "127.0.0.1:43120" },
      payload: { ...base, bilibiliCookie: "SESSDATA=abc123;DedeUserID=42" },
    });
    expect(put.statusCode).toBe(200);
    expect(put.json().settings.bilibiliCookie.hasCookie).toBe(true);

    const after = await app.inject({
      method: "GET",
      url: "/api/v1/settings",
      headers: { host: "127.0.0.1:43120" },
    });
    expect(after.json().settings.bilibiliCookie.hasCookie).toBe(true);
    expect(JSON.stringify(after.json())).not.toContain("SESSDATA");
    expect(services.settings.getRaw("settings")).not.toContain(
      "bilibiliCookie",
    );

    const clear = await app.inject({
      method: "PUT",
      url: "/api/v1/settings",
      headers: { host: "127.0.0.1:43120" },
      payload: { ...base, bilibiliCookie: "" },
    });
    expect(clear.json().settings.bilibiliCookie.hasCookie).toBe(false);
    await app.close();
  });

  it("settings: bilibili cookie validation rejects incomplete cookies (missing SESSDATA/DedeUserID)", async () => {
    const services = newServices();
    const { app } = buildApp(services);
    const dir = await mkdtemp(path.join(tmpdir(), "lr-bili-cookie-val-"));
    const base = {
      recordingDirectory: dir,
      maxConcurrentRecordings: 2,
      quality: "original" as const,
      checkIntervalSec: { default: 60, bilibili: 60, douyin: 120 },
      retry: { maxAttempts: 3, delaysSeconds: [5, 15, 45] },
      diskGuard: { minFreeBytes: 1024, minFreePercent: 5 },
      mail: {
        enabled: false,
        host: "",
        port: 465,
        secure: true,
        username: "",
        from: "",
        recipients: [],
      },
    };
    const put = (bilibiliCookie: string) =>
      app.inject({
        method: "PUT",
        url: "/api/v1/settings",
        headers: { host: "127.0.0.1:43120" },
        payload: { ...base, bilibiliCookie },
      });

    // 方式一 document.cookie 取不到 HttpOnly 的 SESSDATA → 缺少关键字段被拒。
    const noSessdata = await put("buvid3=xyz;DedeUserID=42");
    expect(noSessdata.statusCode).toBe(422);
    expect(noSessdata.json().error.code).toBe("CONFIG_INVALID");
    expect(noSessdata.json().error.message).toContain("SESSDATA");

    // 有 SESSDATA 但凭证组不完整（缺 DedeUserID）→ 拒绝。
    const noDede = await put("buvid3=xyz;SESSDATA=abc123");
    expect(noDede.statusCode).toBe(422);
    expect(noDede.json().error.message).toContain("DedeUserID");

    // 完整 Cookie → 接受。
    const ok = await put("buvid3=xyz;SESSDATA=abc123;DedeUserID=42");
    expect(ok.statusCode).toBe(200);
    expect(ok.json().settings.bilibiliCookie.hasCookie).toBe(true);
    await app.close();
  });

  it("settings: saving a new bilibili cookie immediately checks every bilibili room", async () => {
    const services = newServices();
    const { app } = buildApp(services);
    const dir = await mkdtemp(path.join(tmpdir(), "lr-bili-cookie-check-"));
    const enabledBilibili = services.rooms.create({
      platform: "bilibili",
      url: "https://live.bilibili.com/1",
      displayName: "enabled",
    });
    const disabledBilibili = services.rooms.create({
      platform: "bilibili",
      url: "https://live.bilibili.com/2",
      displayName: "disabled",
      enabled: false,
    });
    const douyin = services.rooms.create({
      platform: "douyin",
      url: "https://live.douyin.com/3",
      displayName: "douyin",
    });

    const put = await app.inject({
      method: "PUT",
      url: "/api/v1/settings",
      headers: { host: "127.0.0.1:43120" },
      payload: {
        recordingDirectory: dir,
        maxConcurrentRecordings: 2,
        quality: "original",
        checkIntervalSec: { default: 60, bilibili: 60, douyin: 120 },
        retry: { maxAttempts: 3, delaysSeconds: [5, 15, 45] },
        diskGuard: { minFreeBytes: 1024, minFreePercent: 5 },
        mail: {
          enabled: false,
          host: "",
          port: 465,
          secure: true,
          username: "",
          from: "",
          recipients: [],
        },
        bilibiliCookie: "buvid3=xyz;SESSDATA=abc123;DedeUserID=42",
      },
    });

    expect(put.statusCode).toBe(200);
    expect(services.rooms.get(enabledBilibili.id)?.lastCheckedAt).toBeTruthy();
    expect(services.rooms.get(disabledBilibili.id)?.lastCheckedAt).toBeTruthy();
    expect(services.rooms.get(douyin.id)?.lastCheckedAt).toBeNull();
    await app.close();
  });

  it("settings: desktop authorization endpoint saves only a complete Bilibili cookie", async () => {
    const services = newServices();
    const { app } = buildApp(services);
    const request = (cookie: unknown) =>
      app.inject({
        method: "POST",
        url: "/api/v1/settings/bilibili-cookie",
        headers: { host: "127.0.0.1:43120" },
        payload: { cookie },
      });

    const missingLogin = await request("buvid3=xyz;DedeUserID=42");
    expect(missingLogin.statusCode).toBe(422);
    expect(missingLogin.json().error.message).toContain("SESSDATA");

    const saved = await request(
      "buvid3=xyz; SESSDATA=abc123; DedeUserID=42; bili_jct=csrf",
    );
    expect(saved.statusCode).toBe(200);
    expect(saved.json().settings.bilibiliCookie.hasCookie).toBe(true);
    expect(JSON.stringify(saved.json())).not.toContain("abc123");
    await app.close();
  });

  it("settings: reports an explicitly expired Bilibili login as invalid", async () => {
    const services = newServices();
    await services.secretStore.set(
      "bilibili.cookie",
      "SESSDATA=expired;DedeUserID=42",
    );
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ code: -101, data: { isLogin: false } }), {
        status: 200,
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const { app } = buildApp(services);
    try {
      const result = await app.inject({
        method: "GET",
        url: "/api/v1/settings/bilibili-cookie-status",
        headers: { host: "127.0.0.1:43120" },
      });
      expect(result.statusCode).toBe(200);
      expect(result.json().status).toBe("invalid");
      expect(fetchMock).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
      await app.close();
    }
  });

  it("filters recording titles through the list API", async () => {
    const services = newServices();
    const { app } = buildApp(services);
    const create = (streamTitle: string) => services.recordings.create({
      roomId: "title-search-room", roomName: "标题搜索", platform: "bilibili",
      streamSessionId: null, streamTitle,
    });
    const match = create("周末 Live 回放");
    create("日常闲聊");
    try {
      const result = await app.inject({
        method: "GET",
        url: "/api/v1/recordings?title=live&pageSize=1",
        headers: { host: "127.0.0.1:43120" },
      });
      expect(result.statusCode).toBe(200);
      expect(result.json().total).toBe(1);
      expect(result.json().items[0].id).toBe(match.id);
    } finally {
      await app.close();
    }
  });

  it("paginates matching rooms and sessions before loading their recording rows", async () => {
    const services = newServices();
    const { app } = buildApp(services);
    const create = (roomId: string, streamSessionId: string | null, streamTitle: string, minute: number) => {
      const recording = services.recordings.create({
        roomId, roomName: roomId, platform: "bilibili", streamSessionId, streamTitle,
      });
      services.recordings.update(recording.id, { startedAt: new Date(Date.UTC(2026, 11, 8, 0, minute)).toISOString() });
      return recording;
    };
    const legacy = create("room-a", null, "Live legacy", 1);
    const early = create("room-a", legacy.id, "Live early", 2);
    const anotherRoom = create("room-b", legacy.id, "Live other", 3);
    const latest = create("room-a", legacy.id, "Live latest", 4);
    create("room-a", legacy.id, "Unmatched title", 5);
    create("room-c", "s1", "Live before range", 0);
    const headers = { host: "127.0.0.1:43120" };
    const filters = "title=live&dateFrom=2026-12-08T00%3A01%3A00.000Z&pageSize=1";
    const get = async (path: string, query: string) => {
      const res = await app.inject({ method: "GET", url: `/api/v1/recordings${path}?${filters}&${query}`, headers });
      expect(res.statusCode).toBe(200);
      return res.json();
    };
    try {
      const rooms = await get("/groups", "groupBy=room");
      expect(rooms).toMatchObject({
        total: 2, page: 1, items: [{ roomId: "room-a", count: 3, streamTitle: "Live latest" }],
      });
      expect(await get("/groups", "groupBy=room&page=2")).toMatchObject({
        total: 2, page: 2, items: [{ roomId: "room-b", count: 1 }],
      });
      const sessionGroup = await get("/groups", "groupBy=session");
      expect(sessionGroup).toMatchObject({
        total: 3, page: 1, items: [{ roomId: "room-a", sessionId: legacy.id, recordingId: null, count: 2 }],
      });
      expect(await get("/groups", "groupBy=session&page=2")).toMatchObject({
        items: [{ roomId: "room-b", sessionId: legacy.id, count: 1 }],
      });
      expect(await get("/groups", "groupBy=session&page=3")).toMatchObject({
        items: [{ roomId: "room-a", sessionId: null, recordingId: legacy.id, count: 1 }],
      });
      const sessionQuery = `roomId=room-a&sessionId=${legacy.id}`;
      expect(await get("", sessionQuery)).toMatchObject({ total: 2, items: [{ id: latest.id }] });
      expect(await get("", `${sessionQuery}&page=2`)).toMatchObject({ total: 2, items: [{ id: early.id }] });
      expect(await get("", `roomId=room-a&recordingId=${legacy.id}`)).toMatchObject({
        total: 1, items: [{ id: legacy.id }],
      });
      expect(await get("", "roomId=room-a")).toMatchObject({ total: 3, items: [{ id: latest.id }] });
      services.recordings.remove(anotherRoom.id);
      expect(await get("/groups", "groupBy=room&page=2")).toMatchObject({
        total: 1, page: 1, items: [{ roomId: "room-a", count: 3 }],
      });
    } finally {
      await app.close();
    }
  });

  it("recordings pagination + open, alerts flow", async () => {
    const services = newServices();
    const { app } = buildApp(services);
    const room = services.rooms.create({
      platform: "douyin",
      url: "https://live.douyin.com/1",
      displayName: "d",
    });
    const rec = services.recordings.create({
      roomId: room.id,
      roomName: room.displayName,
      platform: "douyin",
      streamSessionId: "s1",
      streamTitle: "t",
    });
    services.recordings.update(rec.id, {
      state: "recording",
      filePath: "/tmp/x.mkv",
    });

    const list = await app.inject({
      method: "GET",
      url: "/api/v1/recordings?pageSize=1&page=1",
      headers: { host: "127.0.0.1:43120" },
    });
    expect(list.json().total).toBe(1);
    expect(list.json().items[0].state).toBe("recording");
    // 未记录 quality 的记录不输出该字段；有 quality 的记录会输出（见 history 用例）。
    expect(list.json().items[0]).not.toHaveProperty("quality");

    const open = await app.inject({
      method: "POST",
      url: `/api/v1/recordings/${rec.id}/open`,
      headers: { host: "127.0.0.1:43120" },
    });
    expect(open.json().ok).toBe(true);
    const openBad = await app.inject({
      method: "POST",
      url: "/api/v1/recordings/rec_none/open",
      headers: { host: "127.0.0.1:43120" },
    });
    expect(openBad.statusCode).toBe(404);
    expect(openBad.json().error.code).toBe("RESOURCE_NOT_FOUND");

    const alert = services.alerts.create({
      level: "warning",
      source: "disk",
      message: "空间不足",
      occurredAt: services.clock.iso(),
    });
    const alerts = await app.inject({
      method: "GET",
      url: "/api/v1/alerts?unresolvedOnly=1",
      headers: { host: "127.0.0.1:43120" },
    });
    expect(alerts.json().alerts).toHaveLength(1);
    // 「已读」= read 标志，不等于恢复：未解决列表照旧可见（错误可能还持续）。
    const read = await app.inject({
      method: "PATCH",
      url: `/api/v1/alerts/${alert.id}`,
      headers: { host: "127.0.0.1:43120" },
      payload: { read: true },
    });
    expect(read.json().alert.read).toBe(true);
    expect(read.json().alert.resolved).toBe(false);
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/api/v1/alerts?unresolvedOnly=1",
          headers: { host: "127.0.0.1:43120" },
        })
      ).json().alerts,
    ).toHaveLength(1);
    services.alerts.create({
      level: "info",
      source: "recorder",
      message: "降级",
      occurredAt: services.clock.iso(),
    });
    const readAll = await app.inject({
      method: "POST",
      url: "/api/v1/alerts/read-all",
      headers: { host: "127.0.0.1:43120" },
    });
    expect(readAll.json().ok).toBe(true);
    // 全部已读只置 read，不代替恢复（恢复语义归 resolve/成功检测）。
    const allList = (
      await app.inject({
        method: "GET",
        url: "/api/v1/alerts",
        headers: { host: "127.0.0.1:43120" },
      })
    ).json().alerts;
    expect(allList).toHaveLength(2);
    expect(allList.every((a: { read: boolean }) => a.read === true)).toBe(true);
    // 恢复一条后未解决列表剩 1 条（读与恢复互不串）。
    services.alerts.markResolved(allList[0].id);
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/api/v1/alerts?unresolvedOnly=1",
          headers: { host: "127.0.0.1:43120" },
        })
      ).json().alerts,
    ).toHaveLength(1);
    const clearAll = await app.inject({
      method: "DELETE",
      url: "/api/v1/alerts",
      headers: { host: "127.0.0.1:43120" },
    });
    expect(clearAll.json()).toMatchObject({ ok: true, deleted: 2 });
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/api/v1/alerts",
          headers: { host: "127.0.0.1:43120" },
        })
      ).json().alerts,
    ).toHaveLength(0);
    await app.close();
  });

  it("history: quality output, date filter, rename (file sync), delete (file remove, tolerant)", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "lr-hist-"));
    const services = newServices();
    services.settings.save({
      ...DEFAULT_SETTINGS,
      recordingDirectory: dir,
      maxConcurrentRecordings: 2,
      quality: "original",
      autoRecord: true,
      checkIntervalSec: { default: 60, bilibili: 60, douyin: 120 },
      retry: { maxAttempts: 3, delaysSeconds: [5, 15, 45] },
      diskGuard: { minFreeBytes: 0, minFreePercent: 0 },
      mail: {
        enabled: false,
        host: "",
        port: 465,
        secure: true,
        username: "",
        from: "",
        recipients: [],
      },
      dedupeWindowMinutes: 30,
    });
    const { app } = buildApp(services);
    const room = services.rooms.create({
      platform: "bilibili",
      url: "https://live.bilibili.com/1",
      displayName: "h",
    });
    const { mkdir, writeFile, access } = await import("node:fs/promises");
    const file1 = path.join(dir, "20260828_100000.mkv");
    const file2 = path.join(dir, "20260828_110000.mkv");
    await mkdir(dir, { recursive: true });
    await writeFile(file1, Buffer.from([1, 2, 3]));
    await writeFile(file2, Buffer.from([4, 5, 6]));
    const rec1 = services.recordings.create({
      roomId: room.id,
      roomName: room.displayName,
      platform: "bilibili",
      streamSessionId: "s1",
      streamTitle: "旧标题",
      quality: "1080p",
    });
    services.recordings.update(rec1.id, {
      state: "completed",
      startedAt: "2026-08-28T10:00:00.000Z",
      endedAt: "2026-08-28T10:10:00.000Z",
      filePath: file1,
    });
    const rec2 = services.recordings.create({
      roomId: room.id,
      roomName: room.displayName,
      platform: "bilibili",
      streamSessionId: "s2",
      streamTitle: "第二段",
      quality: "720p",
    });
    services.recordings.update(rec2.id, {
      state: "completed",
      startedAt: "2026-08-28T11:00:00.000Z",
      endedAt: "2026-08-28T11:05:00.000Z",
      filePath: file2,
    });

    // quality 输出
    const list = await app.inject({
      method: "GET",
      url: "/api/v1/recordings",
      headers: { host: "127.0.0.1:43120" },
    });
    expect(
      list.json().items.find((r: { id: string }) => r.id === rec1.id).quality,
    ).toBe("1080p");

    // 日期筛选
    const byDate = await app.inject({
      method: "GET",
      url: "/api/v1/recordings?dateFrom=2026-08-28T10:30:00.000Z",
      headers: { host: "127.0.0.1:43120" },
    });
    expect(byDate.json().items.map((r: { id: string }) => r.id)).toEqual([
      rec2.id,
    ]);

    // 非法日期参数 → 422 CONFIG_INVALID（QA #171 低优先观察）
    for (const url of [
      "/api/v1/recordings?dateFrom=notadate",
      "/api/v1/recordings?dateTo=2026-13-99",
      "/api/v1/recordings/export?dateFrom=notadate",
    ]) {
      const bad = await app.inject({
        method: "GET",
        url,
        headers: { host: "127.0.0.1:43120" },
      });
      expect(bad.statusCode).toBe(422);
      expect(bad.json().error.code).toBe("CONFIG_INVALID");
    }

    // 重命名同步文件
    const ren = await app.inject({
      method: "PATCH",
      url: `/api/v1/recordings/${rec1.id}`,
      headers: { host: "127.0.0.1:43120" },
      payload: { streamTitle: "新标题" },
    });
    expect(ren.json().recording.streamTitle).toBe("新标题");
    expect(ren.json().recording.filePath).toBe(path.join(dir, "新标题.mkv"));
    await access(path.join(dir, "新标题.mkv"));
    await access(file1)
      .then(() => {
        throw new Error("old file should be renamed");
      })
      .catch(() => undefined);

    // 删除连带删文件
    const del = await app.inject({
      method: "DELETE",
      url: `/api/v1/recordings/${rec2.id}`,
      headers: { host: "127.0.0.1:43120" },
    });
    expect(del.statusCode).toBe(204);
    await access(file2)
      .then(() => {
        throw new Error("deleted file should be gone");
      })
      .catch(() => undefined);
    expect(services.recordings.get(rec2.id)).toBeNull();

    // 文件已缺失时删除容错
    const rec3 = services.recordings.create({
      roomId: room.id,
      roomName: room.displayName,
      platform: "bilibili",
      streamSessionId: "s3",
      streamTitle: "缺文件",
      quality: "720p",
    });
    services.recordings.update(rec3.id, {
      state: "completed",
      filePath: path.join(dir, "missing.mkv"),
    });
    const delMissing = await app.inject({
      method: "DELETE",
      url: `/api/v1/recordings/${rec3.id}`,
      headers: { host: "127.0.0.1:43120" },
    });
    expect(delMissing.statusCode).toBe(204);
    expect(services.recordings.get(rec3.id)).toBeNull();

    const badRen = await app.inject({
      method: "PATCH",
      url: "/api/v1/recordings/rec_none",
      headers: { host: "127.0.0.1:43120" },
      payload: { streamTitle: "x" },
    });
    expect(badRen.statusCode).toBe(404);
    await app.close();
  });

  it("alerts carry structured roomId/errorCode for failure retry (#54)", async () => {
    const services = newServices();
    const { app } = buildApp(services);
    const room = services.rooms.create({
      platform: "bilibili",
      url: "https://live.bilibili.com/1",
      displayName: "r",
    });
    const err = new AppError("RECORDING_START_FAILED", "启动失败", {
      roomId: room.id,
    });
    const alert = services.alerts.create({
      level: "error",
      source: "recorder",
      message: err.message,
      occurredAt: services.clock.iso(),
      roomId: room.id,
      errorCode: err.code,
    });
    const alerts = await app.inject({
      method: "GET",
      url: "/api/v1/alerts?unresolvedOnly=1",
      headers: { host: "127.0.0.1:43120" },
    });
    const item = alerts
      .json()
      .alerts.find((a: { id: string }) => a.id === alert.id);
    expect(item.roomId).toBe(room.id);
    expect(item.errorCode).toBe("RECORDING_START_FAILED");
    expect(item.message).toBe("启动失败");
    await app.close();
  });

  it("serves recording file for playback (FLV, completed only, #58)", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "lr-play-"));
    const services = newServices();
    const { app } = buildApp(services);
    const room = services.rooms.create({
      platform: "bilibili",
      url: "https://live.bilibili.com/1",
      displayName: "p",
    });
    const { mkdir, writeFile } = await import("node:fs/promises");
    const file = path.join(dir, "rec.flv");
    await mkdir(dir, { recursive: true });
    const flvBytes = Buffer.concat([
      Buffer.from([0x46, 0x4c, 0x56, 0x01]),
      Buffer.alloc(100),
    ]);
    await writeFile(file, flvBytes);

    const rec = services.recordings.create({
      roomId: room.id,
      roomName: room.displayName,
      platform: "bilibili",
      streamSessionId: "s",
      streamTitle: "p",
    });
    services.recordings.update(rec.id, { state: "completed", filePath: file });

    // completed + 有文件 → 200 + FLV
    const ok = await app.inject({
      method: "GET",
      url: `/api/v1/recordings/${rec.id}/file`,
      headers: { host: "127.0.0.1:43120" },
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.headers["content-type"]).toContain("video/x-flv");
    const body = ok.rawPayload;
    expect(body[0]).toBe(0x46);
    expect(body[1]).toBe(0x4c);
    expect(body[2]).toBe(0x56);

    // recording 状态（未完成）→ 404
    const rec2 = services.recordings.create({
      roomId: room.id,
      roomName: room.displayName,
      platform: "bilibili",
      streamSessionId: "s2",
      streamTitle: "p2",
    });
    const noFile = await app.inject({
      method: "GET",
      url: `/api/v1/recordings/${rec2.id}/file`,
      headers: { host: "127.0.0.1:43120" },
    });
    expect(noFile.statusCode).toBe(404);

    // 不存在的记录 → 404
    const bad = await app.inject({
      method: "GET",
      url: "/api/v1/recordings/rec_none/file",
      headers: { host: "127.0.0.1:43120" },
    });
    expect(bad.statusCode).toBe(404);
    await app.close();
  });

  it("reports only missing recording rows when checking resume positions", async () => {
    const services = newServices();
    const { app } = buildApp(services);
    try {
      const room = services.rooms.create({
        platform: "bilibili", url: "https://live.bilibili.com/1", displayName: "resume",
      });
      const recording = services.recordings.create({
        roomId: room.id, roomName: room.displayName, platform: "bilibili",
        streamSessionId: null, streamTitle: "resume",
      });
      services.recordings.update(recording.id, { state: "completed", filePath: "/missing.flv" });
      const resp = await app.inject({
        method: "GET",
        url: `/api/v1/recordings/check-missing?id=${recording.id}&id=rec_none&id=rec_none`,
        headers: { host: "127.0.0.1:43120" },
      });
      expect(resp.statusCode).toBe(200);
      expect(resp.headers["cache-control"]).toBe("no-store");
      expect(resp.json()).toEqual({ missingIds: ["rec_none"] });
    } finally {
      await app.close();
    }
  });

  it("batch-delete recordings with partial success, CSV export, room stats (#67/#69/#70)", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "lr-v4-"));
    const services = newServices();
    const { app } = buildApp(services);
    const { mkdir, writeFile } = await import("node:fs/promises");
    await mkdir(dir, { recursive: true });
    const room = services.rooms.create({
      platform: "bilibili",
      url: "https://live.bilibili.com/1",
      displayName: "v4",
    });
    const f1 = path.join(dir, "a.flv");
    const f2 = path.join(dir, "b.flv");
    await writeFile(f1, Buffer.from([1, 2, 3]));
    await writeFile(f2, Buffer.from([4, 5, 6]));
    const r1 = services.recordings.create({
      roomId: room.id,
      roomName: room.displayName,
      platform: "bilibili",
      streamSessionId: "s1",
      streamTitle: "a",
      quality: "720p",
    });
    services.recordings.update(r1.id, {
      state: "completed",
      startedAt: "2026-08-28T10:00:00.000Z",
      endedAt: "2026-08-28T10:10:00.000Z",
      filePath: f1,
      integrity: "verified",
    });
    const r2 = services.recordings.create({
      roomId: room.id,
      roomName: room.displayName,
      platform: "bilibili",
      streamSessionId: "s2",
      streamTitle: "b",
    });
    services.recordings.update(r2.id, {
      state: "completed",
      startedAt: "2026-08-28T11:00:00.000Z",
      endedAt: "2026-08-28T11:05:00.000Z",
      filePath: f2,
    });

    // #67 batch-delete：删 1 个存在 + 1 个不存在
    const bd = await app.inject({
      method: "POST",
      url: "/api/v1/recordings/batch-delete",
      headers: { host: "127.0.0.1:43120" },
      payload: { ids: [r1.id, "rec_none"] },
    });
    expect(bd.statusCode).toBe(200);
    expect(bd.json().deleted).toEqual([r1.id]);
    expect(
      bd.json().failed.some((f: { id: string }) => f.id === "rec_none"),
    ).toBe(true);
    expect(services.recordings.get(r1.id)).toBeNull();

    // #69 CSV export
    const csv = await app.inject({
      method: "GET",
      url: `/api/v1/recordings/export?roomId=${room.id}`,
      headers: { host: "127.0.0.1:43120" },
    });
    expect(csv.statusCode).toBe(200);
    expect(csv.headers["content-type"]).toContain("text/csv");
    const body = csv.body;
    expect(body.startsWith("\uFEFF")).toBe(true); // UTF-8 BOM
    expect(body).toContain("totalRecordings,1");
    expect(body).toContain(r2.id); // 剩 r2

    // #70 room stats
    const stats = await app.inject({
      method: "GET",
      url: `/api/v1/rooms/${room.id}/stats?days=7`,
      headers: { host: "127.0.0.1:43120" },
    });
    expect(stats.statusCode).toBe(200);
    expect(stats.json().roomId).toBe(room.id);
    expect(stats.json().totalRecordings).toBe(1); // r2 剩 1 条
    expect(stats.json().successRate).toBe(100);
    expect(Array.isArray(stats.json().byDay)).toBe(true);
    const badStats = await app.inject({
      method: "GET",
      url: "/api/v1/rooms/room_none/stats",
      headers: { host: "127.0.0.1:43120" },
    });
    expect(badStats.statusCode).toBe(404);
    await app.close();
  });

  it("PATCH /rooms/:id sets/clears autoRecord (room-level override, #75)", async () => {
    const services = newServices();
    const { app } = buildApp(services);
    const created = await app.inject({
      method: "POST",
      url: "/api/v1/rooms",
      headers: { host: "127.0.0.1:43120" },
      payload: {
        platform: "bilibili",
        url: "https://live.bilibili.com/222",
        displayName: "ar",
      },
    });
    const roomId = created.json().room.id;
    expect(created.json().room.autoRecord).toBeNull();

    const set = await app.inject({
      method: "PATCH",
      url: `/api/v1/rooms/${roomId}`,
      headers: { host: "127.0.0.1:43120" },
      payload: { autoRecord: false },
    });
    expect(set.json().room.autoRecord).toBe(false);

    // 恢复继承全局
    const clear = await app.inject({
      method: "PATCH",
      url: `/api/v1/rooms/${roomId}`,
      headers: { host: "127.0.0.1:43120" },
      payload: { autoRecord: null },
    });
    expect(clear.json().room.autoRecord).toBeNull();

    const bad = await app.inject({
      method: "PATCH",
      url: `/api/v1/rooms/${roomId}`,
      headers: { host: "127.0.0.1:43120" },
      payload: { autoRecord: "yes" },
    });
    expect(bad.statusCode).toBe(422);
    await app.close();
  });

  it.each([
    { previous: false, globalAuto: true, live: true, active: false },
    { previous: null, globalAuto: false, live: true, active: false },
    { previous: false, globalAuto: true, live: false, active: false },
    { previous: null, globalAuto: false, live: false, active: false },
    { previous: false, globalAuto: false, live: false, active: true },
    { previous: null, globalAuto: false, live: false, active: true },
    { previous: true, globalAuto: true, live: true, active: false },
    { previous: null, globalAuto: true, live: true, active: false },
  ])(
    "enabling autoRecord handles $previous / global=$globalAuto / live=$live / active=$active",
    async ({ previous, globalAuto, live, active }) => {
      const dir = await mkdtemp(path.join(tmpdir(), "lr-auto-rec-"));
      const services = newServices();
      services.settings.save({
        ...DEFAULT_SETTINGS,
        recordingDirectory: dir,
        maxConcurrentRecordings: 2,
        quality: "original",
        recordingFormat: "source_flv",
        autoRecord: globalAuto,
        checkIntervalSec: { default: 60, bilibili: 60, douyin: 120 },
        retry: { maxAttempts: 3, delaysSeconds: [5, 15, 45] },
        diskGuard: { minFreeBytes: 0, minFreePercent: 0 },
        mail: {
          enabled: false,
          host: "",
          port: 465,
          secure: true,
          username: "",
          from: "",
          recipients: [],
        },
        dedupeWindowMinutes: 30,
      });

      const { app } = buildApp(services);
      const room = services.rooms.create({
        platform: "bilibili",
        url: "https://live.bilibili.com/223",
        displayName: "auto",
      });
      services.rooms.update(room.id, { autoRecord: previous });
      const adapter = services.adapterFor("bilibili") as FakePlatformAdapter;
      if (active) {
        await services.manager.maybeStartRecording(
          room,
          { streamSessionId: "existing" },
          { manual: true },
        );
      }
      const existingRecording = services.manager.activeRecordingFor(room.id);
      const existingState = services.rooms.get(room.id)!.monitorState;
      adapter.setScript([
        { status: live ? "live" : "offline", streamSessionId: "new-session" },
      ]);
      const check = vi.spyOn(adapter, "checkLiveStatus");
      try {
        const response = await app.inject({
          method: "PATCH",
          url: `/api/v1/rooms/${room.id}`,
          headers: { host: "127.0.0.1:43120" },
          payload: { autoRecord: true },
        });
        expect(response.statusCode).toBe(200);
        expect(response.json().room.autoRecord).toBe(true);
        const shouldCheck = !active && !(previous ?? globalAuto);
        expect(check).toHaveBeenCalledTimes(shouldCheck ? 1 : 0);
        expect(services.manager.isRoomActive(room.id)).toBe(
          active || (shouldCheck && live),
        );
        if (active) {
          expect(services.manager.activeRecordingFor(room.id)).toEqual(
            existingRecording,
          );
          expect(response.json().room.monitorState).toBe(existingState);
        } else if (shouldCheck) {
          expect(response.json().room.lastLiveStatus).toBe(
            live ? "live" : "offline",
          );
          expect(response.json().room.monitorState).toBe(
            live ? "recording" : "idle",
          );
        }
      } finally {
        check.mockRestore();
        await services.manager.stopRecording(room.id);
        await app.close();
      }
    },
  );

  it("POST /rooms/:id/start-recording forces manual recording when live (#79)", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "lr-rec-"));
    const services = newServices();
    services.settings.save({
      ...DEFAULT_SETTINGS,
      recordingDirectory: dir,
      maxConcurrentRecordings: 2,
      quality: "original",
      recordingFormat: "source_flv",
      autoRecord: false,
      checkIntervalSec: { default: 60, bilibili: 60, douyin: 120 },
      retry: { maxAttempts: 3, delaysSeconds: [5, 15, 45] },
      diskGuard: { minFreeBytes: 0, minFreePercent: 0 },
      mail: {
        enabled: false,
        host: "",
        port: 465,
        secure: true,
        username: "",
        from: "",
        recipients: [],
      },
      dedupeWindowMinutes: 30,
    });
    const { app } = buildApp(services);
    const room = services.rooms.create({
      platform: "bilibili",
      url: "https://live.bilibili.com/999",
      displayName: "rec",
    });
    const adapter = services.adapterFor("bilibili") as FakePlatformAdapter;
    adapter.setScript([{ status: "live", streamSessionId: "s1" }]);
    const check = vi.spyOn(adapter, "checkLiveStatus");

    // 未开播状态（lastLiveStatus=null）→ 端点实时检测到 live → 强制开录（即使全局 autoRecord=false）
    const ok = await app.inject({
      method: "POST",
      url: `/api/v1/rooms/${room.id}/start-recording`,
      headers: { host: "127.0.0.1:43120" },
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().ok).toBe(true);
    await new Promise((r) => setTimeout(r, 300));
    expect(services.manager.isRoomActive(room.id)).toBe(true);
    expect(services.rooms.get(room.id)!.lastLiveStatus).toBe("live");
    expect(check).toHaveBeenCalledTimes(1);

    // 已在录制 → 409
    const dup = await app.inject({
      method: "POST",
      url: `/api/v1/rooms/${room.id}/start-recording`,
      headers: { host: "127.0.0.1:43120" },
    });
    expect(dup.statusCode).toBe(409);

    await services.manager.stopRecording(room.id);
    await new Promise((r) => setTimeout(r, 200));

    // 房间不存在 → 404
    const badRoom = await app.inject({
      method: "POST",
      url: "/api/v1/rooms/room_none/start-recording",
      headers: { host: "127.0.0.1:43120" },
    });
    expect(badRoom.statusCode).toBe(404);
    await app.close();
    check.mockRestore();
  });

  it.each([false, true])("reuses a Douyin manual check only for the same authorization (switch=%s)", async (switchAccount) => {
    const services = newServices();
    const a = "sessionid=a; ttwid=visitor-a";
    const b = "sessionid=b; ttwid=visitor-b";
    await services.douyinAuthorization.save(a);
    services.settings.save({
      ...structuredClone(DEFAULT_SETTINGS),
      recordingDirectory: await mkdtemp(path.join(tmpdir(), "lr-douyin-rec-")),
      diskGuard: { minFreeBytes: 0, minFreePercent: 0 },
    });
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({
      status_code: 0,
      data: { data: [{ id_str: "123456789", status: 2, title: "测试", user: { nickname: "主播" },
        stream_url: { flv_pull_url: { FULL_HD1: "https://pull.example.com/live.flv" } } }] },
    }));
    const adapter = new DouyinAdapter(fetcher);
    const originalAdapterFor = services.adapterFor;
    services.adapterFor = platform => platform === "douyin" ? adapter : originalAdapterFor(platform);
    if (switchAccount) {
      const check = adapter.checkLiveStatus.bind(adapter);
      vi.spyOn(adapter, "checkLiveStatus").mockImplementationOnce(async (url, cookie) => {
        const result = await check(url, cookie);
        await services.douyinAuthorization.save(b);
        return result;
      });
    }
    const room = services.rooms.create({ platform: "douyin", url: "https://live.douyin.com/123456", displayName: "主播" });
    const { app } = buildApp(services);
    try {
      const response = await app.inject({
        method: "POST", url: `/api/v1/rooms/${room.id}/start-recording`,
        headers: { host: "127.0.0.1:43120" },
      });
      expect(response.statusCode).toBe(200);
      expect(fetcher.mock.calls.map(([, init]) => new Headers(init?.headers).get("Cookie")))
        .toEqual(switchAccount ? [a, b] : [a]);
    } finally {
      if (services.manager.isRoomActive(room.id)) await services.manager.stopRecording(room.id);
      await app.close();
    }
  });

  it("starts from a healthy preview without an extra platform liveness request", async () => {
    const services = newServices();
    const { app } = buildApp(services);
    const room = services.rooms.create({
      platform: "bilibili",
      url: "https://live.bilibili.com/998",
      displayName: "preview-ready",
    });
    const adapter = services.adapterFor("bilibili") as FakePlatformAdapter;
    const check = vi.spyOn(adapter, "checkLiveStatus");
    const ready = vi
      .spyOn(services.manager, "isPreviewReadyForRecording")
      .mockReturnValue(true);
    const start = vi
      .spyOn(services.manager, "maybeStartRecording")
      .mockResolvedValue(true);

    const response = await app.inject({
      method: "POST",
      url: `/api/v1/rooms/${room.id}/start-recording`,
      headers: { host: "127.0.0.1:43120" },
    });

    expect(response.statusCode).toBe(200);
    expect(check).not.toHaveBeenCalled();
    expect(start).toHaveBeenCalledOnce();
    start.mockRestore();
    ready.mockRestore();
    check.mockRestore();
    await app.close();
  });

  it("skips the redundant live re-check when the cached live status is within 10s", async () => {
    const services = newServices();
    const { app } = buildApp(services);
    const room = services.rooms.create({
      platform: "bilibili",
      url: "https://live.bilibili.com/997",
      displayName: "fresh-live",
    });
    services.rooms.setLiveStatus(room.id, "live");
    services.rooms.setState(room.id, "idle", {
      lastCheckedAt: services.clock.iso(),
    });
    const adapter = services.adapterFor("bilibili") as FakePlatformAdapter;
    const check = vi.spyOn(adapter, "checkLiveStatus");
    const start = vi
      .spyOn(services.manager, "maybeStartRecording")
      .mockResolvedValue(true);

    const response = await app.inject({
      method: "POST",
      url: `/api/v1/rooms/${room.id}/start-recording`,
      headers: { host: "127.0.0.1:43120" },
    });

    expect(response.statusCode).toBe(200);
    expect(check).not.toHaveBeenCalled();
    expect(start).toHaveBeenCalledOnce();
    start.mockRestore();
    check.mockRestore();
    await app.close();
  });

  it("re-checks liveness when the cached live status is older than 10s", async () => {
    const services = newServices();
    const { app } = buildApp(services);
    const room = services.rooms.create({
      platform: "bilibili",
      url: "https://live.bilibili.com/996",
      displayName: "stale-live",
    });
    services.rooms.setLiveStatus(room.id, "live");
    services.rooms.setState(room.id, "idle", {
      lastCheckedAt: new Date(services.clock.now() - 11_000).toISOString(),
    });
    const adapter = services.adapterFor("bilibili") as FakePlatformAdapter;
    adapter.setScript([{ status: "live", streamSessionId: "s-stale" }]);
    const check = vi.spyOn(adapter, "checkLiveStatus");
    const start = vi
      .spyOn(services.manager, "maybeStartRecording")
      .mockResolvedValue(true);

    const response = await app.inject({
      method: "POST",
      url: `/api/v1/rooms/${room.id}/start-recording`,
      headers: { host: "127.0.0.1:43120" },
    });

    expect(response.statusCode).toBe(200);
    expect(check).toHaveBeenCalledTimes(1);
    expect(start).toHaveBeenCalledOnce();
    start.mockRestore();
    check.mockRestore();
    await app.close();
  });

  it("rejects manual start when a stale live cache re-check reports offline", async () => {
    const services = newServices();
    const { app } = buildApp(services);
    const room = services.rooms.create({
      platform: "bilibili",
      url: "https://live.bilibili.com/995",
      displayName: "went-offline",
    });
    services.rooms.setLiveStatus(room.id, "live");
    services.rooms.setState(room.id, "idle", {
      lastCheckedAt: new Date(services.clock.now() - 11_000).toISOString(),
    });
    const adapter = services.adapterFor("bilibili") as FakePlatformAdapter;
    adapter.setScript([{ status: "offline" }]);
    const start = vi.spyOn(services.manager, "maybeStartRecording");

    const response = await app.inject({
      method: "POST",
      url: `/api/v1/rooms/${room.id}/start-recording`,
      headers: { host: "127.0.0.1:43120" },
    });

    expect(response.statusCode).toBe(409);
    expect(response.json().error.code).toBe("RECORDING_NOT_AVAILABLE");
    expect(start).not.toHaveBeenCalled();
    start.mockRestore();
    await app.close();
  });

  it("room avatarUrl: 新建默认 null、update 往返与清空、rooms 列表暴露（迁移 v38）", async () => {
    const services = newServices();
    const { app } = buildApp(services);
    const created = await app.inject({
      method: "POST",
      url: "/api/v1/rooms",
      headers: { host: "127.0.0.1:43120" },
      payload: { platform: "bilibili", url: "https://live.bilibili.com/99887766", displayName: "头像房" },
    });
    expect(created.statusCode).toBe(201);
    const id = created.json().room.id;
    expect(created.json().room.avatarUrl ?? null).toBeNull();

    services.rooms.update(id, { avatarUrl: "https://i0.hdslb.com/bfs/face/api.jpg" });
    let list = await app.inject({ method: "GET", url: "/api/v1/rooms", headers: { host: "127.0.0.1:43120" } });
    expect(list.json().rooms.find((r: { id: string }) => r.id === id).avatarUrl).toBe("https://i0.hdslb.com/bfs/face/api.jpg");

    services.rooms.update(id, { avatarUrl: null });
    list = await app.inject({ method: "GET", url: "/api/v1/rooms", headers: { host: "127.0.0.1:43120" } });
    expect(list.json().rooms.find((r: { id: string }) => r.id === id).avatarUrl).toBeNull();
    await app.close();
  });


  it("内部错误告警同文案去重：连续两次 500 只留一条告警", async () => {
    const services = newServices();
    const { app } = buildApp(services);
    const boom = () => {
      throw new Error("boom-internal");
    };
    vi.spyOn(services.settings, "load").mockImplementationOnce(boom as never).mockImplementationOnce(boom as never);
    const url = "/api/v1/settings";
    const first = await app.inject({ method: "GET", url, headers: { host: "127.0.0.1:43120" } });
    const second = await app.inject({ method: "GET", url, headers: { host: "127.0.0.1:43120" } });
    expect(first.statusCode).toBe(500);
    expect(second.statusCode).toBe(500);
    const same = services.alerts.list({ limit: 100 }).filter((a: { message: string }) => a.message.includes("boom-internal"));
    expect(same).toHaveLength(1);
    vi.restoreAllMocks();
    await app.close();
  });

  it("配置导入接受超 1MiB 备份（bodyLimit 单路由放宽；此前默认 1MiB 直接 413/500）", async () => {
    const services = newServices();
    const { app } = buildApp(services);
    const rooms = Array.from({ length: 12000 }, (_, i) => ({
      platform: i % 2 ? "bilibili" : "douyin",
      url: `https://live.bilibili.com/big${i}`,
      displayName: `备份房间编号${i}号测试数据用以撑大请求体`,
    }));
    const payload = JSON.stringify({ config: { rooms } });
    expect(payload.length).toBeGreaterThan(1024 * 1024);
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/config/import",
      headers: { host: "127.0.0.1:43120", "content-type": "application/json" },
      payload,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().importedRooms).toBe(12000);
    await app.close();
  });

  it("导出任务重启恢复：遗留 queued/running 置失败（服务重启中断，可重新导出）", async () => {
    const services = newServices();
    const job = services.exporter.exportRepo.create({ recordingIds: ["rec-x"] });
    services.exporter.exportRepo.update(job.id, { status: "running", progress: 40 });
    expect(services.exporter.recoverInterrupted()).toBe(1);
    const after = services.exporter.exportRepo.get(job.id)!;
    expect(after.status).toBe("failed");
    expect(after.error).toContain("服务重启中断");
    // 幂等：再次恢复无遗留
    expect(services.exporter.recoverInterrupted()).toBe(0);
  });

});
