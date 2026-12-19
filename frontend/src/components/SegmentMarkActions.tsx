import { Button, Tooltip } from "antd";
import Icon from "@ant-design/icons";
import type { useSegmentMarking } from "../hooks/useSegmentMarking";
import {
  formatShortcut,
  shortcutTitle,
  type Shortcut,
} from "../utils/keyboardShortcuts";

function SegmentIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      width="1em"
      height="1em"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      aria-hidden="true"
    >
      <rect x="2" y="4" width="20" height="16" />
      <path d="M6 4v16M18 4v16M2 8h4M2 12h4M2 16h4M18 8h4M18 12h4M18 16h4" />
    </svg>
  );
}
export function SegmentMarkActions({
  marking,
  disabled,
  shortcut,
}: {
  marking: ReturnType<typeof useSegmentMarking>;
  disabled?: boolean;
  shortcut?: Shortcut | null;
}) {
  const label = marking.start == null ? "标记片段" : "片段结束";
  return (
    <>
      {marking.start != null ? (
        <Button
          size="small"
          className="lr-segment-mark-cancel"
          disabled={marking.saving}
          onClick={marking.cancel}
        >
          取消标记片段
        </Button>
      ) : null}
      <Tooltip
        title={
          shortcut === undefined
            ? formatShortcut({ code: "KeyP", alt: true })
            : shortcutTitle(label, shortcut)
        }
      >
        <Button
          size="small"
          className={marking.start != null ? "lr-segment-mark-end" : undefined}
          aria-label={label}
          icon={<Icon component={SegmentIcon} />}
          disabled={disabled}
          loading={marking.saving}
          onClick={() => void marking.mark()}
        >
          <span
            className={
              marking.start == null
                ? "lr-recording-track__mark-label"
                : undefined
            }
          >
            {label}
          </span>
        </Button>
      </Tooltip>
    </>
  );
}
