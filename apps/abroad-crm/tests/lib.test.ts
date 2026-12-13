import assert from "node:assert/strict";
import { test } from "node:test";

import { buildDigest, commissionOf, digestClosing, digestLines, digestWindow, filterDashboardStudents, lastTuesday10, newLedgerRow, rebaseEdit, schoolFormPayload, ledgerCsv, ledgerTotals, shDate, summarizePayments, toCsv, weekStart } from "../src/lib";
import type { DashboardStudentLike, LedgerEntry } from "../src/lib";

test("佣金按分四舍五入", () => {
  assert.equal(commissionOf(10000, 10), 1000);
  assert.equal(commissionOf(333.33, 15), 50); // 49.9995 → 50.00
  assert.equal(commissionOf("1999.99", "7.5"), 150);
  assert.equal(commissionOf(0.1, 33.33), 0.03);
  assert.equal(commissionOf(5000, 0), 0);
  assert.equal(commissionOf(102.5, 8.2), 8.41); // 10250 分 × 820 基点 = 840.5 分 → 841（浮点乘会得 840）
  assert.equal(commissionOf(99999.99, 12.34), 12340);
});

const entry = (amount: number, commission: number, extra: Partial<LedgerEntry> = {}): LedgerEntry => ({
  id: "x", student_id: "s", student_name: "张三", paid_on: "2026-11-03", amount, channel: "渠道甲", commission_rate: 10, commission,
  notes: null, created_by: "徐翰超", created_at: "2026-11-03T02:00:00Z", ...extra,
});

test("账本合计：收款、佣金、净收入不丢分", () => {
  const t = ledgerTotals([entry(0.1, 0.01), entry(0.2, 0.02), entry("1000.05" as unknown as number, 100)]);
  assert.deepEqual(t, { amount: 1000.35, commission: 100.03, net: 900.32, count: 3 });
});

test("CSV 带 BOM、转义逗号引号、防公式注入，末行是合计", () => {
  assert.ok(toCsv([["a"]]).startsWith("﻿"));
  assert.equal(toCsv([['逗,号', '引"号', "=SUM(A1)", -5]]), '﻿"逗,号","引""号",\'=SUM(A1),-5\r\n');
  const lines = ledgerCsv([entry(10000, 1000, { notes: "首付" })]).trim().split("\r\n");
  assert.equal(lines.length, 3);
  assert.equal(lines[1], "2026-11-03,张三,10000.00,渠道甲,10,1000.00,9000.00,首付,徐翰超,2026-11-03 10:00");
  assert.equal(lines[2], "合计,1 笔,10000.00,,,1000.00,9000.00,,,");
});

test("日期按北京时间：UTC 16:30 已经是第二天", () => {
  assert.equal(shDate("2026-11-25T16:30:00Z"), "2026-11-26");
  assert.equal(weekStart(Date.parse("2026-11-26T02:00:00Z")), "2026-11-23"); // 周四 → 周一
  assert.equal(weekStart(Date.parse("2026-11-22T15:00:00Z")), "2026-11-16"); // 北京周日 23 点
  assert.equal(weekStart(Date.parse("2026-11-22T16:00:00Z")), "2026-11-23"); // 北京周一 0 点
});

