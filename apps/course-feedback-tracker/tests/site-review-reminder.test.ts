import assert from "node:assert/strict";
import { test } from "node:test";
import { countNewTextAnswers, previousShanghaiMonth, SITE_REVIEW_TEXT_FIELDS, siteReviewReminderText } from "../src/server/site-review-reminder";

const at = (iso: string) => Date.parse(iso);

test("上个月按上海时区算：1 号凌晨 0 点 10 分（上海）跑，统计的是上个月整月", () => {
  const now = new Date("2026-12-31T16:10:00Z"); // 上海 2027-01-01 00:10
  const { start, end, label } = previousShanghaiMonth(now);
  assert.equal(start, at("2026-11-30T16:00:00Z"));
  assert.equal(end, at("2026-12-31T16:00:00Z"));
  assert.equal(label, "12月");
});

test("只数上个月、写了实际内容的文字答卷", () => {
  assert.ok(SITE_REVIEW_TEXT_FIELDS.includes("建议"));
  const now = new Date("2026-12-01T02:00:00Z"); // 上海 12-01 10:00
  const rec = (submitted: string, fields: Record<string, unknown>) => ({ record_id: "r", fields: { 提交时间: at(submitted), ...fields } });
  const records = [
    rec("2026-11-10T03:00:00Z", { 建议: "希望多布置作业" }),
    rec("2026-11-10T03:00:00Z", { 建议: [{ text: "老师讲得很清楚", type: "text" }] }),
    rec("2026-11-12T03:00:00Z", { 建议: "无" }),
    rec("2026-11-12T03:00:00Z", { 建议: "🈚️" }),
    rec("2026-11-13T03:00:00Z", {}),
    rec("2026-10-31T15:59:00Z", { 建议: "上海时间 10 月 31 日，不算" }),
    rec("2026-11-30T16:00:00Z", { 建议: "上海时间 12 月 1 日，不算" }),
  ];
  assert.equal(countNewTextAnswers(records, now), 2);
  assert.match(siteReviewReminderText(2, now), /11月学生、家长新写了 2 份/);
  assert.match(siteReviewReminderText(null, now), /该把11月的/);
});
