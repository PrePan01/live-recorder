import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { MemoryRouter } from "react-router-dom";
import RoomPolicyFields from "./RoomPolicyFields";
import type { RoomEffectivePolicy } from "../../../types/room";
import type { Settings } from "../../../types/settings";

function render(enabled: boolean, batch = false, reminder = false) {
  return renderToStaticMarkup(
    createElement(
      MemoryRouter,
      null,
      createElement(RoomPolicyFields, {
        value: { liveNotificationEnabled: reminder },
        settings: {
          mail: { enabled },
          checkIntervalSec: { default: 60 },
        } as Settings,
        onChange: () => {},
        presentation: batch ? "form" : "console",
        batch,
      }),
    ),
  );
}

describe("room live reminder", () => {
  it.each([false, true])(
    "shows only the live reminder regardless of global mail configuration (batch=%s)",
    (batch) => {
      for (const mailEnabled of [false, true]) {
        const markup = render(mailEnabled, batch);
        expect(markup).toContain('aria-label="开播提醒"');
        expect(markup).not.toContain('aria-label="邮件通知"');
        expect(markup).not.toContain('aria-label="桌面通知"');
        if (!batch) {
          expect(markup).toMatch(
            /aria-label="开播提醒"[^>]*aria-checked="false"/,
          );
          expect(render(mailEnabled, batch, true)).toMatch(
            /aria-label="开播提醒"[^>]*aria-checked="true"/,
          );
        }
      }
    },
  );
});

describe("room danmaku saving", () => {
  it.each([false, true])("requires the global switch for single and batch controls (batch=%s)", (batch) => {
    const markup = (enabled?: boolean, danmakuEnabled: boolean | null = true) =>
      renderToStaticMarkup(
        createElement(RoomPolicyFields, {
          value: { danmakuEnabled },
          settings: enabled === undefined ? null : { danmaku: { enabled } } as Settings,
          presentation: batch ? "form" : "console",
          batch,
          onChange: () => {},
        }),
      );
    expect(markup()).not.toContain("弹幕保存");
    expect(markup(false)).not.toContain("弹幕保存");
    expect(markup(true)).toContain('aria-label="弹幕保存"');
    if (!batch) {
      expect(markup(true, null)).toMatch(/aria-label="弹幕保存"[^>]*aria-checked="true"/);
      expect(markup(true, false)).toMatch(/aria-label="弹幕保存"[^>]*aria-checked="false"/);
    }
  });
});

describe("room auto upload", () => {
  const markup = (autoUpload?: boolean, uploadEnabled?: boolean | null, batch = false) =>
    renderToStaticMarkup(
      createElement(RoomPolicyFields, {
        value: { uploadEnabled },
        settings: { autoUpload } as Settings,
        presentation: batch ? "form" : "console",
        hideEnabled: !batch,
        batch,
        onChange: () => {},
      }),
    );

  it.each([false, true])("requires the global switch even for legacy opt-ins (batch=%s)", (batch) => {
    expect(markup(undefined, true, batch)).not.toContain("自动上传");
    expect(markup(false, true, batch)).not.toContain("自动上传");
    expect(markup(true, undefined, batch)).toMatch(/aria-label="开播提醒".*aria-label="自动上传"/);
  });
  it.each([undefined, null, true, false])("defaults to on unless explicitly disabled (%s)", (value) => {
    expect(markup(true, value)).toMatch(
      new RegExp('aria-label="自动上传"[^>]*aria-checked="' + String(value !== false) + '"'),
    );
  });
});

describe("effective policy updates", () => {
  it("updates inherited switches and values when a refreshed room arrives", () => {
    const settings = {
      autoRecord: true,
      danmaku: { enabled: true },
      quality: "720p",
      checkIntervalDefaults: { bilibili: 45 },
    } as Settings;
    const effective: RoomEffectivePolicy = {
      autoRecord: { value: false, source: "global" },
      danmakuEnabled: { value: false, source: "global" },
      quality: { value: "original", source: "global" },
      checkIntervalSec: { value: 60, source: "global" },
    };
    const renderPolicy = (policy: RoomEffectivePolicy) =>
      renderToStaticMarkup(
        createElement(
          MemoryRouter,
          null,
          createElement(RoomPolicyFields, {
            value: {
              autoRecord: null,
              danmakuEnabled: null,
              quality: null,
              checkIntervalSec: null,
            },
            effective: policy,
            settings,
            platform: "bilibili",
            presentation: "console",
            onChange: () => {},
          }),
        ),
      );
    expect(renderPolicy(effective)).toMatch(
      /aria-label="自动录制"[^>]*aria-checked="false"/,
    );
    const updated = renderPolicy({
      autoRecord: { value: true, source: "global" },
      danmakuEnabled: { value: true, source: "global" },
      quality: { value: "720p", source: "global" },
      checkIntervalSec: { value: 45, source: "global" },
    });
    expect(updated).toMatch(/aria-label="自动录制"[^>]*aria-checked="true"/);
    expect(updated).toMatch(/aria-label="弹幕保存"[^>]*aria-checked="true"/);
    expect(updated).toContain("45 秒");
    expect(updated).toContain("720p");
  });
});
