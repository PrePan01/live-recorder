import { http } from "./client";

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

export interface StorageBatchItem {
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
}

export interface StorageBatch {
  id: string;
  status: string;
  createdAt: string;
  revision?: number;
  remainingMs: number;
  totalFiles: number;
  totalBytes: number;
  items: StorageBatchItem[];
  reason: string | null;
}

export interface StorageResult {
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

export interface StorageRoom {
  id: string;
  name: string;
  platform: string;
  limitBytes: number;
  occupiedBytes: number;
  overBytes: number;
  effectiveLimitBytes: number;
}

export interface StorageUncleanableFile {
  path: string;
  sizeBytes: number;
}

export interface StorageUncleanable {
  recordingId: string;
  roomId: string;
  roomName: string;
  title: string;
  sizeBytes: number;
  files: StorageUncleanableFile[];
}

export interface StorageProtected {
  availability?: "available" | "offline" | "unknown";
  recordingId: string;
  title: string;
  roomId: string;
  roomName: string;
  sizeBytes: number;
  paths: string[];
  createdAt: string;
}

export interface StoragePendingReview {
  recordingId: string;
  title: string;
  roomId: string;
  roomName: string;
  reason: string;
  paths: string[];
}

export interface StorageReviewResult {
  resolved: boolean;
  reason: string | null;
  canConfirmMissing?: boolean;
  snapshot: StorageSnapshot;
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
  rooms: StorageRoom[];
  protected: StorageProtected[];
  pendingReview: StoragePendingReview[];
  results: StorageResult[];
  batch: StorageBatch | null;
  preview?: StorageBatchItem[];
  uncleanable: StorageUncleanable[];
  blocked: Array<{ scope: string; overBytes: number; reason: string }>;
  lastReason: string | null;
}

export interface LimitConfirmation {
  status: "confirmation_required";
  /** Binds the confirmation to the exact candidate snapshot shown to the user. */
  confirmationId: string;
  candidateCount: number;
  candidateBytes: number;
  uncleanableCount?: number;
  candidates: Array<{
    recordingId: string;
    title: string;
    roomName: string;
    sizeBytes: number;
    hitScope: string;
  }>;
}

export type LimitResult =
  | { status: "saved"; snapshot: StorageSnapshot }
  | LimitConfirmation;

const route = "/settings/storage";

export async function fetchStorageSnapshot(): Promise<StorageSnapshot> {
  const { data } = await http.get<StorageSnapshot>(route, { timeout: 30_000 });
  return data;
}

export async function updateGlobalStorageLimit(
  limitBytes: number,
  confirm = false,
  confirmationId?: string,
): Promise<LimitResult> {
  const { data } = await http.put<LimitResult>(
    `${route}/limits/global`,
    { limitBytes, confirm, ...(confirmationId ? { confirmationId } : {}) },
    { timeout: 60_000 },
  );
  return data;
}

export async function updateRoomStorageLimit(
  roomId: string,
  limitBytes: number,
  confirm = false,
  confirmationId?: string,
): Promise<LimitResult> {
  const { data } = await http.put<LimitResult>(
    `${route}/rooms/${encodeURIComponent(roomId)}/limit`,
    { limitBytes, confirm, ...(confirmationId ? { confirmationId } : {}) },
    { timeout: 60_000 },
  );
  return data;
}

export async function checkStorageNow(): Promise<StorageSnapshot> {
  const { data } = await http.post<StorageSnapshot>(`${route}/check`, undefined, {
    timeout: 60_000,
  });
  return data;
}

export async function updateStorageCleanupEnabled(
  enabled: boolean,
): Promise<StorageSnapshot> {
  const { data } = await http.put<StorageSnapshot>(`${route}/enabled`, {
    enabled,
  });
  return data;
}

export async function pauseStorageCleanup(): Promise<StorageSnapshot> {
  const { data } = await http.post<StorageSnapshot>(`${route}/pause`);
  return data;
}

export async function resumeStorageCleanup(): Promise<StorageSnapshot> {
  const { data } = await http.post<StorageSnapshot>(`${route}/resume`);
  return data;
}

export async function restoreStorageProtection(
  recordingId: string,
): Promise<StorageSnapshot> {
  const { data } = await http.delete<StorageSnapshot>(
    `${route}/protected/${encodeURIComponent(recordingId)}`,
  );
  return data;
}

export async function reviewStorageRecording(
  recordingId: string,
  action?: "confirm-missing",
): Promise<StorageReviewResult> {
  const { data } = await http.post<StorageReviewResult>(
    `${route}/review/${encodeURIComponent(recordingId)}`,
    action ? { action } : undefined,
    { timeout: 60_000 },
  );
  return data;
}

export async function fetchTrashBatch(): Promise<StorageBatch | null> {
  const { data } = await http.get<{ batch: StorageBatch | null }>(
    `${route}/batch`,
  );
  return data.batch;
}

type BatchTick = StorageBatch | Pick<StorageBatch, "id" | "revision" | "status" | "remainingMs">;

export async function tickTrashBatch(
  batchId: string,
  revision?: number,
): Promise<BatchTick | null> {
  const { data } = await http.post<{ batch: BatchTick | null }>(
    `${route}/batch/${encodeURIComponent(batchId)}/tick`,
    undefined,
    { timeout: 30_000, params: { revision } },
  );
  return data.batch;
}

export async function pauseTrashCountdown(
  batchId: string,
): Promise<StorageBatch | null> {
  const { data } = await http.post<{ batch: StorageBatch | null }>(
    `${route}/batch/${encodeURIComponent(batchId)}/pause-countdown`,
    undefined,
    { timeout: 30_000 },
  );
  return data.batch;
}

export async function executeTrashBatchNow(
  batchId: string,
): Promise<StorageBatch | null> {
  const { data } = await http.post<{ batch: StorageBatch | null }>(
    `${route}/batch/${encodeURIComponent(batchId)}/execute`,
    undefined,
    { timeout: 30_000 },
  );
  return data.batch;
}

export async function removeBatchItem(
  batchId: string,
  recordingId: string,
): Promise<StorageBatch | null> {
  const { data } = await http.delete<{ batch: StorageBatch | null }>(
    `${route}/batch/${encodeURIComponent(batchId)}/items/${encodeURIComponent(recordingId)}`,
  );
  return data.batch;
}

export async function removePendingStorageCandidate(
  recordingId: string,
): Promise<StorageSnapshot> {
  const { data } = await http.delete<StorageSnapshot>(
    `${route}/pending/${encodeURIComponent(recordingId)}`,
  );
  return data;
}

export async function cancelTrashBatch(
  batchId: string,
): Promise<{ batch: StorageBatch | null; snapshot: StorageSnapshot }> {
  const { data } = await http.post<{
    batch: StorageBatch | null;
    snapshot: StorageSnapshot;
  }>(`${route}/batch/${encodeURIComponent(batchId)}/cancel`);
  return data;
}
