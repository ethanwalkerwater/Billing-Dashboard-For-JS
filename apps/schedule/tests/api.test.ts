import assert from "node:assert/strict";
import test from "node:test";
import { createApi } from "../src/server/api";
import type { Res } from "../src/server/api";
import { FakeFeishu, MemorySnap, MemoryStore } from "../src/server/memory";
import type { Account, Deps } from "../src/server/ports";
import { hash, sign, verify } from "../src/server/token";
import { at, dateKey, minuteOfDay, weekday } from "../src/domain/time";
import { itemsOf, skippedText } from "../src/domain/plan";
import { weekAdvice } from "../src/server/weekAdvice";
import { moveSlots } from "../src/domain/staff";
import { planLabel, teachersOf } from "../src/domain/types";
import type { Entry, Person } from "../src/domain/types";

const T0 = at("2026-12-26", "10:00");
const people: Person[] = [
  { id: "s1", role: "student", name: "林知夏", active: true }, { id: "s2", role: "student", name: "陈一诺", active: true },
  { id: "陈老师", role: "teacher", name: "陈老师", openId: "ou_c", active: true }, { id: "Chris", role: "teacher", name: "Chris", active: true },
];
const account = (id: string, role: Account["role"], who: string[]): Account => ({ id, role, name: id, people: who, ver: 1, active: true, inviteHash: null, inviteUntil: 0, wx: [], feishuUid: null });

async function setup(phase: 1 | 2 | 3 = 3, more: Partial<Deps> = {}) {
  const store = new MemoryStore(), feishu = new FakeFeishu(), snap = new MemorySnap();
  let n = 0, clock = T0;
  const secret = "test";
  const deps: Deps = { store, feishu, snap, now: () => clock, newId: () => `id${++n}`, token: { sign: (s) => sign(s, secret), verify: (t) => verify(t, secret, clock), hash }, wx: async (c) => `wx_${c}`, ...more };
  store.persons = people;
  store.set.phase = phase;
  for (const a of [account("教务", "staff", []), account("陈", "teacher", ["陈老师"]), account("家长", "family", ["s1"]), account("别家", "family", ["s2"])]) store.accs.set(a.id, a);
  const lesson = (id: string, on: string, from: string, to: string, o: Record<string, unknown> = {}) => feishu.rows.set(id, { "课程类型": ["IG数学"], "老师": ["陈老师"], "老师-日历": [{ id: "ou_c" }], "学生": ["s1"], "上课时间": at(on, from), "下课时间": at(on, to), "上课地点": "文定", "课程单价": "800", "授课类型": "1v1", "临时取消": null, "价格优惠": null, "会议信息": null, "时差": null, ...o });
  for (const [i, d] of ["2026-12-08", "2026-12-15", "2026-12-22", "2026-12-29"].entries()) lesson(`rA${i}`, d, "18:00", "20:00");
  lesson("rB1", "2026-12-30", "10:00", "12:00", { "授课类型": "1v2班课" }); lesson("rB2", "2026-12-30", "10:00", "12:00", { "授课类型": "1v2班课", "学生": ["s2"], "课程单价": "600" });
  lesson("rM1", "2026-12-28", "09:00", "10:00", { "课程类型": ["例会"], "学生": [], "授课类型": "其他会议", "课程单价": null });
  const api = createApi(deps);
  const call = (who: string, method: string, path: string, body?: unknown): Promise<Res> => {
    const [p, q] = path.split("?");
    return api.handle({ method, path: p, query: Object.fromEntries(new URLSearchParams(q)), body, token: sign({ a: who, v: 1, exp: clock + 1e9 }, secret) });
  };
  await call("教务", "POST", "/sync/pull", { month: "2026-12" });
  const month = async (m = "2026-12") => ((await call("教务", "GET", `/entries?month=${m}`)).body as { entries: Entry[] }).entries;
  return { store, feishu, snap, call, month, api, tick: (ms: number) => { clock += ms; } };
}
const err = (r: Res) => (r.body as { error: string }).error;

test("老师和家长只看到自己的，拿不到单价、取消档位和别的学生", async () => {
  const { call } = await setup();
  const family = JSON.stringify((await call("家长", "GET", "/entries?month=2026-12")).body);
  assert.ok(family.includes("IG数学"));
  for (const secret of ["\"800\"", "\"600\"", "price", "cancel\"", "陈一诺", "s2", "例会", "rB2"]) assert.ok(!family.includes(secret), secret);
  const teacher = JSON.stringify((await call("陈", "GET", "/entries?month=2026-12")).body);
  assert.ok(teacher.includes("陈一诺") && teacher.includes("例会"));
  for (const secret of ["\"800\"", "\"600\"", "price", "calendar"]) assert.ok(!teacher.includes(secret), secret);
  for (const [m, p, b] of [["POST", "/changes", { changes: [] }], ["GET", "/people"], ["POST", "/ai", { text: "x" }], ["GET", "/logs"], ["POST", "/settings", { phase: 3 }], ["POST", "/sync/pull", { month: "2026-12" }], ["POST", "/plans/publish", {}], ["POST", "/invites", {}], ["POST", "/undo", {}]] as const) {
    assert.equal((await call("陈", m, p, b)).status, 403, p); assert.equal((await call("家长", m, p, b)).status, 403, p);
  }
});

test("看课表不碰数据库，每次只读一次月快照", async () => {
  const { call, store, snap } = await setup();
  const read = snap.get.bind(snap);
  let reads = 0;
  snap.get = async (key) => { if (key === "m:2026-12") reads++; return read(key); };
  await call("家长", "GET", "/entries?month=2026-12");
  const before = store.reads;
  for (const who of ["家长", "陈", "教务"]) await call(who, "GET", "/entries?month=2026-12");
  assert.equal(store.reads, before);
  assert.equal(reads, 4);
});

test("改时间：先写飞书再落库，只写变了的字段；重发不重复", async () => {
  const { call, month, feishu } = await setup();
  const e = (await month()).find((x) => x.seats[0].rid === "rA3")!;
  const body = { requestId: "req-00000001", changes: [{ op: "update", id: e.id, rev: e.rev, entry: { ...e, startsAt: at("2026-12-29", "15:00"), endsAt: at("2026-12-29", "17:00") } }] };
  assert.equal((await call("教务", "POST", "/changes", body)).status, 200);
  assert.equal(feishu.rows.get("rA3")!["上课时间"], at("2026-12-29", "15:00"));
  assert.equal(feishu.rows.get("rA3")!["课程单价"], "800");
  const writes = feishu.writes;
  assert.equal((await call("教务", "POST", "/changes", body)).status, 200);
  assert.equal(feishu.writes, writes);
  assert.equal((await call("教务", "POST", "/changes", { ...body, requestId: "req-00000002" })).status, 409, "旧版本不能覆盖");
});

test("新建班课：一个学生一行，拿到 record_id 才算成功；飞书断了能用同一个编号接着做", async () => {
  const { call, month, feishu } = await setup();
  const seat = (s: string) => ({ rid: null, teachers: ["Chris"], students: [s], types: ["雅思"], method: "1v2班课", price: "500", cancel: "", promo: "", info: "", tz: null, calendar: "" });
  const body = { requestId: "req-00000009", changes: [{ op: "create", entry: { kind: "group", title: "雅思", startsAt: at("2026-12-31", "10:00"), endsAt: at("2026-12-31", "12:00"), place: "文定", seats: [seat("s1"), seat("s2")] } }] };
  feishu.failOn = "create";
  assert.equal((await call("教务", "POST", "/changes", body)).status, 500);
  assert.ok(!(await month()).some((e) => e.title === "雅思"));
  const size = feishu.rows.size;
  assert.equal((await call("教务", "POST", "/changes", body)).status, 200);
  assert.equal(feishu.rows.size, size + 2);
  const made = (await month()).find((e) => e.title === "雅思")!;
  assert.ok(made.seats.every((s) => s.rid?.startsWith("rec")));
  assert.deepEqual(((await call("教务", "POST", "/sync/check", { month: "2026-12" })).body as { diffs: unknown[] }).diffs, []);
});

test("撞课不保存；提醒类要确认；飞书里刚被改过就停下并换成最新", async () => {
  const { call, month, feishu } = await setup();
  const e = (await month()).find((x) => x.seats[0].rid === "rA3")!;
  const to = (from: string, end: string, place = "文定") => ({ op: "update", id: e.id, rev: e.rev, entry: { ...e, place, startsAt: at("2026-12-30", from), endsAt: at("2026-12-30", end) } });
  const hit = await call("教务", "POST", "/changes", { requestId: "req-aaaaaaa1", changes: [to("11:00", "13:00")] });
  assert.equal(hit.status, 409); assert.match(err(hit), /撞/);
  const warn = await call("教务", "POST", "/changes", { requestId: "req-aaaaaaa2", changes: [to("12:10", "14:00", "滨江")] });
  assert.equal((warn.body as { confirm: boolean }).confirm, true);
  feishu.rows.get("rA3")!["课程单价"] = "900";
  const drift = await call("教务", "POST", "/changes", { requestId: "req-aaaaaaa3", changes: [to("14:00", "16:00")] });
  assert.match(err(drift), /飞书里被改过/);
  assert.equal((await month()).find((x) => x.id === e.id)!.seats[0].price, "900");
  assert.equal(feishu.rows.get("rA3")!["上课时间"], at("2026-12-29", "18:00"));
});

