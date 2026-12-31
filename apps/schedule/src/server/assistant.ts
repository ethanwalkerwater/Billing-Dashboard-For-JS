import { DAY, HOUR, MINUTE, WEEKDAYS, addMonths, clock, dayLabel, dayStart, fromMinutes, minuteOfDay, monthKey, span, weekday } from "../domain/time";
import { findConflicts } from "../domain/conflict";
import type { Conflict } from "../domain/conflict";
import { REFUSE, mask, promptFor, readCommand, readModel, shiftIn, strip, tidy } from "../domain/ai";
import type { Intent } from "../domain/ai";
import { cancellationTier } from "../../../course-feedback-tracker/src/cancellation/rules";
import { patternsOf } from "../domain/plan";
import { meetSlots, RULES, blankForm, buildEntry, changesOf, formOf, gapFor, lastPrice, leaveWays, sessionOf, timeOf, unusual, withCalendar } from "../domain/staff";
import { freeTeachers, propose } from "../domain/solver";
import type { Ask } from "../domain/solver";
import { KINDS, familyOf, isCancelled, studentsOf, teachersOf } from "../domain/types";
import type { Change, Entry, Person } from "../domain/types";

export interface ProposalOption { title: string; detail: string; changes: Change[]; warnings: Conflict[] }
export interface Availability {
  day: number;
  teacher: [number, number][];
  student: [number, number][];
  free: [number, number][];
  rest: boolean;
}
export interface Proposal {
  compare?: {
    teacher: string; syncedAt: number; window: [number, number];
    rows: { day: number; student: string; suggestedDay?: number; availability: Availability[] }[];
  };
  /** 复述一遍听懂了什么，教务先核对这句 */
  heard: string;
  /** 每一组选一个方案；请假时一节课一组 */
  groups: { title: string; options: ProposalOption[]; /** 点名的做不到：不替他选，等人挑 */ hold?: boolean }[];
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
  /** 说的课还在下月草稿里：带到那位学生的草稿去改 */
  inPlan?: { month: string; student: string };
  /** 取消这类要人点了才做，「直接执行」开着也不例外 */
  careful?: boolean;
  /** 一句话里还有第二件事没做，原话放这里 */
  next?: string;
  /** 用了大模型还是直接读懂 */
  by: "rules" | "model";
}

interface Ctx { people: Person[]; now: number; load: (from: number, to: number) => Promise<Entry[]>; /** 还没发布的草稿，排课时也要躲开 */ drafts?: (from: number, to: number) => Promise<Entry[]>; llm?: (prompt: string) => Promise<string> }

const DO = /排|补|(?:^|[^参])加|取消|改|挪|调|推迟|提前|请假|来不了|不来|不在|不上课|出差|没空|代课|换(?:个|位)?老师|约/;
/** 「…取消，给某某再排一节」：第二件事从哪个半句开始 */
function second(text: string, people: Person[]): number {
  const who = (t: string) => [...mask(t, people).names.values()].map((p) => p.id);
  const parts = [...text.matchAll(/[^，,。；;\n]+/g)];
  for (let i = 1; i < parts.length; i++) {
    const t = parts[i][0].replace(/^(?:然后|接着|另外|再|还有|顺便)/, "").trim();
    if (/^(?:但是?|不过)?(?:先?别|不要|不用|除了?)|不动|不变|照旧/.test(t)) continue;
    if (DO.test(text.slice(0, parts[i].index).replace(/的安排/g, "")) && (/^(?:给|把|帮|替|取消|约).*(?:排|补|加|安排|取消|改|挪|调|推迟|提前|开)|^取消/.test(t) || /^[^到让由请]{2,10}(?:请假|来不了)/.test(t)
      // 「甲周六取消，乙周六改周日」：换了人又有动作，就是另一件事
      || (DO.test(t) && !/^(?:让|由|请|换|叫|找)/.test(t) && who(t).length > 0 && who(t).every((x) => !who(text.slice(0, parts[i].index)).includes(x))))) return parts[i].index;
  }
  return -1;
}
/** 接着上一句说：没提的（谁、哪天、哪门课）都沿用，提到的才换 */
function follow(was: Intent, text: string, people: Person[], now: number, subjects: string[]): Intent {
  const fresh = readCommand(text, people, now, subjects);
  // 问了「哪位老师参加」，回一个名字
  if (was.type === "meet" && ["unknown", "meet"].includes(fresh.type) && !(was.teachers.length && was.students.length && fresh.type === "meet")) return { ...was, teachers: [...new Set([...was.teachers, ...fresh.teachers])], students: [...new Set([...was.students, ...fresh.students])], ...(fresh.from !== null ? { from: fresh.from, to: fresh.to } : {}), ...(fresh.toStart !== null ? { toStart: fresh.toStart } : fresh.window ? { window: fresh.window } : {}) };
  const swap = was.type === "arrange" && fresh.teachers.length > 0 && !fresh.students.length && !/请假|来不了|有空|代|取消|的课|那节/.test(text) && !fresh.skip.length;
  // 「白予墨也请假」：日子跟着上一句
  if ((fresh.students.length || fresh.teachers.length) && !swap) return /也|同样/.test(text) && fresh.from === null && fresh.type !== "unknown" ? { ...fresh, from: was.from, to: was.to, days: was.days, weekdays: was.weekdays } : fresh;
  const no = { skip: [...new Set([...was.skip, ...fresh.skip])], unclear: fresh.unclear };
  const who = [...was.students, ...(swap ? fresh.teachers : was.teachers)].map((id) => people.find((p) => p.id === id)!.name);
  if (!who.length) return fresh;
  const next = readCommand(`${who.join("、")}${text}`, people, now, subjects), from = was.toStart ?? was.window?.[0] ?? null;
  // 晚上的课说「改成 9 点」，还是晚上
  if (next.toStart !== null && from !== null && from >= 720 && next.toStart < 720 && next.toStart + 720 <= 1290 && !/上午|早上/.test(text)) next.toStart += 720;
  if (was.type === "arrange" && !/请假|取消|有空/.test(text)) {
    const day = next.type === "move" ? next.toDay : null;
    // 排的是好几节：「换成周日」是每周日，不是都挤在一天
    const one = day ?? (next.from !== null && next.to! - next.from === DAY ? next.from : null);
    if (one !== null && (was.times ?? 0) > 1 && /[周期拜][一二三四五六日天]/.test(text)) return { ...was, ...no, weekdays: [weekday(one)], perWeek: 1, days: [], from: was.from ?? dayStart(now) + DAY, to: (was.from ?? dayStart(now) + DAY) + 7 * was.times! * DAY };
    // 「别排周末」是从原来说的那几天里去掉
    const kept = was.weekdays.length && /除|别|不要/.test(text) ? was.weekdays.filter((d) => next.weekdays.includes(d)) : [];
    if (kept.length) next.weekdays = kept;
    return { ...was, ...no, ...(swap ? { teachers: fresh.teachers } : {}), ...(next.weekdays.length ? { weekdays: next.weekdays, perWeek: next.perWeek ?? was.perWeek } : {}), ...(next.toStart !== null ? { toStart: next.toStart } : next.window ? { window: next.window, toStart: null } : {}), ...(next.minutes && shiftIn(text) === null ? { minutes: next.minutes } : {}), ...(next.subject || next.maybe.length ? { subject: next.subject, maybe: next.maybe, said: next.said } : {}), ...(next.times ? { times: next.times } : {}), ...(day !== null ? { from: day, to: day + DAY, days: [] } : next.type !== "move" && next.from !== null ? { from: next.from, to: next.to, days: next.days } : {}) };
  }
  if (next.type === "unknown") {
    if (next.from === null && next.toStart === null && !next.window) return next;
    return was.type === "move" ? { ...was, shift: null, ...(next.from !== null ? { toDay: was.from !== null && next.from < was.from && !/今天|明天|后天|[号日下这本]/.test(text.replace(/[周期拜]日/g, "")) ? next.from + Math.ceil((was.from - next.from) / (7 * DAY)) * 7 * DAY : next.from } : {}), ...(next.toStart !== null ? { toStart: next.toStart } : next.window ? { window: next.window, toStart: null } : {}) } : { ...was, ...(next.from !== null ? { from: next.from, to: next.to, days: next.days } : {}), only: next.only.length ? next.only : was.only };
  }
  return { ...next, ...(next.from === null ? { from: was.from, to: was.to, days: was.days, only: next.only.length ? next.only : was.only } : {}) };
}

