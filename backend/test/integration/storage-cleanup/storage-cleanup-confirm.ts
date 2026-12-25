import type { StorageCleanup } from "../../../src/storage/cleanup/storage-cleanup.js";

/**
 * Confirming a limit now requires the token of the preview the user saw. Tests
 * that used to pass `confirm=true` directly go through the same two-step flow
 * the UI uses, so there is no token-free path anywhere.
 */
export async function confirmGlobalLimit(cleanup: StorageCleanup, value: number) {
  const preview = await cleanup.updateGlobalLimit(value, false);
  if (preview.status !== "confirmation_required") return preview;
  return cleanup.updateGlobalLimit(value, true, preview.confirmationId);
}

export async function confirmRoomLimit(
  cleanup: StorageCleanup,
  roomId: string,
  value: number,
) {
  const preview = await cleanup.updateRoomLimit(roomId, value, false);
  if (preview.status !== "confirmation_required") return preview;
  return cleanup.updateRoomLimit(roomId, value, true, preview.confirmationId);
}
