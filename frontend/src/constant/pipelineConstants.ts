/**
 * 管线步骤名文案
 */
export const STEP_LABEL: Record<string, string> = {
  verify: "文件校验",
  sidecar: "信息文件",
  cover: "封面",
  segment: "切片",
  audio: "导出音频",
  danmaku: "导出弹幕文件",
  convert: "格式转换",
  compress: "压缩",
  archive: "归档",
};

export const PIPELINE_STEP_ORDER = [
  "verify",
  "cover",
  "segment",
  "audio",
  "danmaku",
  "convert",
  "compress",
  "archive",
] as const;

export const FIRST_ENABLE_SEGMENT_SECONDS = 10;
export const FIRST_ENABLE_CRF = 23;
