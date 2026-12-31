import { describe, expect, it } from "vitest";
import {
  GB,
  MB,
  bytesToUnitValue,
  convertLimitUnit,
  draftToBytes,
  limitSummary,
} from "./storageLimits";

describe("storageLimits", () => {
  it("换算字节：空值、非正数和非法数字都按不自动清理（0）处理", () => {
    expect(draftToBytes(null, "MB")).toBe(0);
    expect(draftToBytes(undefined as unknown as null, "MB")).toBe(0);
    expect(draftToBytes(0, "MB")).toBe(0);
    expect(draftToBytes(-1, "GB")).toBe(0);
    expect(draftToBytes(Number.NaN, "MB")).toBe(0);
    expect(draftToBytes(Number.POSITIVE_INFINITY, "GB")).toBe(0);
  });

  it("换算字节：MB/GB 使用 1024 进制并取整", () => {
    expect(MB).toBe(1024 * 1024);
    expect(GB).toBe(1024 * MB);
    expect(draftToBytes(1, "MB")).toBe(MB);
    expect(draftToBytes(1.5, "GB")).toBe(1.5 * GB);
    expect(draftToBytes(0.1, "MB")).toBe(Math.round(0.1 * MB));
  });

  it("单位切换保持 12 位精度，MB 与 GB 往返无浮点漂移", () => {
    expect(convertLimitUnit(null, "MB", "GB")).toBeNull();
    expect(convertLimitUnit(512, "MB", "MB")).toBe(512);
    expect(convertLimitUnit(1536, "MB", "GB")).toBe(1.5);
    expect(convertLimitUnit(1.5, "GB", "MB")).toBe(1536);
    for (const value of [1, 123, 1234, 1.5, 0.25]) {
      expect(convertLimitUnit(convertLimitUnit(value, "MB", "GB")!, "GB", "MB")).toBe(
        value,
      );
      expect(convertLimitUnit(convertLimitUnit(value, "GB", "MB")!, "MB", "GB")).toBe(
        value,
      );
    }
  });

  it("字节反推展示值按单位四舍五入且避免二进制浮点尾差", () => {
    expect(bytesToUnitValue(0, "MB")).toBe(0);
    expect(bytesToUnitValue(1.5 * GB, "GB")).toBe(1.5);
    expect(bytesToUnitValue(1.5 * GB, "MB")).toBe(1536);
    expect(bytesToUnitValue(1234 * MB, "GB")).toBe(1.205078125);
    expect(bytesToUnitValue(3 * MB, "MB")).toBe(3);
  });

  it("上限摘要：0 或负数显示不自动清理，正数按当前展示单位输出", () => {
    expect(limitSummary(0, { value: 0, unit: "MB" })).toBe("不自动清理");
    expect(limitSummary(-1, { value: -1, unit: "GB" })).toBe("不自动清理");
    expect(limitSummary(1536 * MB, { value: 1536, unit: "MB" })).toBe(
      "超过 1536 MB 时自动清理",
    );
    expect(limitSummary(1536 * MB, { value: 1.5, unit: "GB" })).toBe(
      "超过 1.5 GB 时自动清理",
    );
  });
});
