import { create } from 'zustand';
import type { DanmakuStatus } from '../types/danmaku';

interface DanmakuState {
  /** 各录制的弹幕采集状态（SSE danmaku:status 与读取口快照共写）。 */
  statusByRecording: Record<string, DanmakuStatus>;
  applyStatus: (status: DanmakuStatus) => void;
}

export const useDanmakuStore = create<DanmakuState>((set) => ({
  statusByRecording: {},
  applyStatus(status) {
    set((state) => ({
      statusByRecording: { ...state.statusByRecording, [status.recordingId]: status },
    }));
  },
}));

export function selectDanmakuStatus(
  state: { statusByRecording: Record<string, DanmakuStatus> },
  recordingId: string | undefined,
  snapshot?: DanmakuStatus,
): DanmakuStatus | null {
  if (!recordingId) return null;
  const event = state.statusByRecording[recordingId];
  // since=0 是读取无采集器的录像时返回的占位状态。
  if (snapshot?.recordingId === recordingId && snapshot.since > (event?.since ?? 0)) return snapshot;
  return event?.since ? event : null;
}

/** 预览连接成功仅表示可以观看。只有录制采集器能确认弹幕正在保存。 */
export function previewDanmakuStatusText(
  recording: DanmakuStatus | null,
  preview: DanmakuStatus | null,
): string | undefined {
  if (!recording && (!preview || preview.state === 'collecting')) return undefined;
  const state = recording?.state ?? preview?.state;
  switch (state) {
    case 'connecting':
      return '弹幕连接中';
    case 'collecting':
      return '弹幕保存中';
    case 'reconnecting':
      return '弹幕重连中';
    default:
      return '弹幕暂不可用';
  }
}
