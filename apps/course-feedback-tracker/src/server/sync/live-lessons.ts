import { canonicalizeName, courseMonthToCollectionMonth, groupScheduleIntoTasks, monthRangeInShanghai, shiftMonth } from "../../domain";
import type { ScheduleRecord } from "../../domain";
import type { FeishuClient } from "../feishu/client";
import type { FeishuConfig } from "../feishu/config";
import { FeishuSchemaError } from "../feishu/errors";
import { parseScheduleRecord } from "../feishu/parsers";

/** 月份 → 学生记录 ID → 课数 */
export type LiveLessonCounts = Record<string, Record<string, number>>;

const DAY = 86_400_000;
const FIELDS = ["老师", "学生", "上课时间", "课程类型", "授课类型", "临时取消"];

/** 这位老师 courseMonth 和下个月各学生的课数，口径同「生成名单」（取消的、非课程的不算），只是不存快照。 */
export function countLiveLessons(
  records: ScheduleRecord[],
  teacher: string,
  courseMonth: string,
  courseTypeOverrides?: ReadonlyMap<string, boolean>,
): Promise<LiveLessonCounts> {
  // 分组只用学生记录 ID，不需要姓名，用 ID 充当学生表即可
  const students = [...new Set(records.flatMap((record) => record.studentRecordIds))].map((recordId) => ({ recordId, name: recordId }));
  const teacherName = canonicalizeName(teacher);
  return Promise.all(
    [courseMonth, shiftMonth(courseMonth, 1)].map(async (month) => {
      const { tasks } = await groupScheduleIntoTasks(records, students, { collectionMonth: courseMonthToCollectionMonth(month), courseTypeOverrides });
      const counts: Record<string, number> = {};
      for (const task of tasks) if (task.teacherCanonicalName === teacherName) counts[task.studentRecordId] = task.scheduleRecordIds.length;
      return [month, counts] as const;
    }),
  ).then(Object.fromEntries);
}

/**
 * 只查这位老师这两个月的课（一页几十条），打开老师抽屉时用，约 1 秒。
 * 「老师」是多选字段，筛选值必须和选项原文一模一样（名单里存的是规范化后的名字，
 * 全角括号会变半角），所以先按规范名找回选项原文；找不到就报错，让前端退回快照，而不是当成 0 节。
 * 多选上的 is 是「完全等于」，会漏掉合课，所以用 contains；查回来的课由 countLiveLessons 按老师再筛一遍。
 */
export async function liveLessonCounts(input: {
  client: FeishuClient;
  config: FeishuConfig;
  teacher: string;
  courseMonth: string;
  loadCourseTypeOverrides?: () => Promise<ReadonlyMap<string, boolean>>;
}): Promise<LiveLessonCounts> {
  const table = { appToken: input.config.scheduleAppToken, tableId: input.config.scheduleTableId };
  const [fields, courseTypeOverrides] = await Promise.all([input.client.listAllFields(table), input.loadCourseTypeOverrides?.()]);
  const teacherName = canonicalizeName(input.teacher);
  const option = fields
    .find((field) => field.field_name === "老师")
    ?.property?.options?.find((item) => canonicalizeName(item.name) === teacherName)?.name;
  if (!option) throw new Error(`课表里没有老师「${input.teacher}」`);

  const from = Date.parse(monthRangeInShanghai(input.courseMonth).startInclusive);
  const to = Date.parse(monthRangeInShanghai(shiftMonth(input.courseMonth, 1)).endExclusive);
  const raw = await input.client.searchRecords({
    ...table,
    fieldNames: FIELDS,
    // ExactDate 只精确到天，前后各放宽一天取超集，按月份的精确过滤交给分组
    filter: {
      conjunction: "and",
      conditions: [
        { field_name: "老师", operator: "contains", value: [option] },
        { field_name: "上课时间", operator: "isGreater", value: ["ExactDate", String(from - DAY)] },
        { field_name: "上课时间", operator: "isLess", value: ["ExactDate", String(to + DAY)] },
      ],
    },
  });
  const records = raw.flatMap((record) => {
    try {
      return [parseScheduleRecord(record)];
    } catch (error) {
      if (error instanceof FeishuSchemaError) return [];
      throw error;
    }
  });
  return countLiveLessons(records, input.teacher, input.courseMonth, courseTypeOverrides);
}
