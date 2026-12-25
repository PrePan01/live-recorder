export const MB = 1024 * 1024;
export const GB = 1024 * MB;

export type LimitUnit = "MB" | "GB";

export interface LimitDraft {
  value: number | null;
  unit: LimitUnit;
}

function roundUnitValue(value: number): number {
  if (!Number.isFinite(value)) return value;
  return Number(value.toFixed(12));
}

export function draftToBytes(value: number | null, unit: LimitUnit): number {
  if (
    value === null ||
    value === undefined ||
    !Number.isFinite(value) ||
    value <= 0
  )
    return 0;
  return Math.max(0, Math.round(value * (unit === "GB" ? GB : MB)));
}

export function convertLimitUnit(
  value: number | null,
  from: LimitUnit,
  to: LimitUnit,
): number | null {
  if (value === null || from === to) return value;
  const converted = from === "MB" ? value / 1024 : value * 1024;
  return roundUnitValue(converted);
}

export function bytesToUnitValue(bytes: number, unit: LimitUnit): number {
  const divisor = unit === "GB" ? GB : MB;
  return roundUnitValue(bytes / divisor);
}

export function limitLabel(limitBytes: number, draft: LimitDraft): string {
  if (limitBytes <= 0) return "不自动清理";
  return `${bytesToUnitValue(limitBytes, draft.unit)} ${draft.unit}`;
}

export function limitSummary(limitBytes: number, draft: LimitDraft): string {
  const label = limitLabel(limitBytes, draft);
  return limitBytes > 0 ? `超过 ${label} 时自动清理` : label;
}
