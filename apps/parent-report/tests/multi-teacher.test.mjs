import test from "node:test";
import assert from "node:assert/strict";

import { buildReportFromCsv } from "@jingshi/billing-core";
import { buildParentReportData } from "../src/parent-report-data.mjs";
import {
  activeTeacherNamesOf,
  buildRawScheduleLookup,
  buildStudentReports,
  parseCompleteBillingCsv,
  reportBlockers,
} from "../src/student-billing-batch-data.mjs";
import { buildConfirmedReport, prepareReportForEditing } from "../web/src/report-model.js";

const STUDENT = "演示甲-901";
const MONTH = "2026-12";
const SCHEDULE = [
  "学生,老师,课程类型,授课类型,上课时间,下课时间,课程单价,课程时长,课程总价格,临时取消,价格优惠",
  `${STUDENT},"张老师,李老师",雅思,1v1,2026/12/01 10:00,2026/12/01 12:00,500,2,1000,,`,
  `${STUDENT},张老师,雅思,1v1,2026/12/03 10:00,2026/12/03 12:00,500,2,1000,,`,
  "演示乙-902,李老师,数学,1v1,2026/12/04 10:00,2026/12/04 11:00,800,1,800,,",
].join("\n");

// 照课时账单「学生」视角导出的列拼一份收费 CSV
function billingCsvFromCore() {
  const result = buildReportFromCsv(SCHEDULE, "schedule.csv").views.student[MONTH][STUDENT];
  const header = "学生名,月份,老师,课程类型,授课类型,取消/上课状态,价格优惠,总时长（h）,取消时长（h）,课程单价（¥）,折扣（%）,折扣原因,总金额（¥）,实际金额（¥）,原始行";
  const lines = result.groups.map((group) => [
    STUDENT, MONTH, group.counterparty, group.courseType, group.teachingType, group.cancellationStatus, group.discountStatus,
    group.duration, group.cancelledDuration, group.unitPriceLabel, 100, "", group.amount, group.amount, group.rawRows.join(" "),
  ].map((cell) => `"${cell}"`).join(","));
  return [header, ...lines].join("\n");
}

test("家长报告：合上的课一节一行一笔钱，老师栏显示两位；老师档案每人 1 节、全时长", () => {
  const report = buildParentReportData(SCHEDULE, { student: STUDENT, month: MONTH });
  assert.equal(report.totals.lessonCount, 2);
  assert.equal(report.totals.payableAmount, 2000);
  assert.deepEqual(report.courseLines.map((line) => [line.teacher, line.lessonCount, line.payableAmount]), [
    ["张老师", 1, 1000],
    ["张老师、李老师", 1, 1000],
  ]);
  assert.equal(report.lessons.find((lesson) => lesson.date === "2026-12-01").teacher, "张老师、李老师");

  const byName = Object.fromEntries(report.teachers.map((teacher) => [teacher.name, teacher]));
  assert.deepEqual(Object.keys(byName).sort(), ["张老师", "李老师"].sort());
  assert.equal(byName["张老师"].studentLessonCount, 2);
  assert.equal(byName["张老师"].studentDuration, 4);
  assert.equal(byName["李老师"].studentLessonCount, 1);
  assert.equal(byName["李老师"].studentDuration, 2);
  // 老师当月统计来自 billing-core 老师视角：李老师 = 合课 1 节 2h + 演示乙 1 节 1h
  assert.equal(byName["李老师"].monthlyTotalLessons, 2);
  assert.equal(byName["李老师"].monthlyTotalDuration, 3);
  assert.equal(report.moreTeachers.some((teacher) => teacher.actualName === "李老师"), false);
});

test("学生账单：合课按课表对上，金额不翻倍，两位老师都进授课老师", () => {
  const rows = parseCompleteBillingCsv(billingCsvFromCore(), "billing.csv");
  const [report] = buildStudentReports(rows, buildRawScheduleLookup(SCHEDULE));
  assert.equal(report.totals.payableAmount, 2000);
  assert.equal(report.lessons.length, 2);
  const pair = report.courseLines.find((line) => line.teacher === "张老师、李老师");
  assert.equal(pair.payableAmount, 1000);
  assert.deepEqual(pair.rawRows, [2]);
  assert.deepEqual(report.activeTeacherNames, ["李老师", "张老师"]);
  assert.deepEqual(reportBlockers(report), []);

  // 校对页确认后重算授课老师，合课的两位都在
  const confirmed = buildConfirmedReport(prepareReportForEditing(report));
  assert.deepEqual(confirmed.activeTeacherNames, ["李老师", "张老师"]);
});

test("activeTeacherNamesOf 拆开、去重、去空", () => {
  assert.deepEqual(activeTeacherNamesOf(["张老师、李老师", "张老师", "", undefined]), ["李老师", "张老师"]);
});
