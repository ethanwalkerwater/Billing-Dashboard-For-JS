/**
 * 规划评价云函数 action：planner-eval-generate / planner-eval-sync。
 * 校验 planner_eval_admins（禁止复用授课反馈授权）；同月 running 锁。
 */
import { randomUUID } from "node:crypto";
import { assertPlannerEvalAdmin } from "../../src/server/planner-eval/access";

import { splitSyncRows } from "../../src/domain/planner-eval-tags";
import { FeishuClient } from "../../src/server/feishu/client";
import type { FeishuConfig } from "../../src/server/feishu/config";
import type { FeishuRecord } from "../../src/server/feishu/types";
import { planPlannerEvalGenerate } from "../../src/server/planner-eval/generate";
import {
  matchPlannerEvalResponses,
  missingRemoteResponseIds,
  releaseDeletedPlannerResponses,
  shouldAbortEmptyRead,
} from "../../src/server/planner-eval/match";
import { computePlannerEvalScores } from "../../src/server/planner-eval/score";
import { buildScores } from "../../src/server/planner-eval/score-map";
import type {
  PlannerEvalFormSide,
  PlannerEvalIncomingResponse,
  PlannerEvalTask,
  PlanningStudentRow,
} from "../../src/server/planner-eval/types";
import type { PostgrestLike, PostgrestResult } from "../../src/shared/rdb";

const TASKS = "planner_eval_tasks";
const RESPONSES = "planner_eval_responses";
const BINDINGS = "planner_eval_bindings";
const SCORES = "planner_eval_score_results";
const RUNS = "planner_eval_sync_runs";

export interface PlannerEvalEvent {
  action?: string;
  evalMonth?: string;
  taskId?: string;
  formSide?: PlannerEvalFormSide;
  responseRecordId?: string;
  tagPrimary?: string;
  tagSecondary?: string | null;
  adminUserId?: string;
  adminActive?: boolean;
}

export interface PlannerEvalDeps {
  db: PostgrestLike;
  getUid: () => string;
  feishu: () => { client: FeishuClient; config: FeishuConfig };
  env: (name: string) => string;
}

function unwrap<T>(result: PostgrestResult<unknown>, context: string): T[] {
  if (result.error) throw new Error(`${context}失败：${result.error.message}`);
  return (result.data ?? []) as T[];
}


async function withMonthLock<T>(
  db: PostgrestLike,
  evalMonth: string,
  syncType: "generate" | "sync",
  actorId: string,
  work: () => Promise<T>,
): Promise<T> {
  const runId = randomUUID();
  const inserted = await db.from(RUNS).insert([
    { run_id: runId, eval_month: evalMonth, sync_type: syncType, status: "running", actor_id: actorId },
  ]);
  if (inserted.error) {
    const msg = inserted.error.message ?? "";
    if (/duplicate|unique|23505/i.test(msg)) throw new Error("该评价月正在生成或同步，请稍后再试");
    throw new Error(`占用同步锁失败：${msg}`);
  }
  try {
    const result = await work();
    unwrap(
      await db.from(RUNS).update({ status: "completed", finished_at: new Date().toISOString() }).eq("run_id", runId),
      "释放同步锁",
    );
    return result;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await db
      .from(RUNS)
      .update({ status: "failed", finished_at: new Date().toISOString(), error_summary: message.slice(0, 500) })
      .eq("run_id", runId);
    throw error;
  }
}

function fieldText(fields: Record<string, unknown>, title: string): string {
  const value = fields[title];
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(String).join("");
  if (value && typeof value === "object" && "text" in value) return String((value as { text: unknown }).text ?? "");
  return value == null ? "" : String(value);
}

function findField(fields: Record<string, unknown>, pred: (title: string) => boolean): string {
  const hit = Object.keys(fields).find(pred);
  return hit ? fieldText(fields, hit) : "";
}

