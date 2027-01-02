/**
 * 感谢礼通知老师的本机操作（tsx scripts/thanks-notify.ts <命令>），规则见 docs/thanks-notify.md。
 *   --create-table          建应用自己的「感谢礼通知」多维表格和队列表，开发加为可管理，打印 THANKS_NOTIFY_APP_TOKEN / TABLE_ID
 *   --samples               给 FORM_ALERT_OPEN_IDS（开发）发 4 张虚构样卡
 *   --backfill [--write]    把库里还没进队列的感谢（默认 2026-11 起全部）放进队列；不加 --write 只打印
 *   --preview-me            把队列里待发的卡片原文发给开发看（不发老师）
 *   --drain [--dry-run]     按线上同样的规则把队列发出去（避开上课、深夜，任意两条隔 30 秒），不限时长；
 *                           --dry-run 真读老师表和课表，只打印会发给谁、谁在上课，不发消息、不改队列
 */
import { readFileSync } from "node:fs";

import { createServiceDb } from "../functions/feedback-api/service-db";
import { FeishuClient } from "../src/server/feishu/client";
import { drain, enqueue, releaseThanks, GIFT_ID_BY_LABEL, giverOf, thanksCard, thanksMessage } from "../src/server/thanks-notify";
import type { ThanksNotice } from "../src/server/thanks-notify";
import { createThanksNotifyDeps, loadThanksNotifyConfig, QUEUE_FIELDS } from "../src/server/thanks-notify-feishu";

for (const line of readFileSync(new URL("../server.env", import.meta.url), "utf8").split("\n")) {
  const index = line.indexOf("=");
  if (index > 0 && !line.trim().startsWith("#")) process.env[line.slice(0, index).trim()] ??= line.slice(index + 1).trim();
}
const env = (key: string) => {
  const value = process.env[key]?.trim();
  if (!value) throw new Error(`server.env 缺少 ${key}`);
  return value;
};
const client = new FeishuClient({ appId: env("FEISHU_APP_ID"), appSecret: env("FEISHU_APP_SECRET") });
const devs = env("FORM_ALERT_OPEN_IDS").split(",").map((id) => id.trim()).filter(Boolean);
const command = process.argv[2];

async function createTable() {
  const tokenResponse = await fetch("https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ app_id: env("FEISHU_APP_ID"), app_secret: env("FEISHU_APP_SECRET") }),
  });
  const { tenant_access_token: token } = (await tokenResponse.json()) as { tenant_access_token: string };
  const call = async <T>(path: string, body: unknown) => {
    const response = await fetch(`https://open.feishu.cn/open-apis${path}`, {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify(body),
    });
    const json = (await response.json()) as { code: number; msg: string; data?: T };
    if (json.code !== 0) throw new Error(`${path} 失败：${json.msg}`);
    return json.data!;
  };
  // 应用在反馈多维表格里没有建表权限（RolePermNotAllow），所以单独建一个应用自己的多维表格，再把开发加成可管理
  const { app } = await call<{ app: { app_token: string; url: string } }>("/bitable/v1/apps", { name: "感谢礼通知" });
  const text = (name: string) => ({ field_name: name, type: 1 });
  const time = (name: string) => ({ field_name: name, type: 5, property: { date_formatter: "yyyy/MM/dd HH:mm" } });
  const fields = [
    text(QUEUE_FIELDS.teacher), text(QUEUE_FIELDS.student),
    { field_name: QUEUE_FIELDS.status, type: 3, property: { options: [{ name: "待发" }, { name: "已发" }, { name: "发不了" }] } },
    text(QUEUE_FIELDS.reason), time(QUEUE_FIELDS.submitted), time(QUEUE_FIELDS.sent),
    text(QUEUE_FIELDS.title), text(QUEUE_FIELDS.text),
    { field_name: QUEUE_FIELDS.attempts, type: 2, property: { formatter: "0" } }, text(QUEUE_FIELDS.taskId),
  ];
  const { table_id: tableId } = await call<{ table_id: string }>(`/bitable/v1/apps/${app.app_token}/tables`,
    { table: { name: "感谢礼通知", default_view_name: "全部", fields } });
  for (const openId of devs) {
    await call(`/drive/v1/permissions/${app.app_token}/members?type=bitable&need_notification=false`,
      { member_type: "openid", member_id: openId, perm: "full_access" });
  }
  console.log(`已建：${app.url}\n在 server.env 写入：\nTHANKS_NOTIFY_APP_TOKEN=${app.app_token}\nTHANKS_NOTIFY_TABLE_ID=${tableId}`);
}

