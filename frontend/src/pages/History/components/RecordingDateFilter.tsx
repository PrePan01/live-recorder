import { DatePicker } from "antd";
import type { Dayjs } from "dayjs";

export default function RecordingDateFilter({
  value,
  onChange,
}: {
  value: [Dayjs, Dayjs] | null;
  onChange: (range: [Dayjs, Dayjs] | null) => void;
}) {
  return (
    <DatePicker.RangePicker
      aria-label="录制日期范围"
      style={{ width: 220 }}
      value={value}
      onChange={(range) => onChange(range?.[0] && range[1] ? [range[0], range[1]] : null)}
    />
  );
}
