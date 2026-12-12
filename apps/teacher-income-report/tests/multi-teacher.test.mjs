import test from "node:test";
import assert from "node:assert/strict";

import { buildReportFromCsv } from "../web/assets/report-core.js";
import {
  adjustedGroupAmount,
  adjustedLessonRowAmount,
  defaultGroupUnitPrice,
  defaultLessonRowUnitPrice,
  lessonAdjustmentKey,
  lessonRowEntries,
  rowsHaveSharedLessons,
} from "../web/assets/lesson-adjust.js";

const MONTH = "2026-12";
const HEADER = "课程类型,老师,学生,授课类型,临时取消,价格优惠,上课时间,下课时间,课程单价,课程时长,课程总价格";
const cents = (value) => Math.round(value * 100);

function groupsOf(lines, teacher) {
  const report = buildReportFromCsv([HEADER, ...lines].join("\n"), "demo.csv");
  return report.views.teacher[MONTH][teacher].groups.map((group) => ({
    group,
    records: group.rawRows.map((row) => report.recordsByRow[String(row)]),
  }));
}

const LINES = [
  "雅思,张老师、李老师、王老师,演示甲-901,1v1,,,2026/12/01 10:00,2026/12/01 11:00,1000,1,1000",
];

test("分组路径：合上的课不改单价各拿份额，合计 = 原金额", () => {
  const amounts = ["张老师", "李老师", "王老师"].map((teacher) => {
    const [{ group, records }] = groupsOf(LINES, teacher);
    assert.equal(group.lessons, 1);
    assert.equal(group.duration, 1);
    assert.equal(defaultGroupUnitPrice(group, records), "1000");
    return adjustedGroupAmount(group, records, defaultGroupUnitPrice(group, records), teacher);
  });
  assert.deepEqual(amounts, [333.34, 333.33, 333.33]);
  assert.equal(amounts.reduce((total, amount) => total + cents(amount), 0), cents(1000));
});

test("分组路径：一位老师改单价只改自己那份，按新整节金额平分", () => {
  const [zhang] = groupsOf(LINES, "张老师");
  const [li] = groupsOf(LINES, "李老师");
  assert.notEqual(lessonAdjustmentKey(MONTH, "张老师", zhang.group), lessonAdjustmentKey(MONTH, "李老师", li.group));
  // 张老师改成 900：整节 900，三人份额 300，张老师拿 300；李老师没改仍是 333.33
  assert.equal(adjustedGroupAmount(zhang.group, zhang.records, "900", "张老师"), 300);
  assert.equal(adjustedGroupAmount(li.group, li.records, "1000", "李老师"), 333.33);
  assert.equal(adjustedGroupAmount(zhang.group, zhang.records, "1000.01", "张老师"), 333.34);
});

test("分组路径：多单价合课组默认单价用整节金额反推，不被份额拉低", () => {
  const [{ group, records }] = groupsOf([
    "雅思,张老师、李老师,演示甲-901,1v1,,,2026/12/01 10:00,2026/12/01 11:00,800,1,800",
    "雅思,张老师、李老师,演示甲-901,1v1,,,2026/12/02 10:00,2026/12/02 11:00,900,1,900",
  ], "张老师");
  assert.equal(group.amount, 850);
  assert.equal(defaultGroupUnitPrice(group, records), "850");
  assert.equal(adjustedGroupAmount(group, records, "850", "张老师"), 850);
  assert.equal(adjustedGroupAmount(group, records, "1000", "张老师"), 1000);
});

test("分组路径：单老师结果和改之前一样", () => {
  const [{ group, records }] = groupsOf([
    "雅思,张老师,演示甲-901,1v1,,,2026/12/01 10:00,2026/12/01 12:00,800,2,1600",
  ], "张老师");
  assert.equal(adjustedGroupAmount(group, records, "800", "张老师"), 1600);
  assert.equal(adjustedGroupAmount(group, records, "900", "张老师"), 1800);
  assert.equal(adjustedGroupAmount(group, records, "900"), 1800);
});

