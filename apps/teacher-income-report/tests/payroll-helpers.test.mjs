import test from "node:test";
import assert from "node:assert/strict";

import { buildReportFromCsv } from "../web/assets/report-core.js";
import { parseReimbursementsCsv, parseTaxSocialCsv } from "../web/assets/payroll-core.js";
import {
  buildConfigImportCandidate,
  canCreateFeishuDocClient,
  formatFileSize,
  hasCustomLessonAdjustment,
  isDownstreamGiftRow,
  isTeacherHidden,
  partitionPayrollRows,
  pruneLessonAdjustments,
  runSafeExportGuard,
  sortPayrollRows,
  stableLessonGroupKey,
  stableLessonRowKey,
  toggleHiddenTeacher,
  validateCsvContentForSlot,
} from "../web/assets/payroll-helpers.js";

test("sortPayrollRows keeps alphabetical/pinyin order stable even when income changes", () => {
  const before = [
    { teacher: "黄钢", personalTotalIncome: 35000 },
    { teacher: "Alice", personalTotalIncome: 12000 },
    { teacher: "陈璐怡", personalTotalIncome: 42000 },
    { teacher: "Bob", personalTotalIncome: 25000 },
  ];
  const byNameBefore = sortPayrollRows(before, "name").map((r) => r.teacher);
  assert.ok(byNameBefore.indexOf("Alice") < byNameBefore.indexOf("Bob"), "English names sort A-Z");
  assert.ok(byNameBefore.indexOf("陈璐怡") < byNameBefore.indexOf("黄钢"), "Chinese names sort by pinyin");

  const afterEdit = before.map((row) => (
    row.teacher === "Alice" ? { ...row, personalTotalIncome: 99999 } : row
  ));
  assert.deepEqual(sortPayrollRows(afterEdit, "name").map((r) => r.teacher), byNameBefore);
  assert.equal(sortPayrollRows(afterEdit, "amount")[0].teacher, "Alice");
  assert.equal(sortPayrollRows(before, "amount")[0].teacher, "陈璐怡");
});

test("hidden teacher helpers match normalized names and partition exportable rows", () => {
  let hidden = [];
  hidden = toggleHiddenTeacher(hidden, "黄钢", true);
  assert.equal(isTeacherHidden("黄钢", hidden), true);
  assert.equal(isTeacherHidden("黄钢老师", hidden), true);
  assert.equal(isTeacherHidden("朱毅博", hidden), false);

  hidden = toggleHiddenTeacher(hidden, "黄钢老师", true);
  assert.equal(hidden.length, 1);

  const { visibleRows, hiddenRows } = partitionPayrollRows(
    [
      { teacher: "黄钢", personalTotalIncome: 30000 },
      { teacher: "朱毅博", personalTotalIncome: 20000 },
    ],
    hidden,
  );
  assert.deepEqual(visibleRows.map((r) => r.teacher), ["朱毅博"]);
  assert.deepEqual(hiddenRows.map((r) => r.teacher), ["黄钢"]);

  hidden = toggleHiddenTeacher(hidden, "黄钢", false);
  assert.equal(hidden.length, 0);
});

test("lesson adjustment keys distinguish gift vs paid lessons in both raw schedule and downstream billing CSV", () => {
  const paidKey = stableLessonGroupKey("2026-12", "黄钢", {
    counterparty: "学生A",
    courseType: "一对一",
    teachingType: "线上",
    cancellationStatus: "正常",
    isGift: false,
  });
  const giftKey = stableLessonGroupKey("2026-12", "黄钢", {
    counterparty: "学生A",
    courseType: "一对一",
    teachingType: "线上",
    cancellationStatus: "正常",
    isGift: true,
  });
  assert.notEqual(paidKey, giftKey, "gift and paid groups must never share the same adjustment key");

  const csv = [
    "学生,老师,课程类型,上课时间,下课时间,课程单价,课程时长,课程总价格,临时取消,授课类型,价格优惠",
    "学生A,黄钢,一对一,2026/12/01 10:00,2026/12/01 11:00,100,1,100,,线上,",
    "学生A,黄钢,一对一,2026/12/02 10:00,2026/12/02 11:00,100,1,0,,线上,赠课-免费",
  ].join("\n");
  const report = buildReportFromCsv(csv, "gift-mix.csv");
  const groups = report.views.teacher["2026-12"]["黄钢"].groups;
  assert.equal(groups.length, 2);
  const keys = new Set(groups.map((g) => stableLessonGroupKey("2026-12", "黄钢", g)));
  assert.equal(keys.size, 2);
  assert.equal(report.entityOptions.student["2026-12"][0].amount, 100);

  // 下游账单 CSV：同时兼容新版「价格优惠」与历史「折扣原因」识别赠课
  assert.equal(isDownstreamGiftRow({ 价格优惠: "赠课-免费", 折扣原因: "" }), true);
  assert.equal(isDownstreamGiftRow({ 折扣原因: "赠课" }), true);
  assert.equal(isDownstreamGiftRow({ 折扣原因: "老生优惠" }), false);

  const rowPaid = stableLessonRowKey({ month: "2026-12", teacher: "黄钢", student: "学生A", source: { 课程类型: "一对一", "取消/上课状态": "正常", 价格优惠: "" }, sourceIndex: 1 }, 0);
  const rowGiftLegacy = stableLessonRowKey({ month: "2026-12", teacher: "黄钢", student: "学生A", source: { 课程类型: "一对一", "取消/上课状态": "正常", 折扣原因: "赠课" }, sourceIndex: 2 }, 0);
  assert.notEqual(rowPaid, rowGiftLegacy, "downstream gift row must have distinct adjustment key");

  assert.equal(hasCustomLessonAdjustment({ unitPrice: "", multiplier: "", multiplierReason: "" }), false);
  assert.equal(hasCustomLessonAdjustment({ unitPrice: "", multiplier: "0.7", multiplierReason: "" }), true);
  const pruned = pruneLessonAdjustments({
    [paidKey]: { unitPrice: "", multiplier: "0.7", multiplierReason: "竞赛加权" },
    empty: { unitPrice: " ", multiplier: "", multiplierReason: "" },
  });
  assert.deepEqual(Object.keys(pruned), [paidKey]);
});

