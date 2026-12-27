import { readCommand } from "./ai";
import type { Conflict } from "./conflict";
import { makeSeats, methodFor, reseat } from "./feishu";
import { coverFor, propose } from "./solver";
import { DAY, WEEKDAYS, clock, dayLabel, dayStart, span, weekday } from "./time";
import { KINDS, familyOf, isCancelled, studentsOf, teachersOf } from "./types";
import type { ChangeRequest, Entry, EntryInput, Kind, Person } from "./types";

/** 家长孩子的英文名留着太长，块里只写中文名 */
export const short = (name: string) => (/^[\u4e00-\u9fa5]/.test(name) ? name.split(" ")[0] : name);
/** 周视图格子窄，A-Level 写成 AL */
export const shortTitle = (t: string) => t.replace(/A-?Level\s*/gi, "AL");
/** 这位学生最近一次上同一科的单价，没有就是空 */
export function lastPrice(all: Entry[], student: string, title: string, before: number): string {
  const want = title.split(/[、,，]/).map((x) => x.trim()).filter(Boolean);
  return all.filter((e) => e.startsAt < before).sort((a, b) => b.startsAt - a.startsAt).flatMap((e) => e.seats).find((s) => s.students.includes(student) && s.price && s.types.some((t) => want.includes(t)))?.price ?? "";
}
export function whoLine(e: Entry, name: (id: string) => string, row = ""): string {
  const s = studentsOf(e).map((x) => short(name(x)));
  if (s.length) return s.length > 2 ? `${s.slice(0, 2).join("、")}等 ${s.length} 人` : s.join("、");
  const t = teachersOf(e);
  if (row && t.length === 2) return `和${t.find((x) => x !== row)}`;
  return t.length > 1 ? `${t.length} 位老师` : "";
}
export const slotText = (e: Pick<Entry, "startsAt" | "endsAt">) => `${dayLabel(e.startsAt)} ${span(e.startsAt, e.endsAt)}`;
export function conflictText(c: Conflict, name: (id: string) => string): string {
  const at = `${dayLabel(c.other.startsAt)} ${clock(c.other.startsAt)}–${clock(c.other.endsAt)}`;
  if (c.reason === "travel") return `${name(c.who)}要从${c.other.place}赶过来，和${at}「${c.other.title}」隔不到半小时`;
  if (c.reason === "block") return `${name(c.who)}这段时间标了「${c.other.title}」`;
  return `${name(c.who)} ${at} 已有「${c.other.title}」`;
}

export interface EntryForm { kind: Kind; title: string; teachers: string[]; students: string[]; startsAt: number; endsAt: number; place: string; info: string; prices: Record<string, string>; cancels: Record<string, string> }
/** 表单 → 日程。改人时沿用原来的飞书行，没动过的单价、方式原样保留。网页和小程序的编辑页共用 */
export function buildEntry(f: EntryForm, was: Entry | undefined, people: Person[]): EntryInput {
  const { kind, teachers, students, startsAt, endsAt, place, info } = f, label = KINDS[kind].label;
  const types = f.title.split(/[、,，]/).map((x) => x.trim()).filter(Boolean);
  const fresh = makeSeats(kind, { teachers, students, types: types.length ? types : [label], method: was?.kind === kind ? was.seats[0]?.method ?? "" : methodFor(kind, students.length), info, calendarOf: (t) => people.find((p) => p.id === t)?.openId ?? "" });
  const seats = (was ? reseat(was.seats, fresh, familyOf(kind) === "lesson" && students.length > 0) : fresh).map((s) => { const k = s.students.length === 1 ? s.students[0] : ""; return { ...s, price: f.prices[k] ?? s.price, cancel: f.cancels[k] ?? s.cancel }; });
  return { kind, title: f.title.trim() || label, startsAt, endsAt, place, seats };
}
export const formOf = (e: Entry): EntryForm => ({
  kind: e.kind, title: e.seats[0]?.types.join("、") || e.title, teachers: teachersOf(e), students: studentsOf(e), startsAt: e.startsAt, endsAt: e.endsAt, place: e.place, info: e.seats[0]?.info ?? "",
  prices: Object.fromEntries(e.seats.flatMap((s) => s.students.map((x) => [x, s.price]))),
  cancels: Object.fromEntries(e.seats.flatMap((s) => (s.students.length ? s.students : [""]).map((x) => [x, s.cancel]))),
});
export const missingIn = (f: EntryForm) => (f.endsAt <= f.startsAt ? "结束要晚于开始" : familyOf(f.kind) !== "block" && !f.teachers.length ? "还没选老师" : familyOf(f.kind) === "lesson" && !f.students.length ? "还没选学生" : (f.kind === "one" || f.kind === "group") && !f.title.trim() ? "还没选科目" : "");

