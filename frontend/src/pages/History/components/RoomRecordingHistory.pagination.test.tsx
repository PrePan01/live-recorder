// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { App } from "antd";
import { MemoryRouter } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import { useRecordingStore } from "../../../stores/recordingStore";
import type { Recording } from "../../../types/recording";
import RoomRecordingHistory from "./RoomRecordingHistory";

const initial = useRecordingStore.getState();
afterEach(() => {
  cleanup();
  useRecordingStore.setState(initial, true);
});

function rows(roomId: string): Recording[] {
  return Array.from({ length: 2 }, (_, i) => ({
    id: roomId + i, roomId, roomName: roomId, platform: "douyin",
    streamTitle: "test", streamSessionId: null, state: "recording",
    quality: null, expectedQuality: null, integrity: null, upload: null,
    pipelineStatus: null, metadata: null, coverPath: null, filePath: null,
    startedAt: "2026-09-29T00:00:00Z", endedAt: null, fileSizeBytes: 0,
    failureReason: null, retryCount: 0,
  }));
}

it("locks old rows and select-all while paging and drops them immediately on a filter change", async () => {
  const filters = { roomId: "A" };
  const first = { ...filters, page: 1, pageSize: 2 };
  useRecordingStore.setState({ query: first, items: rows("A"), total: 6, page: 1, pageSize: 2 });
  const change = vi.fn();
  const page = (filter: typeof filters, number: number) => (
    <MemoryRouter>
      <App>
        <RoomRecordingHistory grouping="none" hidden={false} filters={filter}
          requested={{ ...filter, page: number, pageSize: 2 }}
          onFilterChange={vi.fn()} onPageChange={change} />
      </App>
    </MemoryRouter>
  );
  const { container, rerender } = render(page(filters, 1));
  const selectAll = () => container.querySelector<HTMLInputElement>("thead input")!;
  const ids = () => Array.from(container.querySelectorAll<HTMLElement>("[data-rec-id]"), row => row.dataset.recId);
  expect(selectAll().disabled).toBe(false);
  act(() => {
    fireEvent.click(container.querySelector(".ant-pagination-item-2")!);
    rerender(page(filters, 2));
  });
  expect(change).toHaveBeenCalledWith(2, 2);
  expect(ids()).toEqual(["A0", "A1"]);
  expect(selectAll().disabled).toBe(true);
  act(() => selectAll().click());

  const next = { roomId: "B" };
  rerender(page(next, 1));
  expect(ids()).toEqual([]);
  await act(async () => {
    useRecordingStore.setState({ query: { ...first, ...next }, items: rows("B") });
  });
  expect(ids()).toEqual(["B0", "B1"]);
  expect(selectAll().disabled).toBe(false);
  expect(container.querySelector(".lr-history-batch")?.getAttribute("data-selected")).toBe("false");
});
