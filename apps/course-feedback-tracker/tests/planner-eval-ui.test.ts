import assert from "node:assert/strict";
import { test } from "node:test";
import { handlePlannerEvalAction, storedResponseIds } from "../functions/feedback-api/planner-eval";
import { splitSyncRows } from "../src/domain/planner-eval-tags";
import { buildPlannerEvalFormUrl } from "../src/domain/planner-form-url";
import { customUserId } from "../src/server/feishu-login";
import { assertCourseFeedbackAccess, assertPlannerEvalAdmin, isPlannerEvalNext, plannerEvalUserId } from "../src/server/planner-eval/access";
import { filterProgressTasks } from "../src/server/planner-eval/progress";
import type { PlannerEvalTask, PlannerEvalTaskStatus } from "../src/server/planner-eval/types";
import type { PostgrestLike } from "../src/shared/rdb";

const statuses: PlannerEvalTaskStatus[] = ["unsent", "sent", "completed", "declined"];
const tasks: PlannerEvalTask[] = statuses.flatMap((parentStatus) => statuses.map((studentStatus) => ({
  taskId: `${parentStatus}-${studentStatus}`, evalMonth: "2026-11", studentId: "student", studentName: "杨呈悦 Joy",
  plannerUserId: "planner", plannerName: "周宁", plannerRoleSnapshot: "planner", parentStatus, studentStatus,
  parentResponseId: null, studentResponseId: null, frozen: false,
})));

test("进度分类覆盖双方状态组合，拒绝仍属未评，冻结任务不进催填", () => {
  const rows = [...tasks, ...tasks.map((t) => ({ ...t, taskId: `frozen-${t.taskId}`, frozen: true }))];
  for (const [filter, count] of [["all", 16], ["neither", 9], ["parent-missing", 12], ["student-missing", 12], ["both", 1]] as const) {
    assert.equal(filterProgressTasks(rows, filter).length, count);
  }
  assert.equal(filterProgressTasks(rows, "both", "unsent").length, 0);
  assert.equal(filterProgressTasks(rows, "parent-missing", "sent").length, 6);
  for (const delivery of statuses.filter((v) => v !== "completed")) {
    assert.equal(filterProgressTasks(rows, "all", delivery).length, 7);
  }
});

test("两版问卷链接均预填原始姓名和月份，保留 Joy、空格与特殊字符", () => {
  for (const side of ["parent", "student"] as const) {
    const url = new URL(buildPlannerEvalFormUrl({ baseUrl: `https://example.com/${side}?existing=1`,
      plannerName: "周宁 & A", studentName: "杨呈悦 Joy", evalMonth: "2026-11", side }));
    assert.equal(url.searchParams.get("prefill_规划老师"), "周宁 & A");
    assert.equal(url.searchParams.get("prefill_学生姓名"), "杨呈悦 Joy");
    assert.equal(url.searchParams.get("prefill_评价月份"), "2026-11");
    assert.equal(url.searchParams.get("prefill_表单身份"), side === "parent" ? "家长" : "学生");
    assert.equal(url.searchParams.get("existing"), "1");
  }
});

function permissionDb(member: { active: boolean; can_manage?: boolean; feedback_access?: boolean } | null, error = false) {
  const queries: string[] = [];
  const db = { from(table: string) {
    queries.push(table);
    return { select() { return { eq(_column: string, uid: string) {
      queries.push(uid);
      return Promise.resolve({ data: member ? [member] : [], error: error ? { message: "offline" } : null });
    } }; } };
  } } as unknown as PostgrestLike;
  return { db, queries };
}

test("规划评价身份与 feedback 管理员身份分离，仅映射既有规划授权，不读写 feedback_admins", async () => {
  const openId = "ou_planner_example";
  const scopedUid = plannerEvalUserId(openId);
  assert.match(scopedUid, /^pe_[\w-]{24}$/);
  assert.notEqual(scopedUid, customUserId(openId));
  const { db, queries } = permissionDb({ active: true, can_manage: true, feedback_access: true });
  assert.equal((await assertPlannerEvalAdmin(db, scopedUid)).can_manage, true);
  assert.deepEqual(queries, ["planner_eval_admins", customUserId(openId)]);
  const result = await handlePlannerEvalAction({ db, getUid: () => scopedUid, feishu: () => { throw new Error("不得调用飞书"); }, env: () => "" }, { action: "planner-eval-access" });
  assert.deepEqual(result, { ok: true, canManage: true });
});

