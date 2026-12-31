/**
 * 部署 feedback-api。
 *
 * CloudBase CLI 只能在 cloudbaserc 里带函数环境变量，所以这里把仓库里不含密钥的
 * cloudbaserc.json 和本地 server.env 合成一份 cloudbaserc.local.json（已 gitignore）再部署。
 * 飞书 App Secret 和 PUBLIC_TOKEN_PEPPER 因此永远不会进 Git。
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { deployFunction } from "../../../scripts/cloudbase-deploy-function.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const envFile = resolve(root, "server.env");
const generated = resolve(root, "cloudbaserc.local.json");

if (!existsSync(envFile)) {
  console.error(
    `找不到 ${envFile}\n请先复制 server.env.example 为 server.env，填入飞书 App Secret 和 PUBLIC_TOKEN_PEPPER。`,
  );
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

// 飞书登录要签 CloudBase 自定义登录 ticket：控制台「身份认证 → 自定义登录」下载的私钥文件，
// 在 server.env 里写 CLOUDBASE_LOGIN_KEY_FILE=文件路径，这里读出来转成 base64 注入函数环境变量
// （直接放 JSON 字符串，tcb CLI 会把它当对象解析，CreateFunction 报「Value 应为 string」）。
if (envVariables.CLOUDBASE_LOGIN_KEY_FILE) {
  const key = JSON.parse(readFileSync(resolve(root, envVariables.CLOUDBASE_LOGIN_KEY_FILE), "utf8"));
  envVariables.CLOUDBASE_LOGIN_KEY = Buffer.from(JSON.stringify(key)).toString("base64");
  delete envVariables.CLOUDBASE_LOGIN_KEY_FILE;
}

const required = [
  "FEISHU_APP_ID",
  "FEISHU_APP_SECRET",
  "PUBLIC_TOKEN_PEPPER",
  "FEISHU_SCHEDULE_APP_TOKEN",
  "FEISHU_SCHEDULE_TABLE_ID",
  "FEISHU_STUDENT_TABLE_ID",
  "FEISHU_FEEDBACK_APP_TOKEN",
  "FEISHU_RESPONSE_TABLE_ID",
  "FEISHU_FORM_URL",
  "CLOUDBASE_ENV_ID",
  "CLOUDBASE_API_KEY",
  "FEISHU_LOGIN_BASE_URL",
  "CLOUDBASE_LOGIN_KEY",
  // 规划评价同步要读的飞书表（缺了登录照样成功，点「同步」才报错）
  "PLANNER_EVAL_APP_TOKEN",
  "PLANNER_EVAL_PARENT_TABLE_ID",
  "PLANNER_EVAL_STUDENT_TABLE_ID",
];
const missing = required.filter((key) => !envVariables[key]);
// 排课黑名单转发：配了内部密钥就必须够长、而且要有验签，不然转发会被静默跳过或被伪造
if (envVariables.BLACKLIST_INTERNAL_KEY && (envVariables.BLACKLIST_INTERNAL_KEY.length < 32 || !envVariables.FEISHU_EVENT_ENCRYPT_KEY)) {
  console.error("BLACKLIST_INTERNAL_KEY 要 32 位以上，并且要配 FEISHU_EVENT_ENCRYPT_KEY（只有它能证明事件是飞书发的）");
  process.exit(1);
}
if (envVariables.SCHEDULE_INTERNAL_KEY && (envVariables.SCHEDULE_INTERNAL_KEY.length < 32 || !envVariables.FEISHU_EVENT_ENCRYPT_KEY)) {
  console.error("SCHEDULE_INTERNAL_KEY 要 32 位以上，并且要配 FEISHU_EVENT_ENCRYPT_KEY");
  process.exit(1);
}
if (missing.length > 0) {
  console.error(`server.env 缺少：${missing.join("、")}`);
  process.exit(1);
}
if (envVariables.PUBLIC_TOKEN_PEPPER.length < 32) {
  console.error("PUBLIC_TOKEN_PEPPER 至少 32 个字符");
  process.exit(1);
}

const config = JSON.parse(readFileSync(resolve(root, "cloudbaserc.json"), "utf8"));
// 只有 feedback-api 需要密钥；feedback-score 是纯计算，不给它任何环境变量。
config.functions = config.functions.map((fn) => (fn.name === "feedback-api" ? { ...fn, envVariables } : fn));
delete config.framework;
writeFileSync(generated, `${JSON.stringify(config, null, 2)}\n`);

for (const name of process.argv.slice(2).length > 0 ? process.argv.slice(2) : ["feedback-api", "feedback-score"]) {
  deployFunction({ root, name, configFile: generated });
}
