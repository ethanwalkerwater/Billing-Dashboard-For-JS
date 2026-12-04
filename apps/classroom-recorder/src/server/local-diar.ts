// 本机分人 + 阶跃转写：只放纯函数（云函数 classroom-api 调用）。方案见 data/local/asr-diar/work/council-size-ram.md。
import { gunzipSync } from "node:zlib";
import { buildLines, collapseRepeats, units, type Line, type Word } from "./transcript-cleanup";

/** 面授地点名单（正向判定）：课表「上课地点」只有 文定 / 滨江 / 杨浦 / 徐滨 / 网课 / 空 */
export const LOCAL_DIAR_PLACES = ["文定", "滨江", "杨浦", "徐滨"];
export const PART_SEGS = 10; // 与 App recorder.rs 一致：第 n 块 = 段 10n+1…10n+10
export const partOf = (seq: number) => Math.floor(Math.max(0, seq - 1) / PART_SEGS);
export const TICK = 0.01; // 时间线刻度：10 ms
export const SILENCE_MIN = 30; // 八轨全静音 ≥ 30 秒才用来删句
export const STEP_MAX_BYTES = 100 * 1000 * 1000; // 阶跃文件识别要求 < 100 MB
export const STEP_TIMEOUT_MS = 2 * 3600_000;
export const STEP_POLL_WINDOWS = 4;
export const MIN_CHARS_PER_SPEECH_MIN = 30;
export const TIMELINE_MAX_BYTES = 2_000_000; // gzip 后的时间线上限（3 小时密集课约 25 KB）
const TIMELINE_MAX_RAW = 20_000_000;

export type DiarMode = "local" | "tencent";
export type FallbackReason =
  | "模型包没下好" | "电脑太慢被跳过" | "分人程序崩溃或超时" | "合盖睡着或 App 退出" | "时间线没传上" | "时间线与录音对不上"
  | "时间线为空" | "录音超过 100 MB" | "阶跃提交结果未知" | "阶跃识别失败" | "阶跃查询失败" | "阶跃 2 小时未完成"
  | "阶跃结果不可用" | "未收到录音收尾信息";

/** App 收尾失败时可报的原因（其余一律记「分人程序崩溃或超时」） */
export const APP_FAILURES = ["模型包没下好", "电脑太慢被跳过", "分人程序崩溃或超时", "合盖睡着或 App 退出", "时间线没传上", "时间线为空"];

/** classroom_lessons.diar（jsonb）。stepSubmit / tencentSubmit 先写 started 再调外部接口，重入时据此判断，不重复付费提交 */
export interface DiarState {
  mode: DiarMode;
  /** App 建课时报：本节模型包是否就绪；false 时第一次推进就兜底 */
  modelReady?: boolean;
  /** 录音版本 = finish.audio.sha256 */
  audioSha256?: string;
  timeline?: { object: string; sha256: string; bytes: number } | null;
  /** 实际拼成、交给阶跃的 MP3 字节数；分块课实际拼入的块号（整段直传为 null） */
  audioBytes?: number;
  usedParts?: number[] | null;
  /** App 收尾失败的原因（来自 finish.diar.failed） */
  appFailed?: string | null;
  step?: { submit: "started" | "ok"; taskId?: string; submittedAt?: number; polls: number; queryErrorAt?: number | null };
  fallback?: { reason: FallbackReason; at: number } | null;
  tencentSubmit?: "started" | "ok" | "failed" | null;
  /** 兜底私信：登记时定死收件人 to（创建者本人），uuid 不变 */
  dm?: { uuid: string; text: string; to: string; status: "pending" | "sent" | "review"; firstAt: number } | null;
  naming?: string | null;
}

/** 建课时定本节模式：服务端开关开、新客户端、面授地点 → local；其余 tencent */
export function diarModeFor(on: boolean, clientCapable: boolean, location: string): DiarMode {
  return on && clientCapable && LOCAL_DIAR_PLACES.includes(location.trim()) ? "local" : "tencent";
}

// ---------- 时间线二进制（App 的 diar-worker 写，gzip；小端） ----------

export interface Timeline {
  header: Record<string, unknown>;
  segs: { seq: number; mp3Bytes: number; samples: number }[];
  turns: { start: number; end: number; role: "老师" | "学生" }[]; // 秒
  silences: { start: number; end: number }[]; // 秒
}

