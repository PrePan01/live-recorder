import { Button, InputNumber, Select, Switch, Input, Popconfirm } from "antd";
import type { ReactNode } from "react";
import { QUALITY_OPTIONS } from "../../../constant/recordingQualityConstants";
import { BY_ID } from "../model/catalog";
import { useSettingsModelContext } from "../model/SettingsContext";
export function SaveStatus({ id }: { id?: string }) {
  const { states, queue } = useSettingsModelContext();
  if (id && !states[id]) return null;
  const entries = id ? [states[id]].filter(Boolean) : Object.values(states);
  const state = entries.find(
    (s) => s.phase === "error" || s.phase === "invalid",
  );
  if (!state) return null;
  return (
    <div
      className={`lr-settings-save is-${state.phase}`}
      role="status"
      aria-live="polite"
    >
      <span>{state.phase === "invalid" ? "输入有误" : "保存失败"}</span>
      {state?.error && (
        <span className="lr-settings-save__error">{state.error}</span>
      )}
      {id && state?.phase === "error" && (
        <Button size="small" onClick={() => queue.retry(id)}>
          重试
        </Button>
      )}
    </div>
  );
}
export function SettingsSection({
  id,
  title,
  action,
  children,
}: {
  id: string;
  title: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section
      id={id}
      className="lr-settings-section"
      aria-labelledby={`${id}-heading`}
      data-settings-section
    >
      <header className="lr-settings-section__heading">
        <span className="lr-settings-section__shape" aria-hidden="true" />
        <div>
          <h2 id={`${id}-heading`}>{title}</h2>
        </div>
        {action ? (
          <div className="lr-settings-section__action">{action}</div>
        ) : null}
      </header>
      <div className="lr-settings-section__body">{children}</div>
    </section>
  );
}
export function SettingsGroup({
  title,
  children,
  action,
}: {
  title: string;
  children: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="lr-settings-group">
      <div className="lr-settings-group__heading">
        <h3>{title}</h3>
        {action}
      </div>
      {children}
    </div>
  );
}
export function SettingsRow({
  id,
  children,
  wide = false,
  anchor = true,
}: {
  id: string;
  children: ReactNode;
  wide?: boolean;
  anchor?: boolean;
}) {
  const def = BY_ID[id]!;
  return (
    <div
      id={anchor ? id : undefined}
      className={`lr-settings-row${wide ? " is-wide" : ""}`}
    >
      <div className="lr-settings-row__copy">
        <label
          className="lr-settings-row__label"
          id={`${id}-label`}
          htmlFor={`${id}-control`}
        >
          {def.label}
        </label>
        {def.description && (
          <p className="lr-settings-row__help">{def.description}</p>
        )}
      </div>
      <div className="lr-settings-row__control">{children}</div>
      <div className="lr-settings-row__status">
        <SaveStatus id={id} />
      </div>
    </div>
  );
}
const OPTIONS: Record<string, Array<{ value: string; label: string }>> = {
  theme: [
    { value: "light", label: "浅色" },
    { value: "dark", label: "深色" },
    { value: "system", label: "跟随系统" },
  ],
  quality: QUALITY_OPTIONS,
  "wall-recording-quality": [
    ...["720p", "1080p", "1440p"].map((value) => ({ value, label: value })),
    { value: "4k", label: "4K" },
  ],
  "encoding-mode": [
    { value: "auto", label: "自动（硬件优先）" },
    { value: "software", label: "仅软件" },
  ],
  "pipeline-format": [
    { value: "source", label: "保留源格式" },
    { value: "mp4", label: "无损转换为 MP4" },
  ],
};
export function SettingControl({ id }: { id: string }) {
  const model = useSettingsModelContext();
  const def = BY_ID[id]!;
  const value = model.value(id);
  const dependent =
    def.dependsOn && model.value(def.dependsOn) !== (def.dependsValue ?? true);
  const connectionDraft =
    id === "upload-enabled"
      ? model.isDraft([
          "upload-serverUrl",
          "upload-username",
          "upload-token",
          "upload-directoryTemplate",
        ])
      : false;
  const disabled =
    !model.loaded(id) ||
    !!dependent ||
    (!!connectionDraft && value !== true) ||
    (id === "upload-enabled" &&
      value !== true &&
      ["checking", "waiting"].includes(model.connection.phase)) ||
    (id === "pipeline-delete" && model.value("pipeline-enabled") !== true);
  const common = {
    id: `${id}-control`,
    "aria-labelledby": `${id}-label`,
    disabled,
  };
  const change = (next: unknown, delay = 0) =>
    model.change(id, next, delay);
  let control: ReactNode;
  if (OPTIONS[id])
    control = (
      <Select
        {...common}
        value={value as string}
        options={OPTIONS[id]}
        onChange={(v) => change(v)}
      />
    );
  else if (def.min !== undefined)
    control = (
      <div className="lr-settings-number">
        {def.nullable && (
          <Switch
            aria-label="启用压缩"
            disabled={disabled}
            checked={value !== null && value !== undefined}
            onChange={(v) => change(v ? 23 : null)}
          />
        )}
        <InputNumber
          {...common}
          disabled={disabled || (!!def.nullable && value === null)}
          value={value as number | null}
          min={def.min}
          max={def.max}
          onChange={(v) => change(v, 500)}
        />
        <span>{def.unit ?? "CRF"}</span>
      </div>
    );
  else if (
    typeof value === "boolean" ||
    [
      "global-search",
      "statusbar-alerts",
      "live-room-cover",
      "auto-record",
      "danmaku",
      "prevent-sleep",
      "delayed-stop",
      "confirm-complete",
      "recording-platform-subfolder",
      "recording-room-subfolder",
      "highlight-enabled",
      "pipeline-verify",
      "pipeline-cover",
      "pipeline-audio",
      "pipeline-danmaku",
    ].includes(id) ||
    id.startsWith("notify-") ||
    [
      "secure",
      "enabled",
      "deleteSourceAfterUpload",
      "deleteSourceAfterConvert",
    ].includes(def.path.split(".").at(-1)!)
  ) {
    const switchControl = (
      <Switch
        {...common}
        checked={value === true}
        onChange={(v) => {
          if ((id === "upload-delete" || id === "pipeline-delete") && v) return;
          change(v);
        }}
      />
    );
    control =
      (id === "upload-delete" || id === "pipeline-delete") && !value ? (
        <Popconfirm
          classNames={id === "upload-delete" ? { root: "lr-upload-warning-popconfirm" } : undefined}
          title="确认开启自动删除源文件？"
          description="成功处理后删除的源文件无法撤销。"
          onConfirm={() => change(true)}
        >
          {switchControl}
        </Popconfirm>
      ) : (
        switchControl
      );
  } else if (def.secret) {
    const phase = model.states[id]?.phase;
    const saved =
      (id === "upload-token" && model.models.openlist?.hasToken) ||
      (id === "email-password" && model.models.email?.passwordSet);
    const save = () => model.saveSecret(id);
    control = (
      <>
        <Input.Password
          {...common}
          value={typeof value === "string" ? value : ""}
          autoComplete="new-password"
          placeholder={saved ? "已保存，留空不修改" : "留空将不会修改"}
          onPressEnter={(e) => {
            if (!e.nativeEvent.isComposing) save();
          }}
          onChange={(e) => change(e.target.value)}
        />
        <Button
          disabled={disabled || phase !== "draft"}
          loading={phase === "saving" || phase === "pending"}
          onClick={save}
        >
          保存
        </Button>
      </>
    );
  } else
    control = (
      <Input
        {...common}
        value={Array.isArray(value) ? value.join(", ") : String(value ?? "")}
        onChange={(e) => change(e.target.value, 500)}
      />
    );
  return control;
}
export function OrdinaryRow({ id }: { id: string }) {
  return (
    <SettingsRow id={id}>
      <SettingControl id={id} />
    </SettingsRow>
  );
}
