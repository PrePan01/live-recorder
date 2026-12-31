import { useState, type Key } from "react";
import { App, Button } from "antd";
import { cancelExport, createExport, fetchExports } from "../../../api/export";
import { ApiError } from "../../../types/error";
import type { ExportJob } from "../../../types/export";
import { describeError } from "../../../utils/error/errorMap";
import DirectoryPicker from "../../../components/DirectoryPicker";
import ExportTasksDrawer from "./ExportTasksDrawer";

export default function RecordingBackupExport({
  selectedKeys,
  disabled,
}: {
  selectedKeys: Key[];
  disabled: boolean;
}) {
  const { message } = App.useApp();
  const [exportModalOpen, setExportModalOpen] = useState(false);
  const [exportBusy, setExportBusy] = useState(false);
  const [exportDrawer, setExportDrawer] = useState(false);
  const [exportJobs, setExportJobs] = useState<ExportJob[]>([]);

  const handleExport = async (exportDir: string) => {
    if (selectedKeys.length === 0) {
      message.warning("请先选择要导出的录制");
      return;
    }
    setExportBusy(true);
    try {
      await createExport(selectedKeys.map(String), exportDir);
      message.success("导出任务已创建");
      setExportDrawer(true);
      void refreshExports();
    } catch (e) {
      message.error(
        e instanceof ApiError ? describeError(e.code, e.message) : "导出失败",
      );
    } finally {
      setExportBusy(false);
    }
  };

  const refreshExports = async () => {
    try {
      setExportJobs(await fetchExports());
    } catch {
      /* 忽略 */
    }
  };

  return (
    <>
      <Button
        loading={exportBusy}
        disabled={disabled || selectedKeys.length === 0}
        onClick={() => setExportModalOpen(true)}
      >
        备份导出{selectedKeys.length > 0 ? ` (${selectedKeys.length})` : ""}
      </Button>
      {exportModalOpen && (
        <DirectoryPicker
          open
          title={`备份导出（${selectedKeys.length} 条）`}
          onClose={() => setExportModalOpen(false)}
          onPick={(directory) => void handleExport(directory)}
        />
      )}
      <ExportTasksDrawer
        open={exportDrawer}
        onClose={() => setExportDrawer(false)}
        jobs={exportJobs}
        onRefresh={() => void refreshExports()}
        onCancelJob={(id) =>
          void cancelExport(id)
            .then(() => void refreshExports())
            .catch((e) => message.error(describeError(e.code, e.message)))
        }
      />
    </>
  );
}
