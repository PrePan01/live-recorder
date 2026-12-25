import { useEffect, useState } from "react";
import { ClockCircleOutlined, VideoCameraOutlined } from "@ant-design/icons";
import { Button, Popover, Spin, Typography, theme } from "antd";
import { StorageActionButton } from "./StorageActionButton";
import { useStorageStore } from "../stores/storageStore";
import { formatBytes, formatTime } from "../utils/format";
import type { StorageBatch } from "../api/storage";

const size = (bytes: number) => (bytes > 0 ? formatBytes(bytes) : "0 B");

function TrashRing({
  remainingMs,
  executing,
}: {
  remainingMs: number;
  executing: boolean;
}) {
  const { token } = theme.useToken();
  const radius = 15;
  const circumference = 2 * Math.PI * radius;
  const ratio = executing ? 1 : Math.max(0, Math.min(1, remainingMs / 60_000));
  return (
    <span className="lr-statusbar__trash-ring" aria-hidden="true">
      <svg viewBox="0 0 36 36" width="20" height="20">
        <circle
          cx="18"
          cy="18"
          r={radius}
          fill="none"
          stroke={token.colorBorder}
          strokeWidth="3.5"
        />
        <circle
          cx="18"
          cy="18"
          r={radius}
          fill="none"
          stroke={token.colorError}
          strokeWidth="3.5"
          strokeLinecap="round"
          strokeDasharray={circumference}
          strokeDashoffset={circumference * (1 - ratio)}
          transform="rotate(-90 18 18)"
        />
      </svg>
      <svg
        className="lr-statusbar__trash-icon"
        viewBox="0 0 24 24"
        width="12"
        height="12"
        fill="none"
        stroke={token.colorError}
        strokeWidth="3"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <path d="M4 7h16" />
        <path d="M9 7V4h6v3" />
        <path d="M6.5 7l.8 11.2A2 2 0 0 0 9.3 20h5.4a2 2 0 0 0 2-1.8L17.5 7" />
        <path d="M10 11v5" />
        <path d="M14 11v5" />
      </svg>
    </span>
  );
}

function BatchPopover({
  batch,
  seconds,
}: {
  batch: StorageBatch;
  seconds: number;
}) {
  const executing = batch.status === "executing";
  const removeItem = useStorageStore((s) => s.removeItem);
  const executeNow = useStorageStore((s) => s.executeNow);
  const executingNow = useStorageStore((s) => s.executingNow);
  const cancelAndPause = useStorageStore((s) => s.cancelAndPause);
  const loading = useStorageStore((s) => s.loading);
  const error = useStorageStore((s) => s.error);
  return (
    <div className="lr-storage-trash-popover">
      <div className="lr-storage-trash-popover__header">
        <ClockCircleOutlined aria-hidden="true" />
        <strong>{executing ? "正在自动清理" : "自动清理即将生效"}</strong>
        {executing ? (
          <Spin size="small" />
        ) : (
          <span className="lr-storage-trash-popover__timer">
            剩余 {seconds} 秒
          </span>
        )}
      </div>
      <div className="lr-storage-trash-popover__summary">
        <strong>
          {batch.items.length} 条录像 · {batch.totalFiles} 个视频文件
        </strong>
        <strong>{size(batch.totalBytes)}</strong>
      </div>
      {!executing && (
        <div className="lr-storage-trash-popover__hint">
          倒计时结束后，以下录像将会被移动到系统回收站：
        </div>
      )}
      <div className="lr-storage-trash-popover__list" role="list">
        {batch.items.map((item) => {
          const fileName =
            item.primaryPath.split(/[\\/]/).pop() || item.primaryPath;
          const createdLabel = item.fileCreatedAt
            ? `创建时间 ${formatTime(item.fileCreatedAt)}`
            : `录制开始时间 ${formatTime(item.startedAt)}（未取得文件创建时间）`;
          return (
            <div
              key={item.recordingId}
              className="lr-storage-trash-popover__row"
              role="listitem"
            >
              <div className="lr-storage-trash-popover__row-main">
                <VideoCameraOutlined aria-hidden="true" />
                <div className="lr-storage-trash-popover__file">
                  <strong title={item.primaryPath}>{fileName}</strong>
                  <div className="lr-storage-trash-popover__meta">
                    <span>{createdLabel}</span>
                    <span>{size(item.sizeBytes)}</span>
                  </div>
                </div>
                <StorageActionButton
                  action="remove"
                  target={fileName}
                  disabled={executing}
                  loading={loading && !executing}
                  onClick={() => void removeItem(item.recordingId)}
                />
              </div>
              {item.files.length > 1 && (
                <details className="lr-storage-trash-popover__files">
                  <summary>查看同组文件（{item.files.length}）</summary>
                  <ul>
                    {item.files.map((file) => (
                      <li key={file.path}>
                        <span>{file.path}</span>
                        <strong>{size(file.sizeBytes)}</strong>
                      </li>
                    ))}
                  </ul>
                </details>
              )}
            </div>
          );
        })}
      </div>
      <div className="lr-storage-trash-popover__footer">
        {executing ? (
          <Typography.Text type="secondary">
            已经开始移动，不能取消；窗口会显示实际结果，尚未移动的文件会保留在原位置。
          </Typography.Text>
        ) : (
          <>
            {error && <Typography.Text type="danger">{error}</Typography.Text>}
            <div className="lr-storage-trash-popover__actions">
              <Button
                onClick={() => void cancelAndPause()}
                disabled={!batch.items.length || executingNow}
              >
                取消并暂停
              </Button>
              <Button
                type="primary"
                loading={executingNow}
                disabled={!batch.items.length || executingNow}
                onClick={() => void executeNow()}
              >
                立即执行
              </Button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

export function StorageTrashEntry() {
  const batch = useStorageStore((s) => s.batch);
  const init = useStorageStore((s) => s.init);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    init();
  }, [init]);
  useEffect(() => {
    if (!batch) setOpen(false);
  }, [batch]);
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [open]);
  if (!batch) return null;
  const executing = batch.status === "executing";
  const seconds = Math.max(0, Math.ceil(batch.remainingMs / 1000));
  const names = batch.items
    .slice(0, 3)
    .map((item) => item.primaryPath.split(/[\\/]/).pop() || item.primaryPath)
    .join("、");
  const label = executing
    ? `正在把 ${batch.items.length} 条录像移入系统回收站`
    : `即将自动移入系统回收站：${batch.items.length} 条录像（${names}${batch.items.length > 3 ? " 等" : ""}），剩余 ${seconds} 秒`;
  return (
    <Popover
      trigger={["click"]}
      placement="topRight"
      align={{ overflow: { shiftX: true, adjustY: true } }}
      open={open}
      onOpenChange={setOpen}
      classNames={{ root: "lr-storage-trash-overlay" }}
      arrow={false}
      content={<BatchPopover batch={batch} seconds={seconds} />}
    >
      <Button
        type="text"
        className="lr-statusbar__trash-entry"
        aria-label={label}
        aria-expanded={open}
        onKeyDown={(event) => {
          if (event.key === "Escape") setOpen(false);
        }}
      >
        {executing ? (
          <Spin size="small" aria-hidden="true" />
        ) : (
          <TrashRing remainingMs={batch.remainingMs} executing={false} />
        )}
      </Button>
    </Popover>
  );
}
