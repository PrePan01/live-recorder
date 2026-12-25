import { DownOutlined, RightOutlined } from "@ant-design/icons";
import type { ReactNode } from "react";

export function StorageSectionToggle({
  icon,
  title,
  count,
  controls,
  expanded,
  onToggle,
}: {
  icon: ReactNode;
  title: string;
  count: number;
  controls: string;
  expanded: boolean;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      className="lr-storage-results-toggle"
      aria-label={`${title}，共 ${count} 条`}
      aria-expanded={expanded}
      aria-controls={controls}
      onClick={onToggle}
    >
      {icon}
      <strong>{title}</strong>
      <span>{count}</span>
      {expanded ? <DownOutlined aria-hidden="true" /> : <RightOutlined aria-hidden="true" />}
    </button>
  );
}
