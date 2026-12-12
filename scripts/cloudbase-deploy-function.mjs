/**
 * 部署 CloudBase 云函数的唯一入口（各模块 scripts/deploy-*.mjs 都调这里，.github/lint/check_rules.sh 禁止别处直接 `tcb fn deploy`）。
 *
 * 部署前先下载线上版本，和这次打好的包比「功能清单」：线上有、新包没有的，就拒绝部署。
 * 起因：2026-12-04 从主目录部署 feedback-api，主目录没合并 feat/planner-eval，
 * 把线上的规划评价整块覆盖掉，/planner-eval/ 飞书登录死循环。同一个函数从不同工作区部署，后一次会悄悄抹掉前一次上线的功能。
 *
 * 功能清单：
 * - Node 函数（index.js，esbuild 不压缩、保留 `// 源文件路径` 注释）：自己代码的源文件 + `case "…":` / `action|path === "…"` / `path.startsWith("…")` 分支（正则路由认不出）；
 * - Python 函数（*.py）：文件名 + 顶层 def。
 * 确实要下线某些功能时，按提示把清单项写进 DEPLOY_ALLOW_DROP（逗号分隔）。
 * 没用这个脚本的旧工作区：本机装 scripts/install-tcb-guard.sh 后，它们直接调 tcb 部署会被拦。
 * 部署前还要求代码是最新的 origin/main 且没有未提交改动（deploy-preflight.mjs），旧代码覆盖新代码的情况因此也拦得住。
 * 守不住的：静态网页没在 deploy:web 前加 deploy-preflight 的模块；没装守卫的电脑。
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { assertOnMain } from "./deploy-preflight.mjs";

/** 从 esbuild 包里取功能清单：`file:源文件`、`case:分支名`。第三方依赖（node_modules）不算。 */
export function capabilities(bundle) {
  const found = new Set();
  // split 带捕获组：[包头, 路径1, 代码1, 路径2, 代码2, …]
  const parts = bundle.split(/^\/\/ (\S+\.(?:[cm]?[jt]sx?|json))$/m);
  for (let i = 1; i < parts.length; i += 2) {
    if (parts[i].includes("node_modules/")) continue;
    // esbuild 的路径相对于打包时的工作目录，只留 src/ 或 functions/ 起的部分，换个目录打包也对得上
    found.add(`file:${/(?:^|\/)((?:src|functions)\/.*)$/.exec(parts[i])?.[1] ?? parts[i]}`);
    for (const match of parts[i + 1].matchAll(/\bcase\s+"([^"\n]+)":/g)) found.add(`case:${match[1]}`);
    for (const match of parts[i + 1].matchAll(/\b(?:action|path|pathname)\s*===\s*"([^"\n]+)"/g)) found.add(`case:${match[1]}`);
    for (const match of parts[i + 1].matchAll(/\b(?:action|path|pathname)\.startsWith\("([^"\n]+)"\)/g)) found.add(`case:${match[1]}*`);
  }
  return found;
}

/** Python 函数的清单：`file:文件名`、`def:顶层函数名`。 */
export function pythonCapabilities(fileName, source) {
  return new Set([`file:${fileName}`, ...[...source.matchAll(/^def (\w+)\(/gm)].map((match) => `def:${match[1]}`)]);
}

/** 一个函数目录（本地 dist-functions/<name> 或下载下来的线上代码）的功能清单。 */
export function directoryCapabilities(dir) {
  const found = new Set();
  for (const file of readdirSync(dir)) {
    if (file === "index.js") for (const item of capabilities(readFileSync(join(dir, file), "utf8"))) found.add(item);
    else if (file.endsWith(".py")) for (const item of pythonCapabilities(file, readFileSync(join(dir, file), "utf8"))) found.add(item);
  }
  return found;
}

/** tcb 说的正是这个函数不存在（@cloudbase/cli 的固定报错「Cloud function [name] does not exist!」，整句匹配）。 */
export function isMissingFunction(output, name) {
  return output.split("\n").some((line) => line.replace(/^\W*/, "").trim() === `Cloud function [${name}] does not exist!`);
}

/** 线上有、新包没有、也没被 allowDrop 放行的清单项。 */
export function droppedCapabilities(live, next, allowDrop = []) {
  const allowed = new Set(allowDrop);
  return [...live].filter((item) => !next.has(item) && !allowed.has(item)).sort();
}

export function parseAllowDrop(value) {
  return (value ?? "").split(",").map((item) => item.trim()).filter(Boolean);
}

export function assertNothingDropped({ root, name, envId }) {
  const local = resolve(root, "dist-functions", name);
  if (!existsSync(local)) throw new Error(`没找到打包产物 ${local}，先打包再部署`);
  const next = directoryCapabilities(local);
  if (next.size === 0) throw new Error(`${local} 里认不出功能清单（被压缩过？），没法和线上比对`);
  const dir = mkdtempSync(join(tmpdir(), `${name}-live-`));
  try {
    try {
      execFileSync("tcb", ["fn", "code", "download", name, join(dir, "live"), "-e", envId], { stdio: "pipe", encoding: "utf8" });
    } catch (cause) {
      const output = `${cause.stdout ?? ""}${cause.stderr ?? ""}`;
      // 只有「线上还没有这个函数」才算第一次部署；网络、登录失败一律停下
      if (isMissingFunction(output, name)) {
        console.log(`${name}：线上还没有这个函数，第一次部署，不比对`);
        return;
      }
      throw new Error(`下载线上 ${name} 失败，没法确认这次部署不会覆盖掉线上功能。先确认 tcb 已登录（! tcb login）。\n${output || cause.message}`);
    }
    const live = directoryCapabilities(join(dir, "live"));
    // 清单为空 = 线上包被压缩过或换了语言，比不出来；别当作「什么都没少」放行
    if (live.size === 0) throw new Error(`线上 ${name} 的代码里认不出功能清单，没法比对；请人工确认后再部署`);
    const dropped = droppedCapabilities(live, next, parseAllowDrop(process.env.DEPLOY_ALLOW_DROP));
    if (dropped.length === 0) {
      console.log(`${name}：线上已有的功能新包都有，继续部署`);
      return;
    }
    throw new Error(
      `线上 ${name} 有、这次的包里没有：\n${dropped.map((item) => `  - ${item}`).join("\n")}\n\n` +
        "多半是在没合并这些功能的工作区里部署，部署下去会把它们从线上抹掉。先把带这些功能的分支或改动合进来再部署。\n" +
        `确认这些功能就是要下线（或只是改名、挪文件），带上：\n  DEPLOY_ALLOW_DROP='${dropped.join(",")}'`,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** 先比对线上功能，再 `tcb fn deploy`。configFile 是各模块合成好的 cloudbaserc（里面有 envId）。 */
export function deployFunction({ root, name, configFile }) {
  const { envId } = JSON.parse(readFileSync(configFile, "utf8"));
  if (!envId) throw new Error(`${configFile} 里没有 envId`);
  try {
    assertOnMain(root);
  } catch (cause) {
    console.error(`\n✗ 不部署 ${name}：${cause.message}\n`);
    process.exit(1);
  }
  // 同一台机器上两个工作区同时部署同一个函数，会各自和同一份旧线上比对后互相覆盖：用所有工作区共用的 git 目录加锁
  const gitDir = execFileSync("git", ["rev-parse", "--git-common-dir"], { cwd: root, encoding: "utf8" }).trim();
  const lock = resolve(root, gitDir, `deploy-${envId}-${name}.lock`);
  try {
    writeFileSync(lock, `${process.pid}\n`, { flag: "wx" });
  } catch (cause) {
    if (cause.code !== "EEXIST") throw cause;
    console.error(`\n✗ 不部署 ${name}：另一个部署正在进行（${lock}）。确认没有别的部署在跑，删掉这个文件再试。\n`);
    process.exit(1);
  }
  try {
    assertNothingDropped({ root, name, envId });
    // scripts/install-tcb-guard.sh 装的守卫只放行带这个标记的 fn deploy
    execFileSync("tcb", ["fn", "deploy", name, "--force", "--config-file", configFile], { cwd: root, stdio: "inherit", env: { ...process.env, JINGSHI_DEPLOY_GUARD: "1" } });
  } catch (cause) {
    rmSync(lock, { force: true });
    console.error(`\n✗ 不部署 ${name}：${cause.message}\n`);
    process.exit(1);
  }
  rmSync(lock, { force: true });
}
