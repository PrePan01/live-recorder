import { useRef, useState } from "react";
import { App, Button, Popconfirm, Space } from "antd";
import { DownloadOutlined, UploadOutlined } from "@ant-design/icons";
import { importConfig } from "../../../api/config";
import { useRoomStore } from "../../../stores/roomStore";
import { useTagStore } from "../../../stores/tagStore";
import { ApiError } from "../../../types/error";
import { describeError } from "../../../utils/error/errorMap";
import { useSettingsModelContext } from "../model/SettingsContext";

interface SettingsConfigImportExportProps {
  prepareLeave: () => Promise<boolean>;
  onExport: () => Promise<void>;
  exporting: boolean;
}

export default function SettingsConfigImportExport({
  prepareLeave,
  onExport,
  exporting,
}: SettingsConfigImportExportProps) {
  const { message } = App.useApp();
  const model = useSettingsModelContext();
  const [importing, setImporting] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  const onImportFile = async (file: File) => {
    if (!(await prepareLeave())) {
      if (fileRef.current) fileRef.current.value = "";
      return;
    }
    setImporting(true);
    try {
      const text = await file.text();
      const parsed = JSON.parse(text) as { config?: unknown };
      if (!parsed.config) throw new Error("bad format");
      const result = await importConfig(parsed.config as never);
      const parts = [
        `设置${result.appliedSettings ? "已应用" : "未变更"}`,
        `房间新增 ${result.importedRooms} 个、跳过 ${result.skippedRooms} 个`,
        `告警 ${result.importedAlerts} 条`,
      ];
      if (result.prediction) {
        const { matchedRooms, skippedRooms, events, forecasts } =
          result.prediction;
        parts.push(
          `开播预测：${matchedRooms} 个直播间、开播记录 ${events} 条、预测记录 ${forecasts} 条` +
            (skippedRooms > 0
              ? `（${skippedRooms} 个直播间未匹配已跳过）`
              : ""),
        );
      }
      if (result.recordings) {
        parts.push(`录制历史 ${result.recordings.recordings} 条`);
      }
      message.success(`导入完成：${parts.join("，")}`);
      await Promise.all([
        model.reload(),
        useRoomStore.getState().fetchRooms(true),
        useTagStore.getState().load(true),
      ]);
    } catch (e) {
      message.error(
        e instanceof ApiError
          ? describeError(e.code, e.message)
          : "导入失败：文件格式或内容非法",
      );
    } finally {
      setImporting(false);
      if (fileRef.current) fileRef.current.value = "";
    }
  };

  return (
    <>
      <Space className="lr-page-actions" wrap>
        <Button
          size="small"
          icon={<DownloadOutlined />}
          loading={exporting}
          onClick={() => void onExport()}
        >
          导出配置
        </Button>
        <Popconfirm
          title="导入将应用备份中的设置并合并数据，当前设置可能被覆盖"
          okText="选择文件"
          cancelText="取消"
          onConfirm={() => fileRef.current?.click()}
        >
          <Button size="small" icon={<UploadOutlined />} loading={importing}>
            导入配置
          </Button>
        </Popconfirm>
      </Space>
      <input
        ref={fileRef}
        type="file"
        accept="application/json,.json"
        hidden
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (file) void onImportFile(file);
        }}
      />
    </>
  );
}
