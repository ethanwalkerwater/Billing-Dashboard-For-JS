/**
 * 每月 1 号提醒开发把上个月的学生、家长文字反馈更新到官网老师页（官网评价要人工筛选，不能自动上）。
 * 由 feedback-api 的 monthly-site-reviews 定时器调用，见 cloudbaserc.json。
 */
import { ALL_MONTHLY_QUESTIONS } from "../domain/monthly-questions";
import type { FeishuRecord } from "./feishu/types";

export const SITE_REVIEW_TRIGGER = "monthly-site-reviews";

/** 答卷表里所有文字题：「建议」和各题「其他」的补充。 */
export const SITE_REVIEW_TEXT_FIELDS = [
  ...new Set(ALL_MONTHLY_QUESTIONS.flatMap((question) => [
    ...(question.type === "text" ? [question.field] : []),
    ...(question.otherField ? [question.otherField] : []),
  ])),
];

const SUBMITTED_AT_FIELD = "提交时间";
const EMPTY_ANSWER = /^(?:无|没有|暂无|不知道|🈚️?|na|n\/a|none)[\s。.!！]*$/i;

function textOf(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (Array.isArray(value)) return value.map((item) => (typeof item === "string" ? item : (item as { text?: string })?.text ?? "")).join("").trim();
  return "";
}

/** 上海时区的上一个自然月，[开始, 结束) 毫秒，以及「X月」标签。 */
export function previousShanghaiMonth(now: Date): { start: number; end: number; label: string } {
  const shanghai = new Date(now.getTime() + 8 * 3600_000);
  const year = shanghai.getUTCFullYear();
  const month = shanghai.getUTCMonth(); // 本月（0 起）
  const start = Date.UTC(year, month - 1, 1) - 8 * 3600_000;
  const end = Date.UTC(year, month, 1) - 8 * 3600_000;
  return { start, end, label: `${new Date(start + 8 * 3600_000).getUTCMonth() + 1}月` };
}

/** 上个月提交、至少有一道文字题写了实际内容的答卷数。 */
export function countNewTextAnswers(records: FeishuRecord[], now: Date): number {
  const { start, end } = previousShanghaiMonth(now);
  return records.filter((record) => {
    const submittedAt = Number(record.fields[SUBMITTED_AT_FIELD]);
    if (!(submittedAt >= start && submittedAt < end)) return false;
    return SITE_REVIEW_TEXT_FIELDS.some((field) => {
      const text = textOf(record.fields[field]);
      return text.length > 0 && !EMPTY_ANSWER.test(text);
    });
  }).length;
}

/** count 为 null：读答卷表失败，照样提醒，只是不报数。 */
export function siteReviewReminderText(count: number | null, now: Date): string {
  const { label } = previousShanghaiMonth(now);
  const summary = count === null ? `该把${label}的学生、家长文字反馈更新到官网老师页了。` : `${label}学生、家长新写了 ${count} 份文字反馈（不含「无」之类的空答）。`;
  return `【官网评价】月初提醒：${summary}\n`
    + "在 Claude Code 里说「更新官网老师评价」，会导出新反馈、出筛选页，你选完就上线。";
}
