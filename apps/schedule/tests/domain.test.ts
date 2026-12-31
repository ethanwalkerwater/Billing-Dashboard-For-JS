import { matches } from "../src/domain/pinyin";
import { countText, feeHint, monthSum } from "../src/domain/agenda";
import { draftsLike, redoChanges, seriesOf, alongWith, blankForm, buildEntry, changesOf, followChange, followersOf, foldNights, formOf, freeStarts, itemGap, moveOwn, gapFor, lastPrice, leaveWays, meetSlots, missingIn, nightOf, priced, sessionOf, settledBy, sheetText, shortTitle, tallyOf, uncovered } from "../src/domain/staff"; import { datesOf, keptDates, repeatFrom, repeatText } from "../src/domain/repeat"; import { icsOf } from "../src/domain/agenda";
import assert from "node:assert/strict";
import test from "node:test";
import { assemble, classify, feedRows, readRow, reconcile, makeSeats, reseat, rowsOf, writeRow } from "../src/domain/feishu";
import type { Row } from "../src/domain/feishu";
import { clashSpots, conflictMap, findConflicts } from "../src/domain/conflict";
import { checkPlan, draftItems, itemsOf, patternsOf, publishChanges, spreadPlan, stillAsked } from "../src/domain/plan";
import { coverFor, propose } from "../src/domain/solver";
import { ideasOf } from "../src/server/ideas";
import { mask, promptFor, readCommand, readModel } from "../src/domain/ai";
import { DAY, HOUR, at, calendarSpan, clock, dateKey, dayStart, readTime, weekday } from "../src/domain/time";
import { teachersOf } from "../src/domain/types";
import type { Change, Entry, EntryInput, Kind, Person, Plan, PlanItem } from "../src/domain/types";

test("北京时间全天排课，跨年结束时间按次日计算，拒绝误输的长课", () => {
  assert.equal(readTime("00:00"), 0);
  assert.equal(readTime("23:45"), 1425);
  assert.equal(readTime("24:00"), null);
  assert.equal(readTime("23:60"), null);
  assert.equal(readTime("00:00", 1410), 1440);
  assert.equal(readTime("24:00", 1410), 1440);
  assert.equal(readTime("0100", 1410), 1500);
  assert.equal(readTime("9:00", 600), null);
  assert.equal(calendarSpan(at("2026-12-31", "23:30"), at("2027-01-01", "01:00")), "23:30–次日 01:00");
});

let n = 0;
const row = (o: Partial<Row> & { on: string; from: string; to: string }): Row => {
  const { on, from, to, ...r } = o;
  return { rid: `rec${++n}`, startsAt: at(on, from), endsAt: at(on, to), place: "文定", teachers: ["陈老师"], students: ["s1"], types: ["IG数学"], method: "1v1", price: "800", cancel: "", promo: "", info: "", tz: null, calendar: "", ...r };
};
const people: Person[] = [
  { id: "s1", role: "student", name: "林知夏 Ann", active: true }, { id: "s2", role: "student", name: "陈一诺", active: true },
  { id: "陈老师", role: "teacher", name: "陈老师", active: true }, { id: "Chris", role: "teacher", name: "Chris", active: true },
];

test("班课一个学生一行、例会一位老师一行，拼成一个日程，写回去一个字段不差", () => {
  const rows = [
    row({ on: "2026-12-01", from: "10:00", to: "12:00", method: "1v2班课", students: ["s1"], price: "500" }),
    row({ on: "2026-12-01", from: "10:00", to: "12:00", method: "1v2班课", students: ["s2"], price: "450", cancel: "学生病假-0%" }),
    row({ on: "2026-12-02", from: "09:00", to: "10:00", method: "其他会议", types: ["例会"], students: [], teachers: ["陈老师"], price: "" }),
    row({ on: "2026-12-02", from: "09:00", to: "10:00", method: "其他会议", types: ["例会"], students: [], teachers: ["Chris"], price: "" }),
    row({ on: "2026-12-02", from: "09:00", to: "10:00", method: "其他会议", types: ["例会"], students: [], teachers: ["王老师"], price: "" }),
  ];
  const [cls, meet, ...rest] = assemble(rows);
  assert.equal(rest.length, 0);
  assert.equal(cls.kind, "group"); assert.equal(cls.seats.length, 2);
  assert.equal(meet.kind, "team"); assert.deepEqual(teachersOf(meet), ["陈老师", "Chris", "王老师"]);
  assert.deepEqual(reconcile(rows, [cls, meet]), []);
  for (const r of rows) assert.deepEqual(readRow({ record_id: r.rid, fields: writeRow(r, r) }), r);
});

test("飞书里把班课的一个学生挪走：原日程保留编号，挪走的成为另一个", () => {
  const rows = [row({ on: "2026-12-01", from: "10:00", to: "12:00", method: "班课", students: ["s1"] }), row({ on: "2026-12-01", from: "10:00", to: "12:00", method: "班课", students: ["s2"] })];
  const [before] = assemble(rows);
  const moved = rowsOf(before).map((r) => (r.students[0] === "s1" ? { ...r, startsAt: r.startsAt - HOUR, endsAt: r.endsAt - HOUR } : r));
  const after = assemble(moved, [before]);
  assert.equal(after.length, 2);
  assert.equal(new Set(after.map((e) => e.id)).size, 2);
  assert.ok(after.some((e) => e.id === before.id && e.rev === 2));
});

test("分类：学生空出是占用，家长会、咨询、刷题各归各", () => {
  const k = (types: string[], method = "", students: string[] = []) => classify({ types, method, students });
  assert.equal(k(["空出"], "", ["s1"]), "block");
  assert.equal(k(["家长会议"]), "parent");
  assert.equal(k(["申请咨询"]), "consult");
  assert.equal(k(["自习刷题（雅思）"], "", ["s1"]), "drill");
  assert.equal(k(["会计"], "", ["s1"]), "one", "「会计」不能当成会议");
  assert.equal(k(["晚托班"], "晚托班", ["s1"]), "evening");
});

