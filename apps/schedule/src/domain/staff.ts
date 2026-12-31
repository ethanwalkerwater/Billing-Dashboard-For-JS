import { readCommand } from "./ai";
import { findConflicts } from "./conflict";
import type { Conflict } from "./conflict";
import { classify, makeSeats, methodFor, reseat, sameEntry } from "./feishu";
import { MAX_TIMES, datesOf, repeatFrom } from "./repeat";
import type { Repeat } from "./repeat";
import { coverFor, propose } from "./solver";
import { DAY, HOUR, MINUTE, WEEKDAYS, clock, dayLabel, dayStart, monthKey, span, weekday } from "./time";
import { KINDS, ONLINE, familyOf, isCancelled, studentsOf, teachersOf } from "./types";
import type { Change, ChangeRequest, Entry, EntryInput, Kind, Person, PlanItem, Seat } from "./types";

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

/** times：和整场时间不一样的人，记当天零点起的分钟数。改日期、整场挪动时不用跟着改 */
export interface EntryForm { kind: Kind; title: string; teachers: string[]; students: string[]; startsAt: number; endsAt: number; place: string; info: string; prices: Record<string, string>; cancels: Record<string, string>; times: Record<string, [number, number]> }

/** 每一类日程要填什么。网页和小程序的编辑页都照这张表来，不再所有类型一个样 */
export interface Rule {
  /** 名称那一栏叫什么；null 就不用填，名称是固定的 */
  title: string | null; hint: string; picks: "subject" | "name" | null;
  teacher: string; teachers: "one" | "many" | "maybe";
  students: "one" | "many" | "maybe" | "none";
  price: boolean;
  /** 每个人可以有自己的到离时间 */
  own: boolean;
  allDay: boolean; place: boolean; info: string | null;
  minutes: number;
}
const RULE: Rule = { title: "科目", hint: "选科目或输入", picks: "subject", teacher: "老师", teachers: "many", students: "many", price: true, own: false, allDay: false, place: true, info: null, minutes: 120 };
export const RULES: Record<Kind, Rule> = {
  one: { ...RULE, teachers: "one", students: "one" },
  group: RULE,
  drill: { ...RULE, title: "内容", hint: "刷题自习", picks: "name", teacher: "看管老师", teachers: "maybe", own: true },
  evening: { ...RULE, title: null, hint: "", picks: null, teacher: "值班老师", teachers: "maybe", own: true, minutes: 180 },
  exam: { ...RULE, title: "考试名称", hint: "模考", picks: "name", teacher: "监考老师", teachers: "maybe", allDay: true },
  team: { ...RULE, title: "名称", hint: "例会", picks: "name", students: "none", price: false, info: "会议内容", minutes: 60 },
  duo: { ...RULE, title: "名称", hint: "一对一会议", picks: "name", students: "none", price: false, info: "谈什么", minutes: 30 },
  parent: { ...RULE, title: null, hint: "", picks: null, students: "one", price: false, info: "谈什么", minutes: 60 },
  consult: { ...RULE, title: "事由", hint: "申请咨询", picks: "name", students: "maybe", price: false, info: "来访的人和要谈的事", minutes: 60 },
  block: { ...RULE, title: "原因", hint: "空出", picks: "name", teachers: "maybe", students: "maybe", price: false, allDay: true, place: false },
};
const LONG = 10 * 3600_000;
export const isAllDay = (e: Pick<Entry, "startsAt" | "endsAt">) => e.endsAt - e.startsAt >= LONG;
/** 早期的晚托行把师生写在同一行，计费按老算法，保持原样，不拆开改 */
const mixed = (e: Entry) => e.seats.some((s) => s.teachers.length && s.students.length);
/** 一晚的晚托在飞书里是好几行：学生各到各的，老师各值各的班。打开哪一行都是打开整晚 */
export const sessionOf = (e: Entry, all: Entry[]): Entry[] => (e.kind !== "evening" || mixed(e) ? [e] : [e, ...all.filter((x) => x.id !== e.id && x.kind === "evening" && !mixed(x) && x.place === e.place && dayStart(x.startsAt) === dayStart(e.startsAt))]);

