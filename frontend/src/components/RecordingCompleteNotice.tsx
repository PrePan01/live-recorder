import { CSSMotionList } from "@rc-component/motion";
import { exportClipRange } from "../api/clipQueue";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { App } from "antd";
import {
  useRecordingStore,
  type PendingClipExport,
} from "../stores/recordingStore";
import { useRoomStore } from "../stores/roomStore";
import { confirmRecordingKeep, exportRecordingClip } from "../api/recordings";
import { ApiError } from "../types/error";
import { describeError } from "../utils/error/errorMap";
import { failurePrimaryText } from "../utils/error/failureReason";
import {
  describeEndReason,
  isInterruptedEnd,
} from "../utils/recording/recordingEndReason";
import RecordingKeepConfirmModal from "./RecordingKeepConfirmModal";
import type { Recording } from "../types/recording";

export default function RecordingCompleteNotice() {
  const { notification } = App.useApp();
  const seenRef = useRef<Set<string>>(new Set());
  const completed = useRecordingStore((s) => s.completionNotice);
  const pendingConfirmQueue = useRecordingStore((s) => s.pendingConfirmQueue);
  const pendingClip = useRecordingStore((s) => s.pendingClipExport);
  const clearPendingClip = useRecordingStore((s) => s.clearPendingClipExport);
  const beginClipExport = useRecordingStore((s) => s.beginClipExport);
  const clipDoneQueue = useRecordingStore((s) => s.clipDoneQueue);
  const clearClipDoneQueue = useRecordingStore((s) => s.clearClipDoneQueue);
  const roomName = useRoomName();

  useEffect(() => {
    if (completed?.filePath && !seenRef.current.has(completed.id)) {
      const latest = completed;
      seenRef.current.add(latest.id);
      const name = roomName[latest.roomId] ?? latest.roomId;
      notification.info({
        key: `rec-complete-${latest.id}`,
        message: "录制完成",
        description: `已保存：${name}`,
        duration: 5,
        btn: (
          <span>
            <a
              onClick={() => {
                void useRecordingStore
                  .getState()
                  .openDirectory(latest.id)
                  .catch(() => undefined);
                notification.destroy(`rec-complete-${latest.id}`);
              }}
            >
              打开录像文件
            </a>
          </span>
        ),
      });
    }
  }, [completed, roomName, notification]);

  useEffect(() => {
    if (!clipDoneQueue.length) return;
    for (const rec of clipDoneQueue) {
      if (
        rec.state === "completed" &&
        (rec.pipelineStatus === "failed" || rec.pipelineStatus === "partial")
      ) {
        notification.warning({
          key: `clip-done-${rec.id}`,
          message:
            rec.pipelineStatus === "failed"
              ? "片段后处理失败"
              : "片段后处理部分完成",
          description: `${rec.streamTitle}：请查看后处理详情`,
          duration: 5,
        });
      } else if (rec.state === "completed") {
        notification.success({
          key: `clip-done-${rec.id}`,
          message: "片段已保存",
          description: rec.streamTitle,
          duration: 5,
          btn: (
            <span>
              <a
                onClick={() => {
                  void useRecordingStore
                    .getState()
                    .openDirectory(rec.id)
                    .catch(() => undefined);
                  notification.destroy(`clip-done-${rec.id}`);
                }}
              >
                打开录像文件
              </a>
            </span>
          ),
        });
      } else {
        notification.error({
          key: `clip-done-${rec.id}`,
          message: "片段导出失败",
          description: `${rec.streamTitle}：${failurePrimaryText(rec.failureReason)}`,
          duration: 5,
        });
      }
    }
    clearClipDoneQueue();
  }, [clipDoneQueue, notification, clearClipDoneQueue]);

  return (
    <>
      {createPortal(
        <CSSMotionList
          className="lr-keep-notice-stack"
          keys={pendingConfirmQueue.map((recording) => ({ key: recording.id, recording }))}
          motionName={window.matchMedia("(prefers-reduced-motion: reduce)").matches
            ? undefined
            : "lr-keep-motion"}
          motionDeadline={400}
        >
          {({ recording, visible, className }, ref) => (
            <div
              ref={ref}
              className={`lr-keep-row ${className ?? ""}`}
              inert={!visible}
              aria-hidden={!visible}
            >
              <div className="lr-keep-row-content">
                <RecordingKeepPrompt
                  recording={recording}
                  name={roomName[recording.roomId] ?? recording.roomId}
                  autoKeep={visible === true}
                />
              </div>
            </div>
          )}
        </CSSMotionList>,
        document.body,
      )}
      {pendingClip ? (
        <ClipExportConfirmModal
          key={
            pendingClip.queueRequestId ??
            `${pendingClip.recordingId}:${pendingClip.startSecond}:${pendingClip.endSecond}`
          }
          prompt={pendingClip}
          name={roomName[pendingClip.roomId] ?? pendingClip.roomId}
          onStarted={beginClipExport}
          onFinished={clearPendingClip}
        />
      ) : null}
    </>
  );
}

