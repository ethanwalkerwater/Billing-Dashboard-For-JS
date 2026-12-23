import test from "node:test";
import assert from "node:assert/strict";
import { buildParentReportData } from "../src/parent-report-data.mjs";
import { buildConfirmedReport, prepareReportForEditing, updateCourseLine, updatePrepay, validateReport } from "../web/src/report-model.js";
import { renderStudentBillingReportHtml } from "../src/render-student-billing-report.mjs";

import {
  cleanStudentName,
  parseRawRows,
  safeFileName,
  parseCompleteBillingCsv,
  buildRawScheduleLookup,
  buildStudentReports,
  reportBlockers,
} from "../src/student-billing-batch-data.mjs";

const eveningSchedule = `学生,老师,课程类型,上课时间,下课时间,临时取消
甲-0001、甲-0002,老师乙、老师丙,晚托班,2026/12/01 17:00,2026/12/01 18:00,
甲-0001,,晚托班,2026/12/01 18:00,2026/12/01 20:00,
甲-0002,,晚托班,2026/12/02 17:00,2026/12/02 20:00,
甲-0001,,晚托班,2026/12/03 17:00,2026/12/03 20:00,提前取消-0%
,老师乙,晚托班,2026/12/01 18:00,2026/12/01 19:00,`;
const eveningBill = `学生名,月份,老师,课程类型,授课类型,总时长（h）,折扣（%）,总金额（¥）,实际金额（¥）,原始行,晚托出席天数
甲-0001,2026-12,,晚托班,晚托班,3,90,15800,14220,2 3,1`;

test("晚托按学生和自然月收一次，保留分段出席和折扣，校对课时不改变月费", () => {
  const direct = buildParentReportData(eveningSchedule, { student: "甲-0001", month: "2026-12" });
  assert.equal(direct.totals.payableAmount, 15800);
  assert.equal(direct.totals.lessonCount, 1);
  assert.deepEqual(direct.teachers, []);
  const [report] = buildStudentReports(parseCompleteBillingCsv(eveningBill), buildRawScheduleLookup(eveningSchedule));
  let edited = prepareReportForEditing(report);
  assert.deepEqual(validateReport(edited), []);
  assert.equal(edited.lessons.length, 2);
  assert.equal(edited.totals.duration, 3);
  edited = updateCourseLine(edited, 0, "duration", "4");
  assert.equal(edited.totals.grossAmount, 15800);
  assert.equal(edited.totals.payableAmount, 14220);
  const confirmed = buildConfirmedReport(edited);
  assert.deepEqual(confirmed.activeTeacherNames, []);
  const html = renderStudentBillingReportHtml(confirmed, [], { embedTeacherPhotos: false });
  assert.match(html, /<td>包月 · 1天<\/td>/);
  assert.match(html, /¥14,220/);
  assert.doesNotMatch(html, /未填写老师|老师乙|老师丙|¥包月/);
  edited = updateCourseLine(edited, 0, "payableAmount", "14000");
  assert.ok(validateReport(edited).some((issue) => issue.message.includes("修改原因")));
});

test("晚托拦截重复月费、缺失月费、重叠课表、错误档位和出席天数", () => {
  const rows = parseCompleteBillingCsv(eveningBill);
  const blockers = (input, csv = eveningSchedule) =>
    reportBlockers(buildStudentReports(input, buildRawScheduleLookup(csv))[0]).map((issue) => issue.message).join();
  assert.match(blockers([...rows, ...rows]), /月费重复/);
  assert.match(blockers([{ ...rows[0], courseType: "数学", eveningDays: null }]), /月费缺失/);
  assert.match(blockers([{ ...rows[0], eveningDays: 2 }]), /出席天数/);
  assert.match(blockers([{ ...rows[0], grossAmount: 16800 }]), /月费原价/);
  assert.match(blockers(rows, eveningSchedule.replace("18:00", "18:30")), /重叠/);
  assert.throws(() => parseCompleteBillingCsv(eveningBill.replace("晚托出席天数", "")), /重新导出/);
});