test("飞书里手工改、删、加，事件一来新课表跟上，对账没有差异", async () => {
  const { api, call, month, feishu } = await setup();
  feishu.rows.get("rB2")!["上课时间"] = at("2026-12-30", "09:00");
  feishu.rows.delete("rA3");
  feishu.rows.set("rN", { ...feishu.rows.get("rA0")!, "上课时间": at("2026-12-31", "18:00"), "下课时间": at("2026-12-31", "20:00") });
  await api.onFeishuChange(["rB2", "rA3", "rN"]);
  const es = await month();
  assert.ok(!es.some((e) => e.seats.some((s) => s.rid === "rA3")));
  assert.ok(es.some((e) => e.seats[0].rid === "rN"));
  assert.equal(es.filter((e) => e.kind === "group").length, 2);
  assert.deepEqual(((await call("教务", "POST", "/sync/check", { month: "2026-12" })).body as { diffs: unknown[] }).diffs, []);
});

test("下月草稿：起草、发、家长回、发布；发布前飞书一行都不多", async () => {
  const { call, feishu, month } = await setup(2);
  const size = feishu.rows.size;
  assert.equal(((await call("教务", "POST", "/plans/draft", { month: "2027-01", students: ["s1"] })).body as { made: number }).made, 1);
  const plans = async (who: string) => ((await call(who, "GET", "/plans?month=2027-01")).body as { plans: { id: string; rev: number; status: string; items: { id: string }[] }[] }).plans;
  assert.equal((await plans("家长")).length, 0, "没发的家长看不到");
  let [p] = await plans("教务");
  assert.equal(p.items.length, 4);
  assert.equal((await call("教务", "POST", "/plans/send", { id: p.id, rev: p.rev })).status, 200);
  assert.equal((await plans("别家")).length, 0);
  [p] = await plans("家长");
  assert.ok(!JSON.stringify(p).includes("price"));
  assert.equal((await call("别家", "POST", "/plans/reply", { id: p.id, rev: p.rev })).status, 404);
  assert.equal((await call("家长", "POST", "/plans/reply", { id: p.id, rev: p.rev, notes: {} })).status, 200);
  [p] = await plans("教务");
  assert.equal(p.status, "confirmed");
  assert.equal(feishu.rows.size, size);
  const body = { id: p.id, rev: p.rev, requestId: "pub-00000001" };
  assert.equal((await call("教务", "POST", "/plans/publish", body)).status, 200);
  assert.equal((await call("教务", "POST", "/plans/publish", body)).status, 200);
  assert.equal(feishu.rows.size, size + 4);
  assert.equal((await month("2027-01")).length, 4);
});

test("请假：老师家长只提交，档位按提交那一刻；教务处理完课表才变", async () => {
  const { call, month, feishu, tick } = await setup();
  const e = (await month()).find((x) => x.seats[0].rid === "rA3")!;
  assert.equal((await call("别家", "POST", "/requests", { entryId: e.id })).status, 404);
  tick(at("2026-12-29", "17:00") - T0);
  assert.equal((await call("家长", "POST", "/requests", { entryId: e.id, kind: "leave", reason: "personal", note: "发烧" })).status, 200);
  assert.equal((await call("家长", "POST", "/requests", { entryId: e.id })).status, 409);
  const [r] = ((await call("教务", "GET", "/requests")).body as { requests: { id: string; tier: string; entry: Entry }[] }).requests;
  assert.equal(r.tier, "2h-50%");
  assert.equal(feishu.rows.get("rA3")!["临时取消"], null);
  const changes = [{ op: "update", id: e.id, rev: e.rev, entry: { ...e, seats: e.seats.map((s) => ({ ...s, cancel: r.tier })) } }];
  assert.equal((await call("教务", "POST", "/requests/resolve", { id: r.id, status: "done", changes, requestId: "res-00000001" })).status, 200);
  assert.equal(feishu.rows.get("rA3")!["临时取消"], "2h-50%");
});

test("AI 只提议不动课表；撤回能回到原样", async () => {
  const { call, month, feishu } = await setup();
  const size = feishu.rows.size, writes = feishu.writes;
  const { proposal } = (await call("教务", "POST", "/ai", { text: "给林知夏下个月每周二、四晚上排两小时IG数学" })).body as { proposal: { groups: { options: { changes: unknown[] }[] }[] } };
  assert.ok(proposal.groups[0].options[0].changes.length >= 7);
  assert.equal(feishu.writes, writes); assert.equal(feishu.rows.size, size);
  const done = await call("教务", "POST", "/changes", { requestId: "ai-000000001", via: "ai", changes: proposal.groups[0].options[0].changes });
  assert.equal(done.status, 200, err(done));
  const e = (await month()).find((x) => x.seats[0].rid === "rA3")!;
  await call("教务", "POST", "/changes", { requestId: "req-bbbbbbb1", changes: [{ op: "update", id: e.id, rev: e.rev, entry: { ...e, seats: e.seats.map((s) => ({ ...s, cancel: "提前取消-0%" })) } }] });
  const [log] = ((await call("教务", "GET", "/logs")).body as { logs: { id: string }[] }).logs;
  assert.equal((await call("教务", "POST", "/undo", { id: log.id })).status, 200);
  assert.equal(feishu.rows.get("rA3")!["临时取消"], null);
});

test("按步切换：没对过账不能往下走；只看的时候不能改", async () => {
  const { call, month, feishu } = await setup(1);
  const [e] = await month();
  assert.equal((await call("教务", "POST", "/changes", { requestId: "req-ccccccc1", changes: [{ op: "remove", id: e.id, rev: e.rev }] })).status, 409);
  assert.equal((await call("教务", "POST", "/settings", { phase: 2 })).status, 409);
  await call("教务", "POST", "/sync/check", { month: "2026-12" });
  assert.equal((await call("教务", "POST", "/settings", { phase: 2 })).status, 409, "下月也要对账");
  await call("教务", "POST", "/sync/pull", { month: "2027-01" });
  await call("教务", "POST", "/sync/check", { month: "2027-01" });
  assert.equal((await call("教务", "POST", "/settings", { phase: 3 })).status, 409, "不能跳阶段");
  assert.equal((await call("教务", "POST", "/settings", { phase: 2 })).status, 200);
  feishu.rows.get("rA1")!["课程单价"] = "1";
  await call("教务", "POST", "/sync/check", { month: "2026-12" });
  assert.equal((await call("教务", "POST", "/settings", { phase: 3 })).status, 409, "有差异不能切");
});

test("名单同步：没登记的老师也能选到", async () => {
  const { call, feishu, store } = await setup();
  feishu.roster = people.filter((p) => p.id !== "陈老师");
  assert.equal((await call("教务", "POST", "/sync/people")).status, 200);
  assert.ok(store.persons.some((p) => p.id === "陈老师" && p.role === "teacher"));
});

test("老师请假：多人会议照开、少一个人；一对一能取消；几处一次改完", async () => {
  const { call, month, feishu } = await setup();
  feishu.rows.set("rM2", { ...feishu.rows.get("rM1")!, "老师": ["Chris"] });
  await call("教务", "POST", "/sync/pull", { month: "2026-12" });
  const { proposal } = (await call("教务", "POST", "/ai", { text: "陈老师 12月28日到12月29日请假" })).body as { proposal: { groups: { title: string; options: { title: string; changes: unknown[] }[] }[] } };
  assert.equal(proposal.groups.length, 2);
  const [meet, one] = proposal.groups;
  const changes = [...meet.options[0].changes, ...one.options.find((o) => o.title === "取消这节")!.changes];
  const r = await call("教务", "POST", "/changes", { requestId: "ai-000000077", via: "ai", changes });
  assert.equal(r.status, 200, err(r));
  assert.ok(!feishu.rows.has("rM1") && feishu.rows.has("rM2"), "只去掉请假老师那一行");
  assert.equal(feishu.rows.get("rA3")!["临时取消"], "提前取消-0%");
  assert.equal((await month()).filter((e) => e.kind === "team" || e.kind === "duo").length, 1);
});

