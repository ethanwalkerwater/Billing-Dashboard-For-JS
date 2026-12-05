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
  | "阶跃结果不可用" | "未收到录音收尾信息" | "阶跃投递失败" | "阶跃识别超时" | "阶跃额度或鉴权" | "录音切段失败" | "服务端已关" | "阶跃内容拦截";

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

// ---------- 阶跃 Step Plan 流式识别（SSE） ----------

/**
 * 逐行收一段 SSE 回包：只留逐字（秒，加上本段在整节里的起点 offset），丢掉原始 JSON。
 * 这一段算完整要同时满足：收到 transcript.text.done；done 的全文与逐字拼起来一致（去空白比）；逐字时间都在本段时长内。
 * done 受输出 token 上限约束（实测约 16k，见 PIECE_TARGET），所以长课先切段。
 */
/** 阶跃或转发的错误：status = 上游 HTTP 状态码（0 = 本地判定），type = 错误类型；分类见 stepErrorPermanent */
export type StepError = { status: number; type: string };
/**
 * 不会自己好的错误：鉴权、额度、内容拦截（risk_blocked：实测同一段音频必定在同一处被拦，重试只会白花额度）→ 直接转腾讯，不重试。
 * 认不出的一律当临时错误。
 */
export const stepErrorPermanent = (e: StepError) => e.status === 401 || e.status === 402 || e.status === 403 || /quota|insufficient|balance|credit|risk/i.test(e.type);

export function sseCollector(offset: number, pieceSec: number) {
  const words: Word[] = [];
  let doneText: string | null = null, usage: { out: number } | null = null, error: StepError | null = null, rest = "";
  const line = (raw: string) => {
    const s = raw.trim();
    if (!s || s.startsWith(":") || /^(event|id|retry):/.test(s) || s === "data: [DONE]") return;
    let j: any;
    try { j = JSON.parse(s.startsWith("data:") ? s.slice(5) : s); } catch { error ??= { status: 0, type: "回包格式不对" }; return; }
    if (j?.type === "transcript.text.delta") {
      const ok = typeof j.delta === "string" && Number.isFinite(j.start_time) && Number.isFinite(j.end_time) && j.start_time >= 0 && j.end_time >= j.start_time && j.end_time <= (pieceSec + 1) * 1000;
      if (!ok) { error ??= { status: 0, type: "逐字时间不对" }; return; }
      // 起点倒退的回包不收：后面的接缝核对、换切点、空洞检查都假定逐字按时间有序（实测 2.6 万字没有一次倒退）
      if (words.length && offset + j.start_time / 1000 < words[words.length - 1].start) { error ??= { status: 0, type: "逐字时间倒退" }; return; }
      words.push({ text: j.delta, start: offset + j.start_time / 1000, end: offset + j.end_time / 1000 });
    } else if (j?.type === "transcript.text.done") {
      if (typeof j.text !== "string") { error ??= { status: 0, type: "完成信号没有正文" }; return; }
      doneText = j.text;
      usage = { out: Number(j.usage?.output_tokens) || 0 };
    } else if (j?.error || /error|unavailable/.test(String(j?.type ?? ""))) {
      // 阶跃的错误事件形如 {"type":"error","code":"risk_blocked",...}；转发接口的形如 {"error":{"status":402,"type":"…"}}
      error ??= { status: Number(j?.error?.status) || 0, type: String(j?.error?.type ?? j?.code ?? j?.type ?? "error") };
    }
  };
  const squash = (x: string) => x.replace(/\s+/g, "");
  return {
    /** 收到的文本块（可在行中间断开） */
    push(chunk: string) {
      rest += chunk;
      let i;
      while ((i = rest.indexOf("\n")) >= 0) { line(rest.slice(0, i)); rest = rest.slice(i + 1); }
    },
    end(): { words: Word[]; out: number } | { error: StepError } {
      if (rest) { line(rest); rest = ""; }
      if (error) return { error };
      if (doneText === null) return { error: { status: 0, type: "没有收到完成信号" } };
      if (squash(doneText) !== squash(words.map((w) => w.text).join(""))) return { error: { status: 0, type: "完成信号与逐字对不上" } };
      return { words, out: usage!.out };
    },
  };
}

