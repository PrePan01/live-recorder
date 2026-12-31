import { useState } from "react";
import { App } from "antd";
import type { BackupMode } from "../../../types/config";
import { downloadBackup, exportConfigToFile } from "../../../api/config";
import { ApiError } from "../../../types/error";
import { describeError } from "../../../utils/error/errorMap";

export function useConfigExport(prepareLeave: () => Promise<boolean>) {
  const { message } = App.useApp();
  const [exporting, setExporting] = useState(false);

  /** 无系统“另存为”窗口可用时的兜底：走浏览器下载。 */
  const downloadConfig = async (mode: BackupMode) => {
    const blob = await downloadBackup(mode);
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `live-recorder-${mode === "full" ? "backup" : "config"}-${new Date().toISOString().slice(0, 10)}.json.gz`;
    a.click();
    URL.revokeObjectURL(url);
    message.success("配置已导出");
  };

  const onExport = async (mode: BackupMode = "full") => {
    if (!(await prepareLeave())) return;
    setExporting(true);
    try {
      const result = await exportConfigToFile(mode);
      if (result.saved) {
        message.success(`配置已导出到 ${result.path}`);
      } else if (result.reason === "no-dialog") {
        await downloadConfig(mode);
      }
    } catch (e) {
      message.error(
        e instanceof ApiError ? describeError(e.code, e.message) : "导出失败",
      );
    } finally {
      setExporting(false);
    }
  };

  return { exporting, onExport };
}