/** 算不算一节课：老师值班不算，晚托先用 foldNights 合成一条再数 */
export const isClass = (e: Entry) => familyOf(e.kind) === "lesson" && !isCancelled(e) && (e.kind !== "evening" || studentsOf(e).length > 0);
/** 周、月视图里一晚的晚托学生合成一条，看人数；老师值班还是各在各的行 */
export function foldNights<T extends Entry>(all: T[]): T[] {
  const nights = new Map<string, T[]>(), rest = all.filter((e) => {
    if (e.kind !== "evening" || teachersOf(e).length || isCancelled(e)) return true;
    const k = `${dayStart(e.startsAt)}|${e.place}`; nights.set(k, [...(nights.get(k) ?? []), e]); return false;
  });
  return [...rest, ...[...nights.values()].map((l) => (l.length < 2 ? l[0] : { ...l[0], startsAt: Math.min(...l.map((e) => e.startsAt)), endsAt: Math.max(...l.map((e) => e.endsAt)), seats: l.flatMap((e) => e.seats) }))].sort((a, b) => a.startsAt - b.startsAt || a.id.localeCompare(b.id));
}

/** 表单 → 日程。改人时沿用原来的飞书行，没动过的单价、方式原样保留。网页和小程序的编辑页共用 */
export function buildEntry(f: EntryForm, was: Entry | undefined, people: Person[]): EntryInput {
  const { teachers, students, startsAt, endsAt, place, info } = f;
  const paid = (s: Seat): Seat => { const k = keyOf(s)[0]; return { ...s, price: f.prices[k] ?? s.price, cancel: f.cancels[k] ?? s.cancel }; };
  // 人没变就一行都不重排，只写真的改了的栏：有的行一行写着好几位学生，不能顺手拆开
  if (was?.kind === f.kind && teachersOf(was).sort().join() === [...teachers].sort().join() && studentsOf(was).sort().join() === [...students].sort().join()) {
    const old = formOf(was), types = f.title.split(/[、,，]/).map((x) => x.trim()).filter(Boolean), named = f.title.trim() !== old.title && types.length > 0;
    return { kind: was.kind, title: named ? types.join("、") : was.title, startsAt, endsAt, place, seats: was.seats.map((s) => paid({ ...s, ...(named ? { types } : {}), ...(info !== old.info ? { info } : {}) })) };
  }
  const kind: Kind = f.kind === "team" || f.kind === "duo" ? (teachers.length === 2 ? "duo" : "team") : f.kind, label = KINDS[kind].label;
  const typed = f.title.split(/[、,，]/).map((x) => x.trim()).filter(Boolean);
  let types = RULES[kind].title === null ? (was?.kind === kind && typed.length ? typed : [label]) : typed.length ? typed : [RULES[kind].picks === "name" ? RULES[kind].hint : label];
  const method = was?.kind === f.kind ? was.seats[0]?.method ?? "" : methodFor(kind, students.length);
  // 飞书靠「课程类型」认类别：名称里认不出来的，前面补上类别名，不然同步回来会变成别的类型
  const reads = (t: string[]) => { const k = classify({ types: t, method, students }); return k === "team" && kind === "duo" ? "duo" : k; };
  const same = was?.kind === f.kind && was.seats[0]?.types.join() === types.join();
  if (!same && reads(types) !== kind) { const tag = kind === "block" ? "空出" : label; if (reads([tag, ...types]) === kind) types = [tag, ...types]; }
  const fresh = makeSeats(kind, { teachers, students, types, method, info, calendarOf: (t) => people.find((p) => p.id === t)?.openId ?? "" });
  const seats = (was ? reseat(was.seats, fresh, familyOf(kind) === "lesson" && students.length > 0) : fresh).map(paid);
  return { kind: same ? kind : reads(types), title: types.join("、"), startsAt, endsAt, place, seats };
}
/** 单价和取消记在谁名下：有学生记学生，只有老师的行（值班、会议）记老师 */
const keyOf = (s: Seat) => (s.students.length ? s.students : s.teachers.length ? s.teachers : [""]);
const minutes = (e: Pick<Entry, "startsAt" | "endsAt">): [number, number] => { const d = dayStart(e.startsAt); return [(e.startsAt - d) / 60000, (e.endsAt - d) / 60000]; };
export function formOf(e: Entry, session: Entry[] = [e]): EntryForm {
  // 整场时间取人最多的那一段，其余的人单独记
  const main = [...session].sort((a, b) => studentsOf(b).length - studentsOf(a).length || a.startsAt - b.startsAt)[0], seats = session.flatMap((x) => x.seats);
  return {
    kind: e.kind, title: e.seats[0]?.types.join("、") || e.title, teachers: teachersOf({ seats }), students: studentsOf({ seats }), startsAt: main.startsAt, endsAt: main.endsAt, place: e.place, info: e.seats[0]?.info ?? "",
    prices: Object.fromEntries(seats.flatMap((s) => keyOf(s).map((x) => [x, s.price]))),
    cancels: Object.fromEntries(seats.flatMap((s) => keyOf(s).map((x) => [x, s.cancel]))),
    times: Object.fromEntries(session.filter((x) => x.startsAt !== main.startsAt || x.endsAt !== main.endsAt).flatMap((x) => x.seats.flatMap(keyOf).map((k) => [k, minutes(x)]))),
  };
}
export const blankForm = (kind: Kind, startsAt: number, seed: Partial<EntryForm> = {}): EntryForm => ({ kind, title: "", teachers: [], students: [], startsAt, endsAt: startsAt + RULES[kind].minutes * 60000, place: "文定", info: "", prices: {}, cancels: {}, times: {}, ...seed });
export const timeOf = (f: Pick<EntryForm, "startsAt" | "endsAt" | "times">, id: string): [number, number] => f.times[id] ?? minutes(f);