test("无授权、无名单、停用、读取失败均拒绝；不能只凭 pe_ 前缀获得权限", async () => {
  for (const member of [null, { active: false, can_manage: true }]) {
    await assert.rejects(assertPlannerEvalAdmin(permissionDb(member).db, "pe_unapproved"), /FORBIDDEN/);
  }
  await assert.rejects(assertPlannerEvalAdmin(permissionDb(null).db, ""), /UNAUTHORIZED/);
  await assert.rejects(assertPlannerEvalAdmin(permissionDb({ active: true, can_manage: true, feedback_access: true }, true).db, "pe_example"), /offline/);
});

test("独立登录回跳只按路径识别，旧站点的 query/hash 不能误选规划身份", () => {
  assert.equal(isPlannerEvalNext("https://app.jsjy.asia/planner-eval/"), true);
  assert.equal(isPlannerEvalNext("https://app.jsjy.asia/planner-eval/planner-eval.html?ui=planner-eval"), true);
  assert.equal(isPlannerEvalNext("https://app.jsjy.asia/feedback/?next=/planner-eval/"), false);
  assert.equal(isPlannerEvalNext("https://app.jsjy.asia/planner-eval-other/"), false);
});


test("仅规划管理员的原 fs_ 会话和独立 pe_ 会话均不能访问授课反馈，停用后仍不自动开通", async () => {
  for (const active of [true, false]) {
    await assert.rejects(assertCourseFeedbackAccess(permissionDb({ active, feedback_access: false }).db, "fs_bao"), /FORBIDDEN/);
  }
  await assert.rejects(assertCourseFeedbackAccess(permissionDb(null).db, "pe_bao"), /FORBIDDEN/);
  await assertCourseFeedbackAccess(permissionDb(null).db, "fs_other");
  await assertCourseFeedbackAccess(permissionDb({ active: true, feedback_access: true }).db, "fs_owner");
  await assert.rejects(assertCourseFeedbackAccess(permissionDb(null, true).db, "fs_owner"), /offline/);
});

function adminDb() {
  const tables: Record<string, Record<string, unknown>[]> = {
    planner_eval_admins: [
      { user_id: "fs_owner", name: "Owner", active: true, can_manage: true, feedback_access: true },
      { user_id: "fs_admin", name: "Admin", active: true, can_manage: false, feedback_access: false },
    ],
    planning_members: [{ user_id: "fs_candidate", name: "Candidate", active: true }],
    feedback_admins: [{ user_id: "fs_staff", display_name: "Staff", active: true }],
  };
  const db = { from(table: string) {
    let patch: Record<string, unknown> | undefined;
    const filters: [string, unknown][] = [];
    const query = {
      select() { return query; },
      eq(key: string, value: unknown) { filters.push([key, value]); return query; },
      update(value: Record<string, unknown>) { patch = value; return query; },
      insert(rows: Record<string, unknown>[]) { tables[table].push(...rows); return Promise.resolve({ data: rows, error: null }); },
      then(resolve: (v: unknown) => unknown, reject: (v: unknown) => unknown) {
        const rows = tables[table].filter((row) => filters.every(([k, v]) => row[k] === v));
        if (patch) rows.forEach((row) => Object.assign(row, patch));
        return Promise.resolve({ data: rows.map((r) => ({ ...r })), error: null }).then(resolve, reject);
      },
    };
    return query;
  } } as unknown as PostgrestLike;
  return { db, tables };
}

test("管理员管理：普通管理员禁止编辑；管理者可添加/停用，新增仅规划权限且不改授课名单", async () => {
  const { db, tables } = adminDb();
  const deps = (uid: string) => ({ db, getUid: () => uid, feishu: () => { throw new Error("不得调用飞书"); }, env: () => "" });
  await assert.rejects(handlePlannerEvalAction(deps("pe_admin"), { action: "planner-eval-admin-list" }), /FORBIDDEN/);
  const list = await handlePlannerEvalAction(deps("pe_owner"), { action: "planner-eval-admin-list" }) as { candidates: { user_id: string }[] };
  assert.deepEqual(list.candidates.map((c) => c.user_id), ["fs_candidate", "fs_staff"]);
  await handlePlannerEvalAction(deps("pe_owner"), { action: "planner-eval-admin-set", adminUserId: "fs_candidate", adminActive: true });
  const added = tables.planner_eval_admins.find((a) => a.user_id === "fs_candidate")!;
  assert.equal(added.active, true);
  assert.equal(added.can_manage, false);
  assert.equal(added.feedback_access, false);
  assert.equal(added.updated_by, "pe_owner");
  assert.equal(tables.feedback_admins.length, 1);
  await handlePlannerEvalAction(deps("pe_owner"), { action: "planner-eval-admin-set", adminUserId: "fs_candidate", adminActive: false });
  await assert.rejects(assertPlannerEvalAdmin(db, "pe_candidate"), /FORBIDDEN/);
  await assert.rejects(handlePlannerEvalAction(deps("pe_owner"), { action: "planner-eval-admin-set", adminUserId: "fs_owner", adminActive: false }), /不能/);
  await assert.rejects(handlePlannerEvalAction(deps("pe_owner"), { action: "planner-eval-admin-set", adminUserId: "fs_unknown", adminActive: true }), /请选择/);
});