test("课表没变只回标记，变了才重发", async () => {
  const { call } = await setup();
  const first = (await call("教务", "GET", "/entries?month=2026-12")).body as { entries: Entry[]; stamp: string };
  const again = (await call("教务", "GET", `/entries?month=2026-12&have=${first.stamp}`)).body as { same?: boolean; entries?: unknown };
  assert.equal(again.same, true); assert.equal(again.entries, undefined);
  const e = first.entries[0];
  assert.equal((await call("教务", "POST", "/changes", { requestId: "stamp-0001", allowWarn: true, changes: [{ op: "update", id: e.id, rev: e.rev, entry: { ...e, place: "滨江" } }] })).status, 200);
  assert.ok(((await call("教务", "GET", `/entries?month=2026-12&have=${first.stamp}`)).body as { entries?: unknown }).entries);
});

test("一次改几个可以一起撤回", async () => {
  const { call, month } = await setup();
  const two = (await month()).filter((e) => e.startsAt > at("2026-12-24", "00:00")).slice(0, 2);
  const r = await call("教务", "POST", "/changes", { requestId: "batch-0001", allowWarn: true, changes: two.map((e) => ({ op: "update", id: e.id, rev: e.rev, entry: { ...e, seats: e.seats.map((s) => ({ ...s, cancel: "提前取消-0%" })) } })) });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal((await call("教务", "POST", "/undo", { ids: (r.body as { logs: string[] }).logs })).status, 200);
  const after = await month();
  for (const e of two) assert.deepEqual(after.find((x) => x.id === e.id)!.seats, e.seats);
});

test("有撞课的草稿发不出去；不同意要写原因；申请可以自己撤回", async () => {
  const { call, month } = await setup();
  const e = (await month()).find((x) => x.kind === "one" && x.startsAt > at("2026-12-24", "00:00"))!;
  const stu = e.seats[0].students[0];
  await call("教务", "POST", "/plans/draft", { month: "2026-12", students: [stu], empty: true });
  const plan = ((await call("教务", "GET", "/plans?month=2026-12")).body as { plans: { id: string; rev: number }[] }).plans[0];
  const other = (await month()).find((x) => x.id !== e.id && x.seats[0].teachers.length && !x.seats[0].students.includes(stu) && x.startsAt > at("2026-12-24", "00:00")) ?? e;
  const item = { kind: "one", title: "IG数学", startsAt: other.startsAt, endsAt: other.endsAt, place: other.place, teachers: other.seats[0].teachers, types: ["IG数学"], method: "1v1", price: "800" };
  const saved = (await call("教务", "PUT", "/plans", { id: plan.id, rev: plan.rev, items: [item] })).body as { plan: { rev: number } };
  assert.equal((await call("教务", "POST", "/plans/send", { id: plan.id, rev: saved.plan.rev })).status, 409);
  const mine = (await month()).find((x) => x.seats.some((s) => s.students.includes("s1")) && x.startsAt > at("2026-12-28", "00:00"))!;
  const ask = async () => ((await call("家长", "POST", "/requests", { entryId: mine.id, kind: "leave", reason: "sick" })).body as { request: { id: string } }).request.id;
  const id = await ask();
  assert.equal((await call("教务", "POST", "/requests/resolve", { id, status: "rejected", reply: "" })).status, 400);
  assert.equal((await call("别家", "POST", "/requests/withdraw", { id })).status, 404);
  assert.equal((await call("家长", "POST", "/requests/withdraw", { id })).status, 200);
  assert.notEqual(await ask(), id);
});

test("AI 排下个月的课进草稿，不进正式课表；改过已发的草稿，家长看到的是在调整", async () => {
  const { call, feishu } = await setup();
  const size = feishu.rows.size;
  const { proposal } = (await call("教务", "POST", "/ai", { text: "给林知夏下个月每周二、四晚上排两小时IG数学" })).body as { proposal: { plan?: { students: string[]; month: string }; groups: { options: { changes: { entry: Entry }[] }[] }[] } };
  assert.deepEqual(proposal.plan, { students: ["s1"], month: "2027-01" });
  const items = proposal.groups[0].options[0].changes.flatMap((c) => itemsOf(c.entry));
  type P = { id: string; rev: number; status: string; sentAt: number | null; items: { id: string }[] };
  const { plans: [plan] } = (await call("教务", "POST", "/plans/add", { month: proposal.plan!.month, items })).body as { plans: P[] };
  assert.equal(plan.items.length, items.length); assert.equal(feishu.rows.size, size);
  const again = (await call("教务", "POST", "/ai", { text: "给林知夏下个月每周二、四晚上排两小时IG数学" })).body as { proposal: typeof proposal };
  assert.ok(!again.proposal.groups[0]?.options[0]?.changes.some((c) => items.some((i) => i.startsAt < c.entry.endsAt && i.endsAt > c.entry.startsAt)), "草稿占了的时间不再排");
  const sent = ((await call("教务", "POST", "/plans/send", { id: plan.id, rev: plan.rev })).body as { plan: P }).plan;
  const edited = (await call("教务", "PUT", "/plans", { id: sent.id, rev: sent.rev, items: sent.items.slice(1) })).body as { plan: P };
  assert.equal(planLabel(edited.plan as never), "改了没发");
  const [seen] = ((await call("家长", "GET", "/plans?month=2027-01")).body as { plans: P[] }).plans;
  assert.equal(seen.status, "adjusting"); assert.equal(seen.items.length, 0);
  assert.equal((await call("家长", "POST", "/plans/reply", { id: seen.id, rev: seen.rev })).status, 404);
});

test("发布草稿和处理申请都能撤回，回到动手之前的样子", async () => {
  const { call, feishu, month } = await setup();
  const size = feishu.rows.size;
  await call("教务", "POST", "/plans/draft", { month: "2027-01", students: ["s1"] });
  type P = { id: string; rev: number; status: string; items: { entryId: string | null }[] };
  const plan = async () => ((await call("教务", "GET", "/plans?month=2027-01")).body as { plans: P[] }).plans[0];
  let p = await plan();
  await call("教务", "POST", "/plans/send", { id: p.id, rev: p.rev }); p = await plan();
  assert.equal((await call("教务", "POST", "/plans/publish", { id: p.id, rev: p.rev, requestId: "pub-before-confirm" })).status, 409);
  await call("家长", "POST", "/plans/reply", { id: p.id, rev: p.rev, notes: {} }); p = await plan();
  const { logs } = (await call("教务", "POST", "/plans/publish", { id: p.id, rev: p.rev, requestId: "pub-undo-01" })).body as { logs: string[] };
  assert.equal(feishu.rows.size, size + 4);
  assert.equal((await call("教务", "POST", "/undo", { ids: logs, plan: p.id })).status, 200);
  assert.equal(feishu.rows.size, size); assert.equal((await month("2027-01")).length, 0);
  p = await plan();
  assert.equal(p.status, "confirmed"); assert.ok(p.items.every((i) => !i.entryId));

  const e = (await month()).find((x) => x.seats[0].rid === "rA3")!;
  await call("家长", "POST", "/requests", { entryId: e.id, kind: "leave", reason: "sick" });
  type R = { id: string; status: string; result?: string };
  const req = async () => ((await call("教务", "GET", "/requests")).body as { requests: R[] }).requests[0];
  const changes = [{ op: "update", id: e.id, rev: e.rev, entry: { ...e, seats: e.seats.map((s) => ({ ...s, cancel: "学生病假-0%" })) } }];
  const done = (await call("教务", "POST", "/requests/resolve", { id: (await req()).id, status: "done", changes, requestId: "res-undo-01" })).body as { logs: string[] };
  assert.equal((await req()).result, "学生病假-0%");
  assert.equal((await call("教务", "POST", "/undo", { ids: done.logs, requests: [(await req()).id] })).status, 200);
  assert.equal((await req()).status, "open"); assert.equal(feishu.rows.get("rA3")!["临时取消"], null);
});

test("课在别处改好了，对应的申请自动办结；撤回时一起回来", async () => {
  const { call, month } = await setup();
  const e = (await month()).find((x) => x.seats[0].rid === "rA3")!, teacher = e.seats[0].teachers[0];
  type R = { id: string; status: string; result?: string };
  const req = async () => ((await call("教务", "GET", "/requests")).body as { requests: R[] }).requests[0];
  await call("家长", "POST", "/requests", { entryId: e.id, kind: "move", note: "晚一天" });
  const price = await call("教务", "POST", "/changes", { requestId: "settle-01", allowWarn: true, changes: [{ op: "update", id: e.id, rev: e.rev, entry: { ...e, seats: e.seats.map((s) => ({ ...s, price: "999" })) } }] });
  assert.equal(price.status, 200, err(price)); assert.equal((await req()).status, "open", "没动时间，不算办好");
  const now = (await month()).find((x) => x.id === e.id)!, day = 5 * 24 * 3600e3;
  const r = await call("教务", "POST", "/changes", { requestId: "settle-02", via: "ai", allowWarn: true, changes: [{ op: "update", id: e.id, rev: now.rev, entry: { ...now, startsAt: now.startsAt + day, endsAt: now.endsAt + day } }] });
  assert.equal(r.status, 200, err(r));
  const { closed, logs } = r.body as { closed: string[]; logs: string[] };
  assert.equal(closed.length, 1); assert.match((await req()).result!, /改到/);
  const mine = ((await call("家长", "GET", "/requests")).body as { requests: R[] }).requests[0];
  assert.equal(mine.status, "done"); assert.ok(!("result" in mine));
  assert.equal((await call("教务", "POST", "/undo", { ids: logs, requests: closed })).status, 200);
  assert.equal((await req()).status, "open"); assert.ok(teacher);
});

