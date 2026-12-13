/**
 * blacklist-api —— 排课黑名单唯一的云函数。黑名单存在应用自建的飞书多维表格里，不在数据库：
 * 课表事件路径一次都不碰 PostgreSQL（共享实例按「有访问的 5 分钟」计费），只有网页调用时查一次登录名单。
 *
 * 网页 / 薪资预警：callFunction({ name: 'blacklist-api', data: { action: 'list' | 'pairs' | 'add' | 'remove', ... } })，要求 admin / super。
 * feedback-api：收到课表「记录变更」事件后 callFunction({ action: 'schedule-change', key, actions, operatorOpenId, eventId })。
 * 分发和权限在 src/server/handler.ts（有测试），这里只接线。
 */
import cloudbase from "@cloudbase/node-sdk";

import { FeishuClient } from "../../src/server/feishu";
import { createHandler } from "../../src/server/handler";
import type { AdminRow } from "../../src/server/handler";
import type { Deps } from "../../src/server/service";

const app = cloudbase.init({ env: cloudbase.SYMBOL_CURRENT_ENV });

function requireEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`缺少服务端配置 ${name}`);
  return value;
}

let deps: Deps | undefined;
function service(): Deps {
  deps ??= {
    feishu: new FeishuClient({ appId: requireEnv("FEISHU_APP_ID"), appSecret: requireEnv("FEISHU_APP_SECRET") }),
    config: {
      scheduleAppToken: requireEnv("FEISHU_SCHEDULE_APP_TOKEN"),
      scheduleTableId: requireEnv("FEISHU_SCHEDULE_TABLE_ID"),
      studentTableId: requireEnv("FEISHU_STUDENT_TABLE_ID"),
      blacklistAppToken: requireEnv("BLACKLIST_APP_TOKEN"),
      blacklistTableId: requireEnv("BLACKLIST_TABLE_ID"),
      alertTableId: requireEnv("BLACKLIST_ALERT_TABLE_ID"),
      chatId: process.env.BLACKLIST_CHAT_ID?.trim() || undefined,
      feishuWebOrigin: (process.env.FEISHU_WEB_ORIGIN?.trim() || "https://ccntnl19k0y3.feishu.cn").replace(/\/$/, ""),
      siteUrl: process.env.BLACKLIST_SITE_URL?.trim() || "https://app.jsjy.asia/blacklist/",
      alertOpenIds: (process.env.BLACKLIST_ALERT_OPEN_IDS ?? "").split(",").map((id) => id.trim()).filter((id) => id.startsWith("ou_")),
    },
    now: () => Date.now(),
    log: (message) => console.log("[blacklist-api]", message),
  };
  return deps;
}

async function findAdmin(uid: string): Promise<AdminRow | undefined> {
  const base = `https://${requireEnv("CLOUDBASE_ENV_ID")}.api.tcloudbasegateway.com/v1/rdb/rest`;
  const search = new URLSearchParams({ select: "display_name,email,role", user_id: `eq.${uid}`, active: "eq.true" });
  const response = await fetch(`${base}/feedback_admins?${search}`, {
    headers: { authorization: `Bearer ${requireEnv("CLOUDBASE_API_KEY")}`, accept: "application/json", "accept-profile": "public" },
  });
  if (!response.ok) throw new Error(`读取管理员名单失败：HTTP ${response.status}`);
  return ((await response.json()) as AdminRow[])[0];
}

export const main = createHandler({
  currentUid: () => {
    try {
      const user = app.auth().getUserInfo();
      return user?.isAnonymous ? undefined : user?.uid || undefined;
    } catch {
      return undefined;
    }
  },
  findAdmin,
  internalKey: process.env.BLACKLIST_INTERNAL_KEY?.trim(),
  service,
  log: (message) => console.error("[blacklist-api]", message),
});