test("同步认已有答卷不分月份：教务改过标签、飞书又把月份改到 12 月，同步 12 月也不写回默认标签", async () => {
  const stored = [{ response_record_id: "rec_moved", eval_month: "2026-11", tag_primary: "服务态度", tag_updated_by: "fs_admin" }];
  const db = { from() { return { select() { return { in(_column: string, ids: string[]) {
    return Promise.resolve({ data: stored.filter((row) => ids.includes(row.response_record_id)), error: null });
  } }; } }; } } as unknown as PostgrestLike;
  const ids = await storedResponseIds(db, ["rec_moved", "rec_new"]);
  const { existing, fresh } = splitSyncRows([{ response_record_id: "rec_moved", comment: "谢谢" }, { response_record_id: "rec_new", comment: "谢谢" }], ids);
  assert.deepEqual(existing.map((row) => row.response_record_id), ["rec_moved"]);
  assert.equal("tag_primary" in existing[0], false);
  assert.deepEqual(fresh.map((row) => row.response_record_id), ["rec_new"]);
});

/** 够 planner-eval-sync 用的内存 PostgREST：select/eq/in、insert、update、delete、upsert（按冲突列合并，和 PG 一样只改给出的列）。 */
function memoryDb(tables: Record<string, Record<string, unknown>[]>) {
  return { from(table: string) {
    tables[table] ??= [];
    const filters: ((row: Record<string, unknown>) => boolean)[] = [];
    let op: "select" | "delete" | Record<string, unknown> = "select";
    const done = (data: unknown) => Promise.resolve({ data, error: null });
    const query = {
      select() { return query; },
      eq(key: string, value: unknown) { filters.push((row) => row[key] === value); return query; },
      in(key: string, values: unknown[]) { filters.push((row) => values.includes(row[key])); return query; },
      update(patch: Record<string, unknown>) { op = patch; return query; },
      delete() { op = "delete"; return query; },
      insert(rows: Record<string, unknown>[]) { tables[table].push(...rows.map((row) => ({ ...row }))); return done(rows); },
      upsert(rows: Record<string, unknown>[], { onConflict }: { onConflict: string }) {
        for (const row of rows) {
          const hit = tables[table].find((r) => r[onConflict] === row[onConflict]);
          if (hit) Object.assign(hit, row); else tables[table].push({ ...row });
        }
        return done(rows);
      },
      then(resolve: (v: unknown) => unknown, reject: (v: unknown) => unknown) {
        const hit = tables[table].filter((row) => filters.every((f) => f(row)));
        if (op === "delete") tables[table] = tables[table].filter((row) => !hit.includes(row));
        else if (op !== "select") hit.forEach((row) => Object.assign(row, op));
        return done(hit.map((row) => ({ ...row }))).then(resolve, reject);
      },
    };
    return query;
  } } as unknown as PostgrestLike;
}

/** 11 月任务已占着家长答卷 rec1（教务改过标签），飞书里这份答卷被改成 12 月。typo=学生姓名填错、靠手工绑定才匹配上。 */
function movedFixture({ typo = false, month = "2026-12" } = {}) {
  const task = (month: string) => ({ task_id: `t-${month}`, eval_month: month, student_id: "s1", student_name: "杨呈悦", planner_user_id: "fs_p",
    planner_name: "周宁", parent_status: month === "2026-11" ? "completed" : "sent", student_status: "unsent",
    parent_response_id: month === "2026-11" ? "rec1" : null, student_response_id: null, parent_sent_at: "2026-11-01", student_sent_at: null, frozen: false });
  const tables: Record<string, Record<string, unknown>[]> = {
    planner_eval_admins: [{ user_id: "fs_admin", name: "Admin", active: true, can_manage: true, feedback_access: true }],
    planner_eval_tasks: [task("2026-11"), task("2026-12")],
    planner_eval_responses: [{ response_record_id: "rec1", form_side: "parent", eval_month: "2026-11", task_id: "t-2026-11", sync_status: "matched",
      comment: "谢谢老师", tag_primary: "服务态度", tag_updated_by: "fs_admin" }],
    planner_eval_bindings: typo ? [{ response_record_id: "rec1", task_id: "t-2026-11", form_side: "parent", actor: "fs_admin" }] : [],
  };
  const record = { record_id: "rec1", created_time: 1764547200000, fields: { 表单身份: "家长", 评价月份: month, 规划老师: "周宁", 学生姓名: typo ? "杨呈月" : "杨呈悦",
    及时回应: "非常同意", 升学规划: "同意", 有效跟进: "同意", 感到满意: "满意", 您最想反馈的一句话: "谢谢老师" } };
  const deps = { db: memoryDb(tables), getUid: () => "pe_admin", env: (name: string) => name,
    feishu: () => ({ client: { listAllRecords: async ({ tableId }: { tableId: string }) => (tableId === "PLANNER_EVAL_PARENT_TABLE_ID" ? [record] : []) } }) } as never;
  const sync = (evalMonth: string) => handlePlannerEvalAction(deps, { action: "planner-eval-sync", evalMonth });
  const slots = () => Object.fromEntries(tables.planner_eval_tasks.map((t) => [t.eval_month, [t.parent_response_id, t.parent_status]]));
  return { tables, deps, sync, slots, response: () => tables.planner_eval_responses[0] };
}

