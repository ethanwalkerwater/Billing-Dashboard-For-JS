# 排课黑名单（schedule-blacklist）

有些老师和学生不能排在一起（家长要求换老师、风格不合、时差……）。教务在网站上维护这份名单；课表里一旦排了这样一节课，「排课机器人」就在教务群里提醒。薪资预警「学生」列也会标出这位老师不能排的学生。

- 网站：<https://app.jsjy.asia/blacklist/>（飞书登录，只有 `feedback_admins` 里 role 是 `admin` / `super` 的账号能看，老师账号看到「只有教务能看」）
- 设计稿：[`docs/排课黑名单.html`](../../docs/排课黑名单.html)（v1–v5 在 `docs/排课黑名单/`，评审记录在 `.team/tasks/20261126-blacklist/`，不入库）
- 黑名单数据：应用自建的飞书多维表格「排课黑名单」`WvxubkzhRa6nHos0XaRcSbcin4b`：表「黑名单」`tblrucsvbiCivriG`、表「提醒记录」`tblGsawIR0T77Auz`（发过的卡记一笔）。**只有排课机器人应用自己能读写，不给个人开权限**（降级账号时飞书协作者不会跟着收回），看和改都走网站；`setup:feishu` 会移掉个人协作者。

## 口径

| 项 | 规则 |
|---|---|
| 学生 | 按「学员信息」记录 ID 匹配（课表「学生」关联字段给的就是它），重名分得清。黑名单表「学生」列存学员信息主列原样（「张三 Leo-3777」），读出拆成名字和尾号 |
| 老师 | 按课表「老师」多选的名字匹配：合课里**任一位**老师和学生在黑名单里就算冲突，群卡片写明是哪位老师；网站候选就是这个多选的选项。按老师查课用 `contains` 再在本地按名字确认（多选上 `is` 是完全等于，会漏合课）。老师在选项里改名后，旧名字那几对不会再提醒，网站上老师名旁边会出现「课表里没有」，删掉重加即可 |
| 课表的列 | 老师 / 学生 / 上课时间按字段 ID 认（`src/domain/blacklist.ts` 的 `KEY_FIELD_IDS`，feedback-api 过滤事件也用这一份），列改名不影响。某列被删了重建（ID 变了）：feedback-api 只会转新增记录，blacklist-api 会报「课表里按字段 ID 找不到：…」并让事件失败重推——看到这条日志就去更新 `KEY_FIELD_IDS`，**两个函数都要重新部署** |
| 尾号显示 | 有尾号写「名字 · 尾号」；重名又没尾号写「· 无尾号」；其余只写名字。网站、薪资预警弹层、群卡片同一规则 |
| 什么时候提醒 | 课表记录新增，或改了老师 / 学生 / 上课时间，且这节课还没开始、任一位老师和其中任一学生在黑名单里。日历 ID、会议信息之类机器人回写不触发 |
| 一节课撞几位 | 一张卡写完（「这节课 3 位学生里，A、B 在林川的黑名单里」），@ 最后改这节课的人 |
| 不重复发 | **记账键** = 飞书事件 ID + 课程记录（「提醒记录」的 uuid 列），同一个事件重推（最长隔 6 小时）不会再发；过后教务又改了这节课仍撞，是新事件，会再提醒。**消息 uuid** 按要发的整张卡算（课程记录 + 卡片内容），同一个 uuid 永远同一份内容：内容一样的卡 1 小时内只出一张；卡上学生总数、@ 的人变了就是新的一张。同一事件重推时有的课已经改妥 / 删掉了，旧的没送达记录结清成「已过期」 |
| 提醒记录的状态 | 按开课先后一节一节来：登记成「待发送」并定下这张卡（「卡片」列存内容、「消息uuid」列存 uuid）→ 只给这一节标「发送中」→ 发卡 → 标「已发送」写「送达时间」（只写不清，有它就算已发送）。全部串行（同一张表并发写飞书会报 1254291，客户端遇到会退避重试），每节开始前看时间预算，用完就停，没碰过的保持原状留给重推。同一事件重推、并发都发首次登记的那张卡；课表在这期间被改了，新内容由新的改动事件再提醒。**被拒或结果未知都留在「发送中」**：55 分钟内重推用同一张卡再发（飞书去重）；超过 55 分钟才重推到的，或升级前没存卡片的老记录，标「待核对」并私信 `BLACKLIST_ALERT_OPEN_IDS`，不再发群卡；私信一个人都没收到算失败，「已通知」列空着，重推时只补私信。飞书明确拒发时也立刻私信（同一个错误码一小时一次，按错误码给处理顺序）。没有重推的「发送中」「待发送」会一直停着，用 `npm run alerts -w @jingshi/schedule-blacklist` 看 |
| 一批太多 | 一次事件里撞了很多节课时，最近的课先登记先发；超过 45 秒预算（函数 60 秒超时，feedback-api 等 55 秒）剩下的算失败，飞书重推时跳过已发的接着发 |
| 发失败 | 一节课发失败不影响同批别的课；有失败（含没权限读的课）时 blacklist-api 回 `ok:false`，feedback-api 回 500，飞书过一会儿重推，已经发过的靠「提醒记录」跳过 |
| 重复记录 | 两位教务同时加同一对：列表只显示最早那条，删的时候同一对的记录一起删（先删副本、最后删页面那条，中途失败可以再试）。新建记录带 `client_token`，网络重试不会建出两条 |
| 撤销 | 删的时候服务端签一份 10 分钟有效的凭据（老师、学生、原添加人、原时间），撤销时带回才认原添加人和时间；普通「加入」的添加人永远是当前登录的人 |
| 新加一对时已排的课 | 新加的一对不会触发事件，所以网站打开时查一次今天以后的课表，每对显示「▲ N 节 · 最近 MM-DD」，侧栏「有已排冲突」列出所有这种对。加入时也立刻查这位老师的未来课 |
| 课表查不到 | 页面写「已排的课暂时查不到 · 重试」，不当作「没有冲突」 |
| 薪资预警 | 课表同步时多存 `income_teacher_months.student_lessons`（学员 ID → 名字、尾号、本月节数）。「N 位」可点：本月学生 + 这位老师全部黑名单学生（含本月没课的）；本月有课的标「▲ 本月 N 节」。2026-11-26 前同步的月份没有 ID，重新同步一次就有 |

