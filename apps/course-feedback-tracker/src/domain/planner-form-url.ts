/** 规划评价飞书表单预填：key = 题目标题（见 feishu-forms.md）。 */

export const PLANNER_EVAL_PREFILL_KEYS = {
  planner: "prefill_规划老师",
  student: "prefill_学生姓名",
  evalMonth: "prefill_评价月份",
  identity: "prefill_表单身份",
} as const;

export const PLANNER_EVAL_HIDE_KEYS = {
  evalMonth: "hide_评价月份",
  identity: "hide_表单身份",
} as const;

export type PlannerEvalFormSide = "parent" | "student";

export function buildPlannerEvalFormUrl(input: {
  baseUrl: string;
  plannerName: string;
  studentName: string;
  evalMonth: string;
  side: PlannerEvalFormSide;
  hideMonthAndIdentity?: boolean;
}): string {
  const url = new URL(input.baseUrl);
  url.searchParams.set(PLANNER_EVAL_PREFILL_KEYS.planner, input.plannerName);
  url.searchParams.set(PLANNER_EVAL_PREFILL_KEYS.student, input.studentName);
  url.searchParams.set(PLANNER_EVAL_PREFILL_KEYS.evalMonth, input.evalMonth);
  url.searchParams.set(PLANNER_EVAL_PREFILL_KEYS.identity, input.side === "parent" ? "家长" : "学生");
  if (input.hideMonthAndIdentity !== false) {
    url.searchParams.set(PLANNER_EVAL_HIDE_KEYS.evalMonth, "1");
    url.searchParams.set(PLANNER_EVAL_HIDE_KEYS.identity, "1");
  }
  return url.toString();
}