test("飞书把答卷改到下个月：两种同步顺序都保留人工标签，只有新月任务占着这份答卷", async () => {
  for (const order of [["2026-11", "2026-12"], ["2026-12", "2026-11"]]) {
    const { tables, sync, slots, response } = movedFixture();
    for (const evalMonth of order) await sync(evalMonth);
    assert.equal(tables.planner_eval_responses.length, 1, order.join("→"));
    assert.deepEqual([response().eval_month, response().task_id, response().sync_status, response().tag_primary, response().tag_updated_by],
      ["2026-12", "t-2026-12", "matched", "服务态度", "fs_admin"], order.join("→"));
    assert.deepEqual(slots(), { "2026-11": [null, "sent"], "2026-12": ["rec1", "completed"] }, order.join("→"));
  }
});

test("先同步新月并手工绑定，再同步旧月：新月的绑定和匹配都不被撤销", async () => {
  const { tables, deps, sync, slots, response } = movedFixture({ typo: true });
  await sync("2026-12");
  await handlePlannerEvalAction(deps, { action: "planner-eval-bind", responseRecordId: "rec1", taskId: "t-2026-12", formSide: "parent" });
  await sync("2026-12");
  await sync("2026-11");
  assert.deepEqual(tables.planner_eval_bindings.map((b) => b.task_id), ["t-2026-12"]);
  assert.deepEqual([response().eval_month, response().task_id, response().sync_status], ["2026-12", "t-2026-12", "matched"]);
  assert.deepEqual(slots(), { "2026-11": [null, "sent"], "2026-12": ["rec1", "completed"] });
});

test("飞书月份写错（2026-13）或清空：同步不报错，答卷和手工绑定先原样留着", async () => {
  for (const month of ["2026-13", ""]) {
    const { tables, sync, slots, response } = movedFixture({ typo: true, month });
    await sync("2026-11");
    assert.equal(response().eval_month, "2026-11", month);
    assert.equal(tables.planner_eval_bindings.length, 1, month);
    assert.equal(slots()["2026-11"][0], "rec1", month);
  }
});

test("飞书把答卷改到下个月、只同步了旧月：答卷立刻移出 11 月（榜单不再算它），标签不动", async () => {
  const { sync, slots, response } = movedFixture();
  await sync("2026-11");
  assert.deepEqual([response().eval_month, response().task_id, response().sync_status, response().tag_primary], ["2026-12", null, "unlinked", "服务态度"]);
  assert.deepEqual(slots(), { "2026-11": [null, "sent"], "2026-12": [null, "sent"] });
});

test("手工绑定过的答卷改了月份：旧绑定失效被删，教务能重绑到新月任务，再同步仍归新月", async () => {
  for (const order of [["2026-11", "2026-12"], ["2026-12", "2026-11"]]) {
    const { tables, deps, sync, slots, response } = movedFixture({ typo: true });
    for (const evalMonth of order) await sync(evalMonth);
    assert.deepEqual(tables.planner_eval_bindings, [], order.join("→"));
    await handlePlannerEvalAction(deps, { action: "planner-eval-bind", responseRecordId: "rec1", taskId: "t-2026-12", formSide: "parent" });
    await sync("2026-12");
    await sync("2026-11");
    assert.deepEqual([response().eval_month, response().task_id, response().sync_status, response().tag_primary], ["2026-12", "t-2026-12", "matched", "服务态度"], order.join("→"));
    assert.deepEqual(slots(), { "2026-11": [null, "sent"], "2026-12": ["rec1", "completed"] }, order.join("→"));
  }
});