test("撞课：老师学生硬拦，取消的不占，占用只提醒，换校区不到半小时提醒", () => {
  const [a] = assemble([row({ on: "2026-12-01", from: "10:00", to: "12:00" })]);
  const make = (o: Partial<Row> & { from: string; to: string }) => assemble([row({ on: "2026-12-01", ...o })])[0];
  assert.equal(findConflicts(make({ from: "11:00", to: "13:00", students: ["s2"] }), [a])[0].reason, "teacher");
  assert.equal(findConflicts(make({ from: "11:00", to: "13:00", teachers: ["Chris"] }), [a])[0].reason, "student");
  assert.equal(findConflicts(make({ from: "12:00", to: "13:00" }), [a]).length, 0, "前后紧挨不算撞");
  assert.equal(findConflicts(make({ from: "11:00", to: "13:00" }), [{ ...a, seats: a.seats.map((s) => ({ ...s, cancel: "提前取消-0%" })) }]).length, 0);
  assert.equal(findConflicts(make({ from: "12:15", to: "13:00", place: "滨江", students: ["s2"] }), [a])[0].reason, "travel");
  assert.equal(findConflicts(make({ from: "12:15", to: "13:00", place: "网课", students: ["s2"] }), [a]).length, 0);
  const off = make({ from: "00:00", to: "23:30", teachers: [], types: ["空出"], method: "" });
  assert.equal(findConflicts(make({ from: "15:00", to: "16:00" }), [off])[0].level, "warn");
  assert.equal(conflictMap([a, make({ from: "11:00", to: "13:00", students: ["s2"] })]).size, 2);
});

test("下月草稿：按最近四周的规律铺，学生空出那天跳过，班课并进已开的班", () => {
  const seen = ["2026-12-01", "2026-12-08", "2026-12-15"].flatMap((on) => [row({ on, from: "18:00", to: "20:00" })]);
  const once = row({ on: "2026-12-03", from: "10:00", to: "12:00" });
  const off = row({ on: "2027-01-12", from: "00:00", to: "23:30", types: ["空出"], method: "", teachers: [] });
  const all = assemble([...seen, once, off]);
  const p = patternsOf("s1", all, at("2026-12-26", "00:00"));
  assert.equal(p.length, 1, "只上过一次的不算规律");
  let i = 0;
  const items = draftItems(p, "2027-01", "s1", all, () => `i${++i}`);
  assert.deepEqual(items.map((x) => dateKey(x.startsAt)), ["2027-01-05", "2027-01-19", "2027-01-26"]);
  const plan: Plan = { id: "p", studentId: "s1", month: "2027-01", status: "confirmed", items, message: "", note: "", sentAt: null, repliedAt: null, rev: 1 };
  const clash = assemble([row({ on: "2027-01-05", from: "19:00", to: "20:00", students: ["s2"] })]);
  assert.equal(checkPlan(plan, clash).get("i1")?.[0].level, "stop");
  const group = { ...plan, items: [{ ...items[0], kind: "group" as const, method: "1v2班课" }] };
  const host = assemble([row({ on: "2027-01-05", from: "18:00", to: "20:00", students: ["s2"], method: "1v2班课" })]);
  assert.equal(checkPlan(group, host).size, 0);
  const [c] = publishChanges(group, host, () => "ou_1");
  assert.equal(c.change.op, "update");
  assert.equal(c.change.op === "update" && c.change.entry.seats.length, 2);
});

test("找时间：每周两次都不撞课，守住时间窗，不给过去的时间", () => {
  const busy = assemble(["2027-01-05", "2027-01-12"].map((on) => row({ on, from: "18:00", to: "20:00", students: ["s2"] })));
  const now = at("2027-01-04", "09:00");
  const opts = propose({ students: ["s1"], teachers: ["陈老师"], types: ["IG数学"], kind: "one", place: "文定", minutes: 120, perWeek: 2, from: at("2027-01-04", "00:00"), to: at("2027-02-01", "00:00"), weekdays: [1, 3], window: [1080, 1290] }, busy, now);
  assert.ok(opts.length >= 1);
  for (const o of opts) for (const s of o.slots) {
    assert.ok([1, 3].includes(weekday(s.startsAt)) && s.startsAt >= now && clock(s.startsAt) >= "18:00" && clock(s.endsAt) <= "21:30");
    assert.equal(findConflicts(s, busy).filter((c) => c.level === "stop").length, 0);
  }
});

test("老师请假：有同科老师就代课，再给一个挪开的时间", () => {
  const es = assemble([row({ on: "2027-01-05", from: "18:00", to: "20:00" }), row({ on: "2027-01-06", from: "18:00", to: "20:00", teachers: ["Chris"], students: ["s2"] })]);
  const fixes = coverFor(es[0], es, at("2027-01-04", "09:00"), at("2027-01-06", "00:00"));
  assert.deepEqual(fixes.map((f) => f.kind), ["sub", "move"]);
  assert.equal(fixes[0].label, "Chris");
  assert.ok(fixes[1].entry.startsAt >= at("2027-01-06", "00:00"));
});

test("读懂常见说法", () => {
  const now = at("2026-12-26", "10:00"); // 周六
  const read = (s: string) => readCommand(s, people, now, ["IG数学", "雅思写作"]);
  const a = read("给林知夏下个月每周二、四晚上排两小时IG数学");
  assert.deepEqual([a.type, a.students, a.weekdays, a.minutes, a.perWeek, a.subject, a.window], ["arrange", ["s1"], [1, 3], 120, 2, "IG数学", [1080, 1290]]);
  assert.equal(dateKey(a.from!), "2027-01-01");
  const b = read("Chris 下周三到下周五请假");
  assert.deepEqual([b.type, dateKey(b.from!), dateKey(b.to! - 1)], ["leave", "2026-12-30", "2027-01-01"]);
  const c = read("把陈一诺明天的课改到周一下午3点半");
  assert.deepEqual([c.type, dateKey(c.from!), dateKey(c.toDay!), c.toStart], ["move", "2026-12-27", "2026-12-28", 930]);
  assert.equal(read("陈老师下周什么时候有空").type, "free");
  assert.equal(read("按这个月的规律起草下个月课表").type, "plan");
  assert.equal(read("今天天气怎么样").type, "unknown");
  assert.equal(read("给陈一诺排一个半小时课").minutes, 90);
});

test("发给大模型的话里没有真名；模型编的代号和离谱日期都丢掉", () => {
  const now = at("2026-12-26", "10:00");
  const { masked, names } = mask("林知夏想换掉 Chris，陈一诺也是", people);
  const prompt = promptFor(masked, now, ["IG数学"]);
  for (const p of people.slice(0, 2)) assert.ok(!prompt.includes(p.name.split(" ")[0]));
  assert.ok(!prompt.includes("Chris"));
  const token = [...names].find(([, p]) => p.id === "s1")![0];
  const { intent: i } = readModel(`好的：{"type":"arrange","students":["${token}","S99"],"perWeek":99,"minutes":90,"fromDate":"1999-01-01","subject":"炼金术"}`, names, ["IG数学"], now);
  assert.deepEqual([i.type, i.students, i.perWeek, i.minutes, i.from, i.subject], ["arrange", ["s1"], null, 90, null, ""]);
  assert.equal(readModel("不会", names, [], now).intent.type, "unknown");
  assert.equal(DAY, 24 * HOUR);
});

