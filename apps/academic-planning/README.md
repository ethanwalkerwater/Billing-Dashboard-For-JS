# 学业规划（academic-planning）

规划师和管理员用的学生升学跟进工具：每个学生一张项目和任务清单，加上成绩与成就、资料。原型和需求在 [`docs/学业规划.html`](../../docs/学业规划.html)，产品背景在 [`PRODUCT.md`](./PRODUCT.md)。

- 地址：<https://app.jsjy.asia/st_plan/>（CloudBase 静态托管 `/st_plan/`；旧地址 `/planning/` 只剩一个跳转页，和教务网站同域，飞书登录状态共用）
- 登录：复用 `feedback-api` 的 `/auth/feishu/*`（见 [反馈追踪 README](../course-feedback-tracker/README.md#飞书登录)）。登录后还要在本系统开通。

## 身份

| 身份 | 能做什么 |
|---|---|
| 规划师 | 首页「我的待办」；建档、建项目和任务、上传资料、录成绩、评论、督促 |
| 管理员 | 首页「团队待办」，按人看逾期和反复改期；其他和规划师一样 |
| 超级管理员（管理员加一个勾） | 从飞书通讯录添加老师；「老师和权限」可开通后台、改身份、停用；「以 TA 的身份看」别的老师的待办 |

尚未添加的老师第一次用飞书登录时自动登记为「待开通」，并飞书通知所有超级管理员。第一位超级管理员是 2026-10-30 用 SQL 开通的徐翰超（见迁移文件末尾）。

超级管理员在「学生」或「老师和权限」点「添加飞书老师」，按姓名或部门搜索。姓名取自飞书，添加后就能从规划师和任务负责人下拉选择。「仅分配」的老师用飞书首次登录会认领同一个成员 ID，开通后台后即可看自己的学生和待办。数据库用 `active = true, role = null` 表示仅分配，RLS 仍要求有角色才能进入后台。

## 结构

```text
migrations/          planning_* 六张表、RLS、留痕触发器
functions/planning-api/  云函数：申请开通、添加飞书老师、资料签名、飞书督促
src/lib.ts           日期、分组、路线模板等纯函数（tests/ 里有单测）
src/store.ts         整份数据读进内存；改动先改本地再写库，写库排队，失败就提示并重读
src/pages.tsx        我的待办、团队待办、学生、学生页、新建学生、老师和权限
src/overlay.tsx      任务详情和各个弹窗
src/styles.css       和原型同一套 shadcn（zinc，只做浅色）样式
```

- **读写**：浏览器 `rdb()` 直连 PostgreSQL，RLS 只放行 `planning_members` 里开通了的人。谁都能改任务，靠留痕约束。
- **留痕**：改名、负责人、截止、所属项目、学生、完成、取消都由触发器 `planning_task_after` 写进 `planning_logs`，前端绕不过；截止往后推时触发器给 `pushed` 加一。评论、附件、建档由浏览器以本人名义写，其他类型 RLS 不让写。
- **资料**：存在 Storage 桶 `planning`。云函数签名，浏览器直接 PUT（签名 60 秒内要开始上传）；查看时签 10 分钟的链接，页面里缓存 8 分钟。删除资料只删记录，对象留在桶里。Storage 把 HTML 按纯文本下发，所以 HTML 报告是先取回内容、放进沙箱 iframe 再打开。
- **督促**：用教务网站登录同一个飞书应用（`cli_aa28…`）的机器人私信负责人；对方没用飞书登录过就发不了。学生和家长的任务是「催办」：复制一段话去微信发。

## 资源消耗

没有定时器，也不轮询。

- 打开页面：1 次云函数（join）+ 6 次数据库查询；切回标签页超过 5 分钟才重读。
- 每次改动：1–2 次数据库请求（写入 + 拉新留痕）。
- 云函数 128MB，打开页面会查开通状态，其余调用由添加老师、上传、看资料、督促触发。
- 粗算：5 位老师每人每天打开 20 次、改 50 处，约 1200 次请求 ≈ 12 点/天，一个月 400 点左右，占个人版 40000 点的 1%。
- 飞书老师由超级管理员按需添加。点「添加飞书老师」才读取通讯录，搜索在浏览器内完成。每轮选人和保存共 2 次云函数、通常 3 次数据库请求，飞书请求数随部门和分页数变化。按每月 20 轮、每次函数 2 秒估算，调用和计算约 2 点/月，另计出网流量和 PostgreSQL 的 5 分钟活跃窗口。若 40 次调用各自唤醒数据库，窗口最多约 570 点，和已打开的规划页面共用窗口时无该项增量。
- 名单缺人或读取失败时，检查教务网站同一个飞书应用的通讯录权限和可见范围（当前读取根部门及子部门）。名单按需读取，添加后的姓名保留为添加时的飞书姓名。[飞书部门用户接口](https://open.feishu.cn/document/server-docs/contact-v3/user/find_by_department)

## 命令

```bash
npm test -w @jingshi/academic-planning
npm run dev -w @jingshi/academic-planning                # http://localhost:4186/st_plan/
npm run deploy:functions -w @jingshi/academic-planning   # 需要 server.env（见 server.env.example）
npm run deploy:web -w @jingshi/academic-planning
node ../../scripts/deploy-preflight.mjs && tcb hosting deploy redirect/index.html /planning/index.html -e jingshi-test-d5gp401i44a0fa7a7   # 旧地址跳转页，一般不用再动
```

数据库迁移：`tcb db execute -e jingshi-test-d5gp401i44a0fa7a7 --sql "$(cat migrations/xxx.sql)"`。

本地联调：飞书登录只回跳 `app.jsjy.asia`，本地开发时 `window.__tcb` 暴露了 CloudBase app（只在 `vite dev` 下），可以用自定义登录私钥给测试账号签 ticket（`node-sdk` 的 `auth().createTicket(uid)`），在控制台 `__tcb.auth.signInWithCustomTicket(() => Promise.resolve(ticket))` 登录。测试账号要先在 `planning_members` 里开通，测完删掉。
