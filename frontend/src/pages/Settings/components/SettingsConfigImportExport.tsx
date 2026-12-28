import { useRef, useState } from "react";
import { App, Button, Dropdown, Popconfirm, Space } from "antd";
import { DownloadOutlined, UploadOutlined } from "@ant-design/icons";
import type { BackupMode } from "../../../types/config";
import { importConfig } from "../../../api/config";
import { useRoomStore } from "../../../stores/roomStore";
import { useTagStore } from "../../../stores/tagStore";
import { ApiError } from "../../../types/error";
import { describeError } from "../../../utils/error/errorMap";
import { useSettingsModelContext } from "../model/SettingsContext";

interface SettingsConfigImportExportProps {
  prepareLeave: () => Promise<boolean>;
  onExport: (mode: BackupMode) => Promise<void>;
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
      const result = await importConfig(file);
      const parts = [
        `设置${result.appliedSettings ? "已应用" : "未变更"}`,
        `房间新增 ${result.importedRooms} 个、合并 ${result.skippedRooms} 个`,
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
      if (result.storage === "preserved") parts.push("已保留本机存储上限");
      if (result.storage === "disabled")
        parts.push("已恢复存储上限，自动清理需手动启用");
      if (result.openlist === "disabled") {
        message.warning(
          "已恢复 OpenList 连接信息。请重新填写令牌，核对上传后删除设置，再启用自动上传。",
          8,
        );
      } else if (result.openlist === "preserved") {
        parts.push("已保留本机 OpenList 配置");
      }
      if (result.mail === "preserved") parts.push("已保留本机邮件配置");
      if (result.mail === "disabled")
        parts.push("邮件通知已关闭，请核对服务器、收件人并重新填写密码");
      if (result.preservedPlans)
        parts.push(`保留本机已修改的计划 ${result.preservedPlans} 条`);
      if (result.unmatchedProtections)
        parts.push(
          `有 ${result.unmatchedProtections} 条保护标记未匹配录像，未应用`,
        );
      if (result.recordings?.skippedRooms)
        parts.push(`录制历史有 ${result.recordings.skippedRooms} 个房间未匹配`);
      const summary = result.repeated
        ? "此备份已导入，保留本机后续修改"
        : `导入完成：${parts.join("，")}`;
      if (result.preferencesFailed) {
        message.warning(
          result.rollbackIncomplete
            ? "服务端数据已保存，客户端偏好未能完整回滚，请检查本机存储和设置"
            : "服务端数据已保存，客户端偏好恢复失败。请检查本机存储和房间映射后重试。",
          10,
        );
      } else if (
        !result.repeated &&
        (result.unmatchedProtections ||
          result.recordings?.skippedRooms ||
          result.prediction?.skippedRooms ||
          result.mail === "disabled")
      ) {
        message.warning(summary, 10);
      } else {
        message.success(summary);
      }
      const refreshed = await Promise.allSettled(
        [
          () => model.reload(),
          () => useRoomStore.getState().fetchRooms(true),
          () => useTagStore.getState().load(true),
        ].map(async (task) => task()),
      );
      const warnings = [...(result.warnings ?? [])];
      if (refreshed.some((item) => item.status === "rejected"))
        warnings.push("页面数据");
      if (warnings.length)
        message.warning(
          `数据已保存，${warnings.join("、")}刷新失败，请稍后重启应用，无需重复导入。`,
          10,
        );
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
        <Dropdown
          trigger={["click"]}
          disabled={exporting || importing}
          menu={{
            items: [
              { key: "full", label: "完整备份（含录制历史、开播预测）" },
              { key: "config", label: "仅配置" },
            ],
            onClick: ({ key }) =>
              void onExport(key === "config" ? "config" : "full"),
          }}
        >
          <Button size="small" icon={<DownloadOutlined />} loading={exporting}>
            导出配置
          </Button>
        </Dropdown>
        <Popconfirm
          title="导入后，当前设置可能被覆盖"
          description="请选择 .json 或 .json.gz 备份文件"
          okText="选择文件"
          cancelText="取消"
          onConfirm={() => fileRef.current?.click()}
        >
          <Button
            size="small"
            icon={<UploadOutlined />}
            disabled={exporting}
            loading={importing}
          >
            导入配置
          </Button>
        </Popconfirm>
      </Space>
      <input
        ref={fileRef}
        type="file"
        accept="application/json,application/gzip,.json,.gz,.json.gz"
        hidden
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (file) void onImportFile(file);
        }}
      />
    </>
  );
}