test("改人沿用原来的飞书行：留下的学生单价和优惠不丢，换进来的接着用空出的那一行", () => {
  const [e] = assemble([row({ on: "2026-12-01", from: "10:00", to: "12:00", method: "1v2班课", students: ["s1"], price: "500", promo: "赠课" }), row({ on: "2026-12-01", from: "10:00", to: "12:00", method: "1v2班课", students: ["s2"], price: "450", cancel: "2h-50%" })]);
  const fresh = makeSeats("group", { teachers: ["Chris"], students: ["s3", "s1"], types: ["IG数学"], method: "1v2班课" });
  const [c, a] = reseat(e.seats, fresh, true);
  assert.deepEqual([a.rid, a.price, a.promo, a.teachers], [e.seats[0].rid, "500", "赠课", ["Chris"]]);
  assert.deepEqual([c.rid, c.price, c.cancel], [e.seats[1].rid, "", ""], "换进来的人不继承别人的单价和取消");
});

test("编辑表单来回一趟不丢飞书行、单价和取消档位", () => {
  const seat = (rid: string, stu: string, price: string, cancel = "") => ({ rid, teachers: ["甲"], students: [stu], types: ["AP微积分"], method: "1v2班课", price, cancel, promo: "八折", info: "", tz: null, calendar: "ou_1" });
  const e = { id: "e1", kind: "group" as const, title: "AP微积分", startsAt: 1e12, endsAt: 1e12 + 72e5, place: "文定", rev: 3, seats: [seat("r1", "s1", "400"), seat("r2", "s2", "450", "2h-50%")] };
  assert.deepEqual(buildEntry(formOf(e), e, []).seats, e.seats);
  const gone = buildEntry({ ...formOf(e), students: ["s2"] }, e, []);
  assert.deepEqual(gone.seats.map((s) => [s.rid, s.price, s.cancel]), [["r2", "450", "2h-50%"]]);
  assert.equal(missingIn({ ...formOf(e), students: [] }), "还没选学生");
});

test("AI 读得懂：谁有空、取消谁的课、学生请假", () => {
  const now = Date.parse("2026-12-23T14:20:00+08:00");
  const people = [{ id: "韩书言", role: "teacher" as const, name: "韩书言", active: true }, { id: "s1", role: "student" as const, name: "林听澜", active: true }];
  const who = readCommand("周六19点哪些老师有空", people, now);
  assert.deepEqual([who.type, dateKey(who.from!), who.toStart], ["who", "2026-12-26", 1140]);
  const span = readCommand("周六下午 3 点到 5 点谁有空", people, now);
  assert.deepEqual([span.type, span.toStart, span.minutes], ["who", 900, 120]);
  assert.equal(readCommand("取消明天韩书言的课", people, now).type, "cancel");
  assert.equal(readCommand("林听澜明天请假", people, now).type, "cancel");
  assert.equal(readCommand("韩书言明天请假", people, now).type, "leave");
});

test("新课带出上次同科的单价；格子里的科目写短；日历文件是标准时间", () => {
  const e = (day: string, title: string, price: string) => ({ id: day, rev: 1, kind: "one", title, startsAt: at(day, "15:00"), endsAt: at(day, "17:00"), place: "文定", seats: [{ rid: null, teachers: ["甲"], students: ["s1"], types: [title], method: "", price, cancel: "", promo: "", info: "", tz: null, calendar: "" }] }) as Entry;
  const all = [e("2026-12-02", "IG数学", "700"), e("2026-12-09", "IG数学", "800"), e("2026-12-16", "IG物理", "900"), e("2026-12-20", "IG数学", "")];
  assert.equal(lastPrice(all, "s1", "IG数学", at("2026-12-26", "10:00")), "800");
  assert.equal(lastPrice(all, "s1", "雅思", at("2026-12-26", "10:00")), "");
  assert.equal(shortTitle("A-Level经济"), "AL经济"); assert.equal(shortTitle("Alevel数学(M1)"), "AL数学(M1)");
  assert.match(icsOf({ ...e("2026-12-28", "IG数学", ""), teachers: ["甲", "乙"] }), /DTSTART:20261228T070000Z\r\n/);
});

test("名字后面紧跟数字也不读错", () => {
  const now = at("2026-12-26", "10:00"), read = (s: string) => readCommand(s, people, now, ["IG数学"]);
  assert.equal(read("明天给林知夏3点排两小时IG数学").toStart, 15 * 60);
  const feb = read("给林知夏2月每周二晚上排两小时IG数学");
  assert.deepEqual([dateKey(feb.from!), dateKey(feb.to! - DAY), feb.weekdays], ["2027-02-01", "2027-02-28", [1]]);
  const two = read("给林知夏和陈一诺3月每周二晚上排两小时IG数学");
  assert.deepEqual([two.students.length, dateKey(two.from!)], [2, "2027-03-01"]);
  assert.equal(read("给林知夏23月排IG数学").from, null);
  assert.match(mask("林知夏3点", people).masked, /S1 3点/);
});

test("老师来不了：有代课、挪时间、取消；申请办没办好看课表改成了什么", () => {
  const [e] = assemble([row({ on: "2026-12-29", from: "15:00", to: "17:00" })]), [c] = assemble([row({ on: "2026-12-28", from: "09:00", to: "11:00", teachers: ["Chris"], students: ["s2"] })]);
  const ways = leaveWays(e, "陈老师", [e, c], at("2026-12-26", "10:00"), at("2026-12-30", "00:00"), people);
  assert.deepEqual(ways.map((w) => w.kind), ["sub", "move", "cancel"]);
  const as = (w: (typeof ways)[number]) => settledBy({ kind: "leave", role: "teacher", personId: "陈老师" }, e, { ...e, ...w.entry, id: e.id, rev: 2 }, true);
  assert.equal(as(ways[0]), "Chris代课"); assert.match(as(ways[1])!, /改到/); assert.equal(as(ways[2]), "提前取消-0%");
  assert.equal(settledBy({ kind: "leave", role: "teacher", personId: "陈老师" }, e, e), null);
  const later = { ...e, startsAt: e.startsAt + HOUR, endsAt: e.endsAt + HOUR };
  assert.equal(settledBy({ kind: "leave", role: "student", personId: "s1" }, e, later, true), null, "学生请假，课只是挪了时间，不算办好");
  assert.equal(settledBy({ kind: "leave", role: "teacher", personId: "陈老师" }, e, later), null);
  assert.equal(settledBy({ kind: "leave", role: "student", personId: "s1" }, e, undefined), "已从课表删掉");
});

