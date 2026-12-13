import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { applyFrozenLessons, buildFeedbackCsv, buildScheduleCsv, keepCourseLessons, parseCsv, splitTeacherCell, toCsv, formatShanghai, SCHEDULE_CSV_HEADERS } from "../src/server/export/csv";
import type { FeishuRecord } from "../src/server/feishu/types";

/**
 * 老师反馈系统（apps/teacher-feedback/scripts/monthly_teacher_feedback.py）用
 * `datetime.strptime` 解析裸的本地时间，再用 `%Y-%m` 比对月份。
 * 带时区后缀或 UTC 时间会让整月数据被判成"不在报表月份"，所以这里锁死格式。
 */
describe("teacher-feedback CSV compatibility", () => {
  it("writes Shanghai wall-clock time in a format the report parser accepts", () => {
    // 2026-09-01 00:30 +08:00 在 UTC 里还是 8 月 31 日，必须导出成 9 月。
    assert.equal(formatShanghai("2026-08-31T16:30:00.000Z"), "2026-09-01 00:30:00");
    assert.equal(formatShanghai(1_788_191_400), "2026-08-31 23:50:00");
    assert.equal(formatShanghai(""), "");
    assert.equal(formatShanghai("not-a-date"), "");
  });

  it("exports the schedule columns the report requires and resolves linked students", () => {
    const records: FeishuRecord[] = [
      {
        record_id: "lesson-1",
        fields: {
          上课时间: Date.parse("2026-08-12T02:00:00.000Z"),
          老师: "应雁心",
          // 飞书 records 接口的真实形状
          学生: [{ record_ids: ["student-1"], table_id: "tbl", text: "姚凯榕-", type: "text" }],
          课程时长: 1.5,
          课程类型: "IG数学",
          授课类型: "1v1",
          临时取消: "",
        },
      },
      {
        record_id: "other-month",
        fields: { 上课时间: Date.parse("2026-07-12T02:00:00.000Z"), 老师: "应雁心", 学生: [{ id: "student-1" }] },
      },
    ];

    const csv = buildScheduleCsv({
      records,
      courseMonth: "2026-08",
      studentNamesByRecordId: new Map([["student-1", "姚凯榕"]]),
    });
    const lines = csv.replace(/^﻿/, "").trim().split("\r\n");

    assert.equal(lines[0], "上课时间,老师,学生,课程时长,课程类型,授课类型,临时取消,记录ID");
    assert.equal(lines[1], "2026-08-12 10:00:00,应雁心,姚凯榕,1.5,IG数学,1v1,,lesson-1");
    // 只导出课程月份内的记录。
    assert.equal(lines.length, 2);
  });

  it("exports feedback rows untouched so the report's dimension columns still match", () => {
    const records: FeishuRecord[] = [
      {
        record_id: "rec-1",
        fields: {
          提交时间: Date.parse("2026-09-03T02:00:00.000Z"),
          身份: "学生",
          老师姓名: "应雁心",
          学生姓名: "姚凯榕",
          "【学生】学习提升效果": "非常满意",
          任务ID: "ft_202608_aaa",
        },
      },
      { record_id: "rec-old", fields: { 提交时间: Date.parse("2026-08-03T02:00:00.000Z"), 身份: "家长" } },
    ];

    const csv = buildFeedbackCsv({ records, collectionMonth: "2026-09" });
    const lines = csv.replace(/^﻿/, "").trim().split("\r\n");

    for (const column of ["提交时间", "身份", "老师姓名", "学生姓名", "【学生】学习提升效果"]) {
      assert.ok(lines[0].includes(column), `缺少列 ${column}`);
    }
    assert.equal(lines.length, 2);
    assert.ok(lines[1].startsWith("2026-09-03 10:00:00,"));
  });

  it("puts feedback into the round of its prefilled month, not its submit month", () => {
    const at = Date.parse("2026-10-20T02:00:00.000Z");
    const records: FeishuRecord[] = [
      { record_id: "rec-oct", fields: { 提交时间: at, 老师姓名: "应雁心", 学生姓名: "姚凯榕", 反馈课程月份: "2026-10" } },
      { record_id: "rec-sept", fields: { 提交时间: at, 老师姓名: "应雁心", 学生姓名: "姚凯榕" } },
    ];
    const rows = (collectionMonth: string) => parseCsv(buildFeedbackCsv({ records, collectionMonth })).length - 1;
    assert.equal(rows("2026-11"), 1);
    assert.equal(rows("2026-10"), 1);
  });

  it("escapes separators so a course name with a comma cannot shift columns", () => {
    const csv = buildScheduleCsv({
      records: [
        {
          record_id: "lesson-1",
          fields: {
            上课时间: Date.parse("2026-08-12T02:00:00.000Z"),
            老师: "应雁心",
            学生: [{ id: "student-1" }],
            课程类型: 'Alevel数学 P3,S1 "强化"',
          },
        },
      ],
      courseMonth: "2026-08",
      studentNamesByRecordId: new Map([["student-1", "姚凯榕"]]),
    });
    assert.ok(csv.includes('"Alevel数学 P3,S1 ""强化"""'));
  });
});