/** App 录音固定 32 kbps / 16 kHz 单声道 MP3（recorder.rs new_encoder，无 Xing 帧）：每帧正好 144 字节 = 576 样本 = 36 ms，字节和时间成正比 */
export const FRAME_BYTES = 144, FRAME_SEC = 0.036;
/**
 * 每段音频上限：done 受输出 token 上限约束（15.2k 能出、16.7k 不出）。真实整节端到端最密 233 输出 token/音频分钟，
 * 近 30 天按腾讯转写估算最密窗口约 244/分钟；按 244 算 54 分钟 ≈ 13.2k，离 15.2k 留约 13%。
 * ≤ 54 分钟整节不切；更长的按每段约 50、最长 54 分钟切。重试传 RETRY_TARGET（约 25、最长 29）。超了也不丢字：done 出不来 → 整次重试或转腾讯。
 */
export const PIECE_TARGET = 50 * 60, RETRY_TARGET = 25 * 60;
const PIECE_ROOM = 4 * 60; // 每段最长 = target + 4 分钟
const SEARCH = 3 * 60; // 切点在等分点前后 3 分钟内找
const SAFE = 0.3; // 切点离两边说话至少 0.3 秒（任意帧切开，新段开头最多 72 ms 解不全；时间线和录音还差约 0.1 秒）
const MIN_PAUSE = 0.7; // 空档 ≥ 0.7 秒才算停顿（切在正中、取整到帧后离两边仍 ≥ 0.3 秒）
const RESEAM_NEAR = 10, RESEAM_FAR = 120; // 换切点：离原切点 10–120 秒内找阶跃逐字里的真空档（离原切点 ≥ 10 秒，留下的那一侧在新切点处有足够的上下文）
/** 切点类型：silence = 八轨全静（≥30 s）里；pause = 说话之间 ≥ 0.7 s 的空档；turn = 某人说完处（空档不够）；even = 等分点（窗口里一直有人说话）；word = 接缝核对后按阶跃逐字的空档换的 */
export type CutKind = "start" | "silence" | "pause" | "turn" | "even" | "word";
export type Piece = { start: number; end: number; offset: number; sec: number; cut: CutKind; quiet: number }; // 字节 [start, end)；offset = 本段起点（秒）；cut/quiet = 本段开头切点的类型和空档秒数
const RANK: Record<Exclude<CutKind, "word">, number> = { start: 9, silence: 4, pause: 3, turn: 2, even: 1 };

/** 在 [lo, hi] 窗口里挑一个切点：静区间 > 停顿（按空档长度，5 秒封顶）> 换人 > 等分点；同级挑离等分点近的。空档只露出一部分在窗口里也算，切点夹在交集里 */
function bestCut(t: Timeline, total: number, lo: number, hi: number, ideal: number): { at: number; kind: CutKind; quiet: number } {
  const options: { at: number; kind: Exclude<CutKind, "word">; quiet: number }[] = [];
  const add = (a: number, b: number, want: number, kind: Exclude<CutKind, "word">, quiet: number) => {
    const from = Math.max(lo, a), to = Math.min(hi, b);
    if (from <= to) options.push({ at: Math.min(Math.max(want, from), to), kind, quiet });
  };
  for (const z of t.silences) add(z.start + SAFE, z.end - SAFE, z.end - 1, "silence", z.end - z.start);
  t.turns.forEach((x, i) => {
    const next = t.turns[i + 1]?.start ?? total, gap = next - x.end;
    if (gap >= MIN_PAUSE) add(x.end + SAFE, next - SAFE, gap <= 2 ? x.end + gap / 2 : next - 1, "pause", gap);
    else if (i + 1 < t.turns.length) add(x.end, next, x.end + gap / 2, "turn", gap);
  });
  options.sort((x, y) => RANK[y.kind] - RANK[x.kind] || Math.min(y.quiet, 5) - Math.min(x.quiet, 5) || Math.abs(x.at - ideal) - Math.abs(y.at - ideal));
  return options[0] ?? { at: Math.min(Math.max(ideal, lo), hi), kind: "even", quiet: 0 };
}

