import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { buildPlannerEvalFormUrl } from "../src/domain/planner-form-url";
import { defaultTagFromComment, resolvePlannerEvalTag, splitSyncRows } from "../src/domain/planner-eval-tags";
import { namesEqualExact } from "../src/server/planner-eval/exact-name";
import { planPlannerEvalGenerate } from "../src/server/planner-eval/generate";
import {
  matchPlannerEvalResponses,
  missingRemoteResponseIds,
  releaseDeletedPlannerResponses,
  shouldAbortEmptyRead,
} from "../src/server/planner-eval/match";
import { activeProgressTasks, progressSummary } from "../src/server/planner-eval/progress";
import { computePlannerEvalScores } from "../src/server/planner-eval/score";
import type {
  PlannerEvalIncomingResponse,
  PlannerEvalMatchOutcome,
  PlannerEvalScores,
  PlannerEvalTask,
} from "../src/server/planner-eval/types";
import { exceptionCodeLabel } from "../src/web/planner-eval-status";

const MONTH = "2026-11";

function scores(service: number, plan: number, execute: number, overall: number): PlannerEvalScores {
  return { service, plan, execute, overall };
}

function task(partial: Partial<PlannerEvalTask> & Pick<PlannerEvalTask, "taskId" | "studentId" | "studentName" | "plannerUserId" | "plannerName">): PlannerEvalTask {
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

function response(
  partial: Partial<PlannerEvalIncomingResponse> &
    Pick<PlannerEvalIncomingResponse, "responseRecordId" | "formSide" | "plannerNameRaw" | "studentNameRaw">,
): PlannerEvalIncomingResponse {
  return {
    evalMonth: MONTH,
    scores: scores(5, 5, 5, 5),
    comment: "",
    submittedAt: "2026-11-01T00:00:00.000Z",
    ...partial,
  };
}

/** scenarios.md 演示数据：T01–T08 + R01–R06 */
const demoTasks: PlannerEvalTask[] = [
  task({ taskId: "T01", studentId: "s-chen", studentName: "陈一诺", plannerUserId: "planner_zhou", plannerName: "周宁" }),
  task({ taskId: "T02", studentId: "s-zhang", studentName: "张浩然", plannerUserId: "planner_zhou", plannerName: "周宁" }),
  task({ taskId: "T03", studentId: "s-shen", studentName: "沈嘉懿", plannerUserId: "planner_zhou", plannerName: "周宁" }),
  task({ taskId: "T04", studentId: "s-mu", studentName: "沐子期", plannerUserId: "planner_zhou", plannerName: "周宁" }),
  task({ taskId: "T05", studentId: "s-zhou", studentName: "周雨桐", plannerUserId: "planner_lin", plannerName: "林晓" }),
  task({ taskId: "T06", studentId: "s-zhao", studentName: "赵明远", plannerUserId: "planner_he", plannerName: "何敏" }),
  task({ taskId: "T07", studentId: "s-song", studentName: "宋启年", plannerUserId: "planner_he", plannerName: "何敏" }),
  task({ taskId: "T08", studentId: "s-yang", studentName: "杨呈悦 Joy", plannerUserId: "admin_planner_xu", plannerName: "徐翰超", plannerRoleSnapshot: "admin" }),
];

const demoMatched: PlannerEvalMatchOutcome[] = [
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
    submittedAt: "2026-11-04T01:00:00.000Z",
  },
];

describe("planner-eval form url", () => {
  it("builds parent prefill+hide link for 陈一诺/周宁/2026-11", () => {
    const url = buildPlannerEvalFormUrl({
      baseUrl: "https://ccntnl19k0y3.feishu.cn/share/base/form/shrcnwPKQqbK2I8ZzdoqgBTlo9d",
      plannerName: "周宁",
      studentName: "陈一诺",
      evalMonth: MONTH,
      side: "parent",
    });
    const parsed = new URL(url);
    assert.equal(parsed.searchParams.get("prefill_规划老师"), "周宁");
    assert.equal(parsed.searchParams.get("prefill_学生姓名"), "陈一诺");
    assert.equal(parsed.searchParams.get("prefill_评价月份"), MONTH);
    assert.equal(parsed.searchParams.get("prefill_表单身份"), "家长");
    assert.equal(parsed.searchParams.get("hide_评价月份"), "1");
    assert.equal(parsed.searchParams.get("hide_表单身份"), "1");
  });
});

