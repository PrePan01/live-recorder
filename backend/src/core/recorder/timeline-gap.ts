import type { TimelineGap } from "../../recorder/engine.js";
import type { Services } from "../services.js";
import type { ActiveSession } from "./types.js";

/** A clock jump is evidence, not an exact duration. The history contract
 * represents an unmeasured interruption with a gap row and zero duration. */
export function recordTimelineGap(services: Services, session: ActiveSession, at: number, gap: TimelineGap): void {
  const stamp = new Date(at).toISOString();
  try {
    services.recordings.insertGap({
      recordingId: session.recordingId, startedAt: stamp, endedAt: stamp,
      kind: gap.kind, missingMs: 0, evidence: JSON.stringify(gap),
    });
  } catch {
    // Diagnostics must never turn a successful write into a reconnect.
    console.warn(`[recording-timeline] id=${session.recordingId} evidence unavailable`);
  }
}
