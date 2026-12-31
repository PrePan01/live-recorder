import { describe, expect, it } from "vitest";
import {
  boundedDiagnosticLog,
  createDiagnosticBundle,
  frontendDiagnosticSummary,
  performanceDiagnosticSummary,
  previewDiagnosticSummary,
  redactDiagnosticText,
  roomDiagnosticSnapshots,
} from "../../src/api/diagnostic-bundle.js";
import { buildServices } from "../../src/core/services.js";
import { FakeClock } from "../../src/core/clock.js";

describe("diagnostic bundle privacy boundary", () => {
  it("preserves version groups and labels legacy totals without attributing them to the export version", () => {
    const exported = frontendDiagnosticSummary([
      { source: "window.error", message: "failure", aggregationScope: "app-version", count: 2, firstSeenAt: 100, lastSeenAt: 200, context: { appVersion: "1.5.3", recentAction: "navigation:/monitor", instanceId: "private-instance" } },
      { source: "window.error", message: "failure", aggregationScope: "app-version", count: 1, context: { appVersion: "1.5.4" } },
      { source: "window.error", message: "failure", count: 4756, context: { appVersion: "1.2.2" } },
    ], []);
    expect(exported).toEqual([
      expect.objectContaining({ aggregationScope: "app-version", count: 2, firstSeenAt: 100, lastSeenAt: 200, context: expect.objectContaining({ appVersion: "1.5.3", recentAction: "navigation:/monitor" }) }),
      expect.objectContaining({ aggregationScope: "app-version", count: 1, context: expect.objectContaining({ appVersion: "1.5.4" }) }),
      expect.objectContaining({ aggregationScope: "legacy", count: 4756, context: expect.objectContaining({ appVersion: "1.2.2" }) }),
    ]);
    expect(JSON.stringify(exported)).not.toContain("private-instance");
  });

  it("exports only recognized aggregation markers and requires version context for a version group", () => {
    const exported = frontendDiagnosticSummary([
      { aggregationScope: "Cookie: secret", context: { appVersion: "1.5.3" } },
      { aggregationScope: "app-version" },
      { aggregationScope: "legacy", context: { appVersion: "1.5.3" } },
    ], []);
    expect(exported).toEqual([
      expect.objectContaining({ aggregationScope: "legacy" }),
      expect.objectContaining({ aggregationScope: "legacy" }),
      expect.objectContaining({ aggregationScope: "legacy" }),
    ]);
    expect(JSON.stringify(exported)).not.toContain("secret");
  });

  it("redacts secrets, URLs, email addresses, paths, and caller-supplied sensitive values", () => {
    const value = redactDiagnosticText(
      "Cookie: SESSDATA=secret Authorization: Bearer abc https://example.test/live?token=abc alice@example.test /Users/alice/Movies/custom-name",
      ["custom-name"],
    );
    expect(value).not.toContain("SESSDATA");
    expect(value).not.toContain("abc");
    expect(value).not.toContain("example.test");
    expect(value).not.toContain("alice@example.test");
    expect(value).not.toContain("/Users/alice");
    expect(value).not.toContain("custom-name");
  });

  it("retains app stack locations without origins, queries or external URLs", () => {
    const exported = JSON.stringify(frontendDiagnosticSummary([{
      source: 'window.unhandledrejection',
      componentStack: 'at PreviewModal (http://localhost:5173/src/components/PreviewModal.tsx:24:15)',
      stack: [
        'refresh@http://localhost:5173/src/stores/tasksStore.ts?t=123:102:7',
        'forceStoreRerender@http://127.0.0.1:5173/node_modules/.vite/deps/react-dom_client.js?v=abc:42:5',
        'at refresh (http://tauri.localhost/assets/index-Ab_12.js:9:10)',
        'refresh@tauri://localhost/assets/main-Test.js:11:12',
        'private@http://localhost:5173/src/privateValue.ts:1:2',
        'secret@https://example.test/private/name.js?token=abc:12:3',
        'bad@http://localhost:5173/Users/alice/private.js:1:2',
      ].join('\n'),
    }], ['privateValue']));
    expect(exported).toContain('app:/src/stores/tasksStore.ts:102:7');
    expect(exported).toContain('app:/node_modules/.vite/deps/react-dom_client.js:42:5');
    expect(exported).toContain('app:/assets/index-Ab_12.js:9:10');
    expect(exported).toContain('app:/assets/main-Test.js:11:12');
    expect(exported).toContain('app:/src/components/PreviewModal.tsx:24:15');
    for (const value of ['localhost', '127.0.0.1', '?t=', '?v=', 'example.test', 'alice', 'token=abc', 'privateValue']) {
      expect(exported).not.toContain(value);
    }
  });

  it("keeps the newest preview events and exports only their diagnostic fields", () => {
    const older = Array.from({ length: 100 }, (_, at) => ({ at, session: 15, stage: "drag-start", handle: "playhead" }));
    const output = previewDiagnosticSummary([...older,
      { at: 100, session: 15, appVersion: "1.7.4", stage: "pointer-up", second: 38.25, target: 38.25, roomId: "private" },
      { at: 101, session: 15, appVersion: "1.7.4", stage: "seek-first-frame", generation: 3, second: 38.3 },
      { at: 102, session: 15, stage: "private" },
    ]);
    expect(output).toHaveLength(99);
    expect(output[0]).toMatchObject({ at: 3 });
    expect(output.slice(-2)).toEqual([
      { at: 100, session: 15, appVersion: "1.7.4", stage: "pointer-up", second: 38.25, target: 38.25 },
      { at: 101, session: 15, appVersion: "1.7.4", stage: "seek-first-frame", generation: 3, second: 38.3 },
    ]);
  });

  it("keeps only public room identifiers and support-safe fields", () => {
    const services = buildServices({
      dbPath: ":memory:",
      clock: new FakeClock(),
    });
    services.rooms.create({
      platform: "bilibili",
      url: "https://live.bilibili.com/12345",
      displayName: "私密名称",
    });
    const rooms = roomDiagnosticSnapshots(services);
    expect(rooms).toEqual([
      expect.objectContaining({ platform: "bilibili", publicRoomId: "12345" }),
    ]);
    expect(JSON.stringify(rooms)).not.toContain("私密名称");
    expect(JSON.stringify(rooms)).not.toContain("live.bilibili.com");
  });

  it("caps logs at one MiB and retains their tail", () => {
    const oversized = Buffer.concat([
      Buffer.alloc(1_048_576, "a"),
      Buffer.from("TAIL"),
    ]);
    const result = boundedDiagnosticLog(oversized);
    expect(Buffer.byteLength(result)).toBeLessThanOrEqual(1_048_576);
    expect(result.endsWith("TAIL")).toBe(true);
  });

  it("exports startup timings without local room identifiers", () => {
    const exported = performanceDiagnosticSummary([
      {
        id: 1,
        kind: "preview_start",
        roomId: "room_private_123",
        platform: "bilibili",
        startedAt: "2026-09-21T00:00:00.000Z",
        elapsedMs: 345,
        outcome: "ok",
        stages: [{ name: "stream_url_ready", elapsedMs: 200 }],
        errorCode: null,
      },
    ]);
    expect(JSON.stringify(exported)).not.toContain("room_private_123");
    expect(exported).toEqual([
      expect.objectContaining({ elapsedMs: 345, platform: "bilibili" }),
    ]);
  });

  it("creates every fixed ZIP entry even when both backend logs are absent", async () => {
    const services = buildServices({
      dbPath: ":memory:",
      clock: new FakeClock(),
    });
    const archive = await createDiagnosticBundle(services, {
      stateDir: "/private/tmp/live-recorder-no-diagnostic-logs",
      frontendDiagnostics: [{ source: "test", message: "Cookie: secret" }],
      previewDiagnostics: [],
    });
    const directory = archive.toString("latin1");
    for (const entry of [
      "README.txt",
      "runtime.json",
      "rooms.json",
      "frontend-errors.json",
      "frontend-preview.json",
      "startup-performance.json",
      "backend.log",
      "backend.previous.log",
    ]) {
      expect(directory).toContain(entry);
    }
    expect(archive.subarray(0, 2).toString()).toBe("PK");
  });

  it("omits every room entry when room diagnostics are declined", async () => {
    const services = buildServices({
      dbPath: ":memory:",
      clock: new FakeClock(),
    });
    services.rooms.create({
      platform: "douyin",
      url: "https://live.douyin.com/12345",
      displayName: "不应导出",
    });
    const archive = await createDiagnosticBundle(services, {
      stateDir: "/private/tmp/live-recorder-no-diagnostic-logs",
      includeRooms: false,
    });
    const directory = archive.toString("latin1");
    expect(directory).not.toContain("rooms.json");
    expect(directory).toContain("README.txt");
  });
});