test("第 1 步只有教务能进：老师和家长登不进来、发不了邀请，也点不到会写飞书的步骤", async () => {
  const { call, api, store } = await setup(1, { staffOnly: true, maxPhase: 1 });
  store.accs.set("旧家长", { ...account("旧家长", "family", ["s1"]), wx: ["wx_old"], inviteHash: hash("ABCD2345"), inviteUntil: T0 + 1e9 });
  for (const who of ["陈", "家长"]) assert.equal((await call(who, "GET", "/entries?month=2026-12")).status, 403, who);
  assert.equal((await call("", "POST", "/login/wx", { wxCode: "old" })).status, 403);
  assert.equal((await call("", "POST", "/login/wx-apply", { name: "测试", wxCode: "new" })).status, 403);
  assert.deepEqual(store.accs.get("旧家长")!.wx, ["wx_old"], "没放行就不绑新微信");

  await assert.rejects(api.feishuLogin("u1", "陈老师", "teacher", ["陈老师"]), /内部试用/);
  assert.ok(![...store.accs.values()].some((a) => a.feishuUid === "u1"));
  assert.equal((await api.feishuLogin("u2", "教务二", "staff", [])).status, 200);
  assert.equal(((await call("教务", "POST", "/sync/check", { month: "2026-12" })).body as { diffs: unknown[] }).diffs.length, 0);
  assert.match(err(await call("教务", "POST", "/settings", { phase: 2 })), /还没开放/);
});

test("没从飞书读过的月份说得出来，读完就算数，哪怕那个月没有课", async () => {
  const { call } = await setup();
  type R = { stamp: string; syncedAt: number | null; same?: boolean };
  const before = (await call("教务", "GET", "/entries?month=2027-01")).body as R;
  assert.equal(before.syncedAt, null);
  await call("教务", "POST", "/sync/pull", { month: "2027-01" });
  const after = (await call("教务", "GET", `/entries?month=2027-01&have=${before.stamp}`)).body as R;
  assert.ok(after.syncedAt && !after.same);
});

test("同一节课老师和学生都提了申请：批了一条，另一条跟着办结，记录里还是当时那节课", async () => {
  const { call, month } = await setup();
  const e = (await month()).find((x) => x.seats[0].rid === "rA3")!;
  await call("家长", "POST", "/requests", { entryId: e.id, kind: "leave", reason: "sick" });
  await call("陈", "POST", "/requests", { entryId: e.id, kind: "move", note: "晚一点" });
  type R = { id: string; status: string; result?: string; about: string; role: string };
  const all = async () => ((await call("教务", "GET", "/requests")).body as { requests: R[] }).requests;
  const leave = (await all()).find((r) => r.role === "student")!, changes = [{ op: "update", id: e.id, rev: e.rev, entry: { ...e, seats: e.seats.map((s) => ({ ...s, cancel: "学生病假-0%" })) } }];
  const done = (await call("教务", "POST", "/requests/resolve", { id: leave.id, status: "done", changes, requestId: "both-req-01" })).body as { logs: string[]; closed: string[] };
  assert.equal(done.closed.length, 2);
  const move = (await all()).find((r) => r.role === "teacher")!;
  assert.equal(move.status, "done"); assert.equal(move.result, "这节课已取消"); assert.equal(move.about, "12月29日 18:00–20:00 IG数学");
  assert.equal((await call("教务", "POST", "/undo", { ids: done.logs, requests: done.closed })).status, 200);
  assert.ok((await all()).every((r) => r.status === "open"));
});

test("发给家长能收回，家长原来的话和标记一起回来；家长回过就不能收", async () => {
  const { call } = await setup();
  await call("教务", "POST", "/plans/draft", { month: "2027-01", students: ["s1"] });
  type P = { id: string; rev: number; status: string; message: string; items: { id: string; reply?: { ok: boolean; note: string } | null }[] };
  const plan = async () => ((await call("教务", "GET", "/plans?month=2027-01")).body as { plans: P[] }).plans[0];
  let p = await plan();
  await call("教务", "POST", "/plans/send", { id: p.id, rev: p.rev }); p = await plan();
  await call("家长", "POST", "/plans/reply", { id: p.id, rev: p.rev, notes: { [p.items[1].id]: "要考试" }, message: "辛苦" }); p = await plan();
  assert.equal((await call("教务", "POST", "/plans/recall", { id: p.id, rev: p.rev })).status, 409);
  await call("教务", "POST", "/plans/send", { id: p.id, rev: p.rev }); p = await plan();
  assert.ok(!JSON.stringify((await call("家长", "GET", "/plans?month=2027-01")).body).includes("before"));
  assert.equal((await call("家长", "POST", "/plans/recall", { id: p.id, rev: p.rev })).status, 403);
  assert.equal((await call("教务", "POST", "/plans/recall", { id: p.id, rev: p.rev })).status, 200); p = await plan();
  assert.equal(p.status, "changes"); assert.equal(p.message, "辛苦"); assert.equal(p.items[1].reply?.note, "要考试");
});

test("AI 挪课：说了下午就只给下午，班课先说会带上谁", async () => {
  const { call } = await setup();
  type A = { proposal: { heard: string; groups: { options: { title: string; detail: string }[] }[] } };
  const r = (await call("教务", "POST", "/ai", { text: "把12月30日陈一诺的课挪到12月31日下午" })).body as A, o = r.proposal.groups[0].options;
  assert.ok(o.length > 0); for (const x of o) { assert.match(x.title, /1[2-7]:\d\d–/); assert.match(x.detail, /林知夏也会一起改/); }
});

test("家长换时间：给出师生都空的时间，挑过的排在教务那边最前面；不带别人的课", async () => {
  const { call, month } = await setup();
  const e = (await month()).find((x) => x.seats[0].rid === "rA3")!;
  const { slots } = (await call("家长", "GET", `/slots?entryId=${e.id}&month=2026-12`)).body as { slots: number[] };
  assert.ok(slots.length >= 3 && slots.every((t) => typeof t === "number" && t > T0));
  assert.equal((await call("别家", "GET", `/slots?entryId=${e.id}&month=2026-12`)).status, 404);
  await call("家长", "POST", "/requests", { entryId: e.id, kind: "move", want: [slots[2], T0 - 1, "x"] });
  const [r] = ((await call("教务", "GET", "/requests")).body as { requests: { want: number[] }[] }).requests;
  assert.deepEqual(r.want, [slots[2]]);
  assert.equal(moveSlots(e, await month(), T0, "", r.want)[0].startsAt, slots[2]);
});

test("往草稿里加了几节能撤回，草稿回到加之前的状态；起草也能整批退掉", async () => {
  const { call } = await setup();
  type P = { id: string; rev: number; status: string; items: { id: string }[] };
  const plans = async () => ((await call("教务", "GET", "/plans?month=2027-01")).body as { plans: P[] }).plans;
  const made = ((await call("教务", "POST", "/plans/draft", { month: "2027-01", students: ["s1"] })).body as { plans: { id: string; rev: number }[] }).plans;
  await call("教务", "POST", "/plans/send", made[0]);
  const [p] = await plans(), item = { ...p.items[0], startsAt: at("2027-01-09", "10:00"), endsAt: at("2027-01-09", "12:00") };
  const added = ((await call("教务", "POST", "/plans/add", { month: "2027-01", items: ["s1", "s2"].map((student) => ({ ...item, student })) })).body as { plans: P[] }).plans;
  assert.equal((await plans()).length, 2);
  for (const x of added) assert.equal((await call("教务", "POST", "/plans/unadd", { id: x.id, rev: x.rev })).status, 200);
  const [back, ...none] = await plans();
  assert.equal(none.length, 0); assert.equal(back.status, "sent"); assert.equal(back.items.length, p.items.length);
});

test("AI：名单里没有的人直说没找到；没有课就说没有课", async () => {
  const { call } = await setup();
  const ask = async (text: string) => ((await call("教务", "POST", "/ai", { text })).body as { proposal: { ask: string; heard: string } }).proposal;
  assert.match((await ask("给张三明天排课")).ask, /没找到「张三」/);
  assert.match((await ask("给林知春明天排课")).ask, /是不是林知夏/);
  assert.match((await ask("取消林知夏明天的课")).ask, /^林知夏.*没有要取消的课/);
});