/** 一张表单对应飞书里几件事：同一段时间到的学生一件，值班老师一人一件 */
function partsOf(f: EntryForm): EntryForm[] {
  if (!RULES[f.kind].own) return [f];
  const day = dayStart(f.startsAt), cut = (teachers: string[], students: string[], [a, b]: [number, number]): EntryForm => ({ ...f, teachers, students, startsAt: day + a * 60000, endsAt: day + b * 60000 });
  const by = new Map<string, string[]>();
  for (const s of f.students) { const k = timeOf(f, s).join(); by.set(k, [...(by.get(k) ?? []), s]); }
  const kids = [...by.values()].map((ids) => cut(f.kind === "evening" ? [] : f.teachers, ids, timeOf(f, ids[0])));
  if (f.kind === "evening") return [...kids, ...f.teachers.map((t) => cut([t], [], timeOf(f, t)))];
  return kids.length ? kids : [f];
}
/** 表单 → 要做的改动。was 是打开时的那几件事：人还在的沿用原来的编号，没动的不写 */
export function changesOf(f: EntryForm, was: Entry[], people: Person[]): Change[] {
  if (was.length === 1 && mixed(was[0]) && f.kind === "evening") { const [e] = was, entry = buildEntry(f, e, people); return sameEntry(e, entry) ? [] : [{ op: "update", id: e.id, rev: e.rev, entry: { ...entry, id: e.id } }]; }
  const left = [...was], old = new Map(was.flatMap((e) => e.seats).map((s) => [keyOf(s)[0], s]));
  const out = partsOf(f).map((p): Change | null => {
    const ids = new Set([...p.students, ...p.teachers]), shared = (e: Entry) => (studentsOf(e).length > 0) === (p.students.length > 0) ? e.seats.flatMap(keyOf).filter((x) => ids.has(x)).length : 0;
    const best = was.length === 1 && !RULES[f.kind].own ? left[0] : [...left].sort((a, b) => shared(b) - shared(a))[0], e = best && (shared(best) || was.length === 1) ? best : undefined;
    if (e) left.splice(left.indexOf(e), 1);
    const next = buildEntry(p, e, people);
    // 从别的时段挪过来的人，优惠和时差跟着走；飞书行换新的
    const entry = { ...next, seats: next.seats.map((s) => { const o = s.rid ? undefined : old.get(keyOf(s)[0]); return o ? { ...s, promo: o.promo, tz: o.tz, method: o.method || s.method } : s; }) };
    return !e ? { op: "create", entry } : sameEntry(e, entry) ? null : { op: "update", id: e.id, rev: e.rev, entry: { ...entry, id: e.id, seriesId: e.seriesId } };
  });
  return [...out.filter((c) => c !== null), ...left.map((e): Change => ({ op: "remove", id: e.id, rev: e.rev }))];
}
/** 再加一位值班老师，默认补上还没人看的那段；都有人了就是整场 */
export function gapFor(f: EntryForm): [number, number] {
  const [a, b] = minutes(f), busy = f.teachers.map((t) => timeOf(f, t)).sort((x, y) => x[0] - y[0]);
  let at = a;
  for (const [x, y] of busy) { if (x > at) return [at, x]; at = Math.max(at, y); }
  return at < b ? [at, b] : [a, b];
}
export function missingIn(f: EntryForm): string {
  const r = RULES[f.kind], bad = [...f.teachers, ...f.students].some((x) => f.times[x] && f.times[x][1] <= f.times[x][0]);
  if (f.endsAt <= f.startsAt || bad) return "结束要晚于开始";
  const none: string[] = [];
  if (f.kind === "duo" && f.teachers.length !== 2) return "要选两位老师";
  if (r.teachers !== "maybe" && !f.teachers.length) none.push("老师");
  if (r.picks === "subject" && !f.title.trim()) none.push("科目");
  if ((r.students === "many" || r.students === "one") && f.kind !== "evening" && !f.students.length) none.push("学生");
  if (none.length) return `还没选${none.join("、")}`;
  return f.teachers.length || f.students.length ? "" : f.kind === "evening" ? "还没选学生或值班老师" : "还没选人";
}
/** 单价没填的补上：学生看他上次同一科，值班看最近一次值班 */
export function priced(f: EntryForm, all: Entry[]): EntryForm {
  if (!RULES[f.kind].price) return f;
  const duty = f.kind === "evening" ? all.filter((e) => e.kind === "evening" && e.startsAt < f.startsAt).sort((a, b) => b.startsAt - a.startsAt).flatMap((e) => e.seats).find((s) => !s.students.length && s.price)?.price ?? "" : "";
  return { ...f, prices: Object.fromEntries([...f.students.map((s) => [s, f.prices[s] ?? (f.kind === "evening" ? "" : lastPrice(all, s, f.title, f.startsAt))]), ...(f.kind === "evening" ? f.teachers.map((t) => [t, f.prices[t] ?? duty]) : [])]) };
}
/** 换类型时留下能用的：人、时间、地点；一对一只留第一个人 */
export function switchKind(f: EntryForm, kind: Kind): EntryForm {
  const r = RULES[kind], was = RULES[f.kind], len = (f.endsAt - f.startsAt) / 60000;
  // 晚托从放学后开始，别的课原来几点还是几点
  if (kind === "evening" && len === was.minutes) f = { ...f, startsAt: dayStart(f.startsAt) + 17 * HOUR, endsAt: dayStart(f.startsAt) + 17 * HOUR + len * MINUTE };
  return { ...f, kind, title: r.picks === was.picks && r.picks === "subject" ? f.title : "", teachers: r.teachers === "one" ? f.teachers.slice(0, 1) : f.teachers, students: r.students === "none" ? [] : r.students === "one" ? f.students.slice(0, 1) : f.students, endsAt: len === was.minutes ? f.startsAt + r.minutes * 60000 : f.endsAt, times: {} };
}
/** 某位老师最近几周开着的班：新建班课时把名单和单价一起带过来 */
export function classesOf(all: Entry[], teachers: string[], now: number): Entry[] {
  const seen = new Map<string, Entry>();
  for (const e of all.filter((x) => x.kind === "group" && x.startsAt < now + 14 * DAY && studentsOf(x).length > 1 && (!teachers.length || teachersOf(x).some((t) => teachers.includes(t)))).sort((a, b) => a.startsAt - b.startsAt)) seen.set(`${e.title}|${teachersOf(e).join()}|${[...studentsOf(e)].sort().join()}`, e);
  return [...seen.values()].reverse().slice(0, 6);
}
/** 名称常用什么，点一下就填 */
export const NAMES: Partial<Record<Kind, string[]>> = { drill: ["刷题自习", "作业", "自习刷题（雅思）"], exam: ["模考", "入学测试", "雅思考试", "A-Level考试"], team: ["例会", "教研会议", "培训", "申导会"], duo: ["一对一会议", "对接会"], consult: ["申请咨询", "到访咨询", "学生规划"], block: ["空出", "请假", "休息", "前台"] };

