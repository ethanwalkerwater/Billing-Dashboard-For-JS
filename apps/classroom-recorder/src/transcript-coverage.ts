export const timedLine = /^\[([^\]\n]+?) (\d+:\d{2})-(\d+:\d{2})\]\s*(.*)$/;

export function seconds(value: unknown): number {
  const m = String(value ?? "").trim().match(/^(?:(\d+):)?(\d+):(\d{2})$/);
  return m ? Number(m[1] ?? 0) * 3600 + Number(m[2]) * 60 + Number(m[3]) : NaN;
}

export function timedLines(transcript: string) {
  return transcript.split("\n").flatMap(line => {
    const m = line.match(timedLine);
    return m ? [{ who: m[1], start: seconds(m[2]), end: seconds(m[3]), text: m[4] }] : [];
  });
}

/** 看有对话的分钟数，避免把长时间安静做题误判成漏切。 */
export function coverage(transcript: string, segments: { start: number; end: number }[]) {
  const lines = timedLines(transcript);
  const minutes = segments.map(() => new Set<number>());
  let covered = 0;
  for (const { start } of lines) {
    const i = segments.findIndex(s => start >= s.start && start < s.end);
    if (i < 0) continue;
    covered++;
    minutes[i].add(Math.floor(start / 60));
  }
  const dense = minutes.some(group => group.size >= 15);
  const missing = lines.length - covered;
  const issue = dense ? "同一环节包含至少 15 分钟的发言，请按题目和方法细分"
    : missing > Math.max(2, lines.length * 0.05) ? `有 ${missing} 条转写未归入环节，请覆盖首尾全部发言`
    : "";
  return { total: lines.length, covered, issue };
}
