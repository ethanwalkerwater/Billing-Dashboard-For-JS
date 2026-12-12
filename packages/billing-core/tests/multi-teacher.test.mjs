import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

import {
  DEPARTED_TEACHER,
  aggregateRecords,
  buildReportFromCsv,
  normalizeRow,
  splitAmount,
  splitTeachers,
  teacherShare,
} from "../src/report-core.js";
import { buildPayrollReport } from "../src/payroll-core.js";

const fixture = (name) => fs.readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
const cents = (value) => Math.round(value * 100);
// 仓库公开，测试里也不写原名
const departed = Buffer.from("5byg5paH6LGq", "base64").toString();

function row(overrides = {}) {
  return {
    学生: "学生A-101",
    老师: "张老师",
    课程类型: "Alevel数学",
    授课类型: "1v1",
    上课时间: "2026/12/01 10:00",
    下课时间: "2026/12/01 12:00",
    课程单价: "500",
    课程时长: "2",
    课程总价格: "1000",
    临时取消: "",
    ...overrides,
  };
}

test("splitTeachers 按逗号、中文逗号、顿号拆，去空去重保留顺序", () => {
  assert.deepEqual(splitTeachers("蒋思芸,张劭景"), ["蒋思芸", "张劭景"]);
  assert.deepEqual(splitTeachers(" 蒋思芸，张劭景、李寅鑫 "), ["蒋思芸", "张劭景", "李寅鑫"]);
  assert.deepEqual(splitTeachers("李寅鑫"), ["李寅鑫"]);
  assert.deepEqual(splitTeachers("张劭景,,张劭景、"), ["张劭景"]);
  assert.deepEqual(splitTeachers(""), []);
  assert.deepEqual(splitTeachers(undefined), []);
});

test("splitAmount 按分平分，零头给排前面的老师，合计守恒", () => {
  assert.deepEqual(splitAmount(1000, 3), [333.34, 333.33, 333.33]);
  assert.deepEqual(splitAmount(1000, 2), [500, 500]);
  assert.deepEqual(splitAmount(0.05, 3), [0.02, 0.02, 0.01]);
  assert.deepEqual(splitAmount(0, 2), [0, 0]);
  for (const [amount, count] of [[1000, 3], [333.33, 2], [0.01, 4], [-100, 3], [1234.56, 7]]) {
    assert.equal(splitAmount(amount, count).reduce((total, share) => total + cents(share), 0), cents(amount));
  }
});

test("normalizeRow 读出老师数组；学生视角老师栏用「、」连接", () => {
  const single = normalizeRow(row(), 2);
  assert.deepEqual(single.teachers, ["张老师"]);
  assert.equal(single.teacher, "张老师");

  const pair = normalizeRow(row({ 老师: "张老师,李老师" }), 2);
  assert.deepEqual(pair.teachers, ["张老师", "李老师"]);
  assert.equal(pair.teacher, "张老师、李老师");
  assert.equal(pair.amount, 1000);
  assert.deepEqual(pair.issues, []);

  const empty = normalizeRow(row({ 老师: "" }), 2);
  assert.deepEqual(empty.teachers, []);
  assert.equal(empty.teacher, "");
  assert.deepEqual(empty.issues.map((issue) => issue.code), ["missing_teacher"]);
});

test("teacherShare：单老师原样返回（不按分取整），多老师按位置取份额", () => {
  assert.equal(teacherShare({ teachers: ["张老师"], amount: 333.333333 }, "张老师"), 333.333333);
  const record = { teachers: ["张老师", "李老师", "王老师"], amount: 1000 };
  assert.equal(teacherShare(record, "张老师"), 333.34);
  assert.equal(teacherShare(record, "王老师"), 333.33);
  assert.equal(teacherShare(record, "李老师", 900), 300);
});

test("老师视角：每节每位老师记 1 节、全时长，金额平分；学生侧金额不翻倍", () => {
  const records = [normalizeRow(row({ 老师: "张老师、李老师、王老师", 课程总价格: "1000" }), 2)];
  const result = (view, entity) => aggregateRecords(records, view, "2026-12", entity);
  assert.deepEqual(["张老师", "李老师", "王老师"].map((name) => result("teacher", name).totals), [
    { lessons: 1, duration: 2, amount: 333.34, cancelledLessons: 0, cancelledDuration: 0, cancelledAmount: 0, issueCount: 0 },
    { lessons: 1, duration: 2, amount: 333.33, cancelledLessons: 0, cancelledDuration: 0, cancelledAmount: 0, issueCount: 0 },
    { lessons: 1, duration: 2, amount: 333.33, cancelledLessons: 0, cancelledDuration: 0, cancelledAmount: 0, issueCount: 0 },
  ]);
  const student = result("student", "学生A-101");
  assert.equal(student.totals.lessons, 1);
  assert.equal(student.totals.amount, 1000);
  assert.equal(student.groups.length, 1);
  assert.equal(student.groups[0].counterparty, "张老师、李老师、王老师");
  // 汇总复制记录，不改原记录
  assert.equal(records[0].amount, 1000);
});

