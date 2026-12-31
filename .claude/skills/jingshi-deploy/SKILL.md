---
name: jingshi-deploy
description: 部署菁仕教育服务仓库里的模块并在上线后验证：Vercel（课时账单、老师收入、老师反馈、家长报告）、CloudBase（反馈工作台、取消课程、薪资预警、雅思正向率、老师生日、菁仕课堂后台与工作台、学业规划）的云函数、网页和建表，以及菁仕课堂桌面 App 发版。用户说「部署 / 上线 / 发布 / 更新线上 / deploy」某个模块、「跑一下迁移 / 建表」「发版菁仕课堂」「线上是不是最新的」时使用。写更新说明用 release-notes，不用本 skill。
---

# 菁仕教育服务：部署

只在用户明确要求时部署。CloudBase 环境 `jingshi-test-d5gp401i44a0fa7a7` 就是生产（见 `AGENTS.md`），部署即上线。

## 部署前

1. 改到的模块测试通过：`npm test -w <包名>`；改了 `packages/billing-core` 要跑 `npm test`。
2. `git status` 确认 `data/local/`、`outputs/`、`server.env` 没进暂存区。
3. 命令前置 `PATH=/opt/homebrew/bin:$PATH`（默认 node v14 太旧）。
4. CloudBase：`tcb env list < /dev/null` 能列出环境才算已登录；否则请用户执行 `! tcb login`。
5. 要新增或改定时器的，先给用户看资源点估算并确认（`docs/口径/cloudbase.md`）。

## CloudBase 模块

| 模块 | 包名 | 云函数 | 网页路径 |
|---|---|---|---|
| 反馈工作台 | `@jingshi/course-feedback-tracker` | `deploy:functions`（feedback-api） | `deploy:web` → `/feedback` |
| 学生取消课程 | 同上 | `deploy:cancel-api` | `deploy:cancel-page` → `/cancel`，`deploy:cancellations` → `/cancellations` |
| 薪资预警 | `@jingshi/teacher-income-alert` | `deploy:functions` | `deploy:web` → `/income` |
| 雅思正向率 | `@jingshi/ielts-progress` | `deploy:functions` | `deploy:web` → `/ielts` |
| 老师生日 | `@jingshi/teacher-birthday` | `deploy:functions`（会建定时器） | `deploy:web` → `/birthday` |
| 菁仕课堂后台、报告、工作台 | `@jingshi/classroom-recorder` | `deploy:functions`（会建定时器） | `deploy:web` → `/classroom` 和 `/work` |
| 排课黑名单 | `@jingshi/schedule-blacklist` | `deploy:functions`（blacklist-api；课表事件由 feedback-api 转来，两边 server.env 的 `BLACKLIST_INTERNAL_KEY` 必须一致；薪资预警的 `202611260001_student_lessons.sql` 要先于 income-api 部署；改了 `schedule-blacklist/src/domain/blacklist.ts` 要连 feedback-api 一起部署，它 import 了这个文件过滤事件） | `deploy:web` → `/blacklist` |
| 学业规划 | `@jingshi/academic-planning` | `deploy:functions`（planning-api） | `deploy:web` → `/st_plan` |
| 留学 CRM | `@jingshi/abroad-crm` | `deploy:functions`（abroad-api，会建每周二定时器） | `deploy:web` → `/abroad-crm` |

```bash
PATH=/opt/homebrew/bin:$PATH npm run deploy:functions -w <包名> < /dev/null
PATH=/opt/homebrew/bin:$PATH npm run deploy:web -w <包名> < /dev/null
```