describe("frozen lessons for scoring", () => {
  it("replaces an answered pair's lessons with the ones it was answered against", () => {
    const row = (记录ID: string, 学生: string, 课程时长: string) => ({ 上课时间: "2026-10-20 10:00:00", 老师: "应雁心", 学生, 课程时长, 课程类型: "IG数学", 授课类型: "1v1", 临时取消: "", 记录ID });
    const live = toCsv(SCHEDULE_CSV_HEADERS, [
      row("lesson-1", "姚凯榕", "1"), // 评价后时长从 2 改成了 1
      row("lesson-new", "姚凯榕", "2"), // 评价后新加的课
      row("lesson-other", "Mia", "3"), // 别的学生，不动
    ]);
    const csv = applyFrozenLessons(live, [{ studentName: "姚凯榕", teacherName: "应雁心", lessons: [row("lesson-1", "姚凯榕", "2")] }]);
    const [header, ...rest] = parseCsv(csv);
    const hours = Object.fromEntries(rest.map((cells) => [cells[header.indexOf("记录ID")], cells[header.indexOf("课程时长")]]));
    assert.deepEqual(hours, { "lesson-other": "3", "lesson-1": "2" });
  });
});

describe("课表「老师」多选：导出和定稿", () => {
  const row = (记录ID: string, 老师: string, 课程时长: string, 学生 = "姚凯榕") => ({ 上课时间: "2026-10-20 10:00:00", 老师, 学生, 课程时长, 课程类型: "IG数学", 授课类型: "1v1", 临时取消: "", 记录ID });
  const rows = (csv: string) => {
    const [header, ...rest] = parseCsv(csv);
    return rest.map((cells) => [cells[header.indexOf("记录ID")], cells[header.indexOf("老师")], cells[header.indexOf("课程时长")]]).sort((a, b) => a.join().localeCompare(b.join()));
  };

  it("一节课一行，多位老师写在同一格用「、」连接，学生侧不因老师人数翻倍", () => {
    const csv = buildScheduleCsv({
      records: [
        { record_id: "joint", fields: { 上课时间: Date.parse("2026-08-12T02:00:00.000Z"), 老师: ["蒋思芸", "张劭景"], 学生: [{ id: "student-1" }], 课程时长: 2 } },
        { record_id: "single", fields: { 上课时间: Date.parse("2026-08-13T02:00:00.000Z"), 老师: ["李寅鑫"], 学生: [{ id: "student-1" }], 课程时长: 1 } },
        { record_id: "legacy", fields: { 上课时间: Date.parse("2026-08-14T02:00:00.000Z"), 老师: "应雁心", 学生: [{ id: "student-1" }], 课程时长: 1 } },
        { record_id: "empty", fields: { 上课时间: Date.parse("2026-08-15T02:00:00.000Z"), 老师: null, 学生: [{ id: "student-1" }], 课程时长: 1 } },
      ],
      courseMonth: "2026-08",
      studentNamesByRecordId: new Map([["student-1", "姚凯榕"]]),
    });
    assert.deepEqual(rows(csv), [["empty", "", "1"], ["joint", "蒋思芸、张劭景", "2"], ["legacy", "应雁心", "1"], ["single", "李寅鑫", "1"]]);
  });

  it("拆老师单元格：顿号、中英文逗号都认，去空去重保留顺序", () => {
    assert.deepEqual(splitTeacherCell("蒋思芸、张劭景"), ["蒋思芸", "张劭景"]);
    assert.deepEqual(splitTeacherCell(" 蒋思芸 ,张劭景，，李寅鑫、蒋思芸"), ["蒋思芸", "张劭景", "李寅鑫"]);
    assert.deepEqual(splitTeacherCell("应雁心"), ["应雁心"]);
    assert.deepEqual(splitTeacherCell(""), []);
  });

  it("合上的课两位老师各自定稿：按（记录ID, 老师）存，不互相覆盖", () => {
    const live = toCsv(SCHEDULE_CSV_HEADERS, [row("joint", "蒋思芸、张劭景", "1")]);
    const csv = applyFrozenLessons(live, [
      { studentName: "姚凯榕", teacherName: "蒋思芸", lessons: [row("joint", "蒋思芸", "2")] }, // 评价时还只有她一位
      { studentName: "姚凯榕", teacherName: "张劭景", lessons: [row("joint", "蒋思芸、张劭景", "1.5")] },
    ]);
    assert.deepEqual(rows(csv), [["joint", "张劭景", "1.5"], ["joint", "蒋思芸", "2"]]);
  });

  it("单老师的课照旧：评价后课表换了老师，这节课只按定稿行算一次", () => {
    const live = toCsv(SCHEDULE_CSV_HEADERS, [row("lesson-1", "张劭景", "1")]);
    const csv = applyFrozenLessons(live, [{ studentName: "姚凯榕", teacherName: "蒋思芸", lessons: [row("lesson-1", "蒋思芸", "2")] }]);
    assert.deepEqual(rows(csv), [["lesson-1", "蒋思芸", "2"]]);
  });

  it("只有一位老师定稿：另一位照课表算，定稿的那位不重复记", () => {
    const live = toCsv(SCHEDULE_CSV_HEADERS, [row("joint", "蒋思芸、张劭景", "1"), row("added", "蒋思芸、张劭景", "2"), row("other", "张劭景", "3", "Mia")]);
    const csv = applyFrozenLessons(live, [{ studentName: "姚凯榕", teacherName: "蒋思芸", lessons: [row("joint", "蒋思芸、张劭景", "2")] }]);
    // added 是定稿后才排的合课：蒋思芸这对已定稿不再加，张劭景照常算
    assert.deepEqual(rows(csv), [["added", "张劭景", "2"], ["joint", "张劭景", "1"], ["joint", "蒋思芸", "2"], ["other", "张劭景", "3"]]);
  });
});

