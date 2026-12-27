import type { Lesson } from "../src/domain/agenda";
import { DAY, WEEKDAYS, addMonths, dateKey, dayStart, monthKey, monthRange, weekStart } from "../src/domain/time";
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
/** 动效开关和退出登录，教务和家长页共用 */
export function account(page: any) {
  const a = app();
  wx.showActionSheet({ itemList: [a.motion ? "关掉动效" : "打开动效", "退出登录"], fail() {}, success(r: any) {
    if (r.tapIndex === 0) { a.motion = !a.motion; wx.setStorageSync("schedule-motion", a.motion ? "on" : "off"); page.setData({ still: a.motion ? "" : "still", motion: a.motion }); }
    else wx.showModal({ title: "退出登录？", content: "再进来要重新打开小程序登录", confirmText: "退出", success: (x: any) => { if (x.confirm) a.signOut(); } });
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

export const WEEKS = 14, THIS_WEEK = 4;
export const weekAt = (i: number, t: number) => weekStart(t) + (i - THIS_WEEK) * 7 * DAY;
export function strip(t: number, list: { startsAt: number; cancelled?: boolean }[], sel: number | null, soft: { startsAt: number }[] = [], bad: ReadonlySet<number> = new Set()) {
  const n = new Map<number, number>(), wait = new Set(soft.map((l) => dayStart(l.startsAt)));
  for (const l of list) if (!l.cancelled) n.set(dayStart(l.startsAt), (n.get(dayStart(l.startsAt)) ?? 0) + 1);
  return Array.from({ length: WEEKS }, (_, i) => ({ id: i, days: WEEKDAYS.map((w, k) => { const d = weekAt(i, t) + k * DAY, c = n.get(d) ?? 0; return { d, w: w.slice(1), n: Number(dateKey(d).slice(8)), dots: Math.min(c, 3), count: c, wait: !c && wait.has(d), today: d === dayStart(t), sel: d === sel, bad: bad.has(d), gone: d < dayStart(t) && d >= weekStart(t) }; }) }));
}
/** 月视图：前后各三个月，家长和老师也只能看到这么远 */
export const THIS_MONTH = 3;
export const monthAt = (i: number, t: number) => addMonths(monthKey(t), i - THIS_MONTH);
export function monthDays(month: string) {
  const [from, to] = monthRange(month), start = weekStart(from);
  return Array.from({ length: Math.ceil((to - start) / DAY / 7) * 7 }, (_, i) => { const d = start + i * DAY; return { d, n: Number(dateKey(d).slice(8)), out: d < from || d >= to }; });
}
export function monthStrip(t: number, list: { startsAt: number; cancelled?: boolean }[], sel: number | null, soft: { startsAt: number }[] = [], bad: ReadonlySet<number> = new Set()) {
  const n = new Map<number, number>(), wait = new Set(soft.map((l) => dayStart(l.startsAt)));
  for (const l of list) if (!l.cancelled) n.set(dayStart(l.startsAt), (n.get(dayStart(l.startsAt)) ?? 0) + 1);
  return Array.from({ length: 7 }, (_, i) => ({ id: monthAt(i, t), days: monthDays(monthAt(i, t)).map((x) => { const c = x.out ? 0 : n.get(x.d) ?? 0; return { ...x, dots: Math.min(c, 3), count: c, wait: !x.out && !c && wait.has(x.d), today: x.d === dayStart(t), sel: x.d === sel && !x.out, bad: !x.out && bad.has(x.d) }; }) }));
}
