/**
 * 一次性 / 幂等的飞书准备：
 *   1. 没有 BLACKLIST_APP_TOKEN 时，用排课机器人建「排课黑名单」多维表格（一张「黑名单」表）。只有应用自己能读写：
 *      不给个人开权限（降级账号时没法跟着收回），看和改都走网站；已有的个人协作者会被移掉；
 *      没有 BLACKLIST_ALERT_TABLE_ID 时在同一张多维表格里建「提醒记录」表（发过的卡记一笔，挡事件重推）；
 *   2. 列出排课机器人所在的群（找教务群的 chat_id）；
 *   3. 订阅课表多维表格的记录变更事件（应用要有 docs:event:subscribe 权限），事件进 feedback-api 再转给 blacklist-api。
 * 用法：npm run setup:feishu -w @jingshi/schedule-blacklist   （读本模块 server.env）
 */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { ALERT_FIELDS, PAIR_FIELDS } from "../src/domain/blacklist";
import { FeishuClient } from "../src/server/feishu";
import { auditPermissions } from "../src/server/permissions";
import type { Member, PublicSettings } from "../src/server/permissions";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const env: Record<string, string> = {};
for (const line of readFileSync(resolve(root, "server.env"), "utf8").split("\n")) {
  const i = line.indexOf("=");
  if (i > 0 && !line.trim().startsWith("#")) env[line.slice(0, i).trim()] = line.slice(i + 1).trim();
}
const need = (key: string) => env[key] || (console.error(`server.env 缺少 ${key}`), process.exit(1));
const feishu = new FeishuClient({ appId: need("FEISHU_APP_ID"), appSecret: need("FEISHU_APP_SECRET") });

async function createBase() {
  const app = await feishu.request<{ app: { app_token: string; default_table_id?: string; url?: string } }>("/open-apis/bitable/v1/apps", {
    method: "POST",
    body: JSON.stringify({ name: "排课黑名单" }),
  });
  const token = app.app.app_token;
  const text = (field_name: string) => ({ field_name, type: 1 });
  const table = await feishu.request<{ table_id: string }>(`/open-apis/bitable/v1/apps/${token}/tables`, {
    method: "POST",
    body: JSON.stringify({
      table: {
        name: "黑名单",
        default_view_name: "全部",
        fields: [text(PAIR_FIELDS.teacher), text(PAIR_FIELDS.studentName), text(PAIR_FIELDS.studentId), text(PAIR_FIELDS.reason), text(PAIR_FIELDS.addedBy), { field_name: PAIR_FIELDS.addedAt, type: 5, property: { date_formatter: "yyyy/MM/dd HH:mm" } }],
      },
    }),
  });
  // 新建多维表格自带一张示例表和 5 行空记录，删掉
  if (app.app.default_table_id) await feishu.request(`/open-apis/bitable/v1/apps/${token}/tables/${app.app.default_table_id}`, { method: "DELETE" });
  console.log(`已建好「排课黑名单」：${app.app.url ?? token}\n写进 server.env：\nBLACKLIST_APP_TOKEN=${token}\nBLACKLIST_TABLE_ID=${table.table_id}`);
}

if (!env.BLACKLIST_APP_TOKEN) {
  await createBase();
  console.log("把上面两行写进 server.env 后再跑一次，建「提醒记录」表、订阅课表");
  process.exit(0);
}
console.log("BLACKLIST_APP_TOKEN 已配置，跳过建黑名单表");