test("取消课先按取消比例算整节，再平分", () => {
  const records = [normalizeRow(row({ 老师: "张老师，李老师", 临时取消: "0h-70%", 课程总价格: "700" }), 2)];
  const zhang = aggregateRecords(records, "teacher", "2026-12", "张老师");
  const li = aggregateRecords(records, "teacher", "2026-12", "李老师");
  assert.equal(zhang.totals.amount, 350);
  assert.equal(zhang.totals.cancelledAmount, 350);
  assert.equal(zhang.totals.cancelledLessons, 1);
  assert.equal(zhang.totals.cancelledDuration, 2);
  assert.equal(li.totals.amount + zhang.totals.amount, 700);
  assert.equal(aggregateRecords(records, "student", "2026-12", "学生A-101").totals.amount, 700);
});

test("优惠课先按优惠算整节，再平分", () => {
  const csv = [
    "学生,老师,课程类型,授课类型,上课时间,下课时间,课程单价,课程时长,课程总价格,临时取消,价格优惠",
    "学生A-101,张老师、李老师,英语试听,1v1,2026/12/01 10:00,2026/12/01 11:00,520,1,416,,试听-80%",
    "学生A-101,张老师、李老师,雅思,1v1,2026/12/02 10:00,2026/12/02 12:00,800,2,0,,赠课-免费",
  ].join("\n");
  const data = buildReportFromCsv(csv, "promo.csv");
  assert.equal(data.views.teacher["2026-12"]["张老师"].totals.amount, 208);
  assert.equal(data.views.teacher["2026-12"]["李老师"].totals.amount, 208);
  assert.equal(data.views.teacher["2026-12"]["张老师"].totals.lessons, 2);
  assert.equal(data.views.student["2026-12"]["学生A-101"].totals.amount, 416);
  assert.equal(data.qualityIssues.length, 0);
});

test("对照夹具：老师份额合计 = 课程金额，学生侧每节只算一次（Python 版用同一份期望值）", () => {
  const expected = JSON.parse(fixture("multi-teacher.expected.json"));
  const data = buildReportFromCsv(fixture("multi-teacher.csv"), "multi-teacher.csv");
  const month = expected.month;
  for (const view of ["teacher", "student"]) {
    const actual = Object.fromEntries(Object.entries(data.views[view][month]).map(([name, result]) => [
      name,
      { lessons: result.totals.lessons, duration: result.totals.duration, amount: result.totals.amount },
    ]));
    assert.deepEqual(actual, expected[view]);
    assert.deepEqual(
      Object.fromEntries(data.entityOptions[view][month].map((option) => [option.name, option.amount])),
      Object.fromEntries(Object.entries(expected[view]).map(([name, totals]) => [name, totals.amount])),
    );
  }
  // 每节课所有老师份额之和 = 这节课金额
  for (const record of Object.values(data.recordsByRow)) {
    if (!record.teachers.length) continue;
    const shares = [...new Set(record.teachers)].map((name) => teacherShare(record, name));
    assert.equal(shares.reduce((total, share) => total + cents(share), 0), cents(record.amount), `第 ${record.rawRow} 行`);
  }
  const teacherTotal = Object.values(expected.teacher).reduce((total, entry) => total + cents(entry.amount), 0);
  const lessonTotal = Object.values(data.recordsByRow).filter((record) => record.teachers.length).reduce((total, record) => total + cents(record.amount), 0);
  assert.equal(teacherTotal, lessonTotal);
  assert.equal(data.recordsByRow["2"].teacher, "张老师、李老师、王老师");
  assert.equal(data.views.student[month]["学生A-101"].groups.find((group) => group.rawRows.includes(2)).counterparty, "张老师、李老师、王老师");
  assert.equal(data.issueCounts.missing_teacher, 1);
  assert.equal(data.qualityIssues.find((issue) => issue.code === "missing_teacher").rawRow, 6);
});

