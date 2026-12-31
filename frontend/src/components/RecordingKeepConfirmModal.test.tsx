// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import RecordingKeepConfirmModal from "./RecordingKeepConfirmModal";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function props() {
  return {
    open: true,
    name: "测试房间",
    endReasonText: "网络中断",
    interruptedEnd: true,
    fileName: "录像",
    onFileNameChange: vi.fn(),
    confirming: false,
    onKeep: vi.fn(),
    onDiscard: vi.fn(),
    onCancel: vi.fn(),
  };
}

it("录制通知不抢焦点、不拦截页面 Escape，十秒后只保留一次", () => {
  vi.useFakeTimers();
  const prompt = props();
  const page = render(<input aria-label="搜索" />);
  const search = screen.getByLabelText("搜索");
  search.focus();
  page.rerender(
    <>
      <input aria-label="搜索" />
      <RecordingKeepConfirmModal {...prompt} presentation="notification" />
    </>,
  );
  expect(document.activeElement).toBe(search);
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(document.querySelector(".ant-modal-mask")).toBeNull();
  expect(screen.getByText("结束原因：网络中断")).toBeTruthy();
  fireEvent.keyDown(search, { key: "Escape" });
  expect(prompt.onCancel).not.toHaveBeenCalled();
  act(() => vi.advanceTimersByTime(9000));
  expect(screen.getByText("保留(1)")).toBeTruthy();
  act(() => vi.advanceTimersByTime(11000));
  expect(prompt.onKeep).toHaveBeenCalledTimes(1);
});

it("通知可以编辑文件名，选择删除后停止自动保留", () => {
  vi.useFakeTimers();
  const prompt = props();
  render(<RecordingKeepConfirmModal {...prompt} presentation="notification" />);
  fireEvent.change(screen.getByDisplayValue("录像"), { target: { value: "新名称" } });
  expect(prompt.onFileNameChange).toHaveBeenCalledWith("新名称");
  fireEvent.click(screen.getByText("不保留（删除）"));
  act(() => vi.advanceTimersByTime(11000));
  expect(prompt.onDiscard).toHaveBeenCalledTimes(1);
  expect(prompt.onKeep).not.toHaveBeenCalled();
});

it("选区导出仍以模态框确认且没有倒计时", () => {
  render(<RecordingKeepConfirmModal {...props()} closable autoKeep={false} />);
  expect(screen.getByRole("dialog").getAttribute("aria-modal")).toBe("true");
  expect(screen.queryByText("保留(10)")).toBeNull();
});
