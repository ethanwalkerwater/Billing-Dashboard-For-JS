# 飞书口径

> 由根目录 `AGENTS.md`「按主题去哪看」索引到这里。

## 课表来源

线上课表是多维表格「课程表管理」`Xb34bXSVRaQk7ysfAQScPZp5nPh` / `tblWoTVtU4lqJoes`，反馈、取消课程、菁仕课堂、工作台都读它。`MNPwb3DPbagmk6snfoDckIXcnVf`「课程表管理测试用」2026-09 后停更，菁仕课堂曾因 server.env 配成它而读到旧课表。新建环境或改 `SCHEDULE_APP_TOKEN` 时核对。

## 登录

- CloudBase 应用一律飞书登录，复用 `feedback-api` 的 `/auth/feishu/start|callback` 和前端 `completeFeishuLogin()`，流程见 `apps/course-feedback-tracker/README.md`「飞书登录」和 `src/server/feishu-login.ts`。
- 飞书全员都能登录教务网站，不审批；首次登录自动写入 `feedback_admins`（按 `feishu_open_id`）。新账号是 `teacher`：月度课程反馈里看得到老师评分，看不到每份反馈是谁评的；要看明细由超级管理员在「管理员设置」里开 `admin`，见 `apps/course-feedback-tracker/README.md`「谁能登录」。
- 自定义登录私钥只能用控制台「身份认证 → 登录方式 → 自定义登录」下载的文件；API `CreateCustomLoginKeys` 生成的会报「私钥已过期或私钥不存在」。
- `open_id` 按飞书应用区分，跨应用用 `union_id` 换算（`contact/v3/users/:id?user_id_type=union_id`）。
- **别人登不上，按三道门查**：
  1. 应用可用范围：`GET /open-apis/application/v2/app/visibility?app_id=…`，改范围要在开发者后台发版本；
  2. 名单或档案：`feedback_admins`、老师信息「飞书账号」、`ADMIN_OPEN_IDS`；
  3. 重定向 URL。
  管理员本人三道都天然能过，所以新入口必须用非管理员账号验收。浏览器验收登录要用户自己扫码。

## 多维表格 API 怪癖

- **两套读取接口返回形状不同（2026-12-30 线上合并反馈全量失效根因）**：
  - `POST /records/search`：关联字段返回 `{ link_record_ids: ["rec…"] }`，公式/数字列返回 `{ type, value: […] }`。
  - `GET /records/:id`、`GET /records`（list）、`POST /records/batch_get`：关联字段返回数组 `[{ record_ids: ["rec…"], table_id, text, text_arr, type }]`，公式列返回 `[{ text, type }]`，数字列返回纯数字或字符串。
  - 解析关联字段**必须同时兼容 `record_ids`（数组元素）与 `link_record_ids`（对象）**（参见 `apps/classroom-recorder/src/server/feishu-fields.ts` 的 `readLinkIds`）；**单测 mock `GET /records/:id` 必须使用真实 `[{ record_ids }]` 形状**，禁止拿 `{ link_record_ids }` 凑数。
- 数字字段在列表和单条 GET 里都返回**字符串**（如 `"267"`），解析要兼容，否则防重逻辑会失效。
- 新建多维表格自带 5 行空记录，导入前删掉。
- 表单分享：接口给的 `/share/base/shrcn…` 要登录，匿名可填用 `/share/base/form/shrcn…`。
- 预填用 `prefill_<题目标题>` + `hide_<题目标题>=1`，key 是**表单题目标题**不是字段名（如 `prefill_（必填）学生姓名：`）；题目要设成显示预填才生效。
- PATCH 表单字段时 `visible:false` 要单独发，和其他属性一起报 `1254001 WrongRequestBody`。
- 写单选 / 多选字段时，值不在现有选项里**不会报错，而是悄悄新建一个选项**（2026-11-26 在体验表实测）。往答卷表写数据前要先和线上选项比对（月度反馈学生页的做法见 `apps/course-feedback-tracker/docs/student-monthly-feedback.md`）；写不存在的字段名则会报错。

## 学生生日日程

- 徐翰超日历里每个学生一条「姓名｜生日」：全天、每年重复、提前 2 天（`reminders.minutes=2880`）、私密、空闲，参与者华心晨、Tinko DING，不发邀请通知。来源是「课程表管理」的「学员信息」`tblQGkH5DweXpOW8`「出生日期」。2026-12-10 补齐，共 114 条；两条「Morgan」记录同一人，只建「Morgan Huang」。
- 建之前先按名字（去掉手机号后缀、空格、括号，忽略大小写）和已有「｜生日」日程查重：`calendar +search-event --query 生日` 每页最多 30 条，查一年的范围要翻页。
- 全天日程写入时**结束日期填当天**（飞书按包含当天处理），填次日会变成跨两天。
- 日程提醒只对创建人生效，参与者用的是他们自己日历的默认提醒。
- **新生日提醒**（Base 自动化，不占 CloudBase 资源）：
  - 「生日登记」`wkfhYgayuTyn6eCA`：学员记录的出生日期从空变为已填（新建或补填）时，往表「生日待建」`tblgqvgPonaR2s0w` 记一行。改已有日期不触发。
  - 「生日每日汇总」`wkfcJbdJHfLB8g2Y`：每天 9:00 查「生日待建」里没勾「已通知」的，有就私信徐翰超（发在飞书「课程表管理」会话里，多个名字用逗号隔开），并勾上已通知；没有就不发。2026-12-10 用两条测试学员实测过新建、补填两种触发和消息，测试数据已删。
  - 收到消息后补日程：读「生日待建」，按上面的方式查重、创建。这张表只是日志，不用清。