describe("planner-eval tags", () => {
  it("maps demo comments to primary tags", () => {
    assert.equal(defaultTagFromComment("回复很快，谢谢"), "表扬");
    assert.equal(defaultTagFromComment("希望任务提醒再主动些"), "改进建议");
    assert.equal(defaultTagFromComment("方案我能听懂"), "计划相关");
    assert.equal(defaultTagFromComment(""), "其他");
    // B05：库内 tag_primary 优先，不覆盖成词表现算
    assert.equal(resolvePlannerEvalTag("表扬", "test_无关键词"), "表扬");
    assert.equal(resolvePlannerEvalTag(null, "希望再快些"), "改进建议");
    assert.equal(resolvePlannerEvalTag("", "方案清楚"), "计划相关");
    // 再次同步不写库里已有答卷的主标签（教务改过的、或同步途中刚改的都不会被盖掉），新答卷给默认标签
    const { existing, fresh } = splitSyncRows(
      [{ response_record_id: "old", comment: "谢谢" }, { response_record_id: "new", comment: "希望快点" }],
      new Set(["old"]),
    );
    assert.deepEqual(existing, [{ response_record_id: "old", comment: "谢谢" }]);
    assert.equal("tag_primary" in existing[0], false);
    assert.deepEqual(fresh, [{ response_record_id: "new", comment: "希望快点", tag_primary: "改进建议" }]);
  });
});

describe("planner-eval exact name (M2)", () => {
  it("keeps internal spaces so 周 宁 ≠ 周宁", () => {
    assert.equal(namesEqualExact("周宁", " 周宁 "), true);
    assert.equal(namesEqualExact("周 宁", "周宁"), false);
    assert.equal(namesEqualExact("杨呈悦 Joy", "杨呈悦"), false);
  });
});

describe("planner-eval match S43–S46 S51", () => {
  it("S43: truncated 杨呈悦 does not auto-match T08", () => {
    const outcomes = matchPlannerEvalResponses({
      tasks: demoTasks,
      responses: [
        response({
          responseRecordId: "bad-yang",
          formSide: "parent",
          plannerNameRaw: "徐翰超",
          studentNameRaw: "杨呈悦",
          scores: scores(5, 5, 5, 5),
        }),
      ],
    });
    assert.equal(outcomes[0]?.syncStatus, "exception");
    assert.equal(outcomes[0]?.exceptionCode, "name_mismatch");
    assert.equal(outcomes[0]?.taskId, null);
  });

  it("S44: manual binding attaches truncated name to T08", () => {
    const outcomes = matchPlannerEvalResponses({
      tasks: demoTasks,
      responses: [
        response({
          responseRecordId: "bad-yang",
          formSide: "parent",
          plannerNameRaw: "徐翰超",
          studentNameRaw: "杨呈悦",
        }),
      ],
      bindings: [{ responseRecordId: "bad-yang", taskId: "T08", formSide: "parent" }],
    });
    assert.equal(outcomes[0]?.syncStatus, "matched");
    assert.equal(outcomes[0]?.taskId, "T08");
    assert.equal(outcomes[0]?.boundBy, "manual");
  });

  it("S45: 周 宁 stays unmatched", () => {
    const outcomes = matchPlannerEvalResponses({
      tasks: demoTasks,
      responses: [
        response({
          responseRecordId: "space-zhou",
          formSide: "parent",
          plannerNameRaw: "周 宁",
          studentNameRaw: "陈一诺",
        }),
      ],
    });
    assert.equal(outcomes[0]?.syncStatus, "exception");
    assert.equal(outcomes[0]?.exceptionCode, "name_mismatch");
  });

  it("S46: 林晓 matches; 林 晓 does not silently join", () => {
    const outcomes = matchPlannerEvalResponses({
      tasks: demoTasks,
      responses: [
        response({
          responseRecordId: "ok-lin",
          formSide: "parent",
          plannerNameRaw: "林晓",
          studentNameRaw: "周雨桐",
          submittedAt: "2026-11-05T00:00:00.000Z",
        }),
        response({
          responseRecordId: "bad-lin",
          formSide: "student",
          plannerNameRaw: "林 晓",
          studentNameRaw: "周雨桐",
          submittedAt: "2026-11-05T01:00:00.000Z",
        }),
      ],
    });
    const byId = Object.fromEntries(outcomes.map((o) => [o.responseRecordId, o]));
    assert.equal(byId["ok-lin"]?.syncStatus, "matched");
    assert.equal(byId["ok-lin"]?.taskId, "T05");
    assert.equal(byId["bad-lin"]?.syncStatus, "exception");
    assert.notEqual(byId["bad-lin"]?.taskId, "T05");
  });

  it("S51 acceptance: last submission wins; earlier marked duplicate", () => {
    const outcomes = matchPlannerEvalResponses({
      tasks: demoTasks,
      responses: [
        response({
          responseRecordId: "R01",
          formSide: "parent",
          plannerNameRaw: "周宁",
          studentNameRaw: "陈一诺",
          scores: scores(5, 5, 4, 5),
          submittedAt: "2026-11-02T00:00:00.000Z",
        }),
        response({
          responseRecordId: "R01b",
          formSide: "parent",
          plannerNameRaw: "周宁",
          studentNameRaw: "陈一诺",
          scores: scores(1, 1, 1, 1),
          submittedAt: "2026-11-06T00:00:00.000Z",
        }),
      ],
    });
    const byId = Object.fromEntries(outcomes.map((o) => [o.responseRecordId, o]));
    assert.equal(byId.R01?.syncStatus, "duplicate");
    assert.equal(byId.R01b?.syncStatus, "matched");
    assert.deepEqual(byId.R01b?.scores, scores(1, 1, 1, 1));
  });
});