test("起草一次几百位也不漏人：每位要么起草了，要么说明跳过", async () => {
  const { call } = await setup();
  const students = [...Array.from({ length: 260 }, (_, i) => `x${i}`), "s1"];
  const r = (await call("教务", "POST", "/plans/draft", { month: "2027-01", students })).body as { made: number; skipped: string[] };
  assert.equal(r.made + r.skipped.length, 261); assert.equal(r.made, 1);
});

test("撤回一律放行：原来的时间后来排了别的课，也能回去，两节都标成撞课", async () => {
  const { call, month } = await setup();
  const e = (await month()).find((x) => x.seats[0].rid === "rA3")!, { id: _i, rev: _r, ...copy } = e;
  const moved = (await call("教务", "POST", "/changes", { requestId: "undo-clash-1", changes: [{ op: "update", id: e.id, rev: e.rev, entry: { ...e, startsAt: e.startsAt + 7 * 864e5, endsAt: e.endsAt + 7 * 864e5 } }] })).body as { logs: string[] };
  assert.equal((await call("教务", "POST", "/changes", { requestId: "undo-clash-2", allowWarn: true, changes: [{ op: "create", entry: { ...copy, seats: copy.seats.map((s) => ({ ...s, rid: null })) } }] })).status, 200);
  assert.equal((await call("教务", "POST", "/undo", { ids: moved.logs })).status, 200);
  assert.equal((await month()).filter((x) => x.startsAt === e.startsAt && x.title === e.title).length, 2);
});

test("批过的申请记着改了哪几条，「处理过」里能撤回；家长看不到这些编号", async () => {
  const { call, month } = await setup();
  const e = (await month()).find((x) => x.seats[0].rid === "rA3")!;
  await call("家长", "POST", "/requests", { entryId: e.id, kind: "leave", reason: "sick" });
  type R = { id: string; status: string; logs?: string[] };
  const req = async (who = "教务") => ((await call(who, "GET", "/requests")).body as { requests: R[] }).requests[0];
  await call("教务", "POST", "/requests/resolve", { id: (await req()).id, status: "done", requestId: "res-logs-01", changes: [{ op: "update", id: e.id, rev: e.rev, entry: { ...e, seats: e.seats.map((s) => ({ ...s, cancel: "学生病假-0%" })) } }] });
  const r = await req();
  assert.equal(r.logs?.length, 1); assert.equal((await req("家长")).logs, undefined);
  assert.equal((await call("教务", "POST", "/undo", { ids: r.logs, requests: [r.id] })).status, 200);
  assert.deepEqual([(await req()).status, (await req()).logs], ["open", []]);
});

test("起草时，下个月按规律已经排满的学生说「已经排好」，不说成没规律", async () => {
  const { call, month } = await setup();
  const { id: _i, rev: _r, ...copy } = (await month()).find((x) => x.seats[0].rid === "rA3")!;
  const changes = ["05", "12", "19", "26"].map((d) => ({ op: "create", entry: { ...copy, startsAt: at(`2027-01-${d}`, "18:00"), endsAt: at(`2027-01-${d}`, "20:00"), seats: copy.seats.map((s) => ({ ...s, rid: null })) } }));
  assert.equal((await call("教务", "POST", "/changes", { requestId: "settled-01", allowWarn: true, changes })).status, 200);
  const r = (await call("教务", "POST", "/plans/draft", { month: "2027-01", students: ["s1", "没课的人"] })).body as { made: number; skipped: string[]; settled: string[] };
  assert.deepEqual([r.made, r.skipped, r.settled], [0, ["s1", "没课的人"], ["s1"]]);
  assert.equal(skippedText(r, 1), "1 位 1 月已经排好，1 位没有固定规律");
});

test("AI：接着上一句说；只说「数学」先问哪一门；名字打错给能点的回答", async () => {
  const { call } = await setup();
  const ask = async (text: string, before = "") => ((await call("教务", "POST", "/ai", { text, before })).body as { proposal: { heard: string; ask?: string; choices?: { label: string; say: string }[]; groups: unknown[] } }).proposal;
  assert.deepEqual((await ask("给林知春明天排课")).choices, [{ label: "是，林知夏", say: "给林知夏明天排课" }]);
  assert.match((await ask("往后挪一天", "把林知夏12月29日的课改到12月31日")).heard, /林知夏.*往后挪 1 天/);
});

test("AI：说不要就什么都不做；只动说到的那节；两件事先做一件；取消永远等人点", async () => {
  const { call, month } = await setup();
  type P = { heard: string; ask?: string; next?: string; inPlan?: { month: string }; choices?: { say: string }[]; groups: { title: string; options: { title: string; changes: unknown[] }[] }[] };
  const ask = async (text: string, before: string[] = []) => (await call("教务", "POST", "/ai", { text, before })).body as { proposal: P; applied: boolean; logs?: string[] };
  for (const t of ["不要取消林知夏12月29日的课", "还是别取消了", "算了"]) { const { proposal: p } = await ask(t, ["取消林知夏12月29日的课"]); assert.equal(p.groups.length, 0, t); assert.match(p.ask!, /什么都不改/); }
  assert.equal((await ask("取消林知夏12月29日上午的课")).proposal.groups.length, 0);
  assert.equal((await ask("取消林知夏12月29日晚上的课")).proposal.groups.length, 1);
  assert.equal((await ask("取消林知夏12月29日和12月30日的课")).proposal.groups.length, 2);
  const two = (await ask("取消林知夏12月29日的课，给陈一诺12月31日排IG数学")).proposal;
  assert.equal(two.groups.length, 1); assert.equal(two.next, "给陈一诺12月31日排IG数学");
  assert.match((await ask("林知夏12月29日的课取消，改成12月31日上午十点")).proposal.groups[0].options[0].title, /12月31日.*10:00/);
  assert.equal((await call("教务", "POST", "/settings", { aiAuto: true })).status, 409);
  assert.ok(!(await ask("把林知夏12月29日的课改到12月31日晚上六点")).applied);
  assert.ok(!(await month()).some((e) => e.startsAt === at("2026-12-31", "18:00")));
});

test("AI：说的课还在下月草稿里，说清楚并指过去", async () => {
  const { call } = await setup();
  await call("教务", "POST", "/plans/draft", { month: "2027-01", students: ["s1"] });
  const { proposal } = (await call("教务", "POST", "/ai", { text: "取消林知夏1月5日的课" })).body as { proposal: { ask: string; inPlan?: { month: string; student: string } } };
  assert.match(proposal.ask, /1 月草稿里有 1 节/); assert.deepEqual(proposal.inPlan, { month: "2027-01", student: "s1" });
});

test("一次发给几位家长：撞课和版本对不上的留下；能一起收回；「不同意」也能撤回", async () => {
  const { call, month } = await setup();
  await call("教务", "POST", "/plans/draft", { month: "2027-01", students: ["s1", "s2"] });
  type P = { id: string; rev: number; status: string };
  const plans = async () => ((await call("教务", "GET", "/plans?month=2027-01")).body as { plans: P[] }).plans, all = await plans();
  const r = (await call("教务", "POST", "/plans/send-all", { month: "2027-01", list: [{ id: all[0].id, rev: all[0].rev }, { id: "没有", rev: 1 }, ...all.slice(1).map((p) => ({ id: p.id, rev: p.rev + 5 }))] })).body as { sent: { id: string; rev: number }[]; left: number };
  assert.deepEqual([r.sent.map((x) => x.id), r.left], [[all[0].id], all.length]);
  assert.equal((await plans()).find((p) => p.id === all[0].id)!.status, "sent");
  assert.equal((await call("家长", "POST", "/plans/send-all", { month: "2027-01", list: r.sent })).status, 403);
  assert.deepEqual((await call("教务", "POST", "/plans/recall-all", { month: "2027-01", list: r.sent })).body, { back: 1, left: 0 });
  assert.equal((await plans()).find((p) => p.id === all[0].id)!.status, "draft");
  const e = (await month()).find((x) => x.seats[0].rid === "rA3")!, list = async () => ((await call("教务", "GET", "/requests")).body as { requests: { id: string; status: string }[] }).requests;
  await call("家长", "POST", "/requests", { entryId: e.id, kind: "leave", reason: "personal", note: "" });
  const [q] = await list();
  await call("教务", "POST", "/requests/resolve", { id: q.id, status: "rejected", reply: "快考试了", requestId: "res-00000009" });
  assert.equal((await list())[0].status, "rejected");
  assert.equal((await call("教务", "POST", "/requests/reopen", { id: q.id })).status, 200);
  assert.equal((await list())[0].status, "open");
  assert.equal((await call("教务", "POST", "/requests/reopen", { id: q.id })).status, 409);
});