test("cleanStudentName removes trailing ids and dangling dashes", () => {
  assert.equal(cleanStudentName("Martin 程小川-3735"), "Martin 程小川");
  assert.equal(cleanStudentName("Pippa-3140"), "Pippa");
  assert.equal(cleanStudentName("Hunter-"), "Hunter");
  assert.equal(cleanStudentName("叶小松"), "叶小松");
});

test("safeFileName strips path-hostile characters", () => {
  assert.equal(safeFileName("Martin/程小川:2026"), "Martin程小川2026");
  assert.equal(safeFileName("  Ada   Wang  "), "Ada Wang");
});

test("parseRawRows reads whitespace-separated raw row numbers", () => {
  assert.deepEqual(parseRawRows("6031 6032 6444"), [6031, 6032, 6444]);
  assert.deepEqual(parseRawRows(""), []);
});

test("parseCompleteBillingCsv parses grouped billing rows", () => {
  const csv = `学生名,月份,老师,课程类型,授课类型,取消/上课状态,总时长（h）,取消时长（h）,课程单价（¥）,折扣（%）,折扣原因,总金额（¥）,实际金额（¥）,原始行
"Martin 程小川-3735",2026-03,李品轩,Alevel物理,1v1,正常上课,2,0,"1,000",100,,2000,2000,"2 3"
"Hunter-",2026-03,高老师,IG物理,1v1,正常上课,1,0,800,100,,800,800,"4"`;

  const rows = parseCompleteBillingCsv(csv, "fixture.csv");

  assert.equal(rows.length, 2);
  assert.equal(rows[0].studentName, "Martin 程小川-3735");
  assert.equal(rows[0].displayStudentName, "Martin 程小川");
  assert.equal(rows[0].month, "2026-03");
  assert.equal(rows[0].unitPrice, 1000);
  assert.equal(rows[0].grossAmount, 2000);
  assert.equal(rows[0].payableAmount, 2000);
  assert.deepEqual(rows[0].rawRows, [2, 3]);
  assert.equal(rows[1].displayStudentName, "Hunter");
});

test("buildRawScheduleLookup normalizes raw schedule rows by CSV line number", () => {
  const scheduleCsv = `学生,老师,课程类型,授课类型,上课时间,下课时间,课程单价,课程时长,课程总价格,临时取消,上课地点,学员课程ID,老师课程ID,日程 ID
Ada-2488,李品轩,Alevel物理,1v1,2026/03/07 15:15,2026/03/07 17:15,1000,2,2000,,校区,S1,T1,D1
Ada-2488,李品轩,Alevel物理,1v1,2026/03/22 10:00,2026/03/22 12:00,650,2,910,0h-70%,校区,S2,T2,D2`;

  const lookup = buildRawScheduleLookup(scheduleCsv);

  assert.equal(lookup.get(2).courseType, "Alevel物理");
  assert.equal(lookup.get(2).date, "2026-03-07");
  assert.equal(lookup.get(3).isCancelled, true);
  assert.equal(lookup.get(3).cancellationStatus, "0h-70%");
});

