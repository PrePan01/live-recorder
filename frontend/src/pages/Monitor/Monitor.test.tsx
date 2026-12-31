// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { App } from "antd";
import { notifyInsightChange } from "../../stores/insightChanges";
import { http } from "../../api/client";
import { useRoomStore } from "../../stores/roomStore";
import { useServiceStore } from "../../stores/serviceStore";
import { useSettingsStore } from "../../stores/settingsStore";
import { useTagStore } from "../../stores/tagStore";
import { LOCAL_STORAGE_KEYS } from "../../constant/storageKeys";
import type { Room } from "../../types/room";
import type { MonitorToolbarProps } from "./components/MonitorToolbar";
import Monitor from "./index";

const toolbar = vi.hoisted(() => vi.fn());
const sortableRender = vi.hoisted(() => vi.fn());
vi.mock("@dnd-kit/sortable", async (importOriginal) => {
  const original = await importOriginal<typeof import("@dnd-kit/sortable")>();
  return {
    ...original,
    useSortable: (args: Parameters<typeof original.useSortable>[0]) => {
      sortableRender(args.id);
      return original.useSortable(args);
    },
  };
});
vi.mock("./components/MonitorToolbar", () => ({
  MonitorToolbar: (p: MonitorToolbarProps) => {
    toolbar();
    return (
      <>
        <button onClick={() => p.setView("卡片")}>cards</button>
        <button onClick={() => p.setView("列表")}>list</button>
        <button onClick={() => p.setSort("manual")}>manual</button>
        <button onClick={() => p.setSort("totalRecordings")}>auto</button>
        <button onClick={p.handleRefresh}>refresh</button>
      </>
    );
  },
}));

const rooms = ["a", "b"].map((id, sortOrder): Room => ({
  id,
  displayName: "主播" + id,
  platform: "bilibili",
  enabled: true,
  tags: [],
  monitorState: "idle",
  lastLiveStatus: "offline",
  availableQualities: [],
  url: "https://live.bilibili.com/" + id,
  lastCheckedAt: null,
  lastError: null,
  favorited: false,
  autoRecord: null,
  liveNotificationEnabled: false,
  currentStreamTitle: null,
  activeRecording: null,
  uploadEnabled: null,
  titleSource: null,
  titleUpdatedAt: null,
  titleFallbackUsed: false,
  sortOrder,
  createdAt: "",
  updatedAt: "",
}));
const mount = () =>
  render(
    <MemoryRouter>
      <App>
        <Monitor />
      </App>
    </MemoryRouter>,
  );

beforeEach(() => {
  localStorage.setItem(LOCAL_STORAGE_KEYS.monitorView, "列表");
  vi.spyOn(useRoomStore.getState(), "fetchRooms").mockResolvedValue();
  useRoomStore.setState({ rooms, actingRoomId: null, actingAction: null });
  useServiceStore.setState({ status: null });
  vi.spyOn(useServiceStore.getState(), "fetchStatus").mockResolvedValue();
  vi.spyOn(useTagStore.getState(), "load").mockResolvedValue();
  vi.spyOn(useSettingsStore.getState(), "load").mockResolvedValue();
  vi.spyOn(http, "get").mockResolvedValue({ data: { status: null } });
  vi.spyOn(http, "post").mockResolvedValue({
    data: {
      insights: {
        a: { totalRecordings: 0, sorting: { totalRecordings: 1 } },
        b: { totalRecordings: 0, sorting: { totalRecordings: 2 } },
      },
    },
  });
});
afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
});

it("keeps manual lists idle, preserves order on view changes and mounts drag handles only in manual mode", async () => {
  const fetch = vi.mocked(useRoomStore.getState().fetchRooms);
  const { container, getByText } = mount();
  const rows = () =>
    [...container.querySelectorAll("tr[data-row-key]")].map((el) =>
      el.getAttribute("data-row-key"),
    );
  const stats = () =>
    vi.mocked(http.post).mock.calls.filter(([url]) => url.includes("insights"));
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 320));
  });
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(stats()).toHaveLength(0);
  expect(rows()).toEqual(["a", "b"]);
  expect(
    container.querySelector("[aria-roledescription=sortable]"),
  ).toBeTruthy();
  const body = () =>
    container.querySelector<HTMLElement>(
      ".ant-table-body, .ant-table-content",
    )!;
  body().scrollLeft = 110;
  fireEvent.scroll(body());
  fireEvent.click(getByText("auto"));
  expect(body().scrollLeft).toBe(110);
  await waitFor(() => expect(rows()).toEqual(["b", "a"]));
  expect(stats()).toHaveLength(1);
  expect(container.querySelector("[aria-roledescription=sortable]")).toBeNull();
  fireEvent.click(getByText("cards"));
  expect(
    container
      .querySelector(".lr-room-masonry > [data-room-id]")
      ?.getAttribute("data-room-id"),
  ).toBe("b");
  fireEvent.click(getByText("manual"));
  expect(
    container
      .querySelector(".lr-room-grid > [data-room-id]")
      ?.getAttribute("data-room-id"),
  ).toBe("a");
  fireEvent.click(getByText("list"));
  fireEvent.click(getByText("refresh"));
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
  expect(fetch).toHaveBeenLastCalledWith(true);
  expect(rows()).toEqual(["a", "b"]);
});

