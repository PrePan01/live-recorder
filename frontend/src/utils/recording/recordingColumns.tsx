import type { Dispatch, SetStateAction } from "react";
import type { ReactNode } from "react";
import {
  Button,
  Popover,
  Progress,
  Space,
  Tag,
  Tooltip,
  Typography,
} from "antd";
import {
  EditOutlined,
  ExperimentOutlined,
  InfoCircleOutlined,
} from "@ant-design/icons";
import type { ColumnsType } from "antd/es/table";
import { ApiError } from "../../types/error";
import { failurePrimaryText } from "../error/failureReason";
import { describeError } from "../error/errorMap";
import { formatBytes, formatDurationChineseMs, formatTime } from "../format";
import { IntegrityTag } from "../../components/StatusTags";
import {
  RecordingActions,
  RecordingStatusCell,
} from "../../pages/History/components/RecordingTableCells";
import { PlatformLogoTag } from "../../components/PlatformLogo";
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
import GapDetail from "../../pages/History/components/GapDetail";
import EditableRecordingTitle from "../../pages/History/components/EditableRecordingTitle";
import { QUALITY_LABEL } from "../../constant/recordingQualityConstants";
import { UPLOAD_VERIFY_PROGRESS } from "../../constant/uploadConstants";
import { UploadProgressTag } from "../../components/UploadProgressTag";
import { openExternalUrl } from "./historyUtils";

type MessageApi = ReturnType<typeof import("antd").App.useApp>["message"];

