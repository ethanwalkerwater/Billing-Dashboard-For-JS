# 菁仕课堂（classroom-recorder）

老师在自己的 Mac / Windows 电脑上装「菁仕课堂」，用飞书登录后，App 按飞书课表自动录课、把录音保存在本机，上课时每 5 分钟把一块录音直传云存储，下课后补传最后一块，云端整节到齐才云端把录音转成文字，生成一段可直接发给家长的课堂总结和一份完整的课堂学情报告，再用飞书私信通知老师。

- 设计与接口约定：[`docs/design.md`](docs/design.md)；产品方案：[`../../docs/课堂录制.html`](../../docs/课堂录制.html)；报告网页原型：[`../../docs/classroom-report.html`](../../docs/classroom-report.html)。
- 随时录制：屏幕右侧的悬浮按钮（几秒不碰会淡下去）或菜单栏「随时录制」，不需要课表；结束时填主题、选「课程」（出家长总结 + 学情报告）或「会议」（出会议纪要）。
- 后台：`https://app.jsjy.asia/classroom/admin/`，飞书登录。老师（「老师信息」表里有的）只看自己的课程和会议，可以改转写、在报告网页上改文字；超级管理员 = `ADMIN_OPEN_IDS`（创建者）+ 后台「管理员」页里加的人（`classroom_admins` 表），看全部老师。按课程听 / 下载录音、看 / 下载转写、看家长总结和学情报告；改提示词，用已有课程、上传音频或粘贴转写试生成，和线上版本并排对比，确认后「应用到全部老师」。
- 完整报告：`https://app.jsjy.asia/classroom/report.html?t=<token>`，不需要登录，靠 32 位随机 token 防猜。只有白天模式。加 `&edit=1`（后台报告页的「编辑」）进编辑模式：用后台的登录，点文字原地改，支持简单 Markdown，版式不变；第一次改时 AI 原稿存进 `rawReport`。「下载 PDF」调用浏览器打印，另存的文件名为 `学生_课程_日期_课堂学情报告`。

## 菁仕工作台

`https://app.jsjy.asia/work/`（旧地址 `/classroom/workbench/` 也能打开；`deploy:web` 把同一个页面改成绝对资源路径另传一份到 `/work/`），飞书登录（和后台共用登录和 token）。界面照 [`docs/学生档案.html`](../../docs/学生档案.html) v9 原型，产品档案见 [`docs/PRODUCT.md`](../../docs/PRODUCT.md)。代码：`src/workbench/`（网页，原生 JS）、`functions/classroom-api/workbench.ts`（接口 `/classroom-api/wb/*`）、`src/server/workbench.ts`（纯逻辑，前后端共用）、`tests/workbench.test.ts`。

| 角色 | 是谁 | 看什么 |
|---|---|---|
| 老师 | 老师档案对上的人，按「课表名」筛课表 | 自己的课表；「我的学员」= 最近 90 天给他上过课或已排课（开会、考试、取消的不算），列表只列自己的课，这个月没有自己课的学生排在下面并显示上次上课；学生档案里能看到其他科；看不到标记、备注、归属老师、服务老师、渠道 |
| 教务 | `wb_roles`，管理员在「录课管理 → 教务」里加 | 全部学员和课表，在列表里直接改阶段，标记、备注、跟进、列设置、新建学员 |
| 管理员 | `ADMIN_OPEN_IDS` + `classroom_admins` | 教务的全部，加录课管理（链到原后台）和教务名单；账号菜单里能「以老师身份查看」 |

不在老师档案里、也不是教务的人登录会被拦下，名字记进 `wb_people` 并私信管理员，管理员在「录课管理 → 教务」里直接选他。

数据：

- 课表、学员信息是飞书的快照，存在 `wb_cache`（`m:YYYY-MM` 一个月一行紧凑数组，`roster` 一行）。打开页面先用快照，过期了网页再调一次 `/wb/sync`：当月和下月 10 分钟、更早的和更晚的一天、学员信息 30 分钟，「刷新」按钮 1 分钟。同一时间只有一个人去拉飞书（按 `syncedAt` 原子领取）。没有定时器。
- 每节课的学情来自 `classroom_lessons`（合并反馈算到它合并的每一节上）；家长总结用老师改过的那份。
- 工作台自己的数据：`wb_students`（阶段、画像、目标）、`wb_marks`（每门课每月每列一个值）、`wb_config`（列设置）、`wb_monthly`（AI 月报）、`wb_milestones`、`wb_grades`、`wb_todos`、`wb_suggestions`（AI 画像建议）。附件存 `classroom` 桶 `wb/{学生}/…`，单个不超过 2 MB，图片在浏览器里先压缩。
- 月报：第一次打开「月度记录」时按当月有报告的课生成一次（DeepSeek），存起来；「掌握得好 / 还要巩固」按每个知识点最后一次状态直接算，模型只写两句话。当月有新报告时菜单里「按最新报告重新生成」，上个月的有新报告且没人改过会自动重出一次。
- 学生档案的「资料 → 编辑资料」按“我的学员”校验，老师可修改已关联飞书档案的姓名、出生日期、学校、学制、当前年级、家长联系方式和备注。只回写改动字段，阶段和归属仍由教务管理。当前年级按飞书建档年份换算回初始年级。点击保存时读取和更新一条飞书记录，快照沿用已有同步机制。
- 「学生画像」在概览和资料中都有独立入口，每项可选填，内容和目标分开保存。原有标签和文字会带入编辑框，老师只提交本次改过的项。同一项已被其他人修改时会提示刷新。打开档案不再自动生成 AI 画像建议。
- 家长收集表：档案里「发收集表给家长」复制一个不用登录的链接（`/classroom/workbench/form.html?t=…`，接口 `/classroom-api/wb-form`），家长点选学习偏好、辅导经历、家长沟通三块（同一套词表）再写一句，提交后并进画像，来源记成「妈妈填的收集表」。
- 成绩单识别：上传截图或 PDF 后调腾讯云「通用文字识别」（GeneralBasicOCR，PDF 取第一页），再让 DeepSeek 整理成行，网页上核对后保存；同一场考试已录过的标灰跳过。**要先在腾讯云控制台开通文字识别**（每月 1000 次免费），没开通时提示后转手动填写，原件照样保存。
- 交接卡：同一门课换了老师（新老师 30 天内第一次上或马上要上），新老师的那节课上和档案概览里出现交接卡（目标、上一位老师最后一次报告讲到哪、要巩固的、作业、画像），新老师点「我看过了」（教务可以替他确认）；没确认前教务的跟进里有一条系统提醒。
- 新建学员写进飞书「学员信息」（姓名、学校、学制、初始年级、联系方式、渠道，在读）；阶段只存在工作台（飞书没有阶段字段，「排课提醒」只用来推默认阶段）。

