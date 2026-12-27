import { DAY, MINUTE, WEEKDAYS, addMonths, clock, dayLabel, dayStart, fromMinutes, minuteOfDay, monthKey, span, weekday } from "../domain/time";
import { findConflicts } from "../domain/conflict";
import type { Conflict } from "../domain/conflict";
import { mask, promptFor, readCommand, readModel } from "../domain/ai";
import type { Intent } from "../domain/ai";
import { cancellationTier } from "../../../course-feedback-tracker/src/cancellation/rules";
import { patternsOf } from "../domain/plan";
import { lastPrice, leaveWays, unusual, withCalendar } from "../domain/staff";
import { freeTeachers, propose } from "../domain/solver";
import type { Ask } from "../domain/solver";
import { familyOf, isCancelled, studentsOf, teachersOf } from "../domain/types";
import type { Change, Entry, Person } from "../domain/types";

export interface ProposalOption { title: string; detail: string; changes: Change[]; warnings: Conflict[] }
export interface Proposal {
  /** 复述一遍听懂了什么，教务先核对这句 */
  heard: string;
  /** 每一组选一个方案；请假时一节课一组 */
  groups: { title: string; options: ProposalOption[] }[];
  /** 起草下月课表：交给草稿页去做 */
  draft?: { students: string[]; month: string };
  /** 排的是以后月份的课：放进学生那个月的草稿，家长确认了才进课表 */
  plan?: { students: string[]; month: string };
  /** 某个时段有空的老师；mild = 有占用或要换校区 */
  who?: { from: number; to: number; list: { id: string; subjects: string[]; note: string }[] };
  free?: { teacher: string; days: { day: number; spans: [number, number][] }[] };
  /** 缺信息时要问的一句 */
  ask?: string;
  /** 问的时候给几个能直接点的回答，say 是补全后的整句 */
  choices?: { label: string; say: string }[];
  /** 用了大模型还是直接读懂 */
  by: "rules" | "model";
}

interface Ctx { people: Person[]; now: number; load: (from: number, to: number) => Promise<Entry[]>; /** 还没发布的草稿，排课时也要躲开 */ drafts?: (from: number, to: number) => Promise<Entry[]>; llm?: (prompt: string) => Promise<string> }

