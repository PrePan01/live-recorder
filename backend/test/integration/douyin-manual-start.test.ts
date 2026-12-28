import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { buildApp } from "../../src/api/server.js";
import { DEFAULT_SETTINGS } from "../../src/config/defaults.js";
import { buildServices } from "../../src/core/services.js";
import { DouyinAdapter } from "../../src/platform/douyin/adapter.js";
import { buildMinimalFlv } from "../../src/platform/fake-adapter.js";
import { StreamRecordingEngine } from "../../src/recorder/stream-recorder.js";

const url = "https://live.douyin.com/123456";
const cookie = "sessionid=example";
const source = (id: number, expired = false) => Response.json({ status_code: 0, data: { data: [{
  id_str: String(id), status: 2, title: "live-" + id, user: { nickname: "host" },
  stream_url: { flv_pull_url: { FULL_HD1: "https://pull.example.com/" + id + ".flv" +
    (expired ? "?expire=1000000000" : "?sign=a%2Bb") } },
}] } });

it.each(["hit", "retry-disabled", "expired", "403", "empty", "invalid", "stall", "offline", "429", "account-change", "shutdown"] as const)(
  "manual Douyin start with a recent observation: %s", async scenario => {
    const directory = await mkdtemp(join(tmpdir(), "lr-douyin-start-"));
    const services = buildServices({ dbPath: ":memory:" });
    await services.douyinAuthorization.save(cookie);
    services.settings.save({ ...structuredClone(DEFAULT_SETTINGS), recordingDirectory: directory,
      retry: { ...DEFAULT_SETTINGS.retry, maxAttempts: scenario === "retry-disabled" ? 0 : DEFAULT_SETTINGS.retry.maxAttempts },
      diskGuard: { minFreeBytes: 0, minFreePercent: 0 } });
    const room = services.rooms.create({ platform: "douyin", url, displayName: "host" });
    let lookups = 0, cancelled = 0;
    const adapter = new DouyinAdapter(async () => {
      if (++lookups === 1) return source(1, scenario === "expired");
      if (scenario === "offline") return Response.json({ status_code: 0, data: { data: [] } });
      return source(2);
    });
    services.adapterFor = () => adapter;
    const pulls: string[] = [];
    const media: typeof fetch = async (input, init) => {
      pulls.push(String(input));
      const old = String(input).includes("1.flv");
      if (old) {
        if (scenario === "403" || scenario === "offline") return new Response(null, { status: 403 });
        if (scenario === "429") return new Response(null, { status: 429 });
        if (scenario === "empty") return new Response("");
        if (scenario === "invalid") return new Response("<html>Access denied</html>");
        if (scenario === "account-change") await services.douyinAuthorization.save("sessionid=b");
      }
      return new Response(new ReadableStream({
        start(controller) {
          init?.signal?.addEventListener("abort", () => {
            cancelled++;
            controller.close();
          }, { once: true });
          if (!old || (scenario !== "stall" && scenario !== "shutdown")) controller.enqueue(buildMinimalFlv());
        },
      }));
    };
    services.engineFor = () => new StreamRecordingEngine(media, scenario === "stall" ? 150 : 5000);
    await adapter.checkLiveStatus(url, cookie);
    services.rooms.setLiveStatus(room.id, "live");
    services.rooms.setState(room.id, "idle", { lastCheckedAt: new Date(Date.now() - 30_000).toISOString() });
    const { app } = buildApp(services);
    const start = () => app.inject({ method: "POST", url: "/api/v1/rooms/" + room.id + "/start-recording",
      headers: { host: "127.0.0.1:43120" } });
    try {
      const request = start().then(result => result);
      if (scenario === "shutdown") {
        await vi.waitFor(() => expect(pulls.length).toBe(1));
        await services.manager.shutdown();
      }
      const response = await request;
      const hit = scenario === "hit" || scenario === "retry-disabled";
      expect(lookups).toBe(hit || ["account-change", "429", "shutdown"].includes(scenario) ? 1 : 2);
      if (["offline", "429", "account-change", "shutdown"].includes(scenario)) {
        expect(response.statusCode).toBeGreaterThanOrEqual(400);
        expect(services.recordings.list().total).toBe(0);
        expect(pulls).toHaveLength(1);
        if (scenario === "account-change" || scenario === "shutdown") expect(cancelled).toBe(1);
        return;
      }
      expect(response.statusCode).toBe(200);
      await vi.waitFor(() => expect(services.manager.performance.recent()[0]?.outcome).toBe("ok"));
      const id = hit ? "1" : "2";
      expect(services.recordings.list().items).toMatchObject([{ streamSessionId: id, streamTitle: "live-" + id }]);
      expect(pulls).toHaveLength(hit || scenario === "expired" ? 1 : 2);
      expect(pulls.at(-1)).toBe("https://pull.example.com/" + id + ".flv?sign=a%2Bb");
      await services.manager.stopRecording(room.id);
      expect(cancelled).toBe(scenario === "stall" ? 2 : 1);
    } finally {
      if (services.manager.isRoomActive(room.id)) await services.manager.stopRecording(room.id);
      await app.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
);

it("runs the manual check ahead of queued background checks without interrupting the current lookup", async () => {
  const order: string[] = [];
  let release!: () => void;
  const adapter = new DouyinAdapter(async input => {
    order.push(new URL(String(input)).searchParams.get("web_rid")!);
    if (order.length === 1) await new Promise<void>(resolve => { release = resolve; });
    return source(1);
  });
  const calls = [adapter.checkLiveStatus(url, cookie), adapter.checkLiveStatus(url + "1", cookie),
    adapter.checkLiveStatusForStartup(url + "2", cookie)];
  expect(order).toEqual(["123456"]);
  release();
  await Promise.all(calls);
  expect(order).toEqual(["123456", "1234562", "1234561"]);
});