function parseRecord(record: FeishuRecord, formSide: PlannerEvalFormSide): PlannerEvalIncomingResponse {
  const fields = (record.fields ?? {}) as Record<string, unknown>;
  const sideLabel = fieldText(fields, "表单身份").trim();
  const expected = formSide === "parent" ? "家长" : "学生";
  let parseException: string | undefined;
  if (sideLabel && sideLabel !== expected) parseException = "identity_tampered";

  const mapped = buildScores({
    service: findField(fields, (k) => k.includes("及时回应") || k.includes("认真听取")),
    plan: findField(fields, (k) => k.includes("建议和后续") || k.includes("升学规划") || k.includes("兴趣、能力")),
    execute: findField(fields, (k) => k.includes("有效跟进") || k.includes("需要完成的任务")),
    overall: findField(fields, (k) => k.includes("感到满意") || k.includes("愿意继续")),
    side: formSide,
  });
  if (!parseException && mapped.exceptionCode) parseException = mapped.exceptionCode;

  const comment =
    fieldText(fields, "您最想反馈的一句话") || fieldText(fields, "你想对规划老师说的一句话") || "";
  const created = record.created_time;
  const submittedAt =
    typeof created === "number"
      ? new Date(created).toISOString()
      : typeof created === "string" && created
        ? new Date(created).toISOString()
        : new Date().toISOString();

  return {
    responseRecordId: record.record_id,
    formSide,
    evalMonth: fieldText(fields, "评价月份").trim(),
    plannerNameRaw: fieldText(fields, "规划老师"),
    studentNameRaw: fieldText(fields, "学生姓名"),
    scores: mapped.scores,
    comment,
    submittedAt,
    parseException,
  };
}

async function loadTasks(db: PostgrestLike, evalMonth: string): Promise<PlannerEvalTask[]> {
  const rows = unwrap<Record<string, unknown>>(
    await db.from(TASKS).select("*").eq("eval_month", evalMonth),
    "读取规划评价任务",
  );
  return rows.map((row) => ({
    taskId: String(row.task_id),
    evalMonth: String(row.eval_month),
    studentId: String(row.student_id),
    studentName: String(row.student_name),
    plannerUserId: String(row.planner_user_id),
    plannerName: String(row.planner_name),
    plannerRoleSnapshot: row.planner_role_snapshot == null ? null : String(row.planner_role_snapshot),
    parentStatus: row.parent_status as PlannerEvalTask["parentStatus"],
    studentStatus: row.student_status as PlannerEvalTask["studentStatus"],
    parentResponseId: row.parent_response_id == null ? null : String(row.parent_response_id),
    studentResponseId: row.student_response_id == null ? null : String(row.student_response_id),
    parentSentAt: row.parent_sent_at == null ? null : String(row.parent_sent_at),
    studentSentAt: row.student_sent_at == null ? null : String(row.student_sent_at),
    frozen: Boolean(row.frozen),
  }));
}

async function loadPlanningStudents(db: PostgrestLike): Promise<PlanningStudentRow[]> {
  const students = unwrap<{ id: string; name: string; planner_id: string | null }>(
    await db.from("planning_students").select("id,name,planner_id"),
    "读取规划学生",
  );
  const members = unwrap<{ user_id: string; name: string; role: string | null; active: boolean }>(
    await db.from("planning_members").select("user_id,name,role,active"),
    "读取规划成员",
  );
  const byId = new Map(members.map((m) => [m.user_id, m]));
  const out: PlanningStudentRow[] = [];
  for (const s of students) {
    if (!s.planner_id) continue;
    const m = byId.get(s.planner_id);
    if (!m) continue;
    out.push({
      id: s.id,
      name: s.name,
      plannerId: s.planner_id,
      plannerName: m.name,
      plannerRole: m.role,
      plannerActive: m.active,
    });
  }
  return out;
}

async function generateMonth(deps: PlannerEvalDeps, evalMonth: string, actorId: string) {
  return withMonthLock(deps.db, evalMonth, "generate", actorId, async () => {
    const [students, existing] = await Promise.all([loadPlanningStudents(deps.db), loadTasks(deps.db, evalMonth)]);
    const plan = planPlannerEvalGenerate({ evalMonth, students, existingTasks: existing });
    for (const taskId of plan.freezeTaskIds) {
      unwrap(
        await deps.db.from(TASKS).update({ frozen: true, updated_at: new Date().toISOString() }).eq("task_id", taskId),
        "冻结旧任务",
      );
    }
    if (plan.insert.length > 0) {
      const rows = plan.insert.map((t) => ({
        task_id: t.taskId,
        eval_month: t.evalMonth,
        student_id: t.studentId,
        student_name: t.studentName,
        planner_user_id: t.plannerUserId,
        planner_name: t.plannerName,
        planner_role_snapshot: t.plannerRoleSnapshot,
        parent_status: "unsent",
        student_status: "unsent",
        frozen: false,
      }));
      unwrap(await deps.db.from(TASKS).insert(rows), "写入规划评价任务");
    }
    return {
      ok: true,
      evalMonth,
      inserted: plan.insert.length,
      frozen: plan.freezeTaskIds.length,
      skippedExisting: plan.skippedExisting,
      adminPlannerCount: plan.adminPlannerCount,
    };
  });
}

