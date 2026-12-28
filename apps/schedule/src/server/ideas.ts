import { DAY, HOUR, MINUTE, WEEKDAYS, addMonths, clock, dayLabel, dayStart, monthKey, span, weekday } from "../domain/time";
import { clashSpots, conflictMap, findConflicts } from "../domain/conflict";
import { patternsOf } from "../domain/plan";
import type { Pattern } from "../domain/plan";
import { blankForm, buildEntry, leaveWays, moveSlots, nightOf, withCalendar } from "../domain/staff";
import { freeTeachers } from "../domain/solver";
import { familyOf, isCancelled, studentsOf, teachersOf } from "../domain/types";
import type { ChangeRequest, Entry, Person, Plan } from "../domain/types";
import type { Proposal } from "./assistant";

/** AI 自己看出来的一件事：带方案的点开就能确认，其余带到那一页 */
export interface Idea { key: string; text: string; proposal?: Proposal; to?: "requests" | { month: string; student?: string } }
interface World { people: Person[]; now: number; /** 前 28 天到后 21 天的课表 */ all: Entry[]; plans: Plan[]; requests: ChangeRequest[] }
type Group = Proposal["groups"][number];
const AHEAD = 14 * DAY;

/** 打开 AI 时看一遍课表，把要处理的事按急的排前面。只算不改，每件事都要人点了才写 */
export function ideasOf({ people, now, all, plans, requests }: World): Idea[] {
  const name = (id: string) => people.find((p) => p.id === id)?.name ?? id, out: Idea[] = [];
  const near = all.filter((e) => !isCancelled(e) && e.endsAt > now && e.startsAt < now + AHEAD), by = "rules" as const;
  const idea = (key: string, text: string, heard: string, groups: Group[]) => { if (groups.length) out.push({ key, text, proposal: { heard, groups, by } }); };
  const at = (e: Pick<Entry, "startsAt" | "endsAt">) => `${dayLabel(e.startsAt)} ${WEEKDAYS[weekday(e.startsAt)]} ${span(e.startsAt, e.endsAt)}`;

  // 撞课：动人最少的那一节。老师撞了可以换人或挪，学生撞了只能挪
  const clashes = conflictMap(near); let world = all;
  idea("clash", `${clashSpots(clashes).length} 处撞课`, "这几节撞在一起，每处动一节就够了", clashSpots(clashes).flatMap((ids): Group[] => {
    const spot = near.filter((e) => ids.includes(e.id)), can = spot.filter((e) => familyOf(e.kind) === "lesson" && e.kind !== "exam" && e.startsAt > now).sort((a, b) => studentsOf(a).length - studentsOf(b).length || b.startsAt - a.startsAt);
    const e = can[0], c = e && clashes.get(e.id)?.[0]; if (!e || !c) return [];
    const others = spot.filter((x) => x.id !== e.id).map((x) => `${clock(x.startsAt)} ${x.title}`).join("、");
    const teacher = c.reason === "teacher" ? c.who : teachersOf(e)[0] ?? "";
    const ways = leaveWays(e, teacher, world, now, dayStart(e.startsAt) + DAY, people).filter((w) => w.kind === "sub" && c.reason === "teacher")
      .concat(moveSlots(e, world, now, "").slice(0, 3).map((s) => ({ kind: "move" as const, title: `挪到${dayLabel(s.startsAt)} ${WEEKDAYS[weekday(s.startsAt)]} ${clock(s.startsAt)}`, detail: studentsOf(e).length > 1 ? `${studentsOf(e).map(name).join("、")}都要改时间` : "老师不变", entry: { ...e, ...s } }))).slice(0, 4);
    if (ways[0]) world = world.map((x) => (x.id === e.id ? { ...e, ...ways[0].entry, id: e.id, rev: e.rev } : x));
    return [{ title: `${[...new Set([name(c.who), ...studentsOf(e).map(name)])].join("、")} ${at(e)} ${e.title}，和 ${others}`, options: ways.map((w) => ({ title: w.title, detail: w.detail, changes: [{ op: "update" as const, id: e.id, rev: e.rev, entry: w.entry }], warnings: findConflicts({ ...w.entry, id: e.id }, world.filter((x) => x.id !== e.id)) })) }];
  }));

  // 晚托没人值：按校区一晚一晚看
  const nights = new Map<string, Entry[]>();
  for (const e of near) if (e.kind === "evening" && e.startsAt < now + 7 * DAY) { const k = `${dayStart(e.startsAt)}|${e.place}`; nights.set(k, [...(nights.get(k) ?? []), e]); }
  const gaps = [...nights.values()].flatMap((l) => nightOf(l.filter((e) => studentsOf(e).length), l.filter((e) => teachersOf(e).length)).gaps.map(([a, b]) => ({ a: Math.max(a, now), b, place: l[0].place }))).filter((g) => g.b - g.a >= HOUR / 2).sort((x, y) => x.a - y.a);
  idea("duty", `${gaps.length} 段晚托没人值班`, "选一位去值班，单价之后补", gaps.map((g) => {
    // 平时就值晚托的排前面
    const duty = (t: string) => all.filter((e) => e.kind === "evening" && teachersOf(e).includes(t)).length, list = freeTeachers(people, all, g.a, g.b).filter((t) => !t.note).sort((x, y) => duty(y.id) - duty(x.id)).slice(0, 4);
    return { title: `${at({ startsAt: g.a, endsAt: g.b })}，${g.place}`, options: list.map((t) => ({ title: name(t.id), detail: "", changes: [{ op: "create" as const, entry: buildEntry({ ...blankForm("evening", g.a), endsAt: g.b, place: g.place, teachers: [t.id] }, undefined, people) }], warnings: [] })) };
  }));

  const open = requests.filter((r) => r.status === "open");
  if (open.length) { const soon = open.filter((r) => { const e = all.find((x) => x.id === r.entryId); return e && e.startsAt > now && e.startsAt < now + DAY; }).length; out.push({ key: "requests", text: `${open.length} 条申请等你处理${soon ? `，${soon} 条是 24 小时内的课` : ""}`, to: "requests" }); }

  // 每周都上的课，这一周没排也没取消：多半是漏了。只看这个月，下个月的归草稿管
  const students = people.filter((p) => p.role === "student" && p.active), today = dayStart(now);
  const lost = students.flatMap((p) => {
    const mine = all.filter((e) => studentsOf(e).includes(p.id) || e.seats.some((s) => s.cancel && s.students.includes(p.id)));
    if (!mine.length) return [];
    return patternsOf(p.id, mine, today).filter((x) => x.times >= 3 && (x.kind === "one" || x.kind === "group")).flatMap((x): { p: Person; x: Pattern; d: number }[] => {
      const d = today + (((x.weekday - weekday(now) + 7) % 7) || 7) * DAY, week: [number, number] = [d - 3 * DAY, d + 4 * DAY];
      return monthKey(d) !== monthKey(now) || mine.some((e) => e.startsAt >= week[0] && e.startsAt < week[1] && e.startsAt >= today && e.seats.some((s) => s.students.includes(p.id) && s.types.join() === x.types.join())) ? [] : [{ p, x, d }];
    });
  });
  idea("lost", `${lost.length} 节固定课这周没排`, "平时每周都上，这周没有，也没有取消记录。要补就选上", lost.slice(0, 12).map(({ p, x, d }) => {
    const entry = withCalendar({ kind: x.kind, title: x.title, startsAt: d + x.start * MINUTE, endsAt: d + x.end * MINUTE, place: x.place, seats: [{ rid: null, teachers: x.teachers, students: [p.id], types: x.types, method: x.method, price: x.price, cancel: "", promo: "", info: "", tz: null, calendar: "" }] }, people);
    return { title: `${name(p.id)}，${x.title}`, hold: true, options: [{ title: `补上 ${at(entry)}`, detail: x.teachers.map(name).join("、"), changes: [{ op: "create" as const, entry }], warnings: findConflicts({ ...entry, id: "" }, all) }] };
  }));

  // 下月排课走到哪一步
  const month = addMonths(monthKey(now), 1), m = Number(month.slice(5)), has = new Set(plans.map((p) => p.studentId));
  const none = students.filter((p) => !has.has(p.id) && patternsOf(p.id, all, now).length).map((p) => p.id), agreed = plans.filter((p) => p.status === "confirmed"), asked = plans.filter((p) => p.status === "changes"), quiet = plans.filter((p) => p.status === "sent" && p.sentAt !== null && now - p.sentAt > 2 * DAY);
  if (asked.length) out.push({ key: "asked", text: `${asked.length} 位家长要改 ${m} 月的课`, to: { month, student: asked[0].studentId } });
  if (agreed.length) out.push({ key: "agreed", text: `${agreed.length} 份 ${m} 月课表家长同意了，可以发布`, to: { month, student: agreed[0].studentId } });
  if (quiet.length) out.push({ key: "quiet", text: `${quiet.length} 位家长两天没回 ${m} 月课表`, to: { month, student: quiet[0].studentId } });
  // 月底前十天才提醒起草，月初说这个是打扰
  if (none.length && monthKey(now + 10 * DAY) === month) out.push({ key: "draft", text: `${none.length} 位固定学生还没有 ${m} 月草稿`, proposal: { heard: `按最近四周的规律，给 ${none.length} 位学生起草 ${m} 月课表`, groups: [], draft: { students: none, month }, by } });
  return out;
}
