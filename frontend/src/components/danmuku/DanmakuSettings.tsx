import { useId, type ReactNode } from "react";
import { CommentOutlined } from "@ant-design/icons";
import { Button, Popover, Slider, Switch, Tooltip } from "antd";
import { useDanmakuPrefsStore } from "../../stores/danmakuPrefsStore";
import MemphisRadioGroup from "../MemphisRadioGroup";
import { DANMUKU_DENSITY_OPTIONS } from "../../utils/danmaku/danmakuPrefs";

const DENSITY_OPTIONS = DANMUKU_DENSITY_OPTIONS.map((value, index) => ({
  label: ["低", "中", "高"][index],
  value,
}));

interface DanmakuSettingsProps {
  visible: boolean;
  opacity: number;
  density: number;
  fontScale: number;
  speedMultiplier: number;
  statusText?: string;
  showHeatmapSwitch?: boolean;
  actions?: ReactNode;
  onVisibleChange: (visible: boolean) => void;
  onOpacityChange: (opacity: number) => void;
  onFontScaleChange: (value: number) => void;
  onSpeedMultiplierChange: (value: number) => void;
  onDensityChange: (density: number) => void;
}

export default function DanmakuSettingsPopover(props: DanmakuSettingsProps) {
  return (
    <Popover
      trigger="click"
      placement="bottomRight"
      content={<DanmakuSettings {...props} />}
    >
      <Tooltip title="弹幕设置">
        <Button
          type="text"
          size="small"
          aria-label="弹幕设置"
          icon={<CommentOutlined />}
        />
      </Tooltip>
    </Popover>
  );
}

export function DanmakuSettings({
  visible,
  opacity,
  density,
  fontScale,
  speedMultiplier,
  statusText,
  showHeatmapSwitch = true,
  actions,
  onVisibleChange,
  onOpacityChange,
  onDensityChange,
  onFontScaleChange,
  onSpeedMultiplierChange,
}: DanmakuSettingsProps) {
  const id = useId();
  const heatmapVisible = useDanmakuPrefsStore((state) => state.heatmapVisible);
  const setHeatmapVisible = useDanmakuPrefsStore(
    (state) => state.setHeatmapVisible,
  );
  const heatmapField = showHeatmapSwitch && (
    <div className="lr-danmaku-settings__field lr-danmaku-settings__visibility">
      <label htmlFor={`${id}-heatmap`}>弹幕热力图</label>
      <Switch
        id={`${id}-heatmap`}
        aria-label="弹幕热力图"
        checked={heatmapVisible}
        onChange={setHeatmapVisible}
      />
    </div>
  );
  const densityField = (
    <div className="lr-danmaku-settings__field">
      <span id={`${id}-density`}>同屏密度</span>
      <MemphisRadioGroup
        aria-labelledby={`${id}-density`}
        value={density}
        options={DENSITY_OPTIONS}
        onChange={(event) => onDensityChange(event.target.value)}
      />
    </div>
  );
  return (
    <section className="lr-danmaku-settings" aria-labelledby={`${id}-title`}>
      <div className="lr-danmaku-settings__heading">
        <span id={`${id}-title`}>弹幕设置</span>
        {actions ? (
          <div className="lr-danmaku-settings__actions">{actions}</div>
        ) : null}
        {statusText ? (
          <span className="lr-danmaku-settings__status">{statusText}</span>
        ) : null}
      </div>
      <div className="lr-danmaku-settings__fields">
        <div className="lr-danmaku-settings__field lr-danmaku-settings__visibility">
          <label htmlFor={`${id}-visible`}>显示弹幕</label>
          <Switch
            id={`${id}-visible`}
            aria-label="显示弹幕"
            checked={visible}
            onChange={onVisibleChange}
          />
        </div>
        {heatmapField}
        <div className="lr-danmaku-settings__field">
          <div className="lr-danmaku-settings__label">
            <span id={`${id}-opacity`}>弹幕透明度</span>
            <output>{Math.round(opacity * 100)}%</output>
          </div>
          <Slider
            min={0.2}
            max={1}
            step={0.1}
            value={opacity}
            ariaLabelledByForHandle={`${id}-opacity`}
            ariaValueTextFormatterForHandle={(value) =>
              `${Math.round(value * 100)}%`
            }
            tooltip={{
              formatter: (value) => `${Math.round((value ?? 0) * 100)}%`,
            }}
            onChange={onOpacityChange}
          />
        </div>
        {[
          {
            key: "font",
            label: "文字大小",
            value: fontScale,
            format: (value: number) => `${Math.round(value * 100)}%`,
            onChange: onFontScaleChange,
          },
          {
            key: "speed",
            label: "弹幕速度",
            value: speedMultiplier,
            format: (value: number) => `${Number(value.toFixed(1))} 倍`,
            onChange: onSpeedMultiplierChange,
          },
        ].map(({ key, label, value, format, onChange }) => (
          <div key={key} className="lr-danmaku-settings__field">
            <div className="lr-danmaku-settings__label">
              <span id={`${id}-${key}`}>{label}</span>
              <output>{format(value)}</output>
            </div>
            <Slider
              min={0.5}
              max={2}
              step={0.1}
              value={value}
              ariaLabelledByForHandle={`${id}-${key}`}
              ariaValueTextFormatterForHandle={format}
              tooltip={{ formatter: (value) => format(value ?? 1) }}
              onChange={onChange}
            />
          </div>
        ))}
        {densityField}
      </div>
    </section>
  );
}
