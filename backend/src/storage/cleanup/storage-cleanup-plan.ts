import type { Services } from "../../core/services.js";
import {
  buildPathOwnerIndex,
  fileIdentityProblem,
  manifestStructureProblem,
  pendingFilesProblem,
  presentManifest,
  readSpoolEntries,
  recordingSafetyReason,
  type PathOwnerIndex,
  type RecordingSafetyContext,
} from "../recording-file-guard.js";
import type { StorageCleanupRepo } from "./storage-cleanup.repo.js";
import type {
  EvaluatedRecording,
  OccupancyState,
} from "./storage-occupancy.js";
import type {
  BatchItemRow,
  BlockedReason,
  CandidateFile,
  SelectedCandidate,
  StorageOccupancy,
  UncleanableRecordingView,
} from "./storage-cleanup-types.js";

export interface PlanOverrides {
  globalLimit?: number;
  roomLimits?: Map<string, number>;
}

export interface PlanResult {
  selected: SelectedCandidate[];
  uncleanable: UncleanableRecordingView[];
  reasons: BlockedReason[];
  occupancy: StorageOccupancy;
  globalLimit: number;
  roomLimits: Map<string, number>;
  totalHeld: number;
  state: OccupancyState;
}

function compareOldest(a: SelectedCandidate, b: SelectedCandidate) {
  const ta = a.recording.endedAt ?? "";
  const tb = b.recording.endedAt ?? "";
  return ta < tb
    ? -1
    : ta > tb
      ? 1
      : a.recording.id < b.recording.id
        ? -1
        : a.recording.id > b.recording.id
          ? 1
          : 0;
}

function sortFiles(files: CandidateFile[]): CandidateFile[] {
  return [...files].sort((a, b) =>
    a.role === b.role
      ? a.path.localeCompare(b.path)
      : a.role === "primary"
        ? -1
        : b.role === "primary"
          ? 1
          : 0,
  );
}

const ELIGIBLE_CHECK_CONCURRENCY = 16;

type RejectionKind = "legacy" | "busy";

interface RejectedRecording {
  recordingId: string;
  roomId: string;
  roomName: string;
  title: string;
  heldBytes: number;
  kind: RejectionKind;
  files: Array<{ path: string; sizeBytes: number }>;
}

interface CandidateEvaluation {
  candidate: SelectedCandidate | null;
  rejected: RejectedRecording | null;
}

function rejectedFiles(
  entry: EvaluatedRecording,
): Array<{ path: string; sizeBytes: number }> {
  const present = presentManifest(entry.manifest);
  if (present.length) {
    return present.map((file) => ({
      path: file.path,
      sizeBytes: Math.max(0, Number(file.size_bytes) || 0),
    }));
  }
  const filePath = entry.recording.filePath;
  return filePath
    ? [{ path: filePath, sizeBytes: Math.max(0, entry.heldBytes) }]
    : [];
}

function rejectCandidate(
  entry: EvaluatedRecording,
  kind: RejectionKind,
): CandidateEvaluation {
  return {
    candidate: null,
    rejected: {
      recordingId: entry.recording.id,
      roomId: entry.recording.roomId,
      roomName: entry.recording.roomName,
      title: entry.recording.streamTitle,
      heldBytes: entry.heldBytes,
      kind,
      files: rejectedFiles(entry),
    },
  };
}

function safetyRejectionKind(
  recording: EvaluatedRecording["recording"],
  reason: string,
): RejectionKind {
  if (reason === "录像尚未完成或仍在处理") {
    return ["pending", "recording", "reconnecting", "processing"].includes(
      recording.state,
    )
      ? "busy"
      : "legacy";
  }
  if (
    reason === "精彩时刻导出尚未结束" ||
    reason.includes("任务正在使用录像")
  )
    return "busy";
  return "legacy";
}

function manifestRejectionKind(problem: string): RejectionKind {
  return problem.includes("正在使用") || problem.includes("占用")
    ? "busy"
    : "legacy";
}

