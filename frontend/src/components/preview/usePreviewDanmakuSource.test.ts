import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { fetchPreviewDanmakuListPage, fetchDanmakuListPage } from "../../api/danmaku";
import type { DanmakuStatus } from "../../types/danmaku";
import { useDanmakuListModal, useDanmakuListVisibility } from "../danmuku/DanmakuListModalLayout";
import { usePreviewDanmakuSource } from "./usePreviewDanmakuSource";

vi.mock("../../api/danmaku", () => ({
  fetchPreviewDanmakuListPage: vi.fn(),
  fetchDanmakuListPage: vi.fn(),
}));

function render(recordingId?: string, status: DanmakuStatus | null = null) {
  const capture = vi.fn<(value: ReturnType<typeof usePreviewDanmakuSource>) => void>();
  function PreviewList() {
    const source = usePreviewDanmakuSource("room", recordingId, status);
    capture(source);
    const visibility = useDanmakuListVisibility(source.listId);
    return useDanmakuListModal({
      visibility, playerWidth: 900, live: true, onSeek: vi.fn(), previewOnly: source.previewOnly,
    }).toggle;
  }
  const html = renderToStaticMarkup(createElement(PreviewList));
  expect(html).toContain('aria-label="弹幕列表"');
  return capture.mock.lastCall![0];
}

it.each([undefined, "rec"])("shows a temporary list with no recording collector (recordingId=%s)", async id => {
  const source = render(id);
  expect(source.previewOnly).toBe(true);
  expect(source.keepCacheLease).toBe(true);
  expect(source.reader()).toBeNull();
  const signal = new AbortController().signal;
  await source.reader("lease")!("latest", signal);
  expect(fetchPreviewDanmakuListPage).toHaveBeenCalledWith("room", "lease", "latest", signal);
  expect(fetchDanmakuListPage).not.toHaveBeenCalled();
});

it("uses file pages only for the current recording's collector", () => {
  const status: DanmakuStatus = { recordingId: "rec", state: "collecting", since: 123 };
  expect(render("another", status).previewOnly).toBe(true);
  const source = render("rec", status);
  expect(source.listId).toBe("rec");
  expect(source.previewOnly).toBe(false);
  expect(source.reader()).toBeUndefined();
});
