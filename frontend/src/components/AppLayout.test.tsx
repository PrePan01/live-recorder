// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createBrowserRouter, RouterProvider } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import { useState } from "react";
import { useSettingsLeaveGuard } from "../pages/Settings/hooks/useSettingsLeaveGuard";
import * as diagnostics from "../utils/error/errorDiagnostics";
import { getRouteLoader } from "../routes/preload";
import { appRoutes } from "../routes/appRoutes";
import { useBootStore } from "../stores/bootStore";
import { useServiceStore } from "../stores/serviceStore";
import { useSettingsStore } from "../stores/settingsStore";

vi.mock("../theme", () => ({ useAppTheme: () => ({ mode: "light" }) }));
vi.mock("../hooks/useSSE", () => ({ useSSE: vi.fn() }));
vi.mock("../stores/bootStore", async (original) => ({
  ...(await original<typeof import("../stores/bootStore")>()),
  subscribeBridgeEvents: () => () => {},
}));
vi.mock("./StatusBar", () => ({ default: () => null }));
vi.mock("./AppVersion", () => ({ default: () => null }));
vi.mock("./preview/PreviewHost", () => ({ default: () => null }));
vi.mock("./RecordingCompleteNotice", () => ({ default: () => null }));
vi.mock("./UploadExitDialog", () => ({ default: () => null }));
vi.mock("./SetupCelebration", () => ({ default: () => null }));
vi.mock("./OpenList2faModal", () => ({ default: () => null }));
vi.mock("./GlobalErrorNotice", () => ({ default: () => null }));
vi.mock("../pages/Setup", () => ({ default: () => <h1>首次配置</h1> }));
vi.mock("../pages/Startup", () => ({ default: () => <h1>正在启动</h1> }));
vi.mock("../pages/Monitor", () => ({ default: () => <h1>监控页</h1> }));
vi.mock("../pages/Rooms", () => ({ default: () => <h1>房间页</h1> }));
vi.mock("../pages/History", () => ({ default: () => <h1>历史页</h1> }));
vi.mock("../pages/Settings", () => ({ default: Settings }));
vi.mock("../pages/Stats", () => ({ default: () => <h1>统计页</h1> }));
vi.mock("../pages/Wall", () => ({ default: () => <h1>直播墙页</h1> }));

const prepare = vi.fn();
function Settings() {
  const [respond, setRespond] = useState<(leave: boolean) => void>();
  useSettingsLeaveGuard(() => true, () => {
    prepare();
    return new Promise<boolean>((resolve) => setRespond(() => (leave: boolean) => {
      setRespond(undefined);
      resolve(leave);
    }));
  });
  return respond ? (
    <>
      <button onClick={() => respond(false)}>取消</button>
      <button onClick={() => respond(true)}>离开</button>
    </>
  ) : <h1>设置页</h1>;
}

let router: ReturnType<typeof createBrowserRouter>;
function mount(path = "/monitor", setupCompleted = true, ready = true) {
  HTMLElement.prototype.scrollTo = vi.fn();
  history.replaceState(null, "", path);
  useBootStore.setState({ state: ready ? "ready" : "degraded" });
  useServiceStore.setState({
    status: {
      state: "running",
      version: null,
      disk: { freeBytes: 1, totalBytes: 2 },
      activeRecordings: 0,
      setupCompleted,
    },
  });
  vi.spyOn(useSettingsStore.getState(), "load").mockResolvedValue();
  router = createBrowserRouter(appRoutes);
  render(<RouterProvider router={router} />);
}

afterEach(() => {
  cleanup();
  router.dispose();
  prepare.mockClear();
  vi.restoreAllMocks();
});

it("侧栏切换时地址、菜单和页面在路由通知时已经一致", () => {
  mount();
  const commits: unknown[] = [];
  router.subscribe((state, options) => {
    commits.push([
      state.location.pathname,
      options.flushSync,
      document.querySelector(".ant-menu-item-selected")?.textContent,
      document.querySelector("h1")?.textContent,
    ]);
  });
  for (const label of ["直播间", "录制历史", "监控总览", "监控总览"]) {
    fireEvent.click(screen.getByText(label));
  }
  expect(commits).toEqual([
    ["/rooms", true, "直播间", "房间页"],
    ["/history", true, "录制历史", "历史页"],
    ["/monitor", true, "监控总览", "监控页"],
  ]);
});

it("懒加载页可以连续切换，迟到的模块不会覆盖最后一次导航", async () => {
  mount();
  await act(async () => {
    for (const label of ["统计看板", "直播墙", "录制历史"]) {
      fireEvent.click(screen.getByText(label));
      if (label !== "录制历史") {
        expect(screen.getByRole("status", { name: "正在加载页面" })).toBeTruthy();
        expect(document.querySelector("main .lr-page-header")?.textContent).toBe(label);
        expect(document.querySelector("main .ant-spin-spinning")).toBeNull();
        expect(screen.queryByText("监控页")).toBeNull();
      }
    }
    await Promise.all([import("../pages/Stats"), import("../pages/Wall")]);
  });
  expect(location.pathname).toBe("/history");
  expect(screen.getByRole("heading").textContent).toBe("历史页");
});

