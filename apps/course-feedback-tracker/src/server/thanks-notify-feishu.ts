/** 感谢礼通知的飞书读写：队列表（应用自己建的「感谢礼通知」多维表格）、老师信息表、课程表。 */
import { canonicalizeName, nameMatchKey } from "../domain/identity";
import type { FeishuClient } from "./feishu/client";
import { readLinkIds, readStringList } from "./feishu/parsers";
import type { FeishuRecord } from "./feishu/types";
import type { Lesson, NotifyDeps, QueueRow, QueueStatus } from "./thanks-notify";

export interface ThanksNotifyConfig {
  queueAppToken: string;
  queueTableId: string;
  teacherAppToken: string;
  teacherTableId: string;
  scheduleAppToken: string;
  scheduleTableId: string;
  alertOpenIds: string[];
}

/** 队列表字段（建表脚本 scripts/thanks-notify.ts --create-table 按这个建） */
export const QUEUE_FIELDS = {
  teacher: "老师", student: "学生", title: "标题", text: "正文", status: "状态", reason: "原因",
  submitted: "送出时间", sent: "发送时间", attempts: "尝试次数", taskId: "任务ID",
} as const;

const CACHE_MS = 10 * 60_000;
const DAY = 86_400_000;

function text(value: unknown): string {
  if (value == null) return "";
  if (typeof value === "string" || typeof value === "number") return String(value);
  if (Array.isArray(value)) return value.map(text).join("");
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    if ("value" in record) return text(record.value);
    if (typeof record.text === "string") return record.text;
    if (typeof record.name === "string") return record.name;
  }
  return "";
}

function ms(value: unknown): number | null {
  if (typeof value === "number") return value < 10_000_000_000 ? value * 1000 : value;
  if (Array.isArray(value)) return ms(value[0]);
  if (value && typeof value === "object" && "value" in value) return ms((value as { value: unknown }).value);
  return null;
}

function toRow(record: FeishuRecord): QueueRow {
  const f = record.fields;
  return {
    recordId: record.record_id,
    taskId: text(f[QUEUE_FIELDS.taskId]),
    teacher: text(f[QUEUE_FIELDS.teacher]),
    student: text(f[QUEUE_FIELDS.student]),
    title: text(f[QUEUE_FIELDS.title]),
    text: text(f[QUEUE_FIELDS.text]),
    status: (text(f[QUEUE_FIELDS.status]) || "待发") as QueueStatus,
    reason: text(f[QUEUE_FIELDS.reason]),
    attempts: Number(text(f[QUEUE_FIELDS.attempts])) || 0,
    submittedMs: ms(f[QUEUE_FIELDS.submitted]) ?? 0,
  };
}

/** 10 分钟缓存，失败不缓存 */
export function cached<T>(load: () => Promise<T>) {
  let value: { at: number; data: Promise<T> } | undefined;
  return () => {
    if (!value || Date.now() - value.at > CACHE_MS) {
      value = { at: Date.now(), data: load() };
      value.data.catch(() => { value = undefined; });
    }
    return value.data;
  };
}

/** 「老师信息」表：名字（姓名、课表名都认）→ 飞书账号。感谢礼和取消课程通知共用。 */
export async function loadTeacherAccounts(client: FeishuClient, table: { appToken: string; tableId: string }) {
  const records = await client.listAllRecords({ ...table, fieldNames: ["姓名", "课表名", "飞书账号", "在职"] });
  const byName = new Map<string, { openId: string | null; active: boolean }>();
  for (const { fields } of records) {
    const person = Array.isArray(fields["飞书账号"]) ? (fields["飞书账号"][0] as { id?: string } | undefined) : undefined;
    const entry = { openId: person?.id?.startsWith("ou_") ? person.id : null, active: fields["在职"] === true };
    // 英文名老师的姓名带中文名，课表上只写英文名，所以两个都认
    for (const name of [text(fields["姓名"]), text(fields["课表名"])]) if (name.trim()) byName.set(nameMatchKey(name), entry);
  }
  return byName;
}

