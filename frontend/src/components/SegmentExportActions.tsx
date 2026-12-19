import { Button } from "antd";
import { ExportOutlined } from "@ant-design/icons";
import type { useSegmentExport } from "../hooks/useSegmentExport";

export function SegmentExportActions({
  exports,
  disabled,
  compact,
}: {
  exports: ReturnType<typeof useSegmentExport>;
  disabled?: boolean;
  compact: boolean;
}) {
  const count = exports.selectedIds.length;
  return (
    <>
      {!compact && <span>已选择 {count} 个片段</span>}
      <div className="lr-recording-track__action-end">
        <Button size="small" disabled={exports.busy} onClick={exports.cancel}>
          取消导出
        </Button>
        <Button
          size="small"
          type="primary"
          icon={<ExportOutlined />}
          disabled={disabled || exports.busy || !count}
          onClick={exports.selectOrSubmit}
        >
          {compact ? `导出 ${count} 条` : "导出选中片段"}
        </Button>
      </div>
    </>
  );
}
