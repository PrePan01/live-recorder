import { LOCAL_STORAGE_KEYS } from "../../constant/storageKeys";
import { readPref, writePref } from "../prefStorage";

const positionPrefix = `${LOCAL_STORAGE_KEYS.recordingResumePosition}:`;
const storageKey = (recordingId: string) => `${positionPrefix}${recordingId}`;

const removalListeners = new Set<(recordingId?: string) => void>();

export function listRecordingResumeIds(): string[] {
  try {
    const { localStorage } = window;
    const ids: string[] = [];
    for (let index = 0; index < localStorage.length; index++) {
      const key = localStorage.key(index);
      if (key?.startsWith(positionPrefix) && key.length > positionPrefix.length)
        ids.push(key.slice(positionPrefix.length));
    }
    return ids;
  } catch {
    return [];
  }
}

export function readRecordingResumePosition(recordingId: string): number {
  const second = readPref<unknown>(storageKey(recordingId), 0);
  return typeof second === "number" && Number.isFinite(second) && second >= 0
    ? second
    : 0;
}

export function saveRecordingResumePosition(recordingId: string, second: number): void {
  if (Number.isFinite(second) && second >= 0) writePref(storageKey(recordingId), second);
}

function removeLocalKey(key: string): void {
  try {
    window.localStorage.removeItem(key);
  } catch {
    // Deletion still succeeds when local storage is unavailable.
  }
}

export function removeRecordingResumePosition(recordingId: string): void {
  removeLocalKey(storageKey(recordingId));
  for (const listener of removalListeners) listener(recordingId);
}

export function clearRecordingResumePositions(): void {
  for (const id of listRecordingResumeIds()) removeLocalKey(storageKey(id));
  removeLocalKey(LOCAL_STORAGE_KEYS.recordingResumeCheckedAt);
  for (const listener of removalListeners) listener();
}

export function onRecordingResumePositionRemoved(
  listener: (recordingId?: string) => void,
): () => void {
  removalListeners.add(listener);
  return () => { removalListeners.delete(listener); };
}