/**
 * 长课切段：在任意 36 ms 帧边界切（字节 = 帧号 × 144），只读原录音的字节范围，不改录音。
 * 段数 = ceil(总长 / target)（≤ target + 4 分钟不切）；每个切点在等分点 ±3 分钟内、且保证每段 ≤ target + 4 分钟，按 bestCut 挑。
 *   空档 ≤ 2 s 切在正中；更长的切在下一句开口前 1 秒，新段开头不留长静音。
 * 实测（data/local/step-plan/seam-test.md）：切在停顿里，接缝前后 10 秒和整段识别差 2–14 字；仍可能改动几个字（4 条真实接缝里 1 条改了意思），验收拦不住，见方案 §3。
 * 帧数和时间线时长差 > 0.5 秒（不是 App 这种编码）就返回 null，调用方转腾讯。t 是已对齐到实际 MP3 的时间线（turns 有序、不重叠）。
 */
export function stepPieces(t: Timeline, audioBytes: number, target = PIECE_TARGET): Piece[] | null {
  const frames = audioBytes / FRAME_BYTES, total = frames * FRAME_SEC, max = target + PIECE_ROOM;
  if (!Number.isInteger(frames) || frames === 0 || Math.abs(total - t.segs.reduce((a, s) => a + s.samples, 0) / 16000) > 0.5) return null;
  const n = total <= max ? 1 : Math.ceil(total / target);
  const pieces: Piece[] = [];
  let prev = 0, kind: CutKind = "start", quiet = 0;
  for (let i = 1; i <= n; i++) {
    let f = frames, nk: CutKind = "start", nq = 0;
    if (i < n) {
      const ideal = (total * i) / n;
      const lo = Math.max(ideal - SEARCH, total - (n - i) * max), hi = Math.min(ideal + SEARCH, prev * FRAME_SEC + max);
      const best = bestCut(t, total, lo, hi, ideal);
      f = Math.round(best.at / FRAME_SEC); nk = best.kind; nq = best.quiet;
    }
    pieces.push({ start: prev * FRAME_BYTES, end: f * FRAME_BYTES, offset: prev * FRAME_SEC, sec: (f - prev) * FRAME_SEC, cut: kind, quiet });
    prev = f; kind = nk; quiet = nq;
  }
  if (pieces.some((p) => p.end <= p.start || p.sec > max + 1)) return null; // 不会发生：上面的范围保证了；留作最后一道闸
  return pieces;
}

/**
 * 识别完核对每条接缝：后一段第一个字从切点 0.3 秒内开始、或前一段最后一个字在切点前 0.3 秒内才结束（且不是英文长块那种 ≥ 2 秒的粗逐字）
 * → 分人判成停顿、其实有人在说（实测中文 89.6 分那刀：后一段首字 +0.00 s、前一段的尾巴被识别改了意思；好的接缝首字都在 +0.9 s 以后）。
 * 返回这些接缝的段号（后一段的下标），调用方交给 reseam。
 */
export function seamsInSpeech(pieces: Piece[], results: { words: Word[] }[]): number[] {
  const short = (w: Word) => w.end - w.start < 2;
  return pieces.slice(1).flatMap((p, k) => {
    const first = results[k + 1].words[0], last = results[k].words.at(-1);
    return (first && short(first) && first.start - p.offset < SAFE) || (last && short(last) && p.offset - last.end < SAFE) ? [k + 1] : [];
  });
}

