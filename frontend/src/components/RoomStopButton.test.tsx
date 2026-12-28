// @vitest-environment jsdom
import { useState } from "react";
import { App, ConfigProvider } from "antd";
import zhCN from "antd/locale/zh_CN";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { setDelayedStop } from "../api/rooms";
import { useRoomStore } from "../stores/roomStore";
import { useSettingsStore } from "../stores/settingsStore";
import type { Settings } from "../types/settings";
import type { Room } from "../types/room";
import RoomStopButton, { type StopPanel } from "./RoomStopButton";

vi.mock("../api/rooms", () => ({ setDelayedStop: vi.fn() }));
afterEach(() => {
  cleanup();
  useSettingsStore.setState({ settings: null });
  useRoomStore.setState({ rooms: [] });
  vi.useRealTimers();
  vi.clearAllMocks();
});

function setup(scheduledStopAt?: string, includePreview = false, enabled = true) {
  useSettingsStore.setState({ settings: { delayedStopEnabled: enabled } as Settings });
  const room = {
    id: "room",
    activeRecording: { recordingId: "rec", scheduledStopAt },
  } as Room;
  const onStop = vi.fn();
  useRoomStore.setState({ rooms: [room] });
  function TestButton() {
    const current = useRoomStore((state) => state.rooms[0]!);
    const [panel, setPanel] = useState<StopPanel>(null);
    return (
      <>
        <RoomStopButton room={current} loading={false} onStop={onStop} />
        {includePreview && (
          <RoomStopButton
            room={current}
            loading={false}
            onStop={onStop}
            preview={{
              elapsed: "00:12:34",
              shortcutTitle: "停止录制",
              disabled: false,
              panel,
              setPanel,
            }}
          />
        )}
      </>
    );
  }
  render(
    <ConfigProvider locale={zhCN}>
      <App>
        <TestButton />
      </App>
    </ConfigProvider>,
  );
  return { onStop, room };
}

it("关闭后监控和预览只保留停止确认，隐藏旧倒计时", async () => {
  const { onStop, room } = setup(new Date(Date.now() + 60_000).toISOString(), true, false);
  expect(screen.queryByText(/后停止录制/)).toBeNull();
  expect(screen.queryByRole("button", { name: /延迟\s*停止/ })).toBeNull();
  expect(screen.getAllByRole("button", { name: /停止录制/ })).toHaveLength(2);
  fireEvent.click(screen.getByRole("button", { name: /00:12:34/ }));
  expect(await screen.findByText("确定停止当前录制？")).toBeTruthy();
  expect(onStop).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: /确\s*定/ }));
  expect(onStop).toHaveBeenCalledWith(room);
  expect(setDelayedStop).not.toHaveBeenCalled();
});

it("关闭开关时收起预览中的延迟设置，重新开启后不会自动弹出", async () => {
  setup(undefined, true);
  fireEvent.click(screen.getAllByRole("button", { name: /延迟\s*停止/ })[1]!);
  expect(await screen.findByLabelText("分钟")).toBeTruthy();
  act(() => useSettingsStore.setState({ settings: { delayedStopEnabled: false } as Settings }));
  await waitFor(() => expect(screen.queryByLabelText("分钟")).toBeNull());
  expect(screen.queryByRole("button", { name: /延迟\s*停止/ })).toBeNull();
  act(() => useSettingsStore.setState({ settings: { delayedStopEnabled: true } as Settings }));
  expect(await screen.findAllByRole("button", { name: /延迟\s*停止/ })).toHaveLength(2);
  expect(screen.queryByLabelText("分钟")).toBeNull();
});

it("立即停止仍需确认", async () => {
  const { onStop, room } = setup(new Date(Date.now() + 60_000).toISOString());
  fireEvent.click(screen.getByRole("button", { name: /立即\s*停止/ }));
  expect(await screen.findByText("确定停止当前录制？")).toBeTruthy();
  expect(onStop).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: /确\s*定/ }));
  expect(onStop).toHaveBeenCalledWith(room);
  expect(setDelayedStop).not.toHaveBeenCalled();
});