/** 重复：第一次用原来的，后面的都是新行 */
export const onDay = (c: Change, day: number, first: number): Change => (c.op !== "create" || day === first ? c : { op: "create", entry: { ...c.entry, startsAt: c.entry.startsAt + day - first, endsAt: c.entry.endsAt + day - first, seats: c.entry.seats.map((s) => ({ ...s, rid: null })) } });
/** 后面几周里一模一样的那几次：同类同名、同样的人、同一个周几的同一时间。飞书里来的课没有系列编号，只能照样子认 */
export function followersOf(e: Entry, all: Entry[]): Entry[] {
  const key = (x: Entry) => [x.kind, x.title, weekday(x.startsAt), ...minutes(x), x.place, teachersOf(x).sort(), studentsOf(x).sort()].join("|"), k = key(e);
  return e.kind === "evening" ? [] : all.filter((x) => x.startsAt > e.startsAt && !isCancelled(x) && key(x) === k).sort((a, b) => a.startsAt - b.startsAt).slice(0, 30);
}
/** 同一门课每周还在别的日子上：「每周二、四」建的，改周四时问一句周二 */
export function twinsOf(e: Entry, all: Entry[]): Entry[] {
  const key = (x: Entry) => [x.kind, x.title, ...minutes(x), x.place, teachersOf(x).sort(), studentsOf(x).sort()].join("|"), k = key(e);
  return e.kind === "evening" ? [] : all.filter((x) => x.startsAt > e.startsAt && weekday(x.startsAt) !== weekday(e.startsAt) && !isCancelled(x) && key(x) === k).sort((a, b) => a.startsAt - b.startsAt).slice(0, 30);
}
/**
 * 这节课往后的整个系列，和最像它的重复规则：每天、每周哪几天、隔周、每月。
 * 飞书没有系列编号，按「同样的课、同样的人、同样几点」认；规则对不上的日子记成去掉的。
 */
