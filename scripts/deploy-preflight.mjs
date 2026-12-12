#!/usr/bin/env node
/**
 * 部署前检查：只从最新 main 部署（docs/口径/开发流程.md「先合并再部署」）。
 * 云函数由 cloudbase-deploy-function.mjs 自动调用；网页部署在各模块 deploy:web 前面加 `node ../../scripts/deploy-preflight.mjs &&`。
 * 确实要从分支部署（先问用户）：DEPLOY_FROM_BRANCH=1，并当天合进 main。
 */
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

/** 不能部署的原因；空数组 = 可以部署。 */
export function deployBlockers({ dirty, head, main }) {
  const reasons = [];
  if (dirty) reasons.push(`有没提交的改动：\n${dirty.split("\n").map((line) => `    ${line}`).join("\n")}`);
  if (head !== main) reasons.push(`当前代码（${head.slice(0, 7)}）不是最新的 origin/main（${main.slice(0, 7)}）：先把改动合进 main，回主目录 git pull 再部署`);
  return reasons;
}

export function assertOnMain(cwd = process.cwd(), env = process.env) {
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("fetch", "--quiet", "origin", "main");
  const reasons = deployBlockers({ dirty: git("status", "--porcelain"), head: git("rev-parse", "HEAD"), main: git("rev-parse", "origin/main") });
  if (reasons.length === 0) return;
  if (env.DEPLOY_FROM_BRANCH === "1") {
    console.warn(`⚠ DEPLOY_FROM_BRANCH=1，跳过「只从 main 部署」检查：\n  - ${reasons.join("\n  - ")}\n  今天要把这些改动合进 main，否则下一次从 main 部署会把它们抹掉。`);
    return;
  }
  throw new Error(`只从最新 main 部署：\n  - ${reasons.join("\n  - ")}\n（确实要从分支部署，先问用户，再带 DEPLOY_FROM_BRANCH=1）`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    assertOnMain();
  } catch (cause) {
    console.error(`\n✗ 不部署：${cause.message}\n`);
    process.exit(1);
  }
}
