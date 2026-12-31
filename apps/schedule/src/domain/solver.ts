import { DAY, MINUTE, dayStart, minuteOfDay, overlaps, weekday, weekStart } from "./time";
import { findConflicts } from "./conflict";
import type { Conflict } from "./conflict";
import { makeSeats, methodFor } from "./feishu";
import { familyOf, isCancelled, teachersOf } from "./types";
import type { Entry, EntryInput, Kind, Person } from "./types";

export interface Ask {
  students: string[];
  /** 候选老师，按优先顺序 */
  teachers: string[];
  types: string[];
  kind: Kind;
  place: string;
  price?: string;
  minutes: number;
  perWeek: number;
  from: number;
  to: number;
  /** 0 = 周一；空 = 都行 */
  weekdays: number[];
  /** 当天可排的时间（分钟） */
  window: [number, number];
  /** 要避开的日子 */
  off?: [number, number][];
  /** 分日建议要比较相邻的半小时，常规备选则尽量拉开。 */
  adjacentChoices?: boolean;
}
export interface Option { teacher: string; slots: EntryInput[]; /** 固定的那天排不进去的日子 */
  missed: number[]; warnings: Conflict[]; pattern: { weekday: number; start: number }[] }

/** 机构里大家习惯的开课时间，真实课表里 13、15、10、18 点最多 */
const USUAL = new Set([600, 780, 900, 1080, 1020]);

/**
 * 找时间：给每位候选老师挑每周固定的几个时段，尽量每周都一样，紧挨老师已有的课。
 * 只用现有课表算，不靠大模型，所以给出的时段一定没有撞课。
 */
export function propose(ask: Ask, entries: Entry[], now: number, limit = 3): Option[] {
  const busy = entries.filter((e) => e.endsAt > ask.from - DAY && e.startsAt < ask.to + DAY);
  const days: number[] = [];
  for (let d = dayStart(ask.from); d < ask.to; d += DAY) if (!ask.off?.some(([a, b]) => d >= a && d < b)) days.push(d);
  const weeks = new Map<number, number[]>();
  for (const d of days) weeks.set(weekStart(d), [...(weeks.get(weekStart(d)) ?? []), d]);
  const make = (teacher: string, start: number): EntryInput => ({
    kind: ask.kind, title: ask.types.join("、"), startsAt: start, endsAt: start + ask.minutes * MINUTE, place: ask.place,
    seats: makeSeats(ask.kind, { teachers: [teacher], students: ask.students, types: ask.types, method: methodFor(ask.kind, ask.students.length), price: ask.price }),
  });
  const wanted = ask.weekdays.length ? ask.weekdays : [0, 1, 2, 3, 4, 5, 6];
  const options: Option[] = [];

  const build = (teacher: string, banned: Set<string>): Option | null => {
    const near = busy.filter((e) => teachersOf(e).includes(teacher) || e.seats.some((s) => s.students.some((x) => ask.students.includes(x))));
    const test = (start: number) => (start < now ? null : findConflicts(make(teacher, start), near));
    const scored: { wd: number; start: number; score: number }[] = [];
    for (const wd of wanted) {
      const dates = days.filter((d) => weekday(d) === wd);
      if (!dates.length) continue;
      for (let start = ask.window[0]; start + ask.minutes <= ask.window[1]; start += 30) {
        if (banned.has(`${wd}|${start}`)) continue;
        let ok = 0, travel = 0, adjacent = 0;
        for (const d of dates) {
          const c = test(d + start * MINUTE);
          if (!c || c.some((x) => x.level === "stop" || x.reason === "block")) continue;
          ok++;
          if (c.length) travel++;
          const a = d + start * MINUTE, b = a + ask.minutes * MINUTE;
          if (near.some((e) => teachersOf(e).includes(teacher) && e.place === ask.place && (Math.abs(e.endsAt - a) <= 30 * MINUTE || Math.abs(e.startsAt - b) <= 30 * MINUTE))) adjacent++;
        }
        if (ok) scored.push({ wd, start, score: (ok / dates.length) * 100 + (adjacent / dates.length) * 12 - (travel / dates.length) * 30 + (USUAL.has(start) ? 6 : 0) });
      }
    }
    scored.sort((a, b) => b.score - a.score || a.wd - b.wd || a.start - b.start);
    const pattern: { weekday: number; start: number }[] = [];
    for (const s of scored) {
      if (pattern.length >= ask.perWeek) break;
      // 每周两三次时尽量隔开一天
      const tight = pattern.some((p) => p.weekday === s.wd || (ask.perWeek <= 3 && wanted.length > ask.perWeek * 2 - 1 && Math.abs(p.weekday - s.wd) < 2));
      if (!tight) pattern.push({ weekday: s.wd, start: s.start });
    }
    for (const s of scored) if (pattern.length < ask.perWeek && !pattern.some((p) => p.weekday === s.wd)) pattern.push({ weekday: s.wd, start: s.start });
    if (!pattern.length) return null;
    const slots: EntryInput[] = [];
    const warnings: Conflict[] = [];
    const missed: number[] = [];
    for (const dates of weeks.values()) {
      for (const p of pattern) {
        const d = dates.find((x) => weekday(x) === p.weekday);
        if (d === undefined || d + p.start * MINUTE < now) continue;
        // 这周固定时间不行，就在同一天里找最近的空
        const tries = [p.start];
        for (let step = 30; step <= 600; step += 30) tries.push(p.start - step, p.start + step);
        const hit = tries.find((s) => {
          if (s < ask.window[0] || s + ask.minutes > ask.window[1]) return false;
          const c = test(d + s * MINUTE);
          return c && !c.some((x) => x.level === "stop" || x.reason === "block") && !slots.some((o) => overlaps(o, make(teacher, d + s * MINUTE)));
        });
        if (hit === undefined) { missed.push(d); continue; }
        slots.push(make(teacher, d + hit * MINUTE));
        warnings.push(...(test(d + hit * MINUTE) ?? []));
      }
    }
    return slots.length ? { teacher, slots: slots.sort((a, b) => a.startsAt - b.startsAt), missed, warnings, pattern: pattern.sort((a, b) => a.weekday - b.weekday) } : null;
  };

  for (const t of ask.teachers.slice(0, 6)) {
    const o = build(t, new Set());
    if (o) options.push(o);
  }
  options.sort((a, b) => a.missed.length - b.missed.length || a.warnings.length - b.warnings.length || ask.teachers.indexOf(a.teacher) - ask.teachers.indexOf(b.teacher));
  // 只有一位老师时，换掉已给出的时段，再给一两种不同的排法
  const banned = new Set<string>();
  while (options.length && options.length < limit && ask.teachers.length < limit) {
    const radius = ask.adjacentChoices ? 0 : 60;
    for (const o of options) for (const p of o.pattern) for (let d = -radius; d <= radius; d += 30) banned.add(`${p.weekday}|${p.start + d}`);
    const o = build(ask.teachers[0], banned);
    if (!o) break;
    options.push(o);
  }
  return options.slice(0, limit);
}

