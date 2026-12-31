# 菁仕课堂（classroom-recorder）设计与接口约定

UI / UX 唯一依据：`docs/MVP.html`（老师端，含「随时录制」三步演示）与 `docs/classroom-report.html`（完整报告网页）。
产品规则依据：`docs/课堂录制.html`。云端流程参考 jingshi-vocal v1.3（腾讯云录音文件识别 + 大模型）。

## 选型

- **桌面端：Tauri 2**（一套代码出 macOS `.dmg` 与 Windows `.msi/.exe`，安装包约 10 MB）。
  - 录音、切段、上传、课表轮询、状态机全部在 **Rust** 里跑，窗口关掉 / 隐藏都不影响录音；
    规避了方案文档里担心的「Mac WebView 后台录音受限」。
  - 录音：`cpal` 采集 → 单声道 → `sonora`（WebRTC 声音处理的纯 Rust 移植：高通、低档降噪、AGC2 自动增益加限幅，同时降到 16 kHz） → `mp3lame-encoder` 32 kbps MP3，每 30 秒一段（约 120 KB，一小时约 14 MB）。
    电平、「有人在说话」看的是处理前的原始音量，增益不影响自动结束和空录音判断。finish 里带 `mic`：设备名、系统、采样率、每个声道处理前的平均 dBFS（`chDb`）、前两路相关系数（`corr`，≈-1 为反相），排查 Windows 阵列麦空声道或反相用（0.1.15 起）。
    MP3 帧可直接按字节拼接，云端不需要 ffmpeg。
  - Web 层（Vite + 原生 TS，无框架）只负责渲染这几个窗口：`main`（主窗口）、`pill`（顶部胶囊）、`toast`（右上角通知）、`fab`（随时录制悬浮按钮）、`update`（屏幕中间的新版本弹窗，0.1.21 起）。
  - 菜单栏 / 托盘用 Tauri 原生托盘菜单；macOS 菜单栏标题显示录制计时。
- **云端：CloudBase（环境 `jingshi-test-d5gp401i44a0fa7a7`）**
  - HTTP 云函数 `classroom-api`（路径 `https://app.jsjy.asia/classroom-api`）+ 腾讯云转写完成回调推进处理流水线，北京时间 03:00、22:45 定时兜底，录课请求到来时也会顺带推进待办。
  - PostgreSQL 表 `classroom_lessons`、`classroom_segments`、`classroom_sessions`、`classroom_auth`（本环境没有文档型数据库）；Storage 私有桶 `classroom` 放直传的整段 MP3、保险录音和旧版分段。
  - 静态托管 `https://app.jsjy.asia/classroom/report.html?t=<token>` 承载完整报告。
- **登录：飞书网页授权**（应用 = 机器人「课表分析」`cli_a93a4faca0f8dcb6`，与老师档案「飞书账号」同一应用，open_id 一致）。

## 登录流程（无需 deep link / 本地端口）

1. App `GET /auth/start` → `{ state, url }`，用系统浏览器打开 `url`（飞书授权页，redirect_uri = `/classroom-api/auth/callback`）。
2. 飞书回调 `/auth/callback?code&state`：云函数换 user_access_token → 取 open_id/姓名 → 在老师档案表按「飞书账号」找老师（课表名优先，否则姓名）→ 生成 session token 写库，页面显示「登录成功，可以回到菁仕课堂」。
3. App 每 2 秒 `GET /auth/poll?state=` 直到拿到 `{ token, teacher }`（state 10 分钟过期）。token 存本机 app 数据目录。0.1.12 起使用有效期 30 天的签名令牌，距过期 7 天内有成功请求就续期。升级时旧令牌首次请求换成签名令牌。

## HTTP 接口（除 auth/* 与 report 外均需 `Authorization: Bearer <token>`）

所有响应 JSON；错误 `{ error: "CODE", message }`，401 = 需要重新登录。

