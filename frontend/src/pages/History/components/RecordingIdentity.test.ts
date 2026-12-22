import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type { Recording } from "../../../types/recording";
import {
  RecordingDanmaku,
  RecordingDuration,
  RecordingTime,
} from "./RecordingIdentity";
import { IntegrityMark, StateMark } from "./RecordingSymbols";
import { recordingWarnings } from "./RecordingWarning";
import { formatTime } from "../../../utils/format";

it.each([
  [{ hasDanmaku: true }, "有弹幕"],
  [{ hasDanmaku: false, danmakuCount: 100 }, "无弹幕"],
  [{ danmakuCount: 3 }, "有弹幕"],
  [{ state: "recording", hasDanmaku: false }, "暂无弹幕"],
  [{ state: "reconnecting", hasDanmaku: true }, "有弹幕"],
  [{}, "弹幕未知"],
] as const)(
  "shows saved chat based on this recording %j",
  (fields, expected) => {
    const recording = { state: "completed", ...fields } as Recording;
    expect(
      renderToStaticMarkup(createElement(RecordingDanmaku, { recording })),
    ).toContain(expected);
  },
);

it("preserves the full timestamp and playable duration, including missing metadata", () => {
  const value = "2026-12-19T17:15:05Z";
  const text = (html: string) => html.replace(/<[^>]*>/g, "");
  expect(
    text(
      renderToStaticMarkup(createElement(RecordingTime, { value, end: true })),
    ),
  ).toBe("结束" + formatTime(value));
  expect(
    text(
      renderToStaticMarkup(createElement(RecordingDuration, { ms: 90061000 })),
    ),
  ).toBe("25小时1分1秒");
  expect(text(renderToStaticMarkup(createElement(RecordingDuration, {})))).toBe(
    "—",
  );
});

it("shows warnings only for affected rows, including legacy gaps", () => {
  const rows = [
    { id: "ok" },
    { id: "old", missingMs: 20 },
    { id: "count", gapCount: 2 },
    { id: "sleep", systemSleepInterrupted: true },
    { id: "fail", failureReason: { code: "ERROR" } },
    { id: "summary", gapSummary: { gapCount: 1, totalMissingMs: 0 } },
  ] as Recording[];
  expect(recordingWarnings(rows, vi.fn())?.expandedRowKeys).toEqual([
    "old",
    "count",
    "sleep",
    "fail",
    "summary",
  ]);
});

it.each([
  ["完整", { integrityState: "ok" }, "verified"],
  ["有中断", { integrityState: "ok" }, "interrupted"],
  ["未知", { integrity: "verified" }, "unknown"],
  [null, { integrity: "verified", integrityState: "failed" }, "failed"],
  [
    null,
    { integrity: "verified", integrityState: "unverifiable" },
    "unverifiable",
  ],
  [null, { integrityState: "verifying" }, "processing"],
] as const)(
  "matches the displayed verification state %j %j",
  (label, fields, kind) => {
    const html = renderToStaticMarkup(
      createElement(IntegrityMark, { label, recording: fields as Recording }),
    );
    expect(html).toContain('data-kind="' + kind + '"');
    expect(html).toContain('aria-hidden="true"');
  },
);

it("uses a single decorative lamp for all recording states", () => {
  const states = [
    "pending",
    "recording",
    "reconnecting",
    "awaiting_confirmation",
    "processing",
    "completed",
    "failed",
  ] as const;
  for (const state of states) {
    const icon = renderToStaticMarkup(createElement(StateMark, { state }));
    expect(icon).toContain('class="lr-history-indicator"');
    expect(icon).toContain(`data-kind="${state}"`);
    expect(icon).toContain('aria-hidden="true"');
    expect(icon).not.toContain("<svg");
  }
});

it("keeps hours above 99 and missing end time visible", () => {
  const text = (html: string) => html.replace(/<[^>]*>/g, "");
  expect(
    text(
      renderToStaticMarkup(createElement(RecordingDuration, { ms: 363599000 })),
    ),
  ).toBe("100小时59分59秒");
  expect(
    text(
      renderToStaticMarkup(
        createElement(RecordingTime, { value: null, end: true }),
      ),
    ),
  ).toBe("结束-");
});