export interface Fix { kind: "sub" | "move"; entry: EntryInput; label: string }
/** 老师请假：每节课先找同科目、那个时间有空的老师代；没有就给原老师在两周内找最近的空档 */
export function coverFor(e: Entry, entries: Entry[], now: number, awayUntil: number, away = teachersOf(e)[0], off: (day: number) => boolean = () => false): Fix[] {
  const others = entries.filter((x) => x.id !== e.id);
  const subject = new Set(e.seats.flatMap((s) => s.types));
  const load = new Map<string, number>();
  for (const x of entries) if (x.seats.some((s) => s.types.some((t) => subject.has(t)))) for (const t of teachersOf(x)) if (!teachersOf(e).includes(t)) load.set(t, (load.get(t) ?? 0) + 1);
  const swap = (t: string): EntryInput => ({ ...e, seats: e.seats.map((s) => ({ ...s, teachers: s.teachers.map((x) => (x === away ? t : x)), calendar: "" })) });
  const free = (x: EntryInput) => !findConflicts(x, others).some((c) => c.level === "stop" || c.reason === "block");
  const fixes: Fix[] = [...load].sort((a, b) => b[1] - a[1]).map(([t]) => t).filter((t) => free(swap(t))).slice(0, 2).map((t) => ({ kind: "sub", entry: swap(t), label: t }));
  const length = e.endsAt - e.startsAt;
  const prefer = minuteOfDay(e.startsAt);
  search: for (let d = dayStart(Math.max(awayUntil, now)); d < dayStart(e.startsAt) + 15 * DAY; d += DAY) {
    if (off(d)) continue;
    for (let step = 0; step <= 600; step += 30) {
      for (const m of step ? [prefer - step, prefer + step] : [prefer]) {
        const start = d + m * MINUTE;
        if (m < 540 || m * MINUTE + length > 21 * 60 * MINUTE || start < Math.max(now, awayUntil)) continue;
        const moved = { ...e, startsAt: start, endsAt: start + length };
        if (free(moved)) { fixes.push({ kind: "move", entry: moved, label: "" }); break search; }
      }
    }
  }
  return fixes;
}

/** 某个时间段哪些老师能上：有课有会的排除，标了占用的排后面并注明 */
export function freeTeachers(people: Person[], entries: Entry[], from: number, to: number): { id: string; subjects: string[]; note: string }[] {
  const near = entries.filter((e) => !isCancelled(e) && e.startsAt < to && e.endsAt > from);
  return people.filter((p) => p.role === "teacher" && p.active).flatMap((p) => {
    const mine = near.filter((e) => e.seats.some((s) => !s.cancel && s.teachers.includes(p.id)));
    if (mine.some((e) => familyOf(e.kind) !== "block")) return [];
    return [{ id: p.id, subjects: p.subjects ?? [], note: mine.length ? `标了「${mine[0].title}」` : "" }];
  }).sort((a, b) => Number(!!a.note) - Number(!!b.note));
}
