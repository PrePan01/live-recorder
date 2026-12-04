// 提供录制历史页的导出状态颜色和链接打开功能。
import { bridge } from "../../stores/bootStore";

const EXPORT_STATUS_COLOR: Record<string, string> = {
  queued: "default",
  running: "processing",
  ok: "green",
  partial: "orange",
  failed: "red",
  cancelled: "default",
};

function openExternalUrl(url: string): void {
  void bridge.openPath(url).catch(() => {
    window.open(url, "_blank", "noopener,noreferrer");
  });
}

export { EXPORT_STATUS_COLOR, openExternalUrl };
