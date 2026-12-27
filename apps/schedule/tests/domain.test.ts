import { buildEntry, formOf, lastPrice, leaveWays, missingIn, settledBy, shortTitle } from "../src/domain/staff"; import { icsOf } from "../src/domain/agenda";
import assert from "node:assert/strict";
import test from "node:test";
import { assemble, classify, readRow, reconcile, makeSeats, reseat, rowsOf, writeRow } from "../src/domain/feishu";
import type { Row } from "../src/domain/feishu";
import { conflictMap, findConflicts } from "../src/domain/conflict";
import { checkPlan, draftItems, itemsOf, patternsOf, publishChanges } from "../src/domain/plan";
import { coverFor, propose } from "../src/domain/solver";
import { mask, promptFor, readCommand, readModel } from "../src/domain/ai";
import { DAY, HOUR, at, clock, dateKey, weekday } from "../src/domain/time";
import { teachersOf } from "../src/domain/types";
import type { Entry, Person, Plan } from "../src/domain/types";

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
  const i = readModel(`好的：{"type":"arrange","students":["${token}","S99"],"perWeek":99,"minutes":90,"fromDate":"1999-01-01","subject":"炼金术"}`, names, ["IG数学"], now);
  assert.deepEqual([i.type, i.students, i.perWeek, i.minutes, i.from, i.subject], ["arrange", ["s1"], null, 90, null, ""]);
  assert.equal(readModel("不会", names, [], now).type, "unknown");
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
