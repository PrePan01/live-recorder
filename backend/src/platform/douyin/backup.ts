interface StreamVariant {
  flv?: string;
  sdk_params?: unknown;
}

type StreamData = { data?: Record<string, { main?: StreamVariant; backup?: StreamVariant }> };

function object(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === "string") {
    try { value = JSON.parse(value); } catch { return; }
  }
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function mediaUrl(value: unknown): URL | undefined {
  if (typeof value !== "string") return;
  try {
    const url = new URL(value);
    if (["http:", "https:"].includes(url.protocol) && !url.username && !url.password &&
        /(?:^|\.)(?:douyincdn|douyinliving)\.com$/.test(url.hostname)) return url;
  } catch { /* invalid media URL */ }
}

/** A page can carry the stream-data JSON in a separate Flight string. */
export function pageStreamData(html: string): unknown[] {
  const rows: unknown[] = [];
  const seen = new Set<string>();
  for (const [, encoded] of html.matchAll(/self\.__pace_f\.push\(\[\d+,("(?:[^"\\]|\\.)*")\]\)\s*;?\s*<\/script>/g)) {
    if (!encoded?.includes('\\"backup\\"')) continue;
    try {
      const payload = JSON.parse(encoded) as string;
      const start = payload.indexOf('{"common":');
      if (start >= 0) {
        const json = payload.slice(start).trim();
        if (json.length <= 128 * 1024 && !seen.has(json)) {
          rows.push(JSON.parse(json));
          seen.add(json);
          if (rows.length >= 8) break;
        }
      }
    } catch { /* unrelated or incomplete Flight record */ }
  }
  return rows;
}

export function explicitFlvBackup(primary: string, sources: readonly unknown[]): string | undefined {
  const selected = mediaUrl(primary);
  if (!selected) return;
  for (const source of sources) {
    const data = (object(source) as StreamData | undefined)?.data;
    for (const variant of Object.values(data ?? {})) {
      const main = mediaUrl(variant?.main?.flv);
      const backup = mediaUrl(variant?.backup?.flv);
      if (!main || !backup || main.hostname !== selected.hostname || main.pathname !== selected.pathname ||
          backup.hostname === main.hostname) continue;
      const original = object(variant.main?.sdk_params);
      const alternative = object(variant.backup?.sdk_params);
      if (original?.VCodec && original.resolution && original.vbitrate &&
          original.VCodec === alternative?.VCodec && original.resolution === alternative?.resolution &&
          original.vbitrate === alternative?.vbitrate) return backup.href;
    }
  }
}