| 方法 路径 | 说明 |
|---|---|
| `GET /auth/start` | `{ state, url }` |
| `GET /auth/callback?code&state` | HTML 页面 |
| `GET /auth/poll?state` | 202 `{ pending: true }` / 200 `{ token, teacher: { name } }` |
| `GET /me` | `{ teacher: { name } }` |
| `GET /schedule` | 同一时间范围的飞书课表，不取录音或报告状态，签名会话无需查库 |
| `GET /lessons` | 这位老师最近 7 天 + 明天的课及录音、报告状态，见下方 `Lesson` |
| `POST /lessons/:id/part-url?n=&first=1?&fails=&last=` | 0.1.14 起分块：给第 n 块（分段 n*10+1…n*10+10）签发 60 秒 PUT 地址 `{url}`，对象名 `{id}/p-{sha256(openId\|device) 前 16 位}/{n:03}.mp3`。第一块带 `first=1`：认课、认电脑、记 `partsAt`，云端已接手时返回 `{done:true}`；之后的块只验签名令牌、不查库 |
| `POST /lessons/:id/upload-url?kind=final\|early` | 给本人的课签发 60 秒 PUT 地址。返回 `{url}`；云端已接手时返回 `{done:true}`；随时录制只有 final |
| `POST /lessons/:id/segments/:seq` | body = 原始 MP3 字节（HTTP 访问层以 base64 传入），header `x-sha256`；重复上传覆盖 → `{ ok: true }` |
| `POST /lessons/:id/finish` | `{ startedAt, endedAt, audio: { sha256, bytes }, topic?, kind?, pauses? }`。旧版用 `segments: [{ seq, sha256, bytes }]`（ISO 时间；`topic` / `kind = adhoc \| meeting` 只对随时录制有效；`pauses = [{ start, end }]` 是老师点了暂停的时段，0.1.9 起）→ `{ missing: number[] }`；为空即开始处理。直传对象大小不符时还会返回 `reupload: true`。0.1.14 起分块的课另带 `parts: [{ n, bytes }]`，`audio` 是整节的校验值：云端按块大小核对，`missing` 是要补传的块号；齐了马上拼（拼好的 sha256 必须对上），缺块等到 endedAt 后 2 小时仍未补齐时暂停，等待原机补传 |
| `PUT /lessons/:id/summary` | `{ text }` 保存老师改过的总结 |
| `POST /lessons/:id/copied` | 标记已复制 |
| `POST /lessons/:id/discard` | 老师在 App 里删了这节课：没出报告的不再处理（标失败、次数用满）；合并反馈直接删掉那一行 |
| `POST /merges/:id` | `{ lessonIds }` 合并反馈：最近 7 天、已出报告的 2–8 节课（课表课只能是同一个学生，随时录制的课程不限），编号 `merged-<16 位十六进制>` 由 App 生成；同一编号再提交 = 重新选课程。在请求里生成完（约 15 秒）→ `{ ok }`；失败 502，云端定时重试 |
| `GET /report?t=<token>` | 公开，报告网页数据 `ReportData` |

后台接口（`/admin/*`，`Authorization: Bearer <后台 token>`；`GET /admin/login` 跳飞书授权，回调后带 `#token=` 跳回 `/classroom/admin/`（旧地址 admin.html 自动跳过去））：

