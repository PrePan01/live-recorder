import { useState } from "react";
import { App, Button, Popover, Space, Typography } from "antd";
import { BugOutlined, GlobalOutlined } from "@ant-design/icons";
import {
  downloadDiagnostics,
  exportDiagnosticsToFile,
} from "../../../api/diagnostics";
import { bridge } from "../../../stores/bootStore";
import { ApiError } from "../../../types/error";
import { recentErrorDiagnostics } from "../../../utils/error/errorDiagnostics";
import { describeError } from "../../../utils/error/errorMap";

function openExternalUrl(url: string) {
  if (bridge.isDesktop)
    void bridge
      .openPath(url)
      .catch(() => window.open(url, "_blank", "noopener,noreferrer"));
  else window.open(url, "_blank", "noopener,noreferrer");
}

export default function SettingsFooter() {
  const { message } = App.useApp();
  const [exportingDiagnostics, setExportingDiagnostics] = useState(false);
  const [diagnosticsPopoverOpen, setDiagnosticsPopoverOpen] = useState(false);

  const onExportDiagnostics = async (includeRooms: boolean) => {
    setDiagnosticsPopoverOpen(false);
    setExportingDiagnostics(true);
    try {
      const frontendDiagnostics = recentErrorDiagnostics();
      const result = await exportDiagnosticsToFile(
        frontendDiagnostics,
        includeRooms,
      );
      if (result.saved) {
        message.success(`诊断日志已导出到 ${result.path}`);
      } else if (result.reason === "no-dialog") {
        await downloadDiagnostics(frontendDiagnostics, includeRooms);
        message.success("诊断日志已下载");
      }
    } catch (e) {
      message.error(
        e instanceof ApiError
          ? describeError(e.code, e.message)
          : "诊断日志导出失败",
      );
    } finally {
      setExportingDiagnostics(false);
    }
  };

  return (
    <footer className="lr-settings-footer" aria-label="相关链接">
      <Space size={16} wrap>
        <Typography.Link
          onClick={() => openExternalUrl("https://live-rec.bspartner.top/")}
        >
          <GlobalOutlined /> 官网
        </Typography.Link>
        <Space className="lr-settings-support-links" size={4}>
          <BugOutlined />
          <Typography.Link
            onClick={() =>
              openExternalUrl(
                "https://github.com/PrePan01/live-recorder/issues",
              )
            }
          >
            提交 Issue
          </Typography.Link>
          <Typography.Text>|</Typography.Text>
          <Popover
            open={diagnosticsPopoverOpen}
            onOpenChange={(open) => {
              if (!exportingDiagnostics) setDiagnosticsPopoverOpen(open);
            }}
            title="是否导出包含直播间信息的日志？"
            content={
              <div style={{ width: 240 }}>
                <div
                  style={{
                    display: "grid",
                    gridTemplateColumns: "repeat(2, minmax(0, 1fr))",
                    gap: 8,
                  }}
                >
                  <Button
                    block
                    size="small"
                    type="primary"
                    onClick={() => void onExportDiagnostics(true)}
                  >
                    是
                  </Button>
                  <Button
                    block
                    size="small"
                    onClick={() => void onExportDiagnostics(false)}
                  >
                    否
                  </Button>
                </div>
              </div>
            }
            trigger="click"
          >
            <Typography.Link disabled={exportingDiagnostics}>
              {exportingDiagnostics ? "正在导出…" : "导出诊断日志"}
            </Typography.Link>
          </Popover>
        </Space>
      </Space>
    </footer>
  );
}
