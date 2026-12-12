# 产品清单

dev 命令都在仓库根目录跑。node 要用 `/opt/homebrew/bin` 里的版本（默认的 v14 太旧），用法：`PATH=/opt/homebrew/bin:$PATH npm run dev -w <包名>`。

本表里的端口、演示入口等信息会随代码变化，用之前先打开对应文件核对一下。

## 菁仕课堂 · `apps/classroom-recorder`

- **读者**：老师（桌面 App、完整报告网页）；管理员（后台 `/classroom/admin/`）。
- **上次发版**：tag `classroom-vX.Y.Z`，版本号写在 `src-tauri/tauri.conf.json`。只改网页或云函数的改动不打 tag，范围按日期算。
- **演示入口**：`npm run dev -w @jingshi/classroom-recorder`，地址 `http://127.0.0.1:4181`。不在 App 里打开时，页面自动使用 `src/desktop/mock.ts` 的假数据。
  - 主窗口 `index.html?scene=…`：`0` 平时、`1` 课前 10 分钟、`2` 录制中、`3` 麦克风没声音、`4` 下课后问是否结束、`5` 课后整理/交付、`cap` 拖堂到上限倒计时、`adhoc` 随时录制结束填主题、`login` 未登录；加 `&update` 显示「重启更新」。
  - 胶囊 `pill.html?scene=…`，场景同上；通知 `toast.html`。
  - 完整报告 `report.html#preview=<id>`：数据从 localStorage 的 `classroom-preview:<id>` 读取（ReportData 格式），可以先写入一份假数据再打开。
  - 后台必须飞书登录、显示真实课程，只截跟改动有关的局部，截之前替换掉姓名。
- **怎么用上新版本**：
  - 0.1.7 及以上：打开 App 或主窗口时会检查更新，下载好后出现「重启更新到 X」，老师点一下才安装；录音中不能点。
  - 0.1.3 / 0.1.4：电脑空闲时自动安装。
  - Mac 更新后可能需要重新允许麦克风权限。
  - 第一次安装：Mac `https://app.jsjy.asia/downloads/classroom/jingshi-classroom-mac.dmg`，Windows `https://app.jsjy.asia/downloads/classroom/jingshi-classroom-windows-setup.exe`。
  - 网页（报告、后台）刷新即可。

## 老师生日 · `apps/teacher-birthday`

- **读者**：教务（生日前 3 天在「教务群 - 生日」收到问卷提醒）；全体老师（生日当天在「菁仕教育大群」收到卡片和 3D 祝福网页）。
- **上次发版**：没有 tag，按日期或上一份说明的 range 算。
- **演示入口**：`npm run dev -w @jingshi/teacher-birthday`，端口 4179。不带 `t` 参数时显示演示数据，用 `?demo=0|6|12` 切换祝福数量。群卡片没有本地页面，用文字说明，或请用户提供飞书截图。
- **怎么用上新版本**：不需要操作。

## 反馈工作台 · `apps/course-feedback-tracker`

- **读者**：教务（月度问卷跟踪、老师评分）。
- **线上地址**：`https://app.jsjy.asia/feedback/`。
- **上次发版**：没有 tag。
- **演示入口**：`npm run dev -w @jingshi/course-feedback-tracker`，端口 4176。需要飞书登录，显示的是真实数据，截图前替换学生和老师的姓名，或者只截按钮、对话框这类不含数据的局部。
- **怎么用上新版本**：刷新页面。

## 学生取消课程 · `apps/course-feedback-tracker` 里的 `cancel-api` + `cancel-page/`

- **读者**：学生和家长（自助取消页 `/cancel/`）；老师（收到飞书通知）。
- **演示入口**：`cancel-page/` 是静态页面，用 `python3 -m http.server` 打开；说明见 `docs/lesson-cancellation.md`。
- **怎么用上新版本**：不需要操作。

## 雅思正向率 · `apps/ielts-progress`

- **读者**：教务、管理者。
- **线上地址**：`https://jingshi.vercel.app/IELTS_Positive`。
- **演示入口**：`npm run dev -w @jingshi/ielts-progress`，端口 4178。需要飞书登录，显示的是真实成绩，截图前替换学生姓名。
- **怎么用上新版本**：刷新页面。

## 教师薪资预警 · `apps/teacher-income-alert`

- **读者**：管理者。
- **线上地址**：`https://jingshi.vercel.app/teacher_income_tracking`。
- **演示入口**：`npm run dev -w @jingshi/teacher-income-alert`，端口 4177。页面全是老师收入，属于敏感数据：截图前必须替换姓名和金额，或者只截不含数据的部分。
- **怎么用上新版本**：刷新页面。

## 课时账单 · `apps/billing-report`；老师收入 · `apps/teacher-income-report`

- **读者**：财务、教务。
- **演示入口**：
  - 课时账单：`npm run dev -w @jingshi/billing-report`，端口 4173。
  - 老师收入：`npm run dev -w @jingshi/teacher-income-report`，端口 4174。
  - 两个页面都要上传 CSV，用测试里的样例数据（`tests/`、`python/tests/`），不要用 `data/local/` 里的真实文件。
- **怎么用上新版本**：刷新页面。
- 计费规则变了（金额算法），要单独写一条，说清楚「哪类课时的金额会变」。这是读者最在意的部分。

## 家长报告 · `apps/parent-report`

- **读者**：教务（生成工具）；家长（看报告和 PDF）。
- **演示入口**：`npm run dev -w @jingshi/parent-report`。用 `tests/` 里的样例数据生成报告，不要用真实学生的数据。
- **怎么用上新版本**：刷新页面；已经发出去的报告不会变。

## 老师反馈 · `apps/teacher-feedback`

- **读者**：教务、管理者（老师月度评分）。
- **演示入口**：`npm run dev -w @jingshi/teacher-feedback`（uvicorn，端口 4175）。用 `tests/` 里的样例数据。
- **怎么用上新版本**：刷新页面。