| 方法 路径 | 说明 |
|---|---|
| `GET /admin/lessons?q&stage&kind&teacher&student&before` | 课程列表，按上课时间倒序每页 50；`stage` = done / processing / recording / failed；`kind` = lesson（含随时录制的课）/ meeting，`teacher` / `student` 精确匹配；有课堂时间档案的课另带 `stats`（第一句 / 最后一句、学习、课间、闲聊秒数、学习占比），时长显示实际上课（第一句到最后一句）、学习占比低于 70% 标黄；其余用 `audioSec`（合并时按分段字节数算的实际录音秒数） |
| `GET /admin/people` | 表头筛选候选：视图 `classroom_lesson_people`（老师 × 学生去重） |
| `GET /admin/lessons/:id` | 详情：课表课缺结束清单标记 `missingFinish`、转写、总结、`audioUrl`（6 小时签名链接）、`reportUrl` |
| `GET /admin/me` | `{name, role}`；role = admin（超级管理员）/ teacher。老师调用的课程类接口只返回 `teacherOpenId` 是自己的，提示词、试生成、管理员名单返回 403 |
| `GET /admin/report?t=` · `PUT /admin/report?t=` | 报告编辑：GET 取原文和 `rev`（报告 JSON 的 sha256）；PUT `{rev, report}` 只合并文字（`applyReportEdits`：必填项清空保留原文，列表项清空即删除，章节标题可改，知识点改名同步章节），版本对不上 409；会议同时重写纪要文字版 |
| `GET /admin/admins` · `PUT/DELETE /admin/admins/:openId` | 超级管理员名单（创建者来自 `ADMIN_OPEN_IDS`，不能移除）；候选 = 登录过 App 或后台的人 |
| `PUT /admin/lessons/:id/summary` | 后台改家长总结 / 会议纪要文字（页面上直接改、划词全部替换，停手 1 秒自动保存），写 `editedSummary`，和 App 里改的是同一份；body `{text, base}`，base = 当前文字的 sha256，对不上 409 |
| 请求头 `x-view-as: <open_id>` | 超级管理员切到某位老师的视角：之后的请求按这位老师的权限（只看、只改他的课） |
| `PUT /admin/lessons/:id/transcript` | 后台改转写（错字、划词全部替换、说话人改名）。body `{transcript, base}`，`base` 是打开编辑时转写的 sha256，对不上返回 409；第一次改时机器原文存进 `rawTranscript`；会议按新名字重算发言占比 |
| `POST /admin/lessons/:id/retry` | 失败的课把 `attempts` 清零并立刻重跑 |
| `POST /asr/callback?lesson=` | 腾讯云录音识别转完的回调（不鉴权，只按编号推进，实际状态以 DescribeTaskStatus 为准）。腾讯云的回调带整份转写（1～4 MB），超过 HTTP 访问服务 100 KB 的文本请求体上限会被网关直接拒掉，所以 CallbackUrl 填官网 `https://jsjy.asia/api/asr-callback`（菁仕官网仓库），由它丢掉请求体再转到这里 |
| `GET /admin/prompts` | 最近 30 个版本，第一个是线上 |
| `POST /admin/prompts` | `{ prompts, base }`，`base` 不是当前线上版本号时 409 |
| `POST /admin/preview` | `{ prompts, lessonId }` 或 `{ prompts, transcript }` → `{ parentSummary, reportData }`，不写库 |
| `GET /admin/styles` | 老师的总结风格：超级管理员拿全部，老师只拿自己的；`base` / `baseVersion` = 线上通用版的家长总结和版本号 |
| `PUT /admin/styles/:openId` | `{ parent, base, baseVersion, teacherName }` 保存风格，`base` = 起草时风格的 `updatedAt`（没有是 0），从通用版起草的还要带起草时的通用版本号 `baseVersion`；新建靠主键冲突、更新带 `updatedAt=eq.base` 条件，撞上返回 409 `STALE` / `STALE_BASE`；老师只能改自己的 |
| `DELETE /admin/styles/:openId?base=` | 恢复通用版，同样带 `base` 条件 |
| `POST /admin/styles/preview` | `{ parent, lessonId, openId }` → `{ parentSummary, sent }`：课必须是 `openId` 这位老师的；用存好的课堂档案只重写家长总结（约 10–15 秒），不写库；`sent` = 这节课当时的总结。按存下去以后真正会怎么跑：这位老师还没有风格且草稿和线上通用版一字不差 = 通用版，否则套底线 |
| `GET /admin/lessons?tryable=1&teacherOpenId=` | 试写可选的课：有课堂档案的课程 / 随时录制（`teacherOpenId` 只给超级管理员用） |
| `POST /admin/uploads/:uid/:n`、`POST /admin/uploads/:uid/finish`、`GET /admin/asr/:taskId` | 测试音频分块上传（每块 ≤ 2 MB）→ 拼回 → 腾讯云识别 → 轮询转写 |

