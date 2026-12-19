import { useDisplayClock } from "../hooks/useDisplayClock";
import {
  cloudSummary,
  liveSpeed,
  transferView,
} from "../utils/upload/transfer";
import { formatBytes } from "../utils/format";
import { useExitWait, cancelWait } from "../stores/uploadExitStore";
import { UploadActions } from "./UploadActions";
import { classifyUploadError } from "../utils/upload/uploadError";
import { useEffect, useState } from "react";
import { Badge, Button, Popover } from "antd";
import { FieldTimeOutlined } from "@ant-design/icons";
import { selectVisibleTasks, useTasksStore } from "../stores/tasksStore";
import { useServiceStore } from "../stores/serviceStore";
import { useRecordingStore } from "../stores/recordingStore";
import { usePipelineStore } from "../stores/pipelineStore";
import { useUploadStore } from "../stores/uploadStore";
import { useDiagnosticStore } from "../stores/diagnosticStore";
import type { TaskItem } from "../types/tasks";
import { pipelineStepText } from "../utils/pipelineStepText";
import { encoderLabel } from "../utils/encoderText";

const KIND_LABEL: Record<TaskItem["kind"], string> = {
  clip: "片段导出",
  pipeline: "后处理",
  upload: "上传",
  export: "诊断导出",
};

const STATE_LABEL: Record<TaskItem["state"], string> = {
  completed: "完成",
  failed: "失败",
  partial: "部分完成",
  cancelled: "已取消",
  unavailable: "任务已移除",
  queued: "排队中",
  exporting: "导出中",
  post_processing: "后处理中",
};

function stageText(task: TaskItem): string {
  if (task.kind === "clip" && task.state === "post_processing") return "后处理";
  return KIND_LABEL[task.kind];
}

function stateText({ kind, state, error }: TaskItem): string {
  if (kind === "upload" && state === "failed") {
    const info = classifyUploadError(error);
    return info.code === "UNKNOWN" ? "上传失败，请查看录制历史" : info.action;
  }
  if (error) return error;
  return Object.hasOwn(STATE_LABEL, state) ? STATE_LABEL[state] : "进行中";
}

function getCloudLabel(uploads: TaskItem[]): string | null {
  const transfers = uploads.flatMap(({ transfer }) =>
    transfer?.phase === "cloud" ? [transfer] : [],
  );
  if (!transfers.length) {
    const verifying = uploads.some((t) => t.transfer?.phase === "verifying");
    return verifying ? "确认中" : null;
  }

  const summary = cloudSummary(transfers);
  if (!summary) return "云端处理中";
  return summary.percent === 100 ? "确认中" : `云端${summary.percent}%`;
}

function TaskCard({ task }: { task: TaskItem }) {
  const view =
    task.transfer && task.state !== "unavailable"
      ? transferView(task.transfer, undefined, "popover")
      : null;
  const percent = view
    ? view.percent
    : typeof task.progressPercent === "number"
      ? Math.max(0, Math.min(100, task.progressPercent))
      : null;
  return (
    <div className="lr-task-card" data-testid="task-card">
      <div className="lr-task-card__title">{task.title}</div>
      {task.actualEncoder ? (
        <div className="lr-task-card__encoder">
          编码方式：{encoderLabel(task.actualEncoder)}
          {task.fallbackReason ? `（${task.fallbackReason}）` : ""}
        </div>
      ) : null}
      <div className="lr-task-card__status">
        <span className="lr-task-card__state">
          {view?.label ?? stateText(task)}
          {!view && percent != null ? `（${Math.round(percent)}%）` : ""}
        </span>
        <span className="lr-task-card__stage">
          {stageText(task)}
          {task.step ? ` - ${pipelineStepText(task.step)}` : ""}
        </span>
      </div>
      {view?.description && (
        <div className="lr-task-card__encoder">{view.description}</div>
      )}
      {percent != null ? (
        <div className="lr-task-card__progress">
          <div
            className="lr-task-card__fill"
            style={{ width: `${percent}%` }}
          />
        </div>
      ) : null}
      {task.kind === "upload" &&
        ["running", "queued", "failed", "unconfirmed"].includes(task.state) && (
          <div className="lr-task-card__actions">
            <UploadActions
              id={task.id}
              status={task.state as import("../api/openlist").UploadStatus}
              error={task.error ?? null}
            />
          </div>
        )}
    </div>
  );
}

