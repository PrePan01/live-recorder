// @vitest-environment jsdom
import { useEffect } from "react";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import RecordingGroupPanel from "./RecordingGroupPanel";
import GroupedRecordingRow from "./GroupedRecordingRow";
import { afterGroupedRows } from "./groupedRowQueue";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function Rows({ ready }: { ready: () => void }) {
  useEffect(() => afterGroupedRows(ready), [ready]);
  return (
    <table>
      <tbody>
        {[1, 2, 3, 4].map((id) => (
          <GroupedRecordingRow key={id} data-row-key={String(id)}>
            <td>row {id}</td>
          </GroupedRecordingRow>
        ))}
      </tbody>
    </table>
  );
}

function setup() {
  vi.useFakeTimers();
  const view = render(
    <RecordingGroupPanel label="recordings">
      {(ready) => <Rows ready={ready} />}
    </RecordingGroupPanel>,
  );
  const toggle = view.getByRole("button");
  const panel = document.getElementById(toggle.getAttribute("aria-controls")!)!;
  return {
    ...view,
    toggle,
    panel,
    click: () => fireEvent.click(toggle),
    frame: () => act(() => vi.advanceTimersToNextFrame()),
  };
}

it("keeps unfinished rows hidden and releases the table without motion", async () => {
  const { click, frame, panel, toggle, queryByText } = setup();
  click();
  frame();
  expect(panel.hasAttribute("inert")).toBe(true);
  expect(queryByText("row 4")).toBeNull();
  frame();
  expect(queryByText("row 4")).toBeTruthy();
  expect(panel.hasAttribute("inert")).toBe(false);
  expect(toggle.getAttribute("aria-busy")).toBe("false");
  await act(async () => {
    click();
  });
  expect(queryByText("row 4")).toBeNull();
});

it("cancels a partial open and never reopens from stale frame work", () => {
  const { click, frame, toggle, panel } = setup();
  click();
  frame();
  click();
  frame();
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(panel.querySelector("table")).toBeNull();
});

it("keeps mounted rows when an in-flight close is reversed", async () => {
  const { click, frame, panel, queryByText } = setup();
  click();
  frame();
  frame();
  const row = queryByText("row 4");
  expect(row).toBeTruthy();
  let finish!: () => void;
  const finished = new Promise<void>((resolve) => {
    finish = resolve;
  });
  Object.defineProperty(panel, "getAnimations", {
    value: () => [{ finished }],
  });
  click();
  expect(panel.hasAttribute("inert")).toBe(true);
  click();
  await act(async () => {
    finish();
  });
  expect(panel.hasAttribute("inert")).toBe(false);
  expect(queryByText("row 4")).toBe(row);
});