学情报告预览复用 `report.html`：后台把 `reportData` 写进同域 localStorage（`classroom-preview:draft|live`），用 `report.html#preview=draft` 打开。

随时录制：课程编号 `adhoc-<16 位 hex>` 由 App 生成，`:id` 同样接受。第一次申请上传地址或上传分段时按当前老师建档（不查课表），finish 时写入主题、类型和真实起止时间。
`kind = meeting` 的整理成结构化会议纪要（`MeetingReport`：板块 → 议题、决定、待办、待跟进、发言占比；提示词是后台第四栏「会议纪要」，不套通用规则），纯文本【决定】【待办】【待跟进】由程序从同一份数据拼出，纪要网页同样走 `report.html?t=`（版式见 `docs/meeting-report.html`）；不判断老师 / 学生，不出家长总结和学情报告；`adhoc` 与课表课一样出家长总结和学情报告。
录音保留 30 天。转写入库后删旧分段和未使用的保险音频，分块课缺清单或缺块时保留分块到期；过期后删本课剩余的录音并记 `audioDeletedAt`，转写和总结一直保留。

```ts
type LessonStatus = "upcoming" | "recording" | "processing" | "done" | "cancelled" | "failed" | "empty"; // failed、empty 从 0.1.10 起
interface Lesson {
  id: string;          // 飞书课表 record_id
  date: string;        // "2026-10-15"（上海时区）
  start: string;       // "16:00"
  end: string;         // "17:00"
  startAt: number;     // epoch ms
  endAt: number;
  title: string;       // "IG 物理 · 小雨"  = 课程类型 · 学生
  topic: string;       // 云端整理出的主题 · 上课地点，可为空
  status: LessonStatus;// 服务端视角；recording = 已签发上传地址或收到旧版分段，尚未 finish
  copied: boolean;
  summary?: string;    // done 时给出（老师改过的版本优先）
  reportUrl?: string;  // done 时给出
  kind?: "adhoc" | "meeting"; // 随时录制；课表课没有
  needsName?: boolean; // 只在本机快照：随时录制已结束、等老师填主题
}
```

云端处理状态（`classroom_lessons.stage`）：`recording → queued → transcribing → summarizing → done | failed | empty`，对外映射为 `processing / done`；重试 3 次用完的 failed 对外是 `failed`（App 显示「没能生成」）。转写为空、课表课有效发言不足 100 字、或随时录制不超过 5 分钟且有效发言不足 100 字的记 `empty`（不算录制）：转写后直接停，不调模型、不发通知，App 里课表的课显示「未录制」、随时录制不显示，后台标「未计入」。
旧版按段上传缺清单或结束 2 小时后仍缺段时、保险录音缺清单时都等待补传，不生成报告。分块上传缺清单或缺块时，到期只提醒管理员，记 `empty` 且 `transcript IS NULL`，保留分块待原设备继续交清单。缺清单的课表课下课后等 24 小时，随时录制自首块起等 2 小时，且最近 2 小时无新块。有清单但缺块则下课后等 2 小时。识别未完成时，迟到的分块收尾请求返回 503 让客户端稍后重试。课堂档案没有学习环节时，停止自动生成，保留档案供后台核对，后台预览也不能只凭课名生成总结。

## Rust ↔ Web 约定（Tauri）

Rust 是唯一状态源，每次状态变化 emit 全局事件 `app-state`（完整快照），声波电平单独 emit `level`（约 8 Hz，0–1）。
上传退避时，本人的待上传课带 `uploadIssue`。手动 `retry_upload({lessonId})` 只解除这节课的退避，复用上传循环。
Web 端启动时 `invoke("get_state")` 拿首帧。
托盘「设置…」会打开主窗口并 emit 事件 `open-settings`（无载荷），主窗口收到后打开设置面板。
`selectedLessonId` 只随一次快照发出（下一次快照即回到 null），Web 收到非空值时选中即可。

