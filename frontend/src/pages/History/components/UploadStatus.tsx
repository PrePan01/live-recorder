import { useEffect, useState } from "react";
import { App, Button, Progress, Space, Tag, Tooltip, Typography } from "antd";
import { fetchUploads, uploadRecording } from "../../../api/openlist";
import type { UploadJob } from "../../../api/openlist";
import { describeError } from "../../../utils/error/errorMap";
import { ApiError } from "../../../types/error";
import { formatRelative } from "../../../utils/format";
import { useShallow } from "zustand/react/shallow";
import { useServiceStore } from "../../../stores/serviceStore";
import { useUploadStore } from "../../../stores/uploadStore";
import {
  describeUploadError,
  classifyUploadError,
} from "../../../utils/upload/uploadError";
import {
  phaseOfUpload,
  uploadPhaseLabel,
  uploadPhaseText,
} from "../../../utils/upload/uploadProgress";
import { UploadActions } from "../../../components/UploadActions";
import {
  transferView,
  redactUploadError,
} from "../../../utils/upload/transfer";
import { bridge } from "../../../stores/bootStore";

const STATUS_COLOR: Record<string, string> = {
  unconfirmed: "orange",
  queued: "default",
  running: "processing",
  ok: "green",
  failed: "red",
  cancelled: "default",
};

const STATUS_TEXT: Record<UploadJob["status"], string> = {
  unconfirmed: "待确认",
  queued: "等待上传",
  running: "上传中",
  ok: "已上传",
  failed: "上传失败",
  cancelled: "已取消",
};

export default function UploadStatus({ recordingId }: { recordingId: string }) {
  const { message } = App.useApp();
  const [loading, setLoading] = useState(false);
  const jobs = useUploadStore(
    useShallow((s) => s.jobs.filter((j) => j.recordingId === recordingId)),
  );

  useEffect(() => {
    let disposed = false;
    const refresh = () =>
      void fetchUploads(1, recordingId)
        .then((list) => {
          if (!disposed)
            list.forEach((job) => useUploadStore.getState().upsert(job));
        })
        .catch(() => {
          if (!disposed) message.error("上传列表加载失败");
        });
    refresh();
    const visible = () => {
      if (document.visibilityState === "visible") refresh();
    };
    document.addEventListener("visibilitychange", visible);
    const off = useServiceStore.subscribe((current, previous) => {
      if (current.sseConnected && !previous.sseConnected) refresh();
    });
    return () => {
      document.removeEventListener("visibilitychange", visible);
      off();
      disposed = true;
    };
  }, [recordingId, message]);

  // 99%（云端收尾）阶段实时刷新等待时长，避免进度停在 99 看起来卡死（PrePan：上传卡 99 无状态）。
  const [, setTick] = useState(0);
  useEffect(() => {
    if (
      loading ||
      !jobs.some((j) => j.status === "running" || j.status === "queued")
    )
      return;
    const timer = setInterval(() => {
      // 仅在有在役任务且前台时滴答（进度文案无人看时不必每秒重渲）。
      if (document.visibilityState !== "visible") return;
      setTick((t) => t + 1);
    }, 1000);
    return () => clearInterval(timer);
  }, [loading, jobs]);

  if (jobs.length === 0) {
    return (
      <Space orientation="vertical" size={8} className="pipeline-upload-empty">
        <Typography.Paragraph type="secondary" style={{ margin: 0 }}>
          该录制暂无上传任务。
        </Typography.Paragraph>
        <Button
          size="small"
          type="primary"
          className="pipeline-upload-action"
          loading={loading}
          onClick={() => {
            setLoading(true);
            void uploadRecording(recordingId)
              .then((job) => {
                message.success("已触发上传");
                useUploadStore.getState().upsert(job);
              })
              .catch((e) =>
                message.error(
                  e instanceof ApiError
                    ? describeError(e.code, e.message)
                    : "上传失败",
                ),
              )
              .finally(() => setLoading(false));
          }}
        >
          手动上传
        </Button>
      </Space>
    );
  }

  return (
    <Space orientation="vertical" className="pipeline-upload-list" size={10}>
      {jobs.map((j) => {
        const view = j.transfer ? transferView(j.transfer) : null;
        const error = redactUploadError(j.error ?? "");
        return (
          <div
            key={j.id}
            className={`pipeline-upload-job pipeline-upload-${j.status}`}
          >
            <div className="pipeline-upload-topline">
              <Tag color={STATUS_COLOR[j.status]}>
                {view?.label ?? STATUS_TEXT[j.status]}
              </Tag>
              {j.status === "running" &&
              (!view || view.percent !== undefined) ? (
                <Progress
                  percent={view?.percent ?? j.progress}
                  status="active"
                  size="small"
                  style={{ width: 140 }}
                />
              ) : null}
              {view ? (
                <Typography.Text type="secondary">
                  {view.description}
                </Typography.Text>
              ) : j.status === "running" ? (
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                  {uploadPhaseLabel(phaseOfUpload(j.progress), j.progress)} ·{" "}
                  {uploadPhaseText(
                    phaseOfUpload(j.progress),
                    j.progress,
                    j.updatedAt,
                  )}
                </Typography.Text>
              ) : null}
              {j.status === "ok" && j.remotePath ? (
                <Tooltip
                  title={j.remotePath}
                  styles={{
                    root: { maxWidth: "min(560px, 85vw)" },
                    container: {
                      overflowWrap: "anywhere",
                      maxHeight: "55vh",
                      overflowY: "auto",
                    },
                  }}
                >
                  <Typography.Link
                    className="pipeline-upload-path"
                    href={j.remotePath}
                    target="_blank"
                    rel="noopener noreferrer"
                    ellipsis
                    onClick={(e) => {
                      // Tauri webview 内 <a target=_blank> 不会打开外部浏览器，改由原生 shell 打开。
                      e.preventDefault();
                      const url = j.remotePath;
                      if (!url) return;
                      void bridge.openPath(url).catch(() => {
                        window.open(url, "_blank", "noopener,noreferrer");
                      });
                    }}
                  >
                    {j.remotePath}
                  </Typography.Link>
                </Tooltip>
              ) : null}
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                {formatRelative(j.updatedAt)}
              </Typography.Text>
              <UploadActions id={j.id} status={j.status} error={j.error} />
            </div>
            {error && j.status !== "queued" ? (
              <div>
                {j.status === "failed" && (
                  <Typography.Text type="danger">
                    {classifyUploadError(error).code === "UNKNOWN"
                      ? "上传未完成，请检查网络和目标目录后重试。"
                      : describeUploadError(error)}
                  </Typography.Text>
                )}
                <details>
                  <summary>详情</summary>
                  <Typography.Text copyable>{error}</Typography.Text>
                </details>
              </div>
            ) : null}
          </div>
        );
      })}
    </Space>
  );
}
