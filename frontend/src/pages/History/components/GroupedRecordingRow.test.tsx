// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import GroupedRecordingRow from "./GroupedRecordingRow";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function rows(count: number) {
  return (
    <table>
      <tbody>
        {Array.from({ length: count }, (_, index) => (
          <GroupedRecordingRow key={index} data-row-key={String(index)}>
            <td>title</td>
            <td>actions</td>
          </GroupedRecordingRow>
        ))}
        <GroupedRecordingRow>
          <td colSpan={2}>warning</td>
        </GroupedRecordingRow>
      </tbody>
    </table>
  );
}

it("reserves space and shares one frame budget across groups", () => {
  vi.useFakeTimers();
  const first = render(rows(2));
  const second = render(rows(4));
  expect(first.getAllByText("warning")).toHaveLength(2);
  expect(
    first.container.querySelector("td[aria-busy]")?.getAttribute("colspan"),
  ).toBe("2");
  act(() => vi.advanceTimersToNextFrame());
  expect(first.getAllByText("actions")).toHaveLength(3);
  first.unmount();
  act(() => vi.advanceTimersToNextFrame());
  expect(second.getAllByText("actions")).toHaveLength(4);
});

it("cancels pending work when a group closes mid-render", () => {
  vi.useFakeTimers();
  const group = render(rows(20));
  act(() => vi.advanceTimersToNextFrame());
  group.unmount();
  expect(vi.getTimerCount()).toBe(0);
  const next = render(rows(3));
  act(() => vi.advanceTimersToNextFrame());
  expect(next.getAllByText("title")).toHaveLength(3);
});