```ts
type RecMode = "idle" | "pre" | "recording" | "paused" | "confirm" | "warn" | "quiet" | "ending" | "processing" | "naming" | "gone"; // naming = 随时录制刚结束，胶囊变成填主题卡片
interface AppState {
  teacher: { name: string } | null;       // null = 未登录，main 窗口显示登录页
  loggingIn: boolean;
  lessons: Lesson[];                       // 已合并本机录制状态
  rec: {
    mode: RecMode;
    lessonId: string | null;               // 胶囊/菜单栏所指的那节课（pre 时是下一节）
    sec: number;                           // 已录秒数（不含暂停）
    paused: boolean;                       // 暂停着（confirm 时靠它知道底下是不是暂停）
    pausedSec: number;                     // 这次暂停了多久
    nudge: "" | "long" | "voice";          // 暂停提醒：满 10 分钟 / 连续 1 分钟听到有人说话
    endLeft: number;                       // ending 模式下剩余秒数
    autoStopAt: string;                    // "17:10"
    autoStartAt: string;                   // "15:57"（pre 模式）
    savedSegments: number;
    uploading: boolean;
    online: boolean;
    sys: "" | "on" | "wait" | "warn" | "miss"; // 网课（0.1.18）：on = 听到过电脑声音；wait = 还没听到先等；warn = 胶囊提醒（打不开马上、没声音开课 5 分钟后）；miss = 提醒后点了「知道了」
    sysErr: string;                        // 网课：电脑声音打不开的原因（系统太旧等）
  };
  mics: string[]; mic: string;             // 当前麦克风
  autostart: boolean;
  sysOk: boolean;                          // 0.1.18：这台电脑能录电脑声音（macOS 14.2 以下不能）
  fab: boolean;                            // 设置里「悬浮录制按钮」开着
  toast: { lessonId: string; title: string; body: string; kind?: "pause" } | null; // pause = 暂停满 10 分钟的提醒
  selectedLessonId: string | null;         // 托盘/通知「查看」时让主窗口选中
}
// Lesson（0.1.16 起多的字段）：phase（云端整理到哪一步）、recorded（云端有当前老师的录课记录）、localSec / localNote（本机能回听多少秒、哪里不完整）
// Lesson（0.1.18）：onlineClass = 课表上课地点是「网课」，麦克风之外再录电脑声音
// Commands（0.1.18）：dismiss_sys（网课提醒「知道了」）、open_sys_settings（macOS 打开「录屏与系统录音」设置）
```

Commands（`invoke(name, args)`）：
`get_state`、`login`、`logout`、`start_recording { lessonId }`、`request_stop`（菜单栏「结束录制…」→ 胶囊 confirm）、`resume_recording`（收起确认 / 暂停后继续）、`cancel_stop`（暂停着收起确认）、
`pause_recording`、`still_chatting`（暂停提醒里点「还在聊」）、`merge_lessons { mergeId, lessonIds }`（合并反馈，完了重拉课表）、
`end_recording`、`keep_recording`（问「是否结束」时继续录）、`switch_mic { name }`、`save_summary { lessonId, text }`、
`copy_summary { lessonId, text }`（写剪贴板，末尾附「完整报告：链接」，和飞书私信一样；保存的总结不带链接 + 保存 + 标记已复制）、`open_report { lessonId }`（系统浏览器）、
`open_main { lessonId? }`、`local_audio { lessonId }`（本机整节 MP3，二进制）、`local_info { lessonId }`（可播秒数、每秒电平、坏段、不完整类型、暂停时段）、`peek_status`（点开整理中的课：30 秒节流地拉一次）、`hide_toast`、`start_adhoc`（随时录制）、`name_adhoc { lessonId, topic, kind }`、`set_fab { enabled }`、`resize_fab { width, height }`、`set_autostart { enabled }`、`resize_pill { width, height }`、`start_level_preview` / `stop_level_preview`（设置页试音）。