async function evaluateCandidate(
  services: Services,
  entry: EvaluatedRecording,
  safety: RecordingSafetyContext,
  spoolEntries: ReadonlySet<string> | undefined,
  pathOwners: PathOwnerIndex,
): Promise<CandidateEvaluation> {
  const { recording, heldBytes, manifest } = entry;
  if (heldBytes <= 0) return { candidate: null, rejected: null };
  const safetyProblem = recordingSafetyReason(recording, safety);
  if (safetyProblem)
    return rejectCandidate(entry, safetyRejectionKind(recording, safetyProblem));
  const manifestProblem = manifestStructureProblem(
    services,
    recording,
    manifest,
    pathOwners,
  );
  if (manifestProblem)
    return rejectCandidate(entry, manifestRejectionKind(manifestProblem));
  const present = presentManifest(manifest);
  if (!present.length) return rejectCandidate(entry, "legacy");
  // Pending spool/sidecar checks touch the filesystem for every candidate.
  const pending = await pendingFilesProblem(
    services,
    recording,
    [recording.filePath, ...present.map((file) => file.path)],
    spoolEntries,
  );
  if (pending) return rejectCandidate(entry, "busy");
  const files: CandidateFile[] = [];
  for (const file of present) {
    const evaluated = entry.files.get(file.path);
    if (!evaluated) return rejectCandidate(entry, "legacy");
    // Only positively verified files may enter a countdown; unknown identity
    // (replaced file, unreadable path, unknown volume) stays out of preview.
    if (evaluated.availability !== "available")
      return rejectCandidate(entry, "legacy");
    if (fileIdentityProblem(file, evaluated.info ?? null))
      return rejectCandidate(entry, "legacy");
    files.push({
      path: file.path,
      role: file.role,
      sizeBytes: file.size_bytes,
      fingerprint: file.fingerprint!,
      volumeRoot: file.volume_root,
      volumeId: file.volume_id,
      createdAt: evaluated.createdAt,
    });
  }
  if (!files.length) return rejectCandidate(entry, "legacy");
  const sorted = sortFiles(files);
  const total = sorted.reduce((sum, file) => sum + file.sizeBytes, 0);
  return {
    candidate: {
      recording,
      roomName: recording.roomName,
      hitScope: "global",
      sizeBytes: total,
      files: sorted,
    },
    rejected: null,
  };
}

/** Check candidates in bounded concurrent chunks while preserving oldest order. */
async function buildEligible(
  services: Services,
  state: OccupancyState,
  safety: RecordingSafetyContext,
): Promise<{ eligible: SelectedCandidate[]; rejected: RejectedRecording[] }> {
  const entries = [...state.recordings.values()];
  const eligible: SelectedCandidate[] = [];
  const rejected: RejectedRecording[] = [];
  // One listing replaces a per-file spool probe for the whole plan.
  const spoolEntries = await readSpoolEntries(
    services.recordingBufferDirectory,
  );
  const pathOwners = buildPathOwnerIndex(
    (function* () {
      for (const entry of entries) yield entry.recording;
    })(),
    (function* () {
      for (const entry of entries) yield* entry.manifest;
    })(),
  );
  for (
    let start = 0;
    start < entries.length;
    start += ELIGIBLE_CHECK_CONCURRENCY
  ) {
    const chunk = entries.slice(start, start + ELIGIBLE_CHECK_CONCURRENCY);
    const evaluated = await Promise.all(
      chunk.map((entry) =>
        evaluateCandidate(
          services,
          entry,
          safety,
          spoolEntries,
          pathOwners,
        ),
      ),
    );
    for (const result of evaluated) {
      if (result.candidate) eligible.push(result.candidate);
      else if (result.rejected) rejected.push(result.rejected);
    }
  }
  return { eligible, rejected };
}

export interface QuotaEntry<T> {
  id: string;
  roomId: string;
  sizeBytes: number;
  value: T;
}

