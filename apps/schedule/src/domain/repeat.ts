import { DAY, WEEKDAYS, addMonths, dateKey, dayLabel, monthKey, monthRange, parseDate, weekStart, weekday } from "./time";

/** 重复规则。日期都是当天零点；网页和小程序共用，预览的就是保存的 */
export type Every = "none" | "day" | "week" | "month";
export interface Repeat {
  every: Every;
  /** 每几天、几周、几个月 */
  gap: number;
  /** 每周哪几天，0 = 周一 */
  days: number[];
  /** 每月按几号，还是按第几个周几 */
  by: "date" | "nth";
  end: "until" | "count";
  until: number;
  count: number;
  /** 点掉的那几次 */
  skip: number[];
}
/** 服务端一次最多收 60 处改动 */
export const MAX_TIMES = 60;

/** 学校按月排课，默认排到月底；月底不到两周了就排到下个月底 */
export function repeatFrom(first: number, every: Every): Repeat {
  const m = monthKey(first), end = (n: number) => monthRange(addMonths(m, n))[1] - DAY;
  const until = every === "month" ? end(5) : end(0) - first >= 13 * DAY ? end(0) : end(1);
  return { every, gap: 1, days: [weekday(first)], by: "date", end: "until", until, count: every === "month" ? 6 : 8, skip: [] };
}

const nthOf = (day: number) => Math.floor((Number(dateKey(day).slice(8)) - 1) / 7);
function inMonth(month: string, first: number, by: Repeat["by"]): number | null {
  const [from, to] = monthRange(month);
  const d = by === "date" ? from + (Number(dateKey(first).slice(8)) - 1) * DAY : from + ((weekday(first) - weekday(from) + 7) % 7 + nthOf(first) * 7) * DAY;
  return d < to ? d : null;
}

/** 规则铺出来的每一天，含被点掉的。31 号、第五个周几这种，没有的月份跳过 */
export function datesOf(r: Repeat, first: number): number[] {
  if (r.every === "none") return [first];
  // 「共 8 次」说的是真上的次数：去掉的那天往后补一次
  const off = new Set(r.end === "count" ? r.skip : []), count = () => (off.size ? out.filter((d) => !off.has(d)).length : out.length);
  const out: number[] = [], gap = Math.max(1, Math.floor(r.gap) || 1), max = r.end === "count" ? Math.min(MAX_TIMES, Math.max(1, r.count)) : MAX_TIMES;
  const push = (d: number | null) => { if (d !== null && d >= first && (r.end === "count" || d <= r.until)) out.push(d); };
  if (r.every === "month") { for (let i = 0; i < 60 && count() < max; i += gap) push(inMonth(addMonths(monthKey(first), i), first, r.by)); return out; }
  const days = r.every === "week" ? new Set(r.days) : null, base = weekStart(first);
  for (let d = first; count() < max && out.length < 2 * MAX_TIMES && d < first + 400 * DAY; d += DAY) {
    if (days ? days.has(weekday(d)) && Math.round((weekStart(d) - base) / DAY / 7) % gap === 0 : Math.round((d - first) / DAY) % gap === 0) push(d);
  }
  return out;
}
export const keptDates = (r: Repeat, first: number) => { const off = new Set(r.skip); return datesOf(r, first).filter((d) => !off.has(d)); };

export function repeatText(r: Repeat, first: number): string {
  if (r.every === "none") return "不重复";
  const n = r.gap > 1 ? `${r.gap} ` : "", days = [...r.days].sort((a, b) => a - b).map((d) => WEEKDAYS[d].slice(1)).join("、");
  if (r.every === "day") return r.gap > 1 ? `每 ${n}天` : "每天";
  if (r.every === "week") return days ? `${r.gap > 1 ? `每 ${n}周的周` : "每周"}${days}` : "选周几";
  return `${r.gap > 1 ? `每 ${n}个月` : "每月"}${r.by === "date" ? `${Number(dateKey(first).slice(8))}号` : `第${"一二三四五"[nthOf(first)]}个${WEEKDAYS[weekday(first)]}`}`;
}
export const untilLabel = (r: Repeat) => (r.end === "count" ? `共 ${r.count} 次` : `到${dayLabel(r.until)}`);
export const untilOf = (key: string) => parseDate(key);
