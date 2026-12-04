import type { FastifyInstance } from "fastify";
import type { Services } from "../../core/services.js";
import { RecordingCache } from "../../storage/recording-cache.js";
import { AppError } from "../../types/error.js";

export function registerRecordingCacheRoutes(
  app: FastifyInstance,
  services: Services,
  recordingMutationInProgress: () => boolean,
): void {
  const cache = new RecordingCache({
    directory: () => services.settings.load()?.recordingDirectory ?? "",
    references: (activeOnly) =>
      services.recordings.listCacheReferences(activeOnly),
    bufferDirectory: services.recordingBufferDirectory,
    fileMutationInProgress: () =>
      services.resetting === true ||
      recordingMutationInProgress() ||
      services.pipeline.busy ||
      services.uploader.busy ||
      services.exporter.busy,
  });
  const unsubscribe = services.events.on((event) => {
    if (event.type === "settings:updated") cache.invalidateIfDirectoryChanged();
  });
  app.addHook("onClose", async () => {
    unsubscribe();
  });

  app.post("/api/v1/settings/recording-cache/scan", () => cache.scan());

  app.get<{ Querystring: { id?: string; page?: string; status?: string } }>(
    "/api/v1/settings/recording-cache",
    ({ query }) => {
      const { id, status } = query;
      const page = Number(query.page ?? 1);
      if (
        typeof id !== "string" ||
        !Number.isSafeInteger(page) ||
        page < 1 ||
        (status !== undefined &&
          status !== "review" &&
          status !== "cleanable" &&
          status !== "keep")
      ) {
        throw new AppError("CONFIG_INVALID", "缓存筛选参数不正确。");
      }
      return cache.page(id, page, status);
    },
  );

  app.post<{
    Body: { id?: unknown; groups?: unknown; all?: unknown; except?: unknown };
  }>("/api/v1/settings/recording-cache/clean", ({ body }) => {
    if (typeof body?.id === "string") {
      if (body.all === undefined && Array.isArray(body.groups)) {
        return cache.clean(body.id, { groups: body.groups });
      }
      if (
        body.groups === undefined &&
        (body.all === "all" ||
          body.all === "cleanable" ||
          body.all === "review") &&
        Array.isArray(body.except)
      ) {
        return cache.clean(body.id, { all: body.all, except: body.except });
      }
    }
    throw new AppError("CONFIG_INVALID", "请选择要清理的缓存。");
  });
}
