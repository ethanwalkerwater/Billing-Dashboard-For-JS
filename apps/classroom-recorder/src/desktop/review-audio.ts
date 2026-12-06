/** Times are on the captured audio timeline. Pauses without samples consume no time. */
export const RATE = 16000;
export type Cut = { end: number; start: number };
export type Track = { name: string; pcm: Int16Array; peaks: number[]; hash: string };
export const duration = (t: Track) => t.pcm.length / RATE;
export const quantizeSec = (s: number) => Math.round(s * RATE) / RATE;
export const stamp = (s: number) => [Math.floor(s / 3600), Math.floor(s / 60) % 60, Math.floor(s) % 60].map(x => String(x).padStart(2, '0')).join(':');
export function shortStamp(s: number, total = 3600) {
  const sec = Math.max(0, Math.floor(s));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), r = sec % 60;
  if (total >= 3600 || h > 0) return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
  return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
}
export function parseStamp(value: string) {
  const trimmed = value.trim();
  if (/^\d+:[0-5]\d:[0-5]\d$/.test(trimmed)) {
    const [h, m, s] = trimmed.split(':').map(Number);
    return h * 3600 + m * 60 + s;
  }
  if (/^\d{1,2}:[0-5]\d$/.test(trimmed)) {
    const [m, s] = trimmed.split(':').map(Number);
    return m * 60 + s;
  }
  return NaN;
}
export function validCuts(cuts: Cut[], total: number) {
  let last = 0;
  const eps = 0.5 / RATE;
  return cuts.length > 0 && cuts.every(({ end, start }) => {
    const ok = Number.isFinite(end) && Number.isFinite(start) && end >= eps && last + eps < end && end <= start + eps && start + eps < total;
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
  const sec = quantizeSec(at);
  if (max < 1) return { error: '录音过短，无法切分。' };
  if (sec <= 0 || sec >= total) return { error: '请在录音中间位置切开，不能在开头或结尾。' };
  for (const c of cuts) {
    if (sec >= c.end && sec <= c.start) return { error: '这个位置已有分界或课间，请先移动到其他位置。' };
  }
  const next = [...cuts, { end: sec, start: sec }].sort((a, b) => a.end - b.end);
  if (!validCuts(next, total)) return { error: '此处与已有分界距离过近，请调整位置。' };
  return { cuts: next, index: next.findIndex(c => c.end === sec && c.start === sec) };
}
export function updateCut(cuts: Cut[], index: number, candidate: Cut, total: number): { cuts: Cut[] } | { error: string } {
  if (index < 0 || index >= cuts.length) return { error: '分界不存在。' };
  const end = quantizeSec(candidate.end);
  const start = quantizeSec(candidate.start);
  if (!Number.isFinite(end) || !Number.isFinite(start)) return { error: '请按 00:00:00 格式输入时间。' };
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
export function concatPeaks(tracks: Track[]): Float32Array {
  let len = 0;
  for (const t of tracks) len += t.peaks.length;
  const out = new Float32Array(len);
  let pos = 0;
  for (const t of tracks) {
    for (let i = 0; i < t.peaks.length; i++) out[pos++] = t.peaks[i];
  }
  return out;
}
/** 按精确 PCM 样本边界计算多段录音接头，避免小数秒音轨串入相邻课程样本 */
export function trackSeams(tracks: Track[]): number[] {
  const seams: number[] = [];
  let offsetSamples = 0;
  const totalSamples = tracks.reduce((n, t) => n + t.pcm.length, 0);
  for (let i = 0; i < tracks.length - 1; i++) {
    offsetSamples += tracks[i].pcm.length;
    if (offsetSamples > 0 && offsetSamples < totalSamples) {
      seams.push(offsetSamples / RATE);
    }
  }
  return [...new Set(seams)];
}
export function detectQuietBreak(
  peaks: ArrayLike<number>,
  at: number,
  minEdge: number,
  maxEdge: number,
  threshold = 0.025,
): Cut | null {
  if (!peaks.length || maxEdge <= minEdge) return null;
  const centerIdx = Math.max(0, Math.min(peaks.length - 1, Math.round(at * 4)));
  // 在中心点 ±8 秒内找一个安静点作为种子
  let seed = -1;
  for (let d = 0; d <= 32; d++) {
    if (centerIdx - d >= 0 && peaks[centerIdx - d] < threshold) { seed = centerIdx - d; break; }
    if (centerIdx + d < peaks.length && peaks[centerIdx + d] < threshold) { seed = centerIdx + d; break; }
  }
  if (seed < 0) return null;
  let left = seed;
  let right = seed;
  while (left > 0 && peaks[left - 1] < threshold) left--;
  while (right < peaks.length - 1 && peaks[right + 1] < threshold) right++;
  const end = Math.max(minEdge, Math.min(maxEdge, Math.floor(left / 4)));
  const start = Math.max(end, Math.min(maxEdge, Math.ceil((right + 1) / 4)));
  if (start - end < 2) return null;
  return { end, start };
}
export function buildTimeTicks(total: number): number[] {
  if (!Number.isFinite(total) || total <= 0) return [0];
  const steps = [5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600];
  const step = steps.find(s => total / s <= 6) ?? 3600;
  const ticks: number[] = [0];
  for (let t = step; t < total - step * 0.25; t += step) ticks.push(t);
  ticks.push(Math.floor(total));
  return ticks;
}
export function buildExportFileName(date: string, index: number, title?: string, startClock?: string) {
  const safeDate = (date || '').replace(/[^0-9-]/g, '');
  const safeClock = (startClock || '').replace(':', '-').replace(/[^0-9-]/g, '');
  const partTag = `第${index + 1}节`;
  const cleanTitle = (title || '')
    .replace(/[\\/:*?"<>|]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const titlePart = cleanTitle && cleanTitle !== partTag && cleanTitle !== `第 ${index + 1} 节` ? cleanTitle : '';
  const parts = [safeDate, partTag, safeClock, titlePart].filter(Boolean);
  return `${parts.join('_')}.wav`;
}
export type SourceSpan = { id: string; start: number; end: number };
/**
 * 补读缺失录音后迁移已有分界：
 * - 按原来源的段内偏移平移每个端点；
 * - 若补回的课程插在原课间两端之间，绝不把整节新增课吞进课间，而是在新增课两侧分别保留原确认边界；
 * - 为新增来源补齐与相邻课程的接头分界。
 */
export function migrateCutsBySource(
  cuts: Cut[],
  oldSpans: SourceSpan[],
  newSpans: SourceSpan[],
  newTotal: number,
): Cut[] {
  const oldIds = new Set(oldSpans.map(s => s.id));
  const newById = new Map(newSpans.map(s => [s.id, s]));
  const addedSpans = newSpans.filter(s => !oldIds.has(s.id));
  const eps = 0.5 / RATE;
  const minEdge = 1 / RATE;
  const maxEdge = quantizeSec(newTotal) - 1 / RATE;
  if (maxEdge < minEdge) return [];

  const mapEdge = (sec: number, preferRight: boolean): number | null => {
    const candidates = oldSpans.filter(old => sec >= old.start - eps && sec <= old.end + eps);
    if (!candidates.length) return null;
    const picked = preferRight ? candidates[candidates.length - 1] : candidates[0];
    const target = newById.get(picked.id);
    if (!target) return null;
    const raw = quantizeSec(target.start + (sec - picked.start));
    return Math.max(minEdge, Math.min(maxEdge, raw));
  };

  const result: Cut[] = [];
  for (const c of cuts) {
    const mappedEnd = mapEdge(c.end, false);
    const mappedStart = mapEdge(c.start, true);
    if (mappedEnd === null || mappedStart === null || mappedEnd > mappedStart + eps) continue;

    // 检查是否有补回的完整课程落在了两个映射端点之间（按精确 PCM 样本边界，绝不取整丢样本）
    const inBetween = addedSpans
      .filter(a => quantizeSec(a.start) >= mappedEnd - eps && quantizeSec(a.end) <= mappedStart + eps)
      .sort((a, b) => a.start - b.start);

    if (!inBetween.length) {
      result.push({ end: mappedEnd, start: Math.max(mappedEnd, mappedStart) });
    } else {
      let curEnd = mappedEnd;
      for (const added of inBetween) {
        const aStart = Math.max(curEnd, Math.min(maxEdge, quantizeSec(added.start)));
        const aEnd = Math.max(aStart, Math.min(maxEdge, quantizeSec(added.end)));
        result.push({ end: curEnd, start: aStart });
        curEnd = aEnd;
      }
      if (curEnd <= mappedStart + eps) {
        result.push({ end: curEnd, start: Math.max(curEnd, mappedStart) });
      }
    }
  }

  // 为补回的来源补齐尚未被分界精确覆盖的样本级接头
  for (const added of addedSpans) {
    for (const seamRaw of [quantizeSec(added.start), quantizeSec(added.end)]) {
      if (seamRaw < minEdge || seamRaw > maxEdge) continue;
      const alreadyCovered = result.some(c => seamRaw >= c.end - eps && seamRaw <= c.start + eps);
      if (!alreadyCovered) result.push({ end: seamRaw, start: seamRaw });
    }
  }

  result.sort((a, b) => a.end - b.end || a.start - b.start);
  const deduped: Cut[] = [];
  for (const c of result) {
    const prev = deduped[deduped.length - 1];
    if (prev && c.end <= prev.start + eps) continue;
    deduped.push(c);
  }
  return validCuts(deduped, newTotal) ? deduped : [];
}

export type TrackMetaLite = {
  lessonId?: string;
  title: string;
  startClock?: string;
  date: string;
  durationSec: number;
};

export type CourseScheduleLite = {
  id: string;
  title: string;
  start: string;
  date: string;
  startAt: number;
  endAt: number;
};

export type SegmentIdentity = {
  label: string;
  shortTitle: string;
  startClock?: string;
  date: string;
  colorSlot: number;
};

// 子段时刻按录音长度估算，暂停期间的实际时长无法从音轨推回。
function offsetClock(clock: string | undefined, offsetSec: number): string | undefined {
  if (!clock) return undefined;
  const m = /^(\d{1,2}):(\d{2})$/.exec(clock.trim());
  if (!m) return clock;
  const addMin = Math.floor(Math.max(0, offsetSec) / 60);
  if (addMin <= 0) return clock;
  const totalMin = (Number(m[1]) * 60 + Number(m[2]) + addMin) % (24 * 60);
  return `${String(Math.floor(totalMin / 60)).padStart(2, '0')}:${String(totalMin % 60).padStart(2, '0')}`;
}

/**
 * 精准课程归属与同课再切分去重：
 * - 多音轨：按分段中点归属原音轨；同一音轨被切成多段时自动标注「（1）」「（2）」并按分钟偏移更新开课时刻；
 * - 单音轨：优先认实际载入的课程 ID，跨多节连堂时严格使用半开区间 [startAt, endAt) 匹配课表，落在课间或歧义时保留通用节号。
 */
export function resolveSegmentIdentities(
  segs: Array<{ from: number; to: number }>,
  opts: {
    trackMetas: TrackMetaLite[];
    isLocal: boolean;
    total: number;
    fallbackDate: string;
    allLessons: CourseScheduleLite[];
    dayCourses: CourseScheduleLite[];
  },
): SegmentIdentity[] {
  const { trackMetas, isLocal, total, fallbackDate, allLessons, dayCourses } = opts;

  type RawMatch = {
    groupKey: string | null;
    sourceStartSec: number;
    shortTitle: string;
    startClock?: string;
    date: string;
    generic: boolean;
  };

  const raws: RawMatch[] = segs.map((seg, segIndex) => {
    const mid = (seg.from + seg.to) / 2;
    if (trackMetas.length > 1) {
      let acc = 0;
      for (let ti = 0; ti < trackMetas.length; ti++) {
        const m = trackMetas[ti];
        const end = acc + m.durationSec;
        if (mid >= acc && (mid < end || (ti === trackMetas.length - 1 && mid <= end + 0.01))) {
          return {
            groupKey: `track:${ti}`,
            sourceStartSec: acc,
            shortTitle: m.title,
            startClock: m.startClock,
            date: m.date,
            generic: false,
          };
        }
        acc = end;
      }
    }

    if (!isLocal && trackMetas.length === 1 && trackMetas[0].lessonId) {
      const loadedLesson = allLessons.find(l => l.id === trackMetas[0].lessonId);
      if (loadedLesson) {
        const schedSec = loadedLesson.endAt > loadedLesson.startAt ? (loadedLesson.endAt - loadedLesson.startAt) / 1000 : 0;
        const singleCourseSpan = schedSec <= 0 || total <= schedSec + 180;
        if (singleCourseSpan) {
          return {
            groupKey: `lesson:${loadedLesson.id}`,
            sourceStartSec: 0,
            shortTitle: loadedLesson.title,
            startClock: loadedLesson.start,
            date: loadedLesson.date,
            generic: false,
          };
        }
        if (loadedLesson.startAt > 0 && dayCourses.length > 0) {
          const realMidMs = loadedLesson.startAt + mid * 1000;
          // 严格半开区间 [startAt, endAt)，且仅唯一命中时采用课名；课间或重课歧义退回通用节号
          const hits = dayCourses.filter(c => c.endAt > c.startAt && realMidMs >= c.startAt && realMidMs < c.endAt);
          if (hits.length === 1) {
            const picked = hits[0];
            return {
              groupKey: `course:${picked.id}`,
              sourceStartSec: Math.max(0, (picked.startAt - loadedLesson.startAt) / 1000),
              shortTitle: picked.title,
              startClock: picked.start,
              date: picked.date,
              generic: false,
            };
          }
        }
      }
    }

    return {
      groupKey: null,
      sourceStartSec: seg.from,
      shortTitle: `第 ${segIndex + 1} 节`,
      startClock: undefined,
      date: fallbackDate,
      generic: true,
    };
  });

  const groupTotals = new Map<string, number>();
  const groupOrder = new Map<string, number>();
  for (const r of raws) {
    if (r.groupKey) {
      groupTotals.set(r.groupKey, (groupTotals.get(r.groupKey) ?? 0) + 1);
      if (!groupOrder.has(r.groupKey)) groupOrder.set(r.groupKey, groupOrder.size);
    }
  }
  const groupSeen = new Map<string, number>();

  return raws.map((r, i) => {
    if (r.generic || !r.groupKey) {
      return {
        label: r.shortTitle,
        shortTitle: r.shortTitle,
        startClock: r.startClock,
        date: r.date,
        colorSlot: i,
      };
    }
    const baseSlot = groupOrder.get(r.groupKey) ?? i;
    const count = groupTotals.get(r.groupKey) ?? 1;
    if (count <= 1) {
      return {
        label: r.startClock ? `${r.startClock} · ${r.shortTitle}` : r.shortTitle,
        shortTitle: r.shortTitle,
        startClock: r.startClock,
        date: r.date,
        colorSlot: baseSlot,
      };
    }
    const partNo = (groupSeen.get(r.groupKey) ?? 0) + 1;
    groupSeen.set(r.groupKey, partNo);
    const shiftedClock = offsetClock(r.startClock, Math.max(0, segs[i].from - r.sourceStartSec));
    const titled = `${r.shortTitle}（${partNo}）`;
    // 同课子段在相邻处改用同冷色系相邻槽位（如蓝 -> 天蓝），同时保持其他课程原本的颜色槽位不变
    const colorSlot = partNo === 1 ? baseSlot : baseSlot === 0 ? 2 : (baseSlot + 1) % 3;
    return {
      label: shiftedClock ? `${shiftedClock} · ${titled}` : titled,
      shortTitle: titled,
      startClock: shiftedClock,
      date: r.date,
      colorSlot,
    };
  });
}
export function suggestions(tracks: Track[]) {
  const seams: { at: number; why: string; kind: 'seam' | 'pause' }[] = [];
  const pauses: { at: number; why: string; length: number; kind: 'pause' }[] = [];
  let offset = 0;
  for (const t of tracks) {
    if (offset) seams.push({ at: quantizeSec(offset), why: '两段录音接头', kind: 'seam' });
    let before = -1;
    for (let i = 0; i < t.peaks.length; i++) {
      if (t.peaks[i] < .025) continue;
      const gap = (i - before - 1) / 4;
      if (before >= 0 && gap >= 2 && gap <= 600) {
        const label = gap >= 60 ? `安静约 ${Math.round(gap / 60)} 分钟` : `安静约 ${Math.round(gap)} 秒`;
        pauses.push({ at: Math.round(offset + i / 4), why: label, length: gap, kind: 'pause' });
      }
      before = i;
    }
    offset += duration(t);
  }
  const best = pauses.sort((a, b) => b.length - a.length).slice(0, 4);
  return [...seams, ...best]
    .filter((v, i, all) => v.at > 0 && v.at < offset && all.findIndex(c => c.at === v.at) === i)
    .sort((a, b) => a.at - b.at);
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
/** 直接将音频区间写入单块 WAV 缓冲，避免 2 小时导出时额外复制一份 Int16Array 峰值内存 */
export function wavFromTracks(tracks: Track[], a: number, b: number) {
  const totalSamples = tracks.reduce((n, t) => n + t.pcm.length, 0);
  const first = Math.max(0, Math.min(totalSamples, Math.round(a * RATE)));
  const last = Math.max(first, Math.min(totalSamples, Math.round(b * RATE)));
  const sampleCount = last - first;
  const byteLength = sampleCount * 2;
  const bytes = new Uint8Array(44 + byteLength);
  const header = new DataView(bytes.buffer);
  const tag = (i: number, s: string) => bytes.set(new TextEncoder().encode(s), i);
  tag(0, 'RIFF');
  header.setUint32(4, bytes.length - 8, true);
  tag(8, 'WAVE');
  tag(12, 'fmt ');
  header.setUint32(16, 16, true);
  header.setUint16(20, 1, true);
  header.setUint16(22, 1, true);
  header.setUint32(24, RATE, true);
  header.setUint32(28, RATE * 2, true);
  header.setUint16(32, 2, true);
  header.setUint16(34, 16, true);
  tag(36, 'data');
  header.setUint32(40, byteLength, true);

  let offset = 0;
  let writeIdx = 0;
  for (const track of tracks) {
    const from = Math.max(first, offset);
    const to = Math.min(last, offset + track.pcm.length);
    if (from < to) {
      const sub = track.pcm.subarray(from - offset, to - offset);
      for (let i = 0; i < sub.length; i++) {
        header.setInt16(44 + (writeIdx + i) * 2, sub[i], true);
      }
      writeIdx += sub.length;
    }
    offset += track.pcm.length;
  }
  return bytes;
}