/** 一句话 → 可核对的改动清单。只提议，从不直接改课表 */
export async function assist(text: string, ctx: Ctx, before = ""): Promise<Proposal> {
  const { now, people } = ctx;
  const recent = await ctx.load(now - 45 * DAY, now + 45 * DAY);
  const subjects = [...new Set(recent.filter((e) => familyOf(e.kind) === "lesson").flatMap((e) => e.seats.flatMap((s) => s.types)))];
  let intent = readCommand(text, people, now, subjects);
  // 接着上一句说：没提是谁，就还是上一句那个人；没提哪天，就还是那天
  if (before && !intent.students.length && !intent.teachers.length && !strangerIn(text, people)) {
    const was = readCommand(before, people, now, subjects), who = [...was.students, ...was.teachers].map((id) => people.find((p) => p.id === id)!.name);
    if (who.length) {
      const next = readCommand(`${who.join("、")}${text}`, people, now, subjects);
      if (was.type === "arrange" && !/请假|取消|有空/.test(text)) intent = { ...was, ...(next.weekdays.length ? { weekdays: next.weekdays, perWeek: next.perWeek } : {}), ...(next.toStart !== null ? { toStart: next.toStart } : next.window ? { window: next.window, toStart: null } : {}), ...(next.minutes ? { minutes: next.minutes } : {}), ...(next.subject || next.maybe.length ? { subject: next.subject, maybe: next.maybe, said: next.said } : {}), ...(next.times ? { times: next.times } : {}), ...(next.type === "move" ? (next.toDay !== null ? { from: next.toDay, to: next.toDay + DAY } : {}) : next.from !== null ? { from: next.from, to: next.to } : {}) };
      else if (next.type !== "unknown") intent = { ...next, ...(next.from === null ? { from: was.from, to: was.to } : {}) };
    }
  }
  const lost = intent.students.length || intent.teachers.length ? "" : strangerIn(text, people);
  if (lost) { const near = people.filter((p) => p.active && [...lost].filter((c) => p.name.includes(c)).length >= Math.max(1, lost.length - 1)).slice(0, 3).map((p) => p.name); return { groups: [], by: "rules", heard: "", ask: `没找到「${lost}」${near.length ? `，是不是${near.join("、")}？` : "，请核对名字。"}`, ...(near.length ? { choices: near.map((n) => ({ label: near.length === 1 ? `是，${n}` : n, say: text.replace(lost, n) })) } : {}) }; }
  let by: Proposal["by"] = "rules";
  if (intent.type === "unknown" && ctx.llm) {
    const { masked, names } = mask(text, people);
    intent = readModel(await ctx.llm(promptFor(masked, now, subjects)), names, subjects, now);
    by = "model";
  }
  const name = (id: string) => people.find((p) => p.id === id)?.name ?? id;
  const base = { groups: [], by };
  switch (intent.type) {
    case "arrange": return { ...(await arrange(intent, ctx, recent, name, before && !text.includes(intent.said) ? `${before}，${text}` : text)), by };
    case "leave": return { ...(await leave(intent, ctx, name)), by };
    case "move": return { ...(await move(intent, ctx, name)), by };
    case "cancel": return { ...(await cancel(intent, ctx, name, /病|发烧|不舒服/.test(text))), by };
    case "who": return { ...(await whoIsFree(intent, ctx)), by };
    case "free": return { ...(await free(intent, ctx, name)), by };
    case "plan": {
      const month = intent.from ? monthKey(intent.from) : addMonths(monthKey(now), 1);
      const students = intent.students.length ? intent.students : people.filter((p) => p.role === "student" && p.active && patternsOf(p.id, recent, now).length).map((p) => p.id);
      return { ...base, heard: `按最近四周的规律，给${intent.students.length ? students.map(name).join("、") : `${students.length} 位学生`}起草 ${Number(month.slice(5))} 月课表`, draft: { students, month } };
    }
    default: if (intent.teachers.length && /排|安排|加|约/.test(text)) return { ...base, heard: "", ask: `${gap(intent.teachers.map(name).join("、"))}的课排给哪位学生？例如「给某某排${name(intent.teachers[0])}的课」。` };
      return { ...base, heard: "", ask: "没听懂要做什么。可以说清楚学生或老师、日期和时间，例如「给某某下个月每周二、四晚上排两小时数学」。" };
  }
}

/** 说了一个名单里没有的名字：直说没找到，不要答「没听懂」 */
function strangerIn(text: string, people: Person[]): string {
  const t = text.replace(/\s/g, ""), m = /(?:给|帮|把|取消|挪)([\u4e00-\u9fa5]{2,3}?)(?=老师|同学|明天|后天|今天|下|这|周|每|排|安排|加|的|请假|[\d０-９]|$)/.exec(t) ?? /^([\u4e00-\u9fa5]{2,3}?)(?:老师|同学)?(?=(?:今天|明天|后天|下|这|周|星期|\d).*(?:请假|来不了|不在|的课)|请假|来不了)/.exec(t);
  return m && !/老师|学生|同学|大家|所有|全部|全体|每|剩|其余|其他|他|她|我|这|那|一节|课|明天|今天|后天|^[一二两三四五六七八九十半]+(?:天|周|个|小|点|刻|分)/.test(m[1]) && !people.some((p) => p.name.includes(m[1])) ? m[1] : "";
}
/** 英文名和后面的汉字之间空一格 */
const gap = (s: string) => (/\w$/.test(s) ? `${s} ` : s);
/** 「12月24、29、31日，1月5日」；和固定时间不一样的那次把几点写出来 */
function datesText(list: number[], usual: (d: number) => boolean = () => true): string {
  const by = new Map<string, string[]>();
  for (const t of list) { const m = `${Number(monthKey(t).slice(5))}月`; by.set(m, [...(by.get(m) ?? []), `${Number(dayLabel(t).replace(/^\d+月|日$/g, ""))}${usual(t) ? "" : `（${clock(t)}）`}`]); }
  return [...by].map(([m, ds]) => `${m}${ds.join("、")}日`).join("，");
}
const shiftText = (m: number) => `${m > 0 ? "往后" : "往前"}挪 ${Math.abs(m) % 1440 ? (Math.abs(m) % 60 ? `${Math.abs(m)} 分钟` : `${Math.abs(m) / 60} 小时`) : `${Math.abs(m) / 1440} 天`}`;
type Part = Omit<Proposal, "by">;
const days = (ds: number[]) => ds.map((d) => WEEKDAYS[d]).join("、");