test("周报：发送前 7×24 小时；结单不算没更新；账本不算进度", () => {
  const now = Date.parse("2026-12-01T02:00:00Z"); // 北京周二 10:00
  const students = [
    { id: "a", name: "张三", status: "writing", touched_at: "2026-11-30T01:00:00Z" },
    { id: "b", name: "李四", status: "submitted", touched_at: "2026-11-10T01:00:00Z" },
    { id: "c", name: "王五", status: "completed", touched_at: "2026-10-01T01:00:00Z" },
    { id: "d", name: "赵六", status: "offer", touched_at: "2026-11-24T01:59:00Z" },
    { id: "e", name: "孙七", status: "visa", touched_at: "2026-12-01T01:00:00Z" },
  ];
  const logs = [
    { student_id: "a", kind: "task_done", at: "2026-11-30T01:00:00Z" },
    { student_id: "a", kind: "task_done", at: "2026-11-29T01:00:00Z" },
    { student_id: "a", kind: "application", at: "2026-11-28T01:00:00Z" },
    { student_id: "b", kind: "ledger", at: "2026-11-30T01:00:00Z" },
    { student_id: "d", kind: "file", at: "2026-11-24T01:59:00Z" }, // 上周二 9:59，早于窗口
    { student_id: "e", kind: "file", at: "2026-12-01T01:00:00Z" }, // 本周二 9:00，算进来
  ];
  const d = buildDigest(students, logs, now);
  assert.equal(d.from, "2026-11-24");
  assert.deepEqual(d.updated, [{ name: "孙七", text: "更新材料" }, { name: "张三", text: "更新任务完成状态、更新院校" }].sort((x, y) => x.name.localeCompare(y.name, "zh-CN")));
  assert.deepEqual(d.idle.map((x) => x.name).sort(), ["李四", "赵六"].sort());
  assert.equal(d.idle.find((x) => x.name === "赵六")!.last, "11-24");
  const lines = digestLines(d);
  assert.equal(lines[0], "统计时间：11-24 10:00 至 12-01 10:00（北京时间）");
  assert.ok(lines.includes("本周没有更新（2 人）"));
});

test("周报：没有动态但 touched_at 在窗口内也算更新；窗口截止后才建档的不出现；结尾话术随人数变", () => {
  const until = Date.parse("2026-12-01T02:00:00Z");
  const d = buildDigest([
    { id: "a", name: "甲", status: "writing", touched_at: "2026-11-28T01:00:00Z", created_at: "2026-10-01T00:00:00Z" },
    { id: "b", name: "乙", status: "writing", touched_at: "2026-12-01T03:00:00Z", created_at: "2026-12-01T03:00:00Z" },
  ], [], until);
  assert.deepEqual(d.updated, [{ name: "甲", text: "更新资料" }]);
  assert.deepEqual(d.idle, []);
  assert.equal(digestClosing(d), "请查阅本周进展");
  assert.equal(digestClosing({ idle: [1] }), "请查阅并更新以上没有进展的学员");
});

test("周报报告期：周二 10:00 前算上周二，周三重试仍是本周二；重名附学校", () => {
  assert.equal(lastTuesday10(Date.parse("2026-12-01T02:00:05Z")).toISOString(), "2026-12-01T02:00:00.000Z"); // 周二 10:00:05
  assert.equal(lastTuesday10(Date.parse("2026-12-02T03:00:00Z")).toISOString(), "2026-12-01T02:00:00.000Z"); // 周三 11:00 重试
  assert.equal(lastTuesday10(Date.parse("2026-12-01T01:58:00Z")).toISOString(), "2026-12-01T02:00:00.000Z"); // 提前 2 分钟触发也算本期
  assert.equal(lastTuesday10(Date.parse("2026-12-01T01:50:00Z")).toISOString(), "2026-11-24T02:00:00.000Z"); // 周二 9:50 还是上一期
  const d = buildDigest([
    { id: "a", name: "张三", status: "writing", touched_at: "2026-10-01T00:00:00Z", current_school: "复旦大学" },
    { id: "b", name: "张三", status: "writing", touched_at: "2026-10-01T00:00:00Z", current_school: null },
  ], [], Date.parse("2026-12-01T02:00:00Z"));
  assert.deepEqual(d.idle.map((x) => x.name).sort(), ["张三（复旦大学）", "张三（未填学校）"].sort());
});