export function parseTimeline(gz: Buffer): Timeline {
  const b = gunzipSync(gz, { maxOutputLength: TIMELINE_MAX_RAW });
  let o = 0;
  const u32 = () => { const v = b.readUInt32LE(o); o += 4; return v; };
  if (b.subarray(0, 4).toString("latin1") !== "JSDT" || b[4] !== 1) throw new Error("时间线格式不对");
  o = 5;
  const hl = u32(); const header = JSON.parse(b.subarray(o, o + hl).toString("utf8")); o += hl;
  const segs = Array.from({ length: u32() }, () => ({ seq: u32(), mp3Bytes: u32(), samples: u32() }));
  const turns = Array.from({ length: u32() }, () => { const s = u32(), e = u32(), r = b[o++]; return { start: s * TICK, end: e * TICK, role: (r ? "学生" : "老师") as "老师" | "学生" }; });
  const silences = Array.from({ length: u32() }, () => ({ start: u32() * TICK, end: u32() * TICK }));
  if (o !== b.length) throw new Error("时间线长度不对");
  const total = segs.reduce((a, s) => a + s.samples, 0) / 16000 + TICK;
  const ok = segs.every((s, i) => i === 0 || s.seq > segs[i - 1].seq) &&
    [...turns, ...silences].every((x) => x.start >= 0 && x.end > x.start && x.end <= total) &&
    turns.every((x, i) => i === 0 || x.start >= turns[i - 1].end - 1e-9);
  if (!ok) throw new Error("时间线内容不对");
  return { header, segs, turns, silences };
}

/** 测试与 App 对照用：编码成同一格式 */
export function encodeTimeline(t: Timeline): Buffer {
  const parts: Buffer[] = [Buffer.from("JSDT", "latin1"), Buffer.from([1])];
  const u32 = (v: number) => { const x = Buffer.alloc(4); x.writeUInt32LE(Math.round(v)); parts.push(x); };
  const h = Buffer.from(JSON.stringify(t.header)); u32(h.length); parts.push(h);
  u32(t.segs.length); for (const s of t.segs) { u32(s.seq); u32(s.mp3Bytes); u32(s.samples); }
  u32(t.turns.length); for (const x of t.turns) { u32(x.start / TICK); u32(x.end / TICK); parts.push(Buffer.from([x.role === "学生" ? 1 : 0])); }
  u32(t.silences.length); for (const x of t.silences) { u32(x.start / TICK); u32(x.end / TICK); }
  return Buffer.concat(parts);
}

/**
 * 把时间线对到云端实际拼成的 MP3 上。usedParts = 实际拼入的块号（整段直传传 null）。
 * 返回 null = 对不上（转腾讯）。缺块时去掉缺失块的样本，后面整体前移；静音区间按缺口两侧裁开，不足 30 秒的丢掉。
 */
export function alignTimeline(t: Timeline, audioBytes: number, usedParts: number[] | null): Timeline | null {
  if (!t.segs.length) return null;
  const keep = usedParts ? new Set(usedParts) : null;
  const sumBytes = t.segs.filter((s) => !keep || keep.has(partOf(s.seq))).reduce((a, s) => a + s.mp3Bytes, 0);
  if (sumBytes !== audioBytes) return null;
  if (!keep) return t;
  // 每段在原时间轴上的起止（秒）、是否保留、它之前被去掉了多少秒
  let at = 0, dropped = 0;
  const spans = t.segs.map((s) => { const a = at, d = dropped; at += s.samples / 16000; const k = keep.has(partOf(s.seq)); if (!k) dropped += at - a; return { a, b: at, keep: k, drop: d }; });
  /** 区间按保留段裁开、平移到新时间轴；只有原时间轴上首尾相接的碎片才接回（不跨缺口） */
  const remap = (start: number, end: number) => {
    const out: { start: number; end: number; oa: number; ob: number }[] = [];
    for (const s of spans) {
      if (!s.keep) continue;
      const x = Math.max(start, s.a), y = Math.min(end, s.b);
      if (y <= x) continue;
      const last = out.at(-1);
      if (last && Math.abs(last.ob - x) < 1e-6) { last.end = y - s.drop; last.ob = y; } else out.push({ start: x - s.drop, end: y - s.drop, oa: x, ob: y });
    }
    return out;
  };
  const turns = t.turns.flatMap((x) => remap(x.start, x.end).map((p) => ({ start: p.start, end: p.end, role: x.role })));
  const silences = t.silences.flatMap((x) => remap(x.start, x.end).filter((p) => p.end - p.start >= SILENCE_MIN).map((p) => ({ start: p.start, end: p.end })));
  return { ...t, segs: t.segs.filter((s) => keep.has(partOf(s.seq))), turns, silences };
}

