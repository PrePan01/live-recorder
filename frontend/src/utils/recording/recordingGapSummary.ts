// 汇总录像缺失时长，并算出未列入中断明细的部分。
import type { RecordingGap } from "../../types/recording";

/** 接口已排除末尾静默，累计时长仍可能包含未单独记录的短中断。 */
export function recordingGapSummary(missingMs: number, gaps: RecordingGap[]) {
  const detailedMs = gaps.reduce((sum, gap) => sum + gap.missingMs, 0);
  return {
    missingSeconds: Math.round(missingMs / 1000),
    unlistedSeconds: Math.round(Math.max(0, missingMs - detailedMs) / 1000),
  };
}

/** 零时长且有中断记录表示缺少可靠的媒体时间基准。 */
export function gapDurationText(ms: number): string {
  if (!ms) return "缺失时长未知";
  return ms < 1000 ? `${ms} 毫秒` : `${ms / 1000} 秒`;
}
