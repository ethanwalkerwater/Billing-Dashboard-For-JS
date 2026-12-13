import assert from "node:assert/strict";
import { test } from "node:test";

import { Fail, changes, clean, value } from "../functions/abroad-api/rules";
import type { Member } from "../functions/abroad-api/rules";

const staff: Member = { user_id: "u1", name: "成员", role: "staff", active: true };
const admin: Member = { ...staff, role: "admin" };
const throws = (fn: () => unknown, msg: RegExp) => assert.throws(fn, (e: unknown) => e instanceof Fail && msg.test(e.message));

test("成员不能改佣金比例和推荐渠道，管理员可以", () => {
  throws(() => clean("students", { commission_rate: 10 }, false, staff), /只有管理员/);
  throws(() => clean("students", { channel: "渠道甲" }, false, staff), /只有管理员/);
  throws(() => clean("students", { name: "新学生", channel: "渠道甲" }, true, staff), /只有管理员/);
  assert.deepEqual(clean("students", { channel: "渠道甲" }, false, admin), { channel: "渠道甲" });
  assert.deepEqual(clean("students", { commission_rate: "12.35" }, false, admin), { commission_rate: 12.35 });
});

test("白名单外的字段、表名一律拒绝", () => {
  throws(() => clean("students", { touched_at: "2026-01-01" }, false, admin), /不能改/);
  throws(() => clean("abroad_members", { role: "admin" }, false, admin), /未知数据/);
  throws(() => clean("applications", { student_id: "x" }, true, admin), /不能改/);
});

test("必填、长度、格式", () => {
  throws(() => clean("students", { name: "  " }, true, admin), /请填写姓名/);
  throws(() => clean("tasks", {}, true, admin), /请填写任务/);
  throws(() => clean("students", { name: "x".repeat(201) }, false, admin), /太长/);
  throws(() => clean("applications", { link: "javascript:alert(1)" }, true, admin), /http/);
  throws(() => value("date", "2026-13-45", "due"), /格式不对/);
  throws(() => value("pct", 101, "commission_rate"), /0–100/);
  throws(() => value("stage", "hacked", "status"), /格式不对/);
  assert.equal(value("money", "1999.99", "amount"), 1999.99);
  throws(() => value("money", "1.005", "amount"), /两位小数/);
  throws(() => value("money", "-5", "amount"), /正数/);
  throws(() => value("date", "2026-02-30", "due"), /格式不对/);
  assert.equal(value("date", "2028-02-29", "due"), "2028-02-29");
  throws(() => value("pct", "8.255", "commission_rate"), /两位小数/);
  assert.equal(value("text", "  去掉空格  ", "school"), "去掉空格");
  assert.equal(value("text", "", "school"), null);
});

test("服务项只认定义过的类型，数量夹在 1–20", () => {
  assert.deepEqual(value("services", [{ type: "personal_statement", qty: 99 }, { type: "visa" }], "services"), [{ type: "personal_statement", qty: 1 }, { type: "visa", qty: 1 }]);
  throws(() => value("services", [{ type: "free_money", qty: 1 }], "services"), /格式不对/);
  assert.deepEqual(value("teachers", { visa: " Amy ", nope: "x", resume: "" }, "service_teachers"), { visa: "Amy" });
});

test("原样保存不算改动；金额、比例、序号按数值比，成绩等文字按原样比", () => {
  assert.equal(changes("scores", { subject: "雅思", estimated: "7" }, { subject: "雅思", estimated: "7" }), false);
  assert.equal(changes("scores", { estimated: "7.0" }, { estimated: "7" }), true); // 7 → 7.0 是真改动，不能吞掉
  assert.equal(changes("scores", { actual: "6.50" }, { actual: "6.5" }), true);
  assert.equal(changes("ledger", { amount: 1000, commission_rate: 10 }, { amount: "1000.00", commission_rate: "10" }), false);
  assert.equal(changes("ledger", { amount: 1200 }, { amount: "1000.00" }), true); // 记账重发改了金额要提示
  assert.equal(changes("applications", { seq: 2, school: "" }, { seq: "2", school: null }), false);
  assert.equal(changes("students", { services: [{ type: "visa", qty: 1 }], service_teachers: { visa: "李", resume: "周" } },
    { services: [{ qty: 1, type: "visa" }], service_teachers: { resume: "周", visa: "李" } }), false); // jsonb 键顺序不同也算一样
  assert.equal(changes("students", { status: "offer" }, { status: "writing" }), true);
});
