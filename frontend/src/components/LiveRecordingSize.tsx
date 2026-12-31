import { useRecordingStats } from "../hooks/useRecordingStats";
import { formatBytes } from "../utils/format";

export function LiveRecordingSize({
  recordingId,
  fallbackBytes,
}: {
  recordingId: string;
  fallbackBytes?: number;
}) {
  const bytes = useRecordingStats(
    (stats) => stats.recordingSizes?.[recordingId],
  );
  if (bytes == null) return formatBytes(fallbackBytes ?? 0);
  if (bytes === 0) return "0 B";
  // 录制中保留约 0.1 MB 的分辨率，避免大文件长时间看不到增长。
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(4)} GB`;
  return formatBytes(bytes);
}
