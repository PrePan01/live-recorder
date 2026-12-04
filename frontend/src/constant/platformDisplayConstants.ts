import type { Platform } from "../types/room";

export const PLATFORM_LABEL: Record<Platform, string> = {
  bilibili: "B站",
  douyin: "抖音",
  xiaohongshu: "小红书",
  youtube: "YouTube",
  douyu: "斗鱼",
  huya: "虎牙",
};

export const PLATFORM_OPTIONS = (Object.keys(PLATFORM_LABEL) as Platform[])
  .map(value => ({ value, label: PLATFORM_LABEL[value] }));
