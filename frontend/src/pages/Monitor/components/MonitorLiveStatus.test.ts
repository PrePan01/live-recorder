import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import LiveStatusTag from "../../../components/LiveStatusTag";
import { monitorLiveStatus } from "../../../utils/room/liveStatus";

it.each([null, "live", "offline", "restricted", "unknown"] as const)(
  "shows 检测中 during both automatic and manual checks over %s",
  (lastLiveStatus) => {
    const room = { lastLiveStatus, monitorState: "idle" as const };
    for (const status of [
      monitorLiveStatus({ ...room, monitorState: "checking" }, false),
      monitorLiveStatus(room, true),
    ]) {
      const html = renderToStaticMarkup(createElement(LiveStatusTag, { status }));
      expect(html).toContain("检测中");
      expect(html).toContain("lr-live-status-dot--checking");
      expect(html).not.toMatch(/直播中|待检测|未开播|状态未知|受限/);
    }
    expect(monitorLiveStatus(room, false)).toBe(lastLiveStatus);
  },
);
