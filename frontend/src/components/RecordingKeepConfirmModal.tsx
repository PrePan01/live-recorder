import { Button, Input, Modal, Space, theme, Typography } from "antd";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { startAutoKeepCountdown } from "../utils/recording/autoKeepCountdown";

type Props = {
  open: boolean;
  presentation?: "modal" | "notification";
  /** 确认对象的可读名（房间名）。 */
  name: string;
  /** 结束原因文案；null 不显示该行。 */
  endReasonText: string | null;
  interruptedEnd: boolean;
  fileName: string;
  onFileNameChange: (value: string) => void;
  confirming: boolean;
  onKeep: () => void;
  onDiscard: () => void;
  onCancel: () => void;
  /** 整段结束确认不给退路（维持原行为）；片段导出确认允许关框=取消导出。 */
  closable?: boolean;
  autoKeep?: boolean;
};

/** 录制片段「保留/不保留」确认框（整段结束与导出选区共用同一套 UI）。 */
export default function RecordingKeepConfirmModal({
  open,
  presentation = "modal",
  name,
  endReasonText,
  interruptedEnd,
  fileName,
  onFileNameChange,
  confirming,
  onKeep,
  onDiscard,
  onCancel,
  closable = false,
  autoKeep = true,
}: Props) {
  const { token } = theme.useToken();
  const [remaining, setRemaining] = useState<number | null>(10);
  const consumed = useRef(false);
  const countdown = useRef<ReturnType<typeof startAutoKeepCountdown> | null>(null);
  const keepLatest = useEffectEvent(() => onKeep());

  useEffect(() => {
    if (!open || !autoKeep || confirming || consumed.current) return;
    const timer = startAutoKeepCountdown(setRemaining, () => {
      consumed.current = true;
      setRemaining(null);
      keepLatest();
    });
    countdown.current = timer;
    return () => {
      timer.cancel();
      countdown.current = null;
    };
  }, [open, autoKeep, confirming]);

  const decide = (action: () => void) => {
    if (confirming) return;
    consumed.current = true;
    countdown.current?.cancel();
    setRemaining(null);
    action();
  };

  const isNotice = presentation === "notification";
  const title = `${name}录制完成`;
  const content = (
    <>
      <p>
        {interruptedEnd
          ? "录制已中断，是否保留已录到的部分？"
          : "录制已完成，是否保留此片段？"}
      </p>
      {/* 中断结束不能只显示"录制完成"：要让用户知道这次是为什么停的。 */}
      {endReasonText ? (
        <p style={{ marginTop: 0, marginBottom: isNotice ? 8 : 12 }}>
          <Typography.Text type={interruptedEnd ? "warning" : "secondary"}>
            结束原因：{endReasonText}
          </Typography.Text>
        </p>
      ) : null}
      <Input
        size="small"
        value={fileName}
        onChange={(event) => onFileNameChange(event.target.value)}
        placeholder="录像文件名（不含扩展名）"
        addonBefore="文件名"
        disabled={confirming}
        maxLength={120}
      />
      <Space
        style={{
          display: "flex",
          justifyContent: "flex-end",
          marginTop: isNotice ? 12 : 16,
        }}
      >
        <Button danger loading={confirming} onClick={() => decide(onDiscard)}>
          不保留（删除）
        </Button>
        <Button type="primary" loading={confirming} onClick={() => decide(onKeep)}>
          {autoKeep && remaining !== null ? `保留(${remaining})` : "保留"}
        </Button>
      </Space>
    </>
  );

  if (isNotice) {
    if (!open) return null;
    // 只挂载通知本身，避免遮罩、滚动锁和自动聚焦干扰当前操作。
    return (
      <section
        className="lr-keep-notice"
        aria-label={title}
        onMouseEnter={() => countdown.current?.pause()}
        onMouseLeave={() => countdown.current?.resume()}
        style={{
          fontSize: token.fontSize,
          lineHeight: token.lineHeight,
        }}
        onKeyDown={(event) => {
          if (event.key === "Escape" && !event.nativeEvent.isComposing) {
            event.stopPropagation();
            decide(onCancel);
          }
        }}
      >
        <div
          className="lr-keep-notice-title"
          role="status"
          style={{
            fontSize: token.fontSizeHeading5,
            fontWeight: token.fontWeightStrong,
            lineHeight: token.lineHeightHeading5,
          }}
        >
          {title}
        </div>
        <div className="lr-keep-notice-body">{content}</div>
      </section>
    );
  }

  return (
    <Modal
      centered
      open={open}
      title={title}
      closable={closable}
      maskClosable={false}
      zIndex={1200}
      footer={null}
      onCancel={() => decide(onCancel)}
    >
      {content}
    </Modal>
  );
}
