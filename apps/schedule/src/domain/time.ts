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
export const fromMinutes = (min: number) => `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;
export const clock = (ms: number) => fromMinutes(minuteOfDay(ms));
export const span = (a: number, b: number) => `${clock(a)}–${clock(b)}`;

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
