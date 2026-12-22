import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { RecordingStatusCell } from "./RecordingTableCells";
import { fileUnavailable } from "../../../utils/recording/availability";
import { recordingWarnings } from "./RecordingWarning";
import type { Recording } from "../../../types/recording";

it.each([
  ["available", "已完成", "completed"],
  ["offline", "存储设备离线", "interrupted"],
  ["deleted", "文件缺失", "failed"],
  ["unknown", "未知", "unknown"],
] as const)(
  "renders %s in the history status column",
  (availability, text, mark) => {
    const html = renderToStaticMarkup(
      createElement(RecordingStatusCell, { state: "completed", availability }),
    );
    expect(html).toContain(text);
    expect(html).toContain('data-kind="' + mark + '"');
    expect(fileUnavailable({ availability })).toBe(
      availability !== "available",
    );
  },
);

it.each([
  ["recording", "录制中"],
  ["reconnecting", "重连中"],
  ["processing", "处理中"],
  ["failed", "失败"],
] as const)("never masks an active or failed state %s", (state, text) => {
  const html = renderToStaticMarkup(
    createElement(RecordingStatusCell, { state, availability: "deleted" }),
  );
  expect(html).toContain(text);
  expect(html).not.toContain("文件缺失");
});

vi.mock("./GapDetail", () => ({
  default: ({ onLocate }: { onLocate?: () => void }) =>
    onLocate ? "定位" : "不可用",
}));

it.each([
  ["available", "定位"],
  ["offline", "不可用"],
  ["deleted", "不可用"],
  ["unknown", "不可用"],
] as const)(
  "gates seeking from the gap notice for %s",
  (availability, expected) => {
    const row = {
      id: "a",
      state: "completed",
      filePath: "video.flv",
      availability,
      gapCount: 1,
    } as Recording;
    const node = recordingWarnings([row], () => {})!.expandedRowRender!(
      row,
      0,
      0,
      true,
    );
    expect(renderToStaticMarkup(createElement("div", null, node))).toContain(
      expected,
    );
  },
);