export interface QuotaSelection<T> {
  selected: Array<{ entry: QuotaEntry<T>; scope: string }>;
  roomRemaining: Map<string, number>;
  roomOver: Array<{ roomId: string; overBytes: number; picked: number }>;
  globalRemaining: number;
  globalPicked: number;
  globalOverBytes: number;
}

/**
 * Single quota rule shared by preview planning and execution-time rechecking:
 * per-room limits are satisfied first in room order, then the global limit in
 * entry order. Entries must already be in priority order.
 */
export function selectQuotaEntries<T>(input: {
  entries: QuotaEntry<T>[];
  roomIds: string[];
  heldByRoom: Map<string, number>;
  globalHeld: number;
  roomLimit: (roomId: string) => number;
  globalLimit: number;
}): QuotaSelection<T> {
  const roomRemaining = new Map(input.heldByRoom);
  const roomEntries = new Map<string, QuotaEntry<T>[]>();
  for (const entry of input.entries) {
    const list = roomEntries.get(entry.roomId) ?? [];
    list.push(entry);
    roomEntries.set(entry.roomId, list);
  }
  const selected: Array<{ entry: QuotaEntry<T>; scope: string }> = [];
  const selectedIds = new Set<string>();
  const roomOver: Array<{ roomId: string; overBytes: number; picked: number }> =
    [];
  for (const roomId of input.roomIds) {
    const limit = input.roomLimit(roomId);
    if (limit <= 0) continue;
    let occupied = roomRemaining.get(roomId) ?? 0;
    if (occupied <= limit) continue;
    let picked = 0;
    for (const entry of roomEntries.get(roomId) ?? []) {
      if (occupied <= limit) break;
      if (selectedIds.has(entry.id) || entry.sizeBytes <= 0) continue;
      selected.push({ entry, scope: "room:" + roomId });
      selectedIds.add(entry.id);
      occupied -= entry.sizeBytes;
      picked += 1;
    }
    roomRemaining.set(roomId, occupied);
    if (occupied > limit) {
      roomOver.push({ roomId, overBytes: occupied - limit, picked });
    }
  }
  const roomSelectedBytes = selected.reduce(
    (sum, item) => sum + item.entry.sizeBytes,
    0,
  );
  let globalRemaining = input.globalHeld - roomSelectedBytes;
  let globalPicked = 0;
  if (input.globalLimit > 0 && globalRemaining > input.globalLimit) {
    for (const entry of input.entries) {
      if (globalRemaining <= input.globalLimit) break;
      if (selectedIds.has(entry.id) || entry.sizeBytes <= 0) continue;
      selected.push({ entry, scope: "global" });
      selectedIds.add(entry.id);
      globalRemaining -= entry.sizeBytes;
      globalPicked += 1;
    }
  }
  const globalOverBytes =
    input.globalLimit > 0 && globalRemaining > input.globalLimit
      ? globalRemaining - input.globalLimit
      : 0;
  return {
    selected,
    roomRemaining,
    roomOver,
    globalRemaining,
    globalPicked,
    globalOverBytes,
  };
}

const LEGACY_BLOCKED_REASON = "部分旧录像无法自动清理";
const PROTECTED_BLOCKED_REASON = "部分旧录像已加入保护";
const BUSY_BLOCKED_REASON = "有录像正在录制或处理，暂时无法自动清理";

function blockedReasonText(
  rejected: RejectedRecording[],
  roomId: string | null,
  protectedIds: ReadonlySet<string>,
): string {
  const scoped = rejected.filter(
    (item) => item.heldBytes > 0 && (roomId === null || item.roomId === roomId),
  );
  const legacy = scoped.filter((item) => item.kind === "legacy");
  const reasons: string[] = [];
  if (legacy.some((item) => protectedIds.has(item.recordingId)))
    reasons.push(PROTECTED_BLOCKED_REASON);
  if (legacy.some((item) => !protectedIds.has(item.recordingId)))
    reasons.push(LEGACY_BLOCKED_REASON);
  const busy = scoped.some((item) => item.kind === "busy");
  if (!reasons.length) return BUSY_BLOCKED_REASON;
  if (busy) reasons.push("部分录像正在录制或处理");
  return reasons.join("，");
}