test("两位老师的课，请假的是第二位：换掉的是请假那位，不会让自己或同课老师代", () => {
  const [e] = assemble([row({ on: "2026-12-29", from: "15:00", to: "17:00", teachers: ["陈老师", "Chris"] })]), more = assemble([row({ on: "2026-12-28", from: "09:00", to: "11:00", teachers: ["王老师"], students: ["s2"] })]);
  const subs = leaveWays(e, "Chris", [e, ...more], at("2026-12-26", "10:00"), at("2026-12-30", "00:00"), people).filter((w) => w.kind === "sub");
  assert.deepEqual(subs.map((w) => w.entry.seats[0].teachers), [["陈老师", "王老师"]]);
});

test("一起上的课拆成每人一份草稿，单价各是各的", () => {
  const [g] = assemble([row({ on: "2027-01-01", from: "10:00", to: "12:00", method: "1v2班课", students: ["s1"], price: "500" }), row({ on: "2027-01-01", from: "10:00", to: "12:00", method: "1v2班课", students: ["s2"], price: "450" })]);
  assert.deepEqual(itemsOf(g).map((i) => [i.student, i.price]), [["s1", "500"], ["s2", "450"]]);
});

/** 保存以后飞书回读，拼出来还得是原来那几件 */
const viaFeishu = (list: EntryInput[]) => assemble(list.flatMap((e) => e.seats.map((s, i): Row => ({ ...s, rid: s.rid ?? `n${++n}_${i}`, startsAt: e.startsAt, endsAt: e.endsAt, place: e.place }))));
const entriesIn = (cs: Change[]) => cs.flatMap((c) => (c.op === "remove" ? [] : [c.entry]));
const brief = (es: EntryInput[]) => es.map((e) => `${e.kind} ${clock(e.startsAt)}-${clock(e.endsAt)} ${[...teachersOf(e), ...e.seats.flatMap((s) => s.students)].join("/")}`).sort();

test("晚托班：学生 17–20 点、值班老师只值一小时，各写各的行；飞书回读还是这几件，再打开还是同一晚", () => {
  const f = { ...blankForm("evening", at("2026-12-29", "17:00")), students: ["s1", "s2", "s3"], teachers: ["陈老师", "Chris"], times: { s3: [1080, 1200], 陈老师: [1140, 1200], Chris: [1020, 1140] } as Record<string, [number, number]>, prices: { 陈老师: "800", Chris: "800" } };
  const made = entriesIn(changesOf(f, [], people));
  assert.deepEqual(brief(made), ["evening 17:00-19:00 Chris", "evening 17:00-20:00 s1/s2", "evening 18:00-20:00 s3", "evening 19:00-20:00 陈老师"]);
  for (const e of made) for (const s of e.seats) { assert.deepEqual([s.types, s.method], [["晚托班"], "晚托班"], "账单只认课程类型「晚托班」"); assert.ok(!s.students.length || !s.teachers.length); }
  const back = viaFeishu(made);
  assert.deepEqual(brief(back), brief(made));
  const night = sessionOf(back.find((e) => teachersOf(e)[0] === "陈老师")!, back), again = formOf(night[0], night);
  assert.equal(night.length, 4);
  assert.deepEqual([clock(again.startsAt), clock(again.endsAt), again.times["陈老师"], again.times.s1], ["17:00", "20:00", [1140, 1200], undefined]);
  assert.deepEqual(changesOf(again, night, people), [], "没改就不写");
  // s3 也从 17 点开始：并进大家那一件，原来那件去掉；老师的行不动
  const { s3: _, ...times } = again.times, merged = changesOf({ ...again, times }, night, people);
  assert.deepEqual(merged.map((c) => c.op).sort(), ["remove", "update"]);
  assert.equal(findConflicts({ ...made.find((e) => e.seats[0].students.includes("s1"))!, seats: made.flatMap((e) => e.seats) }, assemble([row({ on: "2026-12-29", from: "18:00", to: "19:00", teachers: ["王老师"] })]))[0].level, "warn", "晚托中间去上一对一只提醒");
});

test("晚托加值班老师：默认补没人看的那段；师生写在同一行的旧记录不拆", () => {
  const f = { ...blankForm("evening", at("2026-12-29", "17:00")), students: ["s1"] };
  assert.deepEqual(gapFor(f), [1020, 1200]);
  assert.deepEqual(gapFor({ ...f, teachers: ["Chris"], times: { Chris: [1020, 1140] } }), [1140, 1200]);
  assert.deepEqual(uncovered({ ...f, teachers: ["Chris"], times: { Chris: [1080, 1140] } }), [[1020, 1080], [1140, 1200]]);
  const [old] = assemble([row({ on: "2026-12-29", from: "17:00", to: "20:00", types: ["晚托班"], method: "晚托班", teachers: ["陈老师", "Chris"] })]);
  assert.deepEqual(sessionOf(old, [old]), [old]);
  const cs = changesOf({ ...formOf(old), endsAt: old.endsAt - HOUR }, [old], people);
  assert.equal(cs.length, 1); assert.equal(entriesIn(cs)[0].seats.length, 1);
  assert.equal(priced({ ...f, teachers: ["Chris"] }, assemble([row({ on: "2026-12-22", from: "19:00", to: "20:00", types: ["晚托班"], method: "晚托班", students: [], price: "800" })])).prices.Chris, "800");
});

test("每一类新建出来，飞书回读都还是这一类", () => {
  const who: Record<Kind, [string[], string[], string]> = { one: [["Chris"], ["s1"], "IG数学"], group: [["Chris"], ["s1", "s2"], "雅思写作"], drill: [[], ["s1", "s2"], ""], evening: [["Chris"], ["s1"], ""], exam: [[], ["s1", "s2"], "雅思机考"], team: [["Chris", "陈老师", "王老师"], [], "期末安排"], duo: [["Chris", "陈老师"], [], "聊排课"], parent: [["Chris"], ["s1"], ""], consult: [["Chris"], ["s1"], "面试"], block: [[], ["s1"], "出国"] };
  for (const [kind, [teachers, students, title]] of Object.entries(who) as [Kind, [string[], string[], string]][]) {
    const f = { ...blankForm(kind, at("2026-12-29", "10:00")), teachers, students, title, info: "内容" };
    assert.equal(missingIn(f), "", kind);
    const made = entriesIn(changesOf(f, [], people));
    assert.deepEqual(brief(viaFeishu(made)), brief(made), kind);
    assert.ok(made.every((e) => e.kind === kind), `${kind} → ${made.map((e) => e.kind)}`);
  }
  assert.equal(missingIn({ ...blankForm("drill", at("2026-12-29", "10:00")), students: ["s1"] }), "", "自习可以没有老师");
  assert.equal(missingIn({ ...blankForm("duo", at("2026-12-29", "10:00")), teachers: ["Chris"] }), "要选两位老师");
});