// 只留应用自己：个人协作者自动移掉；群 / 部门协作者、开着的链接分享列出来并让脚本失败（不自动改）
const members = await feishu.request<{ items?: Member[] }>(`/open-apis/drive/v1/permissions/${env.BLACKLIST_APP_TOKEN}/members?type=bitable`);
const settings = await feishu.request<{ permission_public?: PublicSettings }>(`/open-apis/drive/v1/permissions/${env.BLACKLIST_APP_TOKEN}/public?type=bitable`).catch((error: unknown) => {
  // 读链接分享设置要 docs:permission.setting:read 权限；应用建的多维表格默认不开链接分享
  console.log(`核对不了链接分享设置（${error instanceof Error ? error.message.slice(0, 60) : error}…）：应用建的表默认关闭，要确认就给排课机器人开 docs:permission.setting:read`);
  return { permission_public: undefined };
});
const audit = auditPermissions(members.items ?? [], settings.permission_public, need("FEISHU_APP_ID"));
for (const m of audit.removable) {
  await feishu.request(`/open-apis/drive/v1/permissions/${env.BLACKLIST_APP_TOKEN}/members/${m.member_id}?type=bitable&member_type=${m.member_type}`, { method: "DELETE" });
  console.log(`移掉协作者 ${m.member_type}`);
}
if (audit.problems.length) {
  console.log(`「排课黑名单」权限没核实干净：\n  ${audit.problems.join("\n  ")}`);
  process.exitCode = 1;
} else console.log("权限：只有应用自己能读");

if (!env.BLACKLIST_ALERT_TABLE_ID) {
  const text = (field_name: string) => ({ field_name, type: 1 });
  const date = (field_name: string) => ({ field_name, type: 5, property: { date_formatter: "yyyy/MM/dd HH:mm" } });
  const table = await feishu.request<{ table_id: string }>(`/open-apis/bitable/v1/apps/${env.BLACKLIST_APP_TOKEN}/tables`, {
    method: "POST",
    body: JSON.stringify({ table: { name: "提醒记录", default_view_name: "全部", fields: [text(ALERT_FIELDS.uuid), text(ALERT_FIELDS.lesson), text(ALERT_FIELDS.pairs), date(ALERT_FIELDS.startsAt), date(ALERT_FIELDS.sentAt), text(ALERT_FIELDS.status), date(ALERT_FIELDS.deliveredAt), text(ALERT_FIELDS.messageUuid), text(ALERT_FIELDS.card), text(ALERT_FIELDS.notified)] } }),
  });
  console.log(`已建「提醒记录」表，写进 server.env：\nBLACKLIST_ALERT_TABLE_ID=${table.table_id}`);
} else {
  // 老表补「状态」列（发送中 / 已发送 / 待核对）
  const fields = await feishu.listFields({ appToken: env.BLACKLIST_APP_TOKEN, tableId: env.BLACKLIST_ALERT_TABLE_ID });
  // 老表补列：状态、送达时间、消息uuid、卡片、已通知
  for (const [name, type] of [[ALERT_FIELDS.status, 1], [ALERT_FIELDS.deliveredAt, 5], [ALERT_FIELDS.messageUuid, 1], [ALERT_FIELDS.card, 1], [ALERT_FIELDS.notified, 1]] as const) {
    if (fields.some((f) => f.field_name === name)) continue;
    await feishu.request(`/open-apis/bitable/v1/apps/${env.BLACKLIST_APP_TOKEN}/tables/${env.BLACKLIST_ALERT_TABLE_ID}/fields`, { method: "POST", body: JSON.stringify({ field_name: name, type }) });
    console.log(`「提醒记录」补了「${name}」列`);
  }
}

const chats = await feishu.request<{ items?: Array<{ chat_id: string; name: string }> }>("/open-apis/im/v1/chats?page_size=100");
console.log(chats.items?.length ? `排课机器人所在的群：\n${chats.items.map((c) => `  ${c.chat_id}  ${c.name}`).join("\n")}` : "排课机器人还没进任何群：请在群设置 → 群机器人 → 添加「排课机器人」");

try {
  await feishu.request(`/open-apis/drive/v1/files/${need("FEISHU_SCHEDULE_APP_TOKEN")}/subscribe?file_type=bitable`, { method: "POST" });
  console.log("已订阅课表的记录变更事件");
} catch (error) {
  console.log(`订阅课表事件失败：${error instanceof Error ? error.message : error}\n需要在飞书开发者后台给排课机器人开「docs:event:subscribe」权限并发布版本，再跑一次本脚本。`);
  process.exitCode = 1;
}
