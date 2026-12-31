import { afterEach, expect, it, vi } from "vitest";

afterEach(() => vi.unstubAllGlobals());

it("keeps only the newest preview events and reloads them in order", async () => {
  const storage = new Map<string, string>();
  vi.stubGlobal("window", { localStorage: {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
  } });
  const { recordPreviewDiagnostic } = await import("./previewDiagnostics");
  for (let generation = 1; generation <= 105; generation++) {
    recordPreviewDiagnostic(123, { stage: "seek-request", generation, target: 10 });
  }
  recordPreviewDiagnostic(123, { stage: "seek-first-frame", generation: 105, second: 10.25 });

  vi.resetModules();
  const { recentPreviewDiagnostics } = await import("./previewDiagnostics");
  const events = recentPreviewDiagnostics();
  expect(events).toHaveLength(100);
  expect(events[0]).toMatchObject({ stage: "seek-request", session: 123, generation: 7 });
  expect(events.slice(-2)).toMatchObject([
    { stage: "seek-request", session: 123, generation: 105, target: 10 },
    { stage: "seek-first-frame", session: 123, generation: 105, second: 10.25 },
  ]);
});
