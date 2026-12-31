import { InputNumber, Select, Space } from "antd";
import { StorageActionButton } from "../../../../components/StorageActionButton";
import {
  convertLimitUnit,
  type LimitDraft,
  type LimitUnit,
} from "../../../../utils/storageLimits";

export function StorageLimitEditor({
  draft,
  onChange,
  onApply,
  loading,
  ariaLabel,
  unitAriaLabel,
}: {
  draft: LimitDraft;
  onChange: (draft: LimitDraft) => void;
  onApply: () => void;
  loading: boolean;
  ariaLabel: string;
  unitAriaLabel: string;
}) {
  return (
    <div className="lr-storage-editor">
      <Space.Compact size="small">
        <InputNumber
          size="small"
          aria-label={`${ariaLabel}（${draft.unit}）`}
          controls={false}
          min={0}
          step={1}
          value={draft.value}
          onChange={(value) => onChange({ ...draft, value })}
          disabled={loading}
        />
        <Select<LimitUnit>
          size="small"
          aria-label={unitAriaLabel}
          value={draft.unit}
          options={[
            { value: "MB", label: "MB" },
            { value: "GB", label: "GB" },
          ]}
          classNames={{ popup: { root: "lr-storage-unit-menu" } }}
          onChange={(unit) =>
            onChange({
              value: convertLimitUnit(draft.value, draft.unit, unit),
              unit,
            })
          }
          disabled={loading}
        />
      </Space.Compact>
      <StorageActionButton
        action="apply"
        target={ariaLabel}
        loading={loading}
        onClick={onApply}
      />
    </div>
  );
}
