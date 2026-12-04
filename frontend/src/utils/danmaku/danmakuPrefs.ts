// 保存和读取弹幕显示偏好，并校验字号缩放范围。
import { readPref, writePref } from "../prefStorage";
import { LOCAL_STORAGE_KEYS } from "../../constant/storageKeys";

type DanmakuPrefKey = keyof typeof LOCAL_STORAGE_KEYS.danmaku;

/** 弹幕显示偏好存储；预览与文件回放使用独立的显示开关键。 */
export function loadDanmakuPref<T>(key: DanmakuPrefKey, fallback: T): T {
  return readPref(LOCAL_STORAGE_KEYS.danmaku[key], fallback);
}

export function saveDanmakuPref(key: DanmakuPrefKey, value: unknown): void {
  writePref(LOCAL_STORAGE_KEYS.danmaku[key], value);
}

export const DANMUKU_DENSITY_OPTIONS = [20, 40, 80];

export function normalizeDanmakuScale(value: unknown): number {
  return typeof value === "number" &&
    Number.isFinite(value) &&
    value >= 0.5 &&
    value <= 2
    ? value
    : 1;
}