test("重复：一周几次、隔周、每月几号或第几个周几；点掉的不排", () => {
  const first = at("2026-12-29", "00:00"), keys = (l: number[]) => l.map((d) => dateKey(d).slice(5)); // 周二
  const w = { ...repeatFrom(first, "week"), days: [1, 3], until: at("2027-01-15", "00:00") };
  assert.deepEqual(keys(datesOf(w, first)), ["12-29", "12-31", "01-05", "01-07", "01-12", "01-14"]);
  assert.deepEqual(keys(keptDates({ ...w, skip: [at("2026-12-31", "00:00")] }, first)), ["12-29", "01-05", "01-07", "01-12", "01-14"]);
  assert.deepEqual(keys(datesOf({ ...w, gap: 2 }, first)), ["12-29", "12-31", "01-12", "01-14"]);
  assert.deepEqual(keys(datesOf({ ...w, days: [0], end: "count", count: 2 }, first)), ["01-04", "01-11"], "没勾开始那天就从下一个周几算起");
  assert.deepEqual(keys(datesOf({ ...repeatFrom(at("2027-01-31", "00:00"), "month"), end: "count", count: 3 }, at("2027-01-31", "00:00"))), ["01-31", "03-31", "05-31"], "没有 31 号的月份跳过");
  assert.deepEqual(keys(datesOf({ ...repeatFrom(first, "month"), by: "nth", end: "count", count: 3 }, first)), ["12-29", "03-30", "06-29"], "第五个周二");
  assert.equal(datesOf({ ...repeatFrom(first, "day"), end: "count", count: 999 }, first).length, 60);
  assert.equal(dateKey(repeatFrom(first, "week").until), "2027-01-31", "离月底太近就排到下月底");
  assert.equal(repeatText({ ...w, days: [3, 1] }, first), "每周二、四");
});

test("改一次、后面几周跟着改：时间挪同样多，已取消的和别的时间的不动", () => {
  const es = assemble(["2026-12-01", "2026-12-08", "2026-12-15", "2026-12-22"].map((on, i) => row({ on, from: "17:00", to: "19:00", cancel: i === 2 ? "学生病假-0%" : "" })));
  const later = followersOf(es[0], es);
  assert.deepEqual(later.map((e) => dateKey(e.startsAt)), ["2026-12-08", "2026-12-22"]);
  const f = { ...formOf(es[0]), startsAt: es[0].startsAt + DAY + HOUR, endsAt: es[0].endsAt + DAY + HOUR, cancels: { s1: "2h-50%" } };
  const [c] = followChange(f, es[0], later[0], people);
  assert.ok(c.op === "update" && dateKey(c.entry.startsAt) === "2026-12-09" && clock(c.entry.startsAt) === "18:00" && c.entry.seats[0].cancel === "" && c.entry.seats[0].rid === later[0].seats[0].rid);
});

test("一晚的晚托学生合成一条，老师值班和取消的不合", () => {
  const es = assemble([row({ on: "2026-12-28", from: "16:30", to: "20:30", types: ["晚托班"], teachers: [], students: ["s1"] }), row({ on: "2026-12-28", from: "17:00", to: "20:00", types: ["晚托班"], teachers: [], students: ["s2"] }), row({ on: "2026-12-28", from: "17:00", to: "18:00", types: ["晚托班"], teachers: ["Chris"], students: [] })]);
  const [night, duty] = foldNights(es);
  assert.equal(foldNights(es).length, 2);
  assert.deepEqual([clock(night.startsAt), clock(night.endsAt), night.seats.length], ["16:30", "20:30", 2]);
  assert.equal(clock(duty.endsAt), "18:00");
});

test("撞课按处数、当天给出不撞的时间、改到达时间不把离开推过下课", () => {
  const es = assemble([row({ on: "2026-12-02", from: "10:00", to: "12:00" }), row({ on: "2026-12-02", from: "11:00", to: "13:00", students: ["s2"] }), row({ on: "2026-12-03", from: "10:00", to: "12:00" }), row({ on: "2026-12-03", from: "11:00", to: "12:00", teachers: ["Chris"] })]);
  assert.equal(conflictMap(es).size, 4); assert.deepEqual(clashSpots(conflictMap(es)).map((x) => x.length), [2, 2]);
  const e = { ...es[0], id: undefined }, got = freeStarts(e, es.slice(0, 2), at("2026-12-01", "09:00"));
  assert.equal(got.length, 4); for (const t of got) assert.equal(findConflicts({ ...e, startsAt: t, endsAt: t + 2 * HOUR }, es.slice(0, 2)).length, 0);
  assert.equal(clock(got[0]), "13:00");
  assert.deepEqual(moveOwn([1020, 1200], 0, 1080), [1080, 1200]); assert.deepEqual(moveOwn([1020, 1080], 0, 1140), [1140, 1200]); assert.deepEqual(moveOwn([1020, 1200], 1, 1140), [1020, 1140]);
  assert.deepEqual(readCommand("把周六下午陈一诺的课挪到周日上午", people, at("2026-12-02", "09:00"), []).window, [540, 720]);
});

test("家长说不行的那几节：日期、时间、老师动过就不再算没改", () => {
  const no = { ok: false, note: "考试" }, x = { startsAt: 1, endsAt: 2, teachers: ["甲"] };
  const saved = [{ id: "a", ...x, reply: no }, { id: "b", ...x, reply: no }, { id: "c", ...x, reply: { ok: true, note: "" } }];
  assert.deepEqual(stillAsked(saved, saved).map((i) => i.id), ["a", "b"]);
  assert.deepEqual(stillAsked([{ ...saved[0], startsAt: 9 }, { ...saved[1], teachers: ["乙"] }, saved[2]], saved), []);
});

test("找人能打拼音首字母，也能打名字里的字、英文名", () => {
  for (const q of ["ssy", "SS", "时雨", "mia", ""]) assert.ok(matches("宋时雨 Mia", q), q);
  for (const q of ["sy", "ssx", "江"]) assert.ok(!matches("宋时雨 Mia", q), q);
  assert.ok(matches("Emma Zhou", "emma"));
  for (const q of ["song", "songshiyu", "song shi", "shiyu"]) assert.ok(matches("宋时雨 Mia", q), q);
  assert.ok(matches("曾一", "zeng")); assert.ok(matches("吕奕", "lv")); assert.ok(!matches("宋时雨", "lin"));
});

test("请假费用每种情况都说一句：早请假明说不收费", () => {
  const now = at("2026-12-23", "10:00"), l = { kind: "one", startsAt: at("2026-12-24", "10:00") };
  assert.match(feeHint(l, now, "personal"), /不收费/);
  assert.match(feeHint({ ...l, startsAt: at("2026-12-23", "11:00") }, now, "personal"), /可能要收/);
  assert.equal(feeHint({ ...l, kind: "evening" }, now, "personal"), "");
});

