import { useState } from "react";
import { ExportOutlined } from "@ant-design/icons";
import { Button, Popover, Space } from "antd";
import {
  DANMAKU_EXPORT_FORMATS,
  type DanmakuExportFormat,
  type DanmakuExportOptions,
} from "../../api/danmaku";
import {
  getDanmakuSaveDefaults,
  useDanmakuExport,
} from "../../hooks/useDanmakuExport";
import DirectoryPicker from "../DirectoryPicker";

interface DanmakuExportButtonProps {
  recordingId: string;
  filePath?: string;
  fallbackName: string;
  disabled?: boolean;
  getExportSettings: () =>
    | Pick<
        DanmakuExportOptions,
        "durationMs" | "width" | "height" | "opacity" | "density"
      >
    | undefined;
}

export function DanmakuExportButton({
  recordingId,
  filePath,
  fallbackName,
  disabled = false,
  getExportSettings,
}: DanmakuExportButtonProps) {
  const { exporting, saveDanmaku } = useDanmakuExport(recordingId);
  const [formatMenuOpen, setFormatMenuOpen] = useState(false);
  const [saveFormat, setSaveFormat] = useState<DanmakuExportFormat | null>(null);
  const defaults = saveFormat
    ? getDanmakuSaveDefaults(filePath, fallbackName)
    : null;

  return (
    <>
      <Popover
        trigger="click"
        placement="topRight"
        open={formatMenuOpen}
        onOpenChange={(open) =>
          setFormatMenuOpen(open && !disabled && !exporting)
        }
        content={
          <Space size={6}>
            {DANMAKU_EXPORT_FORMATS.map((format) => (
              <Button
                key={format}
                size="small"
                className="lr-danmaku-export__format"
                onClick={() => {
                  setFormatMenuOpen(false);
                  setSaveFormat(format);
                }}
              >
                {format.toUpperCase()}
              </Button>
            ))}
          </Space>
        }
      >
        <Button
          size="small"
          className="lr-danmaku-export__trigger"
          icon={<ExportOutlined />}
          loading={exporting}
          disabled={disabled}
          aria-expanded={formatMenuOpen}
        >
          导出弹幕
        </Button>
      </Popover>
      {saveFormat && defaults && (
        <DirectoryPicker
          open
          initialPath={defaults.directory}
          saveFile={{ defaultName: defaults.fileName, extension: saveFormat }}
          onClose={() => setSaveFormat(null)}
          onPick={(directory, fileName) => {
            const settings = getExportSettings();
            if (settings) {
              void saveDanmaku({
                ...settings,
                directory,
                fileName,
                format: saveFormat,
              });
            }
          }}
        />
      )}
    </>
  );
}
