import { STEP_LABEL } from "../constant/pipelineConstants";

/** 步名 → 中文；未知步名原样返回（新步兜底，不误译）。 */
export function pipelineStepText(step?: string | null): string {
  if (!step) return "";
  return STEP_LABEL[step] ?? step;
}