/** 分块课逐块核对：时间线里每块段字节之和 = App 报的块大小 */
export function partsMatch(t: Timeline, parts: { n: number; bytes: number }[]) {
  const sum = new Map<number, number>();
  for (const s of t.segs) sum.set(partOf(s.seq), (sum.get(partOf(s.seq)) ?? 0) + s.mp3Bytes);
  return parts.length === sum.size && parts.every((p) => sum.get(p.n) === p.bytes);
}

/** 阶跃 file/query 的状态：成功的回包没有 status、带 result 数组；不认识的状态一律当还在跑（满 2 小时再兜底） */
export function stepStatus(data: { status?: unknown; result?: unknown }): "ok" | "failed" | "pending" {
  if (data.status === "FAILED") return "failed";
  if (data.status === undefined && Array.isArray(data.result)) return "ok";
  return "pending";
}

export const speechSeconds = (t: Timeline) => t.turns.reduce((a, x) => a + x.end - x.start, 0);

// ---------- 阶跃文件识别结果 ----------

interface StepWord { text?: string; start_time?: number; end_time?: number }
interface StepUtterance { text?: string; start_time?: number; end_time?: number; words?: StepWord[] }
export interface StepResult { duration?: number; result?: { text?: string; utterances?: StepUtterance[] }[] }

/** 阶跃逐字 → Word[]（秒）；不可用时返回原因 */
export function stepWords(r: StepResult, audioSec: number): Word[] | null {
  const words: Word[] = [];
  for (const u of r.result?.[0]?.utterances ?? []) {
    for (const w of u.words ?? []) {
      if (typeof w.text !== "string" || !Number.isFinite(w.start_time) || !Number.isFinite(w.end_time)) return null;
      if (w.end_time! < w.start_time!) return null;
      words.push({ text: w.text, start: w.start_time! / 1000, end: w.end_time! / 1000 });
    }
  }
  if (words.some((w) => w.start < 0 || w.end > audioSec + 1)) return null;
  return words;
}

const END = "。？！?!";
/** 删掉整句完全落在 ≥ 30 秒八轨全静音区间里的句子（长静音里编出来的） */
export function dropSilentSentences(words: Word[], silences: { start: number; end: number }[]): Word[] {
  const out: Word[] = []; let cur: Word[] = [];
  const inside = (s: Word[]) => silences.some((z) => z.end - z.start >= SILENCE_MIN && s[0].start >= z.start && s[s.length - 1].end <= z.end);
  const flush = () => { if (cur.length && !inside(cur)) out.push(...cur); cur = []; };
  // 句末标点或停顿 > 3 秒都算一句的边界：没标点的编造句不会跟静音后的真实回答连成一句
  for (const w of words) { if (cur.length && w.start - cur[cur.length - 1].end > 3) flush(); cur.push(w); if (END.includes([...w.text].at(-1) ?? "")) flush(); }
  flush();
  return out;
}