test("AI：再多几种说法——先问清、不挪进请假那几天、换地点、停课、约会议", async () => {
  const { call } = await setup();
  type O = { title: string; changes: { entry: Entry }[] };
  const ask = async (text: string, before: string[] = []) => ((await call("教务", "POST", "/ai", { text, before })).body as { proposal: { heard: string; ask?: string; next?: string; plan?: unknown; choices?: { say: string }[]; groups: { title: string; options: O[] }[] } }).proposal;
  // 「下个月每周二和周四」是每周重复，进下月草稿
  assert.ok((await ask("给林知夏下个月每周二和周四晚上排IG数学")).plan);
  const half = await ask("给林知夏排"); assert.equal(half.groups.length, 0); assert.match(half.ask!, /哪门课/); assert.ok(half.choices!.length);
  const away = (await ask("陈老师12月28日到12月31日请假")).groups.flatMap((g) => g.options).filter((o) => /^挪到/.test(o.title));
  assert.ok(away.length); assert.ok(away.every((o) => o.changes[0].entry.startsAt >= at("2027-01-01", "00:00")));
  assert.equal((await ask("林知夏12月29日的课改线上")).groups[0].options[0].changes[0].entry.place, "网课");
  const off = await ask("12月30日放假，全部取消"); assert.equal(off.groups[0].options[0].changes.length, 1); assert.ok(off.groups[0].options[0].changes[0].entry.seats.every((s) => s.cancel));
  const meet = await ask("约林知夏家长12月31日下午三点聊"); assert.match(meet.ask!, /哪位老师/);
  assert.equal((await ask("陈老师", ["约林知夏家长12月31日下午三点聊"])).groups[0].options[0].changes[0].entry.kind, "parent");
  const two = await ask("林知夏12月29日取消，陈一诺12月30日改到12月31日"); assert.equal(two.groups.length, 1); assert.equal(two.next, "陈一诺12月30日改到12月31日");
  // 往后推不给原来的时间
  assert.ok((await ask("林知夏12月29日的课推迟半小时")).groups[0].options.every((o) => o.changes[0].entry.startsAt > at("2026-12-29", "18:00")));
});

test("AI：「别、除了、不动」不能听反；按时段取消只取消那个时段；拿不准就先问", async () => {
  const { call } = await setup();
  type O = { title: string; changes: { op: string; entry: Entry }[] };
  const ask = async (text: string, before: string[] = []) => ((await call("教务", "POST", "/ai", { text, before })).body as { proposal: { heard: string; ask?: string; next?: string; choices?: unknown[]; groups: { title: string; options: O[] }[] } }).proposal;
  const starts = (p: { groups: { options: O[] }[] }) => p.groups.flatMap((g) => g.options.flatMap((o) => o.changes.map((c) => c.entry.startsAt)));
  const days = starts(await ask("给林知夏排IG数学，别排周末"));
  assert.ok(days.length); assert.ok(days.every((t) => ![5, 6].includes(weekday(t))));
  assert.ok(starts(await ask("给林知夏排IG数学，除了周末都行")).every((t) => ![5, 6].includes(weekday(t))));
  const other = await ask("给林知夏排IG数学，别排陈老师");
  assert.ok(other.groups.flatMap((g) => g.options).every((o) => !teachersOf(o.changes[0].entry as Entry).includes("陈老师")));
  assert.equal((await ask("除了林知夏，陈老师12月29日的课改到12月31日")).groups.length, 0, "只剩点名不动的那节");
  assert.match((await ask("给林知夏12月31日排IG数学，不要通知家长")).ask!, /拿不准/);
  assert.equal((await ask("别动林知夏的课")).ask, "好，什么都不改。");
  // 林知夏 12月29日 18:00 有课
  assert.equal((await ask("12月29日晚上的课都取消")).groups[0].options[0].changes.length, 1);
  assert.equal((await ask("12月29日上午的课都取消")).groups.length, 0);
  assert.equal((await ask("12月29日晚上七点以后的课都取消")).groups.length, 0);
  const move = await ask("林知夏12月29日不上课，改到12月31日");
  assert.equal(move.groups.length, 1); assert.ok(starts(move).every((t) => dateKey(t) === "2026-12-31"));
  const later = starts(await ask("再晚一个小时", ["给林知夏12月31日晚上六点排IG数学"]));
  assert.ok(later.length); assert.equal(minuteOfDay(later[0]), 19 * 60);
  // 避开的日子、从哪天起、两个人各排一节
  const skip = starts(await ask("从12月28日开始每周二、四晚上六点给林知夏排IG数学，到1月20号，元旦那周不上")).map((t) => dateKey(t));
  assert.ok(skip.length && skip.every((d) => d >= "2027-01-05" && d <= "2027-01-20"), skip.join());
  const two = await ask("给林知夏和陈一诺12月31日各排一节IG数学");
  assert.match(two.next!, /陈一诺/); assert.ok(two.groups[0].options.every((o) => o.changes[0].entry.seats[0].students.length === 1));
  assert.match((await ask("林知夏1月12号到14号有活动，这几天别排课")).ask!, /占用/);
  // 有词没用上：给方案但不替人选
  const odd = (await ask("林知夏12月29日的课取消，押金退掉")) as { heard: string; groups: { hold?: boolean }[] };
  assert.match(odd.heard, /押金退掉/); assert.ok(odd.groups.every((g) => g.hold));
  // 已经写进课表了再说「换成」，先撤回，不能多排一节
  const again = (await call("教务", "POST", "/ai", { text: "换成12月30日", before: ["给林知夏12月31日排IG数学"], done: true })).body as { proposal: { ask: string; groups: unknown[] } };
  assert.match(again.proposal.ask, /先撤回/); assert.equal(again.proposal.groups.length, 0);
  // 「留着」和「不动」一样；说「会」不能把课取消；中文分钟；15 号是排课那个月的 15 号；一共 6 节就是 6 节
  // 林知夏 12月29日（周二）、30 日有课
  assert.deepEqual([...new Set(starts(await ask("取消林知夏12月28日到1月3日的课，周二那节留着")).map((t) => dateKey(t)))], ["2026-12-30"]);
  assert.equal((await ask("取消12月29日所有老师的会")).groups.length, 0);
  assert.match((await ask("约陈老师和林知夏妈妈12月30日上午开个会，四十五分钟")).heard, /45 分钟/);
  const jan = starts(await ask("给林知夏排IG数学，下个月每周五下午三点，15号不上")).map((t) => dateKey(t));
  assert.ok(jan.length && !jan.includes("2027-01-15"), jan.join());
  assert.equal(starts({ groups: (await ask("给林知夏从1月4号起每周一晚上七点排IG数学，一共6节")).groups.map((g) => ({ options: g.options.slice(0, 1) })) }).length, 6);
  assert.match((await ask("给林知夏排IG数学，12月31日，时间跟上周一样")).heard, /没用上/);
  assert.ok((await ask("给林知夏找周末两小时补IG数学")).groups[0].options.every((o) => o.changes.length === 1), "没说几节就是一节");
  assert.match((await ask("把林知夏12月29日的课换成陈老师以外的老师上")).heard, /换老师/);
});

test("规则读不懂才问大模型：发出去的没有真名；没用上的要求写明且不替人选；它不回应就照规则说", async () => {
  type P = { proposal: { by: string; heard: string; ask?: string; next?: string; groups: { hold?: boolean }[] } };
  const sent: string[] = [], reply = (o: object) => async (p: string) => { sent.push(p); const k = /这句话：.*?(S\d+)/s.exec(p)![1]; return JSON.stringify({ students: [k], ...o }); };
  const a = await setup(3, { llm: reply({ type: "arrange", subject: "IG数学", times: 1, dates: ["2026-12-29"], missed: "想坐窗边" }) });
  const r = (await a.call("教务", "POST", "/ai", { text: "林知夏 IG数学 29号 想坐窗边" })).body as P;
  assert.equal(sent.length, 1); assert.ok(!sent[0].includes("林知夏"));
  assert.equal(r.proposal.by, "model"); assert.match(r.proposal.heard, /想坐窗边/); assert.ok(r.proposal.groups.length && r.proposal.groups.every((g) => g.hold));
  await a.call("教务", "POST", "/ai", { text: "给林知夏下个月每周二、四晚上排两小时IG数学" }); assert.equal(sent.length, 1);
  const b = await setup(3, { llm: async () => { throw new Error("超时"); } }), x = await b.call("教务", "POST", "/ai", { text: "林知夏 IG数学 29号 想坐窗边" });
  assert.equal(x.status, 200); assert.match((x.body as P).proposal.ask ?? "", /没听懂/);
});