/** 一句话 → 可核对的改动清单。只提议，从不直接改课表。before 是前面说过的几句 */
export async function assist(text: string, ctx: Ctx, before: string[] = [], done = false): Promise<Proposal> {
  const { now, people } = ctx;
  if (/放假/.test(text)) {
    text = text.replace(/[，,\s]*(?:也|都|就|学校)*(?:别|不要|不用|不)再?(?:安?排|上)课?/g, "");
    if (/^[\s，,。！!]*(?:学校|我们|要|想|安排)*放假[了吧啊。！!\s]*$/.test(text)) return { groups: [], by: "rules", heard: "", ask: "哪几天放假？比如「1月1号到3号放假」。" };
  }
  // 「不要取消」「算了」：照动词做就全反了
  const but = strip(mask(tidy(text), people).masked);
  const only = tidy(text);
  if (!before.length && /(?:别|不要|不)(?:再)?(?:给[^，,。；;]{1,14}?)?安?排/.test(only) && /[号日周期天月]/.test(only) && !DO.test(only.replace(/(?:别|不要|不)(?:再)?(?:给[^，,。；;]{1,14}?)?安?排课?/g, "").replace(/避开/g, ""))) return { groups: [], by: "rules", heard: "", ask: "要把那段时间空出来，请在课表上新建「占用」，选好人和时间，之后排课都会避开。" };
  if (but.not.length && !DO.test(but.text) && !/谁|哪|有空|空闲|几节|吗/.test(but.text) && !before.length) return { groups: [], by: "rules", heard: "", ask: "好，什么都不改。" };
  if (REFUSE.test(but.text) && !but.not.length) {
    const parts = text.split(/[，,。；;]/), rest = parts.filter((x) => !REFUSE.test(x)).join("，");
    if (!DO.test(rest)) return { groups: [], by: "rules", heard: "", ask: "好，什么都不改。" };
    text = `${parts.filter((x) => REFUSE.test(x)).join("，").replace(REFUSE, "")}，${rest}`;
  }
  if (/教室/.test(text)) return { groups: [], by: "rules", heard: "", ask: "课表里只记到校区，没有记教室，查不了哪间空着。" };
  if (/对调|互换|[跟和与].{1,12}(?:调|换)一?下/.test(text)) return { groups: [], by: "rules", heard: "", ask: "两节课对调要分两步：先把其中一节挪到空的时间，再挪另一节，最后挪回来。在课表上拖更快，也能随时撤回。" };
  const cut = second(text, people);
  if (cut > 0) {
    // 「再给他补一节」的他，说的是前半句那位
    const him = [...mask(text.slice(0, cut), people).names.values()][0]?.name, later = text.slice(cut).replace(/[，,。；;\s]+$/, "").replace(/^(?:然后|接着|另外|再|还有|顺便)/, "").replace(/[他她]|ta/i, (x) => him ?? x), r = await assist(text.slice(0, cut).replace(/[，,。；;\s]+$/, ""), ctx, before);
    return { ...r, next: later, ...(r.choices ? { choices: r.choices.map((c) => ({ ...c, say: `${c.say}，${later}` })) } : {}) };
  }
  // 「两个人各排一节」：是两件事，不是并成一节班课
  const pair = /[分各]别|各|每人/.test(text) && /排|加|补/.test(text) ? /( S\d+ )(?:\s*[、和跟与,，]?\s*)( S\d+ )/.exec(mask(tidy(text), people).masked) : null;
  if (pair) {
    const { names, masked } = mask(tidy(text), people), back = (t: string) => t.replace(/两人|分别|每人|各/g, "").replace(/ ([ST]\d+) /g, (_, k: string) => gap(names.get(k)!.name)).trim();
    return { ...(await assist(back(masked.replace(pair[0], pair[1])), ctx, before)), next: back(masked.replace(pair[0], pair[2])) };
  }
  const recent = await ctx.load(now - 45 * DAY, now + 45 * DAY);
  const subjects = [...new Set(recent.filter((e) => familyOf(e.kind) === "lesson").flatMap((e) => e.seats.flatMap((s) => s.types)))];
  let intent = readCommand(text, people, now, subjects);
  const alone = intent, stranger = strangerIn(text, people);
  // 「约几位老师开教研会」「1 号放假」「谁最忙」本身就是完整的一件事，不接着上一句说
  const anew = (t: string, last: string): string | null => {
    if (/放假/.test(t) || BUSY.test(t)) return t;
    const was = readCommand(last, people, now, subjects), him = was.students.length === 1 && !readCommand(t, people, now, subjects).students.length ? people.find((p) => p.id === was.students[0])!.name : "";
    // 「约家长聊聊」说的是上一句那位学生的家长
    return was.type !== "meet" && !/取消|不开/.test(t) && /约.*(?:会|聊|谈)|开.{0,6}会/.test(t) ? (him ? t.replace(/约(?=(?:一?下)?(?:他|她|ta)?的?家长)/, `约${gap(him)}`) : t) : null;
  };
  if (before.length) {
    const mine = anew(text, before.at(-1)!); if (mine !== null) return assist(mine, ctx);
    // 前面说过的几句里也可能换过事：只接着最后那件说
    for (let i = before.length - 1; i > 0; i--) { const x = anew(before[i], before[i - 1]); if (x !== null) return assist(text, ctx, [x, ...before.slice(i + 1)], done); }
  }
  if (BUSY.test(text)) return busiest(alone, ctx, /闲|少/.test(text));
  if (/放假/.test(text) && !alone.students.length && !alone.teachers.length && alone.from !== null) intent = { ...alone, type: "closed", unclear: "", extra: "", to: Math.max(alone.to!, alone.from + (/放假?([一两二三四五六七])天/.exec(text) ? "一二三四五六七".indexOf(/放假?([一两二三四五六七])天/.exec(text)![1].replace("两", "二")) + 1 : 1) * DAY) };
  if (alone.teachers.length === 1 && !alone.students.length && alone.from === null && /(?:给|交给|分给|换给|转给)(?:别人|(?:别的|其他|另外的?)(?:老师|人))/.test(text)) { const who = people.find((p) => p.id === alone.teachers[0])!.name; return { groups: [], by: "rules", heard: "", ask: `${who} 哪几天的课要给别的老师？选了就列出每一节能代的人，要给哪几节再点。`, choices: ["明天", "这周", "下周"].map((d) => ({ label: d, say: `${gap(who)}${d}的课找人代` })) }; }
  if (before.length && !stranger) intent = follow(before.slice(1).reduce((was, x) => follow(was, x, people, now, subjects), readCommand(before[0], people, now, subjects)), text, people, now, subjects);
  // 姓沈的老师有两位：问一句，不能随便挑
  const sur = /(?:^|[，、和给把让请由约])([\u4e00-\u9fa5])老师/.exec(mask(text, people).masked)?.[1], same = sur && !/[位个些新换哪全各名]/.test(sur) ? people.filter((p) => p.active && p.role === "teacher" && p.name.startsWith(sur)) : null;
  if (same) return { groups: [], by: "rules", heard: "", ask: same.length ? `${sur}老师有 ${same.length} 位，是哪一位？` : `没找到「${sur}老师」，请核对名字。`, ...(same.length ? { choices: same.slice(0, 5).map((p) => ({ label: p.name, say: text.replace(`${sur}老师`, p.name) })) } : {}) };
  const lost = alone.students.length || alone.teachers.length ? "" : stranger;
  if (lost) { const near = people.filter((p) => p.active && [...lost].filter((c) => p.name.includes(c)).length >= Math.max(1, lost.length - 1)).slice(0, 3).map((p) => p.name); return { groups: [], by: "rules", heard: "", ask: `没找到「${lost}」${near.length ? `，是不是${near.join("、")}？` : "，请核对名字。"}`, ...(near.length ? { choices: near.map((n) => ({ label: near.length === 1 ? `是，${n}` : n, say: text.replace(lost, gap(n)) })) } : {}) }; }
  let by: Proposal["by"] = "rules";
  // 规则没读懂、有词没用上、有「别」却拿不准，才请大模型读一遍；它没回应或也没读懂，就照规则读到的走
  let read: ReturnType<typeof readModel> | null = null;
  if (ctx.llm && (intent.type === "unknown" || intent.unclear || intent.extra)) {
    const all = mask([...before, text].map(tidy).join("\n"), people), said = all.masked.split("\n");
    const real = (t: string) => t.replace(/\s*\b([ST]\d+)\b\s*/g, (x, k: string) => (all.names.has(k) ? gap(all.names.get(k)!.name) : x));
    try { read = readModel(await ctx.llm(promptFor(said.at(-1)!, now, subjects, said.slice(0, -1))), all.names, subjects, now); read = { ...read, rest: real(read.rest), missed: real(read.missed), unsure: real(read.unsure) }; } catch (e) { console.error("[schedule] 大模型没回应", e instanceof Error ? e.message : e); }
    if (read && read.intent.type !== "unknown") { intent = read.intent; by = "model"; }
  }
  const name = (id: string) => people.find((p) => p.id === id)?.name ?? id;
  // 有「别、除了、不要」却没读准：宁可多问一句，不能反着做
  if (intent.unclear || (but.not.length && REFUSE.test(but.text))) return { groups: [], by, heard: "", ask: `听到了「${unmask(intent.unclear || but.not[0], people, text)}」，拿不准要避开什么，先不动。请说清楚要动哪天、哪一节，或者不要哪位老师。` };
  // 「再晚一个小时」：接着上一句给的那个时间往后推
  const by1 = before.length && intent.type === "arrange" ? shiftIn(text) : null;
  if (by1 !== null) {
    const was = (await assist(before.at(-1)!, ctx, before.slice(0, -1))).groups[0]?.options[0]?.changes[0];
    if (was?.op === "create") {
      const n = Math.trunc(by1 / 1440), start = minuteOfDay(was.entry.startsAt) + (by1 % 1440);
      intent = { ...intent, ...(by1 % 1440 ? { toStart: start, window: null } : {}), ...(n ? { from: intent.from === null ? null : intent.from + n * DAY, to: intent.to === null ? null : intent.to + n * DAY, days: intent.days.map((d) => d + n * DAY), weekdays: intent.weekdays.map((d) => (((d + n) % 7) + 7) % 7) } : {}) };
    }
  }
  const base = { groups: [], by };
  // 刚写进课表又说「换成周日」：不能再排一节，先退回去
  if (done && before.length && !alone.students.length && !alone.teachers.length && ["arrange", "move", "meet", "join"].includes(intent.type)) return { ...base, heard: "", ask: "刚才的已经写进课表了，要换就先撤回。", choices: [{ label: "撤回刚才的", say: "撤回刚才的" }] };
  // 「换个老师」：刚才给的那位不算
  if (before.length && intent.type === "arrange" && !alone.teachers.length && /换(?:个|一个|位|一位|别的|其他|下)?(?:老师|人)/.test(text)) { const was = (await assist(before.at(-1)!, ctx, before.slice(0, -1))).groups[0]?.options[0]?.changes[0]; if (was && was.op !== "remove") intent = { ...intent, teachers: [], skip: [...new Set([...intent.skip, ...teachersOf(was.entry)])] }; }
  if (intent.meets && /取消|不开/.test(text) && ["cancel", "closed", "unknown"].includes(intent.type)) return { ...(await dropMeet(intent, ctx, name, text)), by };
  const exam = intent.type === "arrange" && intent.kinds.find((k) => k === "exam" || k === "drill");
  if (exam) return { ...base, heard: "", ask: `${KINDS[exam].label}请在课表上点「新建」，类型选「${KINDS[exam].label}」，不然会记成一对一。` };
  const p = await propose1();
  // 有词没用上：照样给方案，但不替人选，写明是哪个词
  // 约会议时多出来的词多半是谈什么，不算漏
  // 大模型读的：没用上的要求写出来，也不替人选；句子里的第二件事留着接着做
  if (by === "model" && read) return { ...p, ...(read.rest && !p.next && DO.test(read.rest) ? { next: read.rest } : {}), ...(p.groups.length && (read.missed || but.not.length) ? { heard: read.missed ? `${p.heard}\n「${read.missed}」没用上，请核对后自己选` : p.heard, groups: p.groups.map((g) => ({ ...g, hold: true })) } : {}) };
  return intent.extra && by === "rules" && p.groups.length && (intent.type !== "meet" || /一样|相同|如果/.test(intent.extra)) ? { ...p, heard: `${p.heard}\n「${intent.extra}」没用上，请核对后自己选`, groups: p.groups.map((g) => ({ ...g, hold: true })) } : p;
  async function propose1(): Promise<Proposal> { switch (intent.type) {
    case "arrange": return { ...(await arrange(intent, ctx, recent, name, (x) => (text.toLowerCase().includes(intent.said.toLowerCase()) && (alone.students.length || !before.length) ? text.replace(new RegExp(intent.said.replace(/[-+.]/g, "\\$&"), "i"), x) : `换成${x}`))), by };
    case "meet": return { ...(await meet(intent, ctx, name, !!read?.all || /全体|全校|所有老师|大家|例会/.test(text))), by };
    case "join": return { ...(await join(intent, ctx, name)), by };
    case "place": return { ...(await rehome(intent, ctx, name)), by };
    case "closed": return { ...(await closed(intent, ctx)), by };
    case "list": return { ...(await list(intent, ctx, name, /上了|上过|已经/.test(text))), by };
    case "sub": case "leave": return { ...(await leave(intent, ctx, name)), by };
    case "move": return { ...(await move(intent, ctx, name, text)), by };
    case "cancel": return { ...(await cancel(intent, ctx, name, !!read?.sick || /病|发烧|不舒服/.test(text), text)), by };
    case "who": return { ...(await whoIsFree(intent, ctx)), by };
    case "free": return { ...(await free(intent, ctx, name)), by };
    case "plan": {
      const month = intent.from ? monthKey(intent.from) : addMonths(monthKey(now), 1);
      const students = intent.students.length ? intent.students : people.filter((p) => p.role === "student" && p.active && patternsOf(p.id, recent, now).length).map((p) => p.id);
      return { ...base, heard: `按最近四周的规律，给${intent.students.length ? students.map(name).join("、") : `${students.length} 位学生`}起草 ${Number(month.slice(5))} 月课表`, draft: { students, month } };
    }
    default: if (/延长|加长|缩短/.test(text)) return { ...base, heard: "", ask: "改时长请在课表上点开这节课，直接改结束时间。" };
      if (/撞课|冲突/.test(text)) return { ...base, heard: "", ask: "课表顶上的「撞课」会写着有几处，点一下逐处跳过去看。" };
      if (intent.teachers.length && /排|安排|加|约/.test(text)) return { ...base, heard: "", ask: `${gap(intent.teachers.map(name).join("、"))}的课排给哪位学生？例如「给某某排${name(intent.teachers[0])}的课」。` };
      return { ...base, heard: "", ...unsure(intent, name, /挪|改到|顺延|移到|推迟|提前/.test(text)), ...(read?.unsure ? { ask: read.unsure } : {}) };
  } }
}

