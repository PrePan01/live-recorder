import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { checkMissingRecordings } from "../../api/recordings";
import { LOCAL_STORAGE_KEYS } from "../../constant/storageKeys";
import { readPref, writePref } from "../prefStorage";
import {
  clearRecordingResumePositions,
  listRecordingResumeIds,
  onRecordingResumePositionRemoved,
  readRecordingResumePosition,
  saveRecordingResumePosition,
} from "./recordingResumePosition";
import { reconcileRecordingResumePositions } from "./reconcileRecordingResumePositions";

vi.mock("../../api/recordings", () => ({ checkMissingRecordings: vi.fn() }));

beforeEach(() => {
  const storage = new Map<string, string>();
  vi.stubGlobal("window", { localStorage: {
    get length() { return storage.size; },
    key: (index: number) => [...storage.keys()][index] ?? null,
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  } });
  vi.resetAllMocks();
});

afterEach(() => { vi.unstubAllGlobals(); });

it("checks in bounded batches, removes confirmed IDs only, and skips a recent successful check", async () => {
  const ids = Array.from({ length: 101 }, (_, index) => `rec-${index}`);
  for (const id of ids) saveRecordingResumePosition(id, 42);
  vi.mocked(checkMissingRecordings)
    .mockResolvedValueOnce(["rec-0", "rec-100"])
    .mockResolvedValueOnce([]);
  const { signal } = new AbortController();

  await reconcileRecordingResumePositions(signal);
  expect(checkMissingRecordings).toHaveBeenNthCalledWith(1, ids.slice(0, 100), signal);
  expect(checkMissingRecordings).toHaveBeenNthCalledWith(2, ["rec-100"], signal);
  expect(listRecordingResumeIds()).toEqual(ids.slice(1));
  expect(readRecordingResumePosition("rec-100")).toBe(42);

  await reconcileRecordingResumePositions(signal);
  expect(checkMissingRecordings).toHaveBeenCalledTimes(2);
});

it("keeps progress and leaves the check due when the backend fails or the request is canceled", async () => {
  saveRecordingResumePosition("rec-1", 42);
  vi.mocked(checkMissingRecordings).mockRejectedValueOnce(new Error("offline"));
  await expect(reconcileRecordingResumePositions(new AbortController().signal)).rejects.toThrow("offline");

  const controller = new AbortController();
  vi.mocked(checkMissingRecordings).mockImplementationOnce(async () => {
    controller.abort();
    return ["rec-1"];
  });
  await reconcileRecordingResumePositions(controller.signal);
  expect(readRecordingResumePosition("rec-1")).toBe(42);
  expect(readPref(LOCAL_STORAGE_KEYS.recordingResumeCheckedAt, null)).toBeNull();
});

it("clears all resume entries and the check timestamp without touching other preferences", () => {
  saveRecordingResumePosition("rec-1", 42);
  saveRecordingResumePosition("rec-2", 12);
  writePref(LOCAL_STORAGE_KEYS.recordingResumeCheckedAt, Date.now());
  writePref(LOCAL_STORAGE_KEYS.recordingAudio, { volume: 0.5 });
  const onRemoval = vi.fn();
  const unsubscribe = onRecordingResumePositionRemoved(onRemoval);

  clearRecordingResumePositions();
  unsubscribe();
  expect(onRemoval).toHaveBeenCalledExactlyOnceWith();
  expect(listRecordingResumeIds()).toEqual([]);
  expect(readPref(LOCAL_STORAGE_KEYS.recordingResumeCheckedAt, null)).toBeNull();
  expect(readPref(LOCAL_STORAGE_KEYS.recordingAudio, null)).toEqual({ volume: 0.5 });
});