test("validateCsvContentForSlot rejects invalid headers AND invalid values while keeping legacy formats compatible", () => {
  for (const slot of ["lessonFee", "taxSocial", "reimbursements", "teacherScores"]) {
    assert.throws(() => validateCsvContentForSlot(slot, "x,y\n1,2\n"));
  }
  // 合法表头但非法数字/月份必须被拒绝，不能静默归零覆盖云端文件
  assert.throws(() => validateCsvContentForSlot("taxSocial", "姓名,个税\n甲,abc\n"), /不是有效数字/);
  assert.throws(() => validateCsvContentForSlot("lessonFee", "月份,老师,实际金额\n乱填,甲,abc\n"), /月份/);
  assert.throws(() => validateCsvContentForSlot("lessonFee", "月份,老师,实际金额\n2026-12,甲,abc\n"), /不是有效数字/);
  assert.throws(() => validateCsvContentForSlot("reimbursements", "老师,5月报销\n甲,abc\n"), /不是有效数字/);

  // 历史表头、带单位金额与动态月份报销列必须：校验通过且实际解析出准确金额（绝不静默归零或返回空）
  const taxWithUnitCsv = "姓名,个税\n甲,350元\n";
  assert.equal(validateCsvContentForSlot("taxSocial", taxWithUnitCsv).validRowCount, 1);
  assert.equal(parseTaxSocialCsv(taxWithUnitCsv)[0].tax, 350);

  const taxWithEnglishNameCsv = "Name,个税\n甲,300\n";
  assert.equal(validateCsvContentForSlot("taxSocial", taxWithEnglishNameCsv).validRowCount, 1);
  assert.equal(parseTaxSocialCsv(taxWithEnglishNameCsv)[0].tax, 300);

  const dynamicMonthReimbCsv = "姓名,6月报销\n甲,350\n";
  assert.equal(validateCsvContentForSlot("reimbursements", dynamicMonthReimbCsv).validRowCount, 1);
  assert.equal(parseReimbursementsCsv(dynamicMonthReimbCsv)[0].reimbursement, 350);

  const fullTemplateReimbCsv = "老师名字,报销类型,报销日期,报销明细,报销截图,报销金额\n黄钢,报销,2026/07/06,BOSS直聘充值费用,IMG_9710.png,3062元\n";
  assert.equal(validateCsvContentForSlot("reimbursements", fullTemplateReimbCsv).validRowCount, 1);
  assert.equal(parseReimbursementsCsv(fullTemplateReimbCsv)[0].reimbursement, 3062);

  const legacyReimbCsv = "老师,5月报销\n黄钢,100\n";
  assert.equal(validateCsvContentForSlot("reimbursements", legacyReimbCsv).validRowCount, 1);
  assert.equal(parseReimbursementsCsv(legacyReimbCsv)[0].reimbursement, 100);

  const matrixReimbCsv = "说明行,,\n老师,6月报销,备注\n黄钢,250,交通\n总报销,250,\n";
  assert.equal(validateCsvContentForSlot("reimbursements", matrixReimbCsv).validRowCount, 1);
  assert.equal(parseReimbursementsCsv(matrixReimbCsv)[0].reimbursement, 250);

  const emptyReimb = validateCsvContentForSlot("reimbursements", "老师名字,报销金额\n");
  assert.equal(emptyReimb.isEmptyValid, true);
});

