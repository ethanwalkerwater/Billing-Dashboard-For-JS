import { DAY, addMonths, dayStart, minuteOfDay, monthKey, monthRange, weekday, MINUTE } from "./time";
import { findConflicts } from "./conflict";
import type { Conflict } from "./conflict";
import { makeSeats } from "./feishu";
import { familyOf, studentsOf, teachersOf } from "./types";
import type { Change, Entry, Plan, PlanItem } from "./types";

/** 学生的上课规律：最近四周里同一星期几、同一时间、同一位老师上过两次以上，就当成每周都上 */
export interface Pattern { weekday: number; start: number; end: number; kind: Entry["kind"]; title: string; place: string; teachers: string[]; types: string[]; method: string; price: string; times: number }

export function patternsOf(studentId: string, entries: Entry[], before: number): Pattern[] {
  const found = new Map<string, Pattern>();
  for (const e of entries) {
    if (e.startsAt >= before || e.startsAt < before - 28 * DAY) continue;
    if (familyOf(e.kind) !== "lesson" || e.kind === "exam") continue;
    const seat = e.seats.find((s) => s.students.includes(studentId) && !s.cancel);
    if (!seat || seat.promo.startsWith("试听")) continue;
    const p = { weekday: weekday(e.startsAt), start: minuteOfDay(e.startsAt), end: minuteOfDay(e.startsAt) + (e.endsAt - e.startsAt) / MINUTE, kind: e.kind, title: e.title, place: e.place, teachers: seat.teachers, types: seat.types, method: seat.method, price: seat.price };
    const key = JSON.stringify([p.weekday, p.start, p.end, p.types, p.teachers]);
    const old = found.get(key);
    found.set(key, { ...p, times: (old?.times ?? 0) + 1 });
  }
  return [...found.values()].filter((p) => p.times >= 2).sort((a, b) => a.weekday - b.weekday || a.start - b.start);
}

/** 这位学生这个月已经在正式课表里的课，不算这份草稿自己发布出去的 */
export function inTable(plan: Pick<Plan, "studentId" | "items">, entries: Entry[]): Entry[] {
  const mine = new Set(plan.items.map((x) => x.entryId));
  return entries.filter((e) => !mine.has(e.id) && familyOf(e.kind) === "lesson" && e.seats.some((s) => !s.cancel && s.students.includes(plan.studentId))).sort((a, b) => a.startsAt - b.startsAt);
}

/** AI 排的课里，以后月份的几节先进草稿，这个月的直接进课表 */
export function splitAhead(changes: Change[], now: number): { soon: Change[]; months: { month: string; items: PlanItem[] }[]; later: number } {
  const later = changes.flatMap((c) => (c.op === "create" && monthKey(c.entry.startsAt) > monthKey(now) ? [c.entry] : []));
  return { later: later.length, soon: changes.filter((c) => c.op !== "create" || !later.includes(c.entry)), months: [...new Set(later.map((e) => monthKey(e.startsAt)))].map((month) => ({ month, items: later.filter((e) => monthKey(e.startsAt) === month).flatMap(itemsOf) })) };
}

/** 改了一节之后，同一条固定安排里后面几周还没动过的，照着一起改；挪出这个月的不算 */
export function spreadPlan(items: PlanItem[], saved: PlanItem[], x: PlanItem): PlanItem[] {
  const was = saved.find((i) => i.id === x.id);
  if (!was) return [];
  const same = (i: PlanItem) => i.id !== x.id && i.startsAt > was.startsAt && weekday(i.startsAt) === weekday(was.startsAt) && minuteOfDay(i.startsAt) === minuteOfDay(was.startsAt) && i.endsAt - i.startsAt === was.endsAt - was.startsAt && i.title === was.title && i.place === was.place && i.teachers.join() === was.teachers.join();
  const moved = x.startsAt - was.startsAt, length = x.endsAt - x.startsAt, [from, to] = monthRange(monthKey(was.startsAt));
  if (!moved && length === was.endsAt - was.startsAt && x.title === was.title && x.place === was.place && x.teachers.join() === was.teachers.join()) return [];
  return items.filter(same).map((i) => ({ ...i, startsAt: i.startsAt + moved, endsAt: i.startsAt + moved + length, title: x.title, types: x.types, place: x.place, teachers: x.teachers })).filter((i) => i.startsAt >= from && i.startsAt < to);
}

/** 起草完说清楚没起草的是哪一种：已经排好的不用再管，没规律的要手动加 */
export function skippedText(r: { skipped: string[]; settled: string[] }, m: number): string {
  const loose = r.skipped.length - r.settled.length;
  return [r.settled.length && `${r.settled.length} 位 ${m} 月已经排好`, loose && `${loose} 位没有固定规律`].filter(Boolean).join("，");
}