## 怎么串起来

```text
教务改课表（飞书多维表格「课程表管理」）
  └─ 飞书事件 drive.file.bitable_record_changed_v1 → feedback-api /webhooks/feishu → handleFeishuWebhook（排课机器人，带签名头且验过才转）
       └─ scheduleActionsToForward：table_id 是课表，且是新增 / 改了老师·学生·上课时间（KEY_FIELD_IDS）
            → forwardToBlacklist：callFunction blacklist-api {action:'schedule-change', key, eventId}（等 55 秒）
            （没配验签或内部密钥就不转；只改日历 ID 之类直接回 200，不叫醒 blacklist-api；blacklist-api 失败回 500 让飞书重推）
            └─ 回读这几条课 → 读黑名单表 → 撞了：查「提醒记录」→ 发卡片到 BLACKLIST_CHAT_ID → 记一笔

网站 /blacklist/ ── callFunction blacklist-api {list | add | remove}（查一次 feedback_admins 判断 admin）── 飞书多维表格
薪资预警 /income/ ── callFunction blacklist-api {pairs} ──┘
```

**事件路径一次都不碰 PostgreSQL**：共享实例按「有访问的 5 分钟」计费（一格约 14 点），课表白天会被改上百次，存数据库每月要多几千点。黑名单放飞书表，读写都免费。

## 结构

