import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { StoredFeedbackTask } from "../src/server/tasks/types";
import { countLiveLessons, liveLessonCounts } from "../src/server/sync/live-lessons";
import { missingStudentsForTeacher, studentCourseTrend } from "../src/web/missing-feedback";
import type { DetailRow } from "../src/web/report-types";

function task(partial: Partial<StoredFeedbackTask> & Pick<StoredFeedbackTask, "studentName">): StoredFeedbackTask {
  const teacher = partial.teacherCanonicalName ?? "应雁心";
  return {
    taskId: partial.taskId ?? `${teacher}-${partial.studentName}`,
    courseMonth: partial.courseMonth ?? "2026-10",
    collectionMonth: partial.collectionMonth ?? "2026-11",
    studentRecordId: partial.studentRecordId ?? "rec",
    studentName: partial.studentName,
    teacherSourceName: teacher,
    teacherCanonicalName: teacher,
    courseNames: partial.courseNames ?? ["IG数学"],
    scheduleRecordIds: [],
    lessons: partial.lessons ?? [{ 课程时长: "2" }],
    status: partial.status ?? "sent",
    publicToken: "t",
    studentResponseId: partial.studentResponseId,
    parentResponseId: partial.parentResponseId,
    responseRecordIds: [],
    validationIssues: [],
    createdAt: "",
    updatedAt: "",
  };
}

function detail(student: string, matched = true): DetailRow {
  return {
    teacher: "应雁心",
    student,
    identity: "student",
    sourceIdentities: "student",
    submittedAt: "2026-11-01",
    matched,
    weight: 1,
    scores: {},
    texts: {},
  };
}

describe("missingStudentsForTeacher", () => {
  it("lists schedule students without matched feedback, heaviest hours first", () => {
    const missing = missingStudentsForTeacher({
      teacher: "应雁心",
      tasks: [
        task({ studentName: "顾子言 Tina", lessons: [{ 课程时长: "2" }] }),
        task({ studentName: "张以宁", lessons: [{ 课程时长: "6" }] }),
        task({ studentName: "李雨桐", lessons: [{ 课程时长: "4" }], studentResponseId: "r1" }),
        task({ studentName: "旁听生", teacherCanonicalName: "其他老师" }),
      ],
      detail: [detail("李雨桐"), detail("路人", false)],
    });
    assert.deepEqual(
      missing.map((row) => [row.student, row.hours]),
      [
        ["张以宁", 6],
        ["顾子言 Tina", 2],
      ],
    );
  });

  it("skips permanently excluded students and marks declined", () => {
    const missing = missingStudentsForTeacher({
      teacher: "应雁心",
      tasks: [
        task({ studentName: "内部试听", lessons: [{ 课程时长: "2" }] }),
        task({ studentName: "拒绝的", status: "declined", lessons: [{ 课程时长: "1" }] }),
      ],
      detail: [],
      excludedStudents: ["内部试听"],
    });
    assert.deepEqual(
      missing.map((row) => [row.student, row.declined]),
      [["拒绝的", true]],
    );
  });
});

describe("studentCourseTrend", () => {
  it("按同一学生和老师统计当月与次月课程数，未同步不当成 0", () => {
    const current = task({ studentName: "顾子言 Tina", lessons: [{ 课程时长: "2" }, { 课程时长: "2" }, { 课程时长: "2" }] });
    const next = task({ studentName: "顾子言Tina", lessons: [{ 课程时长: "2" }], courseMonth: "2026-11", collectionMonth: "2026-12" });
    assert.deepEqual(
      studentCourseTrend({
        courseMonth: "2026-10",
        teacher: "应雁心",
        student: "顾子言 Tina",
        currentTasks: [current, task({ studentName: "其他学生" })],
        nextTasks: [next, task({ studentName: "顾子言 Tina", teacherCanonicalName: "其他老师" })],
      }),
      { currentMonth: "2026-10", currentLessons: 3, nextMonth: "2026-11", nextLessons: 1 },
    );
    assert.equal(
      studentCourseTrend({ courseMonth: "2026-10", teacher: "应雁心", student: "顾子言 Tina", currentTasks: [current], nextTasks: null }).nextLessons,
      null,
    );
  });

  it("有实时课表就按学生记录 ID 用实时数，不管名单快照", () => {
    const current = task({ studentName: "牛牛", studentRecordId: "recNiu", teacherCanonicalName: "李品轩", lessons: Array(9).fill({}) });
    const trend = studentCourseTrend({
      courseMonth: "2026-11",
      teacher: "李品轩",
      student: "牛牛",
      currentTasks: [current],
      nextTasks: [],
      live: { "2026-11": { recNiu: 9 }, "2026-12": { recNiu: 5 } },
      snapshotAt: "12-03 21:14",
    });
    assert.deepEqual(trend, { currentMonth: "2026-11", currentLessons: 9, nextMonth: "2026-12", nextLessons: 5 });
  });

  it("查询中、查询失败退回快照：标查询中或快照时间", () => {
    const current = task({ studentName: "牛牛", studentRecordId: "recNiu", teacherCanonicalName: "李品轩" });
    const base = { courseMonth: "2026-11", teacher: "李品轩", student: "牛牛", currentTasks: [current], nextTasks: [], snapshotAt: "12-03 21:14" };
    assert.equal(studentCourseTrend({ ...base, loading: true }).loading, true);
    assert.deepEqual(studentCourseTrend(base), { currentMonth: "2026-11", currentLessons: 1, nextMonth: "2026-12", nextLessons: 0, asOf: "12-03 21:14" });
  });
});