/**
 * 接缝落在说话上时换切点：第一遍识别里，原切点两侧各是一段连续识别的音频，阶跃逐字里哪儿真有 ≥ 0.7 秒的空档是知道的。
 * 在原切点前后 10–120 秒里挑最长的逐字空档（同长挑近的）作新切点；新切点落在后一段里，就把前一段延长到新切点、后一段只留新切点之后的字，
 * 只重跑前一段（落在前一段里则反过来）。新切点离原切点 ≥ 10 秒，留下的那一侧在新切点处两边都有上下文。
 * 延长后超过每段上限、或找不到空档（英文粗逐字、一直有人说话）→ null，照用第一遍的结果。
 * 多条接缝依次处理；某段已经要重跑，它的逐字就不能再拿来找空档，相邻的接缝跳过。
 * 返回新的段、每段的结果（要重跑的段 words 为 null）。
 */
export function reseam(pieces: Piece[], results: { words: Word[] }[], seams: number[], target = PIECE_TARGET): { pieces: Piece[]; results: ({ words: Word[] } | null)[] } | null {
  const maxSec = target + PIECE_ROOM; // 和 stepPieces 同一个上限（重试时传 RETRY_TARGET）
  const P = pieces.map((p) => ({ ...p })), R: ({ words: Word[] } | null)[] = results.map((r) => r);
  let changed = false;
  for (const k of seams) {
    const A = P[k - 1], B = P[k], ra = R[k - 1], rb = R[k];
    if (!ra || !rb) continue;
    const c = B.offset, endB = B.offset + B.sec;
    let best: { at: number; gap: number; inB: boolean } | null = null;
    for (const [ws, inB] of [[rb.words, true], [ra.words, false]] as const) {
      let reach = -Infinity; // 此前所有字的最晚结束：空档从这里算，前面长字盖住的地方不算空档
      for (let i = 0; i + 1 < ws.length; i++) {
        const x = ws[i], y = ws[i + 1];
        reach = Math.max(reach, x.end);
        const gap = y.start - reach, at = Math.round((reach + gap / 2) / FRAME_SEC) * FRAME_SEC;
        if (gap < MIN_PAUSE || x.end - x.start >= 2 || y.end - y.start >= 2) continue;
        const d = Math.abs(at - c);
        if (d < RESEAM_NEAR || d > RESEAM_FAR || (inB ? at - A.offset : endB - at) > maxSec) continue;
        if (!best || Math.min(gap, 5) > Math.min(best.gap, 5) || (Math.min(gap, 5) === Math.min(best.gap, 5) && d < Math.abs(best.at - c))) best = { at, gap, inB };
      }
    }
    if (!best) continue;
    const f = Math.round(best.at / FRAME_SEC);
    P[k - 1] = { ...A, end: f * FRAME_BYTES, sec: f * FRAME_SEC - A.offset };
    P[k] = { ...B, start: f * FRAME_BYTES, offset: f * FRAME_SEC, sec: endB - f * FRAME_SEC, cut: "word", quiet: best.gap };
    if (best.inB) { R[k - 1] = null; R[k] = { words: rb.words.filter((w) => w.start >= best!.at) }; }
    else { R[k] = null; R[k - 1] = { words: ra.words.filter((w) => w.start < best!.at) }; }
    changed = true;
  }
  return changed ? { pieces: P, results: R } : null;
}

const HOLE_SEC = 120; // 连续说话里 120 秒没有一个字 → 漏识别（真实课开课前的杂音里最长 56 秒，见 seam-test.md）

/**
 * 按段序拼回整节逐字并验收，不过 → 整节不可用（返回 null，转腾讯）：
 * - 逐段：本段时间线里说话 ≥ 10 秒却零字，或说话 ≥ 60 秒却低于每说话分钟 30 字（只查整节会漏掉「三段里有一段没识别出来」）；
 * - 整节：连续说话（间隔 < 1 秒的说话连起来）里有 ≥ 120 秒没被任何一个字的起止盖住，跨接缝也算（只查字数会漏掉「一段里、或接缝两边各漏一分多钟」）。
 *   英文整块的长逐字按起止算覆盖。门槛：真实课开课前的杂音里最长 56 秒没字。
 */
