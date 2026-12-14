import type { Services } from "../../core/services.js";
import type {
  RecordingGroupBy,
  RecordingListQuery,
} from "../../db/repositories/recording.repo.js";
import { predictExistingRoom, roomInsights } from "./insights.js";
import { computeStats, type StatsOptions } from "./stats.js";

export type AnalyticsContext = Pick<
  Services,
  "db" | "recordings" | "liveEvents" | "predictionCalibration"
> & {
  clock: Pick<Services["clock"], "now" | "iso">;
};
export type Query =
  | {
      kind: "groups";
      groupBy: RecordingGroupBy;
      query: Omit<RecordingListQuery, "groupBy" | "recordingId">;
    }
  | { kind: "stats"; opts: StatsOptions }
  | { kind: "prediction"; roomId: string }
  | { kind: "insights"; roomIds: string[] };

export interface Message {
  id: number;
  query: Query;
  now: number;
  cancelled: Int32Array;
}

export function execute(
  context: AnalyticsContext,
  task: Query,
  cancelled?: () => boolean,
) {
  switch (task.kind) {
    case "groups":
      // COUNT and page must see the same committed records.
      return context.db.transaction(() =>
        context.recordings.listGroups(task.groupBy, task.query),
      )();
    case "stats":
      return computeStats(context, task.opts);
    case "prediction":
      return predictExistingRoom(context, task.roomId);
    case "insights":
      return roomInsights(context, task.roomIds, cancelled);
  }
}