async function arrange(i: Intent, ctx: Ctx, recent: Entry[], name: (id: string) => string, text: string): Promise<Part> {
  const student = i.students[0];
  const past = patternsOf(student, recent, ctx.now + 7 * DAY);
  const lessons = recent.filter((e) => familyOf(e.kind) === "lesson" && studentsOf(e).includes(student) && !isCancelled(e));
  // 只说了「雅思」：上过其中一门就接着那门，不然问一句，不能拿最近上的别的科目顶上
  if (!i.subject && i.maybe.length) {
    const of = i.teachers.length ? i.maybe.filter((x) => ctx.people.some((p) => i.teachers.includes(p.id) && p.subjects?.includes(x))) : i.maybe, had = [...new Set(lessons.flatMap((e) => e.seats.flatMap((s) => s.types)).filter((x) => of.includes(x)))], left = had.length ? had : of.length ? of : i.maybe;
    if (left.length > 1) return { heard: `给${gap(name(student))}排${i.said}`, groups: [], ask: "是哪一门？", choices: left.slice(0, 5).map((x) => ({ label: x, say: text.replace(new RegExp(i.said.replace(/[-+.]/g, "\\$&"), "i"), x) })) };
    i = { ...i, subject: left[0] };
  }
  const same = lessons.filter((e) => !i.subject || e.seats.some((s) => s.types.includes(i.subject)));
  const last = same.at(-1);
  const subject = i.subject || last?.seats[0].types[0] || "";
  if (!subject) return { heard: `给${name(student)}排课`, groups: [], ask: `${name(student)}最近没有上过课，请说一下要排什么科目。` };
  // 没点名老师：先用教过这个学生这一科的，再按最近教这一科最多的排
  const taught = same.flatMap(teachersOf);
  const load = new Map<string, number>();
  for (const e of recent) if (e.seats.some((s) => s.types.includes(subject))) for (const t of teachersOf(e)) load.set(t, (load.get(t) ?? 0) + 1);
  const teachers = i.teachers.length ? i.teachers : [...new Set([...taught.reverse(), ...[...load].sort((a, b) => b[1] - a[1]).map(([t]) => t)])].filter((t) => ctx.people.some((p) => p.id === t && p.active)).slice(0, 3);
  if (!teachers.length) return { heard: `给${name(student)}排${subject}`, groups: [], ask: `最近没有老师教过${subject}，请指定一位老师。` };
  const minutes = i.minutes ?? (last ? (last.endsAt - last.startsAt) / MINUTE : 120);
  const from = Math.max(i.from ?? dayStart(ctx.now) + DAY, ctx.now), to = i.to ?? (i.from ?? dayStart(ctx.now) + DAY) + (i.times ? 7 * Math.max(1, Math.ceil(i.times / 3)) : 28) * DAY;
  const single = to - from <= DAY;
  const window: [number, number] = i.toStart !== null ? [i.toStart, i.toStart + minutes] : i.window ?? [600, 1260];
  const weeks = Math.max(1, Math.ceil((to - from) / (7 * DAY))), perWeek = single ? 1 : i.perWeek ?? (i.times ? Math.min(7, Math.ceil(i.times / weeks)) : null) ?? Math.max(1, past.filter((p) => p.types.includes(subject)).length);
  const drafts = (await ctx.drafts?.(from - DAY, to + DAY)) ?? [], entries = [...(await ctx.load(from - DAY, to + DAY)), ...drafts];
  const waiting = drafts.filter((e) => e.startsAt >= from && e.startsAt < to && studentsOf(e).includes(student)).length;
  const base: Ask = { students: i.students, teachers, types: [subject], kind: i.students.length > 1 ? "group" : "one", place: last?.place ?? "文定", minutes, perWeek, from, to, weekdays: single ? [] : i.weekdays, window };
  let options = propose(base, entries, ctx.now), near = "";
  // 按说的排不开：先换一位教这科的老师，再放宽当天的时间，给最接近的
  if (!options.length && !i.teachers.length) { options = propose({ ...base, teachers: [...load].sort((a, b) => b[1] - a[1]).map(([t]) => t).filter((t) => !teachers.includes(t) && ctx.people.some((p) => p.id === t && p.active)) }, entries, ctx.now); near = "换一位老师排得开"; }
  if (!options.length) { options = propose({ ...base, window: [540, 1290] }, entries, ctx.now); near = "当天换个时间排得开"; }
  // 说了一共几节：多的不排，不够的说清楚
  if (i.times) options = options.map((o) => ({ ...o, slots: o.slots.slice(0, i.times!), missed: [] }));
  // 说了周几：哪几天没排上要点名，不能只说「有几次」
  const wanted: number[] = [];
  if (!single && !i.times && i.weekdays.length && perWeek === i.weekdays.length) for (let d = dayStart(from); d < to; d += DAY) if (i.weekdays.includes(weekday(d))) wanted.push(d);
  // 已经固定在上的先说出来，免得加完才发现一周三节
  const had = new Map<string, number>();
  if (!single) for (const e of [...entries].sort((x, y) => weekday(x.startsAt) - weekday(y.startsAt) || minuteOfDay(x.startsAt) - minuteOfDay(y.startsAt))) if (e.startsAt >= from && e.startsAt < to && familyOf(e.kind) === "lesson" && !isCancelled(e) && studentsOf(e).includes(student)) { const k = `${WEEKDAYS[weekday(e.startsAt)]} ${clock(e.startsAt)} ${e.title}`; had.set(k, (had.get(k) ?? 0) + 1); }
  const has = [...had].filter(([, n]) => n > 1).map(([k]) => k).slice(0, 4);
  const heard = `给${gap(i.students.map(name).join("、"))}排${subject}，${single ? dayLabel(from) : `${dayLabel(from)}到${dayLabel(to - 1)}，${i.times || to - from <= 7 * DAY ? `一共 ${i.times ?? perWeek} 节` : `每周 ${perWeek} 次`}`}，每次 ${minutes / 60} 小时${i.weekdays.length && !single ? `，只排${days(i.weekdays)}` : ""}${has.length ? `\n这段时间已经固定在上：\n${has.join("\n")}` : ""}${waiting ? `\n草稿里已有 ${waiting} 节` : ""}`;
  if (!options.length) return { heard, groups: [], ask: "这个范围里老师和学生没有共同的空。可以放宽日期、时间，或换一位老师。" };
  const months = new Set(options.flatMap((o) => o.slots.map((s) => monthKey(s.startsAt)))), [month] = months;
  return {
    heard, ...(near ? { ask: `按说的时间和老师排不开，${near}：` } : {}), ...(months.size === 1 && month > monthKey(ctx.now) ? { plan: { students: i.students, month } } : {}),
    groups: [{
      title: "", options: options.map((o) => ({
        title: `${name(o.teacher)}，${o.pattern.map((p) => `${single ? dayLabel(o.slots[0].startsAt) : WEEKDAYS[p.weekday]} ${fromMinutes(p.start)}`).join("、")}`,
        detail: ((lost) => `${o.slots.length} 节：${datesText(o.slots.map((s) => s.startsAt), (t) => o.pattern.some((p) => p.weekday === weekday(t) && p.start === minuteOfDay(t)))}${lost.length ? `\n${datesText(lost)}排不进去` : i.times && o.slots.length < i.times ? `\n还有 ${i.times - o.slots.length} 节排不进去` : ""}`)(wanted.length ? wanted.filter((d) => d >= dayStart(ctx.now) && !o.slots.some((s) => dayStart(s.startsAt) === d)) : o.missed),
        changes: o.slots.map((entry) => ({ op: "create", entry: withCalendar({ ...entry, seats: entry.seats.map((s) => ({ ...s, price: lastPrice(recent, s.students[0], subject, ctx.now) })) }, ctx.people) })), warnings: o.warnings,
      })),
    }],
  };
}

