import { createHash } from "node:crypto";
import { AUDIO_KEEP_MS } from "./logic";

/**
 * 老师端「课堂回看」纯逻辑（无 IO）：
 * - 登录回跳白名单路径校验
 * - 音频签名 TTL 按剩余保留期截断
 * - 原文匹配（防改转写洗白）与 differsFromEdited 计算
 * - 按精确行号切前后 5 句 + >11 句拆段 + keyLines 聚焦高亮
 */

export type TeacherRiskType = "A" | "B" | "C";

export interface RawEvidenceLine {
  line: number;
  speaker?: string;
  start?: number;
  end?: number;
  text?: string;
}

export interface RawTeacherRiskItem {
  id: string;
  type: TeacherRiskType;
  evidence: RawEvidenceLine[];
  keyLines?: number[] | null;
}

export interface RiskContextLine {
  line: number;
  speaker: string;
  start: number;
  end: number;
  text: string;
  hit: boolean;
}

export interface RiskSegment {
  /** 该段首条关键句的起播锚点（秒） */
  at: number;
  /** 该段最后一条关键句的结束时刻（秒） */
  keyEnd: number;
  /** 该段展示的最后一句结束时刻（秒） */
  segEnd: number;
  /** 与上一段之间省略的句数（首段为 0） */
  omittedBefore: number;
  /** 与上一段之间的时间间隔（秒，首段为 0） */
  gapSecBefore: number;
  lines: RiskContextLine[];
}

export interface TeacherRiskCard {
  id: string;
  type: TeacherRiskType;
  at: number;
  segments: RiskSegment[];
}

export const RISK_LESSON_ID_RE = /^(?:rec[A-Za-z0-9]+|adhoc-[0-9a-f]{16})$/;
export const RISK_NEXT_PATH_RE = /^\/risks(?:\/(?:rec[A-Za-z0-9]+|adhoc-[0-9a-f]{16}))?$/;

export function sanitizeRiskNext(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return RISK_NEXT_PATH_RE.test(trimmed) ? trimmed : null;
}

export function isRiskLessonExpired(doc: { audioDeletedAt?: number | null; startAt: number }, now: number): boolean {
  return doc.audioDeletedAt != null || doc.startAt <= now - AUDIO_KEEP_MS;
}

/** 音频签名有效期按剩余 30 天保留期截断，上限 1 小时，至少 1 秒 */
export function riskAudioTtlSec(startAt: number, now: number): number {
  const remain = Math.floor((startAt + AUDIO_KEEP_MS - now) / 1000);
  return Math.max(1, Math.min(3600, remain));
}

export function isPlayableAudioFile(lessonId: string, mergedFileId?: string | null): boolean {
  if (!mergedFileId) return false;
  return mergedFileId === `${lessonId}/merged.mp3` || mergedFileId === `${lessonId}/early.mp3`;
}

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

export interface ParsedLine {
  speaker: string;
  start: number;
  end: number;
  text: string;
}

export function parseRiskTranscript(text: string): ParsedLine[] | null {
  const lines: ParsedLine[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const m = /^\[([^\]\n]+?)\s+(\d+):(\d{2})-(\d+):(\d{2})\]\s*(.*)$/.exec(line.trim());
    if (m) lines.push({ speaker: m[1], start: +m[2] * 60 + +m[3], end: +m[4] * 60 + +m[5], text: m[6] });
    else if (lines.length && !line.startsWith("[")) lines.at(-1)!.text += " " + line.trim();
    else return null;
  }
  if (!lines.length || lines.some((l) => l.end < l.start)) return null;
  return lines;
}

export function resolveRiskTranscript(
  doc: { transcript?: string | null; rawTranscript?: string | null },
  sourceHash?: string | null,
): { parsed: ParsedLine[] | null; differsFromEdited: boolean } {
  if (!sourceHash) return { parsed: null, differsFromEdited: false };
  let matched: string | null = null;
  if (doc.rawTranscript && doc.rawTranscript.trim() && sha256(doc.rawTranscript) === sourceHash) {
    matched = doc.rawTranscript;
  } else if (doc.transcript && doc.transcript.trim() && sha256(doc.transcript) === sourceHash) {
    matched = doc.transcript;
  }
  if (!matched) return { parsed: null, differsFromEdited: Boolean(doc.transcript && doc.rawTranscript && doc.transcript !== doc.rawTranscript) };
  const differsFromEdited = Boolean(doc.transcript && matched !== doc.transcript);
  return { parsed: parseRiskTranscript(matched), differsFromEdited };
}