export async function planStorageSelection(
  services: Services,
  repo: StorageCleanupRepo,
  state: OccupancyState,
  safety: RecordingSafetyContext,
  overrides?: PlanOverrides,
): Promise<PlanResult> {
  const { eligible, rejected } = await buildEligible(services, state, safety);
  const globalLimit = overrides?.globalLimit ?? repo.limit("global");
  const roomLimits = new Map<string, number>();
  const roomRows = repo.roomIdsAndNames();
  const knownRoomIds = new Set(roomRows.map((room) => room.id));
  for (const { recording } of state.recordings.values())
    knownRoomIds.add(recording.roomId);
  const roomIds = [...knownRoomIds].sort();
  for (const roomId of roomIds) {
    roomLimits.set(
      roomId,
      overrides?.roomLimits?.get(roomId) ?? repo.limit("room:" + roomId),
    );
  }
  const entries = eligible
    .map((candidate) => ({
      id: candidate.recording.id,
      roomId: candidate.recording.roomId,
      sizeBytes: candidate.sizeBytes,
      value: candidate,
    }))
    .sort((a, b) => compareOldest(a.value, b.value));
  const outcome = selectQuotaEntries({
    entries,
    roomIds,
    heldByRoom: state.heldByRoom,
    globalHeld: state.occupancy.heldBytes,
    roomLimit: (roomId) => roomLimits.get(roomId) ?? 0,
    globalLimit,
  });
  const selected: SelectedCandidate[] = outcome.selected.map(
    ({ entry, scope }) => ({
      ...entry.value,
      hitScope: scope,
    }),
  );
  const uncleanable: UncleanableRecordingView[] = rejected
    .filter((item) => item.kind === "legacy" && item.heldBytes > 0)
    .map((item) => ({
      recordingId: item.recordingId,
      roomId: item.roomId,
      roomName: item.roomName,
      title: item.title,
      sizeBytes: item.heldBytes,
      files: item.files,
    }));
  const reasons: BlockedReason[] = outcome.roomOver.map((over) => ({
    scope: "room:" + over.roomId,
    overBytes: over.overBytes,
    reason: blockedReasonText(rejected, over.roomId, safety.protectedIds),
  }));
  if (outcome.globalOverBytes > 0) {
    reasons.push({
      scope: "global",
      overBytes: outcome.globalOverBytes,
      reason: blockedReasonText(rejected, null, safety.protectedIds),
    });
  }
  return {
    selected,
    uncleanable,
    reasons,
    occupancy: state.occupancy,
    globalLimit,
    roomLimits,
    totalHeld: state.occupancy.heldBytes,
    state,
  };
}

export interface BatchNeededInput {
  items: BatchItemRow[];
  globalHeld: number;
  heldByRoom: Map<string, number>;
  heldByRecording: Map<string, number>;
  globalLimit: number;
  roomLimit: (roomId: string) => number;
  /** Live recording finish time used to restore oldest-first priority. */
  endedAt?: (recordingId: string) => string | null | undefined;
}

function compareBatchPriority(
  a: BatchItemRow,
  b: BatchItemRow,
  endedAt?: (recordingId: string) => string | null | undefined,
): number {
  const ta = endedAt?.(a.recording_id) ?? "";
  const tb = endedAt?.(b.recording_id) ?? "";
  return ta < tb
    ? -1
    : ta > tb
      ? 1
      : a.recording_id < b.recording_id
        ? -1
        : a.recording_id > b.recording_id
          ? 1
          : 0;
}