describe("planner-eval empty read S33/S67", () => {
  it("aborts when remote 0 and local matched > 0", () => {
    assert.equal(shouldAbortEmptyRead({ remoteRecordCount: 0, existingMatchedCount: 3 }), true);
    assert.equal(shouldAbortEmptyRead({ remoteRecordCount: 0, existingMatchedCount: 0 }), false);
    assert.equal(shouldAbortEmptyRead({ remoteRecordCount: 2, existingMatchedCount: 3 }), false);
  });
});

describe("planner-eval delete release S11 / B06", () => {
  it("clears completed parent slot to sent when Feishu record gone", () => {
    const deleted = missingRemoteResponseIds({
      storedIds: ["rec-tiffany-parent", "rec-keep"],
      remoteIds: new Set(["rec-keep"]),
      remoteRecordCount: 1,
    });
    assert.deepEqual(deleted, ["rec-tiffany-parent"]);

    const { changed, tasks } = releaseDeletedPlannerResponses(
      [
        task({
          taskId: "T-tiffany",
          studentId: "s-tif",
          studentName: "Tiffany",
          plannerUserId: "u-xu",
          plannerName: "徐翰超",
          parentStatus: "completed",
          studentStatus: "completed",
          parentResponseId: "rec-tiffany-parent",
          studentResponseId: "rec-tiffany-student",
          parentSentAt: "2026-11-01T00:00:00.000Z",
        }),
      ],
      new Set(deleted),
    );
    assert.equal(changed.length, 1);
    assert.equal(tasks[0]?.parentResponseId, null);
    assert.equal(tasks[0]?.parentStatus, "sent");
    assert.equal(tasks[0]?.studentResponseId, "rec-tiffany-student");
    assert.equal(tasks[0]?.studentStatus, "completed");
  });

  it("does not treat empty Feishu read as mass delete", () => {
    assert.deepEqual(
      missingRemoteResponseIds({
        storedIds: ["a", "b"],
        remoteIds: new Set(),
        remoteRecordCount: 0,
      }),
      [],
    );
  });
});

