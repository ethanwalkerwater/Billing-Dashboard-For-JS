import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";

import { loginIdentity } from "../src/server/planner-eval/access";
import { courseFeedbackVerdict } from "../src/web/course-feedback-verdict";

/**
 * 网页调用的每个云函数 action，云函数里都得有对应分支。
 * 防的是「只合了一半」：网页带上了新功能、云函数没带（或反过来被别的工作区覆盖），上线后点了没反应。
 * 2026-12-04 规划评价登录死循环就是 feedback-api 少了规划评价代码；跨工作区的覆盖由部署脚本拦（scripts/cloudbase-deploy-function.mjs）。
 */
const root = resolve(import.meta.dirname, "..");

function files(dir: string, pattern: RegExp): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return files(path, pattern);
    return pattern.test(entry.name) ? [path] : [];
  });
}

const functionSource = (name: string) => files(join(root, "functions", name), /\.ts$/).map((path) => readFileSync(path, "utf8")).join("\n");

test("网页调用的云函数 action 在云函数里都有分支", () => {
  const handled = new Map<string, string>();
  const missing: string[] = [];
  for (const path of files(join(root, "src"), /\.tsx?$/)) {
    for (const line of readFileSync(path, "utf8").split("\n")) {
      const action = /\baction: "([a-z0-9-]+)"/.exec(line)?.[1];
      if (!action) continue;
      // 同一行写了 name: "xxx-api" 就是调别的函数，否则是 callFeedbackApi / feedback-api
      const fn = /\bname: "([a-z0-9-]+)"/.exec(line)?.[1] ?? "feedback-api";
      if (!handled.has(fn)) handled.set(fn, functionSource(fn));
      if (!new RegExp(`(case|===)\\s*"${action}"`).test(handled.get(fn)!)) missing.push(`${path.slice(root.length + 1)} → ${fn}: ${action}`);
    }
  }
  assert.deepEqual(missing, []);
});

test("规划评价网页要的 pe_ 身份，feedback-api 的飞书回调会发", () => {
  const app = readFileSync(join(root, "src/PlannerEvalApp.tsx"), "utf8");
  const api = functionSource("feedback-api");
  assert.match(app, /startsWith\("pe_"\)/);
  // 回调按 loginIdentity 签票（它的行为在下面单测），不能绕开它
  assert.match(api, /const identity = loginIdentity\(state\.next, user\.openId\)/);
  // 签票只认 loginIdentity 给的 uid：除了 createTicket 自己的定义（和里面的 SDK 调用 .createTicket），所有调用都只能传 identity.uid
  assert.deepEqual([...new Set([...api.matchAll(/(?<!\.)createTicket\(([^)]*)\)/g)].map((m) => m[1]))].sort(), ["identity.uid", "uid: string"]);
  const planner = loginIdentity("https://app.jsjy.asia/planner-eval/", "ou_x");
  assert.equal(planner.plannerEval, true);
  assert.match(planner.uid, /^pe_/);
  const feedback = loginIdentity("https://app.jsjy.asia/feedback/", "ou_x");
  assert.equal(feedback.plannerEval, false);
  assert.match(feedback.uid, /^fs_/);
});

test("授课反馈准入：只有查到 true 才进；SDK 把 false 变成 {} 也算没权限；查询失败提示重试", async () => {
  const denied = "这个飞书账号只开通了规划服务评价，没有授课反馈权限。";
  const retry = "暂时查不到你的授课反馈权限，请刷新重试。";
  assert.equal(await courseFeedbackVerdict(async () => ({ data: true, error: null })), null);
  assert.equal(await courseFeedbackVerdict(async () => ({ data: false, error: null })), denied);
  assert.equal(await courseFeedbackVerdict(async () => ({ data: {}, error: null })), denied);
  assert.equal(await courseFeedbackVerdict(async () => ({ data: null, error: { message: "offline" } })), retry);
  assert.equal(await courseFeedbackVerdict(async () => { throw new Error("network"); }), retry);
  assert.equal(await courseFeedbackVerdict(() => undefined), retry);
});
