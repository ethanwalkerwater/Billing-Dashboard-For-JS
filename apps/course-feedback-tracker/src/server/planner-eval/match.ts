import { namesEqualExact } from "./exact-name";
import type {
  PlannerEvalBinding,
  PlannerEvalIncomingResponse,
  PlannerEvalMatchOutcome,
  PlannerEvalTask,
} from "./types";

function exactPairKey(studentName: string, plannerName: string, evalMonth: string): string {
  return `${studentName.normalize("NFKC").trim()}\u001f${plannerName.normalize("NFKC").trim()}\u001f${evalMonth}`;
}

/**
 * 精确姓名对账（S43–S46、S51）。form_side 以答卷来源表为准。
 * 同 task+side 多份：submittedAt 最后一次 matched，更早的 duplicate。
 */
export function matchPlannerEvalResponses(input: {
  responses: readonly PlannerEvalIncomingResponse[];
  tasks: readonly PlannerEvalTask[];
  bindings?: readonly PlannerEvalBinding[];
}): PlannerEvalMatchOutcome[] {
  const tasksById = new Map(input.tasks.map((t) => [t.taskId, t]));
  const tasksByPair = new Map<string, PlannerEvalTask>();
  for (const task of input.tasks) {
    tasksByPair.set(exactPairKey(task.studentName, task.plannerName, task.evalMonth), task);
  }
  const manual = new Map((input.bindings ?? []).map((b) => [b.responseRecordId, b]));

  type Tentative = PlannerEvalMatchOutcome & { _order: number };
  const tentatives: Tentative[] = [];
  const sorted = [...input.responses].sort((a, b) => a.submittedAt.localeCompare(b.submittedAt));

  sorted.forEach((response, order) => {
    const base = {
      responseRecordId: response.responseRecordId,
      formSide: response.formSide,
      evalMonth: response.evalMonth,
      plannerNameRaw: response.plannerNameRaw,
      studentNameRaw: response.studentNameRaw,
      scores: response.scores,
      comment: response.comment,
      submittedAt: response.submittedAt,
      _order: order,
    };

    if (response.parseException) {
      tentatives.push({
        ...base,
        taskId: null,
        syncStatus: "exception",
        exceptionCode: response.parseException,
      });
      return;
    }

    const binding = manual.get(response.responseRecordId);
    let task: PlannerEvalTask | undefined;
    let boundBy: "name" | "manual" | undefined;
    if (binding && tasksById.has(binding.taskId)) {
      task = tasksById.get(binding.taskId);
      if (binding.formSide !== response.formSide) {
        tentatives.push({
          ...base,
          taskId: null,
          syncStatus: "exception",
          exceptionCode: "binding_side_mismatch",
        });
        return;
      }
      boundBy = "manual";
    } else if (response.studentNameRaw && response.plannerNameRaw) {
      task = tasksByPair.get(exactPairKey(response.studentNameRaw, response.plannerNameRaw, response.evalMonth));
      if (task) boundBy = "name";
    }

    if (!task) {
      const nearMiss =
        response.studentNameRaw &&
        response.plannerNameRaw &&
        input.tasks.some(
          (t) =>
            t.evalMonth === response.evalMonth &&
            (namesEqualExact(t.studentName, response.studentNameRaw) ||
              namesEqualExact(t.plannerName, response.plannerNameRaw)),
        );
      tentatives.push({
        ...base,
        taskId: null,
        syncStatus: nearMiss ? "exception" : "unlinked",
        exceptionCode: nearMiss ? "name_mismatch" : "no_matching_task",
      });
      return;
    }

    if (task.evalMonth !== response.evalMonth) {
      tentatives.push({
        ...base,
        taskId: null,
        syncStatus: "exception",
        exceptionCode: "month_mismatch",
      });
      return;
    }

    tentatives.push({
      ...base,
      taskId: task.taskId,
      syncStatus: "matched",
      exceptionCode: null,
      boundBy,
    });
  });

  // 同槽最后一次 matched（S51）
  const winners = new Map<string, Tentative>();
  for (const row of tentatives) {
    if (row.syncStatus !== "matched" || !row.taskId) continue;
    const key = `${row.taskId}\u001f${row.formSide}`;
    const prev = winners.get(key);
    if (!prev || row.submittedAt >= prev.submittedAt) winners.set(key, row);
  }

  return tentatives.map((row) => {
    const { _order, ...outcome } = row;
    void _order;
    if (outcome.syncStatus !== "matched" || !outcome.taskId) return outcome;
    const key = `${outcome.taskId}\u001f${outcome.formSide}`;
    const winner = winners.get(key);
    if (winner && winner.responseRecordId !== outcome.responseRecordId) {
      return { ...outcome, syncStatus: "duplicate", exceptionCode: null };
    }
    return outcome;
  });
}

/** 飞书整表空读保护（S33/S67 / M3）。 */
export function shouldAbortEmptyRead(input: {
  remoteRecordCount: number;
  existingMatchedCount: number;
}): boolean {
  return input.remoteRecordCount === 0 && input.existingMatchedCount > 0;
}

/**
 * 库有、飞书无的答卷 id（S11）。remoteRecordCount===0 时返回空——空读由 shouldAbortEmptyRead 拦，不能据此清月。
 */
export function missingRemoteResponseIds(input: {
  storedIds: readonly string[];
  remoteIds: ReadonlySet<string>;
  remoteRecordCount: number;
}): string[] {
  if (input.remoteRecordCount === 0) return [];
  return input.storedIds.filter((id) => !input.remoteIds.has(id));
}

/**
 * 飞书删卷腾槽（S11 / tech-plan §4.2.6）：清 response_id，completed → sent（曾标记已发）或 unsent。
 */
export function releaseDeletedPlannerResponses(
  tasks: readonly PlannerEvalTask[],
  deletedIds: ReadonlySet<string>,
): { tasks: PlannerEvalTask[]; changed: PlannerEvalTask[] } {
  if (deletedIds.size === 0) return { tasks: [...tasks], changed: [] };
  const changed: PlannerEvalTask[] = [];
  const next = tasks.map((task) => {
    const dropParent = Boolean(task.parentResponseId && deletedIds.has(task.parentResponseId));
    const dropStudent = Boolean(task.studentResponseId && deletedIds.has(task.studentResponseId));
    if (!dropParent && !dropStudent) return task;
    const updated: PlannerEvalTask = {
      ...task,
      parentResponseId: dropParent ? null : task.parentResponseId,
      studentResponseId: dropStudent ? null : task.studentResponseId,
      parentStatus: dropParent ? (task.parentSentAt ? "sent" : "unsent") : task.parentStatus,
      studentStatus: dropStudent ? (task.studentSentAt ? "sent" : "unsent") : task.studentStatus,
    };
    changed.push(updated);
    return updated;
  });
  return { tasks: next, changed };
}
