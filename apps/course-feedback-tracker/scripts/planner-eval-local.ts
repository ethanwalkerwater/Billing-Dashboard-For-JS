/**
 * 本机跑规划评价写操作（不部署云函数）：直连线上 PostgREST（service_role）+ 飞书只读拉答卷。
 *
 * 用法（在 apps/course-feedback-tracker，先有 server.env）：
 *   PATH=/opt/homebrew/bin:$PATH npx tsx scripts/planner-eval-local.ts verify
 *   PATH=/opt/homebrew/bin:$PATH npx tsx scripts/planner-eval-local.ts generate --month 2099-01
 *   PATH=/opt/homebrew/bin:$PATH npx tsx scripts/planner-eval-local.ts sync --month 2099-01
 *   PATH=/opt/homebrew/bin:$PATH npx tsx scripts/planner-eval-local.ts mark-sent --task pe_… --side parent
 *   PATH=/opt/homebrew/bin:$PATH npx tsx scripts/planner-eval-local.ts bind --response rec… --task pe_… --side parent
 *   PATH=/opt/homebrew/bin:$PATH npx tsx scripts/planner-eval-local.ts set-tag --response rec… --tag 表扬
 *
 * 环境变量见 server.env.example「规划评价」段；评价月默认 2099-01（隔离测试月）。
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { handlePlannerEvalAction } from "../functions/feedback-api/planner-eval";
import { createServiceDb } from "../functions/feedback-api/service-db";
import { FeishuClient } from "../src/server/feishu/client";
import type { FeishuConfig } from "../src/server/feishu/config";
import type { PlannerEvalFormSide } from "../src/server/planner-eval/types";

const APP = resolve(import.meta.dirname, "..");
const CLOUDBASE_ENV = "jingshi-test-d5gp401i44a0fa7a7";

function loadEnvFile(path: string) {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    throw new Error(`读不到 ${path}；请从主工作区复制或软链 server.env`);
  }
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const i = trimmed.indexOf("=");
    if (i < 0) continue;
    const key = trimmed.slice(0, i).trim();
    const value = trimmed.slice(i + 1).trim();
    if (!(key in process.env)) process.env[key] = value;
  }
}

function env(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`缺少环境变量 ${name}`);
  return value;
}

function envOpt(name: string, fallback: string): string {
  return process.env[name]?.trim() || fallback;
}

function parseArgs(argv: string[]) {
  const out: Record<string, string> = { _: argv[0] ?? "" };
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const val = argv[i + 1] && !argv[i + 1]!.startsWith("--") ? argv[++i]! : "1";
      out[key] = val;
    }
  }
  return out;
}

async function restGet(path: string, token: string) {
  const envId = env("CLOUDBASE_ENV_ID");
  const url = `https://${envId}.api.tcloudbasegateway.com/v1/rdb/rest/${path}`;
  const response = await fetch(url, {
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/json",
      "accept-profile": "public",
    },
  });
  const text = await response.text();
  return { status: response.status, body: text };
}

async function verifyTables() {
  const apiKey = env("CLOUDBASE_API_KEY");
  const service = await restGet("planner_eval_tasks?select=task_id&limit=1", apiKey);
  console.log("[verify] service_role GET planner_eval_tasks →", service.status, service.body.slice(0, 200));
  if (service.status !== 200) throw new Error(`期望 200，实际 ${service.status}`);
  const parsed = JSON.parse(service.body || "[]") as unknown[];
  if (!Array.isArray(parsed)) throw new Error("期望 JSON 数组");
  console.log("[verify] 行数", parsed.length, parsed.length === 0 ? "(空数组，符合建表后初态)" : "");

  // js-sdk 自定义登录在 Node 会挂起；用 tcb SQL 模拟 authenticated JWT（auth.uid / RLS 同源）
  const nonsuper = process.env.PLANNER_EVAL_VERIFY_NONSUPER_UID?.trim()
    || (() => { throw new Error("verify 需要 PLANNER_EVAL_VERIFY_NONSUPER_UID：一个非超管的员工 user_id（公开仓库不写死）"); })();
  const probeId = "test_rls_pe_verify";
  const setup = `
insert into public.planner_eval_tasks (
  task_id, eval_month, student_id, student_name, planner_user_id, planner_name
) values (
  '${probeId}', '2099-01', '00000000-0000-4000-8000-000000000099',
  'test_rls_student', '${nonsuper}', 'test_rls_planner'
) on conflict (task_id) do nothing;
`;
  const asRole = (uid: string) => `
begin;
select set_config('request.jwt.claim.sub', '${uid}', true);
select set_config('request.jwt.claim.role', 'authenticated', true);
set local role authenticated;
select json_build_object(
  'uid', auth.uid(),
  'is_super', public.planning_is_super(),
  'n', (select count(*)::int from public.planner_eval_tasks where task_id = '${probeId}')
)::text as evidence;
commit;
`;
  const cleanup = `delete from public.planner_eval_tasks where task_id = '${probeId}';`;

  runTcbSql(setup);
  const nonsuperOut = runTcbSql(asRole(nonsuper));
  console.log("[verify] nonsuper RLS →", nonsuperOut.match(/\{[^}]+\}/)?.[0] ?? nonsuperOut.slice(-200));
  if (!/"is_super"\s*:\s*false/.test(nonsuperOut) || !/"n"\s*:\s*0/.test(nonsuperOut)) {
    runTcbSql(cleanup);
    throw new Error(`非超管应 is_super=false 且 n=0，实际：${nonsuperOut.slice(-300)}`);
  }
  const superUid = process.env.PLANNER_EVAL_ACTOR_UID?.trim() || "fs_s6c1g-u1zz4NuKw7ioqiFl18";
  const superOut = runTcbSql(asRole(superUid));
  console.log("[verify] super RLS →", superOut.match(/\{[^}]+\}/)?.[0] ?? superOut.slice(-200));
  if (!/"is_super"\s*:\s*true/.test(superOut) || !/"n"\s*:\s*1/.test(superOut)) {
    runTcbSql(cleanup);
    throw new Error(`超管应 is_super=true 且 n=1，实际：${superOut.slice(-300)}`);
  }
  runTcbSql(cleanup);
  const after = await restGet("planner_eval_tasks?select=task_id&limit=1", apiKey);
  console.log("[verify] cleanup GET →", after.status, after.body.slice(0, 80));
  console.log("[verify] 非超管 RLS 无数据、超管可见、探针已删 ✓");
}

function runTcbSql(sql: string): string {
  const run = spawnSync(
    "tcb",
    ["db", "execute", "-e", CLOUDBASE_ENV, "--sql", sql],
    { encoding: "utf8", env: { ...process.env, PATH: `/opt/homebrew/bin:${process.env.PATH ?? ""}` } },
  );
  const out = `${run.stdout ?? ""}${run.stderr ?? ""}`;
  if (run.status !== 0) throw new Error(`tcb db execute 失败：${out.slice(-400)}`);
  return out;
}

function feishuBundle(): { client: FeishuClient; config: FeishuConfig } {
  // sync 只要 FeishuClient；config 形状满足类型即可（本地不走反馈表）
  const client = new FeishuClient({ appId: env("FEISHU_APP_ID"), appSecret: env("FEISHU_APP_SECRET") });
  const config = {
    appId: env("FEISHU_APP_ID"),
    appSecret: env("FEISHU_APP_SECRET"),
    scheduleAppToken: "",
    scheduleTableId: "",
    studentTableId: "",
    feedbackAppToken: "",
    responseTableId: "",
    formUrl: "",
  } as FeishuConfig;
  return { client, config };
}

async function runAction(args: Record<string, string>) {
  const actor = env("PLANNER_EVAL_ACTOR_UID");
  process.env.PLANNER_EVAL_APP_TOKEN = envOpt("PLANNER_EVAL_APP_TOKEN", "JMA7bLA4XajYVescNHRcndHGnLd");
  process.env.PLANNER_EVAL_PARENT_TABLE_ID = envOpt("PLANNER_EVAL_PARENT_TABLE_ID", "tbl3uMQPT80abb4x");
  process.env.PLANNER_EVAL_STUDENT_TABLE_ID = envOpt("PLANNER_EVAL_STUDENT_TABLE_ID", "tbl4K1MmTKTUc0BK");

  const db = createServiceDb({ envId: env("CLOUDBASE_ENV_ID"), apiKey: env("CLOUDBASE_API_KEY") });
  const month = args.month ?? "2099-01";
  const cmd = args._;
  const actionMap: Record<string, string> = {
    generate: "planner-eval-generate",
    sync: "planner-eval-sync",
    "mark-sent": "planner-eval-mark-sent",
    bind: "planner-eval-bind",
    "set-tag": "planner-eval-set-tag",
  };
  const action = actionMap[cmd];
  if (!action) throw new Error(`未知命令 ${cmd}`);

  const event = {
    action,
    evalMonth: month,
    taskId: args.task,
    formSide: args.side as PlannerEvalFormSide | undefined,
    responseRecordId: args.response,
    tagPrimary: args.tag,
    tagSecondary: args["tag2"] ?? null,
  };

  const result = await handlePlannerEvalAction(
    {
      db,
      getUid: () => actor,
      feishu: feishuBundle,
      env,
    },
    event,
  );
  console.log(JSON.stringify(result, null, 2));
}

async function main() {
  loadEnvFile(resolve(APP, "server.env"));
  const args = parseArgs(process.argv.slice(2));
  const cmd = args._;
  if (!cmd || cmd === "help") {
    console.log(`用法:
  npx tsx scripts/planner-eval-local.ts verify
  npx tsx scripts/planner-eval-local.ts generate|sync [--month 2099-01]
  npx tsx scripts/planner-eval-local.ts mark-sent --task <id> --side parent|student
  npx tsx scripts/planner-eval-local.ts bind --response <id> --task <id> --side parent|student
  npx tsx scripts/planner-eval-local.ts set-tag --response <id> --tag 表扬`);
    process.exit(cmd ? 0 : 1);
  }
  if (cmd === "verify") await verifyTables();
  else await runAction(args);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
