/** Times are on the captured audio timeline. Pauses without samples consume no time. */
export const RATE = 16000;
export type Cut = { end: number; start: number };
export type Track = { name: string; pcm: Int16Array; peaks: number[]; hash: string };
export const duration = (t: Track) => t.pcm.length / RATE;
export const stamp = (s: number) => [Math.floor(s / 3600), Math.floor(s / 60) % 60, Math.floor(s) % 60].map(x => String(x).padStart(2, '0')).join(':');
export function parseStamp(value: string) {
  if (!/^\d{2,}:[0-5]\d:[0-5]\d$/.test(value.trim())) return NaN;
  const [h, m, s] = value.trim().split(':').map(Number);
  return h * 3600 + m * 60 + s;
}
export function validCuts(cuts: Cut[], total: number) {
  let last = 0;
  return cuts.length > 0 && cuts.every(({ end, start }) => {
    const ok = Number.isInteger(end) && Number.isInteger(start) && last < end && end <= start && start < total;
    last = start;
    return ok;
  });
}
export function maxCutSecond(total: number) {
  if (!Number.isFinite(total) || total <= 1) return 0;
  return Number.isInteger(total) ? total - 1 : Math.floor(total);
}
export function formatDuration(sec: number) {
  const s = Math.max(0, Math.round(sec));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  if (h > 0) return m ? `${h} 小时 ${String(m).padStart(2, '0')} 分` : `${h} 小时`;
  if (m > 0) return r ? `${m} 分 ${r} 秒` : `${m} 分钟`;
  return `${r} 秒`;
}
export function insertCut(cuts: Cut[], at: number, total: number): { cuts: Cut[]; index: number } | { error: string } {
  const max = maxCutSecond(total);
  const sec = Math.round(at);
  if (max < 1) return { error: '录音过短，无法切分。' };
  if (sec < 1 || sec > max) return { error: '请在录音中间位置切开，不能在开头或结尾。' };
  for (const c of cuts) {
    if (sec >= c.end && sec <= c.start) return { error: '这个位置已有分界或课间，请先移动到其他位置。' };
  }
  const next = [...cuts, { end: sec, start: sec }].sort((a, b) => a.end - b.end);
  if (!validCuts(next, total)) return { error: '此处与已有分界距离过近，请调整位置。' };
  return { cuts: next, index: next.findIndex(c => c.end === sec && c.start === sec) };
}
export function updateCut(cuts: Cut[], index: number, candidate: Cut, total: number): { cuts: Cut[] } | { error: string } {
  if (index < 0 || index >= cuts.length) return { error: '分界不存在。' };
  const { end, start } = candidate;
  if (!Number.isInteger(end) || !Number.isInteger(start)) return { error: '请按 00:00:00 格式输入时间。' };
  if (end > start) return { error: '下节开始不能早于上节结束。' };
  const prevEnd = index > 0 ? cuts[index - 1].start : 0;
  const nextStart = index < cuts.length - 1 ? cuts[index + 1].end : total;
  if (end <= prevEnd) return { error: index > 0 ? '不能与上一处分界重叠，请晚于上一节起点。' : '上节结束必须晚于 00:00:00。' };
  if (start >= nextStart) return { error: index < cuts.length - 1 ? '不能与下一处分界重叠，请早于下一节终点。' : '下节开始必须早于录音结尾。' };
  const next = cuts.map((c, i) => (i === index ? { end, start } : c));
  if (!validCuts(next, total)) return { error: '分界超出范围或与相邻分界重叠。' };
  return { cuts: next };
}
export type LessonSegment = { index: number; from: number; to: number; breakAfter?: { from: number; to: number } };
export function lessonRanges(cuts: Cut[], total: number): LessonSegment[] {
  const starts = [0, ...cuts.map(c => c.start)];
  return starts.map((from, i) => {
    const cut = cuts[i];
    const to = cut ? cut.end : total;
    return {
      index: i,
      from,
      to,
      breakAfter: cut && cut.start > cut.end ? { from: cut.end, to: cut.start } : undefined,
    };
  });
}
export async function decodeTrack(name: string, bytes: ArrayBuffer): Promise<Track> {
  const hashBytes = await crypto.subtle.digest('SHA-256', bytes);
  const hash = Array.from(new Uint8Array(hashBytes), n => n.toString(16).padStart(2, '0')).join('');
  const decoded = await new OfflineAudioContext(1, 1, RATE).decodeAudioData(bytes);
  const channels = Array.from({length: decoded.numberOfChannels}, (_, i) => decoded.getChannelData(i));
  const pcm = new Int16Array(decoded.length);
  const peaks: number[] = [];
  const step = RATE / 4;
  for (let i = 0; i < pcm.length; i += step) {
    let energy = 0;
    for (let j = i; j < Math.min(i + step, pcm.length); j++) {
      let sample = channels[0][j];
      for (let c = 1; c < channels.length; c++) sample += channels[c][j];
      sample = Math.max(-1, Math.min(1, sample / channels.length));
      pcm[j] = Math.round(sample * 32767);
      energy += sample * sample;
    }
    peaks.push(Math.sqrt(energy / Math.min(step, pcm.length - i)));
  }
  return { name, hash, pcm, peaks };
}
export function suggestions(tracks: Track[]) {
  const seams: { at: number; why: string }[] = [], pauses: { at: number; why: string; length: number }[] = [];
  let offset = 0;
  for (const t of tracks) {
    if (offset) seams.push({at: Math.round(offset), why: '录音交接'});
    let before = -1;
    for (let i = 0; i < t.peaks.length; i++) {
      if (t.peaks[i] < .025) continue;
      const gap = (i - before - 1) / 4;
      if (before >= 0 && gap >= 2 && gap <= 300) {
        pauses.push({at: Math.round(offset + i / 4), why: '停顿约 ' + Math.round(gap) + ' 秒', length: gap});
      }
      before = i;
    }
    offset += duration(t);
  }
  const best = pauses.sort((a, b) => b.length - a.length).slice(0, 5);
  return [...seams, ...best].filter((v, i, all) => v.at > 0 && v.at < offset && all.findIndex(c => c.at === v.at) === i).sort((a,b) => a.at - b.at);
}
export function samples(tracks: Track[], a: number, b: number) {
  const total = tracks.reduce((n,t) => n + t.pcm.length, 0);
  const first = Math.max(0, Math.min(total, Math.round(a * RATE)));
  const last = Math.max(first, Math.min(total, Math.round(b * RATE)));
  const pcm = new Int16Array(last - first);
  let offset = 0;
  for (const track of tracks) {
    const from = Math.max(first, offset), to = Math.min(last, offset + track.pcm.length);
    if (from < to) pcm.set(track.pcm.subarray(from - offset, to - offset), from - first);
    offset += track.pcm.length;
  }
  return pcm;
}
export function wav(pcm: Int16Array) {
  const bytes = new Uint8Array(44 + pcm.byteLength);
  const header = new DataView(bytes.buffer);
  const tag = (i: number, s: string) => bytes.set(new TextEncoder().encode(s), i);
  tag(0,'RIFF'); header.setUint32(4, bytes.length - 8, true); tag(8,'WAVE'); tag(12,'fmt ');
  header.setUint32(16,16,true); header.setUint16(20,1,true); header.setUint16(22,1,true);
  header.setUint32(24,RATE,true); header.setUint32(28,RATE*2,true); header.setUint16(32,2,true); header.setUint16(34,16,true);
  tag(36,'data'); header.setUint32(40,pcm.byteLength,true);
  for (let i=0;i<pcm.length;i++) header.setInt16(44+i*2,pcm[i],true);
  return bytes;
}