it("拒绝零时长、越界和小数，按小时和分钟提交", async () => {
  const { onStop } = setup();
  fireEvent.click(screen.getByRole("button", { name: /延迟\s*停止/ }));
  const minutes = await screen.findByLabelText("分钟");
  const submit = screen.getByRole("button", {
    name: /确\s*定/,
  }) as HTMLButtonElement;
  for (const value of ["0", "60", "1.5", "-1"]) {
    fireEvent.change(minutes, { target: { value } });
    expect(submit.disabled).toBe(true);
  }
  fireEvent.change(minutes, { target: { value: "05" } });
  fireEvent.change(screen.getByLabelText("小时"), { target: { value: "1" } });
  vi.mocked(setDelayedStop).mockResolvedValueOnce(
    new Date(Date.now() + 65 * 60_000).toISOString(),
  );
  fireEvent.click(submit);
  expect(await screen.findByText("01:05:00后停止录制")).toBeTruthy();
  await waitFor(() =>
    expect(setDelayedStop).toHaveBeenCalledWith("room", "rec", 65),
  );
  expect(onStop).not.toHaveBeenCalled();
});

it("可取消当前录制的延迟停止", async () => {
  setup(new Date(Date.now() + 60_000).toISOString());
  vi.mocked(setDelayedStop).mockResolvedValueOnce(null);
  const original = screen.getByText("01:00后停止录制").closest("button");
  expect(original?.classList.contains("lr-record-stop-button")).toBe(true);
  expect(original?.querySelector("svg rect")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: /延迟\s*停止/ }));
  fireEvent.click(await screen.findByRole("button", { name: /取\s*消/ }));
  expect(setDelayedStop).toHaveBeenCalledWith("room", "rec", null);
  expect(
    (await screen.findByText("停止录制"))
      .closest("button")
      ?.querySelector("svg rect"),
  ).toBeTruthy();
});

it("改期后从新时长计时，不触发立即停止", async () => {
  const { onStop } = setup(new Date(Date.now() + 120_000).toISOString());
  fireEvent.click(screen.getByRole("button", { name: /延迟\s*停止/ }));
  fireEvent.change(await screen.findByLabelText("分钟"), {
    target: { value: "30" },
  });
  vi.mocked(setDelayedStop).mockResolvedValueOnce(
    new Date(Date.now() + 30 * 60_000).toISOString(),
  );
  fireEvent.click(screen.getByRole("button", { name: /更\s*新/ }));
  expect(await screen.findByText("30:00后停止录制")).toBeTruthy();
  expect(onStop).not.toHaveBeenCalled();
});

it("逐秒更新，跨小时切换格式，计时结束只由后端停止", () => {
  vi.useFakeTimers();
  const { onStop } = setup(new Date(Date.now() + 3_600_001).toISOString());
  expect(screen.getByText("01:00:01后停止录制")).toBeTruthy();
  act(() => vi.advanceTimersByTime(1));
  expect(screen.getByText("01:00:00后停止录制")).toBeTruthy();
  act(() => vi.advanceTimersByTime(1_000));
  expect(screen.getByText("59:59后停止录制")).toBeTruthy();
  vi.setSystemTime(Date.now() + 3_598_000);
  fireEvent(document, new Event("visibilitychange"));
  expect(screen.getByText("00:01后停止录制")).toBeTruthy();
  act(() => vi.advanceTimersByTime(1_000));
  expect(screen.getByText("00:00后停止录制")).toBeTruthy();
  expect(onStop).not.toHaveBeenCalled();
});

it("预览设置延迟后总览同步倒计时，总览取消后预览恢复录制时长", async () => {
  const { onStop } = setup(undefined, true);
  expect(screen.getByText("停止录制（00:12:34）")).toBeTruthy();
  const later = () => screen.getAllByRole("button", { name: /延迟\s*停止/ });
  fireEvent.click(later()[1]!);
  fireEvent.change(await screen.findByLabelText("分钟"), {
    target: { value: "20" },
  });
  vi.mocked(setDelayedStop).mockResolvedValueOnce(
    new Date(Date.now() + 1_200_000).toISOString(),
  );
  fireEvent.click(screen.getByRole("button", { name: /确\s*定/ }));
  expect(await screen.findAllByText("20:00后停止录制")).toHaveLength(2);
  fireEvent.click(later()[0]!);
  vi.mocked(setDelayedStop).mockResolvedValueOnce(null);
  fireEvent.click(await screen.findByRole("button", { name: /取\s*消/ }));
  expect(await screen.findByText("停止录制（00:12:34）")).toBeTruthy();
  expect(onStop).not.toHaveBeenCalled();
});

it("预览立即停止保留二次确认", async () => {
  const { onStop, room } = setup(undefined, true);
  fireEvent.click(screen.getAllByRole("button", { name: /立即\s*停止/ })[1]!);
  expect(await screen.findByText("确定停止当前录制？")).toBeTruthy();
  expect(onStop).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: /确\s*定/ }));
  expect(onStop).toHaveBeenCalledWith(room);
});