test("放假：那几天的草稿课一起拿掉，旧确认失效，能原样放回", async () => {
  const { call } = await setup();
  type P = { id: string; rev: number; status: string; items: { id: string; startsAt: number }[] };
  const plan = async () => ((await call("教务", "GET", "/plans?month=2027-01")).body as { plans: P[] }).plans[0];
  await call("教务", "POST", "/plans/draft", { month: "2027-01", students: ["s1"] }); let p = await plan();
  await call("教务", "POST", "/plans/send", { id: p.id, rev: p.rev });
  const [seen] = ((await call("家长", "GET", "/plans?month=2027-01")).body as { plans: P[] }).plans;
  await call("家长", "POST", "/plans/reply", { id: seen.id, rev: seen.rev }); p = await plan(); assert.equal(p.status, "confirmed");
  const day = p.items[0].startsAt, range = { month: "2027-01", from: day - 3600e3, to: day + 3600e3 };
  const off = (await call("教务", "POST", "/plans/holiday", { ...range, list: [{ id: p.id, rev: p.rev }] })).body as { plans: { id: string; rev: number; items: unknown[] }[] };
  const now = await plan(); assert.deepEqual([now.status, now.items.length, off.plans[0].items.length], ["draft", p.items.length - 1, 1]);
  assert.equal((await call("教务", "POST", "/plans/publish", { id: now.id, rev: now.rev, requestId: "pub-holiday" })).status, 409);
  assert.equal(((await call("家长", "GET", "/plans?month=2027-01")).body as { plans: P[] }).plans[0].status, "adjusting");
  await call("教务", "POST", "/plans/holiday", { ...range, list: off.plans });
  assert.deepEqual((await plan()).items.map((i) => i.id), p.items.map((i) => i.id));
  assert.equal((await plan()).status, "draft");
  assert.equal((await call("家长", "POST", "/plans/holiday", { ...range, list: [] })).status, 403);
});

test("放假记得住：之后起草自动避开；确认过的写明少了几节，再发一次就清掉；不放假了能忘掉", async () => {
  const { call } = await setup();
  type P = { id: string; rev: number; cut?: number; items: { startsAt: number }[] };
  const get = async (who: string) => (await call(who, "GET", "/plans?month=2027-01")).body as { plans: P[]; rests?: [number, number][] };
  const draft = () => call("教务", "POST", "/plans/draft", { month: "2027-01", students: ["s1"] });
  await draft(); let p = (await get("教务")).plans[0]; const full = p.items.length, day = p.items[0].startsAt, range = { month: "2027-01", from: day - 3600e3, to: day + 3600e3 };
  await call("教务", "POST", "/plans/send", { id: p.id, rev: p.rev }); const [seen] = (await get("家长")).plans; await call("家长", "POST", "/plans/reply", { id: seen.id, rev: seen.rev });
  p = (await get("教务")).plans[0]; await call("教务", "POST", "/plans/holiday", { ...range, list: [{ id: p.id, rev: p.rev }] });
  const after = await get("教务"); assert.equal(after.plans[0].cut, 1); assert.deepEqual(after.rests, [[range.from, range.to]]); assert.equal((await get("家长")).plans[0].cut, 1); assert.equal((await get("家长")).rests, undefined);
  await call("教务", "POST", "/plans/drop", { id: p.id, rev: after.plans[0].rev }); await draft();
  p = (await get("教务")).plans[0]; assert.equal(p.items.length, full - 1); assert.ok(!p.items.some((i) => i.startsAt === day));
  await call("教务", "POST", "/plans/holiday", { ...range, list: [], clear: true }); assert.deepEqual((await get("教务")).rests, []);
  await call("教务", "POST", "/plans/drop", { id: p.id, rev: p.rev }); await draft(); assert.equal((await get("教务")).plans[0].items.length, full);
});

test("AI：说了另一件完整的事就不接上一句；「谁最忙」列得出来；「放假」指到放假那里", async () => {
  const { call } = await setup();
  type A = { proposal: { heard: string; ask?: string; inPlan?: { month: string }; groups: { options: { changes: { op: string; entry?: { kind: string } }[] }[] }[] } };
  const ask = async (text: string, before: string[] = []) => ((await call("教务", "POST", "/ai", { text, before })).body as A).proposal;
  const next = await ask("约几位老师开教研会", ["给林知夏每周五加IG数学"]);
  assert.ok(!next.groups.flatMap((g) => g.options.flatMap((o) => o.changes)).some((c) => c.entry?.kind === "one"));
  assert.match((await ask("谁这周最忙")).heard, /小时/);
  const off = await ask("1月1号到3号放假"); assert.equal(off.inPlan?.month, "2027-01"); assert.match(off.ask ?? "", /下月排课/);
});

test("不放假了：拿掉的课原样放回来，确认后少几节也清掉", async () => {
  const { call } = await setup();
  type P = { id: string; rev: number; cut?: number; rested?: unknown[]; items: { id: string; startsAt: number }[] };
  const get = async (who: string) => ((await call(who, "GET", "/plans?month=2027-01")).body as { plans: P[] }).plans[0];
  await call("教务", "POST", "/plans/draft", { month: "2027-01", students: ["s1"] }); let p = await get("教务"); const ids = p.items.map((i) => i.id), day = p.items[0].startsAt, range = { month: "2027-01", from: day - 3600e3, to: day + 3600e3 };
  await call("教务", "POST", "/plans/send", { id: p.id, rev: p.rev }); const seen = await get("家长"); await call("家长", "POST", "/plans/reply", { id: seen.id, rev: seen.rev }); p = await get("教务");
  await call("教务", "POST", "/plans/holiday", { ...range, list: [{ id: p.id, rev: p.rev }] }); assert.equal((await get("教务")).rested!.length, 1); assert.equal((await get("家长")).rested, undefined);
  await call("教务", "POST", "/plans/holiday", { ...range, clear: true }); p = await get("教务");
  assert.deepEqual(p.items.map((i) => i.id), ids); assert.equal(p.cut, undefined); assert.equal(p.rested, undefined);
});

test("AI：中间换过事，后面的话只接着最后那件", async () => {
  const { call } = await setup();
  const ask = async (text: string, before: string[] = []) => ((await call("教务", "POST", "/ai", { text, before })).body as { proposal: { heard: string; ask?: string; groups: { options: { changes: { entry?: { kind: string } }[] }[] }[] } }).proposal;
  const p = await ask("改成周五下午", ["给林知夏每周五加IG数学", "约沈知远开教研会"]);
  assert.doesNotMatch(p.heard, /林知夏/); assert.match((await ask("约沈知远、Chris开教研会")).heard, /教研会议/); assert.match((await ask("元旦放假不排课")).ask ?? "", /放假/);
});

test("微信申请只能用微信核验，手填手机号不能登录，跨身份误绑和过期核对码被拒绝", async () => {
  const { call, store, tick } = await setup();
  assert.equal((await call("", "POST", "/login/wx-apply", { phone: "12345678", name: "学生" })).status, 400);
  const r = await call("", "POST", "/login/wx-apply", { wxCode: "a", name: "学生" });
  const a = [...store.accs.values()].find(x => x.pending)!;
  assert.equal((await call("", "POST", "/login/wx", { wxCode: "a" })).status, 404);
  const b = { id: a.id, ver: a.ver, people: ["s1"], key: (r.body as {key: string}).key };
  assert.equal((await call("教务", "POST", "/accounts/bind", { ...b, people: ["Chris"] })).status, 400);
  assert.equal((await call("教务", "POST", "/accounts/bind", { ...b, key: "x" })).status, 400);
  tick(86400001);
  assert.equal((await call("教务", "POST", "/accounts/bind", b)).status, 400);
});

for (const role of ["staff", "teacher", "family"]) test("微信审核、查课、解绑使旧登录失效 " + role, async () => {
  const { call, store, api } = await setup();
  store.accs.get("教务")!.feishuUid = "employee";
  store.accs.get("教务")!.active = true;
  const r = await call("", "POST", "/login/wx-apply", { wxCode: "a", role, name: "本人" });
  const a = [...store.accs.values()].find(x => x.pending)!;
  const b = { id: a.id, ver: a.ver, key: (r.body as {key:string}).key, people: role === "staff" ? [] : role === "teacher" ? ["陈老师"] : ["s1","s2"] };
  assert.equal((await call("教务", "POST", "/accounts/bind", b)).status, 200);
  assert.equal((await call("教务", "POST", "/accounts/bind", b)).status, 409);
  const login = (await call("", "POST", "/login/wx", { wxCode: "a" })).body as { token:string; me:{role:string} };
  assert.equal(login.me.role, role);
  const get = (path:string) => api.handle({ path, method:"GET", query:{month:"2026-12"}, token:login.token, body:{} });
  const lessons = await get("/entries");
  assert.equal(lessons.status, 200);
  assert.doesNotMatch(JSON.stringify(lessons.body), /"800"/);
  assert.equal((await get("/logs")).status, 403);
  await call("教务", "POST", "/accounts/revoke", {id:a.id});
  assert.equal((await get("/entries")).status, 401);
  const again = await call("", "POST", "/login/wx-apply", { wxCode: "a", role, name: "本人" });
  assert.equal((await call("教务", "POST", "/accounts/bind", { ...b, ver: store.accs.get(a.id)!.ver, key: (again.body as {key:string}).key })).status, 200);
  assert.equal((await get("/entries")).status, 401, "重新绑定后旧会话仍然失效");
});