资源：打开一次约 0.3–0.6 秒（512 MB），一次同步两个月约 3–4 秒；按十几个人每天打开几次估，每月几百个资源点，月报和画像建议的模型调用另算（每份几秒）。函数返回头 `x-wb-ms` 是函数里实际花的毫秒数。

## 架构

```
桌面 App（Tauri，src-tauri + src/desktop）
  │ 录制时每 30 秒落盘，每满 10 段（5 分钟）签名直传一块；下课后补传最后一块，网好时再整段直传一次
  ▼
classroom-api（CloudBase HTTP 云函数，/classroom-api）
  ├─ 飞书网页登录 → 老师档案「飞书账号」→ 课表名
  ├─ /schedule：后台启动 / 每天早晨只读飞书；/lessons：老师打开窗口或刷新时再取报告状态
  ├─ /lessons/:id/part-url：分块签名 60 秒，第一块查库建档，之后的块只验令牌不查库；App 直接 PUT 到 Storage 私有桶
  ├─ /lessons/:id/upload-url：网好时下课后的整段直传（0.1.13 及以前的版本也用它）
  ├─ 旧版仍分段上传并在云端拼接
  └─ finish 提交识别；腾讯云转完回调（经官网 jsjy.asia/api/asr-callback 中转）推进转写和总结；录课请求间隔检查其他待办
       03:00、22:45（北京时间）兜底重试、清理过期录音、处理没收到 finish 的课
       queued → 腾讯云录音文件识别（说话人分离，带 CallbackUrl）
       → transcribing → 大模型判断哪个说话人是老师，转写标成「老师 / 学生」，删掉分段与多余的保险录音
       → summarizing → ① 整节课一次抽「课堂时间档案」（环节首尾相接、课堂瞬间、作业 / 下节课等事项；超过 12 万字才切开），程序检查
                     ② 只拿学习环节（闲聊、课前课后、课间不交给模型）写家长总结和报告 → ③ 用报告的知识点名把学习环节归成 8–12 章
                     作业、下节课、章节时间、各类分钟数由程序按档案算（会议纪要仍是超过 12000 字先分段摘要再汇总）
       → done：生成报告 token，飞书私信老师
报告网页（静态托管 /classroom/report.html，src/report）
```

代码：`functions/classroom-api/index.ts`（路由与 IO）、`src/server/logic.ts`（纯逻辑：课表解析、状态推进、转写格式、提示词与输出校验）、`src/report/`（报告网页）、`tests/server-logic.test.ts`。

### 数据库（CloudBase PostgreSQL，表结构 `migrations/202610160001_classroom.sql`）

本环境是 PostgreSQL 版：没有文档型数据库，node-sdk 的云存储接口也不可用（`STORAGE_NOT_SUPPORTED`）。云函数用环境 API Key（service_role）直连 PostgREST（`/v1/rdb/rest`）和 Storage（`/v1/storages`），同 course-feedback-tracker。列名与 `LessonDoc` 字段一一对应，按字段局部 PATCH。

| 表 | 主键 | 内容 |
|---|---|---|
| `classroom_auth` | 登录 state | `status` pending / done / not_teacher，10 分钟过期；App 领取 token 后删除 |
| `classroom_sessions` | 会话 ID（旧 token 的 SHA-256） | `openId`、`name`、`scheduleName`。旧版照常查表，新版后台课表走 30 天签名令牌。删行可吊销旧版及新版的报告和上传权限 |
| `classroom_lessons` | 飞书课表 record_id | 老师 openId、学生、课程、时间；`stage`、`finish`、`earlyAt`、`finalUploadAt`、`asrTaskId`、`transcript`、`summary` / `editedSummary`、`report`、`archive`（课堂时间档案，含闲聊，只在后台看）、`reportToken`、`gapMinutes`、`audioSec`（实际录音秒数）、`rawTranscript`（后台第一次改转写前的原文）、`copied`、`attempts` / `error`、`lockedUntil`（处理租约）；`kind = merged` 的行是老师选几节课合并的一份反馈，`sources` = 那几节的编号，没有录音和转写（见 docs/design.md「合并反馈」） |
| `classroom_segments` | (`lessonId`, `seq`) | 每段的 sha256、字节数、Storage 对象名 |
| `classroom_prompts` | `version` | 后台保存的提示词（通用规则 / 家长总结 / 学情报告 / 会议纪要四段；早于会议纪要的版本该列为空，读取时用默认），版本号最大的一行是线上；一行都没有时用 `logic.ts` 的 `DEFAULT_PROMPTS`（版本 0）。课程的 `promptVersion` 记生成时用的版本 |
| `classroom_admin_sessions` | token 的 sha256 | 后台登录，30 天过期 |

Storage 桶 `classroom`（私有）。完整录音是 `{lessonId}/merged.mp3`；0.1.14 起的分块在 `{lessonId}/p-{老师和电脑的 16 位散列}/{序号}.mp3`，转写入库后删除；0.1.12–0.1.13 的保险录音是 `{lessonId}/early.mp3`，实际用于识别的一份在后台可回听。旧版分段 `{lessonId}/{seq}.mp3` 在转写入库后删除。课堂录音保留 30 天，转写和总结一直保留。后台测试上传的音频在 `preview/{随机 ID}/audio`，分块拼好即删，拼好的音频不自动清理。腾讯云识别用 6 小时签名链接下载。

分块上传（0.1.14 起）：2026-11-20～22 三天至少 12 节课、67 次整段直传失败（36 秒到 2 小时被掐断，超时、连接重置、网关 502/504，出口 IP 国内外都有），差网络推不完 20–30 MB 的单个请求，断了还得从头传。改成上课时每 5 分钟传一块（约 1.2 MB，失败只重传这一块），下课后只剩最后一块。上课期间的块签名不查库（数据库按「有访问的 5 分钟」计费）。云端只在清单里每块都到齐、拼好的整节和 App 本机的 sha256 一致时才提交转写；缺块等到下课后 2 小时（App 没回来时课表课按计划下课、随时录制按最后一块算），之后用已到的块出报告、注明缺了几分钟，并私信 `ADMIN_OPEN_IDS`。网好（上课时每块都一次传上）时 App 下课后再整段直传一次（2 分钟传不完就算了），云端直接用整段，不花云函数出流量拼块；网差时云端拼，每小时录音约 11 点（出流量约 0.76 点/MB）。退出 App 时还有没传完的录音会弹窗确认。