/** 库里已有的答卷 id。按 id 全表查、不限月份：飞书里改了评价月份的旧答卷也算已有，同步不会把教务改过的主标签写回默认值。 */
export async function storedResponseIds(db: PostgrestLike, ids: string[]) {
  const found = new Set<string>();
  for (let i = 0; i < ids.length; i += 100) {
    const rows = unwrap<{ response_record_id: string }>(
      await db.from(RESPONSES).select("response_record_id").in("response_record_id", ids.slice(i, i + 100)),
      "读取已有答卷",
    );
    for (const row of rows) found.add(row.response_record_id);
  }
  return found;
}

async function syncMonth(deps: PlannerEvalDeps, evalMonth: string, actorId: string) {
  return withMonthLock(deps.db, evalMonth, "sync", actorId, async () => {
    const parentTableId = deps.env("PLANNER_EVAL_PARENT_TABLE_ID");
    const studentTableId = deps.env("PLANNER_EVAL_STUDENT_TABLE_ID");
    const appToken = deps.env("PLANNER_EVAL_APP_TOKEN");
    const { client } = deps.feishu();

    const [parentRecords, studentRecords, tasks, storedResponseRows, matchedRows, bindingRows] = await Promise.all([
      client.listAllRecords({ appToken, tableId: parentTableId }),
      client.listAllRecords({ appToken, tableId: studentTableId }),
      loadTasks(deps.db, evalMonth),
      Promise.resolve(deps.db.from(RESPONSES).select("response_record_id").eq("eval_month", evalMonth)).then((r) =>
        unwrap<{ response_record_id: string }>(r, "读取本月答卷 id"),
      ),
      Promise.resolve(
        deps.db.from(RESPONSES).select("response_record_id").eq("eval_month", evalMonth).eq("sync_status", "matched"),
      ).then((r) => unwrap(r, "统计已匹配答卷")),
      Promise.resolve(deps.db.from(BINDINGS).select("response_record_id,task_id,form_side")).then((r) =>
        unwrap<{ response_record_id: string; task_id: string; form_side: PlannerEvalFormSide }>(r, "读取手工绑定"),
      ),
    ]);

    const remoteRecordCount = parentRecords.length + studentRecords.length;
    if (
      shouldAbortEmptyRead({
        remoteRecordCount,
        existingMatchedCount: matchedRows.length,
      })
    ) {
      return { ok: false, aborted: true, reason: "empty_feishu_read", evalMonth, matchedPreserved: matchedRows.length };
    }

    const parsed = [
      ...parentRecords.map((r) => parseRecord(r, "parent")),
      ...studentRecords.map((r) => parseRecord(r, "student")),
    ];
    const incoming = parsed
      .filter((r) => !r.evalMonth || r.evalMonth === evalMonth)
      .map((r) => (r.evalMonth ? r : { ...r, evalMonth, parseException: r.parseException ?? "missing_month" }));

    // S11：两张表里都找不到（不分月份）才算飞书删卷 → 腾槽并删本地答卷（bindings CASCADE）。
    // 只是在飞书里改到别的月份的，答卷留着（标签、改标人不丢，同步新月份时改过去），只腾出本月任务的槽位。
    const allRemoteIds = new Set(parsed.map((r) => r.responseRecordId));
    const monthIds = new Set(incoming.map((r) => r.responseRecordId));
    const deletedIds = new Set(
      missingRemoteResponseIds({
        storedIds: storedResponseRows.map((r) => r.response_record_id),
        remoteIds: allRemoteIds,
        remoteRecordCount,
      }),
    );
    // 移走 = 飞书里明确改成了另一个合法月份。月份为空或写错（如 2026-13）的先不动，等飞书改对
    const remoteMonth = new Map(parsed.map((r) => [r.responseRecordId, r.evalMonth]));
    const movedIds = new Set(
      [...tasks.flatMap((t) => [t.parentResponseId, t.studentResponseId]), ...storedResponseRows.map((r) => r.response_record_id)].filter(
        (id): id is string => Boolean(id && !monthIds.has(id) && /^\d{4}-(0[1-9]|1[0-2])$/.test(remoteMonth.get(id) ?? "")),
      ),
    );
    const released = releaseDeletedPlannerResponses(tasks, new Set([...deletedIds, ...movedIds]));
    // 还挂在本月的移走答卷：挂到新月份、不算匹配（本月榜单立刻不算它），同步新月份时再匹配；人工标签不动。
    // 已经被新月份同步过去的（eval_month 不是本月）不碰，否则会撤销新月的匹配
    for (const id of movedIds) {
      unwrap(
        await deps.db.from(RESPONSES).update({ eval_month: remoteMonth.get(id), task_id: null, sync_status: "unlinked", exception_code: null,
          updated_at: new Date().toISOString() }).eq("response_record_id", id).eq("eval_month", evalMonth),
        "移出改了月份的答卷",
      );
    }
    // 跨月失效的手工绑定删掉，教务才能重新绑到新月任务：移走的答卷绑在本月任务上的；或飞书明确写本月的答卷绑在别月任务上的
    const taskIds = new Set(tasks.map((t) => t.taskId));
    const staleBindings = bindingRows.filter((b) =>
      movedIds.has(b.response_record_id) ? taskIds.has(b.task_id) : remoteMonth.get(b.response_record_id) === evalMonth && !taskIds.has(b.task_id),
    );
    for (const b of staleBindings) {
      unwrap(
        await deps.db.from(BINDINGS).delete().eq("response_record_id", b.response_record_id).eq("task_id", b.task_id),
        "删除跨月失效的手工绑定",
      );
    }
    const bindings = bindingRows
      .filter((b) => !staleBindings.includes(b))
      .map((b) => ({ responseRecordId: b.response_record_id, taskId: b.task_id, formSide: b.form_side }));
    for (const task of released.changed) {
      unwrap(
        await deps.db
          .from(TASKS)
          .update({
            parent_response_id: task.parentResponseId,
            student_response_id: task.studentResponseId,
            parent_status: task.parentStatus,
            student_status: task.studentStatus,
            updated_at: new Date().toISOString(),
          })
          .eq("task_id", task.taskId),
        "腾出已删答卷槽位",
      );
    }
    if (deletedIds.size > 0) {
      unwrap(
        await deps.db.from(RESPONSES).delete().in("response_record_id", [...deletedIds]),
        "删除飞书已不存在的答卷",
      );
    }

    const outcomes = matchPlannerEvalResponses({ responses: incoming, tasks: released.tasks, bindings });

    if (outcomes.length > 0) {
      const rows = outcomes.map((o) => ({
        response_record_id: o.responseRecordId,
        form_side: o.formSide,
        eval_month: o.evalMonth,
        task_id: o.taskId,
        sync_status: o.syncStatus,
        exception_code: o.exceptionCode,
        planner_name_raw: o.plannerNameRaw,
        student_name_raw: o.studentNameRaw,
        scores: o.scores,
        comment: o.comment,
        submitted_at: o.submittedAt,
        updated_at: new Date().toISOString(),
      }));
      const { existing, fresh } = splitSyncRows(rows, await storedResponseIds(deps.db, rows.map((row) => row.response_record_id)));
      if (existing.length > 0) unwrap(await deps.db.from(RESPONSES).upsert(existing, { onConflict: "response_record_id" }), "写入答卷对账");
      if (fresh.length > 0) unwrap(await deps.db.from(RESPONSES).upsert(fresh, { onConflict: "response_record_id" }), "写入新答卷");
    }

    const slotUpdates = new Map<string, { parent?: string; student?: string }>();
    for (const o of outcomes) {
      if (o.syncStatus !== "matched" || !o.taskId) continue;
      const cur = slotUpdates.get(o.taskId) ?? {};
      if (o.formSide === "parent") cur.parent = o.responseRecordId;
      else cur.student = o.responseRecordId;
      slotUpdates.set(o.taskId, cur);
    }
    let workingTasks = released.tasks;
    for (const [taskId, slots] of slotUpdates) {
      const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
      if (slots.parent) {
        patch.parent_response_id = slots.parent;
        patch.parent_status = "completed";
      }
      if (slots.student) {
        patch.student_response_id = slots.student;
        patch.student_status = "completed";
      }
      unwrap(await deps.db.from(TASKS).update(patch).eq("task_id", taskId), "更新任务槽位");
      workingTasks = workingTasks.map((t) =>
        t.taskId !== taskId
          ? t
          : {
              ...t,
              parentResponseId: slots.parent ?? t.parentResponseId,
              studentResponseId: slots.student ?? t.studentResponseId,
              parentStatus: slots.parent ? "completed" : t.parentStatus,
              studentStatus: slots.student ? "completed" : t.studentStatus,
            },
      );
    }

    const matchedOutcomes = outcomes.filter((o) => o.syncStatus === "matched");
    const scored = computePlannerEvalScores({
      tasks: workingTasks,
      matchedOutcomes,
    });
    unwrap(
      await deps.db.from(SCORES).upsert(
        [
          {
            eval_month: evalMonth,
            status: "draft",
            teachers: scored.teachers,
            detail: scored.detail,
            stats: {
              matched: matchedOutcomes.length,
              duplicate: outcomes.filter((o) => o.syncStatus === "duplicate").length,
              unlinked: outcomes.filter((o) => o.syncStatus === "unlinked").length,
              exception: outcomes.filter((o) => o.syncStatus === "exception").length,
              deleted: deletedIds.size,
            },
            computed_at: new Date().toISOString(),
          },
        ],
        { onConflict: "eval_month" },
      ),
      "写入评分结果",
    );

    return {
      ok: true,
      evalMonth,
      matched: matchedOutcomes.length,
      duplicate: outcomes.filter((o) => o.syncStatus === "duplicate").length,
      unlinked: outcomes.filter((o) => o.syncStatus === "unlinked").length,
      exception: outcomes.filter((o) => o.syncStatus === "exception").length,
      deleted: deletedIds.size,
      teachers: scored.teachers.length,
    };
  });
}

