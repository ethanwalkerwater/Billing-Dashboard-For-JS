/** 课表全部按北京时间排。中国没有夏令时，固定 +8 小时，不用 Intl。时刻一律是毫秒时间戳。 */
export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;
const TZ = 8 * HOUR;

export const dayStart = (ms: number) => Math.floor((ms + TZ) / DAY) * DAY - TZ;
/** 0 = 周一 … 6 = 周日 */
export const weekday = (ms: number) => (Math.floor((ms + TZ) / DAY) + 3) % 7;
export const weekStart = (ms: number) => dayStart(ms) - weekday(ms) * DAY;
/** 当天零点起的分钟数 */
export const minuteOfDay = (ms: number) => Math.round((ms - dayStart(ms)) / MINUTE);

export function dateKey(ms: number): string {
  return new Date(ms + TZ).toISOString().slice(0, 10);
}
export const monthKey = (ms: number) => dateKey(ms).slice(0, 7);
export const parseDate = (key: string) => Date.parse(`${key}T00:00:00+08:00`);
export const at = (key: string, hm: string) => parseDate(key) + toMinutes(hm) * MINUTE;

export function toMinutes(hm: string): number {
  const [h, m] = hm.split(":").map(Number);
  return h * 60 + (m || 0);
}
/** 认「1730」「17:30」「9」「5点半」 */
export function readTime(v: string, from?: number): number | null {
  const t = v.trim().replace(/[：点时]/g, ":").replace(/半/, "30").replace(/分/, ""), m = /^(\d{1,2}):?(\d{2})?:?$/.exec(t) ?? /^(\d{1,2}):(\d{1,2})$/.exec(t);
  if (!m) return null;
  const n = Number(m[1]) * 60 + Number(m[2] ?? 0);
  if (Number(m[2] ?? 0) >= 60 || n > 1440) return null;
  if (from === undefined) return n < 1440 ? n : null;
  // 深夜输入较小的结束时刻按次日处理，限制在六小时内以免笔误变成十几小时。
  if (n <= from) return n + 1440 - from <= 360 ? n + 1440 : null;
  return n;
}
export const fromMinutes = (min: number) => `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;
export const clock = (ms: number) => fromMinutes(minuteOfDay(ms));
export const span = (a: number, b: number) => `${clock(a)}–${clock(b)}`;

export const calendarSpan = (a: number, b: number) => dayStart(a) === dayStart(b) ? span(a, b)
  : `${clock(a)}–${dayStart(b) === dayStart(a) + DAY ? "次日" : dayLabel(b)} ${clock(b)}`;

export const isMonth = (v: unknown): v is string => typeof v === "string" && /^20\d{2}-(0[1-9]|1[0-2])$/.test(v);
export function addMonths(month: string, n: number): string {
  const [y, m] = month.split("-").map(Number);
  const i = y * 12 + (m - 1) + n;
  return `${Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, "0")}`;
}
export const monthRange = (month: string): [number, number] => [parseDate(`${month}-01`), parseDate(`${addMonths(month, 1)}-01`)];

export const WEEKDAYS = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"];
export function dayLabel(ms: number): string {
  const [, m, d] = dateKey(ms).split("-").map(Number);
  return `${m}月${d}日`;
}
export const overlaps = (a: { startsAt: number; endsAt: number }, b: { startsAt: number; endsAt: number }) => a.startsAt < b.endsAt && a.endsAt > b.startsAt;