export const withCalendar = (e: EntryInput, people: Person[]): EntryInput => ({ ...e, seats: e.seats.map((s) => ({ ...s, calendar: s.calendar || (people.find((p) => p.role === "teacher" && p.id === s.teachers[0])?.openId ?? "") })) });
export interface Way { kind: "skip" | "sub" | "move" | "cancel"; title: string; detail: string; entry: EntryInput }
/** 老师来不了的那一节怎么办：多人会议照开、同科老师代课、挪时间、取消。AI 和「待处理」共用 */
export function leaveWays(e: Entry, teacher: string, all: Entry[], now: number, until: number, people: Person[]): Way[] {
  if (familyOf(e.kind) === "meeting" && teachersOf(e).length > 1) return [{ kind: "skip", title: "会照开，不参加", detail: "", entry: { ...e, seats: e.seats.filter((s) => s.teachers.join() !== teacher).map((s) => ({ ...s, teachers: s.teachers.filter((t) => t !== teacher) })) } }];
  return [...coverFor(e, all, now, until, teacher).map((f): Way => ({ kind: f.kind, title: f.kind === "sub" ? `${f.label}代课` : `挪到${dayLabel(f.entry.startsAt)} ${WEEKDAYS[weekday(f.entry.startsAt)]} ${clock(f.entry.startsAt)}`, detail: f.kind === "sub" ? "时间不变" : "老师不变", entry: withCalendar(f.entry, people) })),
    { kind: "cancel", title: "取消这节", detail: "不收费", entry: { ...e, seats: e.seats.map((s) => ({ ...s, cancel: "提前取消-0%" })) } }];
}
/** 课表这样一改，这条申请算不算办好了；办好了就说改成了什么，没办好是 null。
    请假的课只是挪了时间不算办好，学生还是来不了；moved = 这次就是在给请假的老师挪课 */
export function settledBy(r: Pick<ChangeRequest, "kind" | "role" | "personId">, was: Entry, is: Entry | undefined, moved = false): string | null {
  if (!is) return "已从课表删掉";
  const later = is.startsAt !== was.startsAt ? `${slotText(was)} 改到 ${slotText(is)}` : null;
  if (r.kind === "move") return later;
  if (r.role === "teacher") {
    if (teachersOf(is).includes(r.personId)) return isCancelled(is) ? is.seats[0].cancel : moved ? later : null;
    const subs = teachersOf(is).filter((t) => !teachersOf(was).includes(t));
    return subs.length ? `${subs.join("、")}代课` : "不参加";
  }
  const seat = is.seats.find((s) => s.students.includes(r.personId));
  return !seat ? "已移出这节课" : seat.cancel || null;
}

/** 换时间：同一位老师、同样长，三周内师生都空的前几个，每天最多一个 */
export function moveSlots(e: Entry, all: Entry[], now: number, note: string) {
  // 对方写了「周日下午」就先找周日下午，找不到再看别的时间
  const { window } = readCommand(note, [], now, []);
  const days = [...note.matchAll(/(?:周|星期|礼拜)([一二三四五六日天])/g)].map((m) => "一二三四五六日".indexOf(m[1].replace("天", "日")));
  const want = { window, weekdays: days.length ? days : /周末/.test(note) ? [5, 6] : [] };
  const s = e.seats[0];
  const rest = all.filter((x) => x.id !== e.id);
  const ask = (from: number, to: number, weekdays: number[], window: [number, number]) => ({ students: [...new Set(e.seats.flatMap((x) => x.students))], teachers: s.teachers, types: s.types, kind: e.kind, place: e.place, minutes: (e.endsAt - e.startsAt) / 60000, perWeek: 1, from, to, weekdays, window });
  const search = (weekdays: number[], window: [number, number]) => propose(ask(dayStart(now) + DAY, dayStart(now) + 21 * DAY, weekdays, window), rest, now);
  // 「晚一点」「早一点」先看当天
  const later = /晚一?点|晚些|往后/.test(note), earlier = /早一?点|早些|往前/.test(note);
  const end = Math.round((e.endsAt - dayStart(e.startsAt)) / 60000), begin = Math.round((e.startsAt - dayStart(e.startsAt)) / 60000);
  const same = later || earlier ? propose(ask(dayStart(e.startsAt), dayStart(e.startsAt) + DAY, [], later ? [begin + 30, 1290] : [540, end - 30]), rest, now) : [];
  const wanted = want.weekdays.length || want.window ? search(want.weekdays, want.window ?? [540, 1290]) : [];
  const found = [...same, ...(wanted.length ? wanted : search([], [540, 1290]))];
  const seen = new Set<number>();
  return found.flatMap((o) => o.slots).filter((x) => { const d = dayStart(x.startsAt); return !seen.has(d) && !!seen.add(d); }).sort((a, b) => a.startsAt - b.startsAt).slice(0, 5).map(({ startsAt, endsAt }) => ({ startsAt, endsAt }));
}
