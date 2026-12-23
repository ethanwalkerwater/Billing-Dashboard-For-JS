import test from "node:test";
import assert from "node:assert/strict";
import { buildPayrollReport, validateEveningPayrollRow } from "../src/payroll-core.js";
import { buildReportFromCsv, eveningMonthlyFee } from "../src/report-core.js";

const header = "学生,老师,课程类型,上课时间,下课时间,课程单价,课程时长,课程总价格,临时取消,授课类型";
const row = (date, students, teachers, from = "17:00", to = "20:00", cancel = "") =>
  `"${students}","${teachers}",晚托班,${date} ${from},${date} ${to},,,,${cancel},晚托班`;
const report = (...rows) => buildReportFromCsv([header, ...rows].join("\n"));

test("晚托第 10 天仍在低档，第 11 天才升档", () => {
  for (const days of [1, 9, 10]) assert.equal(eveningMonthlyFee(days), 15800);
  for (const days of [11, 16, 17, 31]) assert.equal(eveningMonthlyFee(days), 16800);
});

test("晚托按学生自然月去重出席日，老师按个人值班时段独立计薪", () => {
  const data = report(
    ...Array.from({ length: 10 }, (_, i) => row(`2026/11/${i + 1}`, "学甲,学乙", "")),
    row("2026/11/10", "学乙", "", "20:00", "21:00"),
    row("2026/11/11", "学甲", ""),
    row("2026/12/01", "学甲", ""),
    row("2026/11/01", "", "师甲,师乙", "17:00", "18:00"),
    row("2026/11/01", "", "师丙", "18:00", "20:00"),
  );
  const students = data.views.student["2026-11"];
  assert.equal(students.学甲.totals.amount, 16800);
  assert.equal(students.学乙.totals.amount, 15800);
  assert.equal(students.学乙.totals.duration, 31);
  assert.equal(students.学乙.groups[0].eveningDays, 10);
  assert.equal(students.学乙.groups[0].rawRows.length, 11);
  assert.equal(data.views.student["2026-12"].学甲.totals.amount, 15800);
  const teachers = data.views.teacher["2026-11"];
  assert.equal(teachers.师甲.totals.amount, 800);
  assert.equal(teachers.师乙.totals.amount, 800);
  assert.equal(teachers.师丙.totals.amount, 1600);
  assert.deepEqual(data.issueCounts, { evening_unmatched: 12 });
  assert.ok(data.qualityIssues.every((issue) => issue.date !== "2026-11-01"));
});

test("取消不计天数，零出席不收费，第 17 天仍按高档收费", () => {
  assert.equal(eveningMonthlyFee(0), 0);
  const data = report(row("2026/11/01", "学甲", "", "17:00", "20:00", "0h-70%"));
  assert.deepEqual(data.entityOptions.student["2026-11"], []);
  assert.equal(report(...Array.from({ length: 17 }, (_, i) => row(`2026/11/${i + 1}`, "学甲", ""))).views.student["2026-11"].学甲.totals.amount, 16800);
});

test("空行、无效起止时间和个人重叠时段均提示原始行", () => {
  const day = "2026/11/01";
  for (const invalid of [row(day, "", ""), row(day, "", "师甲", "18:00", "17:00"), row(day, "学甲", "", "17:60")]) {
    assert.throws(() => report(invalid), /第 2 行/);
  }
  assert.throws(() => report(row(day, "", "师甲,师乙"), row(day, "", "师甲", "18:00", "19:00")), /师甲.*第 2 行.*第 3 行/);
  assert.throws(() => report(row(day, "学甲", ""), row(day, "学甲", "")), /学甲.*重叠/);
});

test("晚托先按月累计个人分钟数再取分，最后和普通课一起乘老师系数", () => {
  const data = report(
    row("2026/11/01", "学甲,学乙", ""),
    row("2026/11/01", "", "师甲,师乙", "17:00", "17:20"),
    row("2026/11/01", "", "师甲,师乙", "17:20", "17:40"),
    row("2026/11/01", "", "师甲,师乙", "17:40", "18:00"),
    "学甲,师甲,数学,2026/11/02 14:00,2026/11/02 15:00,1000,1,1000,,1v1",
  );
  const { 师甲, 师乙 } = buildPayrollReport(data, {
    baseSalaries: [{ teacher: "师甲", employmentType: "全职", baseSalary: 500 }],
  }).byMonth["2026-11"];
  assert.equal(师甲.lessonFee, 1800);
  assert.equal(师甲.lessonBaseBonus, 846);
  assert.equal(师甲.bonusSalary, 246);
  assert.equal(师乙.lessonFee, 800);
  assert.equal(师乙.lessonBaseBonus, 480);
});

test("只有普通课学费参与归属和服务提成，纯晚托学生不生成提成", () => {
  const day = "2026/11/01";
  const data = report(row(day, "学甲,学乙", ""), row(day, "", "师甲"),
    "学甲,师甲,数学,2026/11/02 14:00,2026/11/02 15:00,1000,1,1000,,1v1");
  const salary = buildPayrollReport(data, {
    studentOwnership: ["学甲", "学乙"].map(student => ({ student, ownerTeacher: "师甲", serviceTeacher: "师甲" })),
  }).byMonth["2026-11"].师甲;
  assert.equal(data.views.student["2026-11"].学甲.totals.amount, 16800);
  assert.equal(salary.lessonFee, 3400);
  assert.equal(salary.ownerCommission, 200);
  assert.equal(salary.serviceCommission, 70);
  assert.deepEqual(salary.commissionRows.map(r => r.student), ["学甲", "学甲"]);
});

test("晚托工资汇总导入拦截学生账单、错误时薪和未拆分老师", () => {
  const valid = { month: "2026-12", teacher: "师甲", student: "", duration: 0.333333, amount: 266.67 };
  validateEveningPayrollRow(valid);
  for (const invalid of [{ teacher: "" }, { teacher: "师甲,师乙" }, { amount: 800 }, { student: "学甲", amount: 15800 }]) {
    assert.throws(() => validateEveningPayrollRow({ ...valid, ...invalid }), /老师视图/);
  }
});

test("旧日程按人按日补一次，明确值班优先，学生保留原时段", () => {
  const day = "2026/12/15";
  const data = report(
    row(day, "学甲", "师甲,师乙,师丙"), row(day, "学乙", "师甲"),
    row(day, "", "师乙", "18:00", "18:30"),
    row(day, "", "师丙", "17:00", "18:00", "提前取消-0%"),
    row("2026/12/16", "学甲", "师甲", "17:00", "20:00", "学生病假-0%"),
  );
  const teachers = data.views.teacher["2026-12"];
  assert.equal(teachers.师甲.totals.amount, 800);
  assert.equal(teachers.师甲.totals.duration, 1);
  assert.deepEqual(teachers.师甲.groups[0].rawRows, [2, 3]);
  assert.equal(teachers.师乙.totals.amount, 400);
  assert.equal(teachers.师丙, undefined);
  const student = data.views.student["2026-12"].学甲;
  assert.equal(student.totals.duration, 3);
  assert.equal(student.totals.amount, 15800);
  assert.equal(student.groups[0].counterparty, "");
  assert.equal(data.qualityIssues.length, 0);
});