async function leave(i: Intent, ctx: Ctx, name: (id: string) => string): Promise<Part> {
  const teacher = i.teachers[0];
  let from = Math.max(i.from ?? dayStart(ctx.now), ctx.now), to = i.to ?? dayStart(ctx.now) + DAY;
  const entries = await ctx.load(from - DAY, to + 16 * DAY);
  const his = entries.filter((e) => e.endsAt > from && teachersOf(e).includes(teacher) && !isCancelled(e) && familyOf(e.kind) !== "block").sort((a, b) => a.startsAt - b.startsAt);
  // 没说哪天、今天又没课：看他最近有课的那天
  if (i.from === null && his.length && !his.some((e) => e.startsAt < to)) { from = dayStart(his[0].startsAt); to = from + DAY; }
  const cut = i.toStart === null ? null : dayStart(from) + i.toStart * MINUTE;
  const hit = his.filter((e) => e.startsAt < to && e.endsAt > (cut ?? from));
  const heard = `${name(teacher)} ${dayLabel(from)}${to - from > DAY ? `到${dayLabel(to - 1)}` : ""}${cut ? ` ${clock(cut)} 走` : "来不了"}，涉及 ${hit.length} 个日程`;
  // 前一节定给谁代、挪到哪，会占住时间；按每节的第一个方案往下推，避免两节课都挪进同一个空档
  let world = entries;
  const groups = hit.slice(0, 20).map((e) => {
    const title = `${dayLabel(e.startsAt)} ${span(e.startsAt, e.endsAt)} ${e.title}${studentsOf(e).length ? `，${studentsOf(e).map(name).join("、")}` : ""}`;
    // 值班值到一半走：前半段还是他，后半段换人接着值
    if (cut && e.kind === "evening" && !studentsOf(e).length && e.startsAt < cut) {
      const others = world.filter((x) => x.id !== e.id), next = i.cover ? [i.cover] : freeTeachers(ctx.people, others, cut, e.endsAt).filter((t) => !t.note && t.id !== teacher).slice(0, 3).map((t) => t.id);
      return { title, options: next.map((t) => { const rest = { ...e, id: undefined, startsAt: cut, seats: e.seats.map((s) => ({ ...s, teachers: [t], price: "", calendar: "", rid: null })) }; return { title: `${gap(name(t))}接着值到 ${clock(e.endsAt)}`, detail: `${gap(name(teacher))}值到 ${clock(cut)}，接班的单价要补`, changes: [{ op: "update" as const, id: e.id, rev: e.rev, entry: { ...e, endsAt: cut } }, { op: "create" as const, entry: withCalendar(rest, ctx.people) }], warnings: findConflicts({ ...rest, id: "" }, others) }; }).filter((o) => i.cover || !o.warnings.some((c) => c.level === "stop")) };
    }
    const ways = leaveWays(e, teacher, world, ctx.now, to, ctx.people);
    let tail = "";
    if (i.cover) {
      // 点了名让谁代：有空就放第一个，没空直说
      const at = ways.findIndex((w) => w.kind === "sub" && teachersOf(w.entry).includes(i.cover!)), entry = withCalendar({ ...e, seats: e.seats.map((s) => ({ ...s, teachers: s.teachers.map((t) => (t === teacher ? i.cover! : t)), calendar: "" })) }, ctx.people);
      if (at >= 0) ways.splice(at, 1);
      if (findConflicts({ ...entry, id: e.id }, world.filter((x) => x.id !== e.id)).some((c) => c.level === "stop")) tail = `，${gap(name(i.cover))}这个时间有课`;
      else ways.unshift({ kind: "sub", title: `${gap(name(i.cover))}代课`, detail: unusual(entry, i.cover, ctx.people) || "时间不变", entry });
    } else if (e.kind !== "evening" && familyOf(e.kind) === "lesson" && !ways.some((w) => w.kind === "sub")) tail = `，没有教${e.seats[0].types[0] ?? e.title}的老师有空`;
    if (ways[0].kind === "sub" || ways[0].kind === "move") world = world.map((x) => (x.id === e.id ? { ...e, ...ways[0].entry, id: e.id, rev: e.rev } : x));
    const rest = world.filter((x) => x.id !== e.id);
    return { title: title + tail, options: ways.map((w) => ({ title: w.title, detail: w.detail, changes: [{ op: "update" as const, id: e.id, rev: e.rev, entry: w.entry }], warnings: w.kind === "sub" || w.kind === "move" ? findConflicts({ ...w.entry, id: e.id }, rest) : [] })) };
  });
  return hit.length ? { heard, groups } : { heard: "", groups, ask: `${name(teacher)}${dayLabel(from)}${to - from > DAY ? `到${dayLabel(to - 1)}` : ""}没有课，不用处理。` };
}