test("离职老师和在职老师合上：按全部人数平分，离职那份记在「已离职老师」名下", () => {
  const csv = [
    "学生,老师,课程类型,授课类型,上课时间,下课时间,课程单价,课程时长,课程总价格,临时取消",
    `学生A-101,"${departed},张劭景",数学,1v1,2026/12/01 10:00,2026/12/01 12:00,500,2,1000,`,
  ].join("\n");
  const data = buildReportFromCsv(csv, "departed.csv");
  const record = data.recordsByRow["2"];
  assert.deepEqual(record.teachers, [DEPARTED_TEACHER, "张劭景"]);
  assert.equal(record.teacher, `${DEPARTED_TEACHER}、张劭景`);
  assert.equal(data.views.teacher["2026-12"]["张劭景"].totals.amount, 500);
  assert.equal(data.views.teacher["2026-12"][DEPARTED_TEACHER].totals.amount, 500);
  assert.equal(data.views.student["2026-12"]["学生A-101"].totals.amount, 1000);

  const payroll = buildPayrollReport(data, {});
  assert.deepEqual(Object.keys(payroll.byMonth["2026-12"]), ["张劭景"]);
  assert.equal(payroll.byMonth["2026-12"]["张劭景"].lessonFee, 500);
});

test("薪资：课时费、课时反馈奖金按各自份额；提成按学生付费只算一次", () => {
  const csv = [
    "学生,老师,课程类型,授课类型,上课时间,下课时间,课程单价,课程时长,课程总价格,临时取消",
    "学生A-101,张老师、李老师、王老师,数学,1v1,2026/12/01 10:00,2026/12/01 12:00,500,2,1000,",
    "学生A-101,张老师,数学,1v1,2026/12/02 10:00,2026/12/02 12:00,500,2,1000,",
  ].join("\n");
  const payroll = buildPayrollReport(buildReportFromCsv(csv, "pay.csv"), {
    baseSalaries: [
      { teacher: "张老师", employmentType: "兼职", baseSalary: 0 },
      { teacher: "李老师", employmentType: "全职", baseSalary: 100 },
    ],
    studentOwnership: [{ student: "学生A-101", ownerTeacher: "李老师", serviceTeacher: "王老师" }],
  }).byMonth["2026-12"];
  assert.equal(payroll["张老师"].lessonFee, 1333.34);
  assert.equal(payroll["李老师"].lessonFee, 333.33);
  assert.equal(payroll["王老师"].lessonFee, 333.33);
  assert.equal(["张老师", "李老师", "王老师"].reduce((total, name) => total + cents(payroll[name].lessonFee), 0), cents(2000));
  // 兼职 60%、全职缺评分 47%：奖金 = 各自课时费 × 各自系数
  assert.equal(payroll["张老师"].lessonBaseBonus, 800.004);
  assert.equal(payroll["李老师"].lessonBaseBonus, 156.6651);
  // 学生付 2000，归属 20%、服务 7% 各只算一次
  assert.equal(payroll["李老师"].ownerCommission, 400);
  assert.equal(payroll["王老师"].serviceCommission, 140);
  assert.equal(payroll["张老师"].ownerCommission + payroll["张老师"].serviceCommission, 0);
  // 底薪扣减按老师自己的底薪，不随合课变化
  assert.equal(payroll["李老师"].baseSalaryDeduction, 120);
  assert.equal(payroll["张老师"].baseSalaryDeduction, 0);
});

test("学生视角：同一组老师课表里先后顺序不同也归成一行；老师份额仍按课表原顺序分零头", () => {
  const ab = normalizeRow(row({ 老师: "张老师,李老师", 课程总价格: "333.33", 课程单价: "166.665" }), 2);
  const ba = normalizeRow(row({ 老师: "李老师,张老师", 课程总价格: "333.33", 课程单价: "166.665", 上课时间: "2026/12/02 10:00", 下课时间: "2026/12/02 12:00" }), 3);
  assert.equal(ab.teacher, ba.teacher);
  const student = aggregateRecords([ab, ba], "student", "2026-12", "学生A-101");
  assert.equal(student.groups.length, 1);
  assert.equal(student.groups[0].counterparty, ab.teacher);
  assert.equal(student.totals.amount, 666.66);
  assert.deepEqual(ba.teachers, ["李老师", "张老师"]);
  assert.equal(teacherShare(ba, "李老师"), 166.67);
  assert.equal(teacherShare(ab, "张老师"), 166.67);
});
