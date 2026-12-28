export function parseM3u8(
  text: string,
  baseUrl: string,
): { segments: string[]; durations: number[]; ended: boolean; targetDuration: number | null; mediaSequence: number | null; discontinuitySequence: number } {
  const segments: string[] = [];
  const durations: number[] = [];
  let duration = 0;
  let ended = false;
  let targetDuration: number | null = null;
  let mediaSequence: number | null = null;
  let discontinuitySequence = 0;
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!.trim();
    if (line.startsWith("#EXT-X-MEDIA-SEQUENCE:")) {
      const n = Number(line.split(":")[1]);
      if (Number.isSafeInteger(n) && n >= 0) mediaSequence = n;
    }
    if (line.startsWith("#EXT-X-DISCONTINUITY-SEQUENCE:")) {
      const n = Number(line.split(":")[1]);
      if (Number.isSafeInteger(n) && n >= 0) discontinuitySequence = n;
    }
    if (line.startsWith("#EXTINF:")) duration = Number.parseFloat(line.slice(8));
    if (line === "#EXT-X-ENDLIST") ended = true;
    if (line.startsWith("#EXT-X-TARGETDURATION:")) {
      const d = Number(line.split(":")[1]);
      if (Number.isFinite(d) && d > 0) targetDuration = d;
    }
    if (line.startsWith("#") || line === "") continue;
    durations.push(duration);
    duration = 0;
    segments.push(new URL(line, baseUrl).toString());
  }
  return { segments, durations, ended, targetDuration, mediaSequence, discontinuitySequence };
}