async function move(i: Intent, ctx: Ctx, name: (id: string) => string): Promise<Part> {
  const from = i.from ?? ctx.now, to = i.to ?? dayStart(ctx.now) + 14 * DAY;
  const target = i.toDay ?? from + (i.shift ?? 0) * MINUTE;
  const entries = await ctx.load(Math.min(from, target) - DAY, Math.max(to, target) + 2 * DAY);
  const hit = entries.filter((e) => e.startsAt >= Math.max(from, ctx.now) && e.startsAt < to && !isCancelled(e) && familyOf(e.kind) !== "block"
    && i.students.every((s) => studentsOf(e).includes(s)) && i.teachers.every((t) => teachersOf(e).includes(t)) && (!i.subject || e.title.includes(i.subject)));
  const who = [...i.students, ...i.teachers].map(name).join("、");
  if (!hit.length) return { heard: `改${who}的课`, groups: [], ask: `${dayLabel(from)}没有找到${who}还没上的课。` };
  const list = i.from ? hit.slice(0, 5) : hit.slice(0, 1);
  const win = i.toStart === null ? i.window : null, part = !win ? "" : win[0] >= 1080 ? "晚上" : win[0] >= 720 ? "下午" : "上午";
  const out: Part = {
    heard: `把${gap(who)}的课${i.shift !== null ? shiftText(i.shift) : `改到${i.toDay !== null ? dayLabel(i.toDay) : "同一天"}${i.toStart !== null ? ` ${fromMinutes(i.toStart)}` : part}`}`,
    groups: list.map((e) => {
      const moved = e.startsAt + (i.shift ?? 0) * MINUTE, day = i.toDay ?? dayStart(moved);
      const len = e.endsAt - e.startsAt, usual = i.toStart ?? minuteOfDay(moved);
      const want = day + (win ? Math.max(win[0], Math.min(usual, win[1] - len / MINUTE)) : usual) * MINUTE;
      // 班课挪的是整节，同班的人先说出来
      const mates = i.students.length ? studentsOf(e).filter((s) => !i.students.includes(s)) : [], along = mates.length ? `${mates.map(name).join("、")}也会一起改` : "";
      const rest = entries.filter((x) => x.id !== e.id);
      const options: ProposalOption[] = [];
      // 想要的时间撞了，就给前后最近的两个空
      for (const inside of win ? [true, false] : [false]) { if (options.length) break; for (let step = 0; step <= 480 && options.length < (step ? 3 : 1); step += 30) {
        for (const start of step ? [want - step * MINUTE, want + step * MINUTE] : [want]) {
          const next = { ...e, startsAt: start, endsAt: start + len };
          if (start < ctx.now || minuteOfDay(start) < 480 || dayStart(start) !== day || minuteOfDay(start) * MINUTE + len > 22 * 60 * MINUTE || (inside && (minuteOfDay(start) < win![0] || minuteOfDay(start) + len / MINUTE > win![1]))) continue;
          const warnings = findConflicts(next, rest);
          if (warnings.some((c) => c.level === "stop")) continue;
          options.push({ title: `${dayLabel(start)}${WEEKDAYS[weekday(start)]} ${span(start, start + len)}`, detail: [win && !inside ? `${dayLabel(day)}${part}没有空，这是当天最近的` : step ? (win ? "" : "想要的时间撞课，这是最近的空") : "", along].filter(Boolean).join("，"), changes: [{ op: "update", id: e.id, rev: e.rev, entry: next }], warnings });
        }
        if (!step && options.length && !win) break;
      } }
      return { title: `${e.title}，原来 ${dayLabel(e.startsAt)} ${span(e.startsAt, e.endsAt)}`, options };
    }),
  };
  // 那天有好几节又说了具体几点：是问「哪一节」，不是全改到同一个时间
  if (i.toStart !== null && out.groups.length > 1) {
    out.groups = [{ title: "是哪一节", options: out.groups.flatMap((g) => g.options.slice(0, 1).map((o) => ({ ...o, detail: `${g.title}${o.detail ? `，${o.detail}` : ""}` }))) }];
  }
  return out;
}