test("「每周二、四到月底」读成每周两天、有截止日，不会只当成一天", () => {
  const now = at("2026-12-23", "14:20"), who: Person[] = [{ id: "s1", role: "student", name: "林知夏", active: true }];
  const read = (t: string) => { const i = readCommand(t, who, now, ["雅思写作"]); return [i.from && dateKey(i.from), i.to && dateKey(i.to - 1), i.weekdays.join(), i.minutes, i.toStart]; };
  assert.deepEqual(read("给林知夏每周二、四下午排两小时雅思写作，到月底"), [null, "2026-12-31", "1,3", 120, null]);
  assert.deepEqual(read("给林知夏排雅思写作，每周二四下午五点上，到1月底"), [null, "2027-01-31", "1,3", null, 1020]);
  assert.deepEqual(read("从1月5号开始给林知夏每周三排雅思写作到1月20号"), ["2027-01-05", "2027-01-20", "2", null, null]);
  assert.deepEqual(read("给林知夏下周二、四排雅思写作"), ["2026-12-28", "2027-01-03", "1,3", null, null]);
  assert.deepEqual(read("给林知夏周六三点排雅思写作"), ["2026-12-26", "2026-12-26", "", null, 900]);
});

test("新建时缺什么一次说全", () => {
  assert.equal(missingIn(blankForm("one", at("2026-12-29", "10:00"))), "还没选老师、科目、学生");
});

test("下月排课：改了一节，后面几周同一条安排照着改；动过的、挪出这个月的不改", () => {
  const item = (id: string, on: string, o: Partial<PlanItem> = {}): PlanItem => ({ id, kind: "one", title: "IG数学", startsAt: at(on, "18:00"), endsAt: at(on, "20:00"), place: "文定", teachers: ["陈老师"], types: ["IG数学"], method: "1v1", price: "", reply: null, entryId: null, ...o });
  const saved = [item("a", "2027-01-05"), item("b", "2027-01-12"), item("c", "2027-01-19"), item("d", "2027-01-26"), item("e", "2027-01-13")];
  const x = { ...saved[0], startsAt: at("2027-01-10", "10:00"), endsAt: at("2027-01-10", "12:00") }, now = [x, saved[1], { ...saved[2], place: "滨江" }, saved[3], saved[4]];
  assert.deepEqual(spreadPlan(now, saved, x).map((i) => [i.id, dateKey(i.startsAt), clock(i.startsAt)]), [["b", "2027-01-17", "10:00"], ["d", "2027-01-31", "10:00"]]);
  assert.deepEqual(spreadPlan(saved, saved, saved[0]), []);
});

test("晚托一行：每段几个人，哪段没人值班", () => {
  const kid = (id: string, a: string, b: string): Entry => ({ id, rev: 1, kind: "evening", title: "晚托班", place: "文定", startsAt: at("2026-12-23", a), endsAt: at("2026-12-23", b), seats: [{ teachers: [], students: [id], types: ["晚托班"], method: "", price: "", cancel: "", promo: "", info: "", tz: "", calendar: "", rid: null }] }) as unknown as Entry;
  const duty = { ...kid("t", "16:30", "19:30"), seats: [{ ...kid("t", "16:30", "19:30").seats[0], students: [], teachers: ["Grace"] }] };
  const r = nightOf([kid("a", "16:30", "20:30"), kid("b", "17:00", "21:00")], [duty]);
  assert.deepEqual(r.counts.map((c) => `${clock(c.from)}-${clock(c.to)} ${c.n}`), ["16:30-17:00 1", "17:00-20:30 2", "20:30-21:00 1"]);
  assert.deepEqual(r.gaps.map(([a, b]) => `${clock(a)}-${clock(b)}`), ["19:30-21:00"]);
  assert.equal(r.total, 2);
});

test("班课一位家长想换时间：说清会连带几位同学，请假的不算", () => {
  const seat = (id: string, cancel = "") => ({ teachers: ["陈老师"], students: [id], types: [], method: "", price: "", cancel, promo: "", info: "", tz: "", calendar: "", rid: null });
  const e = { id: "g", rev: 1, kind: "group", title: "", place: "", startsAt: 0, endsAt: 1, seats: [seat("a"), seat("b"), seat("c", "提前取消-0%")] } as unknown as Entry;
  assert.equal(alongWith(e, { kind: "move", role: "student", personId: "a" }), 1);
  assert.equal(alongWith(e, { kind: "leave", role: "student", personId: "a" }), 0);
});

test("AI：两个「下周」都从今天算；往后挪、一共几节、只说半个科目、点名代课", () => {
  const now = at("2026-12-23", "14:20"), read = (s: string) => readCommand(s, people, now, ["IG数学", "雅思写作", "雅思口语"]);
  const a = read("把陈一诺下周一的课改到下周三晚上七点");
  assert.deepEqual([dateKey(a.from!), dateKey(a.toDay!), a.toStart], ["2026-12-28", "2026-12-30", 1140]);
  assert.deepEqual(["往后挪一天", "晚半小时", "提前两个小时", "推迟一周"].map((x) => read(`陈一诺明天的课${x}`)).map((x) => [x.type, x.shift]), [["move", 1440], ["move", 30], ["move", -120], ["move", 10080]]);
  const b = read("给陈一诺加两节雅思，这周末都行");
  assert.deepEqual([b.times, b.subject, b.said, b.maybe], [2, "", "雅思", ["雅思写作", "雅思口语"]]);
  assert.equal(read("给陈一诺每周排两节IG数学").times, null);
  const c = read("Chris 今晚七点半走，陈老师顶上");
  assert.deepEqual([c.type, c.teachers.length, c.toStart, c.cover !== null && !c.teachers.includes(c.cover)], ["leave", 1, 1170, true]);
});

test("草稿：自习没有老师也能存，课没有老师不行", () => {
  assert.equal(itemGap({ kind: "drill", title: "自习", teachers: [] }), "");
  assert.equal(itemGap({ kind: "one", title: "IG数学", teachers: [] }), "IG数学还没选老师");
});

