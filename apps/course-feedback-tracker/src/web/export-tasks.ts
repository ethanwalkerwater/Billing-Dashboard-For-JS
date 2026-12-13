import { TASK_STATUS_LABELS } from "../domain";
import { monthlyTaskKey } from "../domain/monthly-feedback";
import { toCsv } from "../server/export/csv";
import type { StoredFeedbackTask } from "../server/tasks/types";
import type { MonthlyLinks } from "./monthly-links";

const HEADERS = [
  "任务ID",
  "课程月份",
  "收集月份",
  "学生",
  "老师",
  "课程",
  "负责人",
  "状态",
  "学生月度反馈链接",
  "发送时间",
  "提交时间",
  "异常信息",
];

/** 导出当前筛选范围的任务清单，字段与工作台一一对应，便于复算。 */
export function buildTasksCsv(tasks: StoredFeedbackTask[], links: MonthlyLinks): string {
  return toCsv(
    HEADERS,
    tasks.map((task) => ({
      任务ID: task.taskId,
      课程月份: task.courseMonth,
      收集月份: task.collectionMonth,
      学生: task.studentName,
      老师: task.teacherCanonicalName,
      课程: task.courseNames.join("、"),
      负责人: task.owner ?? "",
      状态: TASK_STATUS_LABELS[task.status],
      // 还没开放或已结束的月份不发码，链接列留空，名单照样能导出
      学生月度反馈链接: links[monthlyTaskKey(task)] ?? "",
      发送时间: task.sentAt ?? "",
      提交时间: task.submittedAt ?? "",
      异常信息: task.validationIssues.join("；"),
    })),
  );
}
