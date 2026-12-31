import type { useSegmentExport } from "../../hooks/useSegmentExport";
import { type ReactNode } from "react";
import type { RecordingGap, RecordingMarker } from "../../types/recording";
import type { PreviewTimelineGesture } from "../../utils/error/previewDiagnostics";

import { type RecordingTrackMode } from "../../utils/timeline/recordingTimeline";

export type RecordingTrackProps = {
  frameId?: string;
  heatmapId?: string;
  previewToken?: string;
  elapsedSeconds: number;
  /** 文件回放使用真实时长，选区调整不跳播。 */
  mode?: RecordingTrackMode;
  seekDisabled?: boolean;
  toolbar?: ReactNode;
  /** 标记列表随时间轴共同展开和收起。 */
  children?: ReactNode;
  markers: RecordingMarker[];
  editable?: boolean;
  busy?: boolean;
  onAdd?: (text: string, positionSeconds: number) => Promise<void>;
  onQuickAdd?: () => void;
  addingMarker?: boolean;
  quickAddDisabled?: boolean;
  quickAddTitle?: string;
  onEdit?: (id: string, text: string) => Promise<void>;
  onMove?: (id: string, positionSeconds: number, endPositionSeconds?: number) => Promise<void>;
  onDelete?: (id: string) => Promise<void>;
  markerPositionSecond?: number;
  getMarkerPosition?: () => Promise<number>;
  segmentActions?: ReactNode;
  segmentExport?: ReturnType<typeof useSegmentExport>;
  segmentExportDisabled?: boolean;
  temporarySegment?: [number,number] | null;
  rangeSelection?: [number,number] | null;
  showRangeNudge?: boolean;
  /** 临时选区直接导出，不保存为标记。 */
  onExport?: (start: number, end: number) => void;
  selectionDisabled?: boolean;
  onSelectionChange?: (active: boolean) => void;
  onSaveRange?: (start:number,end:number) => Promise<void>;
  onCancelRange?: () => void;
  onCollapsedChange?: (collapsed: boolean) => void;
  onSeekIntent?: (second: number) => void;
  onTimelineGesture?: (gesture: PreviewTimelineGesture) => void;
  onSeekCommit?: (target: number | "live", indicatorSecond?: number) => void;
  onReturnToLive?: () => void;
  returnToLiveTitle?: string;
  externalPlayheadKeyboard?: boolean;
  previewPlayheadTitle?: string;
  previewMode?: "live" | "history";
  previewSecond?: number;
  previewLoading?: boolean;
  seekHint?: string;
  /** 中断缺口（缺口标记层）：positionMs=拼接位、尾缺=片尾处；无位缺口不画（不伪造位置）。 */
  gaps?: RecordingGap[];
};
