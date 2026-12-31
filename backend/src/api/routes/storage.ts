import type { FastifyInstance } from "fastify";
import type { Services } from "../../core/services.js";
import { AppError } from "../../types/error.js";

function parseLimit(body: unknown): {
  limitBytes: number;
  confirm: boolean;
  confirmationId?: string;
} {
  const input = (body ?? {}) as {
    limitBytes?: unknown;
    confirm?: unknown;
    confirmationId?: unknown;
  };
  if (typeof input.limitBytes !== "number" || !Number.isSafeInteger(input.limitBytes) || input.limitBytes < 0) {
    throw new AppError("CONFIG_INVALID", "存储上限必须是不小于 0 的整数（字节）。");
  }
  if (input.confirm !== undefined && typeof input.confirm !== "boolean") {
    throw new AppError("CONFIG_INVALID", "确认参数不正确。");
  }
  if (input.confirmationId !== undefined && typeof input.confirmationId !== "string") {
    throw new AppError("CONFIG_INVALID", "确认令牌参数不正确。");
  }
  return {
    limitBytes: input.limitBytes,
    confirm: input.confirm === true,
    ...(typeof input.confirmationId === "string"
      ? { confirmationId: input.confirmationId }
      : {}),
  };
}

function parseEnabled(body: unknown): boolean {
  const input = (body ?? {}) as { enabled?: unknown };
  if (typeof input.enabled !== "boolean") {
    throw new AppError("CONFIG_INVALID", "启用状态参数不正确。");
  }
  return input.enabled;
}

export function registerStorageRoutes(app: FastifyInstance, services: Services): void {
  const cleanup = services.storageCleanup;
  cleanup.start();
  app.addHook("onClose", async () => {
    cleanup.dispose();
  });

  app.get("/api/v1/settings/storage", () => cleanup.snapshot());

  app.put("/api/v1/settings/storage/limits/global", ({ body }) => {
    const { limitBytes, confirm, confirmationId } = parseLimit(body);
    // A confirmation is only trustworthy when it carries the token of the
    // candidate snapshot the user actually saw. Without it the change must be
    // previewed again instead of executing a freshly computed plan.
    return cleanup.updateGlobalLimit(
      limitBytes,
      confirm && confirmationId !== undefined,
      confirmationId,
    );
  });

  app.put<{ Params: { roomId: string }; Body: unknown }>(
    "/api/v1/settings/storage/rooms/:roomId/limit",
    ({ params, body }) => {
      const { limitBytes, confirm, confirmationId } = parseLimit(body);
      return cleanup.updateRoomLimit(
        params.roomId,
        limitBytes,
        confirm && confirmationId !== undefined,
        confirmationId,
      );
    },
  );

  app.put("/api/v1/settings/storage/enabled", ({ body }) =>
    cleanup.setEnabled(parseEnabled(body)),
  );

  app.post("/api/v1/settings/storage/check", () => cleanup.manualCheck());

  app.post("/api/v1/settings/storage/pause", () => cleanup.pause());

  app.post("/api/v1/settings/storage/resume", () => cleanup.resume());

  app.delete<{ Params: { recordingId: string } }>(
    "/api/v1/settings/storage/protected/:recordingId",
    ({ params }) => cleanup.restoreProtection(params.recordingId),
  );

  app.post<{ Params: { recordingId: string }; Body: unknown }>(
    "/api/v1/settings/storage/review/:recordingId",
    ({ params, body }) => {
      const action = (body as { action?: unknown } | null | undefined)?.action;
      if (
        action !== undefined &&
        action !== "verify" &&
        action !== "confirm-missing"
      ) {
        throw new AppError("CONFIG_INVALID", "核对操作参数不正确。");
      }
      return cleanup.reviewRecording(
        params.recordingId,
        action === "confirm-missing" ? "confirm-missing" : "verify",
      );
    },
  );

  app.get("/api/v1/settings/storage/batch", () => ({ batch: cleanup.batchView() }));

  app.post<{ Params: { batchId: string }; Querystring: { revision?: string } }>(
    "/api/v1/settings/storage/batch/:batchId/tick",
    ({ params, query }) => cleanup.tick(params.batchId, Number(query.revision)).then((batch) => ({ batch })),
  );

  app.post<{ Params: { batchId: string } }>(
    "/api/v1/settings/storage/batch/:batchId/pause-countdown",
    ({ params }) =>
      cleanup.pauseCountdown(params.batchId).then((batch) => ({ batch })),
  );

  app.post<{ Params: { batchId: string } }>(
    "/api/v1/settings/storage/batch/:batchId/execute",
    ({ params }) =>
      cleanup.executeBatchNow(params.batchId).then((batch) => ({ batch })),
  );

  app.post<{ Params: { batchId: string } }>(
    "/api/v1/settings/storage/batch/:batchId/cancel",
    async ({ params }) => {
      const result = await cleanup.batchCancel(params.batchId);
      return { batch: result.batch, snapshot: await cleanup.snapshot() };
    },
  );

  app.delete<{ Params: { batchId: string } }>(
    "/api/v1/settings/storage/batch/:batchId",
    async ({ params }) => {
      const snapshot = await cleanup.cancelBatch(params.batchId);
      return { batch: snapshot.batch, snapshot };
    },
  );

  app.delete<{ Params: { batchId: string; recordingId: string } }>(
    "/api/v1/settings/storage/batch/:batchId/items/:recordingId",
    ({ params }) =>
      cleanup.removeBatchItem(params.batchId, params.recordingId).then((batch) => ({ batch })),
  );

  app.delete<{ Params: { recordingId: string } }>(
    "/api/v1/settings/storage/pending/:recordingId",
    ({ params }) => cleanup.protectRecording(params.recordingId),
  );
}
