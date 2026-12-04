export type StatMetric = "recordings" | "bytes" | "durationMs";

export const METRIC_OPTIONS: ReadonlyArray<{
  value: StatMetric;
  label: string;
}> = [
  { value: "recordings", label: "次数" },
  { value: "bytes", label: "大小" },
  { value: "durationMs", label: "时长" },
];

export const OTHER_NAME = "其他";

export const WEEKDAY_LABELS = [
  "一",
  "二",
  "三",
  "四",
  "五",
  "六",
  "日",
] as const;

export const PIE_PALETTE_12: readonly string[] = [
  "#FF5FA2",
  "#F4C400",
  "#20B7A5",
  "#7564E8",
  "#F28C38",
  "#8DBF3C",
  "#3182CE",
  "#A45BC5",
  "#E85D5D",
  "#30A9C6",
  "#5667C9",
  "#8A7868",
];
