import { LOCAL_STORAGE_KEYS } from "../../constant/storageKeys";
import { readPref, writePref } from "../prefStorage";

export type PreviewTimelineGesture = {
  stage: "drag-start" | "drag-move" | "pointer-up" | "pointer-cancel";
  handle: "playhead" | "start" | "end";
  second?: number;
  target?: number | "live";
};

type PreviewDiagnosticDetail =
  | PreviewTimelineGesture
  | { stage: "seek-request"; generation: number; target: number | "live" }
  | { stage: "seek-first-frame"; generation: number; second: number };

export type PreviewDiagnostic = PreviewDiagnosticDetail & {
  at: number;
  session: number;
  appVersion: string;
};

const MAX_EVENTS = 100;
const saved = readPref<unknown>(LOCAL_STORAGE_KEYS.previewDiagnostics, []);
const events: PreviewDiagnostic[] = Array.isArray(saved) ? saved.slice(-MAX_EVENTS) : [];

export function recordPreviewDiagnostic(session: number, detail: PreviewDiagnosticDetail) {
  events.push({
    ...detail,
    at: Date.now(),
    session,
    appVersion: typeof __APP_VERSION__ === "string" ? __APP_VERSION__ : "unknown",
  });
  if (events.length > MAX_EVENTS) events.shift();
  writePref(LOCAL_STORAGE_KEYS.previewDiagnostics, events);
}

export function recentPreviewDiagnostics(): readonly PreviewDiagnostic[] {
  return [...events];
}