- 只改了前端就只发 `deploy:web`，只改了云函数就只发 `deploy:functions`。
- `deploy:functions` 会先下载线上版本比功能清单（`scripts/cloudbase-deploy-function.mjs`）：报「线上有、这次的包里没有」就停下，说明线上那份代码来自别的工作区或分支，先合并再发；不要直接 `tcb fn deploy` 绕过，也不要不问用户就填 `DEPLOY_ALLOW_DROP`。
- 建表 / 迁移：`tcb db execute -e jingshi-test-d5gp401i44a0fa7a7 --sql "$(cat apps/<模块>/migrations/<文件>.sql)"`，只跑新增的那个文件；执行前把 SQL 给用户过目。
- **新增非空约束 / 强校验字段遵守 Expand → Backfill & Verify → Contract**（2026-12-30 复盘）：凡新增列（如 `studentIds`）并在业务代码或触发器里对该列加非空/相等硬拦截，必须先检查线上存量行的 `NULL`/`[]` 占比，同步提供幂等回填迁移（带防串课校对条件），并在上线后抽查新写入行确认该列 100% 非空，禁止「未回填 + 未验证新写入」就一步锁死主流程。
- 新增环境变量：先写进该模块 `server.env`（和 `server.env.example` 占位），部署脚本会带上。

## Vercel 模块

| 模块 | Vercel Project | 部署方式（已实测） |
|---|---|---|
| 老师收入 | `jingshi-teacher-income` | 仓库根目录 `.vercel` 链接的就是它：`vercel build --prod && vercel deploy --prebuilt --prod` |
| 家长报告 | `jingshi-parent-report` | 仓库根目录：`VERCEL_ORG_ID=team_EkuHfne5Fxskpf7kYRGUDR77 VERCEL_PROJECT_ID=prj_3YVFWs0diqVG6ExfapDWzris83a0 vercel deploy --prod --yes`（远程构建）。在 app 目录里 `--prebuilt` 会报路径重复 |
| 课时账单 | `jingshi-course-billing` | `apps/billing-report/.vercel` 已链接；未实测，先 `vercel deploy`（预览）确认再 `--prod` |
| 老师反馈 | `jingshi-feedback-service` | `apps/teacher-feedback/.vercel` 已链接；同上 |

本地 `npm run build` 会改家长报告 `data/teachers.json` 的 `generatedAt`，这个改动不提交。

## 菁仕课堂桌面 App

按 `apps/classroom-recorder/README.md`「发版与更新」：改版本号 → 推 tag `classroom-vX.Y.Z` → CI 打包 → `publish-release.mjs` 传 CloudBase（`latest.json` 最后传 = 上线开关）。注意：

- `gh` 要用仓库管理员账号 `ethanwalkerwater`（`HanchaoXu` 没有 admin，建 Release 会 403）。
- 签名私钥在 `~/.tauri/jingshi-classroom.key(.password)`，丢了已装 App 收不到更新。
- macOS 是 ad-hoc 签名，更新后系统可能重新要麦克风权限，提醒老师。

## 上线后验证

- 打开线上地址（`https://app.jsjy.asia/<路径>/` 或 Vercel 域名），确认新改动可见、控制台无报错。
- 需要登录的页面请用户自己飞书登录；新入口要找一个非管理员账号试（`docs/口径/feishu.md` 三道门）。
- 云函数看日志：`tcb fn log <函数名> -e jingshi-test-d5gp401i44a0fa7a7 < /dev/null`。
- **大改动上线后加两条回归核对**：① 抽检上线后新写入数据库的行与活跃窗口，核对新增/关键字段非空（如 `classroom-recorder` 按序执行：`deploy:functions` → 确认 `/work/` roster 有效（`syncedAt>0`）→ 回填 SQL（仅回填 8 天前历史课）→ `backfill-student-ids.mjs --all [--apply]`（直查实时飞书补齐 7 天活跃窗口与缓存未命中课）→ 记录 `BACKFILL_DONE_MS` → `--check --since $BACKFILL_DONE_MS --window 7` 与 `--verify-live --window 7` → 等桌面端自然新课（`audioSource=app`）产生后再跑 `--check --since $BACKFILL_DONE_MS --window 7 --require-recent`，避免回填或网页手动上传掩盖新写入失败）；② 验证一条被改动波及的存量主流程（如合并反馈），不只测新功能。
- 交付时写清：部署了哪些模块、哪些函数和路径、验证了什么、没验证什么（若含桌面 App 文案/交互改动，注明需等下次 App 发版后生效）。