/** 「别排 T1」换回真名再给人看 */
const unmask = (t: string, people: Person[], text: string) => [...mask(tidy(text), people).names].reduce((x, [k, p]) => x.replace(new RegExp(`\\s*${k}(?!\\d)\\s*`, "g"), p.name), t).trim();

/** 听懂了一半：说出听到的，缺的给几个能点的，不只回一句「没听懂」 */
function unsure(i: Intent, name: (id: string) => string, moving = false): Pick<Proposal, "ask" | "choices"> {
  const who = [...i.students, ...i.teachers].map(name).join("、"), when = i.from !== null ? `${dayLabel(i.from)}${i.to !== null && i.to - i.from > DAY ? `到${dayLabel(i.to - 1)}` : ""}` : "";
  if (!who && moving && i.from !== null) return { ask: "一整天的课一起挪，老师和学生多半会撞。可以先看那天有哪些课，再一个人一个人地说。", choices: [{ label: `看${when}的课`, say: `${when}有哪些课` }, { label: "那天全部取消", say: `${when}的课全部取消` }] };
  if (!who) return { ask: `${when || i.subject ? `听到了${[when, i.subject].filter(Boolean).join("、")}，没听到是谁。` : "没听懂要做什么。"}可以说谁、哪天、要排课还是改时间，例如「把某某周五的课挪到周六下午」。` };
  const one = i.students.length ? "排课" : "请假";
  return { ask: `听到了${[who, when, i.subject].filter(Boolean).join("、")}，没听懂要做什么。`, choices: [{ label: `看${when || "最近"}的课`, say: `${gap(who)}${when}有哪些课` }, ...(i.students.length ? [{ label: one, say: `给${gap(who)}${when}排${i.subject || "课"}` }, { label: "往后挪一天", say: `把${gap(who)}${when}的课往后挪一天` }, { label: "取消", say: `取消${gap(who)}${when}的课` }] : [{ label: one, say: `${gap(who)}${when || "明天"}请假` }, { label: "看空档", say: `${gap(who)}${when}什么时候有空` }])] };
}