/** 每份录像独立维护输入和提交状态；响应晚于 SSE 时也只消费自己的队列项。 */
function RecordingKeepPrompt({
  recording,
  name,
  autoKeep,
}: {
  recording: Recording;
  name: string;
  autoKeep: boolean;
}) {
  const { message, notification } = App.useApp();
  useEffect(() => {
    notification.destroy(`rec-complete-${recording.id}`);
  }, [notification, recording.id]);
  const [confirming, setConfirming] = useState(false);
  const submitting = useRef(false);
  const [fileName, setFileName] = useState(() =>
    (recording.filePath?.split(/[\\/]/).pop() ?? "").replace(/\.[^.]+$/, ""),
  );
  const doKeep = async (keep: boolean) => {
    // 退场时节点仍挂载，已被 SSE 移出队列的录像不能再次提交。
    if (submitting.current || !useRecordingStore.getState().pendingConfirmQueue
      .some((item) => item.id === recording.id)) return;
    submitting.current = true;
    setConfirming(true);
    try {
      await confirmRecordingKeep(recording.id, keep, fileName);
      useRecordingStore.getState().clearPendingConfirm(recording.id);
    } catch {
      message.error("出现错误，请重试");
    } finally {
      submitting.current = false;
      setConfirming(false);
    }
  };
  return (
    <RecordingKeepConfirmModal
      open
      presentation="notification"
      autoKeep={autoKeep}
      name={name}
      endReasonText={describeEndReason(recording.endReason)}
      interruptedEnd={isInterruptedEnd(recording.endReason)}
      fileName={fileName}
      onFileNameChange={setFileName}
      confirming={confirming}
      onKeep={() => void doKeep(true)}
      onDiscard={() => void doKeep(false)}
      onCancel={() => {
        if (!submitting.current)
          useRecordingStore.getState().clearPendingConfirm(recording.id);
      }}
    />
  );
}

/** 导出选区的「录制完成」确认框：点保留才启动后台导出；关框/不保留=零动作取消。 */
function ClipExportConfirmModal({
  prompt,
  name,
  onStarted,
  onFinished,
}: {
  prompt: PendingClipExport;
  name: string;
  onStarted: (sourceRecordingId: string, clipRecordingId: string) => void;
  onFinished: () => void;
}) {
  const { message } = App.useApp();
  // 弹框按需挂载，文件名随挂载初始化，不会串上一次的输入。
  const [fileName, setFileName] = useState(prompt.defaultName);
  const [confirming, setConfirming] = useState(false);
  const submitting = useRef(false);
  const keep = async () => {
    if (submitting.current) return;
    submitting.current = true;
    setConfirming(true);
    try {
      if (prompt.queueRequestId) {
        await exportClipRange(
          prompt.recordingId,
          prompt.startSecond,
          prompt.endSecond,
          fileName.trim() || prompt.defaultName,
          prompt.queueRequestId,
        );
        message.success("已提交选区导出");
      } else {
        const res = await exportRecordingClip(
          prompt.recordingId,
          prompt.startSecond,
          prompt.endSecond,
          fileName.trim() || prompt.defaultName,
        );
        onStarted(prompt.recordingId, res.clip.id);
      }
      onFinished();
    } catch (error) {
      // 命名不合法等可修正错误：留在弹框让用户重输，不吞错。
      message.error(
        error instanceof ApiError
          ? describeError(error.code, error.message)
          : "片段导出失败，请重试",
      );
    } finally {
      submitting.current = false;
      setConfirming(false);
    }
  };
  return (
    <RecordingKeepConfirmModal
      open
      name={name}
      endReasonText={describeEndReason("clip_export")}
      interruptedEnd={false}
      fileName={fileName}
      onFileNameChange={setFileName}
      confirming={confirming}
      onKeep={() => void keep()}
      onDiscard={onFinished}
      onCancel={onFinished}
      closable
      autoKeep={false}
    />
  );
}

function useRoomName(): Record<string, string> {
  const rooms = useRoomStore((s) => s.rooms);
  return rooms.reduce<Record<string, string>>((acc, r) => {
    acc[r.id] = r.displayName;
    return acc;
  }, {});
}
