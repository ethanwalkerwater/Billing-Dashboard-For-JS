import type { PlannerEvalTask } from "./types";

/**
 * 进度汇总 / 催填主列表（spec 对接人补充 D1 / tech-plan M4）：
 * - 应评、主表默认只计 frozen=false
 * - frozen 且未填：不进主表
 * - frozen 且已填：仍可进快照老师明细与计分（由调用方另取 all tasks）
 */
export function activeProgressTasks(tasks: readonly PlannerEvalTask[]): PlannerEvalTask[] {
  return tasks.filter((t) => !t.frozen);
}

export function progressSummary(tasks: readonly PlannerEvalTask[]): {
  eligiblePairs: number;
  parentCompleted: number;
  studentCompleted: number;
  bothCompleted: number;
} {
  const active = activeProgressTasks(tasks);
  let parentCompleted = 0;
  let studentCompleted = 0;
  let bothCompleted = 0;
  for (const t of active) {
    const p = t.parentStatus === "completed";
    const s = t.studentStatus === "completed";
    if (p) parentCompleted += 1;
    if (s) studentCompleted += 1;
    if (p && s) bothCompleted += 1;
  }
  return {
    eligiblePairs: active.length,
    parentCompleted,
    studentCompleted,
    bothCompleted,
  };
}

export type CompletionFilter = "all" | "neither" | "parent-missing" | "student-missing" | "both";
export type DeliveryFilter = "all" | "unsent" | "sent" | "declined";

export function filterProgressTasks(
  tasks: readonly PlannerEvalTask[],
  completion: CompletionFilter,
  delivery: DeliveryFilter = "all",
): PlannerEvalTask[] {
  return activeProgressTasks(tasks).filter((t) => {
    const parent = t.parentStatus === "completed";
    const student = t.studentStatus === "completed";
    const completed = completion === "all" ||
      (completion === "neither" && !parent && !student) ||
      (completion === "parent-missing" && !parent) ||
      (completion === "student-missing" && !student) ||
      (completion === "both" && parent && student);
    return completed && (delivery === "all" || t.parentStatus === delivery || t.studentStatus === delivery);
  });
}