## 录制规则（来自产品方案）

- 随时录制：屏幕右侧悬浮按钮（`fab` 窗口，4 秒不碰淡成 25% 透明，悬停恢复，可拖动，设置里可关）或菜单栏「随时录制」，点一下开录，不需要课表、不参与自动开录，最长 3 小时。
  结束后胶囊（和主窗口详情）请老师填主题、选「课程 / 会议」，停止后先传完整录音，填好才提交 finish；10 分钟不填或又开始新的录制，按「课程 · 随时录制 HH:MM」处理。连堂的课到点自动开录时会先停掉随时录制。

- 后台启动和每天北京时间 7:00 只拉飞书课表。登录、打开主窗口（10 分钟内不重复）和手动刷新会同时拉报告状态；报告好了云端飞书私信老师。老师可在 App 里删除某节课（只本机隐藏，录音丢弃并通知云端放弃）。开课前 10 分钟 → `pre`（胶囊出现，试音电平）；开课前 3 分钟自动开录；可提前最多 30 分钟手动开录。
- 课表课下课后按声音停：下课时间后连续 3 分钟没人说话（麦克风电平约 -40 dBFS 以下）→ `quiet`，胶囊问「要结束录制吗」并倒计时 1 分钟，没人理就停，点「继续录」或又有人说话就接着按声音判断。上限下课后 30 分钟（最后 1 分钟 `ending` 倒计时，只能「现在停止」），连堂时下一节开录先到就先停。手动结束需二次确认（`confirm`）。
- 结束要两步：胶囊上「暂停」是实心按钮、「结束」是文字按钮；确认卡片写清已录多久、结束后不能再接着录，红色按钮要按住 1 秒（松手取消），白色「继续录」在原来「结束」的位置，另有「改成暂停」。窗口里点「结束录制」，确认框就出在窗口里。「好像下课了」「下课后 30 分钟」这两个系统提醒仍是一键结束。
- 暂停：胶囊、窗口、菜单栏都能暂停 / 继续。暂停时录音线程照常每 30 秒切段，但写的是静音（时间轴不断，云端流程不变），「已录」停表；继续时把暂停时段记进 `lesson.json`，finish 时报给云端，档案里挖成「暂停 N 分钟」（算上课时间、不算学习时间，同闲聊）。一次暂停最多提醒两次：满 10 分钟（胶囊 + 通知）、连续 1 分钟听到有人说话（只看音量），点「还在聊」就不再提醒；不会自动继续录。暂停到最晚停止时间照常自动结束。
- 合盖睡眠：睡着期间不录；睡醒时已过了该停的时间就立刻停，结束时间记成睡着那一刻；没过就接着录。0.1.14 起上课时已经边录边传，一直不开电脑的：未收到清单的课表课计划下课 24 小时后，且最近 2 小时没有新块（随时录制仍等最后一块传上来 2 小时），由后续录课请求或定时兜底提醒管理员，继续等原机补传。
- 开录 2 分钟仍几乎无声 → `warn`，给出可切换的麦克风；录音不中断。麦克风断开 → 自动切到系统默认。
- 「临时取消」的课不自动录。连堂：下一节自动开录时间点先停上一节再开下一节。
- 录制中阻止系统睡眠；关窗只隐藏到菜单栏 / 托盘；App 崩溃重启后若仍在上课时间内自动续录。
- 录制时分段落盘（app 数据目录 `recordings/<lessonId>/<seq>.mp3` 和 `lesson.json`），每满 10 段拼成一块直传，`lesson.json` 的 `parts` 记已传的块（字节数对不上就重传）；有块没一次传上记 `partTrouble`，下课后就不再整段直传。退出 App 时正在录或还有没传完的，弹窗确认（「仍然退出」/「先不退出」）。失败退避 1s→2s→…→5min；云端确认后本机保留 7 天。

## 课堂时间档案与家长报告的时间（2026-10-27）

方案与 Demo：`~/Downloads/课堂时间档案_第一性原理方案.html`。