test("周报按截止时刻分组：截止后才更新、才结单不影响这一期；起点可接上一期", () => {
  const until = Date.parse("2026-12-01T02:00:00Z");
  const since = Date.parse("2026-11-24T01:58:00Z"); // 上一期提前 2 分钟触发，从那一刻接着算
  const d = buildDigest([
    // 数据库按截止时刻算好的状态：甲截止前最后更新 11-20、窗口内没更新（12-02 的更新不算这一期）
    { id: "a", name: "甲", status: "writing", touched_at: "2026-11-20T00:00:00Z", updated: false },
    // 乙截止时还在办（12-02 才结单），仍算没更新
    { id: "b", name: "乙", status: "visa", touched_at: "2026-11-10T00:00:00Z", updated: false },
    // 丙在上一期提前触发后的 1 分钟内有更新，落在这一期
    { id: "c", name: "丙", status: "offer", touched_at: "2026-11-24T01:59:00Z", updated: true },
  ], [], until, since);
  assert.deepEqual(d.idle, [{ name: "乙", last: "11-10" }, { name: "甲", last: "11-20" }].sort((x, y) => x.name.localeCompare(y.name, "zh-CN")));
  assert.deepEqual(d.updated, [{ name: "丙", text: "更新资料" }]);
  assert.equal(digestLines(d)[0], "统计时间：11-24 09:58 至 12-01 10:00（北京时间）");
});

test("周报窗口：提前触发截到触发时刻；漏发一期后从最后发成功的截止接上；从没发过往前 7 天", () => {
  const iso = (d: { since: Date; until: Date }) => [d.since.toISOString(), d.until.toISOString()];
  const b1 = new Date("2026-12-01T02:00:00Z");
  // 12-01 09:58 提前触发：截到触发时刻（云函数把这个窗口存进 abroad_digest_runs，10:01 重试原样用）
  const first = digestWindow(b1, new Date("2026-12-01T01:58:00Z"), new Date("2026-11-24T02:00:00Z"));
  assert.deepEqual(iso(first), ["2026-11-24T02:00:00.000Z", "2026-12-01T01:58:00.000Z"]);
  // 12-08 整期没发成功，12-15 恢复：从 12-01 09:58 接上，不跳过一周
  const b3 = new Date("2026-12-15T02:00:00Z");
  assert.deepEqual(iso(digestWindow(b3, new Date("2026-12-15T02:00:03Z"), first.until)), ["2026-12-01T01:58:00.000Z", "2026-12-15T02:00:00.000Z"]);
  // 第一次发
  assert.deepEqual(iso(digestWindow(b3, new Date("2026-12-15T02:00:03Z"), null)), ["2026-12-08T02:00:00.000Z", "2026-12-15T02:00:00.000Z"]);
});

test("院校表提交：只改基本信息时，10 条长文志愿只带 id，不超网关上限；改一处只带那一处；移除带原值", () => {
  const long = "学".repeat(2000);
  const opened = Array.from({ length: 10 }, (_, k) => ({ id: `a${k}`, ver: "f".repeat(32), school: `S${k}`, major: "M", academic_req: long, app_status: k === 0 ? "已递交" : null }));
  const same = schoolFormPayload(opened, opened.map((a) => ({ ...a })));
  assert.ok(JSON.stringify(same).length < 2000, "原样提交不该带长文");
  assert.deepEqual(same.applications[3], { id: "a3", orig: {} });
  const edited = schoolFormPayload(opened, [{ ...opened[0], major: "N" }, ...opened.slice(2), { school: "新学校", major: "X" }]);
  assert.deepEqual(edited.applications[0], { id: "a0", major: "N", orig: { major: "M" } });
  assert.equal((edited.applications.at(-1) as Record<string, unknown>).school, "新学校");
  assert.deepEqual(edited.removed, [{ id: "a1", ver: "f".repeat(32) }]);
  const most = schoolFormPayload(opened, [opened[0]]); // 一次移除 9 条长志愿，也只带 id 和版本号
  assert.ok(JSON.stringify(most).length < 2000);
});

test("冲突后重新载入：草稿以最新值为底，只保留老师自己改过的字段，不会把学生刚改的专业改回去", () => {
  const opened = { major: "金融", graduation_date: "2026", notes: "" };
  const draft = { major: "金融", graduation_date: "2027", notes: "" }; // 老师只改了毕业时间
  const latest = { major: "经济", graduation_date: "2026", notes: "" }; // 学生期间改了专业
  assert.deepEqual(rebaseEdit(draft, opened, latest).draft, { major: "经济", graduation_date: "2027", notes: "" });
  assert.deepEqual(rebaseEdit({ a: "" }, { a: null as unknown as string }, { a: "x" }).draft, { a: "x" }); // null 和空串算没改
});