async function samples() {
  const cases: ThanksNotice[] = [
    { taskId: "", teacherName: "陈一鸣", studentName: "林小禾", giver: "student", giftId: "coffee", giftLabel: "", note: "感谢老师的耐心与负责" },
    { taskId: "", teacherName: "陈一鸣", studentName: "周小米", giver: "parent", giftId: "flowers", giftLabel: "", note: "孩子最近进步很明显" },
    { taskId: "", teacherName: "陈一鸣", studentName: "许小树", giver: "both", giftId: "cake", giftLabel: "", note: "谢谢老师一直鼓励我" },
    { taskId: "", teacherName: "Amy Lin", studentName: "林小禾", giver: "student", giftId: "pennant", giftLabel: "", note: "68-77% one of the most improved result" },
  ];
  for (const openId of devs) for (const notice of cases) {
    await client.sendMessage({ receiveIdType: "open_id", receiveId: openId, msgType: "interactive", content: thanksCard(thanksMessage(notice)) });
  }
  console.log(`已给开发发 ${cases.length} 张样卡（虚构名字）`);
}

function notifyDeps() {
  const config = loadThanksNotifyConfig();
  if (!config) throw new Error("server.env 要有 THANKS_NOTIFY_TABLE_ID、TEACHER_APP_TOKEN、TEACHER_TABLE_ID");
  return createThanksNotifyDeps(client, config);
}

async function backfill(write: boolean) {
  const db = createServiceDb({ envId: env("CLOUDBASE_ENV_ID"), apiKey: env("CLOUDBASE_API_KEY") });
  const records = await db.from("feedback_thanks_records").select<{ task_id: string; course_month: string; student_name: string; teacher_name: string;
    gift_label: string; note: string; created_at: string }>("task_id,course_month,student_name,teacher_name,gift_label,note,created_at");
  if (records.error) throw new Error(records.error.message);
  const tasks = await db.from("feedback_monthly_link_tasks").select<{ task_id: string; student_response_id: string | null; parent_response_id: string | null }>(
    "task_id,student_response_id,parent_response_id").in("task_id", (records.data ?? []).map((row) => row.task_id)); // shortcut: 一次 in 查全部，感谢多到 URL 过长时再分批
  if (tasks.error) throw new Error(tasks.error.message);
  const byTask = new Map((tasks.data ?? []).map((task) => [task.task_id, task]));
  const deps = notifyDeps();
  const rows = (records.data ?? []).filter((row) => row.course_month >= "2026-11").sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
  let added = 0;
  for (const row of rows) {
    const task = byTask.get(row.task_id);
    const notice: ThanksNotice = {
      taskId: row.task_id, teacherName: row.teacher_name, studentName: row.student_name,
      giver: task ? giverOf(task) : "student", giftId: GIFT_ID_BY_LABEL[row.gift_label] ?? null, giftLabel: row.gift_label, note: row.note,
    };
    if (await deps.queue.byTask(row.task_id)) continue;
    added += 1;
    console.log(`${write ? "进队列" : "将进队列"}：${thanksMessage(notice).title}${task ? "" : "（找不到任务，按学生写）"}`);
    if (write) await enqueue(deps, notice);
  }
  if (write) {
    const finals = await db.from("feedback_score_results").select<{ course_month: string; error: string | null }>("course_month,error").eq("status", "final");
    if (finals.error) throw new Error(finals.error.message);
    const months = new Set(rows.map((row) => row.course_month));
    for (const row of finals.data ?? []) {
      if (row.error === null && months.has(row.course_month)) await releaseThanks(deps, row.course_month);
    }
  }
  console.log(`${rows.length} 条感谢，${added} 条${write ? "已进队列" : "要进队列（加 --write 才写）"}`);
}

async function previewMe() {
  const pending = await notifyDeps().queue.pending();
  for (const openId of devs) for (const row of pending) {
    await client.sendMessage({ receiveIdType: "open_id", receiveId: openId, msgType: "interactive", content: thanksCard(row) });
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  console.log(`已把 ${pending.length} 张待发卡片发给开发预览`);
}

if (command === "--create-table") await createTable();
else if (command === "--samples") await samples();
else if (command === "--backfill") await backfill(process.argv.includes("--write"));
else if (command === "--preview-me") await previewMe();
else if (command === "--drain") {
  const deps = notifyDeps();
  if (process.argv.includes("--dry-run")) {
    deps.sleep = async () => undefined;
    deps.send = async (openId, card) => console.log(`会发给 ${openId.slice(0, 8)}…：${(card.header as { title: { content: string } }).title.content}`);
    deps.queue.update = async (recordId, patch) => { if (patch.status !== "已发") console.log(`  ${recordId}：${patch.status ?? ""} ${patch.reason ?? ""}`); };
    deps.alert = async (text) => console.log(`  会提醒开发：${text}`);
  }
  console.log(await drain(deps));
}
else console.log(readFileSync(new URL(import.meta.url), "utf8").split("\n").slice(1, 8).join("\n"));
