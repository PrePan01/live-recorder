import { it, expect, vi } from "vitest";
import { deleteRecording } from "./recordings";
import { removeWallRecording } from "./wallRecordings";
import { http } from "./client";
import {
  checkRecordingFiles,
  invalidateVolumes,
} from "./recordingAvailability";

vi.mock("./client", () => ({ http: { post: vi.fn(), delete: vi.fn() } }));

it.each([
  ["recordings", deleteRecording],
  ["wall-recordings", removeWallRecording],
] as const)(
  "never falls back to file deletion on an older %s backend",
  async (source, remove) => {
    vi.clearAllMocks();
    vi.mocked(http.post).mockRejectedValueOnce(new Error("404"));
    await expect(remove("old", true)).rejects.toThrow("404");
    expect(http.post).toHaveBeenCalledWith(
      "/" + source + "/old/remove-history",
    );
    expect(http.delete).not.toHaveBeenCalled();
  },
);

it("invalidates cached disks and passes the cancellation signal for visible recordings without deleting files", async () => {
  vi.clearAllMocks();
  const { signal } = new AbortController();
  await invalidateVolumes();
  expect(http.post).toHaveBeenCalledWith("/recordings/storage-changed");
  vi.mocked(http.post).mockResolvedValueOnce({ data: {} });
  await expect(
    checkRecordingFiles("recordings", { ids: ["visible"] }, signal),
  ).rejects.toThrow("无法读取录像状态");
  expect(http.post).toHaveBeenCalledWith(
    "/recordings/availability",
    { ids: ["visible"] },
    { signal },
  );
  expect(http.delete).not.toHaveBeenCalled();
});