export function seriesOf(e: Entry, all: Entry[]): { list: Entry[]; rule: Repeat } {
  const day = dayStart(e.startsAt), list = [...followersOf(e, all), ...twinsOf(e, all)].sort((a, b) => a.startsAt - b.startsAt).slice(0, MAX_TIMES - 1), at = new Set([day, ...list.map((x) => dayStart(x.startsAt))]);
  if (!list.length) return { list, rule: { ...repeatFrom(day, "week"), every: "none" } };
  const until = Math.max(...at), days = [...new Set([...at].map(weekday))].sort(), week: Repeat = { ...repeatFrom(day, "week"), days, until }, month: Repeat = { ...repeatFrom(day, "month"), until };
  const fits = [...(days.length > 4 ? [{ ...week, every: "day" as const }] : []), week, month, { ...month, by: "nth" as const }, { ...week, gap: 2 }].map((r) => { const d = datesOf(r, day); return { r, d, skip: d.filter((x) => !at.has(x)) }; }).filter((x) => [...at].every((d) => x.d.includes(d)));
  const best = fits.reduce((a, b) => (b.skip.length < a.skip.length ? b : a));
  return { list, rule: { ...best.r, skip: best.skip } };
}
/** 以后月份的草稿里还有几节同样的课 */
export const draftsLike = (e: Entry, soft: Entry[]): string => { const by = new Map<number, number>(); for (const x of [...followersOf(e, soft), ...twinsOf(e, soft)]) { const m = Number(monthKey(x.startsAt).slice(5)); by.set(m, (by.get(m) ?? 0) + 1); } return [...by].map(([m, n]) => `${m} 月草稿里 ${n} 次`).join("，"); };
/** 把这次的改法照搬到后面一次：时间挪同样多，取消只算这一次的 */
export const followChange = (f: EntryForm, e: Entry, x: Entry, people: Person[]): Change[] => changesOf({ ...f, startsAt: x.startsAt + f.startsAt - e.startsAt, endsAt: x.endsAt + f.endsAt - e.endsAt, cancels: formOf(x).cancels }, [x], people);
/**
 * 改重复方式：日历上勾着哪些天，存完就有哪些天。已有的照这次的改，多出来的新建，没勾的删；
 * 点开的这节自己也没勾时，挪到第一个新的日子，不留在原处。
 */
export function redoChanges(f: EntryForm, e: Entry, was: Entry[], later: Entry[], dates: number[], people: Person[]): { changes: Change[]; add: number[]; cut: number } {
  const day = dayStart(f.startsAt), has = new Set([day, ...later.map((x) => dayStart(x.startsAt))]), gone = later.filter((x) => dayStart(x.startsAt) === day || !dates.includes(dayStart(x.startsAt))), by = day - dayStart(e.startsAt), same = { ...f, startsAt: f.startsAt - by, endsAt: f.endsAt - by };
  let add = dates.filter((d) => !has.has(d)), here = changesOf(f, was, people), cut = gone.length;
  if (!dates.includes(day)) {
    const to = add[0];
    if (to === undefined) { here = was.map((x) => ({ op: "remove", id: x.id, rev: x.rev })); cut++; }
    else { here = changesOf({ ...f, startsAt: f.startsAt + to - day, endsAt: f.endsAt + to - day }, was, people); add = add.slice(1); }
  }
  return { add, cut, changes: [...here, ...later.flatMap((x): Change[] => (gone.includes(x) ? [{ op: "remove", id: x.id, rev: x.rev }] : followChange(same, e, x, people))), ...add.flatMap((d) => changesOf({ ...f, cancels: {} }, [], people).map((c) => onDay(c, d, day)))] };
}
/** 晚托有学生、没老师的那几段 */
export function uncovered(f: EntryForm): [number, number][] {
  if (f.kind !== "evening" || !f.students.length) return [];
  const kids = f.students.map((s) => timeOf(f, s)), a = Math.min(...kids.map((x) => x[0])), b = Math.max(...kids.map((x) => x[1]));
  const out: [number, number][] = []; let at = a;
  for (const [x, y] of f.teachers.filter((t) => !f.cancels[t]).map((t) => timeOf(f, t)).sort((x, y) => x[0] - y[0])) { if (x > at) out.push([at, Math.min(x, b)]); at = Math.max(at, y); }
  if (at < b) out.push([at, b]);
  return out;
}