async function markSent(deps: PlannerEvalDeps, event: PlannerEvalEvent, actorId: string) {
  if (!event.taskId || (event.formSide !== "parent" && event.formSide !== "student")) {
    throw new Error("缺少 taskId 或 formSide");
  }
  const now = new Date().toISOString();
  const patch =
    event.formSide === "parent"
      ? { parent_status: "sent", parent_sent_at: now, updated_at: now }
      : { student_status: "sent", student_sent_at: now, updated_at: now };
  const tasks = unwrap<Record<string, unknown>>(
    await deps.db.from(TASKS).select("task_id,parent_status,student_status").eq("task_id", event.taskId),
    "读取任务",
  );
  const row = tasks[0];
  if (!row) throw new Error("任务不存在");
  const current = event.formSide === "parent" ? row.parent_status : row.student_status;
  if (current === "completed") throw new Error("该槽已填写，不能改回已发");
  unwrap(await deps.db.from(TASKS).update(patch).eq("task_id", event.taskId), "标记已发");
  return { ok: true, taskId: event.taskId, formSide: event.formSide, actorId };
}

async function bindResponse(deps: PlannerEvalDeps, event: PlannerEvalEvent, actorId: string) {
  if (!event.responseRecordId || !event.taskId || (event.formSide !== "parent" && event.formSide !== "student")) {
    throw new Error("缺少 responseRecordId / taskId / formSide");
  }
  const existing = unwrap(
    await deps.db.from(BINDINGS).select("response_record_id").eq("response_record_id", event.responseRecordId),
    "检查绑定",
  );
  if (existing.length > 0) throw new Error("该答卷已绑定，禁止重复绑定");

  unwrap(
    await deps.db.from(BINDINGS).insert([
      {
        response_record_id: event.responseRecordId,
        task_id: event.taskId,
        form_side: event.formSide,
        actor: actorId,
      },
    ]),
    "写入手工绑定",
  );
  unwrap(
    await deps.db
      .from(RESPONSES)
      .update({
        task_id: event.taskId,
        sync_status: "matched",
        exception_code: null,
        form_side: event.formSide,
        updated_at: new Date().toISOString(),
      })
      .eq("response_record_id", event.responseRecordId),
    "更新答卷匹配",
  );
  const slotPatch =
    event.formSide === "parent"
      ? { parent_response_id: event.responseRecordId, parent_status: "completed", updated_at: new Date().toISOString() }
      : { student_response_id: event.responseRecordId, student_status: "completed", updated_at: new Date().toISOString() };
  unwrap(await deps.db.from(TASKS).update(slotPatch).eq("task_id", event.taskId), "更新任务槽位");
  return { ok: true, responseRecordId: event.responseRecordId, taskId: event.taskId, formSide: event.formSide, actorId };
}

