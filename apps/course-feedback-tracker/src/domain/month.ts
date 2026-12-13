const MONTH_PATTERN = /^(\d{4})-(0[1-9]|1[0-2])$/;

export interface MonthRange {
  month: string;
  startInclusive: string;
  endExclusive: string;
}

export function isMonth(value: string): boolean {
  return MONTH_PATTERN.test(value);
}

export function assertMonth(value: string): void {
  if (!MONTH_PATTERN.test(value)) {
    throw new Error(`月份格式无效：${value}，应为 YYYY-MM`);
  }
}

export function shiftMonth(month: string, offset: number): string {
  assertMonth(month);
  const [year, monthNumber] = month.split("-").map(Number);
  const shifted = new Date(Date.UTC(year, monthNumber - 1 + offset, 1));
  return `${shifted.getUTCFullYear()}-${String(shifted.getUTCMonth() + 1).padStart(2, "0")}`;
}

export function collectionMonthToCourseMonth(collectionMonth: string): string {
  return shiftMonth(collectionMonth, -1);
}

export function courseMonthToCollectionMonth(courseMonth: string): string {
  return shiftMonth(courseMonth, 1);
}

export function monthRangeInShanghai(month: string): MonthRange {
  assertMonth(month);
  return {
    month,
    startInclusive: `${month}-01T00:00:00+08:00`,
    endExclusive: `${shiftMonth(month, 1)}-01T00:00:00+08:00`,
  };
}

const SHANGHAI_MONTH = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Asia/Shanghai",
  year: "numeric",
  month: "2-digit",
});

/**
 * 答卷属于哪一轮（用收集月份 = 课程月份 + 1 标识，任务和答卷表都按它存）。
 * 二维码预填了「反馈课程月份」就按它——10 月发出的 10 月课程反馈和晚交的 9 月反馈各归各的；
 * 没有这一项（老二维码、直接打开表单）就按提交时间：提交月份即收集月份，评的是上个月的课。
 */
export function responseCollectionMonth(feedbackCourseMonth: string | null | undefined, submittedMonth: string): string {
  return feedbackCourseMonth ? courseMonthToCollectionMonth(feedbackCourseMonth) : submittedMonth;
}

/** 某个时间点落在上海时区的哪个月份。没填反馈课程月份的答卷按它归属收集月份。 */
export function monthOfShanghai(isoDateTime: string): string {
  const time = new Date(isoDateTime);
  if (Number.isNaN(time.getTime())) throw new Error(`时间格式无效：${isoDateTime}`);
  return SHANGHAI_MONTH.format(time).slice(0, 7);
}

export function isWithinMonthInShanghai(isoDateTime: string, month: string): boolean {
  const range = monthRangeInShanghai(month);
  const time = new Date(isoDateTime).getTime();
  return time >= new Date(range.startInclusive).getTime() && time < new Date(range.endExclusive).getTime();
}

/** 每月前两周只发上个月的反馈，课程月份 M 的反馈从 M 月 15 号（上海时间）起开放（业务方 2026-12 定）。 */
export const FEEDBACK_OPEN_DAY = 15;

const SHANGHAI_DAY = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit" });

/** 「12-15」：工作台和学生页提示什么时候开放。 */
export function feedbackOpenLabel(courseMonth: string): string {
  assertMonth(courseMonth);
  return `${courseMonth.slice(5)}-${FEEDBACK_OPEN_DAY}`;
}

/** 这个课程月份的反馈能不能生成名单、发码、填写。过去的月份一直开放。 */
export function isFeedbackOpen(courseMonth: string, now: Date = new Date()): boolean {
  assertMonth(courseMonth);
  return SHANGHAI_DAY.format(now) >= `${courseMonth}-${FEEDBACK_OPEN_DAY}`;
}

/** 能不能给这个课程月份发码：已开放、且还没结束（M+2 月 1 号起学生页就不能填了）。 */
export function canSendFeedback(courseMonth: string, now: Date = new Date()): boolean {
  return isFeedbackOpen(courseMonth, now) && SHANGHAI_DAY.format(now).slice(0, 7) < shiftMonth(courseMonth, 2);
}

/** 发不了码时给教务看的原因；能发返回 null。 */
export function sendBlockedReason(courseMonth: string, now: Date = new Date()): string | null {
  const month = `${Number(courseMonth.slice(5))}月课程`;
  if (!isFeedbackOpen(courseMonth, now)) return `${month} ${feedbackOpenLabel(courseMonth)} 起才能发码，现在请发上个月的`;
  if (!canSendFeedback(courseMonth, now)) return `${month}的反馈已结束，不能再发码`;
  return null;
}

/** 现在最新一个开放的课程月份：15 号前是上个月，15 号起是本月。 */
export function latestOpenCourseMonth(now: Date = new Date()): string {
  const current = SHANGHAI_DAY.format(now).slice(0, 7);
  return isFeedbackOpen(current, now) ? current : shiftMonth(current, -1);
}