test("对账异常行、旧证据不能用于推进，试运行不得迁移下游", async () => {
  const { call, store, feishu, tick } = await setup(1);
  const next = { month: "2027-01" };
  const advance = () => call("教务", "POST", "/settings", { phase: 2 });
  await call("教务", "POST", "/sync/pull", next);
  await call("教务", "POST", "/sync/check", next);
  feishu.rows.set("bad", { ...feishu.rows.get("rA1"), "下课时间": 1 });
  await call("教务", "POST", "/sync/check", {month:"2026-12"});
  assert.equal(store.set.checks["2026-12"].unreadable, 1);
  assert.equal((await advance()).status,409);
  feishu.rows.delete("bad");
  await call("教务", "POST", "/sync/check", {month:"2026-12"});
  tick(86400001);
  assert.equal((await advance()).status,409);
  assert.equal((await call("教务", "POST", "/settings", { moved:["birthday"] })).status,409);
});

test("分日建议按学生核对模型直接给出的完整方案，改期单列，不能写入", async () => {
  const prompts: string[] = [];
  const { call, feishu, month, store } = await setup(3, { llm: async (prompt, task) => {
    assert.equal(task, "week");
    prompts.push(prompt);
    return JSON.stringify({ plan: [
      { 原日: "周三", 操作: "新建", 日期: "周三", 开始: "18:00", 结束: "20:00" },
      { 原日: "周一", 操作: "新建", 日期: "周一", 开始: "19:30", 结束: "21:30" },
      { 原日: "周二", 操作: "确认改期", 日期: "周四", 开始: "18:00", 结束: "20:00" },
    ] });
  } });
  const before = await month(), source = [...feishu.rows], plans = [...store.planRows];
  const text = "我想给陈老师排3节晚上的课，周一是林知夏，周二陈一诺，周三林知夏。帮我确认下什么时间合适";
  const { proposal: p, applied } = (await call("教务", "POST", "/ai", { text })).body as { proposal: import("../src/server/assistant").Proposal; applied: boolean };
  assert.equal(applied, false);
  assert.equal(p.by, "model");
  assert.deepEqual(p.compare?.rows.map(r => [dateKey(r.day), r.student]), [["2026-12-28","s1"],["2026-12-29","s2"],["2026-12-30","s1"]]);
  assert.equal(p.groups[0].options[0].title, "19:30–21:30");
  assert.deepEqual(p.groups[0].options.map(o => o.title).sort(), ["18:00–20:00", "18:30–20:30", "19:00–21:00", "19:30–21:30"]);
  assert.equal(dateKey(p.compare!.rows[1].suggestedDay!), "2026-12-31");
  assert.deepEqual(p.compare?.window, [1080, 1290]);
  const [original, alternative] = p.compare!.rows[1].availability;
  assert.deepEqual(original.teacher, [[at("2026-12-29", "18:00"), at("2026-12-29", "20:00")]]);
  assert.deepEqual(original.student, []);
  assert.deepEqual(original.free, [[at("2026-12-29", "20:00"), at("2026-12-29", "21:30")]]);
  assert.deepEqual(alternative.free, [[at("2026-12-31", "18:00"), at("2026-12-31", "21:30")]]);
  assert.match(p.groups[1].title, /最长空档 90 分钟.*老师 18:00–20:00/);
  const moved = p.groups[1].options[0].changes[0];
  assert.ok(moved.op === "create" && moved.entry.startsAt === at("2026-12-31","18:00"));
  assert.deepEqual(moved.entry.seats[0].students, ["s2"]);
  for (const g of p.groups) for (const opt of g.options) {
    const c = opt.changes[0];
    assert.ok(c.op === "create" && c.entry.kind === "one" && c.entry.seats[0].students.length === 1);
  }
  assert.equal(prompts.length, 1);
  assert.doesNotMatch(prompts[0], /陈老师|林知夏|陈一诺|800|ou_c|rA|s1|s2|文定/);
  assert.match(prompts[0], /18:00–20:00/);
  assert.match(prompts[0], /确认改期/);
  assert.deepEqual(await month(), before);
  assert.deepEqual([...feishu.rows], source);
  assert.deepEqual([...store.planRows], plans);
});

test("分日建议拒绝模型伪造的时间和缺失名单，未同步月份不视为空闲", async () => {
  let plan: unknown[] = [];
  const { call } = await setup(3, { llm: async () => JSON.stringify({ plan }) });
  const ask = async (text: string) => ((await call("教务", "POST", "/ai", { text })).body as { proposal: import("../src/server/assistant").Proposal }).proposal;
  const first = { 原日: "周一", 操作: "新建", 日期: "周一", 开始: "19:30", 结束: "21:30" };
  const second = { 原日: "周二", 操作: "确认改期", 日期: "周三", 开始: "18:00", 结束: "20:00" };
  for (plan of [[first], [first, first], [first, { ...second, 开始: "" }], [first, { ...second, 日期: "周一" }],
    [first, { ...second, 操作: "新建" }], [first, { ...second, 结束: "20:10" }], [first, { ...second, 日期: "周五" }]]) {
    const p = await ask("给陈老师排两节晚课，下周一林知夏，周二陈一诺");
    assert.equal(p.by, "rules");
    assert.equal(p.groups[0].options[0].title, "18:00–20:00");
    assert.equal(p.groups[1].options.length, 0);
  }
  assert.match((await ask("给陈老师排3节晚课，周一林知夏，周二同名同学，周三陈一诺")).ask!, /配对/);
  assert.match((await ask("给陈老师排两节晚课，下周一林知夏，周五陈一诺")).ask!, /尚未同步/);
  assert.equal((await ask("给陈老师排两节晚课，周一林知夏，周二陈一诺，别排晚上")).groups.length, 0);
});

test("分日排课列出紧接上课和留半小时两种选项，标注没有间隔的时段", async () => {
  const { call } = await setup();
  const text = "给陈老师排两节晚课，周一林知夏，周二陈一诺，每节一小时";
  const { proposal } = (await call("教务", "POST", "/ai", { text })).body as { proposal: import("../src/server/assistant").Proposal };
  const opts = proposal.groups[1].options;
  assert.match(opts.find(o => o.title === "20:00–21:00")!.detail, /紧接/);
  assert.equal(opts.find(o => o.title === "20:30–21:30")!.detail, "");
});

test("分日共同空档按实际占用分段，计入草稿，跳过取消席位和假日", async () => {
  const { store, month } = await setup();
  const seed = (await month()).find(e => e.kind === "one")!;
  const monday = (t: string) => at("2026-12-28", t);
  const entry = (a: string, b: string, teachers: string[], students: string[], cancel = ""): Entry => ({
    ...seed, startsAt: monday(a), endsAt: monday(b), seats: [{ ...seed.seats[0], teachers, students, cancel }],
  });
  const proposal = await weekAdvice("给陈老师排两节晚课，下周一林知夏，周二陈一诺", {
    people, now: T0, settings: { ...store.set, rests: [[at("2026-12-29", "00:00"), at("2026-12-30", "00:00")]] },
    load: async () => [entry("17:30", "18:30", ["陈老师"], []), entry("18:30", "21:30", [], ["s1"], "已取消")],
    drafts: async () => [entry("19:30", "20:00", [], ["s1"]), entry("21:00", "22:00", ["陈老师"], [])],
  });
  const [a, b] = proposal!.compare!.rows.map(r => r.availability[0]);
  assert.deepEqual(a.teacher, [[monday("18:00"), monday("18:30")], [monday("21:00"), monday("21:30")]]);
  assert.deepEqual(a.student, [[monday("19:30"), monday("20:00")]]);
  assert.deepEqual(a.free, [[monday("18:30"), monday("19:30")], [monday("20:00"), monday("21:00")]]);
  assert.equal(b.rest, true);
  assert.deepEqual(b.free, []);
  assert.ok(proposal!.groups.every(g => !g.options.length));
});

test("能互换备选日排满时，拒绝少排一节的模型方案", async () => {
  const { store, month } = await setup();
  const seed = (await month()).find(e => e.kind === "one")!;
  const busy = (date: string, student: string): Entry => ({
    ...seed, startsAt: at(date, "18:00"), endsAt: at(date, "21:30"),
    seats: [{ ...seed.seats[0], teachers: [], students: [student] }],
  });
  const proposal = await weekAdvice("给陈老师排两节晚课，下周一林知夏，周二陈一诺", {
    people, now: T0, settings: store.set, drafts: async () => [],
    load: async () => [busy("2026-12-28", "s1"), busy("2026-12-29", "s2"), busy("2026-12-31", "s2")],
    llm: async () => JSON.stringify({ plan: [
      { 原日: "周一", 操作: "确认改期", 日期: "周三", 开始: "18:00", 结束: "20:00" },
      { 原日: "周二", 操作: "待协调", 日期: "", 开始: "", 结束: "" },
    ] }),
  });
  assert.equal(proposal?.by, "rules");
  assert.ok(proposal?.compare?.rows.every(r => !r.suggestedDay));
});