describe("planner-eval generate S47–S50", () => {
  it("S47/S48: freeze old planner task and insert new empty task", () => {
    const plan = planPlannerEvalGenerate({
      evalMonth: MONTH,
      existingTasks: [demoTasks.find((t) => t.taskId === "T04")!],
      students: [
        {
          id: "s-mu",
          name: "沐子期",
          plannerId: "planner_chen",
          plannerName: "陈放",
          plannerRole: "planner",
          plannerActive: true,
        },
      ],
    });
    assert.deepEqual(plan.freezeTaskIds, ["T04"]);
    assert.equal(plan.insert.length, 1);
    assert.equal(plan.insert[0]?.plannerUserId, "planner_chen");
    assert.equal(plan.insert[0]?.studentName, "沐子期");
  });

  it("S49 acceptance: existing pairs skipped; only new student appended", () => {
    const plan = planPlannerEvalGenerate({
      evalMonth: MONTH,
      existingTasks: demoTasks,
      students: [
        ...demoTasks.map((t) => ({
          id: t.studentId,
          name: t.studentName,
          plannerId: t.plannerUserId,
          plannerName: t.plannerName,
          plannerRole: t.plannerRoleSnapshot,
          plannerActive: true,
        })),
        {
          id: "s-new",
          name: "新学生",
          plannerId: "planner_zhou",
          plannerName: "周宁",
          plannerRole: "planner",
          plannerActive: true,
        },
      ],
    });
    assert.equal(plan.skippedExisting, 8);
    assert.equal(plan.insert.length, 1);
    assert.equal(plan.insert[0]?.studentName, "新学生");
  });

  it("S50: October generate does not rewrite November tasks", () => {
    const plan = planPlannerEvalGenerate({
      evalMonth: "2026-10",
      existingTasks: demoTasks,
      students: [
        {
          id: "s-mu",
          name: "沐子期",
          plannerId: "planner_chen",
          plannerName: "陈放",
          plannerRole: "planner",
          plannerActive: true,
        },
      ],
    });
    assert.equal(plan.freezeTaskIds.length, 0);
    assert.equal(plan.insert[0]?.evalMonth, "2026-10");
    assert.equal(plan.insert[0]?.plannerName, "陈放");
  });
});