/** 取消一段时间里某个人的课。学生只取消自己的席位，同班别人照上 */
async function cancel(i: Intent, ctx: Ctx, name: (id: string) => string, sick: boolean): Promise<Part> {
  const who = [...i.students, ...i.teachers];
  const from = Math.max(i.from ?? dayStart(ctx.now), ctx.now), to = i.to ?? dayStart(ctx.now) + DAY;
  const mine = (e: Entry, s: Entry["seats"][number]) => !s.cancel && (i.students.length ? i.students.some((x) => s.students.includes(x)) && (!i.teachers.length || i.teachers.some((t) => s.teachers.includes(t))) : i.teachers.some((t) => s.teachers.includes(t))) && familyOf(e.kind) === "lesson";
  const hit = (await ctx.load(from - DAY, to)).filter((e) => e.startsAt >= from && e.startsAt < to && e.seats.some((s) => mine(e, s)) && (!i.subject || e.seats.some((s) => s.types.includes(i.subject))));
  const heard = `取消${gap(who.map(name).join("、"))}${/\w$/.test(who.map(name).join("")) ? "" : " "}${dayLabel(from)}${to - from > DAY ? `到${dayLabel(to - 1)}` : ""}的课，共 ${hit.length} 节`;
  const groups = hit.slice(0, 20).map((e) => {
    const tier = i.students.length ? cancellationTier({ startMs: e.startsAt }, ctx.now, sick ? "sick" : "personal").tier : "提前取消-0%";
    const make = (t: string) => [{ op: "update" as const, id: e.id, rev: e.rev, entry: { ...e, seats: e.seats.map((s) => (mine(e, s) ? { ...s, cancel: t } : s)) } }];
    const text = (t: string) => (t.endsWith("-0%") ? "不收费" : `按规则收 ${t.split("-")[1]}`);
    const opts = e.kind === "evening" ? ["提前取消-0%"] : [...new Set([tier, "提前取消-0%"])];
    return { title: `${dayLabel(e.startsAt)} ${span(e.startsAt, e.endsAt)} ${e.title}`, options: opts.map((t) => ({ title: `取消，${text(t)}`, detail: "", changes: make(t), warnings: [] })) };
  });
  return hit.length ? { heard, groups } : { heard: "", groups, ask: `${who.map(name).join("、")}${dayLabel(from)}${to - from > DAY ? `到${dayLabel(to - 1)}` : ""}没有要取消的课。` };
}

