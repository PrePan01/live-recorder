import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { LOCAL_STORAGE_KEYS } from "../constant/storageKeys";
import type { RecordingGap, RecordingMarker } from "../types/recording";
import RecordingTrack from "./RecordingTrack";
import type { RecordingTrackProps } from "./recording-track/types";

const marker: RecordingMarker = {
  id: "marker-1",
  recordingId: "recording-1",
  positionSeconds: 3661,
  text: "精彩时刻",
  createdAt: "2026-10-09T00:00:00Z",
  updatedAt: "2026-10-09T00:00:00Z",
};
const gap: RecordingGap = {
  id: "gap-1",
  startedAt: "2026-10-09T00:00:00Z",
  endedAt: "2026-10-09T00:00:03Z",
  missingMs: 3000,
  kind: "stream_break",
  evidence: null,
  positionMs: 60000,
};
function render(props: Partial<RecordingTrackProps> = {}) {
  return renderToStaticMarkup(
    createElement(RecordingTrack, {
      elapsedSeconds: 4000,
      markers: [marker],
      ...props,
    }),
  );
}

describe("recording and file playback track", () => {
  it("shows the playhead time beside the toggle for live preview, rewind and file playback", () => {
    const time = (props: Partial<RecordingTrackProps>) =>
      render(props).match(/<\/button><span[^>]*role="timer"[^>]*>([^<]+)<\/span>/)?.[1];
    expect(time({ previewMode: "live", previewSecond: 15 })).toBe("01:06:40");
    expect(time({ previewMode: "history", previewSecond: 65.9 })).toBe("01:05");
    expect(time({ mode: "playback", previewMode: "history", previewSecond: 0 })).toBe("00:00");
    expect(time({ previewMode: "history", previewLoading: true })).toBe("--:--");
  });

  it("places playback information above the rail and actions below it", () => {
    const html = render({
      previewMode: "history", previewSecond: 25, onReturnToLive: vi.fn(),
      editable: true, onQuickAdd: vi.fn(), onExport: vi.fn(),
    });
    const rail = html.indexOf('class="lr-recording-track__rail"');
    expect(html).toContain("/ 01:06:40");
    expect(html).toContain("回看中");
    expect(html).toContain("返回直播");
    expect(html.indexOf("返回直播")).toBeLessThan(rail);
    expect(html.indexOf("lr-recording-track__actions")).toBeGreaterThan(rail);
    expect(html).not.toContain("lr-recording-track__summary");
    expect(html).not.toContain("lr-recording-track__played");
    expect(html).toContain("lr-recording-track__playhead");
    expect(render({ previewMode: "live" })).toContain("直播中");
    expect(render({ mode: "playback", previewMode: "history", previewSecond: 8 })).not.toContain("回看中");
  });

  it("keeps a single compact toolbar outside the hidden rail", () => {
    vi.stubGlobal("window", { localStorage: {
      getItem: (key: string) => key === LOCAL_STORAGE_KEYS.recordingTrackCollapsed ? "1" : null,
    } });
    try {
      const html = render({
        previewMode: "live", editable: true, onQuickAdd: vi.fn(),
        segmentActions: createElement("button", null, "标记片段"), onExport: vi.fn(),
      });
      expect(html).toContain('aria-expanded="false"');
      expect(html).toContain("更多操作");
      expect(html).toContain("标记片段");
      expect(html).not.toContain("导出选区");
      expect(html.match(/lr-recording-track__actions/g)).toHaveLength(1);
      expect(html.indexOf("更多操作")).toBeLessThan(html.indexOf("lr-recording-track__body"));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("only offers the two split nudge buttons during enabled segment adjustment", () => {
    expect(render({ showRangeNudge: true })).not.toContain("lr-recording-track__range-nudge");
    expect(render({ rangeSelection: [10, 20] })).not.toContain("lr-recording-track__range-nudge");
    const html = render({ rangeSelection: [10, 20], showRangeNudge: true });
    expect(html.match(/class="ant-btn[^"]*lr-recording-track__range-nudge/g)).toHaveLength(2);
    expect(html).toContain('aria-label="起始手柄向前1秒或5秒"');
    expect(html).toContain('aria-label="终止手柄向后1秒或5秒"');
    expect(html.match(/data-step="1"/g)).toHaveLength(2);
    expect(html.match(/data-step="5"/g)).toHaveLength(2);
    expect(html.indexOf('data-step="5"')).toBeLessThan(html.indexOf("保存范围"));
  });
  it("keeps temporary export handles separate from saved segment adjustment", () => {
    const onExport = () => {};
    const normal = render({ onExport });
    expect(normal).toContain('aria-label="选区起始手柄"');
    expect(normal).toContain('aria-label="选区结束手柄"');
    expect(normal).toContain("导出选区");
    expect(normal).not.toContain("取消选区");
    expect(normal).not.toContain("保存范围");
    const marking = render({ onExport, selectionDisabled: true, temporarySegment: [3, 8] });
    expect(marking).not.toContain('aria-label="选区起始手柄"');
    expect(marking).not.toContain("导出选区");
    expect(marking).toContain("起点 00:03 · 已选 00:05");
    expect(marking).toContain("lr-recording-track__temporary-segment");
    const adjusting = render({ onExport, rangeSelection: [3, 8] });
    expect(adjusting).toContain("保存范围");
    expect(adjusting).not.toContain("导出选区");
  });
  it("keeps range editing, point marker labels and the toolbar", () => {
    const html = render({
      editable: true,
      toolbar: createElement("span", null, "录制健康"),
      rangeSelection: [0, 10],
    });
    expect(html).toContain('aria-label="选区起始手柄"');
    expect(html).toContain('aria-label="选区结束手柄"');
    expect(html).toContain('aria-label="01:01:01 · 精彩时刻"');
    expect(html).toContain("保存范围");
    expect(html).not.toContain("导出选区");
    expect(html).toContain("录制健康");
  });
  it("file playback hides the selection and disables seeking when unavailable", () => {
    const html = render({
      mode: "playback",
      previewMode: "history",
      previewSecond: 3661,
      seekDisabled: true,
    });
    expect(html).not.toContain('aria-label="选区起始手柄"');
    expect(html).not.toContain('aria-label="选区结束手柄"');
    expect(html).toContain('aria-label="回看位置 01:01:01"');
    expect(html).toContain('tabindex="-1" aria-disabled="true"');
  });
  it("delegates playhead keys based on the explicit flag, independently of the tooltip", () => {
    expect(render({ previewMode: "live", externalPlayheadKeyboard: true }))
      .toContain('data-preview-playhead=""');
    expect(render({ previewMode: "history", previewSecond: 10, previewPlayheadTitle: "移动播放头" }))
      .toContain('title="移动播放头"');
    expect(render({ previewMode: "history", previewSecond: 10, previewPlayheadTitle: "移动播放头" }))
      .not.toContain("data-preview-playhead");
  });
  it("renders persistent segments as stretched yellow markers without hiding point markers", () => {
    const html = render({
      mode: "playback",
      elapsedSeconds: 100,
      markers: [
        marker,
        {
          ...marker,
          id: "segment",
          positionSeconds: 10,
          endPositionSeconds: 20,
          text: "片段 1",
        },
      ],
    });
    expect(html).toContain("lr-recording-track__marker--segment");
    expect(html).toContain("width:10%");
    expect(html).toContain('aria-label="01:01:01 · 精彩时刻"');
  });
  it("only paints gaps with real media positions", () => {
    const html = render({
      gaps: [gap, { ...gap, id: "unknown", positionMs: undefined }],
    });
    expect(html.match(/class="lr-recording-track__gap"/g)).toHaveLength(1);
  });
});
