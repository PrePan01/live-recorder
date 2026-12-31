import type { UploadTransfer } from "../../api/openlist";
import { formatBytes } from "../format";
import { formatUploadWait } from "./uploadProgress";

const labels: Record<UploadTransfer["phase"], string> = {
  preparing: "准备上传",
  sending: "发送中",
  cloud: "云端处理中",
  verifying: "最终确认",
  resuming: "恢复进度",
  offline: "等待网络",
  retrying: "等待重试",
  unconfirmed: "待确认",
};

function freshSpeed(t: UploadTransfer, now: number) {
  if (!t.speed || !Number.isFinite(t.speed) || t.speed <= 0 || t.sampleAt === undefined)
    return 0;
  const age = now - t.sampleAt;
  return age >= 0 && age < 10000 ? t.speed : 0;
}

export function liveSpeed(t: UploadTransfer | undefined, now = Date.now()) {
  return t?.phase === "sending" && t.bytes < t.total ? freshSpeed(t, now) : 0;
}

function duration(seconds: number) {
  if (seconds >= 3600) return Math.ceil(seconds / 360) / 10 + " 小时";
  return seconds >= 60 ? Math.ceil(seconds / 60) + " 分钟" : seconds + " 秒";
}

// Only combine the cloud leg. Concurrent files finish when the slowest one
// finishes, and a missing sample must not give the whole group a false ETA.
export function cloudSummary(transfers: UploadTransfer[], now = Date.now()) {
  let total = 0;
  let weightedProgress = 0;
  let speed = 0;
  let seconds = 0;
  let measurable = true;
  for (const t of transfers) {
    const pct = t.cloudPercent;
    if (
      t.phase !== "cloud" || pct === undefined || !Number.isFinite(pct) ||
      pct < 0 || pct > 100 || !Number.isFinite(t.total) || t.total <= 0
    )
      return undefined;
    total += t.total;
    weightedProgress += t.total * pct;
    const rate = pct > 0 && pct < 100 ? freshSpeed(t, now) : 0;
    if (!rate) measurable = false;
    else {
      speed += rate;
      seconds = Math.max(seconds, Math.ceil((t.total * (100 - pct)) / (100 * rate)));
    }
  }
  if (!total) return undefined;
  return {
    percent: Math.floor(weightedProgress / total),
    written: Math.floor(weightedProgress / 100),
    estimate: measurable
      ? { rate: "约 " + formatBytes(speed) + "/s", eta: duration(seconds) }
      : undefined,
  };
}

export function transferView(t: UploadTransfer, now = Date.now(), layout: "detail" | "popover" = "detail") {
  const cloud = t.phase === "cloud" ? cloudSummary([t], now) : undefined;
  const pct =
    t.phase === "sending" && t.total > 0
      ? (100 * t.bytes) / t.total
      : cloud?.percent;
  const percent =
    pct === undefined ? undefined : Math.max(0, Math.min(100, Math.floor(pct)));
  const phaseLabel = cloud?.percent === 100 ? labels.verifying : labels[t.phase];
  const displayPercent = cloud?.percent === 100 ? undefined : percent;
  const label = displayPercent === undefined ? phaseLabel : phaseLabel + " " + displayPercent + "%";
  const details: string[] = [];
  const addProgress = (bytes: number, estimate?: { rate: string; eta: string }) => {
    const sent = bytes ? formatBytes(bytes) : "0 B";
    const total = formatBytes(t.total);
    const prefix = cloud ? "约 " : "";
    if (layout === "popover") {
      const rate = estimate?.rate.replace(/^约 /, "");
      details.push(prefix + sent + "/" + total + (rate ? `(${rate})` : ""));
      if (estimate) details.push("预计还需" + estimate.eta.replaceAll(" ", ""));
    } else {
      details.push(prefix + sent + " / " + total);
      if (estimate) details.push(estimate.rate, "预计还需 " + estimate.eta);
    }
  };
  if (t.phase === "sending") {
    const speed = liveSpeed(t, now);
    if (speed) {
      const seconds = Math.ceil((t.total - t.bytes) / speed);
      addProgress(t.bytes, {
        rate: formatBytes(speed) + "/s",
        eta: seconds >= 60 ? Math.ceil(seconds / 60) + " 分钟" : seconds + " 秒",
      });
    } else addProgress(t.bytes);
  } else if (cloud && cloud.percent < 100) {
    addProgress(cloud.written, cloud.estimate);
    if (!cloud.estimate) details.push("已等待 " + formatUploadWait(t.since, now));
  } else if (t.phase === "offline") details.push("网络恢复后自动继续");
  else if (t.phase === "retrying" && t.retryAt)
    details.push(
      Math.max(0, Math.ceil((t.retryAt - now) / 1000)) + " 秒后自动重试",
    );
  else if (t.phase === "unconfirmed")
    details.push("云端保存结果未知，本地文件已保留");
  else if (t.phase === "cloud" || t.phase === "verifying")
    details.push("已等待 " + formatUploadWait(t.since, now));
  if (t.notice) details.push(t.notice);
  return { label, phaseLabel, displayPercent, percent, description: details.join("，"), estimate: cloud?.estimate };
}

export function redactUploadError(text: string) {
  return text
    .replace(/(Bearer|Basic)\s+[^\s]+/gi, "$1 ***")
    .replace(/https?:\/\/[^\s，；）]+/gi, "[服务地址]")
    .replace(
      /((?:token|password|authorization|otp_code|signature|secret)["']?\s*[:=]\s*["']?)[^\s"',}]+/gi,
      "$1***",
    )
    .replace(
      /(?:[A-Za-z]:\\|\/(?:Users|home|private|Volumes|var|tmp)\/)[^\n，；）]+/g,
      "[本地路径]",
    );
}