function resolveKeyLineSet(item: RawTeacherRiskItem, lineCount?: number): Set<number> {
  const valid = (n: number) => Number.isInteger(n) && n >= 0 && (lineCount === undefined || n < lineCount);
  if (Array.isArray(item.keyLines) && item.keyLines.length) {
    const picked = item.keyLines.filter(valid);
    if (picked.length) return new Set(picked);
  }
  const ev = Array.isArray(item.evidence) ? item.evidence : [];
  const nonStudent = ev.filter((e) => e.speaker !== "学生" && valid(e.line)).map((e) => e.line);
  if (nonStudent.length) return new Set(nonStudent);
  return new Set(ev.map((e) => e.line).filter(valid));
}

/**
 * 将单条白名单提醒构造为前端卡片：
 * - 有匹配原文时按精确行号切前后各 5 句；相邻命中行满足 lineB - lineA > 11（至少真正省略 1 句）才拆段
 * - 原文格式异常或哈希不匹配时，直接降级展示 findings.evidence 本身（绝不拿改后转写模糊按时间匹配）
 */
export function buildTeacherRiskCard(item: RawTeacherRiskItem, parsed: ParsedLine[] | null): TeacherRiskCard | null {
  if (item.type !== "A" && item.type !== "B" && item.type !== "C") return null;
  const ev = Array.isArray(item.evidence) ? item.evidence : [];
  if (!ev.length) return null;

  if (parsed && parsed.length) {
    const keySet = resolveKeyLineSet(item, parsed.length);
    const anchorLines = [...new Set([...ev.map((e) => e.line), ...keySet].filter((n) => Number.isInteger(n) && n >= 0 && n < parsed.length))].sort((a, b) => a - b);
    if (anchorLines.length) {
      // 拆段阈值：lineB - lineA > 11（窗口 [line-5, line+5] 之间至少省略 1 句才拆段）
      const groups: number[][] = [];
      for (const line of anchorLines) {
        const last = groups.at(-1);
        if (!last || line - last.at(-1)! > 11) groups.push([line]);
        else last.push(line);
      }
      const segments: RiskSegment[] = [];
      let prevEndIdx = -1;
      let prevEndSec = 0;
      for (const group of groups) {
        const lo = Math.max(0, group[0] - 5);
        const hi = Math.min(parsed.length - 1, group.at(-1)! + 5);
        const lines: RiskContextLine[] = [];
        for (let idx = lo; idx <= hi; idx++) {
          const row = parsed[idx];
          lines.push({
            line: idx,
            speaker: row.speaker,
            start: row.start,
            end: row.end,
            text: row.text,
            hit: keySet.has(idx),
          });
        }
        const hits = lines.filter((l) => l.hit);
        const focus = hits.length ? hits : lines.filter((l) => group.includes(l.line));
        const firstKey = focus[0] ?? lines[0];
        const lastKey = focus.at(-1) ?? lines.at(-1)!;
        const omittedBefore = prevEndIdx >= 0 ? Math.max(0, lo - prevEndIdx - 1) : 0;
        const gapSecBefore = prevEndIdx >= 0 ? Math.max(0, lines[0].start - prevEndSec) : 0;
        segments.push({
          at: firstKey.start,
          keyEnd: lastKey.end,
          segEnd: lines.at(-1)!.end,
          omittedBefore,
          gapSecBefore,
          lines,
        });
        prevEndIdx = hi;
        prevEndSec = lines.at(-1)!.end;
      }
      return { id: item.id, type: item.type, at: segments[0].at, segments };
    }
  }

  // 降级：直接用 findings.evidence 本身
  const keySet = resolveKeyLineSet(item);
  const lines: RiskContextLine[] = [...ev]
    .sort((a, b) => (a.line ?? 0) - (b.line ?? 0))
    .map((e, i) => ({
      line: Number.isInteger(e.line) ? e.line : i,
      speaker: String(e.speaker || "发言人"),
      start: Number.isFinite(e.start) ? Number(e.start) : 0,
      end: Number.isFinite(e.end) ? Number(e.end) : Number(e.start || 0),
      text: String(e.text || ""),
      hit: keySet.size ? keySet.has(e.line) : true,
    }));
  const hits = lines.filter((l) => l.hit);
  const firstKey = hits[0] ?? lines[0];
  const lastKey = hits.at(-1) ?? lines.at(-1)!;
  return {
    id: item.id,
    type: item.type,
    at: firstKey.start,
    segments: [{ at: firstKey.start, keyEnd: lastKey.end, segEnd: lines.at(-1)!.end, omittedBefore: 0, gapSecBefore: 0, lines }],
  };
}