test("buildStudentReports joins grouped billing rows to raw schedule details", () => {
  const billingRows = parseCompleteBillingCsv(`学生名,月份,老师,课程类型,授课类型,取消/上课状态,总时长（h）,取消时长（h）,课程单价（¥）,折扣（%）,折扣原因,总金额（¥）,实际金额（¥）,原始行
Ada-2488,2026-03,李品轩,Alevel物理,1v1,正常上课,2,0,1000,100,,2000,2000,"2"
Ada-2488,2026-03,李品轩,Alevel物理,1v1,0h-70%,2,2,650.8,70,临时请假,1301.6,910.8,"3"`);
  const scheduleLookup = buildRawScheduleLookup(`学生,老师,课程类型,授课类型,上课时间,下课时间,课程单价,课程时长,课程总价格,临时取消,上课地点,学员课程ID,老师课程ID,日程 ID
Ada-2488,李品轩,Alevel物理,1v1,2026/03/07 15:15,2026/03/07 17:15,1000,2,2000,,校区,S1,T1,D1
Ada-2488,李品轩,Alevel物理,1v1,2026/03/22 10:00,2026/03/22 12:00,650,2,910,0h-70%,校区,S2,T2,D2`);

  const reports = buildStudentReports(billingRows, scheduleLookup);

  assert.equal(reports.length, 1);
  assert.equal(reports[0].studentName, "Ada");
  assert.equal(reports[0].studentId, "Ada-2488");
  assert.equal(reports[0].month, "2026-03");
  assert.equal(reports[0].totals.grossAmount, 3301.6);
  assert.equal(reports[0].totals.payableAmount, 2910.8);
  assert.equal(reports[0].courseLines[1].unitPriceLabel, "651");
  assert.equal(reports[0].courseLines.length, 2);
  assert.equal(reports[0].lessons.length, 2);
  assert.equal(reports[0].lessons[1].isLeave, true);
  assert.deepEqual(reports[0].activeTeacherNames, ["李品轩"]);
});

test("buildStudentReports matches calendar lessons by student and month instead of raw rows", () => {
  const billingRows = parseCompleteBillingCsv(`学生名,月份,老师,课程类型,授课类型,取消/上课状态,总时长（h）,取消时长（h）,课程单价（¥）,折扣（%）,折扣原因,总金额（¥）,实际金额（¥）,原始行
Ada-2488,2026-03,李品轩,Alevel物理,1v1,正常上课,2,0,1000,100,,2000,2000,"2"`);
  const scheduleLookup = buildRawScheduleLookup(`学生,老师,课程类型,授课类型,上课时间,下课时间,课程单价,课程时长,课程总价格,临时取消,上课地点,学员课程ID,老师课程ID,日程 ID
Other-0001,张劭景,Alevel数学,1v1,2026/03/01 10:00,2026/03/01 12:00,1000,2,2000,,校区,S0,T0,D0
Ada-2488,李品轩,Alevel物理,1v1,2026/03/07 15:15,2026/03/07 17:15,1000,2,2000,,校区,S1,T1,D1
Ada-2488,李品轩,Alevel物理,1v1,2026/04/07 15:15,2026/04/07 17:15,1000,2,2000,,校区,S2,T2,D2`);

  const reports = buildStudentReports(billingRows, scheduleLookup);

  assert.equal(reports[0].lessons.length, 1);
  assert.equal(reports[0].lessons[0].teacher, "李品轩");
  assert.equal(reports[0].lessons[0].date, "2026-03-07");
});

