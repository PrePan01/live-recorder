import { fileUnavailable } from "./availability";
import { type ReactNode, type Dispatch, type SetStateAction } from "react";
import type { HistoryLayout } from "./historyLayout";
import type { Room } from "../../types/room";
import { Button, Popover, Space, Tag, Tooltip, Typography } from "antd";
import {
  CloudOutlined,
  EditOutlined,
  ExperimentOutlined,
  InfoCircleOutlined,
} from "@ant-design/icons";
import type { ColumnsType } from "antd/es/table";
import { ApiError } from "../../types/error";
import { describeError } from "../error/errorMap";
import { formatBytes } from "../format";
import { LiveRecordingSize } from "../../components/LiveRecordingSize";
import { IntegrityMark } from "../../pages/History/components/RecordingSymbols";
import { IntegrityTag } from "../../components/StatusTags";
import {
  RecordingCell,
  RecordingActions,
  RecordingStatusCell,
} from "../../pages/History/components/RecordingTableCells";
import {
  RecordingAvatar,
  RecordingTime,
  RecordingDuration,
  RecordingDanmaku,
} from "../../pages/History/components/RecordingIdentity";
import { describeEndReason, isInterruptedEnd } from "./recordingEndReason";
import {
  phaseOfUpload,
  uploadPhaseLabel,
  uploadPhaseText,
} from "../upload/uploadProgress";
import {
  describeUploadError,
  classifyUploadError,
} from "../upload/uploadError";
import type { Recording } from "../../types/recording";
import { recordingIntegrityLabel, recordingOutcome } from "./recordingOutcome";
import RecordingText from "../../pages/History/components/RecordingText";
import EditableRecordingTitle from "../../pages/History/components/EditableRecordingTitle";
import { QUALITY_LABEL } from "../../constant/recordingQualityConstants";
import { UPLOAD_VERIFY_PROGRESS } from "../../constant/uploadConstants";
import {
  HistoryUploadProgress,
  UploadProgressTag,
} from "../../components/UploadProgressTag";
import { openExternalUrl } from "./historyUtils";

type MessageApi = ReturnType<typeof import("antd").App.useApp>["message"];

function cell(render: (record: Recording) => ReactNode) {
  return (_: unknown, record: Recording) => (
    <RecordingCell record={record} render={render} />
  );
}

export interface RecordingColumnsDeps {
  roomLabel: (r: Recording) => string;
  roomsById: ReadonlyMap<string, Room>;
  openDirectory: (id: string) => Promise<unknown>;
  removeRecording: (id: string, recordOnly?: boolean) => Promise<unknown>;
  renameRecording: (id: string, title: string) => Promise<void>;
  message: MessageApi;
  handleManualUpload: (id: string) => Promise<unknown>;
  handleUploadErrorDetail: (recording: Recording) => void;
  setRenaming: Dispatch<SetStateAction<Recording | null>>;
  setRenameValue: Dispatch<SetStateAction<string>>;
  setPipelineRec: (recording: Recording) => void;
  retryUploadFor: (recordingId: string) => Promise<void>;
  openDanmakuPlayer: (r: Recording, atSecond?: number) => void;
}

