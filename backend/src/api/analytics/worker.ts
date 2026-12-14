import { parentPort, workerData } from "node:worker_threads";
import Database from "better-sqlite3";
import { RecordingRepository } from "../../db/repositories/recording.repo.js";
import { LiveEventRepository } from "../../db/repositories/live-event.repo.js";
import { PredictionCalibrationRepository } from "../../db/repositories/prediction-calibration.repo.js";
import { execute, type Message } from "./queries.js";

const db = new Database(workerData.path, {
  readonly: true,
  fileMustExist: true,
});
const readers = {
  db,
  recordings: new RecordingRepository(db),
  liveEvents: new LiveEventRepository(db),
  predictionCalibration: new PredictionCalibrationRepository(db),
};

parentPort!.on("message", ({ id, query, now, cancelled }: Message) => {
  const stopped = () => Atomics.load(cancelled, 0) !== 0;
  const clock = { now: () => now, iso: () => new Date(now).toISOString() };
  try {
    const result = stopped()
      ? undefined
      : execute({ ...readers, clock }, query, stopped);
    parentPort!.postMessage({ id, result: stopped() ? undefined : result });
  } catch (error) {
    parentPort!.postMessage({ id, error: String(error) });
  }
});
