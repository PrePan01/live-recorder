// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { App } from "antd";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fetchRecordings } from "../../../../api/recordings";
import { useStorageStore } from "../../../../stores/storageStore";
import { formatBytes, formatTime } from "../../../../utils/format";
import { StorageFilesPanel } from "./StorageFilesPanel";
import {
  GB,
  MB,
  makeBatch,
  makeBatchItem,
  makeResult,
  makeRoom,
  makeSnapshot,
} from "../../../../test/storageFixtures";

vi.mock("../../../../api/recordings", { spy: true });
vi.mock("../../../../components/danmuku/DanmakuPlayerModal", () => ({
  DanmakuPlayerModal: ({ title, onClose }: { title: string; onClose: () => void }) => (
    <div role="dialog" aria-label={title}>
      <button type="button" onClick={onClose}>关闭播放器</button>
    </div>
  ),
}));

const actions = {
  init: vi.fn(),
  refresh: vi.fn(),
  saveGlobalLimit: vi.fn(),
  saveRoomLimit: vi.fn(),
  checkNow: vi.fn(),
  resume: vi.fn(),
  setEnabled: vi.fn(),
  restoreProtection: vi.fn(),
  reviewRecording: vi.fn(),
  removeItem: vi.fn(),
};

function renderPanel() {
  return render(
    <App>
      <div className="lr-settings-page">
        <StorageFilesPanel />
      </div>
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

function buttonByText(scope: HTMLElement, text: string): HTMLElement {
  const button = within(scope)
    .getAllByRole("button")
    .find((item) => item.textContent?.replace(/\s+/g, "") === text);
  if (!button) throw new Error(`找不到按钮：${text}`);
  return button;
}

async function expectModalClosed() {
  await waitFor(() => {
    const dialogs = screen.queryAllByRole("dialog");
    expect(
      dialogs.every((dialog) => dialog.classList.contains("ant-zoom-leave")),
    ).toBe(true);
  });
}

function roomRowNames(): Array<string | undefined> {
  return Array.from(
    document.querySelectorAll(
      ".lr-storage-room-table .ant-table-tbody tr.ant-table-row",
    ),
  ).map(
    (row) =>
      row.querySelector(".lr-storage-room-name strong")?.textContent ??
      undefined,
  );
}

beforeEach(() => {
  vi.resetAllMocks();
  actions.init.mockResolvedValue(undefined);
  actions.refresh.mockResolvedValue(undefined);
  actions.checkNow.mockResolvedValue(makeSnapshot());
  actions.resume.mockResolvedValue(undefined);
  actions.setEnabled.mockResolvedValue(undefined);
  actions.restoreProtection.mockResolvedValue(undefined);
  actions.removeItem.mockResolvedValue(undefined);
  actions.reviewRecording.mockResolvedValue({
    resolved: true,
    reason: null,
    snapshot: makeSnapshot(),
  });
  actions.saveGlobalLimit.mockResolvedValue({
    status: "saved",
    snapshot: makeSnapshot(),
  });
  actions.saveRoomLimit.mockResolvedValue({
    status: "saved",
    snapshot: makeSnapshot(),
  });
  patchStore({
    snapshot: makeSnapshot({ enabled: false, batch: null }),
    batch: null,
    loading: false,
    executingNow: false,
    error: null,
    started: true,
    init: actions.init,
    refresh: actions.refresh,
    saveGlobalLimit: actions.saveGlobalLimit,
    saveRoomLimit: actions.saveRoomLimit,
    checkNow: actions.checkNow,
    resume: actions.resume,
    setEnabled: actions.setEnabled,
    restoreProtection: actions.restoreProtection,
    reviewRecording: actions.reviewRecording,
    removeItem: actions.removeItem,
  });
});

afterEach(() => {
  cleanup();
});

describe("StorageFilesPanel", () => {
  it("A11/F1 默认关闭时只显示占用统计与开关，清理区域不渲染", async () => {
    const user = userEvent.setup();
    const snapshot = makeSnapshot({
      enabled: false,
      paused: false,
      native: { available: false, reason: "未安装回收站助手" },
      blocked: [
        {
          scope: "global",
          overBytes: 2 * MB,
          reason: "部分旧录像无法自动清理",
        },
      ],
      lastReason: "上次清理失败",
    });
    await setStore({ snapshot });
    renderPanel();

    expect(actions.init).toHaveBeenCalledTimes(1);
    const switchControl = screen.getByRole("switch", {
      name: "启用自动清理",
    });
    expect(switchControl).toHaveAttribute("aria-checked", "false");
    expect(switchControl).toHaveClass("ant-switch");

    expect(screen.getByText("录像总大小")).toBeInTheDocument();
    expect(screen.getByText("1.5 MB")).toBeInTheDocument();
    expect(screen.getByText("3 个视频文件")).toBeInTheDocument();
    expect(screen.getByText("已完成")).toBeInTheDocument();
    expect(screen.getByText("录制中")).toBeInTheDocument();

    expect(screen.getByText("立即检查").closest("button")).toBeInTheDocument();
    expect(screen.queryByText("全局存储上限")).not.toBeInTheDocument();
    expect(screen.queryByText("受保护的录像")).not.toBeInTheDocument();
    expect(screen.queryByText("最近清理")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("搜索直播间名称")).not.toBeInTheDocument();
    expect(screen.queryByText("自动清理已暂停")).not.toBeInTheDocument();
    expect(
      screen.queryByText("本机系统回收站不可用，自动清理不会执行"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByText("部分旧录像无法自动清理"),
    ).not.toBeInTheDocument();
    expect(screen.queryByText("上次清理失败")).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "立即检查" }));
    expect(actions.checkNow).toHaveBeenCalledTimes(1);
    expect(actions.setEnabled).not.toHaveBeenCalled();
    expect(switchControl).toHaveAttribute("aria-checked", "false");
  });

  it("A12 关闭状态立即检查请求被拒绝时不会产生未处理异常", async () => {
    const user = userEvent.setup();
    await setStore({
      snapshot: makeSnapshot({ enabled: false, batch: null }),
    });
    actions.checkNow.mockRejectedValue(new Error("检查服务不可用"));
    renderPanel();

    await user.click(screen.getByRole("button", { name: "立即检查" }));
    await waitFor(() => expect(actions.checkNow).toHaveBeenCalledTimes(1));
    expect(
      screen.getByRole("switch", { name: "启用自动清理" }),
    ).toHaveAttribute("aria-checked", "false");
  });

  it("A13/F2 开关切换调用 store 动作，开启展示清理区域，loading 防重复", async () => {
    const user = userEvent.setup();
    const disabled = makeSnapshot({ enabled: false, batch: null });
    await setStore({ snapshot: disabled });
    renderPanel();

    await user.click(screen.getByRole("switch", { name: "启用自动清理" }));
    expect(actions.setEnabled).not.toHaveBeenCalled();
    const enableDialog = await screen.findByRole("dialog");
    await user.click(buttonByText(enableDialog, "确认开启"));
    expect(actions.setEnabled).toHaveBeenCalledWith(true);
    await expectModalClosed();

    await setStore({ snapshot: makeSnapshot({ enabled: true }) });
    await waitFor(() =>
      expect(screen.getByText("全局存储上限")).toBeInTheDocument(),
    );
    for (const name of ["全局存储上限", "直播间存储上限"]) {
      expect(
        screen.getByRole("heading", { level: 3, name }),
      ).toBeInTheDocument();
    }
    expect(
      screen.getByRole("columnheader", { name: "存储上限" }),
    ).toBeInTheDocument();
    expect(screen.getByText("最近清理")).toBeInTheDocument();
    expect(
      within(
        document.querySelector(".lr-storage-room-heading")!,
      ).getByLabelText("搜索直播间名称"),
    ).toBeInTheDocument();

    await user.click(screen.getByRole("switch", { name: "启用自动清理" }));
    expect(actions.setEnabled).toHaveBeenLastCalledWith(false);

    await setStore({
      snapshot: disabled,
      loading: true,
    });
    await waitFor(() => {
      const loadingSwitch = screen.getByRole("switch", {
        name: "启用自动清理",
      });
      expect(loadingSwitch).toBeDisabled();
      expect(loadingSwitch).toHaveClass("ant-switch-loading");
      expect(screen.getByText("立即检查").closest("button")).toHaveClass(
        "ant-btn-loading",
      );
    });
    await user.click(screen.getByRole("switch", { name: "启用自动清理" }));
    expect(actions.setEnabled).toHaveBeenCalledTimes(2);
  });

  it("开启自动清理需二次确认，取消不启用", async () => {
    const user = userEvent.setup();
    await setStore({
      snapshot: makeSnapshot({ enabled: false, batch: null }),
    });
    renderPanel();
    const switchControl = screen.getByRole("switch", {
      name: "启用自动清理",
    });

    await user.click(switchControl);
    const dialog = await screen.findByRole("dialog");
    expect(
      within(dialog).getByText("数据无价，谨慎开启自动清理！"),
    ).toHaveClass("lr-storage-enable-confirm__warning");
    expect(buttonByText(dialog, "确认开启")).toBeInTheDocument();
    expect(actions.setEnabled).not.toHaveBeenCalled();

    await user.click(buttonByText(dialog, "取消"));
    await expectModalClosed();
    expect(actions.setEnabled).not.toHaveBeenCalled();
    expect(switchControl).toHaveAttribute("aria-checked", "false");
  });

  it("A13 开关切换失败时显示错误并保持关闭与隐藏清理区域", async () => {
    await setStore({
      snapshot: makeSnapshot({ enabled: false, batch: null }),
      error: "启用自动清理失败",
    });
    renderPanel();
    expect(screen.getByText("启用自动清理失败")).toBeInTheDocument();
    expect(
      screen.getByRole("switch", { name: "启用自动清理" }),
    ).toHaveAttribute("aria-checked", "false");
    expect(screen.queryByText("全局存储上限")).not.toBeInTheDocument();
  });

  it("A14 多次开关后手动设置与历史结果保持展示值不变", async () => {
    const manual = makeSnapshot({
      enabled: true,
      global: {
        limitBytes: 5 * GB,
        occupiedBytes: 6 * GB,
        overBytes: GB,
        effectiveLimitBytes: 5 * GB,
      },
      rooms: [
        makeRoom({
          id: "room-keep",
          name: "保留直播间",
          limitBytes: 2 * GB,
        }),
      ],
      protected: [
        {
          recordingId: "rec-protected",
          title: "受保护录像",
          roomId: "room-keep",
          roomName: "保留直播间",
          sizeBytes: 2 * MB,
          paths: ["/recordings/protected.mp4"],
          createdAt: "2026-12-22T10:00:00.000Z",
        },
      ],
      results: [
        makeResult({ recordingTitle: "历史结果", fileNames: ["a.mp4"] }),
      ],
    });
    await setStore({ snapshot: manual });
    renderPanel();

    const globalSummary = screen.getByTitle("超过 5120 MB 时自动清理");
    expect(globalSummary).toHaveTextContent(/^超过 5120 MB 时自动清理$/);
    expect(globalSummary).toHaveClass("lr-settings-error");
    expect(screen.getAllByText("保留直播间").length).toBeGreaterThan(0);
    expect(screen.getByTitle("超过 2048 MB 时自动清理")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /受保护的录像，共 1 条/ }),
    ).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText(/受保护录像/)).not.toBeInTheDocument();
    expect(screen.getByText("最近清理")).toBeInTheDocument();

    await setStore({ snapshot: { ...manual, enabled: false } });
    await waitFor(() =>
      expect(screen.queryByText("全局存储上限")).not.toBeInTheDocument(),
    );
    expect(screen.queryByText("受保护录像")).not.toBeInTheDocument();
    expect(screen.queryByText("最近清理")).not.toBeInTheDocument();

    await setStore({ snapshot: manual });
    await waitFor(() =>
      expect(screen.getByTitle("超过 5120 MB 时自动清理")).toBeInTheDocument(),
    );
    expect(screen.getByTitle("超过 2048 MB 时自动清理")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /受保护的录像，共 1 条/ }),
    ).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText(/受保护录像/)).not.toBeInTheDocument();
  });

  it("F3/F4 最近清理默认折叠、展开映射、隐藏 movedFiles=0 并可收起", async () => {
    const user = userEvent.setup();
    const movedAt = "2026-12-22T10:00:00.000Z";
    const oldAt = "2026-12-21T09:30:00.000Z";
    const snapshot = makeSnapshot({
      enabled: true,
      results: [
        makeResult({
          id: "r1",
          recordingTitle: "直播回放标题",
          roomName: "直播间甲",
          fileNames: ["a.mp4", "b.mp4"],
          movedFiles: 2,
          totalFiles: 2,
          movedBytes: 2 * MB,
          createdAt: movedAt,
        }),
        makeResult({
          id: "r2",
          recordingTitle: "旧数据标题",
          roomName: null,
          fileNames: null as unknown as string[],
          movedFiles: 1,
          totalFiles: 1,
          movedBytes: MB,
          createdAt: oldAt,
        }),
        makeResult({
          id: "r3",
          recordingTitle: "不应出现",
          fileNames: ["skip.mp4"],
          status: "not_moved",
          movedFiles: 0,
          totalFiles: 1,
          movedBytes: 0,
          reason: "受保护",
        }),
      ],
    });
    await setStore({ snapshot });
    renderPanel();

    const toggle = screen.getByRole("button", { name: /最近清理/ });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(toggle).toHaveAccessibleName("最近清理，共 2 条");
    expect(toggle).toHaveAttribute("aria-controls", "storage-cleanup-results");
    expect(document.getElementById("storage-cleanup-results")).toBeNull();
    expect(screen.queryByText("文件名称")).not.toBeInTheDocument();

    await user.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    const results = document.getElementById("storage-cleanup-results");
    expect(results).not.toBeNull();
    expect(screen.getByText("文件名称")).toBeInTheDocument();
    expect(screen.getByText("文件大小")).toBeInTheDocument();
    expect(screen.getByText("直播间名称")).toBeInTheDocument();
    expect(screen.getByText("清理时间")).toBeInTheDocument();

    const rows = within(results!).getAllByRole("listitem");
    expect(rows).toHaveLength(2);
    const firstNames = within(rows[0]!).getByText("a.mp4、b.mp4");
    expect(firstNames).toHaveAttribute("title", "直播回放标题\na.mp4、b.mp4");
    expect(within(rows[0]!).getByText(formatBytes(2 * MB))).toBeInTheDocument();
    expect(within(rows[0]!).getByText("直播间甲")).toBeInTheDocument();
    expect(within(rows[0]!).getByText(formatTime(movedAt))).toBeInTheDocument();

    expect(within(rows[1]!).getByText("旧数据标题")).toBeInTheDocument();
    expect(within(rows[1]!).getByText("—")).toBeInTheDocument();
    expect(within(rows[1]!).getByText(formatTime(oldAt))).toBeInTheDocument();
    expect(screen.queryByText("不应出现")).not.toBeInTheDocument();

    await user.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(document.getElementById("storage-cleanup-results")).toBeNull();
  });

  it("F3 清理结果为空时只在展开后显示空状态提示", async () => {
    const user = userEvent.setup();
    await setStore({
      snapshot: makeSnapshot({
        enabled: true,
        results: [makeResult({ movedFiles: 0, status: "not_moved" })],
      }),
    });
    renderPanel();

    expect(screen.queryByText("暂无自动清理结果。")).not.toBeInTheDocument();
    const toggle = screen.getByRole("button", { name: /最近清理/ });
    await user.click(toggle);
    expect(screen.getByText("暂无自动清理结果。")).toBeInTheDocument();
    expect(
      document.getElementById("storage-cleanup-results"),
    ).toHaveTextContent("暂无自动清理结果。");
  });

  it("B8 全局上限编辑支持 MB/GB 无漂移换算并保存刷新摘要", async () => {
    const user = userEvent.setup();
    const initial = makeSnapshot({
      enabled: true,
      global: {
        limitBytes: 1024 * MB,
        occupiedBytes: 3 * GB,
        overBytes: 2 * GB,
        effectiveLimitBytes: 1024 * MB,
      },
    });
    await setStore({ snapshot: initial });
    actions.saveGlobalLimit.mockImplementation(async (bytes: number) => {
      const updated = makeSnapshot({
        enabled: true,
        global: {
          limitBytes: bytes,
          occupiedBytes: 3 * GB,
          overBytes: Math.max(0, 3 * GB - bytes),
          effectiveLimitBytes: bytes,
        },
      });
      patchStore({ snapshot: updated });
      return { status: "saved", snapshot: updated };
    });
    renderPanel();

    const globalRow = document.querySelector(
      ".lr-storage-limit-row",
    ) as HTMLElement;
    expect(
      within(globalRow).getByTitle("超过 1024 MB 时自动清理"),
    ).toBeInTheDocument();
    await user.click(
      within(globalRow).getByRole("button", { name: /修\s*改/ }),
    );

    const mbInput = screen.getByRole("spinbutton", {
      name: "全局存储上限（MB）",
    });
    expect(mbInput).toHaveValue("1024");

    const unitSelect = screen.getByRole("combobox", {
      name: "全局存储上限单位",
    });
    await user.click(unitSelect);
    await waitFor(() =>
      expect(
        document.querySelector('.ant-select-item-option[title="GB"]'),
      ).not.toBeNull(),
    );
    await user.click(
      document.querySelector(
        '.ant-select-item-option[title="GB"]',
      ) as HTMLElement,
    );
    await waitFor(() =>
      expect(
        screen.getByRole("spinbutton", { name: "全局存储上限（GB）" }),
      ).toHaveValue("1"),
    );

    const gbInput = screen.getByRole("spinbutton", {
      name: "全局存储上限（GB）",
    });
    await user.clear(gbInput);
    await user.type(gbInput, "2");
    expect(gbInput).toHaveValue("2");
    await user.click(
      within(globalRow).getByRole("button", { name: /应\s*用/ }),
    );

    await waitFor(() =>
      expect(actions.saveGlobalLimit).toHaveBeenCalledWith(2 * GB, false),
    );
    await waitFor(() =>
      expect(screen.getByTitle("超过 2 GB 时自动清理")).toBeInTheDocument(),
    );
  });

  it("B8 编辑中的上限草稿不因关闭再开启自动清理而被清空", async () => {
    const user = userEvent.setup();
    const enabled = makeSnapshot({
      enabled: true,
      global: {
        limitBytes: GB,
        occupiedBytes: 2 * GB,
        overBytes: GB,
        effectiveLimitBytes: GB,
      },
    });
    await setStore({ snapshot: enabled });
    renderPanel();

    const globalRow = document.querySelector(
      ".lr-storage-limit-row",
    ) as HTMLElement;
    await user.click(
      within(globalRow).getByRole("button", { name: /修\s*改/ }),
    );
    const input = screen.getByRole("spinbutton", {
      name: "全局存储上限（MB）",
    });
    await user.clear(input);
    await user.type(input, "3");
    expect(input).toHaveValue("3");

    await setStore({ snapshot: { ...enabled, enabled: false } });
    await waitFor(() =>
      expect(screen.queryByText("全局存储上限")).not.toBeInTheDocument(),
    );
    await setStore({ snapshot: enabled });
    await waitFor(() =>
      expect(
        screen.getByRole("spinbutton", { name: "全局存储上限（MB）" }),
      ).toHaveValue("3"),
    );
  });

  it("B8 保存上限失败时保留编辑状态且不显示成功", async () => {
    const user = userEvent.setup();
    await setStore({
      snapshot: makeSnapshot({
        enabled: true,
        global: {
          limitBytes: GB,
          occupiedBytes: GB,
          overBytes: 0,
          effectiveLimitBytes: GB,
        },
      }),
    });
    actions.saveGlobalLimit.mockRejectedValue(new Error("保存全局上限失败"));
    renderPanel();

    const globalRow = document.querySelector(
      ".lr-storage-limit-row",
    ) as HTMLElement;
    await user.click(
      within(globalRow).getByRole("button", { name: /修\s*改/ }),
    );
    await user.click(
      within(globalRow).getByRole("button", { name: /应\s*用/ }),
    );
    await waitFor(() =>
      expect(actions.saveGlobalLimit).toHaveBeenCalledTimes(1),
    );
    expect(
      screen.getByRole("spinbutton", { name: "全局存储上限（MB）" }),
    ).toBeInTheDocument();
  });

  it("F5/B8 全局上限低于占用弹确认框，取消不提交，确认后按 confirm=true 提交", async () => {
    const user = userEvent.setup();
    const snapshot = makeSnapshot({
      enabled: true,
      global: {
        limitBytes: 1024 * MB,
        occupiedBytes: 4 * GB,
        overBytes: 3 * GB,
        effectiveLimitBytes: 1024 * MB,
      },
    });
    await setStore({ snapshot });
    actions.saveGlobalLimit
      .mockResolvedValueOnce({
        status: "confirmation_required",
        candidateCount: 1,
        candidateBytes: 3 * GB,
        candidates: [
          {
            recordingId: "rec-old",
            title: "旧录像",
            roomName: "旧房间",
            sizeBytes: 3 * GB,
            hitScope: "global",
          },
        ],
      })
      .mockResolvedValueOnce({ status: "saved", snapshot });
    renderPanel();

    const globalRow = document.querySelector(
      ".lr-storage-limit-row",
    ) as HTMLElement;
    await user.click(
      within(globalRow).getByRole("button", { name: /修\s*改/ }),
    );
    const input = screen.getByRole("spinbutton", {
      name: "全局存储上限（MB）",
    });
    await user.clear(input);
    await user.type(input, "1024");
    await user.click(
      within(globalRow).getByRole("button", { name: /应\s*用/ }),
    );

    const dialog = await screen.findByRole("dialog");
    expect(
      within(dialog).getByText("确认新的全局存储上限"),
    ).toBeInTheDocument();
    expect(dialog.textContent).toContain("旧录像(3.0 GB)");
    expect(dialog.textContent).toContain(
      "确认后会保存上限，并将超出大小的1条录像移入系统回收站",
    );
    expect(dialog.textContent).toContain("移入系统回收站");
    expect(actions.saveGlobalLimit).toHaveBeenCalledTimes(1);
    expect(actions.saveGlobalLimit).toHaveBeenLastCalledWith(1024 * MB, false);

    await user.click(buttonByText(dialog, "取消"));
    await expectModalClosed();
    expect(actions.saveGlobalLimit).toHaveBeenCalledTimes(1);
  });

  it("F5/B8 全局上限确认提交时按 confirm=true 保存并关闭弹窗", async () => {
    const user = userEvent.setup();
    const snapshot = makeSnapshot({
      enabled: true,
      global: {
        limitBytes: 1024 * MB,
        occupiedBytes: 4 * GB,
        overBytes: 3 * GB,
        effectiveLimitBytes: 1024 * MB,
      },
    });
    await setStore({ snapshot });
    actions.saveGlobalLimit
      .mockResolvedValueOnce({
        status: "confirmation_required",
        confirmationId: "confirm-global-1",
        candidateCount: 1,
        candidateBytes: 3 * GB,
        candidates: [
          {
            recordingId: "rec-old",
            title: "旧录像",
            roomName: "旧房间",
            sizeBytes: 3 * GB,
            hitScope: "global",
          },
        ],
      })
      .mockResolvedValueOnce({ status: "saved", snapshot });
    renderPanel();

    const globalRow = document.querySelector(
      ".lr-storage-limit-row",
    ) as HTMLElement;
    await user.click(
      within(globalRow).getByRole("button", { name: /修\s*改/ }),
    );
    const input = screen.getByRole("spinbutton", {
      name: "全局存储上限（MB）",
    });
    await user.clear(input);
    await user.type(input, "1024");
    await user.click(
      within(globalRow).getByRole("button", { name: /应\s*用/ }),
    );
    const dialog = await screen.findByRole("dialog");
    await user.click(buttonByText(dialog, "确认"));
    await waitFor(() =>
      expect(actions.saveGlobalLimit).toHaveBeenCalledTimes(2),
    );
    // 确认必须携带用户实际看到的候选快照令牌。
    expect(actions.saveGlobalLimit).toHaveBeenLastCalledWith(
      1024 * MB,
      true,
      "confirm-global-1",
    );
    await waitFor(() =>
      expect(
        screen.queryByRole("spinbutton", { name: /全局存储上限/ }),
      ).not.toBeInTheDocument(),
    );
    await expectModalClosed();
  });

  it("F5/B8 确认期间名单变化时必须重新预览，弹窗保持打开且不保存", async () => {
    const user = userEvent.setup();
    const snapshot = makeSnapshot({
      enabled: true,
      global: {
        limitBytes: 1024 * MB,
        occupiedBytes: 4 * GB,
        overBytes: 3 * GB,
        effectiveLimitBytes: 1024 * MB,
      },
    });
    await setStore({ snapshot });
    actions.saveGlobalLimit
      .mockResolvedValueOnce({
        status: "confirmation_required",
        confirmationId: "confirm-1",
        candidateCount: 1,
        candidateBytes: 3 * GB,
        candidates: [
          {
            recordingId: "rec-old",
            title: "旧录像",
            roomName: "旧房间",
            sizeBytes: 3 * GB,
            hitScope: "global",
          },
        ],
      })
      .mockResolvedValueOnce({
        status: "confirmation_required",
        confirmationId: "confirm-2",
        candidateCount: 2,
        candidateBytes: 4 * GB,
        candidates: [
          {
            recordingId: "rec-old",
            title: "旧录像",
            roomName: "旧房间",
            sizeBytes: 3 * GB,
            hitScope: "global",
          },
          {
            recordingId: "rec-new",
            title: "新增录像",
            roomName: "旧房间",
            sizeBytes: GB,
            hitScope: "global",
          },
        ],
      });
    renderPanel();

    const globalRow = document.querySelector(
      ".lr-storage-limit-row",
    ) as HTMLElement;
    await user.click(
      within(globalRow).getByRole("button", { name: /修\s*改/ }),
    );
    const input = screen.getByRole("spinbutton", {
      name: "全局存储上限（MB）",
    });
    await user.clear(input);
    await user.type(input, "1024");
    await user.click(
      within(globalRow).getByRole("button", { name: /应\s*用/ }),
    );
    const dialog = await screen.findByRole("dialog");
    await user.click(buttonByText(dialog, "确认"));

    await waitFor(() =>
      expect(actions.saveGlobalLimit).toHaveBeenLastCalledWith(
        1024 * MB,
        true,
        "confirm-1",
      ),
    );
    // 名单已变化：弹窗必须保持打开并展示新的候选，不允许静默执行。
    const reopened = await screen.findByRole("dialog");
    expect(reopened.textContent).toContain("新增录像");
    expect(reopened.textContent).toContain("重新核对");
    expect(actions.saveGlobalLimit).toHaveBeenCalledTimes(2);
  });

  it("F5 受保护录像可恢复，直播间上限修改与确认提交正确", async () => {
    const user = userEvent.setup();
    const initial = makeSnapshot({
      enabled: true,
      rooms: [
        makeRoom({
          id: "room-1",
          name: "直播间甲",
          limitBytes: 1024 * MB,
          occupiedBytes: 2 * GB,
          overBytes: GB,
        }),
      ],
      protected: [
        {
          recordingId: "rec-prot",
          title: "受保护录像",
          roomId: "room-1",
          roomName: "直播间甲",
          sizeBytes: 2 * MB,
          paths: ["/recordings/protected.mp4"],
          createdAt: "2026-12-22T10:00:00.000Z",
        },
      ],
    });
    await setStore({ snapshot: initial });
    actions.saveRoomLimit
      .mockResolvedValueOnce({
        status: "confirmation_required",
        confirmationId: "confirm-room-1",
        candidateCount: 1,
        candidateBytes: 512 * MB,
        candidates: [
          {
            recordingId: "rec-room-old",
            title: "房间旧录像",
            roomName: "直播间甲",
            sizeBytes: 512 * MB,
            hitScope: "room:room-1",
          },
        ],
      })
      .mockImplementationOnce(async () => {
        const updated = makeSnapshot({
          enabled: true,
          rooms: [
            makeRoom({
              id: "room-1",
              name: "直播间甲",
              limitBytes: 512 * MB,
              occupiedBytes: 2 * GB,
              overBytes: 1536 * MB,
            }),
          ],
          protected: initial.protected,
        });
        patchStore({ snapshot: updated });
        return { status: "saved", snapshot: updated };
      });
    renderPanel();

    const protectedToggle = screen.getByRole("button", {
      name: /受保护的录像，共 1 条/,
    });
    await user.click(protectedToggle);
    expect(protectedToggle).toHaveAttribute("aria-expanded", "true");
    const protectedList = document.querySelector(
      ".lr-storage-protected",
    ) as HTMLElement;
    expect(within(protectedList).getByText(/受保护录像/)).toBeInTheDocument();
    await user.click(
      within(protectedList).getByRole("button", { name: /恢\s*复/ }),
    );
    expect(actions.restoreProtection).toHaveBeenCalledWith("rec-prot");

    const row = within(
      document.querySelector(".lr-storage-room-table .ant-table-tbody")!,
    )
      .getByText("直播间甲")
      .closest("tr") as HTMLElement;
    expect(
      within(row).getByTitle("超过 1024 MB 时自动清理"),
    ).toBeInTheDocument();
    expect(
      within(row).getByRole("button", { name: /修\s*改/ }),
    ).toBeInTheDocument();
    await user.click(within(row).getByRole("button", { name: /修\s*改/ }));

    const input = screen.getByRole("spinbutton", {
      name: "直播间甲 存储上限（MB）",
    });
    expect(input).toHaveValue("1024");
    await user.clear(input);
    await user.type(input, "512");
    await user.click(within(row).getByRole("button", { name: /应\s*用/ }));

    const dialog = await screen.findByRole("dialog");
    expect(
      within(dialog).getByText("确认 直播间甲 的存储上限"),
    ).toBeInTheDocument();
    expect(dialog.textContent).toContain("房间旧录像(512.0 MB)");
    expect(actions.saveRoomLimit).toHaveBeenCalledWith(
      "room-1",
      512 * MB,
      false,
    );

    await user.click(buttonByText(dialog, "确认"));
    await waitFor(() =>
      expect(actions.saveRoomLimit).toHaveBeenLastCalledWith(
        "room-1",
        512 * MB,
        true,
        "confirm-room-1",
      ),
    );
    await waitFor(() =>
      expect(screen.getByTitle("超过 512 MB 时自动清理")).toBeInTheDocument(),
    );
    await expectModalClosed();
  });

  it("存在无法自动清理的录像时，折叠行展示红色标签且修改上限提示手动处理", async () => {
    const user = userEvent.setup();
    const initial = makeSnapshot({
      enabled: true,
      rooms: [
        makeRoom({
          id: "room-1",
          name: "直播间甲",
          limitBytes: 10 * MB,
          occupiedBytes: 3621828,
          overBytes: 0,
        }),
      ],
      uncleanable: [
        {
          recordingId: "rec-legacy",
          roomId: "room-1",
          roomName: "直播间甲",
          title: "旧录像",
          sizeBytes: 3621828,
          files: [
            {
              path: "/records/legacy_2026-11-13.mp4",
              sizeBytes: 3621828,
            },
          ],
        },
      ],
    });
    await setStore({ snapshot: initial });
    actions.saveRoomLimit.mockResolvedValueOnce({
      status: "confirmation_required",
      confirmationId: "confirm-legacy",
      candidateCount: 0,
      candidateBytes: 0,
      uncleanableCount: 1,
      candidates: [],
    });
    renderPanel();

    const row = within(
      document.querySelector(".lr-storage-room-table .ant-table-tbody")!,
    )
      .getByText("直播间甲")
      .closest("tr") as HTMLElement;
    const expand = within(row).getByRole("button", {
      name: /展开 直播间甲/,
    });
    expect(expand).toHaveTextContent("1");
    await user.click(expand);

    const uncleanable = document.querySelector(
      ".lr-storage-room-uncleanable",
    ) as HTMLElement;
    expect(uncleanable).not.toBeNull();
    expect(
      within(uncleanable).getByText("无法自动清理的文件"),
    ).toBeInTheDocument();
    expect(
      within(uncleanable).getByText("legacy_2026-11-13.mp4"),
    ).toBeInTheDocument();
    const tag = within(uncleanable).getByText("无法自动清理");
    expect(tag).toHaveClass("lr-storage-uncleanable-tag");

    await user.click(within(row).getByRole("button", { name: /修\s*改/ }));
    const input = screen.getByRole("spinbutton", {
      name: "直播间甲 存储上限（MB）",
    });
    await user.clear(input);
    await user.type(input, "1");
    await user.click(within(row).getByRole("button", { name: /应\s*用/ }));

    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain(
      "确认后会保存上限，但存在部分无法自动清理的录像，需要手动处理",
    );
    expect(dialog.textContent).not.toContain("移入系统回收站");
    await user.click(buttonByText(dialog, "取消"));
    await expectModalClosed();
  });

  it("B9 直播间搜索、无结果提示、占用三态排序与大小摘要正确", async () => {
    const user = userEvent.setup();
    await setStore({
      snapshot: makeSnapshot({
        enabled: true,
        rooms: [
          makeRoom({
            id: "room-a",
            name: "Alpha",
            occupiedBytes: 100 * MB,
            limitBytes: 2 * GB,
          }),
          makeRoom({
            id: "room-b",
            name: "Beta",
            occupiedBytes: 300 * MB,
            limitBytes: 200 * MB,
            overBytes: 100 * MB,
            effectiveLimitBytes: 200 * MB,
          }),
          makeRoom({
            id: "room-c",
            name: "Gamma",
            occupiedBytes: 200 * MB,
            limitBytes: 0,
            effectiveLimitBytes: 0,
          }),
        ],
      }),
    });
    renderPanel();

    const roomTable = document.querySelector(
      ".lr-storage-room-table",
    ) as HTMLElement;
    expect(roomRowNames()).toEqual(["Alpha", "Beta", "Gamma"]);
    expect(
      within(roomTable).getByTitle("超过 2048 MB 时自动清理"),
    ).toBeInTheDocument();
    expect(
      within(roomTable).getByTitle("超过 200 MB 时自动清理"),
    ).toHaveTextContent(/^超过 200 MB 时自动清理$/);
    expect(within(roomTable).getByText("超出 100.0 MB")).toBeInTheDocument();
    expect(within(roomTable).getByText("不自动清理")).toBeInTheDocument();

    const rows = Array.from(
      document.querySelectorAll(
        ".lr-storage-room-table .ant-table-tbody tr.ant-table-row",
      ),
    );
    for (const row of rows) {
      expect(
        within(row as HTMLElement).getByRole("button", { name: /修\s*改/ }),
      ).toBeInTheDocument();
    }

    const search = within(
      document.querySelector(".lr-storage-room-heading")!,
    ).getByLabelText("搜索直播间名称");
    await user.type(search, "beta");
    await waitFor(() => expect(roomRowNames()).toEqual(["Beta"]));
    expect(screen.queryByText("Alpha")).not.toBeInTheDocument();
    expect(screen.queryByText("Gamma")).not.toBeInTheDocument();

    await user.clear(search);
    await user.type(search, "不存在");
    await waitFor(() =>
      expect(screen.getByText("没有匹配的直播间")).toBeInTheDocument(),
    );
    await user.clear(search);
    await waitFor(() =>
      expect(roomRowNames()).toEqual(["Alpha", "Beta", "Gamma"]),
    );

    const occupiedHeader = screen.getByRole("columnheader", { name: "占用" });
    await user.click(occupiedHeader);
    await waitFor(() =>
      expect(roomRowNames()).toEqual(["Alpha", "Gamma", "Beta"]),
    );
    await user.click(occupiedHeader);
    await waitFor(() =>
      expect(roomRowNames()).toEqual(["Beta", "Gamma", "Alpha"]),
    );
    await user.click(occupiedHeader);
    await waitFor(() =>
      expect(roomRowNames()).toEqual(["Alpha", "Beta", "Gamma"]),
    );

    const limitHeader = screen.getByRole("columnheader", { name: "存储上限" });
    await user.click(limitHeader);
    await waitFor(() =>
      expect(roomRowNames()).toEqual(["Gamma", "Beta", "Alpha"]),
    );
    await user.click(limitHeader);
    await waitFor(() =>
      expect(roomRowNames()).toEqual(["Alpha", "Beta", "Gamma"]),
    );
    await user.click(limitHeader);
    await waitFor(() =>
      expect(roomRowNames()).toEqual(["Alpha", "Beta", "Gamma"]),
    );
  });

  it("待清理直播间的折叠行可播放主录像并单独移除候选", async () => {
    const user = userEvent.setup();
    const batch = makeBatch({
      status: "pending",
      totalFiles: 3,
      totalBytes: 3 * MB,
      items: [
        makeBatchItem({
          recordingId: "rec-a",
          roomId: "room-a",
          roomName: "Alpha",
          primaryPath: "/recordings/alpha.mp4",
          files: [
            {
              path: "/recordings/alpha.mp4",
              role: "video",
              sizeBytes: MB,
              createdAt: null,
            },
            {
              path: "/recordings/alpha-derived.mp4",
              role: "derived",
              sizeBytes: 2 * MB,
              createdAt: null,
            },
          ],
        }),
        makeBatchItem({
          recordingId: "rec-b",
          roomId: "room-b",
          roomName: "Beta",
          primaryPath: "/recordings/beta.mp4",
          files: [
            {
              path: "/recordings/beta.mp4",
              role: "video",
              sizeBytes: MB,
              createdAt: null,
            },
          ],
        }),
      ],
    });
    const snapshot = makeSnapshot({
      enabled: true,
      batch,
      rooms: [
        makeRoom({ id: "room-a", name: "Alpha" }),
        makeRoom({ id: "room-b", name: "Beta" }),
        makeRoom({ id: "room-c", name: "Gamma" }),
      ],
    });
    await setStore({ snapshot, batch });
    renderPanel();

    const roomTable = document.querySelector(
      ".lr-storage-room-table",
    ) as HTMLElement;
    expect(
      within(roomTable).queryByRole("button", { name: /展开 Gamma/ }),
    ).not.toBeInTheDocument();
    expect(screen.queryByText("alpha.mp4")).not.toBeInTheDocument();

    await user.click(
      within(roomTable).getByRole("button", {
        name: /展开 Alpha 的待清理文件，共 1 条录像/,
      }),
    );
    const pending = document.querySelector(
      ".lr-storage-room-pending",
    ) as HTMLElement;
    expect(pending).not.toBeNull();
    expect(within(pending).getByText("即将被清理的文件")).toBeInTheDocument();
    expect(within(pending).getByText("alpha.mp4")).toBeInTheDocument();
    expect(within(pending).getByText("alpha-derived.mp4")).toBeInTheDocument();
    expect(within(pending).getByText("1.0 MB")).toBeInTheDocument();
    expect(within(pending).getByText("2.0 MB")).toBeInTheDocument();
    expect(screen.queryByText("beta.mp4")).not.toBeInTheDocument();

    vi.mocked(fetchRecordings).mockResolvedValueOnce({
      items: [{
        id: "rec-a",
        roomId: "room-a",
        roomName: "Alpha",
        streamTitle: "Alpha 录像",
        streamSessionId: null,
        platform: "bilibili",
        quality: null,
        expectedQuality: null,
        integrity: null,
        state: "completed",
        pipelineStatus: null,
        upload: null,
        metadata: null,
        coverPath: null,
        startedAt: "2026-12-26T00:00:00Z",
        endedAt: "2026-12-26T01:00:00Z",
        filePath: "/recordings/alpha.mp4",
        fileSizeBytes: MB,
        failureReason: null,
        retryCount: 0,
      }],
      total: 1,
      page: 1,
      pageSize: 1,
    });
    expect(within(pending).queryByRole("button", { name: /alpha-derived/ })).toBeNull();
    await user.click(within(pending).getByRole("button", { name: "播放录像：alpha.mp4" }));
    expect(fetchRecordings).toHaveBeenCalledWith(
      { recordingId: "rec-a", pageSize: 1 },
      expect.any(AbortSignal),
    );
    const player = await screen.findByRole("dialog", { name: "Alpha 录像" });
    expect(actions.removeItem).not.toHaveBeenCalled();
    await user.click(within(player).getByRole("button", { name: "关闭播放器" }));
    expect(player).not.toBeInTheDocument();

    const remove = within(pending).getByRole("button", { name: /移\s*除/ });
    expect(remove).toBeEnabled();
    await user.click(remove);
    expect(actions.removeItem).toHaveBeenCalledWith("rec-a");
    expect(actions.removeItem).toHaveBeenCalledTimes(1);

    const collapse = within(roomTable).getByRole("button", {
      name: /收起 Alpha/,
    });
    await user.click(collapse);
    expect(collapse).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByText("alpha.mp4")).not.toBeVisible();
  });

  it("清理执行中时折叠行移除按钮禁用", async () => {
    const user = userEvent.setup();
    const batch = makeBatch({
      status: "executing",
      items: [
        makeBatchItem({
          recordingId: "rec-a",
          roomId: "room-a",
          roomName: "Alpha",
          primaryPath: "/recordings/alpha.mp4",
        }),
      ],
    });
    const snapshot = makeSnapshot({
      enabled: true,
      batch,
      rooms: [makeRoom({ id: "room-a", name: "Alpha" })],
    });
    await setStore({ snapshot, batch });
    renderPanel();

    const roomTable = document.querySelector(
      ".lr-storage-room-table",
    ) as HTMLElement;
    await user.click(
      within(roomTable).getByRole("button", {
        name: /展开 Alpha 的待清理文件，共 1 条录像/,
      }),
    );
    const remove = screen.getByRole("button", { name: /移\s*除/ });
    expect(remove).toBeDisabled();
    await user.click(remove);
    expect(actions.removeItem).not.toHaveBeenCalled();
  });

  it("暂停时按待清理预览折叠直播间行并可移除", async () => {
    const user = userEvent.setup();
    const snapshot = makeSnapshot({
      enabled: true,
      paused: true,
      batch: null,
      preview: [
        makeBatchItem({
          recordingId: "rec-a",
          roomId: "room-a",
          roomName: "Alpha",
          primaryPath: "/recordings/alpha.mp4",
          files: [
            {
              path: "/recordings/alpha.mp4",
              role: "video",
              sizeBytes: MB,
              createdAt: null,
            },
          ],
        }),
      ],
      rooms: [
        makeRoom({ id: "room-a", name: "Alpha" }),
        makeRoom({ id: "room-b", name: "Beta" }),
      ],
    });
    await setStore({ snapshot, batch: null });
    renderPanel();

    const roomTable = document.querySelector(
      ".lr-storage-room-table",
    ) as HTMLElement;
    expect(
      within(roomTable).queryByRole("button", { name: /展开 Beta/ }),
    ).not.toBeInTheDocument();
    await user.click(
      within(roomTable).getByRole("button", {
        name: /展开 Alpha 的待清理文件，共 1 条录像/,
      }),
    );
    const pending = document.querySelector(
      ".lr-storage-room-pending",
    ) as HTMLElement;
    expect(within(pending).getByText("alpha.mp4")).toBeInTheDocument();
    expect(within(pending).getByText("1.0 MB")).toBeInTheDocument();
    await user.click(within(pending).getByRole("button", { name: /移\s*除/ }));
    expect(actions.removeItem).toHaveBeenCalledWith("rec-a");
  });

  it("F6 告警与状态按条件展示，暂停时隐藏 lastReason，恢复后显示", async () => {
    const user = userEvent.setup();
    const base = makeSnapshot({
      enabled: true,
      paused: true,
      pausedReason: "用户暂停",
      native: { available: false, reason: "缺少回收站助手" },
      rooms: [makeRoom({ id: "room-2", name: "房间乙" })],
      blocked: [
        {
          scope: "global",
          overBytes: 2 * MB,
          reason: "部分旧录像无法自动清理",
        },
        {
          scope: "room:room-2",
          overBytes: 5 * MB,
          reason: "部分旧录像无法自动清理",
        },
      ],
      lastReason: "上次失败: 权限不足",
      occupancy: {
        heldBytes: 3 * MB,
        completedBytes: 2 * MB,
        recordingBytes: MB,
        unavailableBytes: 3 * MB,
        unmanagedBytes: 0,
        unmanagedFiles: 0,
        pendingTrashBytes: 0,
        files: 3,
      },
    });
    await setStore({ snapshot: base, error: "刷新失败" });
    renderPanel();

    expect(screen.getByText("自动清理已暂停")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "立即检查" })).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "恢复自动清理" }));
    expect(actions.resume).toHaveBeenCalledTimes(1);

    expect(
      screen.getByText("本机系统回收站不可用，自动清理不会执行"),
    ).toBeInTheDocument();
    expect(screen.getByText("缺少回收站助手")).toBeInTheDocument();
    expect(screen.getByText("部分旧录像无法自动清理")).toBeInTheDocument();
    expect(document.body.textContent).toContain("全局：超出 2.0 MB");
    expect(document.body.textContent).toContain("房间乙：超出 5.0 MB");
    expect(document.body.textContent).not.toContain("正在录制");
    expect(screen.getByText("暂不可用 3.0 MB")).toBeInTheDocument();
    expect(screen.getByText("刷新失败")).toBeInTheDocument();
    expect(screen.queryByText("上次失败: 权限不足")).not.toBeInTheDocument();

    await setStore({ snapshot: { ...base, paused: false } });
    await waitFor(() =>
      expect(screen.getByText("上次失败: 权限不足")).toBeInTheDocument(),
    );
    expect(screen.queryByText("自动清理已暂停")).not.toBeInTheDocument();
  });

  it("受保护列表保留离线和未知的录像并标明状态", async () => {
    const user = userEvent.setup();
    const protectedItems = (["offline", "unknown"] as const).map((availability) => ({
      recordingId: availability, title: availability, roomId: "room-1",
      roomName: "直播间甲", sizeBytes: MB, paths: [], availability,
      createdAt: "2026-12-26T00:00:00Z",
    }));
    await setStore({ snapshot: makeSnapshot({ enabled: true, protected: protectedItems }) });
    renderPanel();
    await user.click(screen.getByRole("button", { name: /受保护的录像，共 2 条/ }));
    expect(screen.getByText("直播间甲 · 存储设备离线")).toBeInTheDocument();
    expect(screen.getByText("直播间甲 · 未知")).toBeInTheDocument();
  });

  it("受保护的录像在列表和上限告警中展示保护状态", async () => {
    const user = userEvent.setup();
    const file = { path: "/records/protected.mp4", sizeBytes: 2 * MB };
    const recording = {
      recordingId: "rec-protected",
      roomId: "room-1",
      roomName: "直播间甲",
      title: "受保护录像",
      sizeBytes: file.sizeBytes,
    };
    const snapshot = makeSnapshot({
      enabled: true,
      rooms: [makeRoom({ id: recording.roomId, name: recording.roomName })],
      protected: [{
        ...recording,
        paths: [file.path],
        createdAt: "2026-12-26T00:00:00Z",
      }],
      uncleanable: [{ ...recording, files: [file] }],
      blocked: [
        { scope: "global", overBytes: MB, reason: "部分旧录像已加入保护" },
      ],
    });
    await setStore({ snapshot });
    renderPanel();

    expect(
      screen.getByText("部分旧录像无法自动清理，存在加入保护的录像"),
    ).toBeInTheDocument();
    await user.click(screen.getByRole("button", {
      name: /展开 直播间甲 的.*1 条录像已加入保护/,
    }));
    expect(screen.getByText("录像已加入保护")).toBeInTheDocument();
    expect(screen.queryByText("无法自动清理")).not.toBeInTheDocument();

    await setStore({
      snapshot: {
        ...snapshot,
        blocked: [{
          scope: "global",
          overBytes: MB,
          reason: "部分旧录像已加入保护，部分旧录像无法自动清理，部分录像正在录制或处理",
        }],
      },
    });
    expect(screen.getByText(
      "部分旧录像无法自动清理，存在加入保护的录像，部分录像正在录制/处理",
    )).toBeInTheDocument();
  });

  it("F6d blocked 原因为正在录制或处理时显示对应提示", async () => {
    await setStore({
      snapshot: makeSnapshot({
        enabled: true,
        blocked: [
          {
            scope: "global",
            overBytes: 2 * MB,
            reason: "有录像正在录制或处理，暂时无法自动清理",
          },
        ],
      }),
    });
    renderPanel();
    expect(screen.getByText("正在录制/处理")).toBeInTheDocument();
    expect(
      screen.queryByText("部分旧录像无法自动清理"),
    ).not.toBeInTheDocument();
  });

  it("F6c 与回收站不可用说明重复的上次原因不重复展示", async () => {
    await setStore({
      snapshot: makeSnapshot({
        enabled: true,
        paused: false,
        lastReason: "缺少回收站助手",
        native: { available: false, reason: "缺少回收站助手" },
      }),
    });
    renderPanel();
    const text = document.body.textContent ?? "";
    expect(text.split("缺少回收站助手").length - 1).toBe(1);
  });

  it("F6b 超出上限明细超过两项时默认折叠，可展开查看全部", async () => {
    const user = userEvent.setup();
    await setStore({
      snapshot: makeSnapshot({
        enabled: true,
        rooms: [
          makeRoom({ id: "room-2", name: "房间乙" }),
          makeRoom({ id: "room-3", name: "房间丙" }),
        ],
        blocked: [
          {
            scope: "global",
            overBytes: 2 * MB,
            reason: "部分旧录像无法自动清理",
          },
          {
            scope: "room:room-2",
            overBytes: 5 * MB,
            reason: "有录像正在录制或处理，暂时无法自动清理",
          },
          {
            scope: "room:room-3",
            overBytes: 3 * MB,
            reason: "部分旧录像无法自动清理",
          },
        ],
      }),
    });
    renderPanel();

    expect(
      screen.getByText("部分旧录像无法自动清理，部分录像正在录制/处理"),
    ).toBeInTheDocument();
    expect(document.body.textContent).toContain("全局：超出 2.0 MB");
    expect(document.body.textContent).toContain("房间乙：超出 5.0 MB");
    expect(document.body.textContent).not.toContain("房间丙：超出 3.0 MB");

    await user.click(screen.getByRole("button", { name: "展开其余 1 项" }));
    expect(document.body.textContent).toContain("房间丙：超出 3.0 MB");

    await user.click(screen.getByRole("button", { name: "收起" }));
    expect(document.body.textContent).not.toContain("房间丙：超出 3.0 MB");
  });

  it("历史录像缺少可信身份时不再展示提示但仍计入占用", async () => {
    const snapshot = makeSnapshot({
      enabled: true,
      occupancy: {
        heldBytes: 4 * MB,
        completedBytes: 2 * MB,
        recordingBytes: 0,
        unavailableBytes: 0,
        unmanagedBytes: 2 * MB,
        unmanagedFiles: 1,
        pendingTrashBytes: 0,
        files: 2,
      },
    });
    await setStore({ snapshot });
    renderPanel();
    expect(screen.queryByText(/可信身份|可信视频指纹/)).not.toBeInTheDocument();
    expect(screen.getByText("录像总大小")).toBeInTheDocument();
    expect(screen.getByText("4.0 MB")).toBeInTheDocument();
  });

  it("F8 键盘可操作开关与结果折叠按钮，Modal 支持 Escape 关闭", async () => {
    const user = userEvent.setup();
    const snapshot = makeSnapshot({
      enabled: false,
      batch: null,
    });
    await setStore({ snapshot });
    actions.saveGlobalLimit.mockResolvedValue({
      status: "confirmation_required",
      candidateCount: 1,
      candidateBytes: 3 * GB,
      candidates: [
        {
          recordingId: "rec-old",
          title: "旧录像",
          roomName: "旧房间",
          sizeBytes: 3 * GB,
          hitScope: "global",
        },
      ],
    });
    const { unmount } = renderPanel();

    await user.tab();
    expect(screen.getByText("立即检查").closest("button")).toHaveFocus();
    await user.tab();
    const switchControl = screen.getByRole("switch", {
      name: "启用自动清理",
    });
    expect(switchControl).toHaveFocus();
    await user.keyboard(" ");
    expect(actions.setEnabled).not.toHaveBeenCalled();
    const enableDialog = await screen.findByRole("dialog");
    expect(
      within(enableDialog).getByText("确认开启自动清理"),
    ).toBeInTheDocument();
    enableDialog.focus();
    await user.keyboard("{Escape}");
    await expectModalClosed();
    expect(actions.setEnabled).not.toHaveBeenCalled();

    await setStore({
      snapshot: makeSnapshot({ enabled: true, results: [makeResult()] }),
    });
    const toggle = await screen.findByRole("button", {
      name: /最近清理/,
    });
    toggle.focus();
    await user.keyboard("{Enter}");
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    await user.keyboard(" ");
    expect(toggle).toHaveAttribute("aria-expanded", "false");

    const globalRow = document.querySelector(
      ".lr-storage-limit-row",
    ) as HTMLElement;
    await user.click(
      within(globalRow).getByRole("button", { name: /修\s*改/ }),
    );
    await user.click(
      within(globalRow).getByRole("button", { name: /应\s*用/ }),
    );
    const dialog = await waitFor(() => {
      const found = screen
        .getAllByRole("dialog")
        .find((item) => item.textContent?.includes("确认新的全局存储上限"));
      expect(found).toBeTruthy();
      return found as HTMLElement;
    });
    expect(dialog).toHaveAttribute("role", "dialog");
    await user.click(buttonByText(dialog, "取消"));
    await expectModalClosed();
    expect(actions.saveGlobalLimit).toHaveBeenCalledTimes(1);
    unmount();
  });

  it("展示待核对录像、异常原因并可触发重新核对", async () => {
    const user = userEvent.setup();
    const snapshot = makeSnapshot({
      enabled: true,
      pendingReview: [
        {
          recordingId: "rec-review",
          title: "异常录像A",
          roomId: "room-1",
          roomName: "测试直播间",
          reason: "上次移入回收站结果待核对，该录像已暂停自动清理",
          paths: ["/recordings/review.mp4"],
        },
      ],
    });
    await setStore({ snapshot });
    renderPanel();

    expect(screen.getByText("待核对录像")).toBeInTheDocument();
    expect(
      screen.getByText("上次移入回收站结果待核对，该录像已暂停自动清理"),
    ).toBeInTheDocument();
    actions.reviewRecording.mockResolvedValueOnce({
      resolved: false,
      reason: "原位置文件缺失，移动结果无法确认",
      canConfirmMissing: true,
      snapshot,
    });
    await user.click(screen.getByRole("button", { name: /重新核对/ }));
    expect(actions.reviewRecording).toHaveBeenCalledWith("rec-review");
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /重新核对/ })).not.toHaveClass(
        "ant-btn-loading",
      ),
    );
    expect(
      screen.getByRole("button", { name: /确认原位置缺失/ }),
    ).toBeInTheDocument();
    actions.reviewRecording.mockResolvedValueOnce({
      resolved: true,
      reason: null,
      snapshot: makeSnapshot({ enabled: true, pendingReview: [] }),
    });
    await user.click(screen.getByRole("button", { name: /确认原位置缺失/ }));
    expect(actions.reviewRecording).toHaveBeenLastCalledWith(
      "rec-review",
      "confirm-missing",
    );
  });
});