export function createRecordingColumns(
  deps: RecordingColumnsDeps,
): (layout: HistoryLayout) => ColumnsType<Recording> {
  const {
    roomLabel,
    openDirectory,
    removeRecording,
    renameRecording,
    message,
    handleManualUpload,
    handleUploadErrorDetail,
    setRenaming,
    setRenameValue,
    setPipelineRec,
    retryUploadFor,
  } = deps;
  function quality(q: Recording["quality"], r: Recording) {
    if (!q) return "-";
    const label =
      r.platform === "youtube" && r.metadata?.source?.height
        ? `${r.metadata.source.height}p`
        : (QUALITY_LABEL[q] ?? q);
    const expected = r.expectedQuality;
    if (!expected || expected === q) return label;
    const hint = `设置默认清晰度为 ${QUALITY_LABEL[expected] ?? expected}，本次实际录制画质为 ${label}（该直播间未提供该档位，或当前账号未取得该清晰度权限）`;
    return (
      <Tooltip title={hint}>
        <span style={{ cursor: "help" }}>
          {label}{" "}
          <InfoCircleOutlined style={{ color: "#faad14", fontSize: 12 }} />
        </span>
      </Tooltip>
    );
  }
  function integrity(v: Recording["integrity"], r: Recording) {
    const outcome = recordingOutcome(r);
    const label = recordingIntegrityLabel(r, outcome);
    const error =
      r.integrityError ||
      (r.integrityState === "unverifiable"
        ? "环境或文件原因无法完成校验，可点校验重试"
        : r.integrityState === "failed"
          ? "校验失败，可点校验重试"
          : null);
    const failure = v === "failed" ? r.failureReason?.message : null;
    const content =
      outcome || error || failure ? (
        <Space orientation="vertical" size={4} style={{ maxWidth: 320 }}>
          {outcome ? (
            <Typography.Text
              type={
                (r.gapSummary?.totalMissingMs ?? r.missingMs ?? 0) > 0
                  ? "warning"
                  : "secondary"
              }
            >
              {outcome}
            </Typography.Text>
          ) : null}
          {error ? (
            <Typography.Text type="warning">{error}</Typography.Text>
          ) : null}
          {failure && failure !== error ? (
            <Typography.Text type="danger">{failure}</Typography.Text>
          ) : null}
        </Space>
      ) : null;
    return (
      <Popover content={content} trigger={["hover", "focus"]}>
        <span
          tabIndex={0}
          style={{
            display: "inline-flex",
            cursor: content ? "help" : undefined,
          }}
        >
          <IntegrityMark label={label} recording={r} />
          {label === "未知" ? (
            <Tag className="lr-recording-integrity-unknown">未知</Tag>
          ) : label === "完整" ? (
            <Tag color="green">完整</Tag>
          ) : label === "有中断" ? (
            <Tag color="warning">{label}</Tag>
          ) : (
            <IntegrityTag
              integrity={v}
              integrityState={r.integrityState ?? undefined}
              verifyQueuePosition={r.verifyQueuePosition}
              integrityError={r.integrityError}
              showTooltip={false}
            />
          )}
        </span>
      </Popover>
    );
  }
  function status(s: Recording["state"], r: Recording) {
    const reason = describeEndReason(r.endReason);
    const exporting = s === "processing" && r.progressPercent != null;
    const trashDetail = r.trash
      ? r.trash.status === "complete"
        ? `本地视频已移入系统回收站（${r.trash.movedFiles.length} 个文件）`
        : `部分视频已移入系统回收站（${r.trash.movedFiles.length} 个文件）`
      : null;
    const content =
      reason || exporting || trashDetail ? (
        <Space orientation="vertical" size={4} style={{ maxWidth: 320 }}>
          {trashDetail ? (
            <Typography.Text type="secondary">{trashDetail}</Typography.Text>
          ) : null}
          {exporting ? (
            <div
              className="pipeline-step-progress"
              aria-label={`片段导出进度 ${r.progressPercent}%`}
            >
              <div className="pipeline-step-progress-track">
                <span style={{ width: `${r.progressPercent}%` }} />
              </div>
              <Typography.Text className="pipeline-step-progress-percent">
                导出中 {r.progressPercent}%
              </Typography.Text>
            </div>
          ) : null}
          {reason ? (
            <Typography.Text
              type={isInterruptedEnd(r.endReason) ? "warning" : "secondary"}
            >
              {reason}
            </Typography.Text>
          ) : null}
        </Space>
      ) : null;
    return (
      <RecordingStatusCell
        state={s}
        availability={r.availability}
        trash={r.trash}
        detail={content}
      />
    );
  }
  function upload(u: Recording["upload"], r: Recording) {
    if (!u) {
      const canUpload =
        r.state === "completed" &&
        !!r.filePath &&
        !fileUnavailable(r) &&
        !r.trash;
      return (
        <Tooltip
          title={
            canUpload
              ? "点击上传到 OpenList"
              : r.availability === "checking"
                ? "正在检查录像文件状态，请稍候"
                : "录制未完成或文件不存在，无法上传"
          }
        >
          <span>
            <Button
              size="small"
              type="link"
              disabled={!canUpload}
              onClick={() => void handleManualUpload(r.id)}
            >
              上传
            </Button>
          </span>
        </Tooltip>
      );
    }
    if (u.transfer && ["queued", "running", "unconfirmed"].includes(u.status)) {
      return (
        <UploadProgressTag
          transfer={u.transfer}
          onOpen={() => setPipelineRec(r)}
        />
      );
    }
    if (u.status === "failed" && u.error?.includes("已变化")) {
      return (
        <Button size="small" type="link" onClick={() => setPipelineRec(r)}>
          核对文件与上传目标
        </Button>
      );
    }
    const info = classifyUploadError(u.error);
    const detail =
      (u.status === "failed" && u.error
        ? info.code === "UNKNOWN"
          ? "请检查网络、OpenList 服务和目标目录权限，再重试上传。"
          : info.action
        : describeUploadError(u.error)) ??
      (u.status === "running" && u.progress >= UPLOAD_VERIFY_PROGRESS
        ? uploadPhaseText(
            "verifying",
            u.progress,
            u.updatedAt ?? r.endedAt ?? r.startedAt,
          )
        : u.remotePath);
    const node =
      u.status === "running" ? (
        <HistoryUploadProgress
          label={uploadPhaseLabel(phaseOfUpload(u.progress), u.progress)}
          percent={u.progress}
        />
      ) : u.status === "failed" ? (
        u.error?.includes("源文件已删除") ? (
          <Tag color="red">文件缺失</Tag>
        ) : (
          <Space size={6} className="lr-history-retry">
            <Tag color="red">失败</Tag>
            <Button
              size="small"
              type="link"
              disabled={fileUnavailable(r)}
              onClick={() => void retryUploadFor(r.id)}
            >
              重试
            </Button>
            <Button
              size="small"
              type="link"
              onClick={() => handleUploadErrorDetail(r)}
            >
              查看
            </Button>
          </Space>
        )
      ) : (
        <Tag color={u.status === "ok" ? "green" : "default"}>
          {u.status === "ok"
            ? "成功"
            : u.status === "cancelled"
              ? "已取消"
              : u.error
                ? "等待重试"
                : "排队"}
        </Tag>
      );
    if (u.status === "ok" && u.remotePath) {
      return (
        <Popover
          trigger="hover"
          content={
            <Typography.Link
              href={u.remotePath}
              target="_blank"
              rel="noopener noreferrer"
              onClick={(e) => {
                e.preventDefault();
                if (u.remotePath) openExternalUrl(u.remotePath);
              }}
            >
              {u.remotePath}
            </Typography.Link>
          }
        >
          <span style={{ cursor: "pointer" }}>{node}</span>
        </Popover>
      );
    }
    return detail ? (
      <Tooltip title={detail}>
        <span style={{ cursor: "help" }}>{node}</span>
      </Tooltip>
    ) : (
      node
    );
  }
  function times(r: Recording) {
    return (
      <div className="lr-history-times">
        <RecordingTime value={r.startedAt} />
        <RecordingTime value={r.endedAt} end />
      </div>
    );
  }
  function states(r: Recording) {
    return (
      <div className="lr-history-status">
        {status(r.state, r)}
        <div className="lr-history-integrity">{integrity(r.integrity, r)}</div>
      </div>
    );
  }
  const identity = cell((r) => {
    const name = roomLabel(r);
    return (
      <div className="lr-history-identity">
        <RecordingAvatar
          platform={r.platform}
          roomId={r.roomId}
          avatarUrl={deps.roomsById.get(r.roomId)?.avatarUrl}
          name={name}
        />
        <div className="lr-history-names">
          <div className="lr-history-title-cell">
            <EditableRecordingTitle
              id={r.id}
              title={r.streamTitle}
              onSave={renameRecording}
            />
            <Button
              size="small"
              type="text"
              aria-label="编辑录制标题"
              icon={<EditOutlined />}
              onClick={() => {
                setRenaming(r);
                setRenameValue(r.streamTitle);
              }}
            />
          </div>
          <RecordingText roomName>{`- ${name}`}</RecordingText>
        </div>
      </div>
    );
  });
  const media = cell((r) => (
    <>
      <RecordingDuration ms={r.metadata?.durationMs} />
      <div className="lr-history-spec">
        <span>{quality(r.quality, r)}</span>
        {r.state === "recording" || r.state === "reconnecting" ? (
          <LiveRecordingSize recordingId={r.id} fallbackBytes={r.fileSizeBytes} />
        ) : (
          formatBytes(r.fileSizeBytes)
        )}
      </div>
    </>
  ));
  const extras = cell((r) => (
    <div className="lr-history-extras-rows">
      <RecordingDanmaku recording={r} />
      <div className="lr-history-upload">
        <CloudOutlined />
        {upload(r.upload, r)}
      </div>
    </div>
  ));
  const actions = cell((r) => (
    <RecordingActions
      playDisabled={
        r.state !== "completed" ||
        !r.filePath ||
        fileUnavailable(r) ||
        !!r.trash
      }
      directoryDisabled={
        !r.filePath ||
        r.availability === "offline" ||
        r.trash?.status === "complete"
      }
      recordOnly={r.recordOnly}
      fileMissing={r.availability === "deleted"}
      trashed={!!r.trash}
      deleteDisabled={
        (!r.filePath && !r.recordOnly) ||
        r.state === "recording" ||
        r.state === "reconnecting" ||
        r.state === "processing" ||
        (r.state === "completed" &&
          !r.recordOnly &&
          (r.availability === "offline" ||
            r.availability === "unknown" ||
            r.availability === "checking"))
      }
      onPlay={() => deps.openDanmakuPlayer(r)}
      onOpenDirectory={() =>
        void openDirectory(r.id).catch((e) =>
          message.error(
            e instanceof ApiError
              ? describeError(e.code, e.message, r.platform)
              : "无法打开目录",
          ),
        )
      }
      onDelete={() =>
        void removeRecording(r.id, r.recordOnly).catch((e) =>
          message.error(
            e instanceof ApiError
              ? describeError(e.code, e.message, r.platform)
              : "删除失败",
          ),
        )
      }
    >
      <Button
        size="small"
        type="link"
        icon={<ExperimentOutlined />}
        disabled={
          !r.filePath ||
          r.state === "recording" ||
          r.state === "reconnecting" ||
          !!r.trash
        }
        onClick={() => setPipelineRec(r)}
      >
        {r.pipelineStatus === "failed" ? (
          <span className="lr-history-recover">
            继续<span>处理</span>
          </span>
        ) : (r.pipelineStatus == null || r.pipelineStatus === "not_required") &&
          (r.endReason === "interrupted" ||
            r.endReason === "service_restart") ? (
          <span className="lr-history-recover">
            处理<span>已录部分</span>
          </span>
        ) : (
          "管线"
        )}
      </Button>
    </RecordingActions>
  ));

  const time = cell(times);
  const state = cell(states);
  // Keep the cell renderers stable when columns change width or move.
  return (layout) => {
    const inlineTime = layout.time === 0;
    const stacked = layout.status === 0;
    const columns: ColumnsType<Recording> = [
      {
        title: inlineTime ? "标题 / 直播间 / 录制时间" : "标题 / 直播间",
        key: "room",
        width: layout.room,
        minWidth: inlineTime ? layout.room : 180,
        render: (value, r) => (
          <>
            {identity(value, r)}
            {inlineTime && time(value, r)}
          </>
        ),
      },
      {
        title: "录制时间",
        key: "time",
        width: layout.time,
        minWidth: layout.time,
        shouldCellUpdate: (next, prev) =>
          next.startedAt !== prev.startedAt || next.endedAt !== prev.endedAt,
        render: time,
      },
      {
        title: stacked ? (
          <>
            状态 / 完整性
            <br />
            时长 / 清晰度 / 大小
          </>
        ) : (
          "时长 / 清晰度 / 大小"
        ),
        key: "media",
        className: stacked ? "lr-history-state-cell" : undefined,
        width: layout.media,
        minWidth: Math.min(layout.media, 160),
        render: (value, r) => (
          <>
            {stacked && state(value, r)}
            {media(value, r)}
          </>
        ),
      },
      {
        title: "状态 / 完整性",
        key: "status",
        className: "lr-history-state-cell",
        width: layout.status,
        minWidth: layout.status,
        shouldCellUpdate: (next, prev) => next !== prev,
        render: state,
      },
      {
        title: "弹幕 / 上传状态",
        key: "extras",
        width: layout.extras,
        className: "lr-history-extras",
        minWidth: layout.extras,
        render: extras,
      },
      {
        title: "操作",
        key: "actions",
        width: layout.actions,
        fixed: "right",
        render: actions,
      },
    ];
    return columns.filter((column) => column.width !== 0);
  };
}