直传（0.1.13 起）：整段录音的 PUT 不走系统代理，直连上海的存储；直连连不上才走系统代理。原因：老师开着全局 VPN 时，30 MB 绕到国外再回来，0.1.12 实测一节课连传 5～9 次都断（网关访问日志里出口 IP 在国外），关掉 VPN 半分钟就传完。保险录音只试一次、下课了就放弃改传整节（上课时上行留给视频课，也不反复签名叫醒数据库）。上一次没传上的原因放在下一次签名请求的查询参数里（`upload-url?kind=final&fails=2&last=final-direct-timeout-…-61s`），在 `tcb logs search -q 'logType:accesslog AND "upload-url"'` 里直接能看到。

处理失败会记 `stage = failed`、`failedStage`、`error`，由下一次录课请求或定时兜底继续，累计 3 次后通知老师和管理员。新版课表课在计划下课时传保险录音，签名后 20 分钟还没收到 finish 才具备收尾资格，有更新的完整上传时从那次签名起算。云端开始识别后，App 晚到的 finish 沿用旧版规则，已有报告继续出。旧版下课 2 小时后仍缺段时按已有分段出报告，并注明缺失分钟数。 档案上线时重出存量报告用 `scripts/rebuild-archive.ts`（先试跑出对比页，确认后把同一份结果写库；家长总结不动）。某节课要重跑：把 `stage` 改回 `queued`（或 `summarizing`）、`attempts` 改为 0，再 `tcb fn invoke classroom-api --params '{"action":"tick","lessonId":"rec…"}'`。

合上的课（2026-12 课表「老师」改多选）：App 拉课表用 `contains` 查、本地再确认名单里有这位老师。一节课谁先开始谁录：第一个让云端建档的老师就是 `teacherOpenId`，一节课只有一份录音和报告；课上列出的其他老师在 `/lessons` 里看到同一份（还在录时报 `processing`、抬头按对方那份的阶段写「某某老师正在录 / 整理中 / 没录到 / 没能生成 / 已录好」，已装的 App 不会再自动或手动开录），他们的 App 若同时开录了，上传接口回 `{done:true}`，旧 App 当成「云端不要这份」记完成、不重试（这份录音只留在他本机；这一步发生在录制中，旧 App 下课后会一直显示「正在上传」、退出时提示没传完，重启 App 才消失，App 待修：`stop_session` 里本机已 `finished` 的不再放进 `unsent`）。对方那份一点录音都没收到（没有块、整段直传、旧版分段、时长），而且已经没在传了（云端判了没录到，或建档 / 签第一块已过 10 分钟）时，另一位老师传录音的请求（第一块、整段、旧版分段）会用条件写入把这节课接管过来，两人同时来只有一人成功；刚建档、刚签第一块的不抢（`takeOver`，每次多查一次分段表、列一次对方的块目录）。只管得到第二位老师的录音请求来得晚的情况（断网后恢复、晚开录）：两台 App 同时自动开录时，输的那台唯一一次 first=1 落在 10 分钟内，拿到 done 就 `mark_done` 不再请求，赢的那台之后没传上仍会整节没录音，这要改 App（输的那台别 `mark_done`）。被接管的老师之后再传的块进他自己的目录，没人读，30 天清理也不列它。随时录制的会议没有课表名单，仍只算录的那位老师。名单不存库，需要时回查课表这一条（只在不是录课老师本人时）：复核原音、改总结、合并反馈、后台看单节。总结私信和失败通知发给名单里每位老师（老师信息「课表名」→ 飞书账号，对不上再按姓名 / 课表名唯一认，口径同登录；每人一个 uuid，全部送达才记 `notifiedAt`；没账号的私信管理员，只在定名单那次发。第一次发时课表没读到：录课老师照常发，名单记 `notify.to = null`，下一轮兜底补上再发其他老师）。App 改总结可带 `base`（和后台一样核对，对不上回 409 STALE），已装的 App 不带照旧覆盖；每节课出总结时多读一次课表、两位以上老师时再读一次老师表。后台录课列表、老师筛选、报告页和家长总结里的「授课老师」仍只有录课老师；工作台快照第 7 项是第一位老师（课堂复盘按它认人），合上的课第 12 项存全部老师，工作台按全部老师筛。

## 录完先能听、总结先于学情（0.1.16）

老师点结束后不用等总结：详情区立刻有一条录音条（▶、波形、倍速），读的是这台电脑上的录音；胶囊上也有「回听」。云端写完总结就先存、先发私信，学情报告随后补上。设计和 Codex 评审记录在 `.team/tasks/20261127-listen-first/`（不入库）。