it("设置拦截后可取消或确认离开", async () => {
  mount();
  await act(async () => {
    fireEvent.click(screen.getByText("设置"));
    await import("../pages/Settings");
  });
  await screen.findByText("设置页");
  fireEvent.click(screen.getByText("直播间"));
  const cancel = await screen.findByText("取消");
  // 关闭弹窗后，离开守卫还要异步重置路由拦截状态。
  await act(async () => { fireEvent.click(cancel); });
  expect(prepare).toHaveBeenCalledTimes(1);
  expect(location.pathname).toBe("/settings");
  expect(screen.getByRole("heading").textContent).toBe("设置页");
  fireEvent.click(screen.getByText("录制历史"));
  const approve = await screen.findByText("离开");
  expect(prepare).toHaveBeenCalledTimes(2);
  await act(async () => { fireEvent.click(approve); });
  expect(location.pathname).toBe("/history");
  expect(screen.getByRole("heading").textContent).toBe("历史页");
});

it("直接打开带查询参数的页面，前进后退仍由同一套路由处理", async () => {
  mount("/rooms?focus=example");
  expect(screen.getByRole("heading").textContent).toBe("房间页");
  fireEvent.click(screen.getByText("录制历史"));
  await act(async () => { await router.navigate(-1); });
  await screen.findByText("房间页");
  expect(location.search).toBe("?focus=example");
  await act(async () => { await router.navigate(1); });
  await screen.findByText("历史页");
  expect(location.pathname).toBe("/history");
});

it("服务启动期间保留历史页深链接", async () => {
  mount("/history?roomId=example", true, false);
  expect(screen.getByRole("heading").textContent).toBe("正在启动");
  useBootStore.setState({ state: "ready" });
  await screen.findByText("历史页");
  expect(location.search).toBe("?roomId=example");
});

it("未完成首次配置时转到设置向导", async () => {
  mount("/rooms", false);
  await screen.findByText("首次配置");
  expect(location.pathname).toBe("/setup");
});

it("完成首次配置后返回监控总览", async () => {
  mount("/setup");
  await screen.findByText("监控页");
  expect(location.pathname).toBe("/monitor");
});

it("仅持久记录仍然不一致的最后一次导航，不自动重试", async () => {
  mount();
  vi.useFakeTimers();
  try {
    const report = vi.spyOn(diagnostics, "reportError");
    const navigate = vi.spyOn(router, "navigate").mockImplementation(async (to) => {
      history.pushState(null, "", String(to));
    });
    fireEvent.click(screen.getByText("直播间"));
    fireEvent.click(screen.getByText("录制历史"));
    expect(report).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(report).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenCalledWith(
      "navigation.commit",
      expect.stringContaining("/monitor → /history，导航已结束"),
    );
    expect(navigate).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});

it("保存期间连续切换只确认一次，并在保存完成时前往最后点击的页面", async () => {
  mount();
  await act(async () => {
    fireEvent.click(screen.getByText("设置"));
    await import("../pages/Settings");
  });
  fireEvent.click(screen.getByText("直播间"));
  const approve = await screen.findByText("离开");
  await act(async () => {
    fireEvent.click(screen.getByText("统计看板"));
    fireEvent.click(screen.getByText("录制历史"));
    fireEvent.click(approve);
  });
  expect(prepare).toHaveBeenCalledTimes(1);
  expect(location.pathname).toBe("/history");
  expect(screen.getByRole("heading").textContent).toBe("历史页");
});

it("多次切换后取消离开仍在设置页，下次离开重新确认", async () => {
  mount();
  await act(async () => {
    fireEvent.click(screen.getByText("设置"));
    await import("../pages/Settings");
  });
  fireEvent.click(screen.getByText("直播间"));
  const cancel = await screen.findByText("取消");
  fireEvent.click(screen.getByText("录制历史"));
  await act(async () => { fireEvent.click(cancel); });
  expect(location.pathname).toBe("/settings");
  expect(prepare).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByText("直播间"));
  const approve = await screen.findByText("离开");
  expect(prepare).toHaveBeenCalledTimes(2);
  await act(async () => { fireEvent.click(approve); });
  expect(location.pathname).toBe("/rooms");
});

it("地址变化前导航失败也记录错误，不重试且允许再次切页", async () => {
  mount();
  const report = vi.spyOn(diagnostics, "reportError");
  const error = new Error("navigation rejected");
  const navigate = vi.spyOn(router, "navigate").mockRejectedValueOnce(error);
  await act(async () => { fireEvent.click(screen.getByText("直播间")); });
  expect(report).toHaveBeenCalledExactlyOnceWith("navigation.error", error);
  expect(navigate).toHaveBeenCalledTimes(1);
  expect(location.pathname).toBe("/monitor");
  fireEvent.click(screen.getByText("录制历史"));
  expect(location.pathname).toBe("/history");
});

it("已预加载的路由首次进入就同步显示正文，返回时也不闪加载占位", async () => {
  mount();
  await getRouteLoader("/settings")();
  fireEvent.click(screen.getByText("设置"));
  expect(location.pathname).toBe("/settings");
  expect(screen.getByRole("heading").textContent).toBe("设置页");
  expect(screen.queryByRole("status", { name: "正在加载页面" })).toBeNull();
  fireEvent.click(screen.getByText("直播间"));
  const leave = await screen.findByText("离开");
  await act(async () => { fireEvent.click(leave); });
  expect(location.pathname).toBe("/rooms");
  fireEvent.click(screen.getByText("设置"));
  expect(screen.getByRole("heading").textContent).toBe("设置页");
  expect(screen.queryByRole("status", { name: "正在加载页面" })).toBeNull();
});