test("读懂更多说法：几个日子、排到一月底、沈老师、哪一节、以后都", () => {
  const now = at("2026-12-23", "10:00"), ps: Person[] = [{ id: "a", role: "student", name: "白予墨", active: true }, { id: "t1", role: "teacher", name: "沈知远", active: true }, { id: "t2", role: "teacher", name: "顾明澈", active: true }, { id: "t3", role: "teacher", name: "顾小北", active: true }];
  const read = (s: string) => readCommand(s, ps, now, ["IG数学"]), on = (l: number[]) => l.map(dateKey);
  assert.deepEqual(on(read("白予墨明天和周五都请假").days), ["2026-12-24", "2026-12-25"]);
  assert.deepEqual(on(read("取消白予墨1月5号、7号的课").days), ["2027-01-05", "2027-01-07"]);
  assert.equal(dateKey(read("给白予墨每周二、四晚上排IG数学，排到一月底").to! - 1), "2027-01-31");
  assert.deepEqual(read("沈老师明天请假").teachers, ["t1"]); assert.deepEqual(read("顾老师明天请假").teachers, []);
  assert.deepEqual(read("取消白予墨周五下午的课").only, [[720, 1080]]);
  const r = read("1月5到9号沈知远请假"); assert.deepEqual([dateKey(r.from!), dateKey(r.to! - 1)], ["2027-01-05", "2027-01-09"]);
  assert.ok(read("白予墨的课以后都改到周三").every);
  assert.equal(read("约沈知远和白予墨妈妈开家长会").type, "meet"); assert.equal(read("给白予墨周五的课换个老师").type, "sub"); assert.equal(read("周五晚托加上白予墨").type, "join");
});

test("改重复：存完的日子和日历上勾的一样，点开的这节没勾就挪走；共几次去掉一天往后补", () => {
  const people: Person[] = [{ id: "s1", role: "student", name: "林知夏", active: true }, { id: "陈老师", role: "teacher", name: "陈老师", active: true, subjects: ["IG数学"] }];
  const make = (id: string, on: string): Entry => ({ ...(buildEntry({ ...blankForm("one", at(on, "18:00"), { teachers: ["陈老师"], students: ["s1"] }), title: "IG数学" }, undefined, people) as Entry), id, rev: 1 });
  const e = make("a", "2026-12-24"), later = [make("b", "2026-12-31")], f = formOf(e, [e]), d = (s: string) => at(s, "00:00");
  const left = (dates: string[]) => { const r = redoChanges(f, e, [e], later, dates.map(d), people), out = new Map([e, ...later].map((x) => [x.id, x.startsAt])); r.changes.forEach((c, i) => { if (c.op === "remove") out.delete(c.id); else out.set(c.op === "update" ? c.id : `n${i}`, c.entry.startsAt); }); return [...out.values()].map((t) => dateKey(t)).sort(); };
  for (const want of [["2026-12-25"], ["2026-12-24", "2026-12-25", "2026-12-31"], ["2026-12-31"], ["2026-12-25", "2027-01-01"], ["2026-12-24"]]) assert.deepEqual(left(want), want);
  const r = { ...repeatFrom(d("2026-12-24"), "week"), end: "count" as const, count: 3, skip: [d("2026-12-31")] };
  assert.deepEqual(keptDates(r, d("2026-12-24")).map(dateKey), ["2026-12-24", "2027-01-07", "2027-01-14"]);
});

test("再点开重复课：认得出每天、每周几天、隔周；存完就是日历上勾的那几天", () => {
  const people: Person[] = [{ id: "s1", role: "student", name: "林知夏", active: true }, { id: "陈老师", role: "teacher", name: "陈老师", active: true }];
  const on = (key: string, id = key): Entry => ({ ...buildEntry({ ...blankForm("one", at(key, "20:00")), title: "雅思写作", teachers: ["陈老师"], students: ["s1"] }, undefined, people), id, rev: 1 }) as Entry;
  const rule = (...keys: string[]) => { const l = keys.map((k) => on(k)), r = seriesOf(l[0], l).rule; return `${repeatText(r, dayStart(l[0].startsAt))}|${keptDates(r, dayStart(l[0].startsAt)).map(dateKey).join()}` === `${repeatText(r, dayStart(l[0].startsAt))}|${keys.join()}` ? repeatText(r, dayStart(l[0].startsAt)) : "日子对不上"; };
  assert.equal(rule("2026-12-23"), "不重复");
  assert.equal(rule("2026-12-23", "2026-12-24", "2026-12-25", "2026-12-26", "2026-12-27", "2026-12-28", "2026-12-29", "2026-12-30"), "每天");
  assert.equal(rule("2026-12-22", "2026-12-24", "2026-12-29", "2026-12-31"), "每周二、四");
  assert.equal(rule("2026-12-02", "2026-12-16", "2026-12-30"), "每 2 周的周三");
  assert.equal(rule("2026-12-15", "2027-01-15", "2027-02-15"), "每月15号");
  // 每天 → 每周二、四：没勾的都删掉，一节不多一节不少
  const all = ["2026-12-23", "2026-12-24", "2026-12-25", "2026-12-26", "2026-12-27", "2026-12-28", "2026-12-29"].map((k) => on(k)), want = ["2026-12-24", "2026-12-29", "2026-12-31"], r = redoChanges(formOf(all[0]), all[0], [all[0]], seriesOf(all[0], all).list, want.map((k) => at(k, "00:00")), people);
  const left = new Map(all.map((e) => [e.id, dateKey(e.startsAt)])); test("北京时间全天排课，跨年结束时间按次日计算，拒绝误输的长课", () => {
  assert.equal(readTime("00:00"), 0);
  assert.equal(readTime("23:45"), 1425);
  assert.equal(readTime("24:00"), null);
  assert.equal(readTime("23:60"), null);
  assert.equal(readTime("00:00", 1410), 1440);
  assert.equal(readTime("24:00", 1410), 1440);
  assert.equal(readTime("0100", 1410), 1500);
  assert.equal(readTime("9:00", 600), null);
  assert.equal(calendarSpan(at("2026-12-31", "23:30"), at("2027-01-01", "01:00")), "23:30–次日 01:00");
});

let n = 0;
  for (const c of r.changes) if (c.op === "remove") left.delete(c.id); else left.set(c.op === "update" ? c.id : `new${n++}`, dateKey(c.entry.startsAt));
  assert.deepEqual([...left.values()].sort(), want);
  assert.equal(draftsLike(all[0], [on("2027-01-06"), on("2027-01-13")]), "1 月草稿里 2 次");
});

test("复制给家长的课表不写别的学生和单价；取消的不算进课时", () => {
  const seat = (student: string, o = {}) => ({ rid: null, teachers: ["甲"], students: [student], types: [], method: "班课", price: "700", cancel: "", promo: "", info: "", tz: null, calendar: "", ...o });
  const e = (id: string, day: string, seats: ReturnType<typeof seat>[], kind: Kind = "group"): Entry => ({ id, kind, title: "AP微积分", startsAt: at(day, "17:00"), endsAt: at(day, "19:00"), place: "文定", seats, rev: 1 });
  const all = [e("a", "2026-12-25", [seat("s1"), seat("s2")]), e("b", "2026-12-26", [seat("s1", { cancel: "提前取消-0%" })], "one")];
  const text = sheetText({ id: "s1", role: "student", name: "小安 Ann", active: true }, all, (x) => ({ s1: "小安 Ann", s2: "小宁" })[x] ?? x);
  assert.match(text, /共 1 节课/); assert.match(text, /12月25日 周五\n17:00–19:00 AP微积分，甲，文定校区/); assert.doesNotMatch(text, /小宁|700|12月26日/);
  assert.deepEqual(tallyOf(all), { lessons: 1, hours: 2, meets: 0, by: [["AP微积分", 1]] });
});