describe("planner-eval score demo data to 0.001", () => {
  it("computes 周宁 / 林晓 / 何敏 per scenarios seed (S55)", () => {
    const { teachers } = computePlannerEvalScores({ tasks: demoTasks, matchedOutcomes: demoMatched });
    const byName = Object.fromEntries(teachers.map((t) => [t.plannerName, t]));

    // 陈一诺 (4.5,5,4,5)；张浩然 (4,4,3,4)；沈嘉懿 (5,4,5,5)
    // 维均：service=4.5 plan=13/3 execute=4 overall=14/3；总分=4.375
    const zhou = byName["周宁"]!;
    assert.equal(zhou.n, 3);
    assert.equal(zhou.sampleSparse, false);
    assert.equal(zhou.noScore, false);
    assert.ok(Math.abs((zhou.scores.service ?? 0) - 4.5) < 0.001);
    assert.ok(Math.abs((zhou.scores.plan ?? 0) - 13 / 3) < 0.001);
    assert.ok(Math.abs((zhou.scores.execute ?? 0) - 4) < 0.001);
    assert.ok(Math.abs((zhou.scores.overall ?? 0) - 14 / 3) < 0.001);
    assert.ok(Math.abs((zhou.scores.total ?? 0) - 4.375) < 0.001);

    const lin = byName["林晓"]!;
    assert.equal(lin.n, 1);
    assert.equal(lin.sampleSparse, true);
    assert.ok(Math.abs((lin.scores.plan ?? 0) - 4.5) < 0.001);
    assert.ok(Math.abs((lin.scores.total ?? 0) - 4.875) < 0.001);

    const he = byName["何敏"]!;
    assert.equal(he.noScore, true);
    assert.equal(he.rank, null);
    assert.equal(he.scores.total, null);

    assert.equal(zhou.rank, 2);
    assert.equal(lin.rank, 1);
  });

  it("S20: equal total → overall → service → n → name", () => {
    const tasks = [
      task({ taskId: "A1", studentId: "s1", studentName: "甲", plannerUserId: "p_a", plannerName: "老师甲" }),
      task({ taskId: "B1", studentId: "s2", studentName: "乙", plannerUserId: "p_b", plannerName: "老师乙" }),
    ];
    // 总分同为 4：甲总体更高 → 甲排前
    const sameTotalOverallWins = computePlannerEvalScores({
      tasks,
      matchedOutcomes: [
        {
          responseRecordId: "a",
          formSide: "parent",
          evalMonth: MONTH,
          taskId: "A1",
          syncStatus: "matched",
          exceptionCode: null,
          plannerNameRaw: "老师甲",
          studentNameRaw: "甲",
          scores: scores(3, 4, 4, 5),
          comment: "",
          submittedAt: "2026-11-01T00:00:00.000Z",
        },
        {
          responseRecordId: "b",
          formSide: "parent",
          evalMonth: MONTH,
          taskId: "B1",
          syncStatus: "matched",
          exceptionCode: null,
          plannerNameRaw: "老师乙",
          studentNameRaw: "乙",
          scores: scores(4, 4, 4, 4),
          comment: "",
          submittedAt: "2026-11-01T00:00:00.000Z",
        },
      ],
    }).teachers;
    assert.equal(sameTotalOverallWins[0]?.plannerName, "老师甲");
    assert.equal(sameTotalOverallWins[1]?.plannerName, "老师乙");

    // 总分、总体同：服务更高者在前
    const sameOverallServiceWins = computePlannerEvalScores({
      tasks,
      matchedOutcomes: [
        {
          responseRecordId: "a2",
          formSide: "parent",
          evalMonth: MONTH,
          taskId: "A1",
          syncStatus: "matched",
          exceptionCode: null,
          plannerNameRaw: "老师甲",
          studentNameRaw: "甲",
          scores: scores(5, 4, 3, 4),
          comment: "",
          submittedAt: "2026-11-01T00:00:00.000Z",
        },
        {
          responseRecordId: "b2",
          formSide: "parent",
          evalMonth: MONTH,
          taskId: "B1",
          syncStatus: "matched",
          exceptionCode: null,
          plannerNameRaw: "老师乙",
          studentNameRaw: "乙",
          scores: scores(3, 4, 5, 4),
          comment: "",
          submittedAt: "2026-11-01T00:00:00.000Z",
        },
      ],
    }).teachers;
    assert.equal(sameOverallServiceWins[0]?.plannerName, "老师甲");

    // 总分/总体/服务同：已评对数多者在前
    const tasksN = [
      ...tasks,
      task({ taskId: "A2", studentId: "s3", studentName: "丙", plannerUserId: "p_a", plannerName: "老师甲" }),
    ];
    const moreNWins = computePlannerEvalScores({
      tasks: tasksN,
      matchedOutcomes: [
        {
          responseRecordId: "a3",
          formSide: "parent",
          evalMonth: MONTH,
          taskId: "A1",
          syncStatus: "matched",
          exceptionCode: null,
          plannerNameRaw: "老师甲",
          studentNameRaw: "甲",
          scores: scores(4, 4, 4, 4),
          comment: "",
          submittedAt: "2026-11-01T00:00:00.000Z",
        },
        {
          responseRecordId: "a4",
          formSide: "parent",
          evalMonth: MONTH,
          taskId: "A2",
          syncStatus: "matched",
          exceptionCode: null,
          plannerNameRaw: "老师甲",
          studentNameRaw: "丙",
          scores: scores(4, 4, 4, 4),
          comment: "",
          submittedAt: "2026-11-01T00:00:00.000Z",
        },
        {
          responseRecordId: "b3",
          formSide: "parent",
          evalMonth: MONTH,
          taskId: "B1",
          syncStatus: "matched",
          exceptionCode: null,
          plannerNameRaw: "老师乙",
          studentNameRaw: "乙",
          scores: scores(4, 4, 4, 4),
          comment: "",
          submittedAt: "2026-11-01T00:00:00.000Z",
        },
      ],
    }).teachers;
    assert.equal(moreNWins[0]?.plannerName, "老师甲");
    assert.equal(moreNWins[0]?.n, 2);
  });

  it("S51 acceptance: score uses last parent submission only", () => {
    const outcomes = matchPlannerEvalResponses({
      tasks: demoTasks,
      responses: [
        response({
          responseRecordId: "R01",
          formSide: "parent",
          plannerNameRaw: "周宁",
          studentNameRaw: "陈一诺",
          scores: scores(5, 5, 4, 5),
          submittedAt: "2026-11-02T00:00:00.000Z",
        }),
        response({
          responseRecordId: "R01b",
          formSide: "parent",
          plannerNameRaw: "周宁",
          studentNameRaw: "陈一诺",
          scores: scores(1, 1, 1, 1),
          submittedAt: "2026-11-06T00:00:00.000Z",
        }),
        response({
          responseRecordId: "R02",
          formSide: "student",
          plannerNameRaw: "周宁",
          studentNameRaw: "陈一诺",
          scores: scores(4, 5, 4, 5),
          submittedAt: "2026-11-02T01:00:00.000Z",
        }),
      ],
    });
    const { detail } = computePlannerEvalScores({
      tasks: [demoTasks[0]!],
      matchedOutcomes: outcomes.filter((o) => o.syncStatus === "matched"),
    });
    const chen = detail.find((d) => (d as { studentName: string }).studentName === "陈一诺") as {
      dims: { service: number; plan: number; execute: number; overall: number };
    };
    // 家长末次全 1 + 学生 (4,5,4,5) → (2.5, 3, 2.5, 3)
    assert.ok(Math.abs(chen.dims.service - 2.5) < 0.001);
    assert.ok(Math.abs(chen.dims.plan - 3) < 0.001);
    assert.ok(Math.abs(chen.dims.execute - 2.5) < 0.001);
    assert.ok(Math.abs(chen.dims.overall - 3) < 0.001);
  });
});