```text
src/domain/blacklist.ts     解析课表 / 黑名单字段、撞名单判断、事件过滤、时间格式（前后端共用）
src/server/feishu.ts        飞书客户端（重试、分页、batch_get、发卡片带 uuid）
src/server/service.ts       读黑名单 / 老师 / 学生、加一对、删一对、查未来课、处理课表变更、卡片
src/server/handler.ts       分发和权限：网页动作要求 admin / super；schedule-change 要内部密钥（有测试）
functions/blacklist-api/    云函数入口，只接线
src/web/Blacklist.tsx       网站主页（照设计稿 v5；搜索框只查，「加一对」改成弹窗表单）
src/web/AddDialog.tsx       加一对的弹窗：老师、学生下拉 + 备注
scripts/setup-feishu.ts     建「排课黑名单」多维表格、列出机器人所在的群、订阅课表事件（幂等）
tests/blacklist.test.ts     解析、匹配、事件过滤、去重（重推、重复记录）、发失败、卡片、加删校验、课表查不到、入口权限
```

另外两处改动：`apps/course-feedback-tracker/functions/feedback-api/`（调用链 `handleFeishuWebhook → scheduleActionsToForward → forwardToBlacklist`，后两个在 `feishu-event.ts`，测试 `tests/schedule-forward.test.ts`）、`apps/teacher-income-alert`（`summarizeStudents`、`StudentsPopover.tsx`、`student_lessons` 列）。

## 运维成本

- **资源点**：没有定时器、没有轮询。估算参数：课表每天约 300 次变更事件，其中约 1/3（新增或改了老师 / 学生 / 上课时间）要转。
  - 不用转的：feedback-api（512MB）验签后直接返回，约 0.05 秒 → 300 × 0.05 × 0.5 ≈ 8 GBs/天。
  - 要转的：feedback-api 同步等 blacklist-api，两边合计约 1.5 秒 × 512MB + 1 秒 × 128MB ≈ 0.9 GBs/次 → 100 GBs/天。
  - 合计约 110 GBs/天 × 0.111 ≈ 12 点/天，加调用次数和每次事件多一次查提醒记录（结清旧账），**每月约 400–450 点**。转发比例越高越贵，上线一周后用 `tcb fn log blacklist-api` 里「课表变更」那行数一数实际次数再校准。
  - 网站和薪资预警每次打开一次云函数调用，并查一次 `feedback_admins`。数据库按「有访问的 5 分钟格」计费：多出来的成本 = 新增独占的格数 × 14.25 点（那 5 分钟里数据库本来没人用才算新增）。教务一天打开网站几次，月均几十到一两百点；薪资预警页面本身就在读数据库，同一格不另计。事件路径不碰数据库。
  - 飞书要求 3 秒内回 200。冷启动或一次要发好几张卡时可能超时，飞书会重推，靠上面的去重不会多发；日志里同一个 event 会出现两次。