test("约会议：先给大家都空的；凑不齐就给来的人最多的，说清缺谁", () => {
  const seat = (t: string) => ({ rid: null, teachers: [t], students: [], types: [], method: "", price: "", cancel: "", promo: "", info: "", tz: null, calendar: "" });
  const e = (id: string, day: string, a: string, b: string, ...t: string[]): Entry => ({ id, kind: "team", title: "会", startsAt: at(day, a), endsAt: at(day, b), place: "文定", seats: t.map(seat), rev: 1 });
  const want = { kind: "team" as Kind, title: "碰头", startsAt: at("2026-12-28", "14:00"), endsAt: at("2026-12-28", "15:00"), place: "文定", seats: ["甲", "乙", "丙"].map(seat) };
  const all = [e("a", "2026-12-28", "09:00", "21:00", "甲"), e("b", "2026-12-29", "13:30", "15:30", "乙")], r = meetSlots(want, all, at("2026-12-28", "08:00"), 2);
  assert.deepEqual(r.map((x) => [dateKey(x.startsAt), clock(x.startsAt), x.missing]), [["2026-12-29", "12:30", []], ["2026-12-28", "14:00", ["甲"]]]);
});

test("AI 主动列事：撞课给能挪的方案；每周都上这周漏了的才提，请过假的不提；没事就不说", () => {
  const now = at("2026-12-22", "08:00"), ps = [{ id: "甲", role: "teacher", name: "甲", active: true, subjects: ["IG数学"], openId: "", calendar: "" }, { id: "s1", role: "student", name: "林知夏", active: true, subjects: [], openId: "", calendar: "" }, { id: "s2", role: "student", name: "陈一诺", active: true, subjects: [], openId: "", calendar: "" }] as unknown as Person[];
  const e = (id: string, day: string, a: string, b: string, s: string, cancel = ""): Entry => ({ id, kind: "one", title: "IG数学", startsAt: at(day, a), endsAt: at(day, b), place: "文定", seats: [{ rid: null, teachers: ["甲"], students: [s], types: ["IG数学"], method: "一对一", price: "", cancel, promo: "", info: "", tz: null, calendar: "" }], rev: 1 });
  const past = ["2026-12-02", "2026-12-09", "2026-12-16"].flatMap((d, i) => [e(`a${i}`, d, "15:00", "17:00", "s1"), e(`b${i}`, d, "18:00", "20:00", "s2")]);
  const w = (all: Entry[]) => ideasOf({ people: ps, now, all, plans: [], requests: [] }).filter((x) => x.key !== "draft");
  assert.deepEqual(w([...past, e("a9", "2026-12-23", "15:00", "17:00", "s1"), e("b9", "2026-12-23", "18:00", "20:00", "s2")]), []);
  const lost = w([...past, e("b9", "2026-12-23", "18:00", "20:00", "s2", "提前取消-0%")]);
  assert.deepEqual(lost.map((x) => [x.key, x.proposal!.groups.map((g) => [g.title, g.hold])]), [["lost", [["林知夏，IG数学", true]]]]);
  const hit = w([...past, e("a9", "2026-12-23", "15:00", "17:00", "s1"), e("b9", "2026-12-23", "16:00", "18:00", "s2")]);
  assert.equal(hit[0].key, "clash"); assert.ok(hit[0].proposal!.groups[0].options.length); assert.ok(hit[0].proposal!.groups[0].options.every((o) => !o.warnings.some((c) => c.level === "stop")));
});

test("给下游的行：读回来还是原来那一行，形状和飞书一样，空列不出现，不给总价", () => {
  const e = { id: "e1", kind: "one", title: "IG数学", startsAt: at("2026-12-28", "15:30"), endsAt: at("2026-12-28", "17:00"), place: "文定", seats: [{ rid: "recA", teachers: ["甲", "乙"], students: ["s1"], types: ["IG数学"], method: "1v1", price: "500", cancel: "学生病假-0%", promo: "", info: "", tz: null, calendar: "" }], rev: 1 } as Entry;
  const [r] = feedRows([e], () => "林知夏"), { startsAt, endsAt, place, ...seat } = readRow(r)!;
  assert.deepEqual([startsAt, endsAt, place, seat], [e.startsAt, e.endsAt, e.place, e.seats[0]]);
  assert.deepEqual([r.fields["课程时长"], r.fields["老师课程ID"], "价格优惠" in r.fields, "课程总价格" in r.fields], [1.5, "15:30-17:00｜林知夏｜IG数学｜1v1", false, false]);
});

test("手机月视图：每门课几节几小时，取消的不算；几节课能进同一个日历文件", () => {
  const l = (id: string, title: string, a: string, b: string, cancelled = false) => ({ id, title, startsAt: at("2026-12-28", a), endsAt: at("2026-12-28", b), cancelled, place: "文定", teachers: ["甲"] });
  const list = [l("1", "IG数学", "09:00", "10:30"), l("2", "雅思写作", "11:00", "13:00"), l("3", "雅思写作", "14:00", "16:00"), l("4", "IG数学", "17:00", "19:00", true)];
  assert.deepEqual(monthSum(list), [{ title: "雅思写作", n: 2, hours: 4 }, { title: "IG数学", n: 1, hours: 1.5 }]);
  const ics = icsOf(...list.slice(0, 2)); assert.equal(ics.match(/BEGIN:VEVENT/g)!.length, 2); assert.equal(ics.match(/BEGIN:VCALENDAR/g)!.length, 1);
});

test("复制课表时，草稿照实写明还没定", () => {
  const e = { id: "d", rev: 0, kind: "one", title: "IG数学", startsAt: at("2027-01-08", "17:00"), endsAt: at("2027-01-08", "19:00"), place: "文定", seats: [{ rid: null, teachers: ["甲"], students: ["s"], types: ["IG数学"], method: "1v1", price: "", cancel: "", promo: "", info: "", tz: null, calendar: "" }] } as never, p = { id: "s", role: "student", name: "乙" } as never;
  assert.match(sheetText(p, [e], (x) => x, true), /1 节课（还没定，以确认后的为准）/); assert.doesNotMatch(sheetText(p, [e], (x) => x), /还没定/);
});

test("老师这个月几节课、几个会分开数", () => {
  assert.equal(countText([{ kind: "one" }, { kind: "one" }, { kind: "team" }]), "2 节，1 个会");
  assert.equal(countText([{ kind: "duo" }]), "1 个会"); assert.equal(countText([]), "");
});