const ALLOWED_TAGS = new Set(["表扬", "改进建议", "请求跟进", "计划相关", "服务态度", "其他"]);

async function setTag(deps: PlannerEvalDeps, event: PlannerEvalEvent, actorId: string) {
  if (!event.responseRecordId || !event.tagPrimary || !ALLOWED_TAGS.has(event.tagPrimary)) {
    throw new Error("缺少 responseRecordId 或非法 tagPrimary");
  }
  if (event.tagSecondary != null && event.tagSecondary !== "" && !ALLOWED_TAGS.has(event.tagSecondary)) {
    throw new Error("非法 tagSecondary");
  }
  unwrap(
    await deps.db
      .from(RESPONSES)
      .update({
        tag_primary: event.tagPrimary,
        tag_secondary: event.tagSecondary || null,
        tag_updated_by: actorId,
        tag_updated_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      })
      .eq("response_record_id", event.responseRecordId),
    "更新标签",
  );
  return { ok: true, responseRecordId: event.responseRecordId, tagPrimary: event.tagPrimary, actorId };
}

async function manageAdmins(deps: PlannerEvalDeps, event: PlannerEvalEvent, actorId: string) {
  const admins = unwrap<Record<string, unknown>>(await deps.db.from("planner_eval_admins").select("user_id,name,active,can_manage,feedback_access"), "读取管理员");
  const members = unwrap<{ user_id: string; name: string }>(await deps.db.from("planning_members").select("user_id,name").eq("active", true), "读取规划成员");
  const staff = unwrap<{ user_id: string; display_name: string }>(await deps.db.from("feedback_admins").select("user_id,display_name").eq("active", true), "读取员工姓名");
  const candidates = [...new Map([...members, ...staff.map((m) => ({ user_id: m.user_id, name: m.display_name }))]
    .filter((m) => m.user_id.startsWith("fs_") && m.name).map((m) => [m.user_id, m])).values()];
  if (event.action === "planner-eval-admin-list") return { ok: true, admins, candidates };
  if (!event.adminUserId || typeof event.adminActive !== "boolean") throw new Error("缺少管理员或启停状态");
  const existing = admins.find((m) => m.user_id === event.adminUserId);
  if (existing?.can_manage) throw new Error("管理者账号不能在这里停用或改权");
  const candidate = candidates.find((m) => m.user_id === event.adminUserId);
  if (!existing && !candidate) throw new Error("请选择已登录过系统的员工");
  const patch = { active: event.adminActive, updated_by: actorId, updated_at: new Date().toISOString() };
  if (existing) {
    unwrap(await deps.db.from("planner_eval_admins").update(patch).eq("user_id", event.adminUserId), "更新管理员");
  } else {
    unwrap(await deps.db.from("planner_eval_admins").insert([{ ...patch, user_id: candidate!.user_id, name: candidate!.name, can_manage: false, feedback_access: false }]), "添加管理员");
  }
  return { ok: true };
}

