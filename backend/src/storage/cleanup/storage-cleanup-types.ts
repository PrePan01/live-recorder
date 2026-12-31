export const TRASH_BATCH_COUNTDOWN_MS = 60_000;
/** A confirmation token is only usable while the preview it binds is fresh. */
export const CONFIRMATION_TTL_MS = 10 * 60_000;
export const VISIBILITY_LEASE_MS = 3_000;
export const MAX_RECENT_RESULTS = 100;

export interface StorageOccupancy {
  heldBytes: number;
  completedBytes: number;
  recordingBytes: number;
  unavailableBytes: number;
  unmanagedBytes: number;
  unmanagedFiles: number;
  pendingTrashBytes: number;
  files: number;
}

export interface StorageFileView {
  path: string;
  role: string;
  sizeBytes: number;
  createdAt: string | null;
}

export interface BatchItemView {
  recordingId: string;
  roomId: string;
  roomName: string;
  title: string;
  hitScope: string;
  sizeBytes: number;
  primaryPath: string;
  fileCreatedAt: string | null;
  startedAt: string;
  files: StorageFileView[];
  status?: string;
}

export interface BatchView {
  id: string;
  status: string;
  createdAt: string;
  revision?: number;
  remainingMs: number;
  totalFiles: number;
  totalBytes: number;
  items: BatchItemView[];
  reason: string | null;
}

export interface StorageResultView {
  id: string;
  recordingId: string | null;
  roomId: string | null;
  recordingTitle: string | null;
  roomName: string | null;
  fileNames: string[];
  status: "trashed" | "partial" | "not_moved";
  movedFiles: number;
  totalFiles: number;
  movedBytes: number;
  reason: string | null;
  createdAt: string;
}

export interface ManifestRow {
  recording_id: string;
  path: string;
  role: string;
  fingerprint: string | null;
  size_bytes: number;
  volume_root: string;
  volume_id: string | null;
  state: string;
  moved_at: string | null;
}

export interface BatchPreviewFile {
  path: string;
  role: string;
  sizeBytes: number;
  fingerprint: string;
  createdAt: string | null;
  volumeRoot?: string;
  volumeId?: string | null;
}

export interface CandidateFile extends StorageFileView {
  fingerprint: string;
  volumeRoot: string;
  volumeId: string | null;
}

export interface SelectedCandidate {
  recording: import("../../types/index.js").Recording;
  roomName: string;
  hitScope: string;
  sizeBytes: number;
  files: CandidateFile[];
}

export interface BatchRow {
  id: string;
  created_at: string;
  revision: number;
  remaining_ms: number;
  last_seen_at: number | null;
  status: string;
  reason: string | null;
  updated_at: string;
  /** NULL for legacy rows that were never bound to a policy version. */
  policy_version?: number | null;
}

export interface BatchItemRow {
  batch_id: string;
  recording_id: string;
  position: number;
  room_id: string;
  room_name: string;
  title: string;
  started_at: string;
  primary_path: string;
  primary_created_at: string | null;
  hit_scope: string;
  size_bytes: number;
  files: string;
}

export interface ResultInput {
  batchId: string | null;
  recordingId: string | null;
  roomId: string | null;
  recordingTitle: string | null;
  roomName: string | null;
  fileNames: string[];
  status: "trashed" | "partial" | "not_moved";
  movedFiles: number;
  totalFiles: number;
  movedBytes: number;
  reason: string | null;
}

export type BlockedReason = { scope: string; overBytes: number; reason: string };

export interface UncleanableRecordingView {
  recordingId: string;
  roomId: string;
  roomName: string;
  title: string;
  sizeBytes: number;
  files: Array<{ path: string; sizeBytes: number }>;
}

export type LimitChangeResult =
  | { status: "saved"; snapshot: StorageSnapshot }
  | {
      status: "confirmation_required";
      /** Binds the confirmation to the exact candidate snapshot shown to the user. */
      confirmationId: string;
      candidateCount: number;
      candidateBytes: number;
      uncleanableCount: number;
      candidates: Array<{
        recordingId: string;
        title: string;
        roomName: string;
        sizeBytes: number;
        hitScope: string;
      }>;
    };

export interface StoragePendingReviewView {
  recordingId: string;
  title: string;
  roomId: string;
  roomName: string;
  reason: string;
  paths: string[];
}

export interface StorageSnapshot {
  enabled: boolean;
  paused: boolean;
  pausedReason: string | null;
  native: { available: boolean; reason?: string };
  occupancy: StorageOccupancy;
  global: {
    limitBytes: number;
    occupiedBytes: number;
    overBytes: number;
    effectiveLimitBytes: number;
  };
  rooms: Array<{
    id: string;
    name: string;
    platform: string;
    limitBytes: number;
    occupiedBytes: number;
    overBytes: number;
    effectiveLimitBytes: number;
  }>;
  protected: Array<{
    availability: "available" | "offline" | "unknown";
    recordingId: string;
    title: string;
    roomId: string;
    roomName: string;
    sizeBytes: number;
    paths: string[];
    createdAt: string;
  }>;
  pendingReview: StoragePendingReviewView[];
  results: StorageResultView[];
  batch: BatchView | null;
  preview: BatchItemView[];
  uncleanable: UncleanableRecordingView[];
  blocked: BlockedReason[];
  lastReason: string | null;
}

export function parseJsonArray<T>(raw: string | null | undefined, fallback: T[] = []): T[] {
  if (!raw) return fallback;
  try {
    const value = JSON.parse(raw) as unknown;
    return Array.isArray(value) ? (value as T[]) : fallback;
  } catch {
    return fallback;
  }
}
