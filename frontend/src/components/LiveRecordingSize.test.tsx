// @vitest-environment jsdom
import type { ReactNode } from "react";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as service from "../api/service";
import { useRecordingStats } from "../hooks/useRecordingStats";
import { useServiceStore } from "../stores/serviceStore";
import type { Recording } from "../types/recording";
import { historyLayout } from "../utils/recording/historyLayout";
import {
  createRecordingColumns,
  type RecordingColumnsDeps,
} from "../utils/recording/recordingColumns";
import { LiveRecordingSize } from "./LiveRecordingSize";

const media = createRecordingColumns({} as RecordingColumnsDeps)(
  historyLayout(1197),
).find((column) => column.key === "media")!;

function historyCell(id: string, state: Recording["state"]) {
  const row = { id, state, fileSizeBytes: 2048 } as Recording;
  return media.render?.(undefined, row, 0) as ReactNode;
}

function Speed() {
  return <div>{useRecordingStats((stats) => stats.bytesPerSecond)} B/s</div>;
}

beforeEach(() => {
  vi.useFakeTimers();
  useServiceStore.setState({ sseConnected: true });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("卡片、历史和状态栏每秒共享一次请求，按录制 ID 更新，停录后显示最终大小", async () => {
  const fetch = vi
    .spyOn(service, "fetchRecordingStats")
    .mockResolvedValueOnce({
      bytesPerSecond: 99,
      recordingSizes: { a: 0, b: 1024 },
    })
    .mockResolvedValue({
      bytesPerSecond: 88,
      recordingSizes: { a: 1024 ** 3 + 512000, b: 4096 },
    });
  const view = render(
    <>
      <Speed />
      <LiveRecordingSize recordingId="a" />
      {historyCell("a", "recording")}
      {historyCell("b", "reconnecting")}
      {historyCell("a", "completed")}
    </>,
  );
  await act(() => vi.advanceTimersByTimeAsync(999));
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(view.getByText("99 B/s")).toBeTruthy();
  expect(view.getAllByText("0 B")).toHaveLength(2);
  expect(view.getByText("1.0 KB")).toBeTruthy();
  expect(view.getByText("2.0 KB")).toBeTruthy();
  await act(() => vi.advanceTimersByTimeAsync(1));
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(view.getAllByText("1.0005 GB")).toHaveLength(2);
  expect(view.getByText("4.0 KB")).toBeTruthy();
  view.rerender(<>{historyCell("a", "completed")}</>);
  await act(() => vi.advanceTimersByTimeAsync(2000));
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(view.getByText("2.0 KB")).toBeTruthy();
});

it("后台暂停，恢复后立即刷新，慢请求不重叠且卸载时取消", async () => {
  const visibility = vi
    .spyOn(document, "visibilityState", "get")
    .mockReturnValue("hidden");
  const fetch = vi
    .spyOn(service, "fetchRecordingStats")
    .mockImplementation(() => new Promise(() => {}));
  const view = render(<LiveRecordingSize recordingId="a" />);
  await act(() => vi.advanceTimersByTimeAsync(2000));
  expect(fetch).not.toHaveBeenCalled();
  visibility.mockReturnValue("visible");
  document.dispatchEvent(new Event("visibilitychange"));
  expect(fetch).toHaveBeenCalledTimes(1);
  await act(() => vi.advanceTimersByTimeAsync(2000));
  expect(fetch).toHaveBeenCalledTimes(1);
  view.unmount();
  expect(fetch.mock.calls[0][0].aborted).toBe(true);
});

it("请求失败暂时保留上次大小，下一次成功后清除已结束的录制", async () => {
  vi.spyOn(service, "fetchRecordingStats")
    .mockResolvedValueOnce({ bytesPerSecond: 10, recordingSizes: { a: 512 } })
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce({ bytesPerSecond: 0, recordingSizes: {} });
  const view = render(
    <LiveRecordingSize recordingId="a" fallbackBytes={256} />,
  );
  await act(() => vi.advanceTimersByTimeAsync(0));
  expect(view.getByText("512 B")).toBeTruthy();
  await act(() => vi.advanceTimersByTimeAsync(1000));
  expect(view.getByText("512 B")).toBeTruthy();
  await act(() => vi.advanceTimersByTimeAsync(1000));
  expect(view.getByText("256 B")).toBeTruthy();
});
