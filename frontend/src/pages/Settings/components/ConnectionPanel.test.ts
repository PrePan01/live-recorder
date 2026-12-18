import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AuthorizationPanel } from "./AuthorizationPanel";
import { QmsgNotifications } from "./NotificationPanels";
import { DEFINITIONS } from "../model/catalog";
import { ConnectionPanel } from "./ConnectionPanel";
import { OrdinaryRow } from "./SettingsPrimitives";
import { SettingsContext } from "../model/SettingsContext";
import { useSettingsModel } from "../model/useSettingsModel";

const controls = vi.hoisted(() => ({
  input: null as null | {
    onChange: (event: { target: { value: string } }) => void;
    onPressEnter?: (event: { nativeEvent: { isComposing: boolean } }) => void;
    value: string;
  },
  buttons: new Map<string, () => void>(),
  platform: "bilibili",
  save: vi.fn(),
  check: vi.fn(),
}));

vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useSyncExternalStore: (_subscribe: unknown, getSnapshot: () => unknown) =>
    getSnapshot(),
}));
vi.mock("../../../api/openlist", () => ({
  updateOpenListConfig: controls.save,
  testOpenList: controls.check,
}));
vi.mock("../../../api/email", () => ({
  updateEmail: controls.save,
  testEmail: controls.check,
}));
vi.mock("../../../api/qmsg", () => ({
  updateQmsg: controls.save,
  testQmsg: controls.check,
}));
vi.mock("../../../api/settings", () => ({ updateSettings: controls.save }));
vi.mock("../../../components/PlatformAuthorizationList", () => ({
  default: ({
    renderSupplement,
    onClear,
  }: {
    renderSupplement: (
      config: { anchor: string; platform: string },
      hasCookie: boolean,
    ) => ReactNode;
    onClear: (platform: string) => void;
  }) => {
    controls.buttons.set("清除", () => onClear(controls.platform));
    return renderSupplement(
      { anchor: controls.platform + "-cookie", platform: controls.platform },
      true,
    );
  },
}));
vi.mock("antd", () => ({
  Tooltip: () => null,
  App: {
    useApp: () => ({
      message: { success: vi.fn(), warning: vi.fn() },
      modal: { confirm: ({ onOk }: { onOk: () => void }) => onOk() },
    }),
  },
  Button: ({
    children,
    onClick,
    disabled,
  }: {
    children: ReactNode;
    onClick: () => void;
    disabled: boolean;
  }) => {
    if (!disabled) controls.buttons.set(String(children), onClick);
    return null;
  },
  Input: Object.assign(() => null, {
    Password: (props: typeof controls.input) => {
      controls.input = props;
      return null;
    },
  }),
  Switch: () => null,
  Popconfirm: () => null,
  InputNumber: () => null,
  Select: () => null,
}));

type SettingsModel = ReturnType<typeof useSettingsModel>;
let model: SettingsModel;
function Harness({ capture }: { capture: (value: SettingsModel) => void }) {
  capture(useSettingsModel());
  return null;
}
let panel: "email" | "openlist" | "qmsg" | "cookie";
function renderPanel() {
  controls.buttons.clear();
  return renderToStaticMarkup(
    createElement(
      SettingsContext.Provider,
      {
        value: {
          ...model,
          loaded: () => true,
          states: model.queue.getSnapshot(),
          models: {
            openlist: { hasToken: true },
            email: { passwordSet: true },
            qmsg: { keySet: true },
          },
          testUploadConnection: controls.check,
        },
      },
      panel === "cookie"
        ? createElement(AuthorizationPanel)
        : panel === "qmsg"
          ? createElement(QmsgNotifications)
          : createElement(ConnectionPanel, { domain: panel }),
    ),
  );
}
function typeCredential(value: string) {
  controls.input!.onChange({ target: { value } });
  renderPanel();
}
beforeEach(() => {
  panel = "openlist";
  vi.useFakeTimers();
  controls.save
    .mockReset()
    .mockResolvedValue({ enabled: false, hasToken: true });
  controls.check.mockReset().mockResolvedValue("ok");
  renderToStaticMarkup(
    createElement(Harness, {
      capture: (value) => {
        model = value;
      },
    }),
  );
  renderPanel();
});
afterEach(() => {
  model.queue.dispose();
  vi.useRealTimers();
});

