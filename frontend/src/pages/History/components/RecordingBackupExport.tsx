import { useState, type Key } from "react";
import { ExportOutlined } from "@ant-design/icons";
import { App, Button, Input, Modal, Space, Typography } from "antd";
import { cancelExport, createExport, fetchExports } from "../../../api/export";
import { ApiError } from "../../../types/error";
import type { ExportJob } from "../../../types/export";
import { describeError } from "../../../utils/error/errorMap";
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
  const [exportDir, setExportDir] = useState("");
  const [exportBusy, setExportBusy] = useState(false);
  const [exportDrawer, setExportDrawer] = useState(false);
  const [exportJobs, setExportJobs] = useState<ExportJob[]>([]);

  const handleExport = async () => {
    if (selectedKeys.length === 0) {
      message.warning("请先选择要导出的录制");
      return;
    }
    if (!exportDir.trim()) {
      message.warning("请输入导出目录");
      return;
    }
    setExportBusy(true);
    try {
      await createExport(selectedKeys.map(String), exportDir.trim());
      message.success("导出任务已创建");
      setExportModalOpen(false);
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
        icon={<ExportOutlined />}
        disabled={disabled || selectedKeys.length === 0}
        onClick={() => setExportModalOpen(true)}
      >
        备份导出{selectedKeys.length > 0 ? ` (${selectedKeys.length})` : ""}
      </Button>
      <Modal
        title={`备份导出（${selectedKeys.length} 条）`}
        open={exportModalOpen}
        onCancel={() => setExportModalOpen(false)}
        onOk={() => void handleExport()}
        confirmLoading={exportBusy}
        okText="开始导出"
        destroyOnHidden
      >
        <Space orientation="vertical" style={{ width: "100%" }}>
          <Typography.Text type="secondary">
            打包为源文件、封面与manifest。
          </Typography.Text>
          <Input
            placeholder="导出目录（如 /Users/name/Exports）"
            value={exportDir}
            onChange={(e) => setExportDir(e.target.value)}
          />
        </Space>
      </Modal>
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