export function createThanksNotifyDeps(client: FeishuClient, config: ThanksNotifyConfig): NotifyDeps {
  const queue = { appToken: config.queueAppToken, tableId: config.queueTableId };
  const schedule = { appToken: config.scheduleAppToken, tableId: config.scheduleTableId };
  const search = (conditions: Array<{ field_name: string; operator: string; value: string[] }>) =>
    client.searchRecords({ ...queue, fieldNames: Object.values(QUEUE_FIELDS), filter: { conjunction: "and", conditions } });

  const teachers = cached(() => loadTeacherAccounts(client, { appToken: config.teacherAppToken, tableId: config.teacherTableId }));
  // 「老师」是多选字段，筛选值必须是选项原文
  const teacherOptions = cached(async () => {
    const fields = await client.listAllFields(schedule);
    return fields.find((field) => field.field_name === "老师")?.property?.options?.map((option) => option.name) ?? [];
  });

  return {
    now: () => Date.now(),
    sleep: (wait) => new Promise((resolve) => setTimeout(resolve, wait)),
    queue: {
      async byTask(taskId) {
        const [record] = await search([{ field_name: QUEUE_FIELDS.taskId, operator: "is", value: [taskId] }]);
        return record ? toRow(record) : null;
      },
      async add(row) {
        const record = await client.createRecord({ ...queue, fields: {
          [QUEUE_FIELDS.taskId]: row.taskId, [QUEUE_FIELDS.teacher]: row.teacher, [QUEUE_FIELDS.student]: row.student,
          [QUEUE_FIELDS.title]: row.title, [QUEUE_FIELDS.text]: row.text, [QUEUE_FIELDS.status]: row.status, [QUEUE_FIELDS.reason]: row.reason,
          [QUEUE_FIELDS.submitted]: row.submittedMs, [QUEUE_FIELDS.attempts]: row.attempts,
        } });
        return { ...row, recordId: record.record_id };
      },
      async pending() {
        return (await search([{ field_name: QUEUE_FIELDS.status, operator: "is", value: ["待发"] }])).map(toRow);
      },
      async lastSentMs() {
        const rows = await search([{ field_name: QUEUE_FIELDS.sent, operator: "isGreater", value: ["ExactDate", String(Date.now() - 2 * DAY)] }]);
        const times = rows.map((record) => ms(record.fields[QUEUE_FIELDS.sent])).filter((value): value is number => value !== null);
        return times.length ? Math.max(...times) : null;
      },
      async update(recordId, patch) {
        const fields: Record<string, unknown> = {};
        if (patch.status !== undefined) fields[QUEUE_FIELDS.status] = patch.status;
        if (patch.reason !== undefined) fields[QUEUE_FIELDS.reason] = patch.reason;
        if (patch.sentMs !== undefined) fields[QUEUE_FIELDS.sent] = patch.sentMs;
        if (patch.attempts !== undefined) fields[QUEUE_FIELDS.attempts] = patch.attempts;
        await client.updateRecord({ ...queue, recordId, fields });
      },
    },
    async teacher(name) {
      return (await teachers()).get(nameMatchKey(name)) ?? null;
    },
    async lessons(name, nowMs) {
      const teacher = canonicalizeName(name);
      const option = (await teacherOptions()).find((item) => canonicalizeName(item) === teacher);
      if (!option) return [];
      const records = await client.searchRecords({
        ...schedule,
        fieldNames: ["老师", "上课时间", "下课时间", "临时取消", "学生"],
        filter: { conjunction: "and", conditions: [
          // 多选上 is 是「完全等于」，会漏掉合课；contains 查回来后再按名字确认一遍
          { field_name: "老师", operator: "contains", value: [option] },
          // ExactDate 只精确到天，前后各放宽一天
          { field_name: "上课时间", operator: "isGreater", value: ["ExactDate", String(nowMs - 2 * DAY)] },
          { field_name: "上课时间", operator: "isLess", value: ["ExactDate", String(nowMs + DAY)] },
        ] },
      });
      return records.flatMap((record): Lesson[] => {
        const start = ms(record.fields["上课时间"]);
        // 没挂学生的是「空出」「前台」「会议」这类占位，常常一整天，不算上课
        if (start === null || readLinkIds(record.fields["学生"]).length === 0) return [];
        if (!readStringList(record.fields["老师"]).includes(teacher)) return [];
        // 没填下课时间按 2 小时算，宁可多避开
        return [{ startMs: start, endMs: ms(record.fields["下课时间"]) ?? start + 2 * 3_600_000, cancelled: text(record.fields["临时取消"]).trim() !== "" }];
      });
    },
    async send(openId, card) {
      await client.sendMessage({ receiveIdType: "open_id", receiveId: openId, msgType: "interactive", content: card });
    },
    async alert(message) {
      for (const openId of config.alertOpenIds) {
        await client.sendMessage({ receiveIdType: "open_id", receiveId: openId, msgType: "text", content: { text: message } });
      }
    },
  };
}

/** 没配队列表就不发（还没建表时部署也安全） */
export function loadThanksNotifyConfig(env: NodeJS.ProcessEnv = process.env): ThanksNotifyConfig | null {
  const get = (key: string) => env[key]?.trim() ?? "";
  const config = {
    queueAppToken: get("THANKS_NOTIFY_APP_TOKEN"),
    queueTableId: get("THANKS_NOTIFY_TABLE_ID"),
    teacherAppToken: get("TEACHER_APP_TOKEN"),
    teacherTableId: get("TEACHER_TABLE_ID"),
    scheduleAppToken: get("FEISHU_SCHEDULE_APP_TOKEN"),
    scheduleTableId: get("FEISHU_SCHEDULE_TABLE_ID"),
    alertOpenIds: get("FORM_ALERT_OPEN_IDS").split(",").map((id) => id.trim()).filter(Boolean),
  };
  const { alertOpenIds: _alerts, ...required } = config;
  return Object.values(required).every(Boolean) ? config : null;
}
