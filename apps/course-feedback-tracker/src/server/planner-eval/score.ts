import type {
  PlannerEvalMatchOutcome,
  PlannerEvalScores,
  PlannerEvalTask,
  PlannerTeacherScoreRow,
} from "./types";

export type ScoreView = "total" | "parent" | "student";

const DIMS = ["service", "plan", "execute", "overall"] as const;
type Dim = (typeof DIMS)[number];

function avg(nums: number[]): number | null {
  if (nums.length === 0) return null;
  return nums.reduce((a, b) => a + b, 0) / nums.length;
}

function mergePair(
  parent: PlannerEvalScores | null,
  student: PlannerEvalScores | null,
  view: ScoreView,
): Partial<Record<Dim, number>> | null {
  const useParent = view !== "student";
  const useStudent = view !== "parent";
  const p = useParent ? parent : null;
  const s = useStudent ? student : null;
  if (!p && !s) return null;
  const out: Partial<Record<Dim, number>> = {};
  for (const d of DIMS) {
    if (p && s) out[d] = (p[d] + s[d]) / 2;
    else if (p) out[d] = p[d];
    else if (s) out[d] = s[d];
  }
  return out;
}

/**
 * 规划评价算分（requirements §5.2–5.4）。
 * 不补齐、不课时加权；n<2 标样本偏少仍排名；0 有效维 → 无评分。
 */
export function computePlannerEvalScores(input: {
  tasks: readonly PlannerEvalTask[];
  matchedOutcomes: readonly PlannerEvalMatchOutcome[];
  view?: ScoreView;
}): { teachers: PlannerTeacherScoreRow[]; detail: unknown[] } {
  const view = input.view ?? "total";
  const matched = input.matchedOutcomes.filter((o) => o.syncStatus === "matched" && o.taskId && o.scores);

  const byTaskSide = new Map<string, PlannerEvalMatchOutcome>();
  for (const o of matched) {
    const key = `${o.taskId}\u001f${o.formSide}`;
    const prev = byTaskSide.get(key);
    if (!prev || o.submittedAt >= prev.submittedAt) byTaskSide.set(key, o);
  }

  type StudentRow = {
    taskId: string;
    studentId: string;
    studentName: string;
    plannerUserId: string;
    plannerName: string;
    frozen: boolean;
    dims: Partial<Record<Dim, number>> | null;
  };

  const detail: StudentRow[] = [];
  for (const task of input.tasks) {
    const parent = byTaskSide.get(`${task.taskId}\u001fparent`)?.scores ?? null;
    const student = byTaskSide.get(`${task.taskId}\u001fstudent`)?.scores ?? null;
    detail.push({
      taskId: task.taskId,
      studentId: task.studentId,
      studentName: task.studentName,
      plannerUserId: task.plannerUserId,
      plannerName: task.plannerName,
      frozen: task.frozen,
      dims: mergePair(parent, student, view),
    });
  }

  const byPlanner = new Map<string, { name: string; rows: StudentRow[] }>();
  for (const row of detail) {
    const bucket = byPlanner.get(row.plannerUserId) ?? { name: row.plannerName, rows: [] };
    bucket.rows.push(row);
    byPlanner.set(row.plannerUserId, bucket);
  }

  // 也纳入「只有任务、尚无答卷」的老师（如何敏）
  for (const task of input.tasks) {
    if (!byPlanner.has(task.plannerUserId)) {
      byPlanner.set(task.plannerUserId, { name: task.plannerName, rows: [] });
    }
  }

  const teachers: PlannerTeacherScoreRow[] = [];
  for (const [plannerUserId, bucket] of byPlanner) {
    const scored = bucket.rows.filter((r) => r.dims);
    const n = scored.length;
    const dimScores: Record<Dim, number | null> = {
      service: null,
      plan: null,
      execute: null,
      overall: null,
    };
    for (const d of DIMS) {
      dimScores[d] = avg(scored.map((r) => r.dims?.[d]).filter((v): v is number => v != null));
    }
    const validDims = DIMS.map((d) => dimScores[d]).filter((v): v is number => v != null);
    const total = avg(validDims);
    const noScore = total == null;
    teachers.push({
      plannerUserId,
      plannerName: bucket.name,
      n,
      sampleSparse: !noScore && n < 2,
      noScore,
      rank: null,
      scores: {
        service: dimScores.service,
        plan: dimScores.plan,
        execute: dimScores.execute,
        overall: dimScores.overall,
        total,
      },
    });
  }

  const ranked = teachers
    .filter((t) => !t.noScore)
    .sort((a, b) => {
      const t = (b.scores.total ?? 0) - (a.scores.total ?? 0);
      if (Math.abs(t) > 1e-12) return t;
      const o = (b.scores.overall ?? 0) - (a.scores.overall ?? 0);
      if (Math.abs(o) > 1e-12) return o;
      const s = (b.scores.service ?? 0) - (a.scores.service ?? 0);
      if (Math.abs(s) > 1e-12) return s;
      if (b.n !== a.n) return b.n - a.n;
      return a.plannerName.localeCompare(b.plannerName, "zh");
    });
  ranked.forEach((t, i) => {
    t.rank = i + 1;
  });

  // 无评分排在有分之后，rank 空
  const noScore = teachers.filter((t) => t.noScore).sort((a, b) => a.plannerName.localeCompare(b.plannerName, "zh"));
  return { teachers: [...ranked, ...noScore], detail };
}