- 第一步按转写抽出档案 `archive`：`segments`（10 类：课前 / 讲解 / 讲题 / 练习 / 答疑 / 复习总结 / 学习规划 / 课堂交流 / 课间休息 / 课后，首尾相接）、`moments`（答对 / 答错 / 提问 / 老师纠正）、`facts`（作业 / 下节课 / 考试成绩 / 选课规划）。程序排序、截断重叠、空当并进前一段；有人说话的空当超过 2 分钟（或 5%）算漏切，带原因重试一次。超过 20 句且发言首尾相距超过 30 分钟时，按录音绝对时间约每 25 分钟分段。保留 12 万字符的上限，录音超过 3 小时用 4 万字符上限。逐段与合并后都检查发言覆盖。超过 5% 且超过两句未覆盖，或单一环节有至少 15 个不同分钟出现发言，判为异常。分段失败仅允许对原块补一次，禁止并发细分重跑。
- 第二步使用学习环节、其中的课堂瞬间及教学原话。原话按发言起点筛选，排除课前课后、课间、暂停与闲聊，超过 6 万字符时先保留各源课各十分钟窗的代表句，再从全课补足样本，档案仍使用整份转写。合并课按各节起点平移时间。A 写家长总结和报告（不写作业、下节课、时间）；B 用 A 的知识点名归 8–12 章，每章带类别（新知讲解 / 例题精讲 / 错题讲评 / 当堂练习 / 方法总结 / 学习规划，按学生在做什么分）和 20–32 字的一句说明。程序检查章数、编号、类别、不跨课间，不合格重试一次，仍不合格由程序修正。
- 档案规则 3 在分类前按十分钟观察原话，至少 8 句、3 个发言分钟且至少两次在同句或相邻句出现学科和讲解信号、有原文依据的学习句（排除单纯应声）不足两成时要求复核。每个有充分对话的教学环节要求具体原词，校验原文归属并记录源课行号。同秒师生发言用角色和学生回答短引区分，短引不进入报告。
- 学情正文保留每个窗主要主题及累计 5 分钟以上的原词，家长总结保留每节主线及累计 10 分钟以上的原词。按规范化后的可见词组查漏，允许单主题课。仅漏一份时只修那份并重验两份。词组匹配仍可能误伤同义改写，不能证明语义完全正确。合格草稿才允许老师提前看到总结和补发通知。
- 模型实际请求按任务预留，最多四块同时在途，单元最多补一次，整项最多补两次。合并逐个来源补抽。课程和手动任务各自用私有 reportRun 保留预算与已保存块；管理员重试时重置请求额度，相同输入的已保存块和草稿继续复用。手动上传重抽档案时一并清除任务内的旧候选稿，发布前保留课程现有成品。正文过关后仅继续归章。发布按租约、音频、内容版本与手改状态条件写入。旧链接和手改总结保持不变。历史重建提交时按试跑版本比对已发布提示词的指纹，不一致就跳过。合并成功且老师可见的总结有变化时才重置复制状态。会议纪要沿用原有生成流程，完成后用写入返回的新版本发送通知。
- 时间档案显示有多少带时间的发言落在档案内。覆盖条数不代表内容齐全，另行提示环节过长。知识点的 time 只有匹配教学原话起点才保留。学习至少 30 分钟且教学原话有至少 30 个不同起点时，知识点为空、报告至少三项数据不足或家长总结多次声明资料不足都必须重试，仍不合格则不写草稿、不发成功通知。
- 程序算：作业 = 档案里的「作业」事项；下节课只认最后 30 分钟里说的，没有就写「具体内容待老师安排」；主动提问只收 6 字以上、带问号或疑问词且时间和内容能对应学生发言的。
- 家长页（`reportData.clock`）：课堂时长 = 第一句到最后一句；学习时间占「去掉课间的上课时间」≥ 70% 时，各类别和知识点的分钟数按课堂时长摊开（课间、闲聊都摊进去），否则合计只写学习时间 + 课间，章节时间也只写学习环节的真实起止；「比计划多 N 分钟」要比计划多 3 分钟以上且占比 ≥ 70%。课间不单列。
- 后台课程详情「时间档案」：真实时钟时间条、全部环节（闲聊灰色）、晚开始、学习占比，低于 70% 黄色提示。