describe("course-only schedule for scoring", () => {
  it("parses what toCsv writes, including quoted commas and quotes", () => {
    const csv = toCsv(["a", "b"], [{ a: '张三, "李四"', b: "x" }, { a: "", b: "多行\n内容" }]);
    assert.deepEqual(parseCsv(csv), [["a", "b"], ['张三, "李四"', "x"], ["", "多行\n内容"]]);
  });

  it("drops consultations, exams and meetings but keeps 1v1, 刷题班, 班课 and 试听", () => {
    const header = ["上课时间", "老师", "学生", "课程时长", "课程类型", "授课类型", "临时取消"];
    const row = (课程类型: string, 授课类型: string, 课程时长 = "2") => ({ 上课时间: "2026-09-02 10:00:00", 老师: "黄钢", 学生: "Tiffany", 课程时长, 课程类型, 授课类型, 临时取消: "" });
    const csv = toCsv(header, [
      row("SAT刷题课", "刷题班"),
      row("申请咨询", "学生规划", "1"),
      row("咨询", "1v1", "1"),
      row("P3考试", "", "8"),
      row("JCCO化学竞赛班", "班课"),
      row("数学试听", "1v1"),
      row("作业刷题", "刷题班", "1.5"),
    ]);
    const result = keepCourseLessons(csv);
    assert.deepEqual(parseCsv(result.csv).slice(1).map((cells) => cells[4]), ["SAT刷题课", "JCCO化学竞赛班", "数学试听"]);
    assert.equal(result.removedRows, 4);
    assert.equal(result.removedHours, 11.5);
    // 教务手动把某个类型改判为课程，评分就会算上
    assert.equal(parseCsv(keepCourseLessons(csv, new Map([["咨询", true]])).csv).length, 1 + 4);
  });
});
