# 老师收入报表（teacher-income-report）

本 app 是课时账单的下游：读取课时费、五险个税、报销和主数据，按月生成老师个人收入与公司总成本。已升级为 CloudBase 应用（飞书登录 + 云端保存上传文件/配置/手填调整/乘数/排除老师 + 按月覆盖导出飞书电子表格）。

- 线上目标入口：<https://app.jsjy.asia/payroll/>（CloudBase 静态托管 `/payroll/`，复用 `feedback-api` 飞书登录，仅 `feedback_admins` 中 `role in ('admin', 'super')` 可访问）
- 本地离线调试：`npm run dev:teacher-income-report` 后访问 `http://localhost:4174/?local=1`（或点击登录页的「本地离线调试模式」）

## 结构

```text
web/                         前端页面源码（原生 ESM，兼容 /payroll/ 子路径）
  index.html
  assets/app.js
  assets/payroll-helpers.js  排序 / 排除 / 乘数持久化 / 文件元信息纯函数
  assets/cloudbase-client.js 飞书登录 + payroll-api 调用 + Storage 直传
  assets/local-files.js      本地离线模式 IndexedDB 文件持久化
  assets/styles.css
functions/payroll-api/       唯一后端云函数（service_role 读写 + 飞书电子表格覆写）
  index.ts
  feishu-sheets.ts
migrations/                  PostgreSQL 建表（payroll_files / payroll_state / payroll_feishu_exports，全开 RLS 不建 policy）
scripts/                     内核同步、静态构建、云函数打包与部署、静态校验
tests/                       计算、月度评分、循环调整、排序/排除/乘数、飞书表格覆写单测
docs/business-rules.md
```

课时和薪资计算不在页面内重复实现，唯一真源为 [`packages/billing-core`](../../packages/billing-core/README.md)。

## 本地与部署命令

在仓库根目录执行（需前置 `PATH=/opt/homebrew/bin:$PATH`）：

```bash
npm run dev:teacher-income-report                             # http://localhost:4174（本地离线加 ?local=1）
npm run test:teacher-income-report                            # 全部单元测 + 静态校验
npm run build:teacher-income-report                           # 同步内核 + 打包前端到 dist/
npm run build:functions -w @jingshi/teacher-income-report     # 打包云函数到 dist-functions/payroll-api/

# 首次上线顺序：建表迁移 -> 配置 server.env / .env -> 部署云函数 -> 部署静态网页
tcb db execute -e jingshi-test-d5gp401i44a0fa7a7 --sql "$(cat apps/teacher-income-report/migrations/202612280001_payroll.sql)"
npm run deploy:functions -w @jingshi/teacher-income-report
npm run deploy:web -w @jingshi/teacher-income-report
```

## 核心功能与口径

### 1. 上传文件云端保存与长文件名展示

| 槽位 | 归属范围 | 说明 |
|---|---|---|
| 课时费 CSV | `global`（最新一份，含全部月份） | 校验通过后上传至 CloudBase Storage（复用 `planning` 桶 `payroll/` 前缀），下次进入自动载入，无需重传 |
| 五险 + 个税 CSV | 按工资月份 `YYYY-MM` 独立保存 | 切月自动载入对应月份文件 |
| 补贴报销 CSV | 按工资月份 `YYYY-MM` 独立保存 | 未上传按 0 处理 |
| 当月老师评分 CSV | 按工资月份 `YYYY-MM` 独立保存 | 每个月独立参与前 50% 排名 |

上传区采用 2×2 宽卡布局，完整换行展示超长文件名、行数、文件大小、上传时间与上传人，提供明确的「替换文件」与「移除」按钮。替换前先在本地校验格式，校验失败不覆盖旧文件。

### 2. 导出为飞书表格文档（每月一份原地覆盖）

- 按**工资月份**绑定唯一一份飞书电子表格（《菁仕老师收入汇总-YYYY-MM》），记录存在 `payroll_feishu_exports`。
- **覆盖更新（Write-Before-Delete + 原子锁）**：同一工资月份再次点击「更新本月飞书表格」时，先经数据库行锁 `payroll_acquire_export_lock` 原子互斥防止双人并发撞车，再通过飞书 Sheets API 以临时名建新表、扩容、写完全部数据后才重命名切换并删除旧表（写数据失败自动回滚清理临时表，原工资表毫发无损），**文档 URL 保持不变**；首次建表后立即落库 `spreadsheet_token`，重试不会生成重复文档。
- **每月 1 号开放规则**：已有文档随时可更新；新月份文档需到北京时间该月 1 号之后才允许新建。
- **权限**：文档仅授予导出操作者与 `FEISHU_EXPORT_EDITOR_OPEN_IDS` 管理员（及目标文件夹 `FEISHU_EXPORT_FOLDER_TOKEN` 的既有协作者），不默认开启组织全员可见，避免泄露全员薪资。
- 同时保留「下载本月 Excel」和「下载当前老师」作为次要备用导出。

