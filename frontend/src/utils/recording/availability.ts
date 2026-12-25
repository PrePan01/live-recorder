import type {
  Availability,
  RecordingAvailability,
} from "../../types/recording";

export const availabilityStatus = {
  available: { label: "已完成", mark: "completed" },
  offline: { label: "存储设备离线", mark: "interrupted" },
  deleted: { label: "文件缺失", mark: "failed" },
  unknown: { label: "未知", mark: "unknown" },
  checking: { label: "检查中", mark: "unknown" },
} as const satisfies Record<
  RecordingAvailability,
  { label: string; mark: string }
>;

export function fileUnavailable(row: {
  availability?: RecordingAvailability;
  trash?: { status: "complete" | "partial" } | null;
}) {
  if (row.trash?.status === "complete") return true;
  return !!row.availability && row.availability !== "available";
}

export type AvailabilityCheck = {
  id: string;
  file: string | null;
  status: Availability;
  relocated?: string;
  recordOnly?: boolean;
};

export function resolveAvailability(
  check: AvailabilityCheck | undefined,
  filePath: string | null,
  pending: boolean,
) {
  const valid =
    !!check && (check.file === filePath || check.relocated === filePath);
  if (!valid)
    return {
      availability: (pending ? "checking" : "unknown") as RecordingAvailability,
      relocated: null as string | null,
      recordOnly: false,
    };
  return {
    availability: check.status as RecordingAvailability,
    relocated: check.relocated ?? null,
    recordOnly: !!check.recordOnly,
  };
}
