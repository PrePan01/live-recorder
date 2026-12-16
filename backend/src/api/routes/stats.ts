import type { Analytics } from "../analytics/dispatch.js";
import { PLATFORMS, isPlatform } from "../../types/room.js";
import type { FastifyInstance } from "fastify";
import { AppError } from "../../types/error.js";
import type { Services } from "../../core/services.js";

export { aggregateStats } from "../analytics/stats.js";
const MAX_DAYS = 365;

export function registerStatsRoutes(
  app: FastifyInstance,
  services: Services,
  analytics: Analytics,
): void {
  app.get("/api/v1/stats/recordings", async (req, reply) => {
    const qs = req.query as Record<string, string | undefined>;
    const toRaw = qs.to ?? services.clock.iso();
    const fromRaw =
      qs.from ??
      new Date(Date.parse(toRaw) - 30 * 24 * 60 * 60 * 1000).toISOString();
    if (
      !Number.isFinite(Date.parse(fromRaw)) ||
      !Number.isFinite(Date.parse(toRaw)) ||
      Date.parse(fromRaw) > Date.parse(toRaw)
    ) {
      throw new AppError("CONFIG_INVALID", "from/to 时间范围非法");
    }
    if (
      Date.parse(toRaw) - Date.parse(fromRaw) >
      MAX_DAYS * 24 * 60 * 60 * 1000
    ) {
      throw new AppError("CONFIG_INVALID", `统计时间跨度最长 ${MAX_DAYS} 天`);
    }
    if (qs.platform !== undefined && !isPlatform(qs.platform)) {
      throw new AppError(
        "CONFIG_INVALID",
        `platform 仅支持 ${PLATFORMS.join("/")}`,
      );
    }
    const from = new Date(Date.parse(fromRaw)).toISOString();
    const to = new Date(Date.parse(toRaw)).toISOString();
    return reply.send(
      await analytics.request(
        {
          kind: "stats",
          opts: {
            from,
            to,
            ...(qs.platform !== undefined ? { platform: qs.platform } : {}),
            ...(qs.tagId !== undefined ? { tagId: qs.tagId } : {}),
            ...(qs.roomId !== undefined ? { roomId: qs.roomId } : {}),
          },
        },
        reply,
      ),
    );
  });
}
