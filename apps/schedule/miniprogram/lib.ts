import type { Lesson } from "../src/domain/agenda";
import { DAY, WEEKDAYS, addMonths, clock, dateKey, dayStart, monthKey, monthRange, weekStart } from "../src/domain/time";
import { KINDS, familyOf } from "../src/domain/types";
import type { Entry, Kind, Person } from "../src/domain/types";

export const app = () => getApp();
export const call = <T>(method: string, path: string, body?: unknown): Promise<T> => app().call(method, path, body);
export const now = (): number => app().now();
export const requestId = () => `m${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
export const zh = (s: string) => (/^[\u4e00-\u9fa5]/.test(s) ? s.split(" ")[0] : s);
export const glyph = (k: Kind) => `k-${k}`;
export const familyName = (k: Kind) => familyOf(k);
export const kindLabel = (k: Kind) => KINDS[k].label;
export function privacy() {
  const fail = () => wx.showModal({ title: "暂时无法打开隐私保护指引", content: "可在微信右上角「…」中查看小程序更多资料，或联系教务。", showCancel: false });
  if (wx.openPrivacyContract) wx.openPrivacyContract({ fail });
  else fail();
}

export function account(page: any) {
  const a = app();
  wx.showActionSheet({ itemList: [a.motion ? "关掉动效" : "打开动效", "隐私保护指引", "退出登录"], fail() {}, success(r: any) {
    if (r.tapIndex === 0) { a.motion = !a.motion; wx.setStorageSync("schedule-motion", a.motion ? "on" : "off"); page.setData({ still: a.motion ? "" : "still", motion: a.motion }); }
    else if (r.tapIndex === 1) privacy();
    else if (r.tapIndex === 2) wx.showModal({ title: "退出登录？", content: "下次查看课表需要重新登录。", confirmText: "退出", success: (x: any) => { if (x.confirm) a.signOut(); } });
  } });
}
export const tap = (type: "light" | "medium" = "light") => wx.vibrateShort({ type, fail() {} });

/** 状态栏和右上角胶囊的位置，自己画标题栏要避开 */
export function bar() {
  const w = wx.getWindowInfo(), m = wx.getMenuButtonBoundingClientRect();
  return { top: w.statusBarHeight, h: Math.max(44, (m.top - w.statusBarHeight) * 2 + m.height), right: w.windowWidth - m.left + 8, safe: Math.max(0, w.screenHeight - (w.safeArea?.bottom ?? w.screenHeight)) };
}

type Listed<T> = { entries: T[]; stamp?: string; same?: boolean };
/** 按月取课表：先给手上有的，再问服务端变没变，没变只回一个标记 */
export async function months<T extends Entry | Lesson>(from: number, to: number, fresh = true): Promise<T[]> {
  const cache = app().cache as Record<string, Listed<T>>;
  const keys: string[] = [];
  for (let m = monthKey(from); m <= monthKey(to - 1); m = addMonths(m, 1)) keys.push(m);
  await Promise.all(keys.map(async (m) => {
    const old = cache[m];
    if (old && !fresh) return;
    const r = await call<Listed<T>>("GET", `/entries?month=${m}${old?.stamp ? `&have=${old.stamp}` : ""}`);
    if (!r.same) cache[m] = r;
  }));
  return keys.flatMap((m) => cache[m]?.entries ?? []);
}
export const held = <T>(): T[] => Object.values(app().cache as Record<string, Listed<T>>).flatMap((x) => x.entries);
export async function people(): Promise<Person[]> { const a = app(); return (a.people ??= ((await call<{ people: Person[] }>("GET", "/people")).people)); }

/** 月历和周历共用前后三个月的查看范围，首尾两周只读取可见的日期。 */
export const THIS_MONTH = 3;
export const monthAt = (i: number, t: number) => addMonths(monthKey(t), i - THIS_MONTH);
export const monthIndex = (day: number, t: number) => [0, 1, 2, 3, 4, 5, 6].findIndex(i => monthAt(i, t) === monthKey(day));
const first = (t: number) => monthRange(monthAt(0, t))[0];
const end = (t: number) => monthRange(monthAt(6, t))[1];
// 仅当视图从月初开始时补读上月，不能越过师生可查的最早月份。
export const snapshotFrom = (from: number, t: number) => from > first(t) && monthKey(from - 1) !== monthKey(from) ? from - DAY : from;

type Timed = { startsAt: number; endsAt: number };
export function visibleDays<T extends Timed>(items: T[], from: number, to: number) {
  const visible = items.filter(e => e.startsAt < to && e.endsAt > from).sort((a, b) => a.startsAt - b.startsAt);
  const days = [];
  for (let day = from; day < to; day += DAY) {
    const list = visible.filter(e => e.startsAt < day + DAY && e.endsAt > day);
    if (list.length) days.push({ day, list });
  }
  return days;
}
export const cardTime = (e: Timed, day: number) => ({
  a: e.startsAt < day ? "续至" : clock(e.startsAt),
  b: (e.endsAt >= day + DAY ? "次日\n" : "") + clock(e.endsAt),
});

export const weekAt = (i: number, t: number) => weekStart(first(t)) + i * 7 * DAY;
export const weekIndex = (day: number, t = day) => (weekStart(day) - weekAt(0, t)) / (7 * DAY);
export function weekSpan(i: number, t: number): [number, number] {
  const start = weekAt(i, t);
  return [Math.max(first(t), start), Math.min(end(t), start + 7 * DAY)];
}

// 保留 swiper 的页码，只向视图层传当前页和左右两页的日期。
export function strip(index: number, t: number, list: { startsAt: number; cancelled?: boolean }[], sel: number | null, soft: { startsAt: number }[] = [], bad: ReadonlySet<number> = new Set()) {
  const n = new Map<number, number>(), wait = new Set(soft.map((l) => dayStart(l.startsAt)));
  for (const l of list) if (!l.cancelled) n.set(dayStart(l.startsAt), (n.get(dayStart(l.startsAt)) ?? 0) + 1);
  const start = first(t), until = end(t), base = weekStart(start), today = dayStart(t);
  return Array.from({ length: weekIndex(until - 1, t) + 1 }, (_, i) => ({ id: i, days: Math.abs(i - index) > 1 ? [] : WEEKDAYS.map((w, k) => {
    const d = base + (7 * i + k) * DAY, c = n.get(d) ?? 0;
    return { d, w: w.slice(1), n: Number(dateKey(d).slice(8)), dots: Math.min(c, 3), count: c, wait: !c && wait.has(d), today: d === today, sel: d === sel, bad: bad.has(d), out: d < start || d >= until };
  }) }));
}
export function monthDays(month: string) {
  const [from, to] = monthRange(month), start = weekStart(from);
  return Array.from({ length: Math.ceil((to - start) / DAY / 7) * 7 }, (_, i) => { const d = start + i * DAY; return { d, n: Number(dateKey(d).slice(8)), out: d < from || d >= to }; });
}
export function monthStrip(index: number, t: number, list: { startsAt: number; cancelled?: boolean }[], sel: number | null, soft: { startsAt: number }[] = [], bad: ReadonlySet<number> = new Set()) {
  const n = new Map<number, number>(), wait = new Set(soft.map((l) => dayStart(l.startsAt)));
  for (const l of list) if (!l.cancelled) n.set(dayStart(l.startsAt), (n.get(dayStart(l.startsAt)) ?? 0) + 1);
  return Array.from({ length: 7 }, (_, i) => ({ id: monthAt(i, t), days: Math.abs(i - index) > 1 ? [] : monthDays(monthAt(i, t)).map((x) => { const c = x.out ? 0 : n.get(x.d) ?? 0; return { ...x, dots: Math.min(c, 3), count: c, wait: !x.out && !c && wait.has(x.d), today: x.d === dayStart(t), sel: x.d === sel && !x.out, bad: !x.out && bad.has(x.d) }; }) }));
}