- **要人做的事**：黑名单在网站上维护。收到「提醒被飞书拒了」的私信：① 先把机器人拉回教务群 / 改对 `BLACKLIST_CHAT_ID`；② 55 分钟内飞书还会重推，会用同一个 uuid 自动补发，**别急着手动提醒**；③ 过了 1 小时还有「待核对」的（`npm run alerts`），先在群里按那节课找一下有没有卡，确实没有再手动告诉教务。「提醒记录」表只增不删，每年清一次去年的（在 `scripts/alerts.ts` 旁边临时写个删除脚本，或让开发处理）。机器人换群时改 `BLACKLIST_CHAT_ID` 重新部署。收到「待核对」私信时先在教务群里按那节课找一下有没有卡，确实没有再手动提醒教务。`BLACKLIST_INTERNAL_KEY` 同时用于 feedback-api 转发认证和撤销凭据签名，轮换时两边一起换、一起部署（换完之前 10 分钟内的撤销会失效，按普通加入处理）。
- **出问题怎么查**：
  - 没收到提醒，按这个顺序查：
    1. feedback-api 的 server.env 有没有 `BLACKLIST_INTERNAL_KEY`（≥32 位，和本模块同一个）和 `FEISHU_EVENT_ENCRYPT_KEY`。**没配 `BLACKLIST_INTERNAL_KEY` 时部署照样成功，只是转发关着**；配了才会检查长度和 Encrypt Key（不合格部署脚本直接拦下）。转发入口是 `handleFeishuWebhook → scheduleActionsToForward → forwardToBlacklist`。
    2. `tcb fn log blacklist-api` 搜「课表变更 event=…」（每次都记动作数、查了几条、发了几张、跳过、失败）；「读不到这些课」「课表里按字段 ID 找不到」「发提醒失败」各有一行。
    3. feedback-api 日志里有没有「转发课表变更失败」「排课黑名单处理失败」。
    4. 都没有：课表没订阅上或事件回调没进来。回调地址是 `…/webhooks/feishu`（见 `apps/course-feedback-tracker/README.md`），`npm run setup:feishu -w @jingshi/schedule-blacklist` 会重试订阅，失败时退出码非 0。
  - 某节课提醒状态不对：`npm run alerts -w @jingshi/schedule-blacklist`。
  - 日志里有「未配置群，未发送」：`BLACKLIST_CHAT_ID` 没配。
  - 网站「名单没加载出来」：多半是飞书接口限流或密钥过期，看 blacklist-api 日志。

## 真飞书上核对过的（2026-11-27，发卡打桩、临时数据已删）

- 「上课时间 isGreater Yesterday」过滤可用（今天以后的课 1423 条）；batch_get 返回形状、提醒记录表按 uuid 的 or 查询、状态更新都正常。
- 卡片 JSON 存进「卡片」文本列再读回，与发出的完全一致。
- client_token：同 token 同内容第二次返回第一次那条；**同 token 不同内容报错**「Same API requests are submitted repeatedly」——代码按「这一路失败、重推时接着走」处理。
- 还没核对（要等订阅和进群）：真实加密回调验签与 `after_value` 形状、群里卡片的转义和「打开这节课」深链、同一个消息 uuid 1 小时内只出一张。上线当天在测试群验。

## 第一次部署

1. 飞书开发者后台给「排课机器人」开 `docs:event:subscribe`（订阅云文档事件）权限并发布版本；把排课机器人拉进教务群。
2. `cp .env.example .env`（前端只放环境 ID 和地域）；`cp server.env.example server.env` 填好（飞书应用、API Key 和 feedback-api 同一套；`BLACKLIST_INTERNAL_KEY` 随机 48 位）。
3. feedback-api 的 server.env 加 `BLACKLIST_INTERNAL_KEY`（同一个；部署脚本会检查长度和验签配置）。
4. `npm run setup:feishu -w @jingshi/schedule-blacklist`（排课机器人没开 `docs:permission.setting:read` 时，脚本最后会因为「链接分享权限未核实」以退出码 1 结束，这是有意的，不代表建表或订阅失败——看打印的每一行）：建「排课黑名单」多维表格（只建一次，把打印的两行写进 server.env 再跑一次）、建「提醒记录」表、列出群 → 把教务群 `oc_…` 写进 `BLACKLIST_CHAT_ID`、订阅课表事件。
5. **先**跑薪资预警迁移，再部署 income-api（income-api 同步是先删当月再写，没加列就写会失败，当月汇总会空着，重新同步一次才回来）：`tcb db execute -e jingshi-test-d5gp401i44a0fa7a7 --sql "$(cat apps/teacher-income-alert/migrations/202611260001_student_lessons.sql)"`。
6. 部署：`deploy:functions` / `deploy:web`（本模块）、feedback-api、薪资预警 `deploy:functions` + `deploy:web`。

## 命令

```bash
npm test -w @jingshi/schedule-blacklist
npm run dev -w @jingshi/schedule-blacklist          # http://localhost:4188/blacklist/
npm run deploy:functions -w @jingshi/schedule-blacklist
npm run deploy:web -w @jingshi/schedule-blacklist   # tcb hosting deploy dist /blacklist
```