describe("planner-eval progress D1 / S47–S48 应评", () => {
  it("应评只计 frozen=false；冻结未填不进主表", () => {
    const tasks = [
      task({
        taskId: "T04",
        studentId: "s-mu",
        studentName: "沐子期",
        plannerUserId: "planner_zhou",
        plannerName: "周宁",
        frozen: true,
        parentStatus: "unsent",
        studentStatus: "unsent",
      }),
      task({
        taskId: "T04b",
        studentId: "s-mu",
        studentName: "沐子期",
        plannerUserId: "planner_chen",
        plannerName: "陈放",
        frozen: false,
        parentStatus: "unsent",
        studentStatus: "unsent",
      }),
      task({
        taskId: "T01",
        studentId: "s-chen",
        studentName: "陈一诺",
        plannerUserId: "planner_zhou",
        plannerName: "周宁",
        parentStatus: "completed",
        studentStatus: "completed",
      }),
    ];
    assert.equal(progressSummary(tasks).eligiblePairs, 2);
    assert.deepEqual(
      activeProgressTasks(tasks).map((t) => t.taskId).sort(),
      ["T01", "T04b"],
    );
  });

  it("冻结已填仍进该快照老师计分，但不计入应评", () => {
    const frozenFilled = task({
      taskId: "T04",
      studentId: "s-mu",
      studentName: "沐子期",
      plannerUserId: "planner_zhou",
      plannerName: "周宁",
      frozen: true,
      parentStatus: "completed",
      studentStatus: "unsent",
    });
    const fresh = task({
      taskId: "T04b",
      studentId: "s-mu",
      studentName: "沐子期",
      plannerUserId: "planner_chen",
      plannerName: "陈放",
      frozen: false,
    });
    assert.equal(progressSummary([frozenFilled, fresh]).eligiblePairs, 1);

    const { teachers } = computePlannerEvalScores({
      tasks: [frozenFilled, fresh],
      matchedOutcomes: [
        {
          responseRecordId: "rf",
          formSide: "parent",
          evalMonth: MONTH,
          taskId: "T04",
          syncStatus: "matched",
          exceptionCode: null,
          plannerNameRaw: "周宁",
          studentNameRaw: "沐子期",
          scores: scores(5, 5, 5, 5),
          comment: "",
          submittedAt: "2026-11-01T00:00:00.000Z",
        },
      ],
    });
    const zhou = teachers.find((t) => t.plannerName === "周宁")!;
    assert.equal(zhou.noScore, false);
    assert.equal(zhou.n, 1);
    const chen = teachers.find((t) => t.plannerName === "陈放")!;
    assert.equal(chen.noScore, true);
  });
});

describe("planner-eval exception labels B02", () => {
  it("maps name_mismatch to 姓名对不上", () => {
    assert.equal(exceptionCodeLabel("name_mismatch"), "姓名对不上");
    assert.equal(exceptionCodeLabel("no_matching_task"), "找不到对应任务");
  });
});
