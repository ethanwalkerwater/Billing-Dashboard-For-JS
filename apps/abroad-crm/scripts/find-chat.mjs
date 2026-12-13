/** 列出「排课机器人」所在的飞书群（chat_id 和群名），用来填 server.env 的 DIGEST_CHAT_ID。只读。 */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const env = Object.fromEntries(readFileSync(resolve(root, "server.env"), "utf8").split("\n")
  .filter((l) => l.includes("=") && !l.trim().startsWith("#")).map((l) => [l.slice(0, l.indexOf("=")).trim(), l.slice(l.indexOf("=") + 1).trim()]));

const auth = await fetch("https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal", {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ app_id: env.FEISHU_APP_ID, app_secret: env.FEISHU_APP_SECRET }),
}).then((r) => r.json());
if (!auth.tenant_access_token) throw new Error(`飞书鉴权失败：${auth.msg}`);
const body = await fetch("https://open.feishu.cn/open-apis/im/v1/chats?page_size=100", { headers: { authorization: `Bearer ${auth.tenant_access_token}` } }).then((r) => r.json());
const chats = body.data?.items ?? [];
if (!chats.length) console.log("机器人还不在任何群里：先在群设置里添加「排课机器人」");
for (const c of chats) console.log(`${c.chat_id}\t${c.name}`);