/** 当天还有哪几个开始时间不撞，离原来最近的排前面。撞课时直接给出来，不用自己一个个试 */
export function freeStarts(e: EntryInput, all: Entry[], now: number, skip: ReadonlySet<string> = new Set(), max = 4): number[] {
  const len = e.endsAt - e.startsAt, day = dayStart(e.startsAt), out: number[] = [];
  for (let m = 9 * 60; m * MINUTE + len <= 21.5 * HOUR; m += 30) { const startsAt = day + m * MINUTE; if (startsAt > now && !findConflicts({ ...e, startsAt, endsAt: startsAt + len }, all, skip).length) out.push(startsAt); }
  return out.sort((a, b) => Math.abs(a - e.startsAt) - Math.abs(b - e.startsAt)).slice(0, max).sort((a, b) => a - b);
}
export interface MeetSlot { startsAt: number; /** 这个时间来不了的人 */ missing: string[] }
/** 约会议：往后几天每天挑一个来的人最多的时间，差不多时挑离想要的钟点近的；都能来的排前面 */
export function meetSlots(e: EntryInput, all: Entry[], now: number, days = 7, max = 6): MeetSlot[] {
  const len = e.endsAt - e.startsAt, first = Math.max(dayStart(e.startsAt), dayStart(now)), want = e.startsAt - dayStart(e.startsAt), near = all.filter((x) => x.startsAt < first + (days + 1) * DAY && x.endsAt > first), out: MeetSlot[] = [];
  for (let d = first; d < first + days * DAY; d += DAY) {
    let best: MeetSlot | null = null;
    const on = near.filter((x) => x.startsAt < d + DAY && x.endsAt > d), far = (t: number) => Math.abs(t - d - want) + (t - d + len > 19 * HOUR ? 6 * HOUR : 0); // 晚上开会是没办法时才选
    for (let m = 9.5 * HOUR; m + len <= 21 * HOUR; m += HOUR / 2) {
      const startsAt = d + m; if (startsAt <= now) continue;
      const missing = [...new Set(findConflicts({ ...e, startsAt, endsAt: startsAt + len }, on).filter((c) => c.reason !== "travel").map((c) => c.who))];
      if (!best || missing.length < best.missing.length || (missing.length === best.missing.length && far(startsAt) < far(best.startsAt))) best = { startsAt, missing };
    }
    if (best) out.push(best);
  }
  return out.sort((a, b) => a.missing.length - b.missing.length || a.startsAt - b.startsAt).slice(0, max);
}
/** 改一个人的到离时间：只动开始时结束不跟着跑，除非开始已经晚过结束 */
export function moveOwn([a, b]: [number, number], k: 0 | 1, v: number): [number, number] {
  return k === 1 ? [a, v] : [v, v < b ? b : Math.min(v + 60, 24 * 60 - 15)];
}

/** 以后月份的学生课先进草稿，家长确认了才进课表 */
export const draftable = (kind: Kind) => kind === "one" || kind === "group";

