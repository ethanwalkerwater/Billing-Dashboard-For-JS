import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { capabilities, directoryCapabilities, droppedCapabilities, isMissingFunction, parseAllowDrop } from "./cloudbase-deploy-function.mjs";

const bundle = (...modules) => ["\"use strict\";", "// ../../node_modules/sdk/index.js", 'switch (x) { case "object": break; }', ...modules].join("\n");
const live = capabilities(
  bundle(
    "// functions/feedback-api/index.ts",
    'if (event.action === "bind-feishu") {}\nswitch (event.action) { case "sync-tasks": break; }',
    "// ../../.worktrees/x/apps/course-feedback-tracker/src/server/planner-eval/access.ts",
    'switch (event.action) { case "planner-eval-sync": break; }\nif (path.startsWith("/admin/")) {}',
  ),
);
// 2026-12-04 的样子：主目录没合并规划评价
const withoutPlanner = capabilities(
  bundle("// functions/feedback-api/index.ts", 'if (event.action === "bind-feishu") {}\nswitch (event.action) { case "sync-tasks": case "publish-scores": break; }'),
);

test("取自己代码的源文件和分支，不算第三方依赖", () => {
  assert.deepEqual([...live].sort(), [
    "case:/admin/*",
    "case:bind-feishu",
    "case:planner-eval-sync",
    "case:sync-tasks",
    "file:functions/feedback-api/index.ts",
    "file:src/server/planner-eval/access.ts",
  ]);
});

test("新包少了线上的功能就报出来；只多不少不报", () => {
  assert.deepEqual(droppedCapabilities(live, withoutPlanner), ["case:/admin/*", "case:planner-eval-sync", "file:src/server/planner-eval/access.ts"]);
  assert.deepEqual(droppedCapabilities(withoutPlanner, live), ["case:publish-scores"]);
  assert.deepEqual(droppedCapabilities(live, live), []);
});

test("DEPLOY_ALLOW_DROP 只放行写明的项", () => {
  const allow = parseAllowDrop(" case:planner-eval-sync , case:/admin/*");
  assert.deepEqual(droppedCapabilities(live, withoutPlanner, allow), ["file:src/server/planner-eval/access.ts"]);
});

test("没有源文件注释（压缩过）的包清单为空（部署时会拒绝而不是放行）", () => {
  assert.deepEqual([...capabilities('case "a": break;')], []);
});

test("Python 函数按文件名和顶层 def 比", () => {
  const dir = mkdtempSync(join(tmpdir(), "guard-test-"));
  try {
    writeFileSync(join(dir, "index.py"), "def main_handler(event, context):\n    def inner():\n        pass\n");
    writeFileSync(join(dir, "monthly_teacher_feedback.py"), "def generate_monthly_feedback_report(x):\n    pass\n");
    assert.deepEqual([...directoryCapabilities(dir)].sort(), [
      "def:generate_monthly_feedback_report",
      "def:main_handler",
      "file:index.py",
      "file:monthly_teacher_feedback.py",
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("只有 tcb 整句说这个函数不存在，才算第一次部署", () => {
  assert.equal(isMissingFunction("✖ Cloud function [feedback-api] does not exist!\n\nUse tcb fn list command", "feedback-api"), true);
  assert.equal(isMissingFunction("✖ Cloud function [other] does not exist!", "feedback-api"), false);
  assert.equal(isMissingFunction("✖ Cloud function [old-feedback-api] does not exist!", "feedback-api"), false);
  assert.equal(isMissingFunction("下载 [feedback-api]\nEnvironment does not exist", "feedback-api"), false);
  assert.equal(isMissingFunction("云函数 old-feedback-api 不存在", "feedback-api"), false);
  assert.equal(isMissingFunction("登录态失效，请重新登录", "feedback-api"), false);
});

test("tcb 守卫：本仓库里不经部署入口的 fn deploy 被拦，其余照常，可还原", () => {
  const bin = mkdtempSync(join(tmpdir(), "tcb-guard-"));
  const outside = mkdtempSync(join(tmpdir(), "tcb-guard-outside-"));
  try {
    writeFileSync(join(bin, "real-tcb"), '#!/bin/sh\necho "REAL $*"\n', { mode: 0o755 });
    symlinkSync("real-tcb", join(bin, "tcb"));
    const env = { ...process.env, TCB_GUARD_BIN_DIR: bin };
    execFileSync("bash", ["scripts/install-tcb-guard.sh"], { env, stdio: "pipe" });
    const run = (args, extra = {}, cwd = process.cwd()) => spawnSync(join(bin, "tcb"), args, { cwd, env: { ...process.env, ...extra }, encoding: "utf8" });
    // 旧工作区的写法：直接 tcb fn deploy
    assert.equal(run(["fn", "deploy", "feedback-api", "--force"]).status, 1);
    assert.equal(run(["functions", "code", "update", "feedback-api"]).status, 1);
    assert.equal(run(["fn", "deploy", "feedback-api"], { JINGSHI_DEPLOY_GUARD: "1" }).stdout, "REAL fn deploy feedback-api\n");
    assert.equal(run(["fn", "list"]).stdout, "REAL fn list\n");
    assert.equal(run(["fn", "deploy", "x"], {}, outside).stdout, "REAL fn deploy x\n");
    // 重装不会套两层；还原回原来的链接
    execFileSync("bash", ["scripts/install-tcb-guard.sh"], { env, stdio: "pipe" });
    assert.equal(run(["fn", "deploy", "x"], { JINGSHI_DEPLOY_GUARD: "1" }).stdout, "REAL fn deploy x\n");
    execFileSync("bash", ["scripts/install-tcb-guard.sh", "--uninstall"], { env, stdio: "pipe" });
    assert.equal(run(["fn", "deploy", "x"]).stdout, "REAL fn deploy x\n");
  } finally {
    rmSync(bin, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("tcb 守卫安装器：入口是普通文件时什么都不改", () => {
  const bin = mkdtempSync(join(tmpdir(), "tcb-guard-plain-"));
  try {
    writeFileSync(join(bin, "real-cloudbase"), "#!/bin/sh\n", { mode: 0o755 });
    symlinkSync("real-cloudbase", join(bin, "cloudbase"));
    writeFileSync(join(bin, "tcb"), '#!/bin/sh\necho "PLAIN $*"\n', { mode: 0o755 });
    const result = spawnSync("bash", ["scripts/install-tcb-guard.sh"], { env: { ...process.env, TCB_GUARD_BIN_DIR: bin }, encoding: "utf8" });
    assert.equal(result.status, 1);
    assert.equal(readFileSync(join(bin, "tcb"), "utf8"), '#!/bin/sh\necho "PLAIN $*"\n');
    assert.equal(readlinkSync(join(bin, "cloudbase")), "real-cloudbase");
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
});