| 项 | 规则 |
|---|---|
| 本机回放 | `local_audio` 按序号拼接**校验通过**的分段（坏段跳过）、以二进制返回，前端 Blob 播放；`local_info` 给可播秒数、每秒电平、坏段、不完整类型、暂停时段。读盘在阻塞线程，不占引擎锁。2 小时录音（约 29 MB）在 WebKit / Chromium 里拿到字节后约 0.26 秒能播，跳转误差 < 0.05 秒 |
| 归属 | 开录时 `lesson.json` 记 `owner` = 登录给的 `teacher.id`（openId 散列，同名老师分得开）；还不知道时记 `session:<本次登录随机数>`，`/me` 补上后改成本人，退出登录即作废。回放、读信息、断网时从本机恢复列表只认 `owner`；**升级前没有 `owner` 的录音不回放**。上传：有 `owner` 看 `owner`；没有的课表课照旧（云端按课表认人、一节只认第一台电脑），随时录制只有云端已有当前老师的录课记录（`recorded`）才传，否则留在本机找管理员核对。课改派后另一位老师在这台电脑上录同一节：开录前把上一位老师的目录挪到 `held/<编号>-<时间>`（不删），他登录时原位置空着就放回、接着传；填主题、删除本机录音也只认 `owner` |
| 完整性 | 不说「完整」，只在发现问题时提醒：停录时最后一段没写成（`tailLost`）、序号不连续或录音比「结束 − 开始」短一分钟以上（`gap`）、有段读不出来（`bad`）。连续 3 分钟以上电平很低（暂停除外）提醒「哪几分钟声音很小」，点了跳过去听 |
| 电平 | 按实际写进 MP3 的样本（处理后、暂停为静音）每秒一个峰值 0–100，跟分段写进 `lesson.json` 的 `Segment.lv`，云端看不到 |
| 总结先出 | summarizing：档案 + 总结 + 报告草稿通过校验就一次写库（`report.draft = true`，同时生成 `reportToken`），发私信，再归章节出完整报告（done）。重试时有草稿就只归章节，不重写总结、不换链接。后台预览、`rebuild-archive` 仍一次出全。会议、合并反馈不走提前 |
| App 看到的 | `/lessons` 给 `phase`：`transcribing` / `report`（总结已出、学情在做）/ `report-failed` / `little`（识别过但内容太少），`report*` 时带 `summary`；`recorded` = 云端有当前老师这节课的录课记录。旧 App 不认这些字段，status 不变，看到的和以前一样。App 不定时查：切回主窗口或点开整理中的课时，距上次超过 30 秒就拉，不到 30 秒就满 30 秒补拉一次 |
| 公开报告 | 有成品给成品；只有草稿：重试用完 → `{ failed: true }`，否则 `{ pending: true }`（报告页显示生成中） |
| 总结私信 | 每节一条。第一次发送前条件写入 `notify = { uuid, text, firstAt }`（两个兜底同时首发也只有一份），重发一律同 uuid、同正文（飞书同 uuid 1 小时内只出一条）。没确认送达的只在 `firstAt` 后 50 分钟内重发，之后私信管理员核对，管理员这条发成功才写 `notifiedAt`。兜底（录课请求间隙、03:00 / 22:45）补发 24 小时内 `done` 或学情终局失败、`notifiedAt` 为空的课，一次 5 节 |
| 迁移 | `migrations/202611270001_listen_first.sql`：加 `notify`、`notifiedAt`，只给已结束的行（done、empty、重试用完的 failed）回填 `notifiedAt`，历史课不补发 |

- **运维成本**：本机回放 0；云端每节课多三次写库（总结和草稿、私信登记、送达时间），都在流水线处理中；私信条数不变；App 不加定时查询（切回窗口最多多拉一次 `/lessons`）。资源估算见设计稿第 8 节。
- **出问题怎么查**：老师说「没收到总结私信」→ 查这节课的 `notify`（有 = 发过，`review` 有值 = 没确认送达、已转管理员）和 `notifiedAt`；`tcb fn log classroom-api` 搜「总结私信没能确认送达」。报告链接一直「生成中」→ 看 `stage`、`attempts`、`error`，重试从归章节继续。本机录音条没出现 → 看 `~/Library/Application Support/asia.jsjy.classroom/recordings/<编号>/lesson.json` 的 `owner`（升级前的为空，不回放）。

## 网课录电脑声音（0.1.19；0.1.18 只打过包、没发给老师）

网课学生的声音从会议软件里出来，戴耳机时麦克风完全录不到。课表「上课地点」是「网课」的课（`isOnlineClass`，去掉空格后等于「网课」；空着的按面授），App 麦克风之外再录电脑播放的声音，两路混成一路，上传、转写和以前一样一份。面授课、随时录制、会议一律只录麦克风，不会录进电脑里放的音乐。

