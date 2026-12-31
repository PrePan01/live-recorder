import { createElement, Fragment, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { Recording } from "../../types/recording";
import {
  fitTitleColumn,
  groupInset,
  historyLayout,
  selectionWidth,
} from "./historyLayout";
import {
  createRecordingColumns,
  type RecordingColumnsDeps,
} from "./recordingColumns";

const widths = [1197, 1123, 1037, 861, 788, 680, 542];

function columnsAt(width: number) {
  return createRecordingColumns({
    roomLabel: () => "测试直播间",
    roomsById: new Map(),
  } as unknown as RecordingColumnsDeps)(historyLayout(width));
}

it("fits the selection column and switches at the actual column width boundaries", () => {
  expect(widths.map((width) => historyLayout(width).mode)).toEqual([
    "wide",
    "medium",
    "compact",
    "narrow",
    "combined",
    "vertical",
    "stacked",
  ]);
  for (const width of widths) {
    const columns = columnsAt(width);
    const minimum = columns.reduce(
      (sum, col) => sum + Number(col.width),
      selectionWidth as number,
    );
    expect(minimum).toBeLessThanOrEqual(width);
    expect(historyLayout(minimum)).toBe(historyLayout(width));
    if (historyLayout(width).mode !== "stacked") {
      expect(historyLayout(minimum - 1)).not.toBe(historyLayout(width));
    }
  }
});

function renderRow(width: number, status: string) {
  const recording = {
    id: "test",
    roomId: "room",
    platform: "bilibili",
    streamTitle: "测试标题",
    state: "completed",
    startedAt: "2026-12-19T17:15:05Z",
    endedAt: "2026-12-19T17:16:05Z",
    metadata: { durationMs: 60000 },
    hasDanmaku: true,
    integrityState: "ok",
    gapCount: 1,
    fileSizeBytes: 1024,
    upload: { status, progress: 100 },
  } as Recording;
  const cells = columnsAt(width).map(
    (col) => col.render?.(undefined, recording, 0) as ReactNode,
  );
  return renderToStaticMarkup(createElement(Fragment, null, ...cells));
}

it.each(widths)("keeps recording details and actions at %i px", (width) => {
  const html = renderRow(width, "running");
  for (const label of [
    "测试标题",
    "编辑录制标题",
    "测试直播间",
    "开始",
    "结束",
    "有弹幕",
    ">有中断<",
    "管线",
    "100%",
  ]) {
    expect(html).toContain(label);
  }
  expect(html).not.toContain("ant-progress-status-success");
});

it("keeps upload recovery actions in stacked rows", () => {
  const html = renderRow(542, "failed");
  expect(html).toContain("重试");
  expect(html).toContain("查看");
});

it.each(widths)("assigns surplus width only to the title at %i px", (width) => {
  const columns = columnsAt(width);
  const fitted = fitTitleColumn(columns, selectionWidth);
  expect(fitted.slice(1)).toEqual(columns.slice(1));
  const layout = historyLayout(width);
  const reserved =
    selectionWidth +
    layout.time +
    layout.status +
    layout.media +
    layout.extras +
    layout.actions;
  expect(fitted[0].width).toBe(`max(${layout.room}px, 100cqi - ${reserved}px)`);
  expect(fitted.at(-1)?.width).toBe(historyLayout(width).actions);
});

it("moves times first, then actions, before combining verification with media", () => {
  const independent = (width: number) =>
    columnsAt(width).map((column) => column.key);
  expect(independent(788)).toEqual([
    "room",
    "media",
    "status",
    "extras",
    "actions",
  ]);
  expect(independent(680)).toEqual(independent(788));
  expect(historyLayout(788).actions).toBe(historyLayout(861).actions);
  expect(historyLayout(680).actions).toBe(historyLayout(542).actions);
  expect(independent(542)).not.toContain("status");
});

it("reserves the group inset instead of the selection checkbox in grouped views", () => {
  const columns = columnsAt(788);
  expect(fitTitleColumn(columns, groupInset)[0].width).toBe(
    "max(199px, 100cqi - 529px)",
  );
});

it("reuses action and upload renderers across layout changes", () => {
  const columns = createRecordingColumns({} as RecordingColumnsDeps);
  for (const key of ["actions", "extras"]) {
    const renderer = (width: number) =>
      columns(historyLayout(width)).find((column) => column.key === key)
        ?.render;
    const initial = renderer(widths[0]);
    expect(initial).toBeTypeOf("function");
    for (const width of widths) expect(renderer(width)).toBe(initial);
  }
});
