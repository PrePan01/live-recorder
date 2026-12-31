// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { App } from "antd";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useStorageStore } from "../stores/storageStore";
import { formatTime } from "../utils/format";
import { StorageTrashEntry } from "./StorageTrashEntry";
import { MB, makeBatch, makeBatchItem } from "../test/storageFixtures";

const actions = {
  init: vi.fn(),
  removeItem: vi.fn(),
  executeNow: vi.fn(),
  cancelAndPause: vi.fn(),
};

function renderEntry() {
  return render(
    <App>
      <StorageTrashEntry />
    </App>,
  );
}

type StorageState = ReturnType<typeof useStorageStore.getState>;

function patchStore(partial: Partial<StorageState>) {
  useStorageStore.setState((state) => ({ ...state, ...partial }));
}

async function setStore(partial: Partial<StorageState>) {
  await act(async () => {
    patchStore(partial);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  actions.init.mockResolvedValue(undefined);
  actions.removeItem.mockResolvedValue(undefined);
  actions.executeNow.mockResolvedValue(undefined);
  actions.cancelAndPause.mockResolvedValue(undefined);
  patchStore({
    batch: null,
    snapshot: null,
    loading: false,
    executingNow: false,
    error: null,
    started: true,
    init: actions.init,
    removeItem: actions.removeItem,
    executeNow: actions.executeNow,
    cancelAndPause: actions.cancelAndPause,
  });
});

afterEach(() => {
  cleanup();
});

describe("StorageTrashEntry", () => {
  it("没有待处理批次时不渲染入口，但仍初始化 store", () => {
    renderEntry();
    expect(actions.init).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    expect(screen.queryByText("自动清理即将生效")).not.toBeInTheDocument();
  });

  it("倒计时入口文案、圆环比例与剩余时间同步更新", async () => {
    const batch = makeBatch({
      remainingMs: 30_000,
      totalFiles: 2,
      totalBytes: 2 * MB,
      items: [
        makeBatchItem(),
        makeBatchItem({
          recordingId: "rec-2",
          primaryPath: "/recordings/two.mp4",
          files: [
            {
              path: "/recordings/two.mp4",
              role: "video",
              sizeBytes: MB,
              createdAt: "2026-12-22T11:00:00.000Z",
            },
          ],
        }),
      ],
    });
    await setStore({ batch });
    const { container } = renderEntry();
    const entry = screen.getByRole("button", {
      name: "即将自动移入系统回收站：2 条录像（one.mp4、two.mp4），剩余 30 秒",
    });
    expect(entry).toHaveClass("lr-statusbar__trash-entry");
    expect(entry).toHaveAttribute("aria-expanded", "false");
    expect(entry).toHaveClass("ant-btn");

    const circles = container.querySelectorAll(
      ".lr-statusbar__trash-ring svg:first-child circle",
    );
    expect(circles).toHaveLength(2);
    const circumference = 2 * Math.PI * 15;
    expect(Number(circles[1]?.getAttribute("stroke-dashoffset"))).toBeCloseTo(
      circumference * 0.5,
      3,
    );

    await setStore({ batch: { ...batch, remainingMs: 15_000 } });
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: /剩余 15 秒/ }),
      ).toBeInTheDocument(),
    );
  });

  it("超过 3 条录像时摘要只列出前三个文件名并追加等", async () => {
    const items = [1, 2, 3, 4].map((index) =>
      makeBatchItem({
        recordingId: `rec-${index}`,
        primaryPath: `/recordings/file-${index}.mp4`,
      }),
    );
    await setStore({
      batch: makeBatch({ items, totalFiles: 4, totalBytes: 4 * MB }),
    });
    renderEntry();
    expect(
      screen.getByRole("button", {
        name: "即将自动移入系统回收站：4 条录像（file-1.mp4、file-2.mp4、file-3.mp4 等），剩余 60 秒",
      }),
    ).toBeInTheDocument();
  });

  it("打开弹窗展示清单、仅多文件显示同组文件，并触发移除/取消/立即执行", async () => {
    const user = userEvent.setup();
    const multiFiles = [
      {
        path: "/recordings/one.mp4",
        role: "video",
        sizeBytes: MB,
        createdAt: "2026-12-22T10:00:00.000Z",
      },
      {
        path: "/recordings/one-extra.mp4",
        role: "video",
        sizeBytes: MB,
        createdAt: "2026-12-22T10:00:00.000Z",
      },
    ];
    const singleFile = [
      {
        path: "C:\\recordings\\two.mp4",
        role: "video",
        sizeBytes: MB,
        createdAt: null,
      },
    ];
    const item1 = makeBatchItem({
      recordingId: "rec-1",
      primaryPath: "/recordings/one.mp4",
      files: multiFiles,
      sizeBytes: 2 * MB,
      fileCreatedAt: "2026-12-22T10:00:00.000Z",
    });
    const item2 = makeBatchItem({
      recordingId: "rec-2",
      title: "第二条",
      roomName: "另一个直播间",
      primaryPath: "C:\\recordings\\two.mp4",
      files: singleFile,
      sizeBytes: MB,
      fileCreatedAt: null,
      startedAt: "2026-12-22T08:00:00.000Z",
    });
    await setStore({
      batch: makeBatch({
        remainingMs: 45_000,
        totalFiles: 3,
        totalBytes: 3 * MB,
        items: [item1, item2],
      }),
    });
    renderEntry();
    await user.click(screen.getByRole("button", { name: /即将自动移入系统回收站/ }));

    expect(await screen.findByText("自动清理即将生效")).toBeInTheDocument();
    expect(screen.getByText(/2 条录像 · 3 个视频文件/)).toBeInTheDocument();
    expect(
      screen.getByText("倒计时结束后，以下录像将会被移动到系统回收站："),
    ).toBeInTheDocument();
    expect(screen.getByText("one.mp4")).toBeInTheDocument();
    expect(screen.getByText("two.mp4")).toBeInTheDocument();
    expect(
      screen.getByText(`创建时间 ${formatTime(item1.fileCreatedAt)}`),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        `录制开始时间 ${formatTime(item2.startedAt)}（未取得文件创建时间）`,
      ),
    ).toBeInTheDocument();
    expect(screen.getAllByText("查看同组文件（2）")).toHaveLength(1);
    expect(screen.getAllByRole("button", { name: /从清理列表移除并保护录像/ })).toHaveLength(2);
    expect(screen.getByText("/recordings/one-extra.mp4")).toBeInTheDocument();

    await user.click(screen.getAllByRole("button", { name: /从清理列表移除并保护录像/ })[0]!);
    expect(actions.removeItem).toHaveBeenCalledWith("rec-1");

    await user.click(screen.getByRole("button", { name: "取消并暂停" }));
    expect(actions.cancelAndPause).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole("button", { name: "立即执行" }));
    expect(actions.executeNow).toHaveBeenCalledTimes(1);
  });

  it("executingNow 时操作按钮禁用并显示加载态", async () => {
    const user = userEvent.setup();
    await setStore({
      batch: makeBatch({
        items: [makeBatchItem()],
        totalFiles: 1,
        totalBytes: MB,
      }),
      executingNow: true,
    });
    renderEntry();
    await user.click(screen.getByRole("button", { name: /即将自动移入系统回收站/ }));
    await screen.findByText("自动清理即将生效");
    expect(screen.getByRole("button", { name: "取消并暂停" })).toBeDisabled();
    expect(screen.getByRole("button", { name: /立即执行/ })).toBeDisabled();
  });

  it("执行中状态隐藏操作按钮、禁用移除并展示不可取消说明", async () => {
    const user = userEvent.setup();
    await setStore({
      batch: makeBatch({
        status: "executing",
        items: [makeBatchItem()],
        totalFiles: 1,
        totalBytes: MB,
      }),
    });
    const { container } = renderEntry();
    expect(
      screen.getByRole("button", {
        name: "正在把 1 条录像移入系统回收站",
      }),
    ).toBeInTheDocument();
    expect(container.querySelector(".lr-statusbar__trash-ring")).toBeNull();
    expect(container.querySelector(".ant-spin")).not.toBeNull();

    await user.click(screen.getByRole("button", { name: /正在把 1 条录像/ }));
    await screen.findByText("正在自动清理");
    expect(screen.queryByText("自动清理即将生效")).not.toBeInTheDocument();
    expect(
      screen.getByText(
        "已经开始移动，不能取消；窗口会显示实际结果，尚未移动的文件会保留在原位置。",
      ),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "取消并暂停" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "立即执行" }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /从清理列表移除并保护录像/ })).toBeDisabled();
  });

  it("支持键盘打开，聚焦弹窗内部时 Escape 仍可关闭", async () => {
    const user = userEvent.setup();
    await setStore({
      batch: makeBatch({
        items: [makeBatchItem()],
        totalFiles: 1,
        totalBytes: MB,
      }),
    });
    renderEntry();
    const entry = screen.getByRole("button", { name: /即将自动移入系统回收站/ });
    entry.focus();
    await user.keyboard("{Enter}");
    await screen.findByText("自动清理即将生效");
    await waitFor(() => expect(entry).toHaveAttribute("aria-expanded", "true"));

    const remove = screen.getByRole("button", { name: /从清理列表移除并保护录像/ });
    remove.focus();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(entry).toHaveAttribute("aria-expanded", "false"));
    expect(entry).not.toHaveClass("ant-popover-open");
  });

  it("批次被取消后入口立即消失", async () => {
    const user = userEvent.setup();
    await setStore({
      batch: makeBatch({
        items: [makeBatchItem()],
        totalFiles: 1,
        totalBytes: MB,
      }),
    });
    renderEntry();
    await user.click(screen.getByRole("button", { name: /即将自动移入系统回收站/ }));
    await screen.findByText("自动清理即将生效");

    await setStore({ batch: null });
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: /即将自动移入系统回收站/ }),
      ).not.toBeInTheDocument(),
    );
  });
});