| 项 | 规则 |
|---|---|
| 怎么录 | macOS 14.2+：Core Audio 全局 tap（所有程序、所有输出设备，`src-tauri/src/sysaudio.rs`）；不用 cpal 0.17 的 macOS loopback（tap 不自动启动只录到静音，耳机带麦克风时会打开耳机麦克风）。Windows：cpal WASAPI loopback 录**系统默认**输出设备（按端点 ID 认），会议软件里扬声器要选系统默认。打开、关掉都在单独的 `sysaudio` 线程里（第一次可能卡在授权弹窗上），录麦克风的线程只发命令，面授课和开录、结束不受它影响 |
| 重开 | 每次打开带编号，旧的回执、数据、错误（上一节课、上一次打开的）一律不认。默认输出设备或它的采样率变了（换耳机、蓝牙被会议切到通话模式；Windows 按实际打开的端点 ID 比），2 秒内重开并重新判断有没有声音；macOS 上 5 秒没收到回调（tap 断了）重开，最多 30 秒一次：录到过声音的第一次断时重新开始观察（之后一直断或一直没声音，5 分钟后照样提醒），还没录到过的提醒照原来的起点算（Windows 流报错同样处理，「打开成功 → 报错」反复也不会把提醒一直往后推；启动失败的报错先于打开回执到时，这次打开算失败，2 秒后重开）；打不开 30 秒后再试，新课开场不受上一节的退避影响；开着一直没声音（刚授权、会议刚开）按 1、2、4 分钟……最长每 5 分钟重开一次；老师点提醒里的「去设置」后 2 分钟内每 15 秒试一次（第一次也在 15 秒后，给老师改完的时间） |
| 混音 | 麦克风是时钟：电脑声音只做自动增益、降到 16 kHz，排队等麦克风来取，相加后软限幅（0.8 以上平滑压到 1 以内）。攒够 40 ms 才取，不够补静音（Windows 电脑没出声时不给数据）；电脑声音多攒了（两边时钟慢慢差开）每次多取 1 个样本慢慢追平，听不出来，攒过 0.2 秒才扔超出的部分。麦克风明确断开时（流报错、换麦克风、打不开，到新流送来第一块为止；不按「多久没来」猜，一次送大块的设备、消息成批到都不会误判；换麦克风后旧流晚到的块按流编号不认）由电脑声音推着时间轴写盘：在录写混音，暂停写等长静音；麦克风回来后，采集时间落在已替写的电脑声音（按最后写出那个样本的采集时间算，电脑声音中间停送也不多算；一个样本都没替写就不算）之前的部分在进处理链之前逐块去掉（整块在前面的整块不要），直到追上（一次送大块、分成很多小块都一样），不写两遍；断麦前学生比老师晚的那几十毫秒随替写一起写出，接回时录音最多多出这么一点。停录时把队列里剩下的电脑声音写完，最后一段编码器补零刷出（以前最后几十毫秒会丢；刷出失败如实报「尾段没写全」；恰好整 30 秒切段后停录时刷出的是一小段没有电平的尾帧，回放认得它，不丢整节波形；一个样本都没录的会话不刷，免得刷出一段空 MP3 当录音上传）。**已知限制**：麦克风不报错却悄悄停送时不替写，这段学生声音只留约 0.2 秒；断麦时 Windows 电脑也没出声（loopback 不给数据），这段时间轴不前进 |
| 暂停 | 两路声音在采集回调里按设备给的采集时间（指块的第一帧；5 秒以内照实算，5–30 秒说不准就放宽到「设备说的采集时刻 → 交付时刻」、中间碰到暂停就静音，30 秒以上不信、当刚采完（多半是驱动错值，真有这么晚的包也这样算））算出每块的**采集区间**，录音线程拿它对照这节课的暂停时段（两头各放宽 20 ms）：碰到暂停的整块写静音。排队到「继续录」之后才处理、WASAPI 一次唤醒交付好几个包、两次回调之间暂停又继续，都按各块自己的采集时间判断；暂停 / 继续边界上不满 10 ms 的麦克风尾巴丢掉；暂停时给处理链（降噪、回声消除、自动增益）喂静音，暂停时的声音不会被它们带进继续录之后（电平和「好像开始讲课了」仍看原声）；电脑声音暂停时不排队，也不算「听到过」；暂停着直接结束，暂停时段到停录回执（或等满 10 秒超时）后才收尾，暂停区间和结束时间同一次写进 lesson.json（中间崩溃重启不会当成没暂停、没结束接着录）；崩溃续录时开流前就恢复暂停时段 |
| 回声消除 | 网课的麦克风开回声消除（WebRTC AEC3，参考信号 = 电脑正在放的声音，到了就喂；面授课不开）。走正式链路的合成测试（`aec_experiment`，成品写成 wav 可回听）：外放时学生单说，麦克风那路的回声比电脑那路的学生声低约 31 dB（不开只低 2.4 dB，叠成回声）；老师单说音量不变。**两人同时说是弱项**：外放时老师的声音被压约 6 dB，只比残留（回声 + 失真）高约 1 dB；不开回声消除老师不被压，但回声和老师一样响。戴耳机时同时说老师只被压约 1 dB、比残留高约 12 dB，所以开录前写「建议戴耳机」。单元测试覆盖麦克风 48 kHz 和 16 kHz（蓝牙通话模式）两种采样率。真实房间外放效果待实测 |
| 授权 | macOS 第一次录会弹「录制电脑音频」（Info.plist `NSAudioCaptureUsageDescription`）。课表里第一次出现网课时 App 先开一下再关，让授权在上课前弹出（`cfg.sysAsked`）。拒绝了只会录到静音，课上去设置里打开后，下一次「一直没声音就重开」能接上 |
| 胶囊 | 开录前：「麦克风正常 · 建议戴耳机」（这台电脑录不了电脑声音时改成「这台电脑请外放上课」）。录制中悬停：最近 5 分钟听到过电脑声音才写「网课，电脑声音也在录」，提醒后点了「知道了」写「网课，没录到电脑声音」，还没听到或很久没声音时不说在录（很久没声音也不提醒，学生可能只是没说话）。提醒（黄底 + ⚠，计时和暂停、结束都留着）：打不开马上提醒「这台电脑录不了电脑声音 · 这节请外放上课」；打开了但从开课和上次重新判断取晚的算 5 分钟（只扣这段时间里的暂停，暂停时的声音不算听到）没声音，提醒「会议要在这台电脑上开，并允许录制电脑音频」（macOS 带「去设置」）。换设备等重新判断后又没声音会再提醒 |
| 按声音停 | 电脑里的声音不算「还在上课」：按声音停只在下课后起作用，下课后电脑里放视频、开下一个会不会拖着不停；「没听到声音」的麦克风提醒和暂停时「好像开始讲课了」也只看麦克风 |
| 老系统 | CoreAudio 弱链接（`build.rs`；0.1.17 是强链接，14.2 以下按理一启动就找不到符号），按系统版本（不是按 CATapDescription 类，它 macOS 12 就有）拦住 14.2 以下，照常录麦克风（未在老系统上实测） |

- **运维成本**：云端 0（不加请求；下课后按声音停只看麦克风，转写时长不因电脑声音变长）；App 本机多一路音频处理和回声消除。
- **出问题怎么查**：老师说网课没录到学生 → 看这节课 `finish.mic.sysDb`（本次录制会话里电脑声音的平均音量，-120 = 这次会话一直没声音：没授权或会议不在这台电脑上；崩溃续录后从续录起重新算）和 `finish.mic.sysErr`（打不开的原因）；没有 `sysDb` = 这节不是按网课录的（看课表地点、App 是否 ≥ 0.1.19、`/lessons` 有没有 `onlineClass`）。
- **评审遗留的已知限制**（Codex 第 10 轮 9.1 / 9.2，用户 12-03 选择先发；都要「麦克风中途断开」或「系统卡顿」才会碰到，实机多常见未确认）：
  - 麦克风断开后接回，「已补录到哪」只记一个时刻：电脑声音一包只写出一部分（例如 50 ms 的包只写出 10 ms），或断麦期间电脑声音晚 5–30 秒才交付时，这个时刻会记得偏晚，接回后采集时间早于它的老师麦克风块会被当成已补录而丢掉（最坏丢接回后几秒）。根治要记实际补录的起止区间，只裁真正重叠的部分。
  - macOS 麦克风的采集时间是 cpal 用「回调时刻 − 缓冲时长」推的，系统卡顿、回调晚到时，暂停中采的块会被算到「继续录」之后，可能写进一小段暂停时的声音（回调晚多少就是多少，通常几十毫秒）。根治要把设备的绝对采集时间换到同一个钟上。
- **未实测**：Windows 实机、macOS 14.x 及更老系统、App 包里的授权弹窗和「去设置」跳转、课上插拔耳机、真实房间外放（蓝牙音箱延迟 200 ms 以上）。

## 老师的总结风格

每位老师可以有自己的家长总结写法（后台「总结风格」页）：老师改自己的，超级管理员改任何人的。存在 `classroom_teacher_styles`（一位老师一行），生成时只替换线上提示词里「家长总结」那一段，通用规则、学情报告、会议纪要仍然全员共用；没有这一行就用通用版。

