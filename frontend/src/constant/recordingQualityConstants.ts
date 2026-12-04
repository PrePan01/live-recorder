import type { Quality } from "../types/settings";

export const QUALITY_OPTIONS: Array<{ value: Quality; label: string }> = [
  { value: "original", label: "原画" },
  { value: "1080p", label: "1080p" },
  { value: "720p", label: "720p" },
  { value: "540p", label: "540p" },
  { value: "360p", label: "360p" },
];

export const QUALITY_LABEL: Record<string, string> = Object.fromEntries(
  QUALITY_OPTIONS.map(({ value, label }) => [value, label]),
);