test("周报：任务完成写成「更新任务完成状态」，不报项数（勾了又取消、同名任务都不会报错数）", () => {
  const until = Date.parse("2026-12-01T02:00:00Z");
  const d = buildDigest([{ id: "a", name: "甲", status: "writing", touched_at: "2026-11-28T00:00:00Z", updated: true }], [
    { student_id: "a", kind: "task_done", at: "2026-11-28T01:00:00Z", text: "完成「个人陈述初稿」" },
    { student_id: "a", kind: "task", at: "2026-11-28T01:01:00Z", text: "修改日程「个人陈述初稿」" },
    { student_id: "a", kind: "task_done", at: "2026-11-28T01:02:00Z", text: "完成「个人陈述初稿」" },
  ], until, Date.parse("2026-11-24T02:00:00Z"));
  assert.equal(d.updated[0].text, "更新任务完成状态、更新日程");
});

test("新记一笔：佣金框清空就不提交（服务端按最新比例算），填 0 照提交；没改过的渠道、比例不提交", () => {
  const full = { amount: "1000", paid_on: "2026-11-27", channel: "渠道甲", commission_rate: "10", commission: "100", notes: "" };
  assert.deepEqual(Object.keys(newLedgerRow(full, "", new Set())).sort(), ["amount", "notes", "paid_on"]);
  assert.equal(newLedgerRow({ ...full, commission: "0" }, "0", new Set()).commission, "0");
  assert.deepEqual(Object.keys(newLedgerRow(full, " ", new Set(["commission_rate"]))).sort(), ["amount", "commission_rate", "notes", "paid_on"]);
});

test("编辑期间被刷新：我改过的字段原值不换成别人的新值，保存会被拦下（不会静默覆盖别人刚改的比例）", () => {
  const r = rebaseEdit({ commission_rate: "12", notes: "" }, { commission_rate: "10", notes: "" }, { commission_rate: "15", notes: "新备注" });
  assert.deepEqual(r.base, { commission_rate: "10", notes: "新备注" }); // 比例的原值仍是 10 → 服务端核对失败
  assert.deepEqual(r.draft, { commission_rate: "12", notes: "新备注" });
});

test("自己保存成功后：库内值等于我的草稿，不再算待核对的改动（负责老师逐个保存不会误报冲突）", () => {
  const r = rebaseEdit({ visa: "乙", resume: "" }, { visa: "甲", resume: "" }, { visa: "乙", resume: "" });
  assert.deepEqual(r.base, { visa: "乙", resume: "" });
  assert.deepEqual(r.draft, { visa: "乙", resume: "" });
});

test("连续两次刷新：甲 10→12、乙存 15、甲又改回 10、再刷新 → 比例跟着库内 15，最后保存不含比例（不会静默改回 10）", () => {
  let base: Record<string, string> = { commission_rate: "10", notes: "" };
  let draft: Record<string, string> = { commission_rate: "12", notes: "" };
  ({ draft, base } = rebaseEdit(draft, base, { commission_rate: "15", notes: "" }));
  assert.deepEqual([draft.commission_rate, base.commission_rate], ["12", "10"]); // 我改过：草稿、原值都不动 → 保存会被拦
  draft = { ...draft, commission_rate: "10" }; // 甲改回最初的 10
  ({ draft, base } = rebaseEdit(draft, base, { commission_rate: "15", notes: "新备注" }));
  assert.deepEqual(draft, { commission_rate: "15", notes: "新备注" });
  assert.deepEqual(base, { commission_rate: "15", notes: "新备注" });
  const d2: Record<string, string> = draft, b2: Record<string, string> = base;
  const changed = Object.keys(d2).filter((k) => d2[k] !== b2[k]);
  assert.deepEqual(changed, []); // 保存请求里没有佣金比例
});

