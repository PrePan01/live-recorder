import { App } from "antd";
import { Component, type ErrorInfo, type ReactNode } from "react";
import {
  usePreviewStore,
  type PreviewModalConfig,
} from "../../stores/previewStore";
import { useRoomStore } from "../../stores/roomStore";
import { reportError } from "../../utils/error/errorDiagnostics";
import DeferredPreviewModal from "../DeferredPreviewModal";

interface Props {
  children: ReactNode;
  preview: PreviewModalConfig | null;
  onFailure: () => void;
}

interface State {
  failed: boolean;
  preview: PreviewModalConfig | null;
}

class PreviewErrorBoundary extends Component<Props, State> {
  state: State = { failed: false, preview: null };

  static getDerivedStateFromProps({ preview }: Props, state: State) {
    return preview === state.preview ? null : { preview, failed: false };
  }

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    reportError("react.preview", error, info.componentStack);
    this.props.onFailure();
  }

  render() {
    return this.state.failed ? null : this.props.children;
  }
}

export default function PreviewHost() {
  const { message } = App.useApp();
  const activeModal = usePreviewStore((state) => state.activeModal);
  const closeModal = usePreviewStore((state) => state.closeModal);
  const room = useRoomStore((state) =>
    activeModal
      ? state.rooms.find((entry) => entry.id === activeModal.roomId)
      : null,
  );

  return (
    <PreviewErrorBoundary
      preview={activeModal}
      onFailure={() => {
        closeModal();
        void message.error("预览出错，请重新打开");
      }}
    >
      {activeModal && room ? (
        <DeferredPreviewModal
          room={room}
          defaultWidth={activeModal.defaultWidth}
          enableHighlights={activeModal.enableHighlights}
          onClose={closeModal}
        />
      ) : null}
    </PreviewErrorBoundary>
  );
}