export interface RecordingColumnsDeps {
  roomLabel: (r: Recording) => ReactNode;
  openDirectory: (id: string) => Promise<unknown>;
  removeRecording: (id: string) => Promise<unknown>;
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

export function buildRecordingColumns(
  deps: RecordingColumnsDeps,
): ColumnsType<Recording> {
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
  return [
    {
      title: "直播间",
      dataIndex: "roomId",
      width: 200,
      ellipsis: true,
      render: (_id: string, r) => (
        <div
          style={{ display: "flex", alignItems: "center", gap: 4, minWidth: 0 }}
        >
          <PlatformLogoTag platform={r.platform} />
          <Typography.Text ellipsis style={{ flex: 1, minWidth: 0 }}>
            {roomLabel(r)}
          </Typography.Text>
        </div>
      ),
    },
    {
      title: "标题",
      dataIndex: "streamTitle",
      width: 320,
      ellipsis: true,
      render: (t: string, r) => (
        <div className="lr-history-title-cell">
          <EditableRecordingTitle
            id={r.id}
            title={t}
            onSave={renameRecording}
          />
          <Button
            size="small"
            type="text"
            icon={<EditOutlined />}
            onClick={() => {
              setRenaming(r);
              setRenameValue(r.streamTitle);
            }}
          />
        </div>
      ),
    },
    { title: "开始", dataIndex: "startedAt", width: 120, render: formatTime },
    { title: "结束", dataIndex: "endedAt", width: 120, render: formatTime },
    {
      title: "时长",
      width: 145,
      render: (_, r) =>
        // 可播真值优先：墙钟跨度含无数据时段会虚高；老数据无 metadata 时标注占位，不回退墙钟。
        r.metadata?.durationMs != null
          ? formatDurationChineseMs(r.metadata.durationMs)
          : "—",
    },
    {
      title: "清晰度",
      dataIndex: "quality",
      width: 70,
      render: (q: string | null, r: Recording) => {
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
      },
    },
    {
      title: "完整性",
      dataIndex: "integrity",
      width: 70,
      render: (v: Recording["integrity"], r) => {
        const outcome = recordingOutcome(r);
        const label = recordingIntegrityLabel(r);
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
                display: "inline-block",
                cursor: content ? "help" : undefined,
              }}
            >
              {label === "未知" ? (
                <Tag className="lr-recording-integrity-unknown">未知</Tag>
              ) : label === "完整" ? (
                <Tag color="green">完整</Tag>
              ) : label === "已校验，有中断" ? (
                <Tag color="warning">已校验，有中断</Tag>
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
      },
    },
    {
      title: "状态",
      dataIndex: "state",
      width: 70,
      render: (s, r) => {
        const reason = describeEndReason(r.endReason);
        const exporting = s === "processing" && r.progressPercent != null;
        const content =
          reason || exporting ? (
            <Space orientation="vertical" size={4} style={{ maxWidth: 320 }}>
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
        return <RecordingStatusCell state={s} detail={content} />;
      },
    },
    {
      title: "大小",
      dataIndex: "fileSizeBytes",
      width: 95,
      render: (v: number) => formatBytes(v),
    },
    {
      title: "上传状态",
      dataIndex: "upload",
      width: 150,
      render: (u: Recording["upload"], r: Recording) => {
        if (!u) {
          const canUpload = r.state === "completed" && !!r.filePath;
          return (
            <Tooltip
              title={
                canUpload
                  ? "点击上传到 OpenList"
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
        if (u.transfer && ['queued','running','unconfirmed'].includes(u.status)) {
          return <UploadProgressTag transfer={u.transfer} onOpen={() => setPipelineRec(r)} />;
        }
        if (u.status === "failed" && u.error?.includes("已变化")) {
          return <Button size="small" type="link" onClick={() => setPipelineRec(r)}>
            核对文件与上传目标
          </Button>;
        }
        const info = classifyUploadError(u.error);
        const detail =
          (u.status === "failed" && u.error
            ? info.code==="UNKNOWN"?"请检查网络、OpenList 服务和目标目录权限，再重试上传。":info.action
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
            <Space size={4}>
              <Tag color="processing">
                {uploadPhaseLabel(phaseOfUpload(u.progress), u.progress)}
              </Tag>
              <Progress
                percent={u.progress}
                size="small"
                style={{ width: 56 }}
              />
            </Space>
          ) : u.status === "failed" ? (
            u.error?.includes("源文件已删除") ? (
              <Tag color="red">源文件已删除</Tag>
            ) : (
              <Space size={4}>
                <Tag color="red">失败</Tag>
                <Button
                  size="small"
                  type="link"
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
            <Tag
              color={
                u.status === "ok"
                  ? "green"
                  : u.status === "cancelled"
                    ? "default"
                    : "default"
              }
            >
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
      },
    },
    {
      title: "录制异常",
      dataIndex: "failureReason",
      width: 180,
      render: (f: Recording["failureReason"], r: Recording) => {
        const gap = r.gapSummary ?? {
          gapCount: r.gapCount ?? 0,
          totalMissingMs: r.missingMs ?? 0,
          estimated: true,
        };
        if (
          !f &&
          !(gap && (gap.gapCount > 0 || gap.totalMissingMs > 0)) &&
          !r.systemSleepInterrupted
        )
          return "-";
        return (
          <Space direction="vertical" size={0}>
            {f ? (
              <Typography.Text type="danger">
                {failurePrimaryText(f)}
              </Typography.Text>
            ) : null}
            {r.systemSleepInterrupted &&
            f?.code !== "SYSTEM_SLEEP_INTERRUPTED" ? (
              <Typography.Text type="warning">
                系统休眠，录制中断
              </Typography.Text>
            ) : null}
            {gap && (gap.gapCount > 0 || gap.totalMissingMs > 0) ? (
              <GapDetail
                recordingId={r.id}
                recordingStartedAt={r.startedAt}
                platform={r.platform}
                missingMs={gap.totalMissingMs}
                gapCount={gap.gapCount}
                estimated={gap.estimated}
                onLocate={
                  r.state === "completed" && r.filePath
                    ? (sec) => deps.openDanmakuPlayer(r, sec)
                    : undefined
                }
              />
            ) : null}
          </Space>
        );
      },
    },
    {
      title: "操作",
      width: 180,
      fixed: "right",
      render: (_, r) => (
        <RecordingActions
          playDisabled={r.state !== "completed" || !r.filePath}
          directoryDisabled={!r.filePath}
          deleteDisabled={
            !r.filePath || r.state === "recording" || r.state === "reconnecting"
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
            void removeRecording(r.id).catch((e) =>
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
              r.state === "reconnecting"
            }
            onClick={() => setPipelineRec(r)}
          >
            {r.pipelineStatus === "failed"
              ? "继续处理"
              : (r.pipelineStatus == null ||
                    r.pipelineStatus === "not_required") &&
                  (r.endReason === "interrupted" ||
                    r.endReason === "service_restart")
                ? "处理已录部分"
                : "管线"}
          </Button>
        </RecordingActions>
      ),
    },
  ];
}