### 3. 老师排除（Hide）与姓名/金额排序

- 在 Step 3 可一键「隐藏当前老师」，或点「排除配置 / 已排除 N 位」打开管理抽屉搜索与批量切换排除/恢复。
- 被排除的老师不出现在下拉列表、不计入顶部统计卡、**导出飞书表格与 Excel 时彻底排除**；排除名单跨月云端保存，与「薪资预警」独立。
- Step 3 老师选择器支持一键切换 **按姓名**（字母/拼音稳定顺序，改金额绝不跳位）与 **按金额**，并配 `‹` / `›` 上一位/下一位快捷切换与进度计数。

### 4. 课时单价、乘数与手填调整持久化

- 课时明细里手动修改的**乘数、乘数原因、单价**全部保存到云端 `payroll_state.lesson_adjustments`（及本地 `localStorage`），**重新上传/替换课时费 CSV 时不会丢失**；未手改单价的课仍跟随新 CSV 单价，清空乘数可恢复自动读取当月课时系数。
- 额外收入与扣款（自动沿用至后续月份）、实发工资调整、公司成本调整及主数据修改同样全量同步至云端。

### 晚托班月结

建议上传[按时段分行的原始课表](../billing-report/README.md#晚托班)，也可上传课时账单「老师」视图的未打折导出，每位老师每月一行晚托汇总。学生账单不能推算老师值班，重复汇总、时长和金额不符会拒绝导入。修正后重新上传，导入失败时仍显示原文件。

晚托班单价固定为每小时 800 元，按老师本人的累计分钟计算后再乘课时系数。调班在飞书改起止时间。学生月费不参与归属和服务提成。

## 飞书权限与上线前准备

1. **飞书开放平台权限**：确保应用已开通 `sheets:spreadsheet`（编辑电子表格）与 `drive:drive`（或文件创建与协作者授权权限），并发布应用版本。
2. **目标文件夹（可选但推荐）**：在飞书云空间建一个存放月度薪资表的共享文件夹，把飞书应用机器人加为可编辑协作者，把文件夹 token 填入 `server.env` 的 `FEISHU_EXPORT_FOLDER_TOKEN`。
3. **旧版 Vercel 浏览器数据迁移**（如之前在 `jingshi-teacher-income.vercel.app` 上维护过主数据或手填调整）：
   - 在旧域名页面浏览器控制台执行下面一行下载旧配置 JSON，再在新页 Step 2 点击「导入旧版配置」上传即可同步到云端：
     ```js
     copy(JSON.stringify({ master: JSON.parse(localStorage.getItem("jingshi.teacher-income.master.v1") || "null"), adjustments: JSON.parse(localStorage.getItem("jingshi.teacher-income.adjustments.v1") || "null") }, null, 2))
     ```
4. **运维与资源点估算**（个人版 40,000 点/月，零定时器、零轮询，纯手动触发）：
   - **PostgreSQL 活跃窗口**（5 分钟格 ≈ 14.25 点）：每月发薪前后约 50 格 ≈ **~712.5 点/月**（与其他模块工作时间重叠时不再重复计费）；
   - **Storage 下载流量**（0.76 点/MB）：同一次会话内按 `storagePath` 内存缓存不重复下载；按每月 30 次新开会话、每次拉取课表+当月文件约 3–5 MB 估算 ≈ **~68–114 点/月**；
   - **按需签名 API**（0.01 点/次）：`bootstrap` 仅签课时费 1 次，切月按需签当月 1–3 个文件（不给历史月份批量签名），约 **< 2 点/月**；
   - **云函数 SCF**（256 MB，0.111 点/GBs）：飞书导出经 4 路并发 + 精简列宽分段优化后单次约 15–35 秒，按每月 10 次导出 + 200 次日常操作估算 ≈ **~10–15 点/月**；
   - **总计估算**：约 **~795–845 点/月**（占 40,000 点约 **2.0%–2.1%**），无定时任务或日常巡检运维成本。
   - 排障命令：`tcb logs search -e jingshi-test-d5gp401i44a0fa7a7 -q 'payroll-api'`。

计算公式和异常数据处理见 [薪资业务规则](docs/business-rules.md)。
