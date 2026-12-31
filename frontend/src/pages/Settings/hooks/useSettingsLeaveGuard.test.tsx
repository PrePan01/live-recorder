// @vitest-environment jsdom
import { StrictMode } from "react";
import { act, cleanup, render } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import { SettingsSaveQueue } from "../model/saveQueue";
import { useSettingsLeaveGuard } from "./useSettingsLeaveGuard";

let router: ReturnType<typeof createMemoryRouter>;

function mount(hasUnsaved: () => boolean, prepare: () => Promise<boolean>) {
  function Settings() {
    useSettingsLeaveGuard(hasUnsaved, prepare);
    return <div>设置</div>;
  }
  router = createMemoryRouter([
    { path: "/settings", Component: Settings },
    { path: "/rooms", element: <div>直播间</div> },
    { path: "/history", element: <div>录制历史</div> },
  ], { initialEntries: ["/rooms", "/settings"] });
  render(<StrictMode><RouterProvider router={router} /></StrictMode>);
}

afterEach(() => {
  cleanup();
  router.dispose();
});

it("保存队列只提交一次，返回导航被后一次带查询参数的跳转替代", async () => {
  const queue = new SettingsSaveQueue();
  let finish!: () => void;
  const save = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
  queue.enqueue("theme", { theme: "dark" }, save, 60000);
  const flush = vi.fn(() => queue.flush());
  mount(queue.hasUnsaved, flush);
  await act(async () => { await router.navigate(-1); });
  expect(save).toHaveBeenCalledExactlyOnceWith({ theme: "dark" });
  expect(router.state.location.pathname).toBe("/settings");
  await act(async () => {
    await router.navigate("/history?roomId=test");
    finish();
  });
  expect(router.state.location).toMatchObject({ pathname: "/history", search: "?roomId=test" });
  expect(flush).toHaveBeenCalledTimes(1);
  expect(save).toHaveBeenCalledTimes(1);
  expect(queue.hasUnsaved()).toBe(false);
  queue.dispose();
});

it("设置页内跳转不触发保存，保存异常后留在原页并允许再次离开", async () => {
  const prepare = vi.fn(async () => true).mockRejectedValueOnce(new Error("保存异常"));
  mount(() => true, prepare);
  await act(async () => { await router.navigate("/settings#storage-files"); });
  expect(prepare).not.toHaveBeenCalled();
  await act(async () => { await router.navigate("/rooms"); });
  expect(router.state.location).toMatchObject({ pathname: "/settings", hash: "#storage-files" });
  await act(async () => { await router.navigate("/history"); });
  expect(router.state.location.pathname).toBe("/history");
  expect(prepare).toHaveBeenCalledTimes(2);
});

it("设置页卸载后迟到的保存结果不再触发导航", async () => {
  let finish!: (leave: boolean) => void;
  mount(() => true, () => new Promise<boolean>((resolve) => { finish = resolve; }));
  await act(async () => { await router.navigate("/history"); });
  cleanup();
  await act(async () => { finish(true); });
  expect(router.state.location.pathname).toBe("/settings");
});
