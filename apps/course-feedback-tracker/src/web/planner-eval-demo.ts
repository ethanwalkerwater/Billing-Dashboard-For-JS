/** 本地演示种子（表未建 / DEV 截图用）。口径对齐 scenarios.md T01–T08 + R01–R06。 */

import { computePlannerEvalScores } from "../server/planner-eval/score";
import type { PlannerEvalMatchOutcome, PlannerEvalScores, PlannerEvalTask } from "../server/planner-eval/types";

const MONTH = "2026-11";

function scores(service: number, plan: number, execute: number, overall: number): PlannerEvalScores {
  return { service, plan, execute, overall };
}

function task(
  partial: Partial<PlannerEvalTask> &
    Pick<PlannerEvalTask, "taskId" | "studentId" | "studentName" | "plannerUserId" | "plannerName">,
): PlannerEvalTask {
  return {
    evalMonth: MONTH,
    plannerRoleSnapshot: "planner",
    parentStatus: "unsent",
    studentStatus: "unsent",
    parentResponseId: null,
    studentResponseId: null,
    frozen: false,
    ...partial,
  };
}

export const PLANNER_EVAL_DEMO_MONTH = MONTH;

export const plannerEvalDemoTasks: PlannerEvalTask[] = [
  task({
    taskId: "T01",
    studentId: "s-chen",
    studentName: "陈一诺",
    plannerUserId: "planner_zhou",
    plannerName: "周宁",
    parentStatus: "completed",
    studentStatus: "completed",
    parentResponseId: "R01",
    studentResponseId: "R02",
  }),
  task({
    taskId: "T02",
    studentId: "s-zhang",
    studentName: "张浩然",
    plannerUserId: "planner_zhou",
    plannerName: "周宁",
    parentStatus: "completed",
    parentResponseId: "R03",
  }),
  task({
    taskId: "T03",
    studentId: "s-shen",
    studentName: "沈嘉懿",
    plannerUserId: "planner_zhou",
    plannerName: "周宁",
    parentStatus: "sent",
    studentStatus: "completed",
    studentResponseId: "R04",
  }),
  task({ taskId: "T04", studentId: "s-mu", studentName: "沐子期", plannerUserId: "planner_zhou", plannerName: "周宁" }),
  task({
    taskId: "T05",
    studentId: "s-zhou",
    studentName: "周雨桐",
    plannerUserId: "planner_lin",
    plannerName: "林晓",
    parentStatus: "completed",
    studentStatus: "completed",
    parentResponseId: "R05",
    studentResponseId: "R06",
  }),
  task({ taskId: "T06", studentId: "s-zhao", studentName: "赵明远", plannerUserId: "planner_he", plannerName: "何敏" }),
  task({
    taskId: "T07",
    studentId: "s-song",
    studentName: "宋启年",
    plannerUserId: "planner_he",
    plannerName: "何敏",
    parentStatus: "sent",
    studentStatus: "sent",
  }),
  task({
    taskId: "T08",
    studentId: "s-yang",
    studentName: "杨呈悦 Joy",
    plannerUserId: "admin_planner_xu",
    plannerName: "徐翰超",
    plannerRoleSnapshot: "admin",
  }),
];

export const plannerEvalDemoMatched: PlannerEvalMatchOutcome[] = [
  {
    responseRecordId: "R01",
    formSide: "parent",
    evalMonth: MONTH,
    taskId: "T01",
    syncStatus: "matched",
    exceptionCode: null,
    plannerNameRaw: "周宁",
    studentNameRaw: "陈一诺",
    scores: scores(5, 5, 4, 5),
    comment: "回复很快，谢谢",
    tagPrimary: "表扬",
    submittedAt: "2026-11-02T00:00:00.000Z",
  },
  {
    responseRecordId: "R02",
    formSide: "student",
    evalMonth: MONTH,
    taskId: "T01",
    syncStatus: "matched",
    exceptionCode: null,
    plannerNameRaw: "周宁",
    studentNameRaw: "陈一诺",
    scores: scores(4, 5, 4, 5),
    comment: "方案我能听懂",
    tagPrimary: "计划相关",
    submittedAt: "2026-11-02T01:00:00.000Z",
  },
  {
    responseRecordId: "R03",
    formSide: "parent",
    evalMonth: MONTH,
    taskId: "T02",
    syncStatus: "matched",
    exceptionCode: null,
    plannerNameRaw: "周宁",
    studentNameRaw: "张浩然",
    scores: scores(4, 4, 3, 4),
    comment: "希望任务提醒再主动些",
    tagPrimary: "改进建议",
    submittedAt: "2026-11-03T00:00:00.000Z",
  },
  {
    responseRecordId: "R04",
    formSide: "student",
    evalMonth: MONTH,
    taskId: "T03",
    syncStatus: "matched",
    exceptionCode: null,
    plannerNameRaw: "周宁",
    studentNameRaw: "沈嘉懿",
    scores: scores(5, 4, 5, 5),
    comment: "",
    tagPrimary: "其他",
    submittedAt: "2026-11-03T01:00:00.000Z",
  },
  {
    responseRecordId: "R05",
    formSide: "parent",
    evalMonth: MONTH,
    taskId: "T05",
    syncStatus: "matched",
    exceptionCode: null,
    plannerNameRaw: "林晓",
    studentNameRaw: "周雨桐",
    scores: scores(5, 5, 5, 5),
    comment: "非常负责",
    tagPrimary: "其他",
    submittedAt: "2026-11-04T00:00:00.000Z",
  },
  {
    responseRecordId: "R06",
    formSide: "student",
    evalMonth: MONTH,
    taskId: "T05",
    syncStatus: "matched",
    exceptionCode: null,
    plannerNameRaw: "林晓",
    studentNameRaw: "周雨桐",
    scores: scores(5, 4, 5, 5),
    comment: "继续跟着林老师",
    tagPrimary: "其他",
    submittedAt: "2026-11-04T01:00:00.000Z",
  },
];

export const plannerEvalDemoExceptions = [
  {
    responseRecordId: "ex-yang",
    formSide: "parent" as const,
    plannerNameRaw: "徐翰超",
    studentNameRaw: "杨呈悦",
    exceptionCode: "name_mismatch",
    comment: "缺 Joy 昵称",
  },
];

export function plannerEvalDemoScore() {
  return computePlannerEvalScores({ tasks: plannerEvalDemoTasks, matchedOutcomes: plannerEvalDemoMatched });
}