test("按学生汇总月度收款：同月多笔、跨月分期按分累加不丢精度，最近收款日取最大日期", () => {
  const m = summarizePayments([
    { student_id: "s1", paid_on: "2026-10-15", amount: "10000.1" },
    { student_id: "s1", paid_on: "2026-12-01", amount: "5000.2" },
    { student_id: "s1", paid_on: "2026-12-03", amount: 0.05 },
    { student_id: "s2", paid_on: "2026-11-20", amount: "8000" },
  ]);
  assert.deepEqual(m.get("s1"), { total: 15000.35, lastPaid: "2026-12-03", byMonth: { "2026-10": 10000.1, "2026-12": 5000.25 } });
  assert.deepEqual(m.get("s2"), { total: 8000, lastPaid: "2026-11-20", byMonth: { "2026-11": 8000 } });
  assert.equal(m.get("s3"), undefined);
});

test("学生列表筛选：未付费筛选、本月/指定月份筛选与金额合计、渠道联动均准确", () => {
  const rows: DashboardStudentLike[] = [
    { name: "张三", status: "writing", channel: "渠道甲", paid: true, paid_total: 15000, paid_by_month: { "2026-10": 10000, "2026-12": 5000 } },
    { name: "李四", status: "consulting", channel: "渠道甲", paid: true, paid_total: 8000, paid_by_month: { "2026-12": 8000 } },
    { name: "王五", status: "consulting", channel: "渠道乙", paid: false, paid_total: 0, paid_by_month: {} },
    { name: "赵六", status: "offer", channel: "渠道甲", paid: false, paid_total: 0, paid_by_month: {} },
  ];
  // 默认全部：已付 2 / 未付 2，本月实收只算 12 月的 5000 + 8000 = 13000，累计实收 23000
  const all = filterDashboardStudents(rows, { search: "", channel: "all", status: "all", paid: "all", month: "all" }, "2026-12");
  assert.equal(all.totalCount, 4);
  assert.equal(all.paidCount, 2);
  assert.equal(all.unpaidCount, 2);
  assert.equal(all.thisMonthCount, 2);
  assert.equal(all.thisMonthAmount, 13000);
  assert.equal(all.filteredAmount, 23000);
  assert.deepEqual(all.paymentMonths, ["2026-12", "2026-10"]);

  // 筛未付费：只出王五、赵六，状态计数只计未付费学生，汇总栏仍保留总 4 / 已付 2 / 未付 2
  const unpaid = filterDashboardStudents(rows, { search: "", channel: "all", status: "all", paid: "unpaid", month: "all" }, "2026-12");
  assert.deepEqual(unpaid.filtered.map((s) => s.name), ["王五", "赵六"]);
  assert.deepEqual(unpaid.statusCounts, { all: 2, consulting: 1, offer: 1 });
  assert.equal(unpaid.totalCount, 4);
  assert.equal(unpaid.unpaidCount, 2);

  // 筛 2026-12（本月）：只出张三、李四，金额按 12 月实收算 13000（不含张三 10 月的 10000）
  const dec = filterDashboardStudents(rows, { search: "", channel: "all", status: "all", paid: "all", month: "2026-12" }, "2026-12");
  assert.deepEqual(dec.filtered.map((s) => s.name), ["张三", "李四"]);
  assert.equal(dec.filteredAmount, 13000);

  // 筛 2026-10：只出张三，金额 10000
  const oct = filterDashboardStudents(rows, { search: "", channel: "all", status: "all", paid: "all", month: "2026-10" }, "2026-12");
  assert.deepEqual(oct.filtered.map((s) => s.name), ["张三"]);
  assert.equal(oct.filteredAmount, 10000);

  // 叠加渠道（渠道甲）+ 未付费：汇总栏按渠道甲算 3 名（已付 2 / 未付 1），列表只出赵六
  const chanUnpaid = filterDashboardStudents(rows, { search: "", channel: "渠道甲", status: "all", paid: "unpaid", month: "all" }, "2026-12");
  assert.deepEqual(chanUnpaid.filtered.map((s) => s.name), ["赵六"]);
  assert.equal(chanUnpaid.totalCount, 3);
  assert.equal(chanUnpaid.paidCount, 2);
  assert.equal(chanUnpaid.unpaidCount, 1);
  assert.equal(chanUnpaid.thisMonthAmount, 13000);
});