it("retries a failed snapshot and ignores unrelated service changes while retaining the directory warning", async () => {
  const fetch = vi.mocked(useRoomStore.getState().fetchRooms);
  fetch.mockRejectedValueOnce(Error("offline"));
  const { findByText } = mount();
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
  expect(fetch).toHaveBeenLastCalledWith(true);
  toolbar.mockClear();
  await act(async () => {
    useServiceStore.setState({
      status: {
        state: "running",
        version: null,
        disk: { freeBytes: 10, totalBytes: 20 },
        activeRecordings: 0,
        setupCompleted: true,
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
  });
  expect(toolbar).not.toHaveBeenCalled();
  act(() =>
    useServiceStore.getState().patchStatus({ directoryAvailable: false }),
  );
  expect(await findByText("当前设置的保存目录不可用")).toBeTruthy();
});

it("updates only the changed sortable card and keeps the other card mounted", async () => {
  localStorage.setItem(LOCAL_STORAGE_KEYS.monitorView, "卡片");
  const { container, findByText } = mount();
  await findByText("主播b");
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 320));
  });
  const other = container.querySelector('[data-room-id="b"]');
  sortableRender.mockClear();
  act(() =>
    useRoomStore.getState().upsertRoom({ ...rooms[0], displayName: "已更新" }),
  );
  await findByText("已更新");
  expect(sortableRender).toHaveBeenCalledWith("a");
  expect(sortableRender).not.toHaveBeenCalledWith("b");
  expect(container.querySelector('[data-room-id="b"]')).toBe(other);
});

it("keeps cached column actions in sync with checks and recording state", async () => {
  const { container, findByText } = mount();
  await findByText("主播a");
  const check = (id: string) =>
    container.querySelector<HTMLButtonElement>(
      `tr[data-row-key="${id}"] td:last-child button`,
    )!;
  expect(check("a").disabled).toBe(false);
  act(() =>
    useRoomStore.setState({ actingRoomId: "a", actingAction: "check" }),
  );
  await waitFor(() => expect(check("a").disabled).toBe(true));
  expect(check("b").disabled).toBe(false);
  act(() =>
    useRoomStore.setState({
      actingRoomId: null,
      actingAction: null,
      rooms: [rooms[0], { ...rooms[1], monitorState: "recording" }],
    }),
  );
  await waitFor(() => expect(check("a").disabled).toBe(false));
  expect(check("b").disabled).toBe(true);
});

it("updates one health panel without re-rendering the toolbar or drag wrappers", async () => {
  localStorage.setItem(LOCAL_STORAGE_KEYS.monitorView, "卡片");
  const { findAllByText, findByText } = mount();
  expect(await findAllByText("近 7 天暂无录制")).toHaveLength(2);
  toolbar.mockClear();
  sortableRender.mockClear();
  vi.mocked(http.post).mockResolvedValueOnce({
    data: {
      insights: {
        a: {
          totalRecordings: 7,
          successRate: 100,
          totalBytes: 1000,
          failed: 0,
          sorting: { totalRecordings: 1 },
        },
      },
    },
  });
  act(() => notifyInsightChange(["a"]));
  await findByText("7 次");
  expect(toolbar).not.toHaveBeenCalled();
  expect(sortableRender).not.toHaveBeenCalled();
});

it("reorders only for a changed active metric, including after switching back to manual", async () => {
  localStorage.setItem(
    LOCAL_STORAGE_KEYS.monitorFilters,
    JSON.stringify({ sort: "totalRecordings" }),
  );
  const { container, getByText } = mount();
  const ids = () =>
    [...container.querySelectorAll("tr[data-row-key]")].map((row) =>
      row.getAttribute("data-row-key"),
    );
  await waitFor(() => expect(ids()).toEqual(["b", "a"]));
  toolbar.mockClear();
  const update = (count: number) => {
    vi.mocked(http.post).mockResolvedValueOnce({
      data: {
        insights: {
          a: {
            totalRecordings: 1,
            sorting: { totalRecordings: count, totalDurationMs: 500 },
          },
        },
      },
    });
    act(() => notifyInsightChange(["a"]));
  };
  const calls = vi.mocked(http.post).mock.calls.length;
  update(1);
  await waitFor(() => expect(http.post).toHaveBeenCalledTimes(calls + 1));
  expect(toolbar).not.toHaveBeenCalled();
  update(3);
  await waitFor(() => expect(ids()).toEqual(["a", "b"]));
  fireEvent.click(getByText("manual"));
  expect(ids()).toEqual(["a", "b"]);
});

it("routes header and check actions to the current room after a status refresh", async () => {
  localStorage.setItem(LOCAL_STORAGE_KEYS.monitorView, "卡片");
  const check = vi
    .spyOn(useRoomStore.getState(), "checkRoomNow")
    .mockResolvedValue();
  const favorite = vi
    .spyOn(useRoomStore.getState(), "favoriteRoom")
    .mockResolvedValue();
  const { container, findByText } = mount();
  await findByText("主播a");
  act(() =>
    useRoomStore
      .getState()
      .upsertRoom({ ...rooms[0], displayName: "新名字", favorited: true }),
  );
  await findByText("新名字");
  const card = container.querySelector('[data-room-id="a"]')!;
  fireEvent.click(card.querySelector('[aria-label="取消收藏"]')!);
  fireEvent.click(card.querySelector('[aria-label="立即检测"]')!);
  expect(favorite).toHaveBeenCalledWith("a", false);
  expect(check).toHaveBeenCalledWith("a");
});
