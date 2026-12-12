#!/usr/bin/env node
/**
 * 一件事一个工作区（docs/口径/开发流程.md）。在主目录或任一工作区里执行都行：
 *   npm run task -- new <模块>-<事>     从最新 origin/main 建 .worktrees/<名字>（分支 task/<名字>），链接密钥和本地数据，装依赖
 *   npm run task -- new <名字> --no-install
 *   npm run task -- done <名字>          PR 合进 main 后删工作区和分支
 *   npm run task -- list
 */
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, symlinkSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** 只在主目录有、工作区要用的本机文件：密钥、Vercel 链接、本地数据（全部已被 .gitignore 忽略）。 */
const ROOT_LINKS = ["data/local", "outputs", ".team", ".vercel", ".claude/settings.local.json"];
const MODULE_FILE = /^(\.vercel|\.env|[\w.-]+\.env|cloudbaserc[\w.-]*\.local\.json|tcb_custom_login[\w.-]*\.json)$/;

export function validName(name) {
  return typeof name === "string" && /^[a-z0-9][a-z0-9-]{1,48}$/.test(name);
}

/** 主目录里要链接进工作区的相对路径。 */
export function linkTargets(main) {
  const found = ROOT_LINKS.filter((path) => existsSync(join(main, path)));
  for (const group of ["apps", "packages"]) {
    if (!existsSync(join(main, group))) continue;
    for (const mod of readdirSync(join(main, group))) {
      const dir = join(main, group, mod);
      if (!lstatSync(dir).isDirectory()) continue;
      for (const file of readdirSync(dir)) if (MODULE_FILE.test(file)) found.push(`${group}/${mod}/${file}`);
    }
  }
  return found;
}

/** 在工作区里建链接：已有的不动，模块目录不存在（main 上还没有这个模块）就跳过。返回建了哪些。 */
export function linkInto(main, worktree) {
  const made = [];
  for (const path of linkTargets(main)) {
    const target = join(worktree, path);
    if (!existsSync(dirname(target)) || existsSync(target) || isLink(target)) continue;
    symlinkSync(relative(dirname(target), join(main, path)), target);
    made.push(path);
  }
  return made;
}

function isLink(path) {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

const git = (args, cwd) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

function mainCheckout() {
  const here = dirname(fileURLToPath(import.meta.url));
  return dirname(resolve(here, git(["rev-parse", "--path-format=absolute", "--git-common-dir"], here)));
}

function fail(message) {
  console.error(`\n✗ ${message}\n`);
  process.exit(1);
}

function newTask(main, name, install) {
  if (!validName(name)) fail(`名字只用小写字母、数字和 -，形如 <模块>-<事>，例如 classroom-merge-fix（收到「${name ?? ""}」）`);
  const path = join(main, ".worktrees", name);
  const branch = `task/${name}`;
  if (existsSync(path)) fail(`${path} 已经存在：接着在那里做，或先 npm run task -- done ${name}`);
  git(["fetch", "--quiet", "origin", "main"], main);
  git(["worktree", "add", "--quiet", "-b", branch, path, "origin/main"], main);
  const linked = linkInto(main, path);
  // 链接必须被 .gitignore 忽略，否则 git add -A 会把它们提交上去（12-12 出过一次）
  const stray = git(["status", "--porcelain"], path);
  if (stray) fail(`工作区建好后有不该出现的改动（链接没被 .gitignore 忽略？），先修 .gitignore：\n${stray}`);
  console.log(`✓ 工作区 ${path}（分支 ${branch}，基于最新 origin/main）`);
  console.log(`  链接了：${linked.join("、") || "无"}`);
  if (install) {
    console.log("  装依赖…");
    execFileSync("npm", ["install", "--no-audit", "--no-fund", "--loglevel=error"], { cwd: path, stdio: "inherit" });
  }
  console.log(`\n下一步：在这个文件夹开一个新窗口干活\n  cd "${path}"\n做完：推分支、开 PR，合进 main 后 npm run task -- done ${name}`);
}

function merged(main, branch) {
  try {
    git(["merge-base", "--is-ancestor", branch, "origin/main"], main);
    return true;
  } catch {}
  try {
    // 仓库用 squash 合并，分支提交不会出现在 main 上，只能问 GitHub
    const out = execFileSync("gh", ["pr", "list", "--head", branch, "--state", "merged", "--json", "number", "--jq", "length"], { cwd: main, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    return Number(out.trim()) > 0;
  } catch {
    return false;
  }
}

function doneTask(main, name) {
  if (!validName(name)) fail("要给工作区名字：npm run task -- done <名字>");
  const path = join(main, ".worktrees", name);
  const branch = `task/${name}`;
  if (!existsSync(path)) fail(`没有工作区 ${path}`);
  const dirty = git(["status", "--porcelain"], path);
  if (dirty) fail(`${name} 里还有没提交的改动，先提交或确认不要了：\n${dirty}`);
  git(["fetch", "--quiet", "origin", "main"], main);
  if (!merged(main, branch)) fail(`${branch} 还没合进 main（GitHub 上也没有已合并的 PR），不删。确认真不要了，手动 git worktree remove`);
  git(["worktree", "remove", path], main);
  git(["branch", "-D", branch], main);
  console.log(`✓ 删了工作区 ${path} 和分支 ${branch}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [command, name, ...flags] = process.argv.slice(2);
  const main = mainCheckout();
  if (command === "new") newTask(main, name, !flags.includes("--no-install"));
  else if (command === "done") doneTask(main, name);
  else if (command === "list") console.log(git(["worktree", "list"], main));
  else fail("用法：npm run task -- new <模块>-<事> | done <名字> | list");
}
