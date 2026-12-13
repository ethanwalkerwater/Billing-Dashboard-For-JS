/**
 * 部署 blacklist-api：把不含密钥的 cloudbaserc.json 和本地 server.env 合成 cloudbaserc.local.json（已 gitignore）再部署。
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { deployFunction } from "../../../scripts/cloudbase-deploy-function.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const envFile = resolve(root, "server.env");
const generated = resolve(root, "cloudbaserc.local.json");

if (!existsSync(envFile)) {
  console.error(`找不到 ${envFile}，请先复制 server.env.example 为 server.env 并填入真实值。`);
  process.exit(1);
}

const envVariables = {};
for (const line of readFileSync(envFile, "utf8").split("\n")) {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith("#")) continue;
  const index = trimmed.indexOf("=");
  if (index < 1) continue;
  const value = trimmed.slice(index + 1).trim();
  if (value) envVariables[trimmed.slice(0, index).trim()] = value;
}

const required = ["FEISHU_APP_ID", "FEISHU_APP_SECRET", "FEISHU_SCHEDULE_APP_TOKEN", "FEISHU_SCHEDULE_TABLE_ID", "FEISHU_STUDENT_TABLE_ID", "BLACKLIST_APP_TOKEN", "BLACKLIST_TABLE_ID", "BLACKLIST_ALERT_TABLE_ID", "BLACKLIST_INTERNAL_KEY", "CLOUDBASE_ENV_ID", "CLOUDBASE_API_KEY"];
const missing = required.filter((key) => !envVariables[key]);
// 被拒、待核对都只靠私信让人知道：配了教务群就必须配至少一个私信对象
if (envVariables.BLACKLIST_CHAT_ID && !(envVariables.BLACKLIST_ALERT_OPEN_IDS ?? "").split(",").some((id) => id.trim().startsWith("ou_"))) {
  console.error("配了 BLACKLIST_CHAT_ID 就要配 BLACKLIST_ALERT_OPEN_IDS（至少一个 ou_ 开头的 open_id），不然提醒发不出去时没人知道");
  process.exit(1);
}
if (envVariables.BLACKLIST_INTERNAL_KEY && envVariables.BLACKLIST_INTERNAL_KEY.length < 32) {
  console.error("BLACKLIST_INTERNAL_KEY 要 32 位以上（和 feedback-api 的同一个）");
  process.exit(1);
}
if (missing.length > 0) {
  console.error(`server.env 缺少：${missing.join("、")}`);
  process.exit(1);
}

const config = JSON.parse(readFileSync(resolve(root, "cloudbaserc.json"), "utf8"));
config.functions = config.functions.map((fn) => ({ ...fn, envVariables }));
writeFileSync(generated, `${JSON.stringify(config, null, 2)}\n`);

deployFunction({ root, name: "blacklist-api", configFile: generated });
