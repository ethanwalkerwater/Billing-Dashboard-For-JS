/** 「这一年」= 今天往前 365 天。只算计费课（有单价、时长 > 0，口径同薪资预警）且非临时取消。合课每位老师各记 1 节、全时长。 */
import type { LessonStats } from "./dates";

const DAY = 86_400_000;
export const SCHEDULE_STAT_FIELDS = ["老师", "学生", "上课时间", "课程单价", "课程时长", "临时取消"];

function readNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value.replace(/[,¥￥\s]/g, ""));
    return Number.isFinite(parsed) ? parsed : null;
  }
  if (Array.isArray(value) && value[0] && typeof value[0] === "object" && "text" in value[0]) return readNumber((value[0] as { text: unknown }).text);
  if (value && typeof value === "object" && Array.isArray((value as { value?: unknown }).value)) return readNumber((value as { value: unknown[] }).value[0]);
  return null;
}

/** 课表「老师」多选：接口给字符串数组；旧数据 / 测试里还有单个字符串、[{text}]。去空、去重、保留顺序 */
export function readTeachers(value: unknown): string[] {
  const names = (Array.isArray(value) ? value : [value]).map((item) =>
    typeof item === "string" ? item.trim() : item && typeof item === "object" ? String((item as { text?: unknown }).text ?? "").trim() : "",
  );
  return [...new Set(names.filter(Boolean))];
}

/** search 接口条件：老师 + 上课时间（ExactDate 只精确到天，前后各放宽一天，精确边界在 scheduleStats 里判） */
export function scheduleFilter(scheduleName: string, todayMs: number) {
  return {
    conjunction: "and" as const,
    conditions: [
      // 多选上 is 是「完全等于」，会漏掉合课；查回来在 scheduleStats 里再按名字确认
      { field_name: "老师", operator: "contains", value: [scheduleName] },
      { field_name: "上课时间", operator: "isGreater", value: ["ExactDate", String(todayMs - 366 * DAY)] },
      { field_name: "上课时间", operator: "isLess", value: ["ExactDate", String(todayMs + DAY)] },
    ],
  };
}

export function scheduleStats(records: Array<{ fields: Record<string, unknown> }>, scheduleName: string, todayMs: number): LessonStats {
  let lessons = 0;
  let hours = 0;
  const students = new Set<string>();
  for (const { fields } of records) {
    if (!readTeachers(fields["老师"]).includes(scheduleName.trim())) continue;
    const startsAt = fields["上课时间"];
    if (typeof startsAt !== "number" || startsAt >= todayMs || startsAt < todayMs - 365 * DAY) continue;
    const length = readNumber(fields["课程时长"]) ?? 0;
    const cancelled = typeof fields["临时取消"] === "string" ? fields["临时取消"].trim() !== "" : Boolean(fields["临时取消"]);
    if (!readNumber(fields["课程单价"]) || length <= 0 || cancelled) continue;
    lessons += 1;
    hours += length;
    const rawStudent = fields["学生"];
    const ids = Array.isArray(rawStudent)
      ? rawStudent.flatMap((item) => {
          const rec = item && typeof item === "object" ? (item as { record_ids?: unknown; link_record_ids?: unknown }) : null;
          return [...(Array.isArray(rec?.record_ids) ? rec.record_ids : []), ...(Array.isArray(rec?.link_record_ids) ? rec.link_record_ids : [])];
        })
      : rawStudent && typeof rawStudent === "object"
        ? [
            ...(Array.isArray((rawStudent as { link_record_ids?: unknown }).link_record_ids) ? (rawStudent as { link_record_ids: unknown[] }).link_record_ids : []),
            ...(Array.isArray((rawStudent as { record_ids?: unknown }).record_ids) ? (rawStudent as { record_ids: unknown[] }).record_ids : []),
          ]
        : [];
    for (const id of ids) if (typeof id === "string" && id.trim()) students.add(id.trim());
  }
  return { lessons, students: students.size, hours: Math.round(hours * 10) / 10 };
}
