import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { RecordingStatusCell } from "./RecordingTableCells";
import {
  fileUnavailable,
  resolveAvailability,
} from "../../../utils/recording/availability";
import { recordingWarnings } from "./RecordingWarning";
import type { Recording } from "../../../types/recording";

it.each([
  ["available", "已完成", "completed"],
  ["offline", "存储设备离线", "interrupted"],
  ["deleted", "文件缺失", "failed"],
  ["unknown", "未知", "unknown"],
  ["checking", "检查中", "unknown"],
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

it("renders the checking placeholder while the first check is pending", () => {
  const resolved = resolveAvailability(undefined, "video.flv", true);
  expect(resolved.availability).toBe("checking");
  const html = renderToStaticMarkup(
    createElement(RecordingStatusCell, {
      state: "completed",
      availability: resolved.availability,
    }),
  );
  expect(html).toContain("检查中");
  expect(html).toContain('data-availability="checking"');
  expect(html).not.toContain("未知");
  expect(html).not.toContain("已完成");
});

it("falls back to unknown when a check finishes without a result", () => {
  // A failed/unreachable check clears the results: nothing is pending any more.
  const resolved = resolveAvailability(undefined, "video.flv", false);
  expect(resolved.availability).toBe("unknown");
  const html = renderToStaticMarkup(
    createElement(RecordingStatusCell, {
      state: "completed",
      availability: resolved.availability,
    }),
  );
  expect(html).toContain("未知");
  expect(html).not.toContain("检查中");
});

it("keeps a matching result while a refresh is pending", () => {
  const resolved = resolveAvailability(
    { id: "a", file: "video.flv", status: "available", recordOnly: false },
    "video.flv",
    true,
  );
  expect(resolved).toEqual({
    availability: "available",
    relocated: null,
    recordOnly: false,
  });
});

it("does not mask an active state with the checking placeholder", () => {
  const html = renderToStaticMarkup(
    createElement(RecordingStatusCell, {
      state: "recording",
      availability: "checking",
    }),
  );
  expect(html).toContain("录制中");
  expect(html).not.toContain("检查中");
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
  ["checking", "不可用"],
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