test("逐行路径：一行多位老师拆成每位一条，份额合计 = 整行，学生侧只算一次", () => {
  const source = { 课程单价: "1000", "总时长（h）": "1", "实际金额（¥）": "1000" };
  const entries = lessonRowEntries({ month: MONTH, student: "演示甲-901", amount: 1000, duration: 1, source, sourceIndex: 4 }, ["张老师", "李老师", "王老师"]);
  assert.deepEqual(entries.map((entry) => [entry.teacher, entry.amount, entry.duration, entry.sourceIndex]), [
    ["张老师", 333.34, 1, 4],
    ["李老师", 333.33, 1, 4],
    ["王老师", 333.33, 1, 4],
  ]);
  assert.equal(entries.reduce((total, entry) => total + cents(entry.amount), 0), cents(1000));
  assert.deepEqual(entries.map((entry) => adjustedLessonRowAmount(entry, defaultLessonRowUnitPrice(entry))), [333.34, 333.33, 333.33]);
  // 只改张老师那条：整行按 900 算再取他那份，别的老师不变
  assert.equal(adjustedLessonRowAmount(entries[0], "900"), 300);
  assert.equal(adjustedLessonRowAmount(entries[1], defaultLessonRowUnitPrice(entries[1])), 333.33);

  const noPrice = lessonRowEntries({ month: MONTH, student: "演示甲-901", amount: 1000, duration: 2, source: {}, sourceIndex: 0 }, ["张老师", "李老师"]);
  assert.equal(defaultLessonRowUnitPrice(noPrice[0]), "500");
});

test("逐行路径：单老师条目和改之前一样", () => {
  const [entry] = lessonRowEntries({ month: MONTH, student: "演示甲-901", amount: 1120, duration: 2, source: { 课程单价: "800", "取消/上课状态": "0h-70%" }, sourceIndex: 0 }, ["张老师"]);
  assert.equal(entry.amount, 1120);
  assert.equal(adjustedLessonRowAmount(entry, "800"), 1120);
  assert.equal(adjustedLessonRowAmount(entry, "900"), 1260);
});

test("分组路径找不到逐节记录：改单价按这位老师原来那份的比例重算，合课不会变回整节", () => {
  const share = { amount: 333.33, duration: 1, unitPrices: [1000] };
  assert.equal(adjustedGroupAmount(share, [], "900", "李老师"), 299.997, "按原份额占整节的比例（333.33 / 1000）算，不是整节 900");
  assert.equal(adjustedGroupAmount({ amount: 1000, duration: 1, unitPrices: [1000] }, [], "900", "张老师"), 900);
  assert.equal(adjustedGroupAmount({ amount: 1000, duration: 2, unitPrices: [] }, [], "300", "张老师"), 600, "原单价不明照旧按新单价 × 时长");
  assert.equal(adjustedGroupAmount({ amount: 0, duration: 2, unitPrices: [0] }, [], "300", "张老师"), 600, "原单价 0（晚托班）照旧按新单价 × 时长");
});

test("逐行路径：老师视角导出里同一个原始行出现在不同老师名下 = 有合课", () => {
  const r = (老师名, 原始行) => ({ 老师名, 月份: MONTH, 学生: "演示甲-901", 原始行 });
  assert.equal(rowsHaveSharedLessons([r("张老师", "2 3"), r("李老师", "3")]), true);
  assert.equal(rowsHaveSharedLessons([r("张老师", "2 3"), r("张老师", "4"), r("李老师", "5")]), false);
  // 学生视角导出：一节两位学生会在两行里出现同一个原始行，不算合课（老师栏本来就是整串，学生侧金额是整节）
  assert.equal(rowsHaveSharedLessons([{ 学生名: "甲", 老师: "张老师、李老师", 原始行: "2" }, { 学生名: "乙", 老师: "张老师、李老师", 原始行: "2" }]), false);
  assert.equal(rowsHaveSharedLessons([]), false);
});
