import { checkMissingRecordings } from "../../api/recordings";
import { LOCAL_STORAGE_KEYS } from "../../constant/storageKeys";
import { readPref, writePref } from "../prefStorage";
import { listRecordingResumeIds, removeRecordingResumePosition } from "./recordingResumePosition";

const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
const CHECK_BATCH_SIZE = 100;

export async function reconcileRecordingResumePositions(signal: AbortSignal): Promise<void> {
  const lastCheck = readPref<unknown>(LOCAL_STORAGE_KEYS.recordingResumeCheckedAt, null);
  const now = Date.now();
  if (typeof lastCheck === "number" && lastCheck <= now && now - lastCheck < CHECK_INTERVAL_MS)
    return;

  const ids = listRecordingResumeIds();
  if (!ids.length) return;

  for (let offset = 0; offset < ids.length; offset += CHECK_BATCH_SIZE) {
    if (signal.aborted) return;
    const batch = ids.slice(offset, offset + CHECK_BATCH_SIZE);
    const missing = await checkMissingRecordings(batch, signal);
    if (signal.aborted) return;
    const requested = new Set(batch);
    for (const id of missing) {
      if (requested.has(id)) removeRecordingResumePosition(id);
    }
  }
  writePref(LOCAL_STORAGE_KEYS.recordingResumeCheckedAt, Date.now());
}
