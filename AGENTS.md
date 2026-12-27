# AGENTS.md — 菁仕教育服务

> 菁仕教育内部服务的单仓：每个模块在 `apps/<模块>`，各自部署。本文件每次会话全量加载，只做路由和铁律；细节按需读下面指向的文档。`CLAUDE.md` 只有一行 `@AGENTS.md`。

## 开工前（每次）

- **一件事一个工作区、一个窗口**：`npm run task -- new <模块>-<事>` 建好 `.worktrees/<名字>` 再改代码。主目录只放 `main`，不在里面改代码。
- **先合并再部署**：PR 合进 main → 主目录 `git pull` → 从主目录部署。推 main 会自动发布三个 Vercel 应用。
- 完整流程、文件放哪、收工：`docs/口径/开发流程.md`。改一处会牵动哪些模块：`docs/口径/影响.md`。

## 领域地图

| 模块 | 目录 | 平台 | 线上 |
|---|---|---|---|
| 课时账单 | `apps/billing-report` | Vercel 静态 | jingshi-course-billing.vercel.app |
| 老师收入 | `apps/teacher-income-report` | Vercel 静态 | jingshi-teacher-income.vercel.app |
| 老师反馈 | `apps/teacher-feedback` | Vercel Python | jingshi-feedback-service.vercel.app |
| 家长报告 | `apps/parent-report` | 本地生成 + Vercel PDF | — |
| 反馈工作台、取消课程 | `apps/course-feedback-tracker` | CloudBase | /feedback/、/cancel/、/cancellations/ |
| 薪资预警 | `apps/teacher-income-alert` | CloudBase | /income/ |
| 雅思正向率 | `apps/ielts-progress` | CloudBase | /ielts/ |
| 老师生日 | `apps/teacher-birthday` | CloudBase | /birthday/ |
| 菁仕课堂（录课 App）+ 工作台 | `apps/classroom-recorder` | Tauri + CloudBase | /classroom/、/work/ |
| 学业规划 | `apps/academic-planning` | CloudBase | /st_plan/ |
| 排课黑名单 | `apps/schedule-blacklist` | CloudBase + 飞书表格 | /blacklist/ |
| 留学 CRM | `apps/abroad-crm` | CloudBase | /abroad-crm/ |
| 老师分享 | `apps/teacher-share` | CloudBase + 官网 | /share/、jsjy.asia/s/编号 |
| 学生倒计时（电视） | `apps/student-countdown` | CloudBase 静态 | /sc/ |
| 菁仕课表（未上线） | `apps/schedule` | CloudBase + 微信小程序 | /schedule/ |
| 计费内核 | `packages/billing-core` | 不独立部署 | — |

CloudBase 模块都在 app.jsjy.asia 下。每个模块的架构、口径、坑、怎么测、怎么部署写在它自己的 `README.md` 和 `docs/`。

## 🔴 线上环境

- CloudBase `jingshi-test-d5gp401i44a0fa7a7` 名字叫 test，其实是**唯一的生产环境**。在上面跑 SQL、部署、写数据都直接影响老师和家长。
- 线上课表是飞书「课程表管理」`Xb34bXSVRaQk7ysfAQScPZp5nPh`；`MNPwb3…` 已停更，不得出现在代码里。
- 往线上写的测试数据用完删掉，交付时说明删了什么。飞书发消息、写表格会真实触达人，先跟用户确认对象和内容。

## 铁律

- **数据**：真实输入只放 `data/local/`，生成结果只放 `outputs/`，都不进 Git。仓库在 GitHub 公开，学生和老师的名字、收入、截图不提交（`data/README.md`）。
- **密钥**：只放各模块 `server.env` / `.env` / `cloudbaserc.local.json`（已忽略），仓库只提交 `*.example`。CI 和提交前钩子跑 `.github/secret-guard/secret_guard.py`。
- **计费唯一真源**：课时、取消、金额、薪资只在 `packages/billing-core` 计算；改了要跑核心、账单、收入测试。
- **资源先算账**：CloudBase 个人版每月 40000 资源点。加定时器、轮询、调大内存前写估算并先问用户；默认手动触发（`docs/口径/cloudbase.md`）。
- **登录统一飞书**，新入口用非管理员账号验收（`docs/口径/feishu.md`）。
- **UI**：用户红绿色弱，状态用蓝/黄/橙加文字或形状，不只靠红绿（`docs/口径/frontend.md`）。
- **部署**：只在用户要求时部署，按 `.claude/skills/jingshi-deploy/SKILL.md`。云函数只经 `scripts/cloudbase-deploy-function.mjs`，不直接 `tcb fn deploy`。
- 本机默认 node 是 v14：npm、vercel 命令前置 `PATH=/opt/homebrew/bin:$PATH`。CloudBase 没登录就让用户执行 `! tcb login`。

## 验证与提交

- `npm test -w @jingshi/<模块>`、`npm run build:<模块>`、`bash .github/lint/check_rules.sh`；全部 `npm test`。
- 提交说明用中文 `feat(模块): …` / `fix(模块): …`；PR 按 `.github/pull_request_template.md` 写自测证据，没实测写「未实测」。

## 维护本文件

保持 60 行以内，只放路由和每次都要知道的规则。新口径写进模块 README 或 `docs/口径/`，这里最多加一行指向。会话里学到的仓库事实写进这些文档，不只记在个人记忆里。