test("buildStudentReports combines uploaded months per student and renders every calendar", () => {
  const header = "学生名,月份,老师,课程类型,授课类型,取消/上课状态,总时长（h）,取消时长（h）,课程单价（¥）,折扣（%）,折扣原因,总金额（¥）,实际金额（¥）,原始行";
  const rows = ["2027-01", "2026-11", "2026-12"].flatMap((month) => parseCompleteBillingCsv(`${header}\nAda-2488,${month},李品轩,Alevel物理,1v1,正常上课,2,0,1000,100,,2000,2000,2`, `${month}.csv`));
  rows.push(...parseCompleteBillingCsv(`${header}\nOther-0001,2026-12,李品轩,Alevel物理,1v1,正常上课,2,0,1000,100,,2000,2000,2`));
  const lookup = buildRawScheduleLookup(`学生,老师,课程类型,授课类型,上课时间,下课时间,课程单价,课程时长,课程总价格,临时取消
Ada-2488,李品轩,Alevel物理,1v1,2026/11/07 15:15,2026/11/07 17:15,1000,2,2000,
Ada-2488,李品轩,Alevel物理,1v1,2026/12/07 15:15,2026/12/07 17:15,1000,2,2000,
Ada-2488,李品轩,Alevel物理,1v1,2027/01/07 15:15,2027/01/07 17:15,1000,2,2000,
Ada-2488,李品轩,Alevel物理,1v1,2027/02/07 15:15,2027/02/07 17:15,1000,2,2000,
Other-0001,李品轩,Alevel物理,1v1,2026/12/07 15:15,2026/12/07 17:15,1000,2,2000,`);
  const reports = buildStudentReports(rows, lookup);
  assert.equal(reports.length, 2);
  assert.equal(reports[1].totals.payableAmount, 2000);
  let report = prepareReportForEditing(reports[0]);
  assert.deepEqual(report.months, ["2026-11", "2026-12", "2027-01"]);
  assert.equal(report.month, "2026-11_2027-01");
  assert.equal(report.monthLabel, "2026年11月-2027年1月");
  assert.equal(report.monthEnglish, "November 2026 / December 2026 / January 2027");
  assert.equal(report.totals.payableAmount, 6000);
  assert.equal(report.totals.duration, 6);
  assert.equal(report.courseLines.length, 3);
  assert.deepEqual(report.lessons.map((lesson) => lesson.date), ["2026-11-07", "2026-12-07", "2027-01-07"]);
  assert.deepEqual(report.calendars.map((calendar) => calendar.cells.flatMap((cell) => cell.lessons).length), [1, 1, 1]);
  assert.deepEqual(validateReport(report), []);

  report = updateCourseLine(report, 1, "teacher", "应雁心");
  report = updatePrepay(report, { enabled: true, balanceBefore: 10000 });
  const confirmed = buildConfirmedReport(report);
  assert.deepEqual(confirmed.lessons.map((lesson) => lesson.teacher), ["李品轩", "应雁心", "李品轩"]);
  assert.deepEqual(confirmed.calendars.map((calendar) => calendar.cells.flatMap((cell) => cell.lessons).map((lesson) => lesson.teacher)), [["李品轩"], ["应雁心"], ["李品轩"]]);
  assert.equal(confirmed.prepay.remaining, 4000);
  const html = renderStudentBillingReportHtml(confirmed, [], { embedTeacherPhotos: false });
  for (const label of ["2026年11月", "2026年12月", "2027年1月"]) assert.ok(html.includes(`<h2>${label}课表</h2>`));
  assert.equal((html.match(/class="calendar-wrap"/g) || []).length, 3);
  assert.equal((html.match(/class="page(?: cover| closing)?"/g) || []).length, 7);
  assert.match(html, /04 \/ 06/);
  assert.match(html, /05 \/ 06/);
  assert.match(html, /本期课时费<\/dt><dd>− ¥6,000/);
  assert.match(html, /<dd>¥4,000/);
  assert.doesNotMatch(html, /本月/);
});

test("buildStudentReports keeps only uploaded months when the schedule spans a gap", () => {
  const rows = parseCompleteBillingCsv(`学生名,月份,老师,课程类型,总时长（h）,实际金额（¥）
Ada-2488,2026-07,李品轩,物理,2,2000
Ada-2488,2026-09,李品轩,物理,2,2000`);
  const report = buildStudentReports(rows, buildRawScheduleLookup("学生,老师,上课时间"))[0];
  assert.deepEqual(report.calendars.map((calendar) => calendar.month), ["2026-07", "2026-09"]);
  assert.equal(report.monthLabel, "2026年7月、2026年9月");
});

test("billing period labels compact consecutive months without hiding gaps", () => {
  function label(months) {
    const rows = months.map((month) => ({ studentName: "Sample-0001", month, status: "正常上课", rawRows: [] }));
    return buildStudentReports(rows, new Map())[0].monthLabel;
  }
  assert.equal(label(["2026-07", "2026-08", "2026-09", "2026-10"]), "2026年7-10月");
  assert.equal(label(["2026-10"]), "2026年10月");
  assert.equal(label(["2026-11", "2026-12", "2027-01"]), "2026年11月-2027年1月");
  assert.equal(label(["2026-07", "2026-09", "2026-10"]), "2026年7月、2026年9-10月");
});
