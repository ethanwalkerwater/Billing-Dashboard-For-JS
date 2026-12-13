import type { PlannerEvalTask, PlanningStudentRow } from "./types";

export interface GeneratePlan {
  insert: Array<{
    taskId: string;
    evalMonth: string;
    studentId: string;
    studentName: string;
    plannerUserId: string;
    plannerName: string;
    plannerRoleSnapshot: string | null;
  }>;
  freezeTaskIds: string[];
  skippedExisting: number;
  adminPlannerCount: number;
}

function shortHash(text: string): string {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

export function buildPlannerEvalTaskId(evalMonth: string, studentId: string, plannerUserId: string): string {
  const ym = evalMonth.replace("-", "");
  const studentPart = studentId.replace(/-/g, "").slice(0, 8);
  return `pe_${ym}_${studentPart}_${shortHash(plannerUserId).slice(0, 8)}`;
}

/**
 * 生成/刷新名单纯函数（S01/S02/S47–S50）。
 * - 已存在 (month, student, planner) → 跳过
 * - 同生本月其他 planner → 旧行 freeze，新 planner 插入
 * - 不限 role；仅 active planner
 * - 不回写历史月已有任务的 planner 字段（调用方只对本月跑）
 */
export function planPlannerEvalGenerate(input: {
  evalMonth: string;
  students: readonly PlanningStudentRow[];
  existingTasks: readonly PlannerEvalTask[];
}): GeneratePlan {
  const existing = input.existingTasks.filter((t) => t.evalMonth === input.evalMonth);
  const byKey = new Map(existing.map((t) => [`${t.studentId}\u001f${t.plannerUserId}`, t]));
  const byStudent = new Map<string, PlannerEvalTask[]>();
  for (const t of existing) {
    const list = byStudent.get(t.studentId) ?? [];
    list.push(t);
    byStudent.set(t.studentId, list);
  }

  const insert: GeneratePlan["insert"] = [];
  const freeze = new Set<string>();
  let skippedExisting = 0;
  let adminPlannerCount = 0;

  const eligible = input.students.filter((s) => s.plannerId && s.plannerActive);
  for (const s of eligible) {
    if (s.plannerRole === "admin") adminPlannerCount += 1;
    const key = `${s.id}\u001f${s.plannerId}`;
    if (byKey.has(key)) {
      skippedExisting += 1;
      continue;
    }
    for (const old of byStudent.get(s.id) ?? []) {
      if (old.plannerUserId !== s.plannerId && !old.frozen) freeze.add(old.taskId);
    }
    insert.push({
      taskId: buildPlannerEvalTaskId(input.evalMonth, s.id, s.plannerId),
      evalMonth: input.evalMonth,
      studentId: s.id,
      studentName: s.name,
      plannerUserId: s.plannerId,
      plannerName: s.plannerName,
      plannerRoleSnapshot: s.plannerRole,
    });
  }

  return {
    insert,
    freezeTaskIds: [...freeze],
    skippedExisting,
    adminPlannerCount,
  };
}