/** 某个时间段哪些老师能上：没有课和会的都列出来，有占用或要赶校区的注明 */
async function whoIsFree(i: Intent, ctx: Ctx): Promise<Part> {
  if (i.from === null || (i.toStart === null && !i.window)) return { heard: "", groups: [], ask: "想看哪天几点？例如「周六下午 3 点到 5 点哪些老师有空」。" };
  const from = dayStart(i.from) + (i.toStart ?? i.window![0]) * MINUTE, to = i.toStart !== null ? from + (i.minutes ?? 120) * MINUTE : dayStart(i.from) + i.window![1] * MINUTE;
  const all = await ctx.load(from - DAY, to + DAY), lost = all.find((e) => i.teachers.length && e.startsAt < to && e.endsAt > from && teachersOf(e).includes(i.teachers[0]) && familyOf(e.kind) === "lesson"), need = lost?.seats[0].types[0] ?? "";
  // 要代某位老师的课：教这科的排前面，不教的注明
  const list = freeTeachers(ctx.people, all, from, to).filter((t) => !i.teachers.includes(t.id) && (!i.subject || t.subjects.includes(i.subject)) && (i.subject || !i.maybe.length || t.subjects.some((x) => i.maybe.includes(x)))).map((t) => (need && !t.subjects.includes(need) ? { ...t, note: [t.note, `平时不教${need}`].filter(Boolean).join("，") } : t)).sort((a, b) => Number(!!a.note) - Number(!!b.note));
  const able = list.filter((t) => t.subjects.includes(need)).length;
  return { heard: `${dayLabel(from)}${WEEKDAYS[weekday(from)]} ${span(from, to)}，${list.length} 位老师有空${need ? `，${able ? `${able} 位` : "都不"}教${need}` : ""}`, groups: [], who: { from, to, list } };
}
async function free(i: Intent, ctx: Ctx, name: (id: string) => string): Promise<Part> {
  const teacher = i.teachers[0];
  const from = i.from ?? dayStart(ctx.now), to = Math.min(i.to ?? from + 7 * DAY, from + 31 * DAY);
  const entries = (await ctx.load(from - DAY, to)).filter((e) => teachersOf(e).includes(teacher) && !isCancelled(e));
  const [a, b] = i.window ?? [540, 1260];
  const out: { day: number; spans: [number, number][] }[] = [];
  for (let d = dayStart(from); d < to; d += DAY) {
    if (i.weekdays.length && !i.weekdays.includes(weekday(d))) continue;
    const spans: [number, number][] = [];
    let cur = Math.max(d + a * MINUTE, ctx.now);
    for (const e of entries.filter((x) => x.endsAt > cur && x.startsAt < d + b * MINUTE).sort((x, y) => x.startsAt - y.startsAt)) {
      if (e.startsAt - cur >= (i.minutes ?? 60) * MINUTE) spans.push([cur, e.startsAt]);
      cur = Math.max(cur, e.endsAt);
    }
    if (d + b * MINUTE - cur >= (i.minutes ?? 60) * MINUTE) spans.push([cur, d + b * MINUTE]);
    out.push({ day: d, spans });
  }
  return { heard: `${name(teacher)} ${dayLabel(from)}到${dayLabel(to - 1)}的空档`, groups: [], free: { teacher, days: out } };
}
