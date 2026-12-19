import { CheckOutlined, CloseOutlined, TagOutlined } from "@ant-design/icons";
import { Button, Input } from "antd";
import { isComposingShortcut } from "../../utils/keyboardShortcuts";
import { playbackClock } from "../../utils/player/playbackClock";

type Props = {
  position: number;
  value: string;
  saving: boolean;
  onChange: (text: string) => void;
  onSave: () => Promise<void>;
  onCancel: () => void;
};

export function LabelInput({
  position,
  value,
  saving,
  onChange,
  onSave,
  onCancel,
}: Props) {
  return (
    <div
      className="lr-recording-track__actions lr-recording-track__label-input"
      role="group"
      aria-label="添加标签"
      onKeyDown={(event) => {
        if (event.key !== "Escape" && event.key !== "Enter") return;
        event.stopPropagation();
        if (saving || isComposingShortcut(event.nativeEvent)) return;
        if (event.key === "Escape") {
          event.preventDefault();
          onCancel();
        } else if (event.target instanceof HTMLInputElement) {
          event.preventDefault();
          if (!event.repeat && value.trim()) void onSave();
        }
      }}
    >
      <span className="lr-recording-track__label-time">
        <TagOutlined /> {playbackClock(position)}
      </span>
      <Input
        autoFocus
        size="small"
        aria-label="标签内容"
        placeholder="输入标签内容"
        maxLength={200}
        value={value}
        readOnly={saving}
        onChange={(event) => onChange(event.target.value)}
      />
      <Button
        size="small"
        type="primary"
        icon={<CheckOutlined />}
        aria-label="保存标签"
        title="保存标签（Enter）"
        disabled={!value.trim()}
        loading={saving}
        onClick={() => void onSave()}
      />
      <Button
        size="small"
        icon={<CloseOutlined />}
        aria-label="取消添加标签"
        title="取消（Esc）"
        disabled={saving}
        onClick={onCancel}
      />
    </div>
  );
}