export function TaskProgressEntry() {
  const waiting = useExitWait((s) => s.waiting);
  const active = useTasksStore((state) => state.active);
  useDisplayClock(
    active.some(
      (t) =>
        t.transfer &&
        ["sending", "cloud", "verifying", "retrying"].includes(
          t.transfer.phase,
        ),
    ),
  );
  const grace = useTasksStore((state) => state.grace);
  const refresh = useTasksStore((state) => state.refresh);
  const scheduleRefresh = useTasksStore((state) => state.scheduleRefresh);
  const [open, setOpen] = useState(false);

  const tasks = selectVisibleTasks({ active, grace });

  useEffect(() => {
    const refreshVisible = () => {
      if (document.visibilityState !== "hidden") void refresh();
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") return;
      useTasksStore.getState().pruneGrace(Date.now());
      refreshVisible();
    };
    refreshVisible();
    document.addEventListener("visibilitychange", onVisibilityChange);
    const unsubs = [
      useRecordingStore.subscribe(() => void scheduleRefresh()),
      usePipelineStore.subscribe(() => void scheduleRefresh()),
      useUploadStore.subscribe(() => void scheduleRefresh()),
      useDiagnosticStore.subscribe(() => void scheduleRefresh()),
    ];
    let wasConnected = useServiceStore.getState().sseConnected;
    const unsubConn = useServiceStore.subscribe((state) => {
      if (state.sseConnected && !wasConnected) refreshVisible(); // 重连校准（断线期间不冻结）
      wasConnected = state.sseConnected;
    });
    const poll = setInterval(refreshVisible, 1200);
    return () => {
      clearInterval(poll);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      for (const unsub of unsubs) unsub();
      unsubConn();
    };
  }, [refresh, scheduleRefresh]);

  const cancelButton = waiting ? (
    <Button
      size="small"
      title="上传完成后将自动退出"
      onClick={() => void cancelWait()}
    >
      取消自动退出
    </Button>
  ) : null;
  if (tasks.length === 0) return cancelButton;
  const uploads = active.filter((t) => t.kind === "upload");
  const speed = uploads.reduce((sum, t) => sum + liveSpeed(t.transfer), 0);
  const cloudLabel = getCloudLabel(uploads);
  const offline =
    uploads.length > 0 && uploads.every((t) => t.transfer?.phase === "offline");

  return (
    <>
      {cancelButton}
      <Popover
        trigger="click"
        placement="topRight"
        open={open}
        onOpenChange={setOpen}
        arrow={false}
        title={<div className="lr-task-progress__title">任务进度</div>}
        content={
          <div className="lr-task-progress__list">
            {tasks.map((task) => (
              <TaskCard key={task.id} task={task} />
            ))}
          </div>
        }
      >
        <Badge count={tasks.length} size="small" offset={[-4, 4]}>
          <Button
            type="text"
            aria-label="任务进度"
            icon={<FieldTimeOutlined className="lr-task-progress__icon" />}
            className={
              "lr-task-progress__trigger" +
              (uploads.length ? " has-uploads" : "")
            }
          >
            {uploads.length > 0 ? (
              <span>
                {offline ? "等待网络" : "上传"} {uploads.length}
                {speed > 0 && (
                  <span className="lr-upload-speed">
                    （{formatBytes(speed)}/s）
                  </span>
                )}
                {cloudLabel && <span>({cloudLabel})</span>}
              </span>
            ) : null}
          </Button>
        </Badge>
      </Popover>
    </>
  );
}
