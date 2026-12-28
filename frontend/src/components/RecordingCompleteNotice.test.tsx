// @vitest-environment jsdom
import { App } from "antd";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { confirmRecordingKeep } from "../api/recordings";
import { useRecordingStore } from "../stores/recordingStore";
import type { Recording } from "../types/recording";
import RecordingCompleteNotice from "./RecordingCompleteNotice";

vi.mock(import("../api/recordings"), async (original) => ({
  ...(await original()),
  confirmRecordingKeep: vi.fn(async () => null),
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  useRecordingStore.setState({ pendingConfirmQueue: [], pendingConfirm: null });
  vi.useRealTimers();
});

it("同时显示各房间，同步倒计时，移除中间项不串名或重置其他计时", async () => {
  vi.useFakeTimers();
  const queue = ["甲", "乙", "丙"].map((id) => ({
    id, roomId: id, filePath: `/${id}.flv`, state: "awaiting_confirmation",
  } as Recording));
  useRecordingStore.setState({ pendingConfirmQueue: queue, pendingConfirm: queue[0] });
  render(<App><RecordingCompleteNotice /></App>);
  const notices = screen.getAllByRole("region");
  expect(notices.map((el) => el.getAttribute("aria-label"))).toEqual([
    "甲录制完成", "乙录制完成", "丙录制完成",
  ]);
  fireEvent.change(screen.getByDisplayValue("丙"), { target: { value: "新名称" } });
  await act(() => vi.advanceTimersByTimeAsync(4000));
  expect(screen.getAllByText("保留(6)")).toHaveLength(3);
  await act(async () => {
    fireEvent.click(within(notices[1]!).getByText("不保留（删除）"));
  });
  expect(confirmRecordingKeep).toHaveBeenCalledWith("乙", false, "乙");
  expect(screen.getAllByRole("region")).toHaveLength(2);
  await act(() => vi.advanceTimersByTimeAsync(6000));
  expect(confirmRecordingKeep).toHaveBeenCalledWith("甲", true, "甲");
  expect(confirmRecordingKeep).toHaveBeenCalledTimes(3);
  expect(confirmRecordingKeep).toHaveBeenCalledWith("丙", true, "新名称");
  expect(screen.queryByRole("region")).toBeNull();
});

it("后到的通知独立计时，临近到期被移除的通知不再提交", async () => {
  vi.useFakeTimers();
  const first = { id: "first", roomId: "甲" } as Recording;
  const next = { id: "next", roomId: "乙" } as Recording;
  const setQueue = async (items: Recording[]) => {
    await act(async () => useRecordingStore.setState({
      pendingConfirmQueue: items,
      pendingConfirm: items[0] ?? null,
    }));
  };
  render(<App><RecordingCompleteNotice /></App>);
  await setQueue([first]);
  await act(() => vi.advanceTimersByTimeAsync(3000));
  await setQueue([first, next]);
  expect(screen.getByText("保留(7)")).toBeTruthy();
  expect(screen.getByText("保留(10)")).toBeTruthy();
  await act(() => vi.advanceTimersByTimeAsync(6990));
  await setQueue([next]);
  await act(() => vi.advanceTimersByTimeAsync(10));
  expect(confirmRecordingKeep).not.toHaveBeenCalled();
  expect(screen.getByText("保留(3)")).toBeTruthy();
  await act(() => vi.advanceTimersByTimeAsync(3000));
  expect(confirmRecordingKeep).toHaveBeenCalledExactlyOnceWith("next", true, "");
});

it("悬停仅暂停当前通知，其他通知到期移除后仍能按剩余时间续计", async () => {
  vi.useFakeTimers();
  const queue = ["甲", "乙"].map((id) => ({ id, roomId: id } as Recording));
  useRecordingStore.setState({ pendingConfirmQueue: queue, pendingConfirm: queue[0] });
  render(<App><RecordingCompleteNotice /></App>);
  const first = screen.getByRole("region", { name: "甲录制完成" });
  await act(() => vi.advanceTimersByTimeAsync(3450));
  fireEvent.mouseEnter(first);
  await act(() => vi.advanceTimersByTimeAsync(12000));
  expect(within(first).getByText("保留(7)")).toBeTruthy();
  expect(confirmRecordingKeep).toHaveBeenCalledExactlyOnceWith("乙", true, "");
  fireEvent.mouseLeave(first);
  await act(() => vi.advanceTimersByTimeAsync(6549));
  expect(confirmRecordingKeep).toHaveBeenCalledTimes(1);
  await act(() => vi.advanceTimersByTimeAsync(1));
  expect(confirmRecordingKeep).toHaveBeenLastCalledWith("甲", true, "");
  expect(confirmRecordingKeep).toHaveBeenCalledTimes(2);
});
