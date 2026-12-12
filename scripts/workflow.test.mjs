import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readlinkSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { deployBlockers } from "./deploy-preflight.mjs";
import { linkInto, linkTargets, validName } from "./task.mjs";

test("工作区名字：小写字母、数字、-", () => {
  assert.equal(validName("classroom-merge-fix"), true);
  assert.equal(validName("Classroom"), false);
  assert.equal(validName("a/b"), false);
  assert.equal(validName(undefined), false);
});

test("密钥和本地数据链接进工作区：只链接存在的、模块目录在工作区里也有的、不覆盖已有文件", () => {
  const main = mkdtempSync(join(tmpdir(), "task-main-"));
  const wt = mkdtempSync(join(tmpdir(), "task-wt-"));
  try {
    for (const dir of ["data/local", "apps/a", "apps/b", "outputs"]) mkdirSync(join(main, dir), { recursive: true });
    for (const file of ["apps/a/server.env", "apps/a/cancel.env", "apps/a/cloudbaserc.local.json", "apps/a/tcb_custom_login.json", "apps/a/server.env.example", "apps/a/index.ts", "apps/b/.env"]) writeFileSync(join(main, file), "x");
    assert.deepEqual(linkTargets(main).sort(), ["apps/a/cancel.env", "apps/a/cloudbaserc.local.json", "apps/a/server.env", "apps/a/tcb_custom_login.json", "apps/b/.env", "data/local", "outputs"]);
    mkdirSync(join(wt, "apps/a"), { recursive: true });
    mkdirSync(join(wt, "data"));
    writeFileSync(join(wt, "apps/a/cancel.env"), "own");
    const made = linkInto(main, wt).sort();
    // apps/b 在这个分支上还没有；cancel.env 工作区自己有
    assert.deepEqual(made, ["apps/a/cloudbaserc.local.json", "apps/a/server.env", "apps/a/tcb_custom_login.json", "data/local", "outputs"]);
    assert.equal(realpathSync(join(wt, "apps/a/server.env")), realpathSync(join(main, "apps/a/server.env")));
    assert.ok(!readlinkSync(join(wt, "data/local")).startsWith("/"), "用相对链接");
    assert.equal(existsSync(join(wt, "apps/b")), false);
    assert.deepEqual(linkInto(main, wt), [], "再跑一次不重复建");
  } finally {
    rmSync(main, { recursive: true, force: true });
    rmSync(wt, { recursive: true, force: true });
  }
});

test("只从最新 main 部署", () => {
  assert.deepEqual(deployBlockers({ dirty: "", head: "abc1234", main: "abc1234" }), []);
  const [dirty] = deployBlockers({ dirty: " M apps/x/index.ts", head: "abc1234", main: "abc1234" });
  assert.match(dirty, /没提交的改动/);
  const [behind] = deployBlockers({ dirty: "", head: "aaaaaaa", main: "bbbbbbb" });
  assert.match(behind, /不是最新的 origin\/main/);
});

test("主目录改代码被拦，工作区和本机记录放行", () => {
  const root = mkdtempSync(join(tmpdir(), "guard-"));
  const hook = join(process.cwd(), "scripts/agent-hooks/main_checkout_guard.py");
  const run = (file) => spawnSync("python3", [hook], { input: JSON.stringify({ tool_input: { file_path: file } }), encoding: "utf8" });
  try {
    const main = join(root, "repo");
    mkdirSync(main);
    const git = (...args) => execFileSync("git", ["-C", main, ...args], { stdio: "pipe" });
    git("init", "-q", "-b", "main");
    writeFileSync(join(main, "a.txt"), "a");
    git("add", ".");
    git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init");
    git("worktree", "add", "-q", "-b", "task/x", join(main, ".worktrees/x"));
    const blocked = run(join(main, "apps/new/file.ts"));
    assert.equal(blocked.status, 2);
    assert.match(blocked.stderr, /npm run task -- new/);
    assert.equal(run(join(main, ".team/inbox-x.html")).status, 0);
    assert.equal(run(join(main, "outputs/a/b.md")).status, 0);
    assert.equal(run(join(main, ".worktrees/x/a.txt")).status, 0);
    assert.equal(run(join(root, "outside.txt")).status, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("工作区里链接进来的本机文件全部被 .gitignore 忽略（否则 git add -A 会提交它们）", () => {
  const paths = ["data/local", "outputs", ".team", ".vercel", ".claude/settings.local.json", "apps/x/server.env", "apps/x/cancel.env", "apps/x/.env", "apps/x/.vercel", "apps/x/cloudbaserc.local.json", "apps/x/cloudbaserc.cancel.local.json", "apps/x/tcb_custom_login.json"];
  const out = execFileSync("git", ["check-ignore", "--no-index", ...paths], { encoding: "utf8" }).trim().split("\n");
  assert.deepEqual(out.sort(), [...paths].sort());
});