- 拼法在 `logic.ts` 的 `withStyle`：风格正文后面程序固定接上 `STYLE_GUARD`（只写档案里有依据的内容、不写专注度和等级、作业只按档案、口误不照搬等），老师怎么改风格都去不掉。
- 风格里出现行首 `1️⃣ 本节学习内容` 这类段名 = 沿用标准版式，程序照样重写抬头、对齐 4️⃣；没有就是老师自己的版式，称呼、结尾、分段都按风格来，不从【】推必填标题，只做 A7 检查（模型写的分数、正确率、等级、专注度一律不写：档案里的「考试成绩」混着闲聊和奖励积分，靠不住；唯一例外是标准版式里程序按档案原句补的作业，如「订正上次考试得分 85 分的试卷」，原样保留）。版式判断要同时有行首的 1️⃣ 和 2️⃣ 段名。
- 课程记下 `styleAt`（风格的 `updatedAt`，null = 通用版），和 `promptVersion` 一起能查到某节课是按哪份写法出的。
- 试写只跑第二步 A，不写库。云函数按 256 MB（`cloudbaserc.json`）计，一次试写 10–15 秒（含不合格重试，最多 2 次 DeepSeek 调用，时间主要在等模型），约 2.5–3.8 GBs；按 1 GBs ≈ 0.13 资源点（此前实测换算：拉课表 2 秒 × 512 MB ≈ 0.13 点）估，每次约 0.3–0.5 点。10 位老师每人每月试写 5 次 ≈ 50 次 ≈ 15–25 点/月，占 4 万点的 0.05%；DeepSeek 费用另计（每次几分钱）。正式出总结只多读一行风格（毫秒级），不加定时器、不加轮询。
- 保存、恢复通用版带版本条件（两个人同时改不会互相覆盖；从通用版起草后通用版更新过，也会先提醒），保存和恢复后右下角可「撤销」一次。表里只留当前一份正文，旧正文不保留。
- 注意 `scripts/rebuild-archive.ts --write` 回写报告和档案时会把 `promptVersion` 改成**回写那一刻**的线上版本（家长总结不动、报告可能是更早试跑出来的），这类课的 `promptVersion` 不能用来追溯总结。
- 出问题怎么查：某节课的总结不对 → 后台课程详情接口能看到这节课的 `promptVersion`（通用提示词版本）和 `styleAt`（老师风格的保存时间，空 = 用的通用版）；对上之后，在「总结风格」选这位老师、用这节课试写，看的是**当前**写法的效果（旧正文不保留，复现不了当时的写法）。
- 风格是怎么提炼的、评测脚本：`data/local/teacher-style/`；评测生成的总结、依据检查和评审分数：`outputs/teacher-style/`（都不入 Git，含真实课堂数据）。

## 需要在后台配置的内容

**飞书开放平台**（应用 = 机器人「课表分析」`cli_a93a4faca0f8dcb6`）

1. 安全设置 → 重定向 URL 加入 `https://app.jsjy.asia/classroom-api/auth/callback`。
2. 开通网页应用登录（用户身份）与「获取用户基本信息」权限；机器人发消息（`im:message:send_as_bot`）；多维表格读取（课表、老师档案）。改完发布新版本。
3. 应用可用范围要覆盖所有老师，否则收不到私信。
4. 老师档案里每位老师要有一行（姓名和飞书姓名一致，课表「老师」写法不同时填「课表名」）。「飞书账号」可以不填：老师第一次登录时按姓名唯一匹配，自动写回「飞书账号」；同名或对不上会提示「老师档案里还没有你」，并私信 `ADMIN_OPEN_IDS` 里的管理员。

**腾讯云**：开通「录音文件识别」，建一个只授 `QcloudASRFullAccess` 的子账号密钥。

**CloudBase**（环境 `jingshi-test-d5gp401i44a0fa7a7`）：HTTP 访问服务新增路径 `/classroom-api` → 云函数 `classroom-api`（与 `/birthday-api` 同样配置在 `app.jsjy.asia` 域名下）。

## 环境变量

复制 `server.env.example` 为 `server.env`（已 gitignore）：

| 变量 | 说明 |
|---|---|
| `FEISHU_APP_ID` / `FEISHU_APP_SECRET` | 「课表分析」应用 |
| `TEACHER_APP_TOKEN` / `TEACHER_TABLE_ID` | 老师档案 `JfncbHflsaXCKTsTyjycnBtYnsf` / `tbl04lXBPk2YkIif` |
| `SCHEDULE_APP_TOKEN` / `SCHEDULE_TABLE_ID` | 课表 `Xb34bXSVRaQk7ysfAQScPZp5nPh` / `tblWoTVtU4lqJoes` |
| `API_BASE_URL` | `https://app.jsjy.asia/classroom-api`，飞书回调由它拼出 |
| `REPORT_BASE_URL` | `https://app.jsjy.asia/classroom/report.html` |
| `TENCENT_SECRET_ID` / `TENCENT_SECRET_KEY` | 腾讯云录音识别 |
| `ASR_ENGINE` | 默认 `16k_zh_en_2.0`（大模型 2.0，中英粤 + 方言，0.8 元/小时，同样支持说话人分离）；标准版 `16k_zh` 1.75 元/小时 |
| `AI_BASE_URL` / `AI_API_KEY` / `AI_MODEL` | OpenAI 兼容接口，默认 DeepSeek `deepseek-chat` |
| `CLOUDBASE_ENV_ID` / `CLOUDBASE_API_KEY` | PostgreSQL 与 Storage（service_role），同 course-feedback-tracker |
| `CLASSROOM_REVOKED_OPEN_IDS` | 可选，禁止桌面老师登录和拉课表的飞书 open_id，逗号分隔。要吊销该老师的所有桌面会话，配置此项并删除对应 `classroom_sessions` 行。更换 `CLOUDBASE_API_KEY` 会使此前签发的桌面令牌失效。 |
| `ADMIN_OPEN_IDS` | 后台管理员的飞书 open_id，逗号分隔。不在名单里的人登录后台会看到自己的 open_id，发过来加进去再部署 |

## 命令