export function stepStitch(t: Timeline, pieces: Piece[], results: { words: Word[] }[]): Word[] | null {
  const out: Word[] = [];
  for (let i = 0; i < pieces.length; i++) {
    const a = pieces[i].offset, b = a + pieces[i].sec, words = results[i].words;
    const speech = t.turns.reduce((s, x) => s + Math.max(0, Math.min(b, x.end) - Math.max(a, x.start)), 0);
    const chars = units(words.map((w) => w.text).join(""));
    if ((speech >= 10 && chars === 0) || (speech >= 60 && chars < (speech / 60) * MIN_CHARS_PER_SPEECH_MIN)) return null;
    out.push(...words);
  }
  const runs: { start: number; end: number }[] = [];
  for (const x of t.turns) { const r = runs.at(-1); if (r && x.start - r.end < 1) r.end = x.end; else runs.push({ start: x.start, end: x.end }); }
  let j = 0; // out 按时间有序（各段内有序、段按序拼）
  for (const r of runs) {
    while (j < out.length && out[j].end <= r.start) j++;
    let p = r.start;
    for (let i = j; i < out.length && out[i].start < r.end; i++) {
      if (out[i].start - p >= HOLE_SEC) return null;
      p = Math.max(p, out[i].end);
    }
    if (r.end - p >= HOLE_SEC) return null;
  }
  return out;
}

// ---------- Step Plan 识别的状态（diar.step）与看门狗 ----------

/** 一次识别尝试。run 每次尝试新生成；startedAt 写入后不改（重投也不改）。旧 0.1.20 按量 API 的课带 taskId、没有 run */
export interface StepRun {
  run?: string; attempt?: 1 | 2; startedAt?: number; nudgedAt?: number | null; claimedAt?: number | null;
  pieces?: { ms: number; out: number }[];
  taskId?: string; submit?: "started" | "ok"; submittedAt?: number; polls?: number; queryErrorAt?: number | null;
}
export const STEP_WAIT_MS = 5 * 60_000; // 未认领满 5 分钟可重投一次
export const STEP_NUDGE_UNTIL_MS = 8.5 * 60_000; // 只在 5–8.5 分钟内重投：重投后的 90 秒等待一定在 10 分钟截止前结束，两条规则不重叠
export const STEP_NUDGE_WAIT_MS = 90_000; // 重投后等认领多久
export const STEP_GIVEUP_MS = 10 * 60_000; // 未认领满 10 分钟一律兜底
export const STEP_CLAIM_MAX_MS = 6 * 60_000; // 认领后 6 分钟没结果 = 调用被硬杀

export type StepWatch = { do: "wait" } | { do: "nudge" } | { do: "legacyQuery" } | { do: "fallback"; reason: FallbackReason };

/**
 * 通用路径（顺带推进、定时器、tick、后台重试）看到「转写中、本机分人、未兜底」的课该做什么。
 * 只有 nudge 会引出一次投递，且调用方必须用条件写（nudgedAt 为空、未认领、未兜底）抢到才投；其余状态不投递，保证收敛。
 */
export function stepWatch(step: StepRun | undefined, now: number, hasCreds: boolean): StepWatch {
  if (!step) return { do: "fallback", reason: "阶跃提交结果未知" };
  if (!step.run) return step.taskId ? { do: "legacyQuery" } : { do: "fallback", reason: "阶跃提交结果未知" };
  if (step.claimedAt) return now - step.claimedAt >= STEP_CLAIM_MAX_MS ? { do: "fallback", reason: "阶跃识别超时" } : { do: "wait" };
  const age = now - (step.startedAt ?? 0);
  if (age >= STEP_GIVEUP_MS) return { do: "fallback", reason: "阶跃投递失败" };
  if (step.nudgedAt) return now - step.nudgedAt < STEP_NUDGE_WAIT_MS ? { do: "wait" } : { do: "fallback", reason: "阶跃投递失败" };
  if (age < STEP_WAIT_MS) return { do: "wait" }; // 投递方本身会处理明确失败；这期间没凭据的调用也只等，认领条件写保证不会双跑
  if (age >= STEP_NUDGE_UNTIL_MS || !hasCreds) return { do: "fallback", reason: "阶跃投递失败" };
  return { do: "nudge" };
}
