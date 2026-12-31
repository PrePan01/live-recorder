// @vitest-environment jsdom
import { Suspense, useState } from "react";
import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useDeferredContentRender } from "../hooks/useDeferredContentRender";
import { shareRouteLoader } from "../routes/preload";
import { retryableLazy } from "../routes/retryableLazy";
import RouteLoading from "./RouteLoading";
import { EChartCard } from "../pages/Stats/components/EChartCard";

vi.mock("../pages/Stats/components/EChartCanvas", () => ({
  default: () => <div>图表画布</div>,
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("立即保留目标页标题和占位，满 150ms 才显示转圈", () => {
  vi.useFakeTimers();
  const { container } = render(<RouteLoading title="设置" />);
  expect(screen.getByRole("status", { name: "正在加载页面" })).toBeTruthy();
  expect(screen.getByText("设置")).toBeTruthy();
  expect(container.querySelector(".lr-route-skeleton")).toBeTruthy();
  act(() => { vi.advanceTimersByTime(149); });
  expect(container.querySelector(".ant-spin-spinning")).toBeNull();
  act(() => { vi.advanceTimersByTime(1); });
  expect(container.querySelector(".ant-spin-spinning")).toBeTruthy();
});

it("快速切页取消旧计时，新页面独立计算等待时间", () => {
  vi.useFakeTimers();
  const { container, rerender } = render(<RouteLoading key="a" title="设置" />);
  act(() => { vi.advanceTimersByTime(100); });
  rerender(<RouteLoading key="b" title="直播墙" />);
  act(() => { vi.advanceTimersByTime(100); });
  expect(screen.queryByText("设置")).toBeNull();
  expect(container.querySelector(".ant-spin-spinning")).toBeNull();
  rerender(<div>直播墙已就绪</div>);
  act(() => { vi.advanceTimersByTime(200); });
  expect(container.querySelector(".lr-route-loading")).toBeNull();
});

it("短暂的图表数据请求不显示转圈，慢请求保留反馈", async () => {
  const chart = (loading: boolean) => <EChartCard title="统计" option={null} chartName="test" loading={loading} />;
  const { container, rerender } = render(chart(false));
  await screen.findByText("图表画布");
  vi.useFakeTimers();
  rerender(chart(true));
  act(() => { vi.advanceTimersByTime(80); });
  expect(container.querySelector(".ant-spin-spinning")).toBeNull();
  rerender(chart(false));
  rerender(chart(true));
  act(() => { vi.advanceTimersByTime(150); });
  expect(container.querySelector(".ant-spin-spinning")).toBeTruthy();
});

it("列表无需等待固定动画帧即可在标题提交后渲染", () => {
  const frame = vi.spyOn(window, "requestAnimationFrame").mockReturnValue(0);
  const { result } = renderHook(() => useDeferredContentRender());
  expect(result.current).toBe(true);
  expect(frame).not.toHaveBeenCalled();
});

it("预加载和进入页面共用一次导入，完成后重渲染保留页面状态", async () => {
  function Counter() {
    const [count, setCount] = useState(0);
    return <button onClick={() => setCount(count + 1)}>{count}</button>;
  }
  let finish!: () => void;
  const gate = new Promise<void>((resolve) => { finish = resolve; });
  const load = vi.fn(async () => {
    await gate;
    return { default: Counter };
  });
  const shared = shareRouteLoader(load);
  const Page = retryableLazy(shared);
  const pending = shared();
  const view = () => <Suspense fallback="加载中"><Page /></Suspense>;
  const { rerender } = render(view());
  expect(shared.peek()).toBeUndefined();
  expect(shared()).toBe(pending);
  await act(async () => { finish(); await pending; });
  fireEvent.click(screen.getByRole("button"));
  rerender(view());
  expect(screen.getByRole("button").textContent).toBe("1");
  expect(load).toHaveBeenCalledTimes(1);
});

it("预加载失败不污染缓存，下次成功后首帧直接显示页面", async () => {
  const load = vi.fn(async () => ({ default: () => <div>已就绪</div> }))
    .mockRejectedValueOnce(new Error("网络中断"));
  const shared = shareRouteLoader(load);
  const Page = retryableLazy(shared);
  await expect(shared()).rejects.toThrow("网络中断");
  expect(shared.peek()).toBeUndefined();
  await shared();
  render(<Suspense fallback="加载中"><Page /></Suspense>);
  expect(screen.getByText("已就绪")).toBeTruthy();
  expect(screen.queryByText("加载中")).toBeNull();
  expect(load).toHaveBeenCalledTimes(2);
});