/** 说了一个名单里没有的名字：直说没找到，不要答「没听懂」 */
function strangerIn(text: string, people: Person[]): string {
  const t = text.replace(/\s/g, ""), m = /(?:给|帮|把|取消|挪)([\u4e00-\u9fa5]{2,3}?)(?=老师|同学|明天|后天|今天|下|这|周|每|排|安排|加|的|请假|[\d０-９]|$)/.exec(t) ?? /^([\u4e00-\u9fa5]{2,3}?)(?:老师|同学)?(?=(?:今天|明天|后天|下|这|周|星期|\d).*(?:请假|来不了|不在|的课)|请假|来不了)/.exec(t);
  return m && !/^(?:周|星期|礼拜)[一二三四五六日天末]|老师|学生|同学|大家|所有|全部|全体|每|剩|其余|其他|不要|不用|除了|起草|生成|帮我|看看|查看|安排|他|她|我|这|那|一节|课|明天|今天|后天|^[一二两三四五六七八九十半]+(?:天|周|个|小|点|刻|分)/.test(m[1]) && !people.some((p) => p.name.includes(m[1])) ? m[1] : "";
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
/** 「甲和乙周五的课」：两个人各自的课都算；又说了学生又说了老师，两边都要对上 */
const theirs = (i: Intent, e: Entry) => (!i.students.length || i.students.some((s) => studentsOf(e).includes(s))) && (!i.teachers.length || i.teachers.some((t) => teachersOf(e).includes(t))) && !dodge(i, e);
/** 「某某的不动」「写作不取消」 */
const dodge = (i: Intent, e: Entry) => i.skip.some((x) => studentsOf(e).includes(x) || teachersOf(e).includes(x) || e.seats.some((s) => s.types.includes(x)));
const skipText = (i: Intent, name: (id: string) => string) => (i.skip.length ? `，${gap(i.skip.map(name).join("、"))}的不动` : "");
/** 「的数学课」「的课」 */
const classOf = (i: Intent) => `的${i.subject || (i.maybe.length ? i.said : "")}课`;
/** 说了科目就只动那一科：「周一的数学」不带上当天的晚托 */
const about = (i: Intent, e: Entry) => { const want = i.subject ? [i.subject] : i.maybe; return (!i.kinds.length || i.kinds.includes(e.kind)) && (!want.length || want.some((x) => e.title.includes(x) || e.seats.some((s) => s.types.includes(x)))); };
/** 「最后一节」「第一节」 */
const nthOf = (i: Intent, l: Entry[]) => (i.nth && l.length ? [i.nth === "last" ? l.at(-1)! : l[0]] : l);
/** 说的是不是这一节：点了哪几天、周几、几点 */
const said = (i: Intent, e: Entry, starts = false) => !i.off.some(([a, b]) => e.startsAt >= a && e.startsAt < b) && (!i.days.length || i.days.includes(dayStart(e.startsAt))) && (!i.weekdays.length || i.weekdays.includes(weekday(e.startsAt)))
  && (!i.only.length || i.only.some(([a, b]) => minuteOfDay(e.startsAt) < b && (starts && b - a > 1 ? minuteOfDay(e.startsAt) >= a : minuteOfDay(e.startsAt) + (e.endsAt - e.startsAt) / MINUTE > a)));
const daysOf = (i: Intent, from: number, to: number) => (i.days.length ? i.days.map(dayLabel).join("、") : `${dayLabel(from)}${to - from > DAY ? `到${dayLabel(to - 1)}` : ""}${i.weekdays.length ? `的${days(i.weekdays)}` : ""}`);
/** 「18:00 之后」「下午」：取消、改期时把时段也复述出来 */
const partOf = (i: Intent) => ((x) => (!x ? "" : x[1] - x[0] === 1 ? ` ${fromMinutes(x[0])} ` : x[1] === 1440 ? ` ${fromMinutes(x[0])} 之后` : x[0] === 0 ? ` ${fromMinutes(x[1])} 之前` : ` ${fromMinutes(x[0])}–${fromMinutes(x[1])} `))(i.only[0]);
const lineOf = (e: Entry, name: (id: string) => string, role: "student" | "teacher") => `${dayLabel(e.startsAt)}${WEEKDAYS[weekday(e.startsAt)]} ${clock(e.startsAt)} ${e.title}${(role === "student" ? teachersOf(e) : studentsOf(e).map(name)).slice(0, 3).map((x) => `，${x}`).join("")}`;
/** 说的那几天在下月草稿里有课：草稿要到「下月排课」里改，这里说清楚、带过去 */
async function inDrafts(i: Intent, ctx: Ctx, from: number, to: number): Promise<Pick<Proposal, "inPlan"> & { line: string }> {
  const hit = ((await ctx.drafts?.(from, to)) ?? []).filter((e) => said(i, e) && e.startsAt >= from && e.startsAt < to && theirs(i, e) && about(i, e));
  if (!hit.length) return { line: "" };
  const month = monthKey(hit[0].startsAt);
  return { line: `${Number(month.slice(5))} 月草稿里有 ${hit.length} 节，要在「下月排课」里改`, inPlan: { month, student: studentsOf(hit[0])[0] ?? "" } };
}
const days = (ds: number[]) => ds.map((d) => WEEKDAYS[d]).join("、");

async function arrange(i: Intent, ctx: Ctx, recent: Entry[], name: (id: string) => string, say: (subject: string) => string): Promise<Part> {
  const student = i.students[0];
  const past = patternsOf(student, recent, ctx.now + 7 * DAY);
  const lessons = recent.filter((e) => familyOf(e.kind) === "lesson" && studentsOf(e).includes(student) && !isCancelled(e));
  // 只说了「雅思」：上过其中一门就接着那门，不然问一句，不能拿最近上的别的科目顶上
  if (!i.subject && i.maybe.length) {
    const of = i.teachers.length ? i.maybe.filter((x) => ctx.people.some((p) => i.teachers.includes(p.id) && p.subjects?.includes(x))) : i.maybe, had = [...new Set(lessons.flatMap((e) => e.seats.flatMap((s) => s.types)).filter((x) => of.includes(x)))], left = had.length ? had : of.length ? of : i.maybe;
    if (left.length > 1) return { heard: `给${gap(name(student))}排${i.said}`, groups: [], ask: "是哪一门？", choices: left.slice(0, 5).map((x) => ({ label: x, say: say(x) })) };
    i = { ...i, subject: left[0] };
  }
  // 「给某某排」：什么都没说就不猜，问一句排哪门
  if (!i.subject && i.from === null && !i.weekdays.length && i.toStart === null && !i.window && !i.times && !i.perWeek && !i.minutes && !i.teachers.length) {
    const had = [...new Set(lessons.filter((e) => e.kind !== "evening" && e.kind !== "drill").sort((a, b) => b.startsAt - a.startsAt).flatMap((e) => e.seats.filter((x) => x.students.includes(student)).flatMap((x) => x.types)))].slice(0, 4);
    return { heard: "", groups: [], ask: `给${gap(name(student))}排哪门课、排在什么时候？例如「每周三晚上排到月底」。`, ...(had.length ? { choices: had.map((x) => ({ label: x, say: `给${gap(name(student))}排${x}` })) } : {}) };
  }
  if (!i.subject && i.teachers.length) {
    const teaches = [...new Set(ctx.people.filter((p) => i.teachers.includes(p.id)).flatMap((p) => p.subjects ?? []))], mine = [...lessons].reverse().find((e) => teachersOf(e).some((t) => i.teachers.includes(t))), had = [...new Set(lessons.flatMap((e) => e.seats.flatMap((s) => s.types)))].filter((x) => teaches.includes(x)), left = mine ? mine.seats[0].types.slice(0, 1) : had.length ? had : teaches;
    if (left.length > 1) return { heard: `给${gap(i.students.map(name).join("、"))}排${gap(i.teachers.map(name).join("、"))}的课`, groups: [], ask: "是哪一门？", choices: left.slice(0, 5).map((x) => ({ label: x, say: say(x) })) };
    if (left.length) i = { ...i, subject: left[0] };
  }
  const same = lessons.filter((e) => !i.subject || e.seats.some((s) => s.types.includes(i.subject)));
  const last = same.at(-1);
  const subject = i.subject || last?.seats[0].types[0] || "";
  if (!subject) return { heard: `给${name(student)}排课`, groups: [], ask: `${name(student)}最近没有上过课，请说一下要排什么科目。` };
  // 没点名老师：先用教过这个学生这一科的，再按最近教这一科最多的排
  const taught = same.filter((e) => e.seats.some((s) => s.types.includes(subject))).flatMap(teachersOf);
  const load = new Map<string, number>();
  for (const e of recent) if (e.seats.some((s) => s.types.includes(subject))) for (const t of teachersOf(e)) load.set(t, (load.get(t) ?? 0) + 1);
  const teachers = i.teachers.length ? i.teachers : [...new Set([...taught.reverse(), ...[...load].sort((a, b) => b[1] - a[1]).map(([t]) => t)])].filter((t) => !i.skip.includes(t) && ctx.people.some((p) => p.id === t && p.active)).slice(0, 3);
  if (!teachers.length) return { heard: `给${gap(name(student))}排${subject}`, groups: [], ask: i.skip.length ? `除了${i.skip.map(name).join("、")}，最近没有别的老师教${subject}。请指定一位老师。` : `最近没有老师教过${subject}，请指定一位老师。` };
  const minutes = i.minutes ?? (last ? (last.endsAt - last.startsAt) / MINUTE : 120);
  const from = Math.max(i.from ?? dayStart(ctx.now) + DAY, ctx.now), to = i.to ?? (i.from ?? dayStart(ctx.now) + DAY) + (i.times ? 7 * Math.max(1, Math.ceil(i.times / 3)) : 28) * DAY;
  const single = to - from <= DAY;
  const window: [number, number] = i.toStart !== null ? [i.toStart, i.toStart + minutes] : i.window ?? [600, 1260];
  const weeks = Math.max(1, Math.ceil((to - from) / (7 * DAY))), perWeek = single ? 1 : i.perWeek ?? (i.times ? Math.min(7, Math.ceil(i.times / weeks)) : null) ?? Math.max(1, past.filter((p) => p.types.includes(subject)).length);
  const drafts = (await ctx.drafts?.(from - DAY, to + DAY)) ?? [], entries = [...(await ctx.load(from - DAY, to + DAY)), ...drafts];
  const waiting = drafts.filter((e) => e.startsAt >= from && e.startsAt < to && studentsOf(e).includes(student)).length;
  const base: Ask = { students: i.students, teachers, types: [subject], kind: i.students.length > 1 ? "group" : "one", place: i.place || (last?.place ?? "文定"), minutes, perWeek, from, to, off: i.off, weekdays: single ? [] : i.days.length ? [...new Set(i.days.map(weekday))] : i.weekdays, window };
  let options = propose(base, entries, ctx.now), near = "";
  // 按说的排不开：先换一位教这科的老师，再放宽当天的时间，给最接近的
  if (!options.length && !i.teachers.length) { options = propose({ ...base, teachers: [...load].sort((a, b) => b[1] - a[1]).map(([t]) => t).filter((t) => !teachers.includes(t) && !i.skip.includes(t) && ctx.people.some((p) => p.id === t && p.active)) }, entries, ctx.now); near = "换一位老师排得开"; }
  if (!options.length) { options = propose({ ...base, window: [540, 1290] }, entries, ctx.now); near = "当天换个时间排得开"; }
  // 说了一共几节：多的不排，不够的说清楚
  if (i.times) options = options.map((o) => ({ ...o, slots: o.slots.slice(0, i.times!), missed: [] }));
  // 说了周几：哪几天没排上要点名，不能只说「有几次」
  const wanted: number[] = [];
  if (!single && !i.times && i.weekdays.length && perWeek === i.weekdays.length) for (let d = dayStart(from); d < to; d += DAY) if (i.weekdays.includes(weekday(d)) && !i.off.some(([a, b]) => d >= a && d < b)) wanted.push(d);
  // 已经固定在上的先说出来，免得加完才发现一周三节
  const had = new Map<string, number>();
  if (!single) for (const e of [...entries].sort((x, y) => weekday(x.startsAt) - weekday(y.startsAt) || minuteOfDay(x.startsAt) - minuteOfDay(y.startsAt))) if (e.startsAt >= from && e.startsAt < to && familyOf(e.kind) === "lesson" && !isCancelled(e) && studentsOf(e).includes(student)) { const k = `${WEEKDAYS[weekday(e.startsAt)]} ${clock(e.startsAt)} ${e.title}`; had.set(k, (had.get(k) ?? 0) + 1); }
  const has = [...had].filter(([, n]) => n > 1).map(([k]) => k).slice(0, 4);
  const heard = `给${gap(i.students.map(name).join("、"))}排${subject}，${single ? dayLabel(from) : `${dayLabel(from)}到${dayLabel(to - 1)}，${i.times || to - from <= 7 * DAY ? `一共 ${i.times ?? perWeek} 节` : `每周 ${perWeek} 次`}`}，每次 ${minutes / 60} 小时${i.place ? `，${i.place === "网课" ? "线上" : i.place}` : ""}${i.days.length ? `，只排${i.days.map(dayLabel).join("、")}` : i.weekdays.length && !single ? `，只排${days(i.weekdays)}` : ""}${i.skip.length ? `，不排${i.skip.map(name).join("、")}` : ""}${i.off.length ? `，避开${i.off.map(([a, b]) => `${dayLabel(a)}${b - a > DAY ? `到${dayLabel(b - DAY)}` : ""}`).join("、")}` : ""}${has.length ? `\n已经固定在上：${has.join("、")}` : ""}${waiting ? `\n草稿里已有 ${waiting} 节` : ""}`;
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
  const swap = i.type === "sub";
  let from = Math.max(i.from ?? dayStart(ctx.now), ctx.now), to = i.to ?? dayStart(ctx.now) + (i.weekdays.length ? 28 : 1) * DAY;
  const entries = await ctx.load(from - DAY, to + 16 * DAY);
  const his = entries.filter((e) => e.endsAt > from && said(i, e) && theirs(swap ? { ...i, skip: [] } : i, e) && about(i, e) && !isCancelled(e) && (swap ? familyOf(e.kind) === "lesson" && teachersOf(e).length > 0 : familyOf(e.kind) !== "block")).sort((a, b) => a.startsAt - b.startsAt);
  const teacher = i.teachers[0] ?? (his[0] ? teachersOf(his[0])[0] : "");
  // 没说哪天、今天又没课：看他最近有课的那天
  if (i.from === null && his.length && !his.some((e) => e.startsAt < to)) { from = dayStart(his[0].startsAt); to = from + DAY; }
  // 指定了谁来上课：只换课，不带上他的会
  if (i.cover && !i.meets && his.some((e) => familyOf(e.kind) === "lesson")) his.splice(0, his.length, ...his.filter((e) => familyOf(e.kind) === "lesson"));
  const cut = i.toStart === null ? null : dayStart(from) + i.toStart * MINUTE;
  const hit = his.filter((e) => e.startsAt < to && e.endsAt > (cut ?? from));
  const draft = await inDrafts(i, ctx, from, to), heard = swap ? `给${gap(i.students.map(name).join("、"))}${daysOf(i, from, to)}的课换老师` : `${name(teacher)} ${daysOf(i, from, to)}${cut ? ` ${clock(cut)} 走` : i.only.length ? "的课换人上" : "来不了"}，涉及 ${hit.length} 个日程${draft.line ? `\n${draft.line}` : ""}`;
  // 前一节定给谁代、挪到哪，会占住时间；按每节的第一个方案往下推，避免两节课都挪进同一个空档
  let world = entries;
  // 请假那几天都不能往里挪；只换一节的老师、只早走的不算整天不在
  const away = (d: number) => !swap && !i.only.length && !cut && d >= dayStart(from) && d < to && (!i.days.length || i.days.includes(d)) && (!i.weekdays.length || i.weekdays.includes(weekday(d)));
  const groups = hit.slice(0, 20).map((e) => {
    const teacher = i.teachers.find((t) => teachersOf(e).includes(t)) ?? teachersOf(e)[0];
    const title = `${dayLabel(e.startsAt)} ${span(e.startsAt, e.endsAt)} ${e.title}${studentsOf(e).length ? `，${studentsOf(e).map(name).join("、")}` : ""}`;
    // 值班值到一半走：前半段还是他，后半段换人接着值
    if (cut && e.kind === "evening" && !studentsOf(e).length && e.startsAt < cut) {
      const others = world.filter((x) => x.id !== e.id), next = i.cover ? [i.cover] : freeTeachers(ctx.people, others, cut, e.endsAt).filter((t) => !t.note && t.id !== teacher).slice(0, 3).map((t) => t.id);
      return { title, options: next.map((t) => { const rest = { ...e, id: undefined, startsAt: cut, seats: e.seats.map((s) => ({ ...s, teachers: [t], price: "", calendar: "", rid: null })) }; return { title: `${gap(name(t))}接着值到 ${clock(e.endsAt)}`, detail: `${gap(name(teacher))}值到 ${clock(cut)}，接班的单价要补`, changes: [{ op: "update" as const, id: e.id, rev: e.rev, entry: { ...e, endsAt: cut } }, { op: "create" as const, entry: withCalendar(rest, ctx.people) }], warnings: findConflicts({ ...rest, id: "" }, others) }; }).filter((o) => i.cover || !o.warnings.some((c) => c.level === "stop")) };
    }
    const ways = leaveWays(e, teacher, world, ctx.now, dayStart(e.startsAt) + DAY, ctx.people, away).filter((w) => (!swap || w.kind === "sub") && !(w.kind === "sub" && teachersOf(w.entry).some((t) => i.skip.includes(t))));
    let hold = false;
    let tail = "";
    if (i.cover) {
      // 点了名让谁代：有空就放第一个，没空直说
      const at = ways.findIndex((w) => w.kind === "sub" && teachersOf(w.entry).includes(i.cover!)), entry = withCalendar({ ...e, seats: e.seats.map((s) => ({ ...s, teachers: s.teachers.map((t) => (t === teacher ? i.cover! : t)), calendar: "" })) }, ctx.people);
      if (at >= 0) ways.splice(at, 1);
      if (findConflicts({ ...entry, id: e.id }, world.filter((x) => x.id !== e.id)).some((c) => c.level === "stop")) { tail = `，${gap(name(i.cover))}这个时间有课`; hold = true; }
      else ways.unshift({ kind: "sub", title: `${gap(name(i.cover))}代课`, detail: unusual(entry, i.cover, ctx.people) || "时间不变", entry });
    } else if (e.kind !== "evening" && familyOf(e.kind) === "lesson" && !ways.some((w) => w.kind === "sub")) tail = `，没有教${e.seats[0].types[0] ?? e.title}的老师有空`;
    if (!hold && ways[0] && (ways[0].kind === "sub" || ways[0].kind === "move")) world = world.map((x) => (x.id === e.id ? { ...e, ...ways[0].entry, id: e.id, rev: e.rev } : x));
    const rest = world.filter((x) => x.id !== e.id);
    return { title: title + tail, ...(hold ? { hold } : {}), options: ways.map((w) => ({ title: w.title, detail: w.detail, changes: [{ op: "update" as const, id: e.id, rev: e.rev, entry: w.entry }], warnings: w.kind === "sub" || w.kind === "move" ? findConflicts({ ...w.entry, id: e.id }, rest) : [] })) };
  });
  const { line, ...goto } = draft, whom = [...i.students, ...i.teachers].map(name).join("、");
  return hit.length ? { heard, groups, ...goto } : { heard: "", groups, ...goto, ask: `${gap(whom)}${daysOf(i, from, to)}${line ? `正式课表里没有课。${line}。` : "没有课，不用处理。"}` };
}

async function move(i: Intent, ctx: Ctx, name: (id: string) => string, text: string): Promise<Part> {
  if (i.every) return always(i, ctx, name, text);
  const from = i.from ?? ctx.now, to = i.to ?? dayStart(ctx.now) + 14 * DAY;
  const target = i.toDay ?? from + (i.shift ?? 0) * MINUTE;
  const entries = await ctx.load(Math.min(from, target) - DAY, Math.max(to + Math.max(i.shift ?? 0, 0) * MINUTE, target) + 2 * DAY);
  // 说的是「会」就只看会，不能拿课顶上
  const meets = /例会|会议|家长会|开会|面谈|的会/.test(text);
  const found = entries.filter((e) => (!meets || familyOf(e.kind) === "meeting") && e.startsAt >= Math.max(from, ctx.now) && e.startsAt < to && said(i, e) && !isCancelled(e) && familyOf(e.kind) !== "block"
    && theirs(i, e) && about(i, e));
  // 「课改到周四」只动课：全体例会、整晚的晚托不跟着一个人走
  const classes = !/会|晚托|值班/.test(text) ? found.filter((e) => familyOf(e.kind) === "lesson" && e.kind !== "evening") : [], hit = nthOf(i, classes.length ? classes : found), rest0 = i.from && !i.nth && classes.length ? found.length - classes.length : 0;
  const who = [...i.students, ...i.teachers].map(name).join("、");
  if (!hit.length) { const { line, ...goto } = await inDrafts(i, ctx, from, to); return { heard: "", groups: [], ...goto, ask: line ? `${gap(who)}${daysOf(i, from, to)}的课还没进课表。${line}。` : `${daysOf(i, from, to)}没有找到${gap(who)}${meets ? "还没开的会" : `还没上${classOf(i)}`}。` }; }
  const list = i.from ? hit.slice(0, 20) : hit.slice(0, 1);
  let world = entries;
  const win = i.toStart === null ? i.window : null, part = !win ? "" : win[0] >= 1080 ? "晚上" : win[0] >= 720 ? "下午" : "上午";
  const out: Part = {
    heard: `把${gap(who)}${i.days.length || i.weekdays.length || i.only.length ? `${daysOf(i, from, to)}${partOf(i)}` : ""}${meets ? "的会" : classOf(i)}${i.shift !== null ? shiftText(i.shift) : `改到${i.toDay !== null ? dayLabel(i.toDay) : "同一天"}${i.toStart !== null ? ` ${fromMinutes(i.toStart)}` : part}`}${skipText(i, name)}${rest0 ? `\n另有 ${rest0} 个晚托、会议没动，要改请单独说` : ""}`,
    groups: [],
  };
  const one = (e: Entry) => {
      const moved = e.startsAt + (i.shift ?? 0) * MINUTE, day = i.toDay ?? dayStart(moved);
      const len = e.endsAt - e.startsAt, was = minuteOfDay(moved), usual = i.toStart ?? was;
      const want = day + (win ? Math.max(win[0], Math.min(usual, win[1] - len / MINUTE)) : usual) * MINUTE;
      // 班课挪的是整节，同班的人先说出来
      const mates = i.students.length ? studentsOf(e).filter((s) => !i.students.includes(s)) : [], along = mates.length ? `${mates.map(name).join("、")}也会一起改` : "";
      const rest = world.filter((x) => x.id !== e.id);
      const options: ProposalOption[] = [];
      // 想要的时间撞了，就给前后最近的两个空
      for (const inside of win ? [true, false] : [false]) { if (options.length) break; for (let step = 0; step <= 480 && options.length < (step ? 3 : 1); step += 30) {
        for (const start of step ? [want - step * MINUTE, want + step * MINUTE] : [want]) {
          // 说了往后推，就不能给原来的或更早的
          if (start === e.startsAt || (i.shift !== null && (i.shift > 0 ? start < e.startsAt : start > e.startsAt))) continue;
          const next = { ...e, startsAt: start, endsAt: start + len };
          if (start < ctx.now || minuteOfDay(start) < 480 || dayStart(start) !== day || minuteOfDay(start) * MINUTE + len > 22 * 60 * MINUTE || (inside && (minuteOfDay(start) < win![0] || minuteOfDay(start) + len / MINUTE > win![1]))) continue;
          const warnings = findConflicts(next, rest);
          if (warnings.some((c) => c.level === "stop")) continue;
          options.push({ title: `${dayLabel(start)}${WEEKDAYS[weekday(start)]} ${span(start, start + len)}`, detail: [win && !inside ? `${dayLabel(day)}${part}没有空，这是当天最近的` : step ? (win ? "" : "想要的时间撞课，这是最近的空") : "", along].filter(Boolean).join("，"), changes: [{ op: "update", id: e.id, rev: e.rev, entry: next }], warnings });
        }
        if (!step && options.length && !win) break;
      } }
      const first = options[0]?.changes[0];
      if (i.toStart === null && first?.op === "update") world = world.map((x) => (x.id === e.id ? { ...x, ...first.entry, id: e.id } : x));
      return { title: `${e.title}，原来 ${dayLabel(e.startsAt)} ${span(e.startsAt, e.endsAt)}`, options };
  };
  // 几节连着上、一起往后推：先挪最晚的那节，前面的才有地方
  out.groups = (i.shift ?? 0) > 0 ? [...list].reverse().map(one).reverse() : list.map(one);
  // 那天有好几节又说了具体几点：是问「哪一节」，不是全改到同一个时间
  if (i.toStart !== null && out.groups.length > 1) {
    out.groups = [{ title: "是哪一节", options: out.groups.flatMap((g) => g.options.slice(0, 1).map((o) => ({ ...o, detail: `${g.title}${o.detail ? `，${o.detail}` : ""}` }))) }];
  }
  return out;
}

/** 「某某的课以后都改到周三」：接下来四周同一门课一节一节挪。有好几门就先问是哪一门 */
async function always(i: Intent, ctx: Ctx, name: (id: string) => string, text: string): Promise<Part> {
  const from = ctx.now, to = dayStart(ctx.now) + 28 * DAY, who = [...i.students, ...i.teachers].map(name).join("、");
  const entries = [...(await ctx.load(from - DAY, to + 7 * DAY)), ...((await ctx.drafts?.(from, to + 7 * DAY)) ?? [])], wd = i.toDay === null ? null : weekday(i.toDay);
  const all = entries.filter((e) => !e.id.startsWith("d_") && e.startsAt > from && e.startsAt < to && said(i, e) && !isCancelled(e) && familyOf(e.kind) === "lesson" && e.kind !== "evening" && theirs(i, e) && about(i, e));
  const kinds = [...new Map(all.map((e) => [`${WEEKDAYS[weekday(e.startsAt)]}的${e.title}`, e])).keys()];
  if (kinds.length > 1) return { heard: "", groups: [], ask: `${gap(who)}每周有几门课，改哪一门？`, choices: kinds.slice(0, 6).map((k) => ({ label: k, say: `${gap(who)}${k}${text.slice(Math.max(0, text.search(/以后|每次|每周/)))}` })) };
  const todo = all.filter((e) => wd === null || weekday(e.startsAt) !== wd).sort((a, b) => a.startsAt - b.startsAt).slice(0, 8), { line, ...goto } = await inDrafts({ ...i, only: [] }, ctx, from, to);
  if (!todo.length) return { heard: "", groups: [], ...goto, ask: all.length ? `${gap(who)}的${all[0].title}本来就在${WEEKDAYS[wd!]}。` : `接下来四周没有找到${gap(who)}的课。${line}` };
  let world = entries;
  const groups = todo.map((e) => {
    const day = wd === null ? dayStart(e.startsAt) : dayStart(e.startsAt) + (wd - weekday(e.startsAt)) * DAY, want = i.toStart ?? (i.window ? Math.max(i.window[0], Math.min(minuteOfDay(e.startsAt), i.window[1] - (e.endsAt - e.startsAt) / MINUTE)) : minuteOfDay(e.startsAt)), rest = world.filter((x) => x.id !== e.id), options: ProposalOption[] = [];
    for (let step = 0, exact = false; step <= 480 && options.length < 2 && !exact; step += 30) for (const m of step ? [want - step, want + step] : [want]) {
      const startsAt = day + m * MINUTE, next = { ...e, startsAt, endsAt: startsAt + e.endsAt - e.startsAt };
      if (options.length >= 2 || startsAt < ctx.now || m < 480 || m * MINUTE + e.endsAt - e.startsAt > 22 * 60 * MINUTE) continue;
      const warnings = findConflicts(next, rest);
      if (!warnings.some((c) => c.level === "stop")) options.push({ title: `${dayLabel(startsAt)}${WEEKDAYS[weekday(startsAt)]} ${span(startsAt, next.endsAt)}`, detail: step ? "想要的时间撞课，这是最近的空" : "", changes: [{ op: "update", id: e.id, rev: e.rev, entry: next }], warnings });
      if (!step && options.length) exact = true;
    }
    const first = options[0]?.changes[0];
    if (first?.op === "update") world = world.map((x) => (x.id === e.id ? { ...x, ...first.entry, id: e.id } : x));
    return { title: `${e.title}，原来 ${dayLabel(e.startsAt)} ${span(e.startsAt, e.endsAt)}`, options };
  });
  return { heard: `把${gap(who)}的${todo[0].title}以后都改到${wd === null ? "" : WEEKDAYS[wd]}${i.toStart !== null ? ` ${fromMinutes(i.toStart)}` : ""}，课表里还有 ${todo.length} 节${line ? `\n${line}` : ""}`, groups, ...goto };
}

/** 约会议：家长会、老师碰头。大家都空的头几个时间 */
async function meet(i: Intent, ctx: Ctx, name: (id: string) => string, all: boolean): Promise<Part> {
  const teachers = i.teachers.length ? i.teachers : all ? ctx.people.filter((p) => p.role === "teacher" && p.active).map((p) => p.id) : [], kind = i.students.length ? "parent" : teachers.length === 2 && !i.called ? "duo" : "team";
  const who = [...teachers.length > 4 ? ["全体老师"] : teachers.map(name), ...i.students.map((s) => `${gap(name(s))}家长`)].join("、"), what = kind === "parent" ? "家长会议" : kind === "duo" ? "一对一会议" : i.called ?? "会议", title = kind === "team" ? i.called ?? "" : "";
  if (!teachers.length || (kind === "team" && teachers.length < 2)) return { heard: `约${who ? `${gap(who)}开` : ""}${what}`, groups: [], ask: teachers.length ? "和谁开？" : "哪位老师参加？" };
  const minutes = i.minutes ?? RULES[kind].minutes, from = Math.max(i.from ?? dayStart(ctx.now) + DAY, ctx.now), to = i.to ?? dayStart(from) + 7 * DAY, [a, b] = i.toStart !== null ? [i.toStart, i.toStart + minutes] : i.window ?? [600, 1260];
  const entries = [...(await ctx.load(from - DAY, to + DAY)), ...((await ctx.drafts?.(from - DAY, to + DAY)) ?? [])], options: ProposalOption[] = [];
  const at = (startsAt: number) => { const entry = buildEntry({ ...blankForm(kind, startsAt), title, teachers, students: i.students, endsAt: startsAt + minutes * MINUTE }, undefined, ctx.people), warnings = findConflicts({ ...entry, id: "" }, entries); return startsAt > ctx.now && !warnings.some((c) => c.level === "stop") ? { title: `${dayLabel(startsAt)}${WEEKDAYS[weekday(startsAt)]} ${span(startsAt, entry.endsAt)}`, detail: "", changes: [{ op: "create" as const, entry }], warnings } : null; };
  const single = to - from <= DAY;
  for (let d = dayStart(from); d < to && options.length < 3; d += DAY) {
    if ((i.days.length && !i.days.includes(d)) || (i.weekdays.length && !i.weekdays.includes(weekday(d)))) continue;
    for (let m = a, got = 0; m + minutes <= b && options.length < 3 && (single || !got); m += single ? Math.max(30, minutes) : 30) { const o = at(d + m * MINUTE); if (o) { options.push(o); got++; } }
  }
  let ask = "";
  if (!options.length && i.toStart !== null) { ask = "那个时间有人有课，当天最近的空："; for (let step = 30; step <= 480 && options.length < 3; step += 30) for (const m of [i.toStart - step, i.toStart + step]) if (m >= 540 && m + minutes <= 1290 && options.length < 3) { const o = at(dayStart(from) + m * MINUTE); if (o) options.push(o); } }
  // 一个大家都空的时间都没有：给来的人最多的，写明缺谁
  if (!options.length && !ask) for (const s of meetSlots(buildEntry({ ...blankForm(kind, dayStart(from) + a * MINUTE), teachers, students: i.students, endsAt: dayStart(from) + (a + minutes) * MINUTE }, undefined, ctx.people), entries, ctx.now, Math.max(1, Math.round((to - dayStart(from)) / DAY)), 3)) {
    const left = teachers.filter((t) => !s.missing.includes(t)); if (left.length < 2 || s.missing.some((x) => i.students.includes(x))) continue;
    const entry = buildEntry({ ...blankForm(kind, s.startsAt), title, teachers: left, students: i.students, endsAt: s.startsAt + minutes * MINUTE }, undefined, ctx.people);
    options.push({ title: `${dayLabel(s.startsAt)}${WEEKDAYS[weekday(s.startsAt)]} ${span(s.startsAt, entry.endsAt)}`, detail: `缺 ${s.missing.length > 3 ? `${s.missing.length} 位` : s.missing.map(name).join("、")}`, changes: [{ op: "create", entry }], warnings: [] }); ask = "没有大家都空的时间，下面是来的人最多的：";
  }
  const heard = `约${gap(who)}开${what}，${minutes % 60 ? `${minutes} 分钟` : `${minutes / 60} 小时`}`;
  return options.length ? { heard, ...(ask ? { ask } : {}), groups: [{ title: "", options }] } : { heard, groups: [], ask: `${daysOf(i, from, to)}没有大家都空的时间。` };
}

/** 晚托是整晚一场：加人进那一晚，不另建一节 */
async function join(i: Intent, ctx: Ctx, name: (id: string) => string): Promise<Part> {
  const from = Math.max(i.from ?? dayStart(ctx.now), dayStart(ctx.now)), to = i.to ?? from + 7 * DAY, all = await ctx.load(from, to), who = [...i.students, ...i.teachers].map(name).join("、");
  const nights = new Map<string, Entry>();
  for (const e of all) if (e.kind === "evening" && !isCancelled(e) && e.startsAt >= from && e.endsAt > ctx.now && said({ ...i, only: [] }, e) && (studentsOf(e).length || !nights.has(`${dayStart(e.startsAt)}|${e.place}`))) nights.set(`${dayStart(e.startsAt)}|${e.place}`, e);
  // 没说哪天就看最近的一晚
  const list = [...nights.values()].sort((a, b) => a.startsAt - b.startsAt).filter((e, _, l) => i.from !== null || dayStart(e.startsAt) === dayStart(l[0].startsAt)), heard = `把${gap(who)}加进晚托班`;
  if (!list.length) return { heard, groups: [], ask: `${daysOf(i, from, to)}还没有晚托班，请先在课表上新建。` };
  const by = new Map<number, ProposalOption[]>();
  for (const e of list) {
    const session = sessionOf(e, all), f = formOf(e, session), kids = i.students.filter((s) => !f.students.includes(s)), duty = i.teachers.filter((t) => !f.teachers.includes(t)), times = { ...f.times };
    if (!kids.length && !duty.length) { by.set(dayStart(e.startsAt), by.get(dayStart(e.startsAt)) ?? []); continue; }
    const end = Math.max((f.endsAt - dayStart(f.startsAt)) / MINUTE, ...f.students.map((k) => timeOf(f, k)[1]));
    for (const t of duty) times[t] = i.toStart !== null ? [i.toStart, i.minutes ? i.toStart + i.minutes : Math.max(end, i.toStart + 30)] : gapFor(f);
    if (i.toStart !== null) for (const k of kids) times[k] = [i.toStart, i.minutes ? i.toStart + i.minutes : Math.max(i.toStart + 60, (f.endsAt - dayStart(f.startsAt)) / MINUTE)];
    const changes = changesOf({ ...f, students: [...f.students, ...kids], teachers: [...f.teachers, ...duty], times }, session, ctx.people), mine = new Set(session.map((x) => x.id));
    const warnings = changes.flatMap((c) => (c.op === "remove" ? [] : findConflicts({ ...c.entry, id: undefined }, all, mine)));
    by.set(dayStart(e.startsAt), [...(by.get(dayStart(e.startsAt)) ?? []), { title: `${e.place}，现在 ${f.students.length} 人`, detail: [...kids.map((k) => `${gap(name(k))}${span(dayStart(e.startsAt) + (times[k]?.[0] ?? minuteOfDay(f.startsAt)) * MINUTE, dayStart(e.startsAt) + (times[k]?.[1] ?? minuteOfDay(f.endsAt)) * MINUTE)}`), ...duty.map((t) => `${gap(name(t))}值班 ${fromMinutes(times[t][0])}–${fromMinutes(times[t][1])}，单价要补`)].join("\n"), changes, warnings }]);
  }
  if ([...by.values()].every((o) => !o.length)) return { heard: "", groups: [], ask: `${gap(who)}已经在${daysOf(i, from, to)}的晚托班里了。` };
  return { heard, groups: [...by].filter(([, o]) => o.length).map(([d, options]) => ({ title: `${dayLabel(d)} ${WEEKDAYS[weekday(d)]}`, options })) };
}

/** 只是问一句有哪些课，或者谁值班 */
async function list(i: Intent, ctx: Ctx, name: (id: string) => string, past: boolean): Promise<Part> {
  const all = !i.students.length && !i.teachers.length, from = past && i.from !== null ? i.from : Math.max(i.from ?? dayStart(ctx.now), all ? ctx.now : dayStart(ctx.now)), to = past ? Math.min(i.to ?? ctx.now, ctx.now) : i.to ?? dayStart(ctx.now) + 7 * DAY, role = i.students.length || (all && i.kinds.includes("evening")) ? "student" as const : "teacher" as const, who = [...i.students, ...i.teachers].map(name).join("、");
  const mine = (e: Entry) => said(i, e) && e.startsAt >= from && e.startsAt < to && !isCancelled(e) && familyOf(e.kind) !== "block" && (all || theirs(i, e)) && about(i, e);
  const hit = (await ctx.load(from, to)).filter(mine).sort((a, b) => a.startsAt - b.startsAt), soft = ((await ctx.drafts?.(from, to)) ?? []).filter(mine).sort((a, b) => a.startsAt - b.startsAt);
  if (!hit.length && !soft.length) return { heard: "", groups: [], ask: `${gap(who)}${daysOf(i, from, to)}没有课。` };
  const lines = [...hit.map((e) => lineOf(e, name, role)), ...soft.map((e) => `${lineOf(e, name, role)}（草稿）`)];
  return { heard: `${gap(who)}${daysOf(i, from, to)}${hit.length ? `有 ${hit.length} 个日程` : ""}${hit.length && soft.length ? "，" : ""}${soft.length ? `草稿里有 ${soft.length} 节` : ""}\n${lines.slice(0, 14).join("\n")}${lines.length > 14 ? `\n还有 ${lines.length - 14} 个` : ""}`, groups: [] };
}

/** 换上课地点：改成线上、换校区 */
async function rehome(i: Intent, ctx: Ctx, name: (id: string) => string): Promise<Part> {
  const from = Math.max(i.from ?? ctx.now, ctx.now), to = i.to ?? dayStart(ctx.now) + 14 * DAY, all = await ctx.load(from, to), who = [...i.students, ...i.teachers].map(name).join("、"), where = i.place === "网课" ? "线上" : `${i.place}校区`;
  const near = all.filter((e) => e.startsAt >= from && e.startsAt < to && said(i, e) && theirs(i, e) && !isCancelled(e) && familyOf(e.kind) !== "block" && about(i, e)), kind = i.meets ? "meeting" : "lesson", mine = (near.some((e) => familyOf(e.kind) === kind) ? near.filter((e) => familyOf(e.kind) === kind) : near).sort((a, b) => a.startsAt - b.startsAt), hit = mine.filter((e) => e.place !== i.place).slice(0, i.from === null ? 1 : 12);
  const { line, ...goto } = await inDrafts(i, ctx, from, to);
  if (!hit.length) return { heard: "", groups: [], ...goto, ask: mine.length ? `${gap(who)}${daysOf(i, from, to)}的课本来就在${where}。` : `${daysOf(i, from, to)}没有找到${gap(who)}还没上的课。${line}` };
  return { heard: `把${gap(who)}的课改到${where}${line ? `\n${line}` : ""}`, ...goto, groups: hit.map((e) => { const next = { ...e, place: i.place }, mates = studentsOf(e).filter((s) => !i.students.includes(s)); return { title: `${dayLabel(e.startsAt)}${WEEKDAYS[weekday(e.startsAt)]} ${span(e.startsAt, e.endsAt)} ${e.title}`, options: [{ title: `${e.place}改到${where}`, detail: i.students.length && mates.length ? `${mates.map(name).join("、")}也会一起改` : "", changes: [{ op: "update", id: e.id, rev: e.rev, entry: next }], warnings: findConflicts(next, all.filter((x) => x.id !== e.id)) }] }; }) };
}

const BUSY = /(?:谁|哪[位个些]?老师).{0,8}(?:最忙|最累|最闲|课最多|课最少|(?:排|课)得?太[满多])/;
/** 谁最忙：按课时排，会议和占用不算 */
async function busiest(i: Intent, ctx: Ctx, least: boolean): Promise<Proposal> {
  const from = i.from ?? dayStart(ctx.now) - weekday(ctx.now) * DAY, to = i.to ?? from + 7 * DAY, sum = new Map<string, { n: number; h: number }>();
  for (const e of await ctx.load(from, to)) if (e.startsAt >= from && e.startsAt < to && !isCancelled(e) && familyOf(e.kind) === "lesson") for (const t of teachersOf(e)) { const x = sum.get(t) ?? { n: 0, h: 0 }; sum.set(t, { n: x.n + 1, h: x.h + (e.endsAt - e.startsAt) / HOUR }); }
  const list = [...sum].sort(([, a], [, b]) => (least ? a.h - b.h : b.h - a.h)).slice(0, 6);
  return { groups: [], by: "rules", heard: list.length ? [`${dayLabel(from)}到${dayLabel(to - DAY)}，课${least ? "最少" : "最多"}的几位：`, ...list.map(([t, x]) => `${ctx.people.find((p) => p.id === t)?.name ?? t}，${Math.round(x.h * 10) / 10} 小时，${x.n} 节`)].join("\n") : "", ...(list.length ? {} : { ask: `${dayLabel(from)}到${dayLabel(to - DAY)}没有课。` }) };
}

/** 放假停课：一天一条，取消当天所有课，会议和占用不动 */
async function closed(i: Intent, ctx: Ctx): Promise<Part> {
  // 点名不动的人留着，同一节里别人的照取消
  const keep = (s: Entry["seats"][number]) => !!s.cancel || i.skip.some((x) => s.students.includes(x) || s.teachers.includes(x) || s.types.includes(x));
  const from = Math.max(i.from!, ctx.now), to = i.to!, live = (e: Entry) => !e.seats.every(keep) && e.startsAt >= from && e.startsAt < to && said(i, e, true) && !isCancelled(e) && familyOf(e.kind) === "lesson" && about(i, e), hit = (await ctx.load(from, to)).filter(live).sort((a, b) => a.startsAt - b.startsAt), soft = ((await ctx.drafts?.(from, to)) ?? []).filter(live).length;
  const by = new Map<number, Entry[]>(); for (const e of hit) by.set(dayStart(e.startsAt), [...(by.get(dayStart(e.startsAt)) ?? []), e]);
  const line = soft ? `下月草稿里还有 ${soft} 节，到「下月排课」点「放假」一起拿掉。` : "";
  if (!hit.length) return { heard: "", groups: [], ask: `${daysOf(i, from, to)}${partOf(i)}课表里没有课。${line || (monthKey(from) > monthKey(ctx.now) ? "到「下月排课」点「放假」记下来，之后起草会避开。" : "")}`, ...(monthKey(from) > monthKey(ctx.now) ? { inPlan: { month: monthKey(from), student: "" } } : {}) };
  return { heard: `${daysOf(i, from, to)}${partOf(i)}${i.only.length || i.kinds.length || i.skip.length ? "" : "停课，"}取消 ${hit.length} 节${i.kinds.map((k) => KINDS[k].label).join("、")}，会议和占用不动${i.skip.length ? `，${i.skip.map((x) => ctx.people.find((p) => p.id === x)?.name ?? x).join("、")} 的也不动` : ""}${line ? `\n${line}` : ""}`, careful: true, groups: [...by].slice(0, 14).map(([d, l]) => ({ title: `${dayLabel(d)} ${WEEKDAYS[weekday(d)]}`, options: [{ title: `取消这 ${l.length} 节，不收费`, detail: l.slice(0, 6).map((e) => [`${clock(e.startsAt)} ${e.title}`, teachersOf(e).join("、")].filter(Boolean).join("，")).join("\n") + (l.length > 6 ? `\n还有 ${l.length - 6} 节` : ""), changes: l.map((e) => ({ op: "update" as const, id: e.id, rev: e.rev, entry: { ...e, seats: e.seats.map((s) => (keep(s) ? s : { ...s, cancel: "提前取消-0%" as const })) } })), warnings: [] }] })) };
}

/** 取消会议：一场一场列出来自己选，不带上课 */
async function dropMeet(i: Intent, ctx: Ctx, name: (id: string) => string, text: string): Promise<Part> {
  const from = Math.max(i.from ?? dayStart(ctx.now), ctx.now), to = i.to ?? dayStart(ctx.now) + 7 * DAY, who = [...i.teachers, ...i.students], kind = /例会/.test(text) ? "team" : /家长/.test(text) ? "parent" : null;
  const hit = (await ctx.load(from, to)).filter((e) => familyOf(e.kind) === "meeting" && !isCancelled(e) && e.startsAt >= from && e.startsAt < to && said(i, e) && (!kind || e.kind === kind) && (!who.length || theirs(i, e))).sort((a, b) => a.startsAt - b.startsAt).slice(0, 12);
  if (!hit.length) return { heard: "", groups: [], ask: `${gap(who.map(name).join("、"))}${daysOf(i, from, to)}没有${kind ? KINDS[kind].label : "会议"}。` };
  return { heard: `${daysOf(i, from, to)}有 ${hit.length} 场会，选要取消的`, careful: true, groups: hit.map((e) => ({ title: `${dayLabel(e.startsAt)} ${span(e.startsAt, e.endsAt)} ${e.title}，${teachersOf(e).length > 4 ? `${teachersOf(e).length} 位老师` : teachersOf(e).map(name).join("、")}`, hold: true, options: [{ title: "取消这场会", detail: "", changes: [{ op: "remove" as const, id: e.id, rev: e.rev }], warnings: [] }] })) };
}

/** 取消一段时间里某个人的课。学生只取消自己的席位，同班别人照上 */
async function cancel(i: Intent, ctx: Ctx, name: (id: string) => string, sick: boolean, text: string): Promise<Part> {
  const who = [...i.students, ...i.teachers];
  // 没说哪天：「都取消」是接下来四周，不然就是最近有课的那天
  const all = i.from === null && !i.nth && /都|全|所有/.test(text), from = Math.max(i.from ?? dayStart(ctx.now), ctx.now);
  let to = i.to ?? dayStart(ctx.now) + (i.weekdays.length || all ? 28 : 14) * DAY;
  const mine = (e: Entry, s: Entry["seats"][number]) => !s.cancel && (i.students.length ? i.students.some((x) => s.students.includes(x)) && (!i.teachers.length || i.teachers.some((t) => s.teachers.includes(t))) : i.teachers.some((t) => s.teachers.includes(t))) && familyOf(e.kind) === "lesson";
  let hit = (await ctx.load(from - DAY, to)).filter((e) => e.startsAt >= from && e.startsAt < to && said(i, e, true) && !dodge(i, e) && e.seats.some((s) => mine(e, s)) && about(i, e));
  hit = nthOf(i, hit.sort((a, b) => a.startsAt - b.startsAt));
  if (i.from === null && !all && !i.weekdays.length) { to = hit.length ? dayStart(hit[0].startsAt) + DAY : dayStart(ctx.now) + DAY; hit = hit.filter((e) => e.startsAt < to); }
  const heard = `取消${gap(who.map(name).join("、"))}${/\w$/.test(who.map(name).join("")) ? "" : " "}${daysOf(i, from, to)}${partOf(i)}${classOf(i)}，共 ${hit.length} 节${skipText(i, name)}`;
  const groups = hit.slice(0, 20).map((e) => {
    const tier = i.students.length ? cancellationTier({ startMs: e.startsAt }, ctx.now, sick ? "sick" : "personal").tier : "提前取消-0%";
    const make = (t: string) => [{ op: "update" as const, id: e.id, rev: e.rev, entry: { ...e, seats: e.seats.map((s) => (mine(e, s) ? { ...s, cancel: t } : s)) } }];
    const text = (t: string) => (t.endsWith("-0%") ? "不收费" : `按规则收 ${t.split("-")[1]}`);
    const opts = e.kind === "evening" ? ["提前取消-0%"] : [...new Set([tier, "提前取消-0%"])];
    return { title: `${dayLabel(e.startsAt)} ${span(e.startsAt, e.endsAt)} ${e.title}`, options: opts.map((t) => ({ title: `取消，${text(t)}`, detail: "", changes: make(t), warnings: [] })) };
  });
  // 「取消甲周六的课，让乙休息」：乙不上甲的课，两边对不上，不能说「没有课」
  if (!hit.length && i.students.length && i.teachers.length) { const r = await cancel({ ...i, teachers: [] }, ctx, name, sick, text); if (r.groups.length) return { ...r, heard: `${r.heard}\n${gap(i.teachers.map(name).join("、"))}不上这几节，只按学生算` }; }
  // 说的那个时段没有，但当天别的时间有：告诉他，多半是差了一点
  const rest = hit.length || !i.only.length ? [] : (await ctx.load(from - DAY, to)).filter((e) => e.startsAt >= from && e.startsAt < to && said({ ...i, only: [] }, e) && !dodge(i, e) && e.seats.some((s) => mine(e, s))).slice(0, 4);
  const { line, ...goto } = await inDrafts(i, ctx, from, to);
  return hit.length ? { heard: `${heard}${line ? `\n${line}` : ""}`, groups, careful: true, ...goto } : { heard: "", groups, ...goto, ask: `${gap(who.map(name).join("、"))}${daysOf(i, from, to)}${line ? `正式课表里没有课。${line}。` : `${partOf(i)}没有要取消${classOf(i)}。`}${rest.length ? `当天有：${rest.map((e) => `${span(e.startsAt, e.endsAt)} ${e.title}`).join("、")}。` : ""}` };
}

/** 某个时间段哪些老师能上：没有课和会的都列出来，有占用或要赶校区的注明 */
async function whoIsFree(i: Intent, ctx: Ctx): Promise<Part> {
  if (i.from === null || (i.toStart === null && !i.window)) return { heard: "", groups: [], ask: "想看哪天几点？例如「周六下午 3 点到 5 点哪些老师有空」。" };
  const from = dayStart(i.from) + (i.toStart ?? i.window![0]) * MINUTE, to = i.toStart !== null ? from + (i.minutes ?? 120) * MINUTE : dayStart(i.from) + i.window![1] * MINUTE;
  const all = await ctx.load(from - DAY, to + DAY), lost = all.find((e) => i.teachers.length && e.startsAt < to && e.endsAt > from && teachersOf(e).includes(i.teachers[0]) && familyOf(e.kind) === "lesson"), need = lost?.seats[0].types[0] ?? "";
  // 要代某位老师的课：教这科的排前面，不教的注明
  const list = freeTeachers(ctx.people, all, from, to).filter((t) => !i.teachers.includes(t.id) && !i.skip.includes(t.id) && (!i.subject || t.subjects.includes(i.subject)) && (i.subject || !i.maybe.length || t.subjects.some((x) => i.maybe.includes(x)))).map((t) => (need && !t.subjects.includes(need) ? { ...t, note: [t.note, `平时不教${need}`].filter(Boolean).join("，") } : t)).sort((a, b) => Number(!!a.note) - Number(!!b.note));
  const able = list.filter((t) => t.subjects.includes(need)).length;
  return { heard: `${dayLabel(from)}${WEEKDAYS[weekday(from)]} ${span(from, to)}，${list.length} 位老师有空${need ? `，${able ? `${able} 位` : "都不"}教${need}` : ""}`, groups: [], who: { from, to, list } };
}
async function free(i: Intent, ctx: Ctx, name: (id: string) => string): Promise<Part> {
  const teacher = i.teachers[0];
  const from = i.from ?? dayStart(ctx.now), to = Math.min(i.to ?? from + 7 * DAY, from + 31 * DAY);
  const entries = (await ctx.load(from - DAY, to)).filter((e) => i.teachers.some((t) => teachersOf(e).includes(t)) && !isCancelled(e));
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
  return { heard: `${gap(i.teachers.map(name).join("、"))}${i.teachers.length > 1 ? "都有空的时间，" : ""}${daysOf(i, from, to)}${i.window ? { 540: "上午", 720: "下午", 1080: "晚上" }[i.window[0]] ?? "" : ""}${i.teachers.length > 1 ? "" : "的空档"}`, groups: [], free: { teacher, days: out } };
}