it.each(["openlist", "email", "qmsg"] as const)(
  "keeps search-only text and empty help paragraphs out of %s rows",
  (domain) => {
    panel = domain;
    const html = renderPanel();
    const fields = DEFINITIONS.filter((def) => def.domain === domain);
    expect(fields.length).toBeGreaterThan(0);
    for (const { id, keywords } of fields) {
      expect(html).toContain(`id="${id}-label"`);
      if (keywords) expect(html).not.toContain(keywords);
    }
    const paragraphs = Array.from(
      html.matchAll(/<p class="lr-settings-row__help">([^<]*)<\/p>/g),
      (match) => match[1],
    );
    expect(paragraphs).toEqual(fields.map((def) => def.description).filter(Boolean));
  },
);

it("shows configured help only below the matching setting label", () => {
  const html = renderToStaticMarkup(
    createElement(
      SettingsContext.Provider,
      { value: model },
      createElement(OrdinaryRow, { id: "concurrency" }),
      createElement(OrdinaryRow, { id: "auto-record" }),
    ),
  );
  expect(html).toContain(
    '最大同时录制数量</label><p class="lr-settings-row__help">可同时录制的直播间数量</p>',
  );
  expect(html.match(/lr-settings-row__help/g)).toHaveLength(1);
  expect(html).not.toContain("关闭后仍继续监测开播状态");
});

const credentials = [
  ["openlist", "token"],
  ["email", "password"],
  ["qmsg", "key"],
  ...["bilibili", "douyin", "xiaohongshu", "douyu", "huya"].map(
    (platform) => ["cookie", platform + "Cookie"] as const,
  ),
] as const;

it.each(credentials)(
  "keeps partial %s %s out of automatic saves and navigation flushes",
  async (domain, field) => {
    panel = domain;
    if (domain === "cookie") controls.platform = field.replace("Cookie", "");
    renderPanel();
    for (const part of ["a", "ab", "abc"]) {
      typeCredential(part);
      await vi.advanceTimersByTimeAsync(3000);
      renderPanel();
      expect(controls.input!.value).toBe(part);
    }
    expect(await model.flush()).toBe(false);
    expect(controls.save).not.toHaveBeenCalled();
    controls.buttons.get("保存")!();
    expect(await model.flush()).toBe(true);
    expect(controls.save).toHaveBeenCalledExactlyOnceWith({ [field]: "abc" });
    renderPanel();
    expect(controls.input!.value).toBe("");
  },
);

it.each(credentials)(
  "keeps failed %s %s edits for retry and discards empty drafts",
  async (domain, field) => {
    panel = domain;
    if (domain === "cookie") controls.platform = field.replace("Cookie", "");
    renderPanel();
    controls.save.mockRejectedValueOnce(new Error("保存失败"));
    typeCredential("secret");
    controls.input!.onPressEnter!({ nativeEvent: { isComposing: true } });
    expect(controls.save).not.toHaveBeenCalled();
    controls.input!.onPressEnter!({ nativeEvent: { isComposing: false } });
    expect(await model.flush()).toBe(false);
    renderPanel();
    expect(controls.input!.value).toBe("secret");
    controls.buttons.get("重试")!();
    expect(await model.flush()).toBe(true);
    typeCredential("partial");
    typeCredential("");
    expect(await model.flush()).toBe(true);
    expect(controls.save.mock.calls).toEqual([
      [{ [field]: "secret" }],
      [{ [field]: "secret" }],
    ]);
  },
);