export const withCalendar = (e: EntryInput, people: Person[]): EntryInput => ({ ...e, seats: e.seats.map((s) => ({ ...s, calendar: s.calendar || (people.find((p) => p.role === "teacher" && p.id === s.teachers[0])?.openId ?? "") })) });
/** 一位家长想换时间，会连带改到几位同学 */
export const alongWith = (e: Entry, r: Pick<ChangeRequest, "kind" | "role" | "personId">): number => (r.kind !== "move" || r.role !== "student" ? 0 : new Set(e.seats.filter((s) => !s.cancel).flatMap((s) => s.students).filter((x) => x !== r.personId)).size);
export interface Way { kind: "skip" | "sub" | "move" | "cancel"; title: string; detail: string; entry: EntryInput }
/** 老师来不了的那一节怎么办：多人会议照开、同科老师代课、挪时间、取消。AI 和「待处理」共用 */
export function leaveWays(e: Entry, teacher: string, all: Entry[], now: number, until: number, people: Person[], /** 老师哪几天也不在，不往那天挪 */ off?: (day: number) => boolean): Way[] {
  if (familyOf(e.kind) === "meeting" && teachersOf(e).length > 1) return [{ kind: "skip", title: "会照开，不参加", detail: "", entry: { ...e, seats: e.seats.filter((s) => s.teachers.join() !== teacher).map((s) => ({ ...s, teachers: s.teachers.filter((t) => t !== teacher) })) } }];
  return [...coverFor(e, all, now, until, teacher, off).map((f): Way => ({ kind: f.kind, title: f.kind === "sub" ? `${f.label}代课` : `挪到${dayLabel(f.entry.startsAt)} ${WEEKDAYS[weekday(f.entry.startsAt)]} ${clock(f.entry.startsAt)}`, detail: f.kind === "sub" ? "时间不变" : "老师不变", entry: withCalendar(f.entry, people) })),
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
export function moveSlots(e: Entry, all: Entry[], now: number, note: string, picked: number[] = []) {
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
  const side: [number, number] | null = later ? [begin, 1290] : earlier ? [540, end] : null, wanted = want.weekdays.length || want.window ? search(want.weekdays, want.window ?? side ?? [540, 1290]) : side ? search([], side) : [];
  // 说了周几或上午下午：先把头一天能用的几个时间都给出来，不要五个都是同一个钟点
  const near: { startsAt: number; endsAt: number }[] = [], len = e.endsAt - e.startsAt;
  if (want.weekdays.length || want.window) for (let d = dayStart(now) + DAY; d < dayStart(now) + 21 * DAY && near.length < 5; d += DAY) {
    if (want.weekdays.length && !want.weekdays.includes(weekday(d))) continue;
    const [a, b] = want.window ?? (d === dayStart(e.startsAt) ? side : null) ?? [540, 1290], hit: typeof near = [];
    for (let m = a; m * 60000 + len <= b * 60000 && hit.length < (near.length ? 2 : 3); m += Math.max(60, len / 60000)) { const x = { startsAt: d + m * 60000, endsAt: d + m * 60000 + len }; if (x.startsAt !== e.startsAt && !findConflicts({ ...e, ...x }, rest).some((c) => c.level === "stop")) hit.push(x); }
    near.push(...hit);
  }
  // 没说想要什么时候：平日只给放学后的，周末白天也行；本来就在平日白天上的不受这个限制
  const usual = weekday(e.startsAt) < 5 && begin < 960 ? 540 : 960, any = () => [...search([5, 6], [540, 1290]), ...search([0, 1, 2, 3, 4], [usual, 1290])];
  const found = [...same, ...(wanted.length ? wanted : any()).map((o) => ({ ...o, slots: o.slots.filter((x) => dayStart(x.startsAt) !== dayStart(e.startsAt) || !(later ? x.startsAt < e.startsAt : earlier && x.startsAt > e.startsAt)) }))];
  // 对方自己挑过的先列，中间被人占了的不列
  const own = picked.filter((t) => t > now && !findConflicts({ ...e, startsAt: t, endsAt: t + e.endsAt - e.startsAt }, rest).some((c) => c.level === "stop")).map((startsAt) => ({ startsAt, endsAt: startsAt + e.endsAt - e.startsAt }));
  if (near.length) return own.concat(near.filter((x) => !own.some((o) => o.startsAt === x.startsAt))).slice(0, 6);
  const seen = new Set<number>(own.map((x) => dayStart(x.startsAt)));
  return own.concat(found.flatMap((o) => o.slots).filter((x) => { const d = dayStart(x.startsAt); return !seen.has(d) && !!seen.add(d); }).sort((a, b) => a.startsAt - b.startsAt).slice(0, 5).map(({ startsAt, endsAt }) => ({ startsAt, endsAt }))).slice(0, 6);
}

/** 草稿里的一节还缺什么；自习、晚托、考试可以没有老师，和新建面板一个标准 */
export const itemGap = (x: Pick<PlanItem, "kind" | "title" | "teachers">): string => (!x.title ? "还没选科目" : !x.teachers.length && RULES[x.kind].teachers !== "maybe" ? `${x.title}还没选老师` : "");

/** 名单里写了这位老师教什么，而这节课的科目不在里面 */
export function unusual(e: EntryInput, teacher: string, people: Person[]): string {
  const his = people.find((p) => p.id === teacher)?.subjects ?? [], want = familyOf(e.kind) === "lesson" && e.kind !== "evening" ? e.seats.flatMap((s) => s.types) : [];
  return his.length && want.length && !want.some((t) => his.some((h) => t.includes(h) || h.includes(t))) ? `${teacher} 平时教${his.slice(0, 2).join("、")}，不教${want[0]}` : "";
}

/** 一个校区一晚的晚托：每段时间几个学生、哪段没有老师值班 */
export function nightOf(kids: Entry[], duty: Entry[]): { counts: { from: number; to: number; n: number }[]; gaps: [number, number][]; total: number } {
  const here = kids.filter((e) => !isCancelled(e)), size = (e: Entry) => e.seats.filter((s) => !s.cancel).flatMap((s) => s.students).length, cuts = [...new Set(here.flatMap((e) => [e.startsAt, e.endsAt]))].sort((a, b) => a - b);
  const counts = cuts.slice(0, -1).map((from, i) => ({ from, to: cuts[i + 1], n: here.filter((e) => e.startsAt <= from && e.endsAt > from).reduce((n, e) => n + size(e), 0) })).filter((c) => c.n > 0);
  const gaps: [number, number][] = [];
  for (const c of counts) { let at = c.from; for (const t of [...duty].sort((a, b) => a.startsAt - b.startsAt)) { if (t.endsAt <= at || t.startsAt >= c.to) continue; if (t.startsAt > at) gaps.push([at, t.startsAt]); at = Math.max(at, t.endsAt); } if (at < c.to) gaps.push([at, c.to]); }
  // 相邻的接成一段
  return { counts, total: here.reduce((n, e) => n + size(e), 0), gaps: gaps.reduce<[number, number][]>((l, g) => { const p = l.at(-1); if (p && p[1] === g[0]) p[1] = g[1]; else l.push([...g]); return l; }, []) };
}

/** 一个人这段时间上多少：取消的、占用的不算；值班算小时不算节 */
export function tallyOf(list: Entry[]): { lessons: number; hours: number; meets: number; by: [string, number][] } {
  const live = list.filter((e) => !isCancelled(e) && familyOf(e.kind) !== "block"), taught = live.filter((e) => familyOf(e.kind) === "lesson"), by = new Map<string, number>();
  for (const e of taught.filter(isClass)) by.set(e.title, (by.get(e.title) ?? 0) + 1);
  return { lessons: taught.filter(isClass).length, hours: Math.round(taught.reduce((n, e) => n + (e.endsAt - e.startsAt) / HOUR, 0) * 10) / 10, meets: live.length - taught.length, by: [...by].sort((a, b) => b[1] - a[1]) };
}

/** 复制给本人看的课表。给家长的不写别的学生，也不写钱 */
export function sheetText(p: Person, list: Entry[], name: (id: string) => string, /** 里面有还没定的草稿 */ soft = false): string {
  const mine = (e: Entry) => e.seats.filter((s) => (p.role === "teacher" ? s.teachers : s.students).includes(p.id)), family = p.role === "student";
  const rows = list.filter((e) => familyOf(e.kind) !== "block" && !(family && familyOf(e.kind) === "meeting" && e.kind !== "parent") && mine(e).some((s) => !s.cancel)).sort((a, b) => a.startsAt - b.startsAt);
  if (!rows.length) return `${short(p.name)}这段时间没有课`;
  const days = [...new Set(rows.map((e) => dayStart(e.startsAt)))], n = rows.filter((e) => familyOf(e.kind) === "lesson").length;
  return [`${short(p.name)}的课表，${dayLabel(rows[0].startsAt)}${days.length > 1 ? `到${dayLabel(rows[rows.length - 1].startsAt)}` : ""}，共 ${n} 节课${soft ? "（还没定，以确认后的为准）" : ""}`, ...days.flatMap((d) => ["", `${dayLabel(d)} ${WEEKDAYS[weekday(d)]}`, ...rows.filter((e) => dayStart(e.startsAt) === d).map((e) => [`${span(e.startsAt, e.endsAt)} ${e.title}`, family ? teachersOf(e).join("、") : studentsOf(e).map((id) => short(name(id))).join("、"), e.place && (e.place === ONLINE ? "网课" : `${e.place}校区`)].filter(Boolean).join("，"))])].join("\n");
}
