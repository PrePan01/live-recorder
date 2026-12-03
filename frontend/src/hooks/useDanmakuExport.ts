// 弹幕导出
import { useRef, useState } from "react";
import { App } from "antd";
import { exportDanmaku, type DanmakuExportOptions } from "../api/danmaku";
import { ApiError } from "../types/error";
import { describeError } from "../utils/error/errorMap";

export function getDanmakuSaveDefaults(
  filePath: string | undefined,
  fallbackName: string,
) {
  const path = filePath ?? "";
  const windowsPath = /^(?:[a-z]:|\\\\)/i.test(path);
  const separator = Math.max(
    path.lastIndexOf("/"),
    windowsPath ? path.lastIndexOf("\\") : -1,
  );
  const name = path.slice(separator + 1);
  const extension = name.lastIndexOf(".");
  return {
    directory: separator >= 0 ? path.slice(0, separator + 1) : undefined,
    fileName: (extension > 0 ? name.slice(0, extension) : name) || fallbackName,
  };
}

export function useDanmakuExport(recordingId: string) {
  const { message, modal } = App.useApp();
  const [exporting, setExporting] = useState(false);
  const busy = useRef(false);

  const saveDanmaku = async (
    options: Omit<DanmakuExportOptions, "overwrite">,
  ) => {
    if (busy.current) return;
    busy.current = true;
    setExporting(true);
    try {
      const result = await exportDanmaku(recordingId, options).catch(
        async (error: unknown) => {
          if (
            !(error instanceof ApiError) ||
            error.code !== "DANMAKU_EXPORT_FILE_EXISTS"
          ) {
            throw error;
          }
          const replace = await modal.confirm({
            title: "替换同名弹幕文件？",
            content: `所选目录中已存在 ${options.fileName}.${options.format}。`,
            okText: "替换",
            cancelText: "取消",
            okButtonProps: { danger: true },
            autoFocusButton: "cancel",
          });
          if (!replace) return;
          return exportDanmaku(recordingId, { ...options, overwrite: true });
        },
      );
      if (result)
        message.success(`已导出 ${result.count} 条弹幕至 ${result.path}`);
    } catch (error) {
      message.error(
        error instanceof ApiError
          ? describeError(error.code, error.message)
          : "弹幕导出失败，请重试",
      );
    } finally {
      busy.current = false;
      setExporting(false);
    }
  };

  return { exporting, saveDanmaku };
}