it.each([
  ["openlist", "token", "测试连接"],
  ["email", "password", "发送测试邮件"],
] as const)(
  "saves %s before testing and preserves later edits",
  async (domain, field, button) => {
    panel = domain;
    renderPanel();
    let finish!: () => void;
    controls.save.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve({ enabled: false, hasToken: true });
        }),
    );
    typeCredential("first");
    controls.buttons.get(button)!();
    expect(controls.save).toHaveBeenCalledExactlyOnceWith({ [field]: "first" });
    expect(controls.check).not.toHaveBeenCalled();
    typeCredential("newer");
    finish();
    await vi.advanceTimersByTimeAsync(1000);
    renderPanel();
    expect(controls.input!.value).toBe("newer");
    expect(controls.check).not.toHaveBeenCalled();
    controls.buttons.get(button)!();
    await vi.advanceTimersByTimeAsync(0);
    expect(controls.save).toHaveBeenLastCalledWith({ [field]: "newer" });
    expect(controls.check).toHaveBeenCalledTimes(1);
  },
);

it.each([
  ["openlist", "测试连接"],
  ["email", "发送测试邮件"],
] as const)(
  "blocks %s tests on a failed credential save",
  async (domain, button) => {
    panel = domain;
    renderPanel();
    controls.save.mockRejectedValueOnce(new Error("保存失败"));
    typeCredential("pending");
    controls.buttons.get(button)!();
    await vi.advanceTimersByTimeAsync(500);
    renderPanel();
    expect(controls.check).not.toHaveBeenCalled();
    expect(controls.input!.value).toBe("pending");
    expect(controls.buttons.has("重试")).toBe(true);
  },
);

it("protects every secret at the model boundary even without a manual group", async () => {
  for (const { id } of DEFINITIONS.filter((def) => def.secret)) {
    model.change(id, "partial", 500);
    await vi.advanceTimersByTimeAsync(1500);
    expect(await model.flush()).toBe(false);
    expect(controls.save).not.toHaveBeenCalled();
    model.change(id, "");
    expect(await model.flush()).toBe(true);
  }
});

it("does not treat a newer edit of the same value as acknowledged", async () => {
  let finish!: () => void;
  controls.save.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = () => resolve({ enabled: false });
      }),
  );
  typeCredential("secret");
  controls.buttons.get("保存")!();
  typeCredential("secret2");
  typeCredential("secret");
  finish();
  expect(await model.flush()).toBe(false);
  renderPanel();
  expect(controls.input!.value).toBe("secret");
});

it.each(["cookie", "qmsg"] as const)(
  "only clears %s through its explicit action and drops pending edits",
  async (domain) => {
    panel = domain;
    controls.platform = "bilibili";
    renderPanel();
    typeCredential("pending");
    controls.buttons.get("清除")!();
    expect(await model.flush()).toBe(true);
    expect(controls.save).toHaveBeenCalledExactlyOnceWith(
      domain === "cookie" ? { bilibiliCookie: "" } : { clearKey: true },
    );
    renderPanel();
    expect(controls.input!.value).toBe("");
  },
);

it("keeps invalid Qmsg keys unsaved and blocks QQ test messages until corrected", async () => {
  panel = "qmsg";
  renderPanel();
  typeCredential("invalid key");
  controls.buttons.get("保存")?.();
  controls.buttons.get("发送 QQ 测试消息")!();
  expect(await model.flush()).toBe(false);
  expect(controls.save).not.toHaveBeenCalled();
  expect(controls.check).not.toHaveBeenCalled();
  typeCredential("valid_key");
  controls.buttons.get("保存")!();
  expect(await model.flush()).toBe(true);
  expect(controls.save).toHaveBeenCalledExactlyOnceWith({ key: "valid_key" });
});

it("preserves the explicit YouTube authorization clear action", async () => {
  model.clearPlatformCookie("youtube");
  expect(await model.flush()).toBe(true);
  expect(controls.save).toHaveBeenCalledExactlyOnceWith({ youtubeCookie: "" });
});

it("preserves automatic saves for ordinary settings without attaching credentials", async () => {
  model.change("email-password", "partial", 500);
  model.change("email-host", "smtp.example.com", 500);
  await vi.advanceTimersByTimeAsync(1000);
  expect(controls.save).toHaveBeenCalledExactlyOnceWith({
    host: "smtp.example.com",
  });
  expect(model.value("email-password")).toBe("partial");
});
