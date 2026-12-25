import { HistoryOutlined, InboxOutlined } from "@ant-design/icons";
import { StorageSectionToggle } from "./StorageSectionToggle";
import type { StorageResult } from "../../../../api/storage";
import { formatBytes, formatTime } from "../../../../utils/format";

const size = (bytes: number) => (bytes > 0 ? formatBytes(bytes) : "0 B");

export function StorageCleanupResults({
  results,
  expanded,
  onToggle,
}: {
  results: StorageResult[];
  expanded: boolean;
  onToggle: () => void;
}) {
  const cleanedResults = results.filter((item) => item.movedFiles > 0);
  return (
    <div className="lr-storage-section lr-storage-history">
      <StorageSectionToggle
        icon={<HistoryOutlined aria-hidden="true" />}
        title="最近清理"
        count={cleanedResults.length}
        controls="storage-cleanup-results"
        expanded={expanded}
        onToggle={onToggle}
      />
      {expanded &&
        (cleanedResults.length === 0 ? (
          <div className="lr-storage-empty" id="storage-cleanup-results">
            <InboxOutlined aria-hidden="true" />
            暂无自动清理结果。
          </div>
        ) : (
          <div className="lr-storage-results" id="storage-cleanup-results">
            <div className="lr-storage-results__header" aria-hidden="true">
              <span>文件名称</span>
              <span>文件大小</span>
              <span>直播间名称</span>
              <span>清理时间</span>
            </div>
            <ul>
              {cleanedResults.map((item) => {
                const names =
                  Array.isArray(item.fileNames) && item.fileNames.length
                    ? item.fileNames.join("、")
                    : item.recordingTitle || "未知文件";
                return (
                  <li key={item.id}>
                    <span
                      title={
                        item.recordingTitle
                          ? `${item.recordingTitle}\n${names}`
                          : names
                      }
                    >
                      {names}
                    </span>
                    <span>{size(item.movedBytes)}</span>
                    <span title={item.roomName ?? undefined}>
                      {item.roomName || "—"}
                    </span>
                    <span>{formatTime(item.createdAt)}</span>
                  </li>
                );
              })}
            </ul>
          </div>
        ))}
    </div>
  );
}