/** Stable room priority order derived from the preview batch order. */
export function batchRoomOrder(items: BatchItemRow[]): string[] {
  const roomIds: string[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    if (seen.has(item.room_id)) continue;
    seen.add(item.room_id);
    roomIds.push(item.room_id);
  }
  return roomIds;
}

/** Oldest-first execution priority; sort once and reuse across moves. */
export function sortBatchPriority(
  items: BatchItemRow[],
  endedAt?: (recordingId: string) => string | null | undefined,
): BatchItemRow[] {
  return [...items].sort((a, b) => compareBatchPriority(a, b, endedAt));
}

/**
 * Return previewed items still required by current limits, in the exact order
 * they must be executed (room overage order then oldest-first global order).
 */
export function selectNeededBatchOrder(input: BatchNeededInput): string[] {
  const roomIds = batchRoomOrder(input.items);
  const limits = new Map<string, number>();
  for (const roomId of roomIds) limits.set(roomId, input.roomLimit(roomId));
  // Batch items are stored in preview selection order (room overage first).
  // Execution must not inherit that order once a room is back within limit:
  // re-sort the same previewed items by the original recording endedAt so
  // global cleanup always prefers the oldest recording, while still never
  // touching a recording outside the preview batch.
  const sorted = sortBatchPriority(input.items, input.endedAt);
  const outcome = selectQuotaEntries({
    entries: sorted.map((item) => ({
      id: item.recording_id,
      roomId: item.room_id,
      sizeBytes: input.heldByRecording.get(item.recording_id) ?? 0,
      value: item,
    })),
    roomIds,
    heldByRoom: input.heldByRoom,
    globalHeld: input.globalHeld,
    roomLimit: (roomId) => limits.get(roomId) ?? 0,
    globalLimit: input.globalLimit,
  });
  return outcome.selected.map(({ entry }) => entry.id);
}

export interface FirstNeededBatchInput {
  /** Batch items already sorted by execution priority (oldest endedAt first). */
  items: BatchItemRow[] | Map<string, BatchItemRow>;
  roomIds?: string[];
  /** Optional per-room priority queues maintained incrementally by the executor. */
  roomQueues?: ReadonlyMap<string, BatchItemRow[] | Map<string, BatchItemRow>>;
  globalHeld: number;
  heldByRoom: Map<string, number>;
  heldByRecording: Map<string, number>;
  globalLimit: number;
  roomLimit: (roomId: string) => number;
}

/**
 * Return only the first item selectNeededBatchOrder would select, without
 * copying/sorting the candidate list or rebuilding lookup maps. Used between
 * moves so execution priority remains oldest-first without per-move O(n log n)
 * work.
 */
export function firstNeededBatchId(
  input: FirstNeededBatchInput,
): string | null {
  const items = input.items;
  const roomIds = input.roomIds ?? batchRoomOrder([...items.values()]);
  for (const roomId of roomIds) {
    const limit = input.roomLimit(roomId);
    if (limit <= 0) continue;
    if ((input.heldByRoom.get(roomId) ?? 0) <= limit) continue;
    const queue = input.roomQueues?.get(roomId);
    if (queue) {
      for (const item of queue.values()) {
        if ((input.heldByRecording.get(item.recording_id) ?? 0) <= 0) continue;
        return item.recording_id;
      }
    } else {
      for (const item of items.values()) {
        if (item.room_id !== roomId) continue;
        if ((input.heldByRecording.get(item.recording_id) ?? 0) <= 0) continue;
        return item.recording_id;
      }
    }
  }
  if (input.globalLimit > 0 && input.globalHeld > input.globalLimit) {
    for (const item of items.values()) {
      if ((input.heldByRecording.get(item.recording_id) ?? 0) <= 0) continue;
      return item.recording_id;
    }
  }
  return null;
}

/** Backwards-compatible set form for callers that only need membership. */
export function selectNeededBatchIds(input: BatchNeededInput): Set<string> {
  return new Set(selectNeededBatchOrder(input));
}
