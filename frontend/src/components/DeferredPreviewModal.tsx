import { App } from "antd";
import { useEffect, useState, type ComponentProps } from "react";
import type PreviewModal from "./PreviewModal";
import { loadPreviewModal } from "../routes/preload";
import { reportError } from "../utils/error/errorDiagnostics";

export default function DeferredPreviewModal(
  props: ComponentProps<typeof PreviewModal>,
) {
  const [Player, setPlayer] = useState<typeof PreviewModal | null>(null);
  const { message } = App.useApp();
  const { onClose } = props;

  useEffect(() => {
    let disposed = false;
    void loadPreviewModal().then(
      (module) => {
        if (!disposed) setPlayer(() => module.default);
      },
      (error) => {
        if (disposed) return;
        onClose();
        reportError("react.page", error);
        void message.error("预览加载失败，请重试");
      },
    );
    return () => {
      disposed = true;
    };
  }, [message, onClose]);

  return Player ? <Player {...props} /> : null;
}