describe("countLiveLessons", () => {
  const lesson = (recordId: string, startsAt: string, extra: Partial<{ courseNames: string[]; cancellationTags: string[]; teacherNames: string[] }> = {}) => ({
    recordId,
    startsAt,
    studentRecordIds: ["recNiu"],
    teacherNames: extra.teacherNames ?? ["李品轩"],
    courseNames: extra.courseNames ?? ["Alevel物理"],
    teachingTypes: ["1v1"],
    cancellationTags: extra.cancellationTags ?? [],
  });

  it("按上海时区分当月、次月，取消的、例会和别的老师不算", async () => {
    const counts = await countLiveLessons(
      [
        lesson("a", "2026-11-26T05:00:00.000Z"),
        lesson("b", "2026-11-30T17:00:00.000Z"), // 上海 12-01 01:00，算 12 月
        lesson("c", "2026-12-10T07:15:00.000Z"),
        lesson("d", "2026-12-14T05:00:00.000Z", { cancellationTags: ["学生请假"] }),
        lesson("e", "2026-12-15T05:00:00.000Z", { courseNames: ["例会"] }),
        lesson("f", "2026-12-16T05:00:00.000Z", { teacherNames: ["牛老师"] }),
        lesson("g", "2027-01-02T05:00:00.000Z"),
      ],
      "李品轩",
      "2026-11",
    );
    assert.deepEqual(counts, { "2026-11": { recNiu: 1 }, "2026-12": { recNiu: 2 } });
  });

  it("合课算两位老师各自的课；名单只有一位老师的课不算给另一位", async () => {
    const records = [
      lesson("a", "2026-11-26T05:00:00.000Z", { teacherNames: ["牛老师", "李品轩"] }),
      lesson("b", "2026-11-27T05:00:00.000Z", { teacherNames: ["牛老师"] }),
      lesson("c", "2026-11-28T05:00:00.000Z", { teacherNames: [] }),
    ];
    assert.deepEqual(await countLiveLessons(records, "李品轩", "2026-11"), { "2026-11": { recNiu: 1 }, "2026-12": {} });
    assert.deepEqual(await countLiveLessons(records, "牛老师", "2026-11"), { "2026-11": { recNiu: 2 }, "2026-12": {} });
  });

  it("查实时课表用 contains（多选上 is 是完全等于，会漏合课），查回来的再按老师确认", async () => {
    const filters: unknown[] = [];
    const record = (record_id: string, 老师: unknown) => ({ record_id, fields: { 老师, 学生: [{ record_ids: ["recNiu"] }], 上课时间: Date.parse("2026-11-26T05:00:00.000Z"), 课程类型: "Alevel物理", 授课类型: "1v1" } });
    const client = {
      listAllFields: async () => [{ field_name: "老师", property: { options: [{ name: "李品轩" }, { name: "牛老师" }] } }],
      searchRecords: async (input: { filter: unknown }) => {
        filters.push(input.filter);
        return [record("joint", ["牛老师", "李品轩"]), record("legacy", "李品轩"), record("other", ["牛老师"])];
      },
    };
    const counts = await liveLessonCounts({ client: client as never, config: { scheduleAppToken: "s", scheduleTableId: "t" } as never, teacher: "李品轩", courseMonth: "2026-11" });
    assert.deepEqual(counts["2026-11"], { recNiu: 2 });
    assert.deepEqual((filters[0] as { conditions: unknown[] }).conditions[0], { field_name: "老师", operator: "contains", value: ["李品轩"] });
  });
});