```bash
npm test -w @jingshi/classroom-recorder            # 单元测试
tcb db execute -e jingshi-test-d5gp401i44a0fa7a7 --sql "$(cat apps/classroom-recorder/migrations/202610160001_classroom.sql)"   # 建表 + Storage 桶；migrations/ 下其余文件按序执行
npm run build:report -w @jingshi/classroom-recorder  # 报告网页 → dist-report/
node apps/classroom-recorder/scripts/deploy-function.mjs --build-only   # 只打包云函数（无 server.env 也可）

# 部署（先 tcb login）
npm run deploy:functions -w @jingshi/classroom-recorder   # 打包 + tcb fn deploy；线上定时器单独切换
npm run deploy:web -w @jingshi/classroom-recorder         # 报告网页 + 后台 + 工作台 → 静态托管 /classroom

# 桌面 App
npm run app:dev -w @jingshi/classroom-recorder     # 本地调试
npm run app:build -w @jingshi/classroom-recorder   # 本机打包
```

定时器切换用 `tcb fn trigger create classroom-api --config-file cloudbaserc.json`，再用 `tcb fn detail classroom-api` 核对线上清单。CLI 3.8.2 会按配置替换整组触发器。在应用目录运行 `tcb config update fn` 也会同步 `cloudbaserc.json` 的触发器。需要保留线上触发器的代码发布用 `tcb fn code update`，配置变更与定时器切换分阶段时用独立配置文件。

### 发版与更新

1. 改 `src-tauri/tauri.conf.json` 和 `src-tauri/Cargo.toml` 的 `version`（例如 0.1.3），提交。
2. `git tag classroom-v0.1.3 && git push origin classroom-v0.1.3`：GitHub Actions 打 macOS（通用版）+ Windows 安装包，用 `TAURI_SIGNING_PRIVATE_KEY` 给更新包签名，产物留在这次构建里。此时老师端什么都不会发生。
3. 构建成功后 `node apps/classroom-recorder/scripts/publish-release.mjs classroom-v0.1.3 更新内容.txt`（gh 要登录仓库管理员账号；更新内容一行一条、2–3 条老师看得懂的话，写进 `latest.json` 的 `notes`，显示在新版本弹窗里，先给用户确认）：把安装包传到 CloudBase 静态托管 `https://app.jsjy.asia/downloads/classroom/`，最后传 `latest.json`（上线开关），再在 GitHub 建 Release 留档。
4. 老师打开 App 时（启动、从菜单栏 / 托盘打开主窗口，24 小时最多一次）和每天早上 7 点拉课表时查 `latest.json`，有新版就在后台下载好。0.1.21 起：老师空闲时屏幕中间弹窗「菁仕课堂有新版本 x」（立即更新 / 稍后），空闲 = 没在录、填主题、上传、本机分人，且不在任何一节课的「开课前 30 分钟～下课后 40 分钟」里（录没录都算，拖堂了录音停了也不打扰）（`engine.rs` 的 `update_idle`）；课堂总结通知在显示时排在它后面；点「稍后」到下一节课下课 40 分钟后再弹，今天没课了就明早 7 点（App 重启会提前再弹）。标题栏实心按钮「更新到 x」、菜单栏「更新到 x」随时可点，上课时变灰写「下课后可更新到 x」。装完重启后右上角提示「已更新到 x」。0.1.20 及以前的 App 还是标题栏小标签「新版本 x · 重启更新」，升到 0.1.21 要靠它。设置里也能手动「检查更新」（`src-tauri/src/update.rs`）。`latest.json` 是静态文件，不花云函数资源点。0.1.3 / 0.1.4 还是每小时自动检查并静默安装，会自动升到下一个发布的版本。

首次安装链接：`https://app.jsjy.asia/downloads/classroom/jingshi-classroom-mac.dmg`、`…/jingshi-classroom-windows-setup.exe`。
签名私钥和密码在发版电脑的 `~/.tauri/jingshi-classroom.key(.password)`，同时存在 GitHub Secrets；**丢了私钥，已装的 App 就再也收不到更新**，只能让老师手动重装。
发现新版有问题：先重传上一版的 `latest.json`（`downloads/classroom/<旧版本>/` 里的包还在），挡住还没更新的老师；已经更新的老师要用旧代码打一个**更高版本号**再发一次（更新器只往高版本升）。

在 Mac 上直接打 Windows 安装包（不走 CI）：`brew install llvm lld nsis nasm cmake`、`cargo install cargo-xwin`、`rustup target add x86_64-pc-windows-msvc`。
mp3lame-sys 按「编译机」而不是「目标机」选构建方式，在 Mac 上会走 autotools 失败：复制一份 `~/.cargo/registry/src/*/mp3lame-sys-0.1.11`，把 build.rs 里 `#[cfg(unix)]` 改成 `#[cfg(any())]`、`#[cfg(windows)]` 改成 `#[cfg(all())]`，Cargo.toml 的 `cc` 改成无条件 build-dependency，然后：

```bash
cp src-tauri/Cargo.lock /tmp/Cargo.lock.bak   # patch 会改 lock，打完还原
PATH=/opt/homebrew/opt/llvm/bin:/opt/homebrew/opt/lld/bin:$PATH npx tauri build --runner cargo-xwin --target x86_64-pc-windows-msvc --bundles nsis \
  -- --config 'patch.crates-io.mp3lame-sys.path="<那份副本>"'
cp /tmp/Cargo.lock.bak src-tauri/Cargo.lock
```

## 当前状态（2026-10-16）

| 部分 | 状态 |
|---|---|
| 纯逻辑 | 课表 → Lesson、状态映射、转写格式、大模型 JSON 校验、流水线推进（含 2 小时缺段兜底、App 没发 finish 的兜底）单元测试通过 |
| 云端部署 | 已上线：云函数 `classroom-api`（每 30 分钟兜底定时器 + 腾讯云转写回调）、HTTP 访问 `/classroom-api`、静态托管 `/classroom`、4 张表与 Storage 桶 |
| 线上端到端 | 2026-10-16 用合成的师生对话（两段 MP3）挂在一节已上完的课上跑通：分段上传（HTTP 访问层 base64 + sha256 校验）→ finish → 合并 → 腾讯云识别 → DeepSeek 家长总结与报告 → `/lessons` 返回 done 与报告链接 → 手机宽度报告页正常。测试数据已全部删除 |
| 课表 | 线上 `/lessons` 读到真实课表；会议 / 例会 /「空出」等没有学生的记录不当课（「空出」常是 00:00–23:00） |
| 飞书登录 | 重定向 URL 与权限已在后台配置并发布；授权链接生成正确，**还没有老师真实登录过** |
| 飞书通知 | 未验证（测试用的是假 open_id） |
| 说话人分离 | 两个不同音色的合成对话 13/13 句分对，大模型判断老师正确（含学生说得更多的口语课样例）；真实课堂效果待验证 |
| 提示词质量 | 只用合成对话试过，需要拿几节真实课对比家长总结的语气与准确度 |

