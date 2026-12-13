/**
 * 运维：列出「提醒记录」里没走完的提醒（发送中 / 发送失败 / 待核对）。飞书表不给个人开权限，用这个看。
 * 用法：npm run alerts -w @jingshi/schedule-blacklist        （读本模块 server.env；加 --all 列出全部）
 */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { ALERT_FIELDS, ALERT_STATUS, effectiveStatus, readText } from "../src/domain/blacklist";
import { FeishuClient } from "../src/server/feishu";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const env = Object.fromEntries(
  readFileSync(resolve(root, "server.env"), "utf8")
    .split("\n")
    .filter((l) => l.includes("=") && !l.trim().startsWith("#"))
    .map((l) => [l.slice(0, l.indexOf("=")).trim(), l.slice(l.indexOf("=") + 1).trim()]),
);
const feishu = new FeishuClient({ appId: env.FEISHU_APP_ID, appSecret: env.FEISHU_APP_SECRET });
const rows = await feishu.listRecords({ appToken: env.BLACKLIST_APP_TOKEN, tableId: env.BLACKLIST_ALERT_TABLE_ID });
const all = process.argv.includes("--all");
const fmt = (ms: unknown) => (Number(ms) ? new Date(Number(ms) + 8 * 3600_000).toISOString().slice(0, 16).replace("T", " ") : "-");
// 和服务同一个判断：有送达时间就算已发送；已过期（交给了新的改动事件）也不用管
const list = rows.filter((r) => all || ![ALERT_STATUS.sent, ALERT_STATUS.superseded].includes(effectiveStatus(r.fields) as never));
console.log(`提醒记录共 ${rows.length} 条，${all ? "全部" : "没走完的"} ${list.length} 条`);
for (const r of list) {
  console.log([effectiveStatus(r.fields), fmt(r.fields[ALERT_FIELDS.sentAt]), readText(r.fields[ALERT_FIELDS.pairs]), `上课 ${fmt(r.fields[ALERT_FIELDS.startsAt])}`, `课程记录 ${readText(r.fields[ALERT_FIELDS.lesson])}`].join("  "));
}
