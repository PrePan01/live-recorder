// @vitest-environment jsdom
import { StrictMode, Suspense } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import LazyRouteErrorBoundary from "./LazyRouteErrorBoundary";
import { retryableLazy } from "../routes/retryableLazy";

vi.mock("../utils/error/errorDiagnostics", () => ({ reportError: vi.fn() }));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const retry = () => fireEvent.click(screen.getByRole("button", { name: /重\s*试/ }));

it("模块失败后每次手动重试只加载一次，成功后复用已加载的页面", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const load = vi.fn(async () => ({ default: () => <h1>加载成功</h1> }))
    .mockRejectedValueOnce(new Error("ChunkLoadError"))
    .mockRejectedValueOnce(new Error("network unavailable"));
  const Page = retryableLazy(load);
  const view = (
    <StrictMode>
      <LazyRouteErrorBoundary>
        <Suspense fallback="加载中"><Page /></Suspense>
      </LazyRouteErrorBoundary>
    </StrictMode>
  );
  const first = render(view);
  await screen.findByText("页面加载失败");
  expect(load).toHaveBeenCalledTimes(1);
  await act(async () => { retry(); });
  expect(screen.getByText("页面加载失败")).toBeTruthy();
  expect(load).toHaveBeenCalledTimes(2);
  await act(async () => { retry(); });
  expect(screen.getByText("加载成功")).toBeTruthy();
  first.unmount();
  render(view);
  expect(screen.getByText("加载成功")).toBeTruthy();
  expect(load).toHaveBeenCalledTimes(3);
});

it("子组件加载失败后离开再返回，仅重新加载失败的模块", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const child = vi.fn(async () => ({ default: ({ title }: { title: string }) => <h1>{title}</h1> }))
    .mockRejectedValueOnce(new Error("Failed to fetch"));
  const Child = retryableLazy(child);
  const parent = vi.fn(async () => ({ default: () => <Child title="列表" /> }));
  const Page = retryableLazy(parent);
  const view = (
    <LazyRouteErrorBoundary>
      <Suspense fallback="加载中"><Page /></Suspense>
    </LazyRouteErrorBoundary>
  );
  const first = render(view);
  await screen.findByText("页面加载失败");
  first.unmount();
  render(view);
  await screen.findByText("列表");
  expect(child).toHaveBeenCalledTimes(2);
  expect(parent).toHaveBeenCalledTimes(1);
});

it("普通渲染错误仍可重试且无需重新导入模块", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  let fail = true;
  const load = vi.fn(async () => ({
    default: () => {
      if (fail) throw new Error("render error");
      return <h1>已恢复</h1>;
    },
  }));
  const Page = retryableLazy(load);
  render(
    <LazyRouteErrorBoundary>
      <Suspense fallback="加载中"><Page /></Suspense>
    </LazyRouteErrorBoundary>,
  );
  await screen.findByText("页面渲染出错");
  expect(screen.queryByText("重新加载界面")).toBeNull();
  fail = false;
  retry();
  expect(screen.getByText("已恢复")).toBeTruthy();
  expect(load).toHaveBeenCalledTimes(1);
});
