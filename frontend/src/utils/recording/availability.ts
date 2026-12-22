import type { Availability } from "../../types/recording";

export const availabilityStatus = {
  available: { label: "已完成", mark: "completed" },
  offline: { label: "存储设备离线", mark: "interrupted" },
  deleted: { label: "文件缺失", mark: "failed" },
  unknown: { label: "未知", mark: "unknown" },
} as const satisfies Record<Availability, { label: string; mark: string }>;

export function fileUnavailable(row: { availability?: Availability }) {
  return !!row.availability && row.availability !== "available";
}