const mmss = (sec: number) => { const s = Math.max(0, Math.floor(sec)); return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`; };
export const formatLines = (lines: Line[]) => lines.map((l) => `[${l.r} ${mmss(l.a)}-${mmss(l.b)}] ${l.t}`).join("\n");

/** 阶跃成功结果 → 整理好的转写；返回 null = 结果不可用（转腾讯） */
export function localTranscript(r: StepResult, t: Timeline, audioSec: number): string | null {
  const words = stepWords(r, audioSec);
  if (!words) return null;
  const speech = speechSeconds(t);
  if (!t.turns.length) return null;
  const lines = buildLines(dropSilentSentences(words, t.silences), t.turns.map((x) => ({ start: x.start, end: x.end, role: x.role })));
  const chars = lines.reduce((a, l) => a + units(l.t), 0);
  if (speech >= 10 && chars === 0) return null; // 时间线有人说话却零字（含短课）：结果不可用
  if (speech >= 60 && chars < (speech / 60) * MIN_CHARS_PER_SPEECH_MIN) return null;
  return formatLines(lines);
}

// ---------- 腾讯兜底课的整理（句级，没有逐字时间） ----------

const FILLER_ONLY = /^[嗯呃唔啊呀哈哼哦噢喔诶欸哎唉，。？！、,.?!\s]*$/u;
const LEAD_FILLER = /^(?:[嗯呃唔啊呀哼哦噢喔诶欸哎唉]+[，,、]?)+/u;
const ACK = new Set(["对", "好", "行", "是", "没", "不", "嗯", "哦"]);
export interface Sentence { StartMs?: number; EndMs?: number; SpeakerId?: number; FinalSentence?: string; SliceSentence?: string }

/** 句级整理：删纯口水句与句首口水词、收口吃、删单字应答、同一说话人 8 秒内接成一段（≤ 90 秒）；可选删落在长静音里的整句 */
export function cleanTencent(detail: Sentence[], silences: { start: number; end: number }[] = []): Sentence[] {
  const out: Sentence[] = [];
  for (const s of detail) {
    let text = (s.FinalSentence || s.SliceSentence || "").trim();
    const a = (s.StartMs ?? 0) / 1000, b = (s.EndMs ?? 0) / 1000;
    if (silences.some((z) => z.end - z.start >= SILENCE_MIN && a >= z.start && b <= z.end)) continue;
    if (FILLER_ONLY.test(text)) continue;
    text = collapseRepeats(text.replace(LEAD_FILLER, ""));
    if (units(text) < 2 && ACK.has(text.replace(/[，。？！、,.?!\s]/gu, ""))) continue;
    const last = out.at(-1);
    if (last && last.SpeakerId === s.SpeakerId && (s.StartMs ?? 0) - (last.EndMs ?? 0) <= 8000 && (s.EndMs ?? 0) - (last.StartMs ?? 0) <= 90_000) {
      last.EndMs = s.EndMs; last.FinalSentence = `${last.FinalSentence}${/[，。？！、,.?!]$/u.test(last.FinalSentence ?? "") ? "" : "，"}${text}`;
    } else out.push({ StartMs: s.StartMs, EndMs: s.EndMs, SpeakerId: s.SpeakerId, FinalSentence: text });
  }
  return out;
}

// ---------- 兜底私信 ----------

export function fallbackText(p: { teacher: string; course: string; student: string; monthDay: string; reason: FallbackReason; weekFallback: number; weekLocal: number; id: string }) {
  const name = [p.course, p.student].filter(Boolean).join(" · ");
  return `【腾讯兜底】${p.teacher} 的「${name}」（${p.monthDay}）：${p.reason}。本周兜底 ${p.weekFallback} 节 / 本机成功 ${p.weekLocal} 节。课程编号 ${p.id}`;
}

/** 北京时间本周一零点（毫秒） */
export function weekStartShanghai(now: number) {
  const sh = new Date(now + 8 * 3600_000);
  const dow = (sh.getUTCDay() + 6) % 7; // 周一 = 0
  return Date.UTC(sh.getUTCFullYear(), sh.getUTCMonth(), sh.getUTCDate() - dow) - 8 * 3600_000;
}

/** 本机分人课 poll 时该做什么（纯判定，外部调用在 classroom-api） */
export type StepAction =
  | { do: "fallback"; reason: FallbackReason }
  | { do: "query" }
  | { do: "tencent" }
  | { do: "review" };
export function stepAction(diar: DiarState | null | undefined, now: number, hasAsrTask: boolean): StepAction {
  if (!diar || diar.mode !== "local") return { do: "tencent" };
  if (diar.fallback) {
    if (hasAsrTask) return { do: "tencent" };
    // 腾讯提交中途中断：可能已收单，不自动重复付费提交，交管理页核对
    return diar.tencentSubmit === "started" ? { do: "review" } : { do: "tencent" };
  }
  if (diar.appFailed) return { do: "fallback", reason: (diar.appFailed as FallbackReason) };
  if (!diar.step) return { do: "fallback", reason: "阶跃提交结果未知" };
  if (diar.step.submit === "started" && !diar.step.taskId) return { do: "fallback", reason: "阶跃提交结果未知" };
  return { do: "query" };
}

export function stepExpired(diar: DiarState, now: number) {
  return diar.step?.submittedAt != null && now - diar.step.submittedAt >= STEP_TIMEOUT_MS;
}

export type { Line, Word };
