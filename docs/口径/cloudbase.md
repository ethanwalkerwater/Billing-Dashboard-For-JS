# CloudBase 口径

> 由根目录 `AGENTS.md`「按主题去哪看」索引到这里。所有 CloudBase 模块共用。

## 环境

- 唯一环境 `jingshi-test-d5gp401i44a0fa7a7`，自有域名 `app.jsjy.asia`，就是生产（见 `AGENTS.md`）。
- 是 **PostgreSQL 版**：没有文档型数据库，node-sdk 的 `db.collection()` 报 `RESOURCE_NOT_FOUND`。
  - 读写数据走 PostgREST `https://{env}.api.tcloudbasegateway.com/v1/rdb/rest`，带 `CLOUDBASE_API_KEY`（service_role）。
  - 建表：`tcb db execute -e <env> --sql "$(cat migrations/xxx.sql)"`，迁移文件按文件名顺序执行。
- 云存储 node-sdk `uploadFile` 报 `STORAGE_NOT_SUPPORTED`，走 HTTP：
  - 上传 `PUT /v1/storages/object/{bucket}/{name}`（覆盖），下载 `/object/authenticated/…`，签名 `POST /object/sign/…`。
  - 签名结果用 `fullSignedURL`；`signedURL` 是带 `/v1/storages` 的相对路径，拼 base 会重复。
  - 新桶先 `insert into storage.buckets`，这步需要用户用 `!` 自己执行。
- 云函数 description 不能含「→」等特殊字符，否则 `CreateFunction` 报 `InvalidParameterValue.Description`。
- 函数环境变量里放 JSON（如自定义登录私钥）要先 base64。
- 参考实现：`apps/classroom-recorder/functions/classroom-api/index.ts`。

## tcb CLI

- 未登录时命令会挂住或报 `No valid identity`。请用户在输入框执行 `! tcb login`；之后命令加 `< /dev/null` 防挂。
- `*.tcloudbaseapp.com` 测试域名首次访问有腾讯「页面访问提示」拦截页，点「确定访问」。

## 资源点

个人版每月 40000 点。参考单价（2026-10 实测）：云函数 GBs 约 0.111 点/GBs、API 调用 0.01 点/次、调用次数 0.0015 点/次，另有出网流量。

- **最贵的是定时器**：每分钟触发一次、250ms × 512MB，一个月约 1000 点。能用回调就不用定时器（菁仕课堂转写改成腾讯云 ASR 回调后，兜底定时器降到 30 分钟一次，约 35 点/月）。
- **HTTP 访问服务只收 100 KB 以内的文本请求体**（JSON、表单都算文本，超了网关直接回 413 `EXCEED_MAX_PAYLOAD_SIZE`，函数根本收不到，函数日志里也看不到，只在 `tcb logs search -q 'logType:accesslog'` 里有）。外部服务的回调带大 body 时（腾讯云 ASR 回调带整份转写 1～4 MB）不能直接回调云函数，要先过一个丢掉 body 的中转：菁仕课堂改为回调官网 `jsjy.asia/api/asr-callback`，只把课程编号转给 classroom-api（2026-11-16 15:06 上线，第一节课下课到出报告 5 分 16 秒，原来中位数 49 分钟）。当天查到：日志能查的两周里，真实课程的 ASR 回调没有一次进到函数，报告全靠定时器和录课请求顺带推进。
- 实测峰值内存远低于配置：feedback-api 79MB、income-api 60MB、cancel-api 53MB、birthday-api 46MB，新函数按实测配内存。
- 打开页面触发同步的，用快照 + 过期时间（参考菁仕工作台 `wb_cache`：当月 10 分钟、其他月 1 天），不加定时器。
- 方案里要列出所有自动触发的请求和估算，由用户拍板。
- **PostgreSQL 共享实例按「有访问的 5 分钟」计 CU**：一个 5 分钟格只要有一次读写，就记 0.5 核 × 5 分钟 = 0.04167 CU ≈ 14.25 点（342 点/核·小时，上海）。所以访问频率比访问量要紧：每 30 分钟的定时器光是叫醒数据库就是 48 格/天 ≈ 684 点/天；任何每几分钟一次的轮询都会让它整天计费。`tcb env usage` 不显示这一项，要在控制台「资源用量 → PostgreSQL 数据库」看。2026-10-29～11-12 这一项 2.38 万点，按录音时段 + 定时器估算每天约 142 格，对得上。
- **2026-11 实测大头是菁仕课堂录音上传**（10-29～11-12 共 10708 点，约 89% 来自它）：App 每 30 秒一段 POST 给 classroom-api，函数再经公网 `/v1/storages` 写进存储（算云函数出流量，约 0.76 点/MB），下课合并时又把整段 merged.mp3 写一次，所以音频要出两遍；每段一次 512MB 调用、约 5 次 API 调用。合计每录 1 小时约 35 点（出流量 ~22、API ~6、GBs ~6）。按 `classroom_lessons.audioSec` 能直接估算。

查用量：

```bash
tcb env usage -e jingshi-test-d5gp401i44a0fa7a7 --yes
tcb env info --type SCF,APIInvocation --start <日期> --end <日期>
```

分函数看腾讯云监控 `GetMonitorData`（`QCE/SCF_V2` 的 Invocation / Duration / Mem）。

## 本地联调飞书登录的应用

飞书登录只回跳 `app.jsjy.asia`，本地 vite 页面走不了飞书。改用自定义登录：

1. 私钥：`apps/course-feedback-tracker/server.env` 的 `CLOUDBASE_LOGIN_KEY_FILE` 指向的 json（必须是控制台下载的，见 `feishu.md`）。
2. node-sdk：`cloudbase.init({ env, credentials }).auth().createTicket('test_xxx')`，uid 就是传入的 id（4–32 位）。
3. 页面在 `import.meta.env.DEV` 下把 app 挂到 `window.__tcb`，控制台执行 `__tcb.auth.signInWithCustomTicket(() => Promise.resolve(ticket))` 后整页刷新。
4. 测试账号先写进该业务的成员表；测完连同测试数据、Storage 对象一起删。

本机 4180 端口常被占，学业规划 dev 用 4186。