test("runSafeExportGuard aborts export when month changes during flushCloudSaves or when save fails", async () => {
  let currentMonth = "2026-11";
  let snapshotCalled = false;

  const monthSwitched = await runSafeExportGuard({
    targetMonth: "2026-11",
    getCurrentMonth: () => currentMonth,
    hasConflict: () => false,
    getBlockingIssues: () => [],
    flushSaves: async () => {
      // 模拟等待云端保存期间用户切到 12 月
      currentMonth = "2026-12";
    },
    buildSnapshot: () => {
      snapshotCalled = true;
      return { rows: [{ teacher: "黄钢" }] };
    },
  });
  assert.equal(monthSwitched.ok, false);
  assert.equal(monthSwitched.code, "MONTH_CHANGED");
  assert.equal(snapshotCalled, false, "must never build snapshot for mismatched month");

  const saveFailed = await runSafeExportGuard({
    targetMonth: "2026-12",
    getCurrentMonth: () => "2026-12",
    hasConflict: () => false,
    getBlockingIssues: () => [],
    flushSaves: async () => {
      throw new Error("network down");
    },
    buildSnapshot: () => ({ rows: [{ teacher: "黄钢" }] }),
  });
  assert.equal(saveFailed.ok, false);
  assert.equal(saveFailed.code, "SAVE_FAILED");
});

test("buildConfigImportCandidate does not mutate in-memory state before confirmation", () => {
  const liveState = {
    master: { baseSalaries: [{ teacher: "原老师", baseSalary: 10000 }] },
    monthly: { teacherScoresByMonth: {}, teacherScoreSourcesByMonth: {} },
    extraAdjustments: {},
    netPayAdjustments: {},
    companyCostAdjustments: {},
    adjustments: {},
  };
  const { patch, importedParts } = buildConfigImportCandidate(
    { baseSalaries: [{ teacher: "新老师", baseSalary: 20000 }], hiddenTeachers: ["已离职"] },
    liveState,
  );
  assert.equal(importedParts.length, 2);
  assert.equal(patch.baseSalaries[0].teacher, "新老师");
  // 原内存状态必须毫发无损
  assert.equal(liveState.master.baseSalaries[0].teacher, "原老师");
});

test("client Feishu month check enforces creation only from the 1st of that month onward", () => {
  assert.equal(canCreateFeishuDocClient("2026-12", "2026-12").ok, true);
  assert.equal(canCreateFeishuDocClient("2026-11", "2026-12").ok, true);
  assert.equal(canCreateFeishuDocClient("2027-01", "2026-12").ok, false);
  assert.equal(canCreateFeishuDocClient("2027-01", "2027-01").ok, true);
  assert.equal(formatFileSize(1536), "1.5 KB");
});

test("原始课表校验与 report-core 严格对齐：拦截会导致静默归零的带单位总价，兼容有总价时的「800元」单价", () => {
  // 课程总价格带「元」会被 report-core parseNumber 判空归零，必须在上传校验阶段拦截
  assert.throws(
    () => validateCsvContentForSlot("lessonFee", "上课时间,老师,课程单价,课程时长,课程总价格\n2026/06/01,甲,350,2,￥680元"),
    /课程总价格/,
  );
  // 缺总价时单价带「元」也会在 report-core 归零，必须拦截
  assert.throws(
    () => validateCsvContentForSlot("lessonFee", "上课时间,老师,课程单价,课程时长,课程总价格\n2026/06/01,甲,350元,2,"),
    /课程单价/,
  );
  // 有有效总价时，单价写「800元」是真实飞书课表场景（report-core T-E09 报缺单价并按总价 640 计费），允许通过
  const validCsv = "上课时间,老师,课程单价,课程时长,课程总价格\n2026/11/25 10:00,甲,800元,1,640\n2026/11/26 10:00,甲,350,2,";
  assert.equal(validateCsvContentForSlot("lessonFee", validCsv).validRowCount, 2);
  const rows = Object.values(buildReportFromCsv(validCsv).recordsByRow);
  assert.deepEqual(rows.map((r) => [r.unitPrice, r.amount]), [[null, 640], [350, 700]]);
});

test("报销校验和合计优先取报销金额，普通表空值回退到月份列", () => {
  for (const prefix of ["", "说明,,\n"]) {
    const header = prefix + "姓名,6月报销,报销金额\n";
    assert.throws(() => validateCsvContentForSlot("reimbursements", header + "甲,350,错误"), /报销金额/);
    const csv = header + "甲,备注,400元";
    assert.equal(validateCsvContentForSlot("reimbursements", csv).validRowCount, 1);
    assert.equal(parseReimbursementsCsv(csv)[0].reimbursement, 400);
  }
  const csv = "姓名,6月报销,报销金额\n甲,350,";
  assert.equal(validateCsvContentForSlot("reimbursements", csv).validRowCount, 1);
  assert.equal(parseReimbursementsCsv(csv)[0].reimbursement, 350);
});

test("兼容老师反馈精简表的无评分占位，仍拒绝全表没有完整评分", () => {
  const csv = "老师,学习提升效果,责任心与服务态度,个人魅力\n甲,无评分,无评分,无评分";
  assert.throws(() => validateCsvContentForSlot("teacherScores", csv), /完整评分/);
  assert.equal(validateCsvContentForSlot("teacherScores", csv + "\n乙,4,5,5").validRowCount, 2);
});