export async function handlePlannerEvalAction(deps: PlannerEvalDeps, event: PlannerEvalEvent) {
  const uid = deps.getUid();
  const admin = await assertPlannerEvalAdmin(deps.db, uid);
  switch (event.action) {
    case "planner-eval-access":
      return { ok: true, canManage: admin.can_manage };
    case "planner-eval-admin-list":
    case "planner-eval-admin-set": {
      if (!admin.can_manage) throw new Error("FORBIDDEN");
      return manageAdmins(deps, event, uid);
    }
    case "planner-eval-generate":
    case "planner-eval-sync": {
      if (!event.evalMonth || !/^\d{4}-(0[1-9]|1[0-2])$/.test(event.evalMonth)) {
        throw new Error("缺少或非法 evalMonth");
      }
      return event.action === "planner-eval-generate"
        ? { ...(await generateMonth(deps, event.evalMonth, uid)), actorId: uid }
        : { ...(await syncMonth(deps, event.evalMonth, uid)), actorId: uid };
    }
    case "planner-eval-mark-sent":
      return markSent(deps, event, uid);
    case "planner-eval-bind":
      return bindResponse(deps, event, uid);
    case "planner-eval-set-tag":
      return setTag(deps, event, uid);
    default:
      return { ok: false, error: `未知操作：${event.action ?? "(空)"}` };
  }
}