## 合并反馈（2026-10-28）

同一个学生一天几节课（常是早上一节、晚上一节）或一周几节，老师想给家长一份反馈。单节课照常出、完全不动；老师在课程详情点「合并反馈」，勾选这位学生最近 7 天已出报告的课（当前这节和同一天的默认勾上），另外生成一份。

- 云端是 `classroom_lessons` 里 `kind = merged` 的一行，`sources` = 课程编号；日期、时间跟最后一节，所以 App 列表里排在它后面。没有录音和转写。
- 生成不重新转写，复用通过覆盖检查且转写指纹和规则版本相符的档案。`mergeArchives` 把各节档案去掉课前课后、按上课先后接成一条时间线（两节之间插 5 分钟「两节之间」，章节不会跨节），`parts` 记下每节在新时间线上的位置、真实时刻和计划时长；之后和单节一样只跑第二步（总结 + 章节）。档案上线前的旧课没有档案，先补抽一次存回那节课。
- 报告：课堂时长 = 各节相加（中间隔多久都不算），「比计划多」按各节计划之和算；时间分布按「第 N 节」分组；不跨天时总结开头写「今天」，跨天写「这两次课（10月22日、10月24日）」。
- 随时录制（选「课程」的）也能合并（2026-11-01）：它没有学生名，跟谁都能合；课表课仍只能是同一个学生（`mergeStudent`）。从随时录制点开，列出最近 7 天已出报告的随时录制和课表课，勾了某个学生的课表课后别的学生的课变灰；全是随时录制时标题用最后一节的主题（如「雅思口语 · 合并反馈」）。会议不能合并。
- 老师自己点的，不发飞书通知、App 不弹通知。「重新选课程」用同一编号重出（报告链接不变，老师改过的总结清掉）；删除只删这一行，单节不受影响。


### 课后手动分课（桌面客户端）

课程详情支持在合并失败或课后整理时打开原录音。合并反馈按其来源课程顺序读取，老师也可选择当天的课程或导入本机文件。时间轴使用录音内的累计播放时间。建议点来自文件交接处和两段有声之间的低音量间隔，老师试听后可以分别设置上一节结束和下一节开始。两端之间的课间排除出导出的 WAV。

多段录音打开时已按接头预分。只有一段连续录音时，老师可以从建议位置试听，在局部波形确认换课点。保存全部时只选一次文件夹，每节生成一份 WAV。同名文件首次保存时自动加编号；改分界后，界面标出需要重存的节次，并列出本次窗口保存在该文件夹的旧版本，便于核对。课间裁剪只作用于导出文件。

分界、试听和 WAV 编码在老师电脑上完成，新增云端计算资源点为 0。若本机缺原录音，老师打开或补读该录音时才请求现有云端文件，资源用量随实际请求和下载量计。日常无需人工同步；缺音频先看来源旁的读取提示，导出问题按课程行的实际文件名和保存目录核对。

桌面优先检查当前教师在本机已结束、在保留期内且分段校验完整的录音。旧本机记录没有可核验的账号标记时，回退到 `GET /lessons/:id/review-audio`。云端按登录教师检查课程归属、结束状态、保留期和原录音完整性，按需签发 30 分钟下载链接。源文件不可用时可手动选文件。仅分界随教师和有序音频指纹保存在当前设备。导出直接写老师选择的文件。原总结和家长报告沿用原版本。

运行成本按打开次数计算。本机命中时不请求云端；每节云端回退执行一次鉴权与课程查询，完整合并音频需一次签名和一次下载，分段回退按分段数签名和下载。没有新增轮询、转写或模型调用。遇到问题先检查教师账号、录音保留期和清单完整性。