## 课堂复盘的六类内容分析

课表课或随时录制的课程产生非空转写后，数据库按课程编号、转写 SHA-256 和分析版本写入私有表 `classroom_content_reviews`。源转写仍归 `classroom_lessons`。录课函数异步投递带短时签名的内部事件；家长报告继续走原流程。改写转写会生成新版本。查询当前结果时，必须按当前转写的 SHA-256 匹配，历史版本不能计入当期统计。

DeepSeek 按「粗俗表达、差别对待、课堂惩戒、施压言语、师生交往边界、隐私披露」返回候选事项；服务端用原转写行号补全说话人、原话、起止秒。分析成功且无候选存空数组。分析表启用 RLS，只准服务端访问，家长报告和普通教务客户端不读此表。

运行状态见 `status, attempts, available_at, error_code`。已有定时巡检只捎带投递到期任务，一次至多八条；单版本最多尝试四次，超限后由运营核查错误原因。排查生产问题只查状态或汇总，不在日志打印逐字稿。源录音过期仍可核对文本。月度用量按 `usage` 汇总成功结果的输入输出 token，供应商重试和失败请求以其账单为准。

### 课堂复盘网页与运维

入口 `https://app.jsjy.asia/fupan/`，页面和数据接口独立于家长报告。网页按操作读取服务端，列表只拉摘要，点回听才签发最长五分钟的原音地址。飞书回调沿用已有录课应用。后台每次请求检查独立教学主管名单，账号移除即时阻止新请求。授权会话最长八小时。查看或变更记录时，函数日志用 `[fupan-access]` 记录接口、飞书身份和目标编号的 SHA-256；操作备注及原话只留在私有数据表。

开通时使用本飞书应用下经业务确认的 open_id，在生产私有表 `fupan_supervisors(open_id,name)` 登记。移除名单终止授权，重新添加会生成新的授权编号。登记老师的年级、任教班级只写复盘档案，主管仍需单独授权。

课表取已有工作台快照。快照缺失时显示已录课程数和数据状态。按日缺录音提示要求下课后已有快照、上传宽限期已过。转办由主管登记负责人并线下跟进。已过期原音保留逐字稿复核入口。规则依据来自已生成的时间档案；提问数量按转写问句估算。资源按操作发生，无新增定时同步。月增量测算与验收见仓库的 specs/fupan。

发布网页用 `npm run deploy:fupan -w @jingshi/classroom-recorder`，只上传独立目录。后端发布前核对现网共享函数代码与基线的 SHA-256，完成模块测试和当次新增的私有数据迁移，再通过代码更新保留云函数配置和原触发器。故障时可先下线网页入口、回退此前下载的函数代码；保留私有库中的人工判断和笔记，以便恢复。排查依次检查网站返回码、主管授权、源课/转写版本及云函数日志。

完整课堂报告的「知识点用时」按章节主要知识点分摊分钟并展示占比。「课后提醒」随报告一次生成，优先取明确的作业或准备事项，也可给出基于本课具体卡点的自查建议。没有依据时整段隐藏；老师可在报告编辑模式补写或清空。历史报告直接使用原有作业和下节课记录，过滤系统占位语，无需重新生成。


## 本机分人 + 阶跃转写

- **是什么**：面授课在老师电脑（Apple Silicon Mac、Windows x64）上由独立进程 `diar-worker` 边录边分出老师/学生，下课把时间线传云端；云端用阶跃文件识别（凭录音签名链接，0.45 元/小时）出逐字文字，按时间线定角色、整理碎句口水词后出报告。任何一环出问题自动走腾讯（现有流程），并飞书私信 `ADMIN_OPEN_IDS` 第一位。方案与评审记录：`data/local/asr-diar/work/council-size-ram.md`（不入 Git）。
- **开关**：云函数环境变量 `LOCAL_DIAR=1` 打开；`LOCAL_DIAR_TEACHERS`（飞书 open_id，逗号分隔）有值时只对这些老师开；`STEPFUN_API_KEY`。建课那一刻定模式（`classroom_lessons.diar`），关开关只影响之后的新课。Intel Mac（ort 没有预编译 ORT）、网课、随时录制、旧客户端一律照旧走腾讯，不算兜底。
- **模型包**：两个平台各一个包，常量为空的平台整套功能关闭。
  - Mac：`scripts/build-diar-pack.sh data/local/asr-diar/models/worker <输出目录> aarch64-apple-darwin`（`.ort` 格式，mmap 省内存）。
  - Windows：先跑 GitHub Actions「classroom-recorder release」（tag 或手动选分支），下载产物 `diar-worker-win-x64` 里的 exe，再 `WORKER_EXE=<exe> scripts/build-diar-pack.sh data/local/asr-diar/models/win <输出目录> x86_64-pc-windows-msvc`（`.onnx` 格式：int8 图优化随 CPU 架构不同，arm64 转的 `.ort` 不给 x64 用）。
  - 把输出的 SHA-256 和版本写进 `src-tauri/src/diar.rs`，包传到静态托管 `classroom-diar/<版本>/diar-<mac-arm64|win-x64>.tar.gz`。传好后再跑一次 CI，`diar-worker-win` 会下载 Windows 包、在带中文和空格的目录里用合成对话冒烟，并和 `diar-worker/tests/fixtures/smoke-ref-mac-arm64.timeline.bin` 逐 10 ms 比；本机可用 `python3 diar-worker/scripts/smoke.py` 做同样的检查。
  - 模型（`data/local/asr-diar/models/`）不入 Git。worker 开着 ORT 权重预排（与原型逐帧一致），90 分钟课峰值内存约 320 MB（Mac）。
- **排查**：课程记录的 `diar` 列（模式、时间线、阶跃任务、兜底原因、私信状态）；管理页课程详情可见；App 本地 `lesson.json` 的 `diar` 与课程目录下 `diar/<录制 ID>/`。
- **数据库**：迁移 `202612040001_classroom_local_diar.sql` 新增 `diar` 列。