/** 按规律铺满目标月；学生整天「空出」的日子跳过 */
export function draftItems(patterns: Pattern[], month: string, studentId: string, entries: Entry[], newId: () => string): PlanItem[] {
  const [from, to] = monthRange(month);
  const off = new Set(entries.filter((e) => e.kind === "block" && e.endsAt - e.startsAt >= 12 * 60 * MINUTE && studentsOf(e).includes(studentId)).map((e) => dayStart(e.startsAt)));
  const out: PlanItem[] = [];
  for (let day = from; day < to; day += DAY) {
    if (off.has(day)) continue;
    for (const p of patterns) {
      if (p.weekday !== weekday(day)) continue;
      const { weekday: _w, start, end, times: _t, ...rest } = p;
      out.push({ id: newId(), ...rest, startsAt: day + start * MINUTE, endsAt: day + end * MINUTE, reply: null, entryId: null });
    }
  }
  return out;
}

/** 家长说不行的那几节里，教务还没动过的。日期、时间、老师变了就算改过 */
export const stillAsked = <T extends Pick<PlanItem, "id" | "startsAt" | "endsAt" | "teachers" | "reply">>(items: T[], saved: T[]): T[] => items.filter((x) => x.reply && !x.reply.ok && !changedFrom(x, saved));
export function changedFrom<T extends Pick<PlanItem, "id" | "startsAt" | "endsAt" | "teachers">>(x: T, saved: T[]): boolean {
  const was = saved.find((s) => s.id === x.id);
  return !!was && (was.startsAt !== x.startsAt || was.endsAt !== x.endsAt || was.teachers.join() !== x.teachers.join());
}

/** AI 排的下月课先进草稿，不直接进正式课表。
 * 一起上的课拆成每人一份，单价各是各的 */
export const itemsOf = (e: Omit<Entry, "id" | "rev">): (PlanItem & { student: string })[] => e.seats.flatMap((s) => s.students.map((student) => ({ student, id: "", kind: e.kind, title: e.title, startsAt: e.startsAt, endsAt: e.endsAt, place: e.place, teachers: s.teachers, types: s.types, method: s.method, price: s.price })));

export const itemSlot = (item: PlanItem, studentId: string) => ({
  kind: item.kind, startsAt: item.startsAt, endsAt: item.endsAt, place: item.place,
  seats: makeSeats(item.kind, { teachers: item.teachers, students: [studentId], types: item.types, method: item.method }),
});
/** 草稿变成虚拟日程，叠在课表上看、互相查冲突用 */
export const planEntries = (plan: Plan): Entry[] => (plan.status === "published" ? [] : plan.items.map((i) => ({ id: `d_${i.id}`, title: i.title, rev: 0, ...itemSlot(i, plan.studentId) })));

/** 班课：同老师同时间同地点已经开着，就是加进去，不算撞 */
export function hostOf(item: PlanItem, entries: Entry[]): Entry | undefined {
  if (item.kind !== "group" && item.kind !== "drill" && item.kind !== "evening") return undefined;
  return entries.find((e) => e.kind === item.kind && e.startsAt === item.startsAt && e.endsAt === item.endsAt && e.place === item.place
    && teachersOf(e).sort().join() === [...item.teachers].sort().join());
}

/** 草稿每一节会撞上什么：正式课表是硬的，别人的草稿只提醒 */
export function checkPlan(plan: Plan, entries: Entry[], otherPlans: Plan[] = []): Map<string, Conflict[]> {
  const drafts = otherPlans.filter((p) => p.id !== plan.id).flatMap(planEntries);
  const own = planEntries(plan);
  const out = new Map<string, Conflict[]>();
  for (const item of plan.items) {
    if (item.entryId) continue;
    const host = hostOf(item, entries);
    const slot = { ...itemSlot(item, plan.studentId), id: `d_${item.id}` };
    const list = [
      ...findConflicts(slot, entries, new Set(host ? [host.id] : [])),
      ...findConflicts(slot, own),
      ...findConflicts(slot, drafts.filter((d) => !hostOf(item, [d]))).filter((c) => c.level === "stop").map((c) => ({ ...c, level: "warn" as const })),
    ];
    if (list.length) out.set(item.id, list);
  }
  return out;
}

/** 发布：草稿变成对正式课表的改动。已经开着的班课加一个席位，其余新建 */
export function publishChanges(plan: Plan, entries: Entry[], calendarOf: (t: string) => string): { itemId: string; change: Change }[] {
  return plan.items.filter((i) => !i.entryId).map((item) => {
    const seats = makeSeats(item.kind, { teachers: item.teachers, students: [plan.studentId], types: item.types, method: item.method, price: item.price, calendarOf });
    const host = hostOf(item, entries);
    if (host) return { itemId: item.id, change: { op: "update", id: host.id, rev: host.rev, entry: { ...host, seats: [...host.seats, ...seats] } } as Change };
    return { itemId: item.id, change: { op: "create", entry: { kind: item.kind, title: item.title, startsAt: item.startsAt, endsAt: item.endsAt, place: item.place, seats } } as Change };
  });
}
export const nextMonth = (month: string) => addMonths(month, 1);
